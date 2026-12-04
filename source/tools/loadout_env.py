"""Content-addressed local mod packages, immutable locks and private PZ sessions."""
from datetime import datetime, timezone
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import tempfile
import uuid
from pathlib import Path
from game_install import discover, identity
from planner_snapshots import linked, read_file
from telemetry_tracer import trace_span

FORMAT='pz-env-lock-1'
FATAL_PATTERNS=('Exception','Error found in','OutOfMemoryError','attempted index','tried to call nil','non-table','StackOverflow','failed to load file')

def now_iso():
    return datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
def canonical(data):
    return json.dumps(data,ensure_ascii=False,sort_keys=True,separators=(',',':')).encode()
def checksum(data):
    return hashlib.sha256(canonical(data)).hexdigest()
def atomic(path,data):
    payload=canonical(data)
    with trace_span('db.write',f'atomic_write:{path.name}',target=str(path),reason='原子写入状态/锁记录并执行 fsync 刷盘',attrs={'bytes':len(payload)}):
        path.parent.mkdir(parents=True,exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=path.parent,delete=False) as f:
            tmp=Path(f.name)
            try:
                f.write(payload);f.flush();os.fsync(f.fileno())
            except BaseException:
                f.close();tmp.unlink(missing_ok=True);raise
        try: os.replace(tmp,path)
        finally: tmp.unlink(missing_ok=True)
def checked(value,pattern,message):
    if not isinstance(value,str) or not re.fullmatch(pattern,value):raise ValueError(message)
    return value
def digest(value):return checked(value,r'[0-9a-f]{64}','文件指纹格式错误')
def modid(value):return checked(value,r'[^\x00-\x1f\\/,;={}]{1,200}','模组 ID 格式错误')
def fields(path):
    return {k.strip().lower():v.strip() for line in path.read_text(encoding='utf-8-sig',errors='replace').splitlines() if '=' in line for k,v in [line.split('=',1)]}
def ver(v):return tuple(map(int,v.split('.')))
def metadata(root,version):
    major=version.split('.')[0]
    candidates=[]
    if major=='41':candidates=[root]
    else:
        variants=[d for d in root.iterdir() if d.is_dir() and re.fullmatch(r'42(?:\.\d+)*',d.name) and ver(d.name)<=ver(version)]
        candidates=sorted(variants,key=lambda d:ver(d.name),reverse=True)+[root/'common']
    for d in candidates:
        if (d/'mod.info').is_file():return d/'mod.info'
    raise ValueError(f'{root.name} 没有适用 {version} 的 mod.info')

def link_or_copy(src,dst):
    try:
        os.link(src,dst)
    except OSError:
        with dst.open('xb') as out:
            return read_file(src,out)
    return read_file(dst)

def copy_or_hardlink_tree(src,dst,reject_links=True):
    dst.mkdir(parents=True,exist_ok=True)
    for item in sorted(src.iterdir(),key=lambda x:x.name):
        if linked(item):
            if reject_links:raise ValueError(f'目录含链接，不能建立只读隔离镜像：{item.name}')
            continue
        target=dst/item.name
        if item.is_dir():
            copy_or_hardlink_tree(item,target,reject_links=reject_links)
        elif item.is_file():
            try:os.link(item,target)
            except OSError:shutil.copy2(item,target)

def force_rmtree(path):
    def onexc(func,p,_):
        try:
            os.chmod(p,stat.S_IWRITE)
            func(p)
        except OSError:pass
    if path.exists():
        shutil.rmtree(path,onexc=onexc)

def tree(root,dest=None,hardlink=False):
    entries=[]
    def walk(folder):
        if linked(folder):raise ValueError(f'请使用实体文件夹：{folder.name}')
        for p in sorted(folder.iterdir(),key=lambda x:x.name):
            if linked(p):raise ValueError(f'不支持链接文件：{p.name}')
            rel=p.relative_to(root).as_posix()
            if p.is_dir():
                entries.append((rel+'/',None))
                if dest:(dest/rel).mkdir()
                walk(p)
            elif p.is_file():
                if dest:
                    if hardlink:
                        h=link_or_copy(p,dest/rel)
                    else:
                        with (dest/rel).open('xb') as out:h=read_file(p,out)
                else:h=read_file(p)
                entries.append((rel,h))
            else:raise ValueError(f'无法读取：{rel}')
    walk(root)
    return checksum(entries)

REL_KEYS=('require','incompatible','incompatiblemods','loadmodafter','loadafter','loadmodbefore','loadbefore')
REL_PREFIX_RE=re.compile(r'^(?:require|incompatible(?:mods)?|load(?:mod)?(?:after|before))\s*=\s*',re.I)

def split(value):
    out=[]
    for raw in re.split(r'[,;，；]+',value or ''):
        cleaned=REL_PREFIX_RE.sub('',raw.strip()).strip().strip('"\'').lstrip('\\').strip()
        if cleaned and cleaned not in out:out.append(cleaned)
    return out

def sanitize_mod_info_text(text):
    """Repair dirty mod.info syntax (e.g. 'require=A,require=B') for the game engine without mutating Workshop."""
    lines=text.splitlines()
    changed=False
    repaired=[]
    for line in lines:
        if '=' in line:
            k,v=line.split('=',1)
            key_low=k.strip().lower()
            if key_low in REL_KEYS:
                tokens=split(v)
                clean_val=','.join(tokens)
                if v.strip()!=clean_val:
                    changed=True
                    repaired.append(f'{k.strip()}={clean_val}')
                    continue
        repaired.append(line)
    return ('\n'.join(repaired)+('\n' if text.endswith(('\n','\r')) else '')),changed

def sanitize_mounted_modinfos(folder):
    count=0
    for p in folder.rglob('mod.info'):
        if p.is_file() and not linked(p):
            raw=p.read_text(encoding='utf-8-sig',errors='replace')
            fixed,changed=sanitize_mod_info_text(raw)
            if changed:
                p.write_text(fixed,encoding='utf-8')
                count+=1
    return count
def config_text(order,maps,version):
    prefix='' if version.startswith('41.') or ver(version)>=(42,22) else '\\'
    body=''.join(f'    mod = {prefix}{modid(i)},\n' for i in order)
    mapbody=''.join('    map = '+checked(m,r'[^\x00-\x1f{}=]{1,200}','地图名称格式错误')+',\n' for m in maps)
    return 'VERSION = 1,\n\nmods\n{\n'+body+'}\n\nmaps\n{\n'+mapbody+'}\n'

def active_content_dirs(root,version):
    active=metadata(root,version).parent
    dirs=[active]
    if version.startswith('42.') and (root/'common').is_dir() and (root/'common')!=active:
        dirs.append(root/'common')
    return dirs

def mod_maps(root,version):
    found=set()
    for d in active_content_dirs(root,version):
        maps_dir=d/'media/maps'
        if maps_dir.is_dir() and not linked(maps_dir):
            for child in maps_dir.iterdir():
                if child.is_dir() and not linked(child):
                    found.add(child.name)
    return sorted(found)

def scan_package_hazards(root,version):
    warnings=[]
    jars=[]
    lot_coords=set()
    for d in active_content_dirs(root,version):
        for folder,dirs,names in os.walk(d):
            parent=Path(folder)
            dirs[:]=[n for n in dirs if not linked(parent/n)]
            for n in names:
                low=n.lower()
                if low.endswith(('.jar','.class')):
                    jars.append((parent/n).relative_to(root).as_posix())
                m=re.fullmatch(r'world_(\d+)_(\d+)\.lotpack',low)
                if m:
                    lot_coords.add(f'{m[1]}_{m[2]}')
    if jars:
        warnings.append({'kind':'java_bytecode','files':jars[:5],'message':'包含 Java 字节码文件（.jar/.class），若未配置对应 JVM 加载器可能导致启动崩溃'})
    return warnings,lot_coords

def preflight_report(lock,packages):
    """Run comprehensive static pre-flight checks and return structured report."""
    errors=[];warnings=[];constraints=[]
    if lock.get('format')!=FORMAT:
        return {'ok':False,'errors':['锁文件格式不受支持'],'warnings':[],'constraints':[]}
    version=lock.get('game',{}).get('version','')
    order=lock.get('order',[])
    rank={}
    for j,i in enumerate(order):
        try:
            mid=modid(i)
            if mid in rank:errors.append(f'加载清单包含重复模组 ID：{mid}')
            rank[mid]=j
        except ValueError as e:
            errors.append(str(e))
    if not order:errors.append('组合为空，至少启用一个模组')
    try:config_text(order,lock.get('maps',[]),version)
    except ValueError as e:errors.append(str(e))
    if set(rank)!=set(lock.get('packages',{})):
        errors.append('锁定包清单与加载顺序不一致')
    intent=lock.get('intent',{})
    for id,level in intent.get('choices',[]):
        if level=='must' and id not in rank:errors.append('缺少必选模组：'+id)
        if level=='off' and id in rank:errors.append('禁用项仍在组合中：'+id)
    for group in intent.get('groups',[]):
        if group and not any(id in rank for id in group):
            errors.append('玩法候选组未满足：'+' / '.join(group))
    constraints=list(lock.get('rules',[]))
    lot_owners={}
    discovered_maps=[]
    for id in order:
        p=lock.get('packages',{}).get(id)
        if not p:continue
        try:root=packages/digest(p['sha256'])
        except ValueError as e:
            errors.append(str(e));continue
        if not root.is_dir():
            errors.append('本地尚无锁定版本：'+id);continue
        try:meta_path=metadata(root,version)
        except ValueError as e:
            errors.append(str(e));continue
        info=fields(meta_path)
        if info.get('id','').lstrip('\\')!=id:
            errors.append('模组 ID 不匹配：'+id);continue
        for key,kind in [('require','requires'),('incompatible','clashes'),('incompatiblemods','clashes'),('loadmodafter','after'),('loadafter','after'),('loadmodbefore','before'),('loadbefore','before')]:
            constraints.extend({'from':id,'type':kind,'to':other} for other in split(info.get(key,'')))
        for k in ['versionmin','versionmax']:
            if not info.get(k):continue
            try:
                bound=ver(info[k]);v=ver(version)
                if (k=='versionmin' and v+(0,)*len(bound)<bound) or (k=='versionmax' and v[:len(bound)]>bound):
                    errors.append(f'{id} 不支持游戏版本 {version}（要求 {k}={info[k]}）')
            except ValueError:
                warnings.append(f'{id} 的版本声明 {k}={info[k]} 格式非标准')
        pkg_warns,coords=scan_package_hazards(root,version)
        for w in pkg_warns:
            warnings.append(f'{id}：{w["message"]}')
        for coord in coords:
            lot_owners.setdefault(coord,[]).append(id)
        for mname in mod_maps(root,version):
            if mname not in discovered_maps:discovered_maps.append(mname)
    for rule in constraints:
        a,b,t=rule.get('from',''),rule.get('to',''),rule.get('type','')
        if t not in ('requires','before','after','clashes'):
            errors.append('未知约束类型：'+str(t));continue
        if a not in rank:continue
        if t=='requires' and b not in rank:
            errors.append(f'{a} 缺少前置依赖 {b}')
            continue
        if b not in rank:continue
        if t=='clashes':
            errors.append(f'{a} 与 {b} 声明互斥，不能同时启用')
        elif (t in ('after','requires') and rank[b]>=rank[a]) or (t=='before' and rank[a]>=rank[b]):
            errors.append(f'{a} 与 {b} 加载顺序违反依赖约束')
    overlapping_pairs={}
    for coord,owners in lot_owners.items():
        if len(owners)>1:
            pair=(owners[0],owners[-1])
            overlapping_pairs[pair]=overlapping_pairs.get(pair,0)+1
    for (a,b),cnt in overlapping_pairs.items():
        warnings.append(f'地图模组 {a} 与 {b} 重叠了 {cnt} 个世界区块（world_*.lotpack），后加载的 {b} 将覆盖重叠区域')
    configured_maps=set(lock.get('maps',[]))
    missing_maps=[m for m in discovered_maps if m!='Muldraugh, KY' and m not in configured_maps]
    if missing_maps:
        warnings.append('已启用地图模组包含未加入 maps 清单的地图目录：'+'、'.join(missing_maps[:6]))
    return {'ok':not errors,'errors':errors,'warnings':warnings,'constraints':constraints,'discoveredMaps':discovered_maps}

def preflight(lock,packages):
    report=preflight_report(lock,packages)
    if not report['ok']:
        raise ValueError(report['errors'][0])
    return report['constraints']

def pid_alive(pid):
    if not isinstance(pid,int) or pid<=0:return False
    if os.name=='nt':
        import ctypes
        kernel32=ctypes.windll.kernel32
        SYNCHRONIZE=0x00100000
        PROCESS_QUERY_LIMITED_INFORMATION=0x1000
        handle=kernel32.OpenProcess(SYNCHRONIZE|PROCESS_QUERY_LIMITED_INFORMATION,False,pid)
        if not handle:return False
        try:
            WAIT_TIMEOUT=0x00000102
            return kernel32.WaitForSingleObject(handle,0)==WAIT_TIMEOUT
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid,0);return True
    except OSError:
        return False

def parse_crash_clues(data_dir,order,names_by_id=None):
    """Parse Project Zomboid console.txt and DebugLog files to pinpoint offending mods."""
    names_by_id=names_by_id or {}
    id_by_lower={i.lower():i for i in order}
    name_to_id={}
    for mid,mname in names_by_id.items():
        if mid in id_by_lower.values() and mname:
            name_to_id[mname.strip().lower()]=mid
    candidates=[]
    console=data_dir/'console.txt'
    if console.is_file():candidates.append(console)
    logs_dir=data_dir/'Logs'
    if logs_dir.is_dir():
        candidates.extend(sorted(logs_dir.glob('*_DebugLog*.txt'),key=lambda p:p.stat().st_mtime,reverse=True)[:2])
    if not candidates:
        return {'suspects':[],'firstError':None,'fatal':False}
    counts={};first_error=None;fatal=False
    def resolve_clue(raw):
        c=raw.strip().strip('"\'')
        if not c or c.lower()=='vanilla':return None
        low=c.lower()
        if low in id_by_lower:return id_by_lower[low]
        if low in name_to_id:return name_to_id[low]
        pkg_match=re.match(r'^pkg-(\d{4})$',low)
        if pkg_match:
            idx=int(pkg_match[1])
            if 0<=idx<len(order):return order[idx]
        return None
    def extract_line_clues(line):
        found=[]
        if '| MOD:' in line:
            _,mod_part=line.split('| MOD:',1)
            m=resolve_clue(mod_part)
            if m and m not in found:found.append(m)
        for m in re.findall(r'Lua\(([^)]+)\)',line):
            resolved=resolve_clue(m)
            if resolved and resolved not in found:found.append(resolved)
        norm=line.replace('\\','/')
        for m in re.findall(r'/mods/(pkg-\d{4})(?:/|\b)',norm,flags=re.I):
            resolved=resolve_clue(m)
            if resolved and resolved not in found:found.append(resolved)
        for mid in order:
            if re.search(r'\b'+re.escape(mid)+r'\b',line,flags=re.I):
                if mid not in found:found.append(mid)
        return found
    for path in candidates:
        try:
            with path.open('rb') as f:
                size=path.stat().st_size
                f.seek(max(0,size-512_000))
                text=f.read().decode('utf-8',errors='replace')
        except OSError:
            continue
        lines=text.splitlines()
        in_trace=False
        for idx,raw_line in enumerate(lines):
            line=re.sub(r'^\[[0-9:\-.\s]{5,30}\]\s*','',raw_line)
            if 'STACK TRACE' in line:
                in_trace=True
                fatal=True
                block='\n'.join(lines[max(0,idx-1):min(len(lines),idx+10)])
                block_ids=[]
                for bl in lines[max(0,idx-1):min(len(lines),idx+12)]:
                    for hit in extract_line_clues(bl):
                        if hit not in block_ids:block_ids.append(hit)
                        counts[hit]=counts.get(hit,0)+3
                if first_error is None:
                    first_error={'line':idx+1,'text':block[:600],'ids':block_ids}
                continue
            head=line.split(':',1)[0].strip() if ':' in line else ''
            if head in ('LOG','WARN','DEBUG','INFO'):
                in_trace=False
            is_err=head=='ERROR' or any(w in line for w in FATAL_PATTERNS)
            if in_trace and 'function:' in line:
                for hit in extract_line_clues(line):
                    counts[hit]=counts.get(hit,0)+2
            elif is_err:
                if any(w in line for w in FATAL_PATTERNS):fatal=True
                hits=extract_line_clues(line)
                for hit in hits:
                    counts[hit]=counts.get(hit,0)+2
                if first_error is None and (hits or any(w in line for w in FATAL_PATTERNS)):
                    first_error={'line':idx+1,'text':'\n'.join(lines[idx:min(len(lines),idx+6)])[:600],'ids':hits}
    ranked=sorted(counts,key=lambda k:(-counts[k],order.index(k) if k in order else 9999))
    if first_error and first_error['ids']:
        lead=[i for i in first_error['ids'] if i in order]
        ranked=lead+[i for i in ranked if i not in lead]
    return {'suspects':ranked[:12],'firstError':first_error,'fatal':fatal,'counts':counts}

class Environments:
    def __init__(self,store,install=discover):
        self.store=Path(store);self.packages=self.store/'packages';self.install=install
        self.roots={};self.process=None;self.game=None;self.build=None;self.marker=None
    def scan(self,include_files=True):
        with trace_span('fs.scan','environment.scan',target=str(self.store),reason='扫描本机游戏构建版本、创意工坊模组与 media 资源树',attrs={'include_files':include_files}) as sp:
            with trace_span('fs.game_identity','discover_and_verify_game_jar',reason='定位 Steam 游戏目录并解析 projectzomboid.jar 版本字节码') as gsp:
                self.game,libs=self.install();self.build,self.marker=identity(self.game)
                gsp.update_attrs({'game_dir':str(self.game),'version':self.build['version'],'build':self.build['build'],'lib_roots':len(libs)})
            companion=Path(__file__).resolve().parents[2]/'companion/mods'
            if companion.is_dir() and self.build['version'].startswith('42.'):libs=[*libs,companion]
            self.roots={};infos=[];paths=[]
            synced=self.store/'steamcmd/steamapps/workshop/content/108600'
            known_items={p.name for lib in libs if lib.name=='108600' for p in lib.iterdir()}
            if synced.is_dir():libs=[*libs,synced]
            known_sources={}
            with trace_span('fs.walk_mods','walk_workshop_catalog',reason='遍历工坊子目录读取 mod.info 与资源路径列表') as wsp:
                for i,lib in enumerate(libs):
                    workshop=lib.name=='108600'
                    items=sorted(lib.iterdir()) if workshop else [lib]
                    for item in items:
                        if not item.is_dir() or linked(item):continue
                        mods=item/'mods' if workshop else item
                        if not mods.is_dir() or linked(mods):continue
                        for root in sorted(mods.iterdir()):
                            if not root.is_dir() or linked(root):continue
                            key=f'lib{i}/'+(f'108600/{item.name}/' if workshop else '')+'mods/'+root.name
                            variants=[root]+[d for d in root.iterdir() if d.is_dir() and not linked(d) and (d.name=='common' or re.fullmatch(r'\d+(?:\.\d+)*',d.name))]
                            for d in variants:
                                p=d/'mod.info'
                                if p.is_file() and not linked(p):
                                    uri=key+'/'+p.relative_to(root).as_posix()
                                    infos.append({'path':uri,'text':p.read_text(encoding='utf-8-sig',errors='replace')})
                                    if lib==synced and item.name in known_items and any(k.endswith('/108600/'+item.name+'/mods/'+root.name+'/'+p.relative_to(root).as_posix()) for k in self.roots):
                                        infos.pop();continue
                                    self.roots[uri]=(root,item.name if workshop else '')
                                    if workshop:
                                        id=fields(p).get('id','').lstrip(chr(92))
                                        if id:known_sources.setdefault(id,set()).add(item.name)
                            if not include_files:continue
                            try:
                                active_dirs=active_content_dirs(root,self.build['version'])
                            except ValueError:continue
                            for d in active_dirs:
                                media=d/'media'
                                if not media.is_dir() or linked(media):continue
                                for folder,dirs,names in os.walk(media):
                                    parent=Path(folder);dirs[:]=[n for n in dirs if not linked(parent/n)]
                                    paths.extend(key+'/'+(parent/n).relative_to(root).as_posix() for n in names)
                wsp.update_attrs({'modinfo_files':len(infos),'media_paths':len(paths),'workshop_mod_ids':len(known_sources)})
            index=self.store/'sources.json'
            with trace_span('db.read','read_json:sources.json',target=str(index),reason='读取已知 ModID->Workshop 映射库') as rsp:
                raw_idx=index.read_bytes() if index.is_file() else b''
                rsp.set_attr('bytes',len(raw_idx))
                previous=json.loads(raw_idx) if raw_idx else {}
            previous.update({id:sorted(items) for id,items in known_sources.items()})
            atomic(index,previous)
            default=Path.home()/'Zomboid/mods/default.txt'
            sp.update_attrs({'modinfo_count':len(infos),'media_path_count':len(paths),'version':self.build['version']})
            return {'infos':infos,'paths':paths,'profile':default.read_text(encoding='utf-8-sig',errors='replace') if default.is_file() else 'mods {}','build':self.build}
    def changes_since_good(self,name):
        state=self.state(name)
        if not state['good'] or state['active']!=state['good']:
            return ['请先在管理器确认一次实际可玩的组合。']
        last=self.inspect(name)
        if last['lastRun'] and not last['confirmed'] and (last['trial'] or last.get('exit')!=0 or not last.get('rosterOK')):
            return ['上次会话需要查看运行结果。']
        self.scan(include_files=False)
        lock=self.lock(state['good'])
        if lock['game']!=self.build:return ['游戏构建已更新。']
        installed={}
        for root,item in set(self.roots.values()):
            try:id=fields(metadata(root,self.build['version'])).get('id','').lstrip(chr(92))
            except ValueError:continue
            installed.setdefault((id,item),[]).append(root)
        changed=[]
        for id,entry in lock['packages'].items():
            roots=installed.get((id,entry.get('workshop','')),[])
            if len(roots)!=1 or tree(roots[0])!=entry['sha256']:changed.append(id)
        return changed

    def profile(self,name):
        checked(name,r'[^<>:"/\\|?*\x00-\x1f]{1,64}','请输入有效的配置名')
        return self.store/'profiles'/checksum(name)
    def state(self,name):
        p=self.profile(name)/'state.json'
        base={'name':name,'active':None,'good':None,'lastRun':None,'goodRun':None,'history':[],'commits':[]}
        if not p.is_file():return base
        with trace_span('db.read','read_json:state.json',target=str(p),reason=f'读取流派「{name}」状态记录') as sp:
            raw=p.read_bytes()
            sp.set_attr('bytes',len(raw))
            loaded=json.loads(raw)
        for k,v in base.items():loaded.setdefault(k,v)
        return loaded
    def lock(self,key):
        path=self.store/'locks'/(digest(key)+'.json')
        with trace_span('db.read',f'read_lock:{key[:12]}',target=str(path),reason='读取不可变环境锁并校验 SHA-256 完整性') as sp:
            raw=path.read_bytes()
            sp.set_attr('bytes',len(raw))
            obj=json.loads(raw)
            if checksum(obj)!=key:raise ValueError('锁文件完整性检查失败')
            sp.set_attr('mod_count',len(obj.get('order',[])))
            return obj
    def package(self,root,expected=None):
        with trace_span('fs.package',f'package:{root.name}',target=str(root),reason='计算模组目录树哈希并存入内容寻址包缓存') as sp:
            self.packages.mkdir(parents=True,exist_ok=True)
            with tempfile.TemporaryDirectory(dir=self.packages) as tmp:
                stage=Path(tmp)/'files';stage.mkdir()
                h=tree(root,stage,hardlink=False)
                if expected and expected!=h:raise ValueError(f'{root.name} 的安装内容与锁定版本不同，需要原始版本')
                target=self.packages/h
                hit=target.exists()
                if hit:
                    if tree(target)!=h:raise ValueError('本地包缓存受损：'+root.name)
                else: stage.rename(target)
                sp.update_attrs({'sha256':h[:16],'cache_hit':hit})
            return h
    def refresh_game(self):
        if not self.game:self.scan()
        self.build,self.marker=identity(self.game)
    def commit(self,name,draft,imported=False,sync=False,allow_drift=False):
        self.refresh_game()
        drifted=[]
        if imported:
            lock=json.loads(json.dumps(draft))
            if lock.get('format')!=FORMAT:raise ValueError('锁文件格式不受支持')
            if lock.get('game')!=self.build:
                if allow_drift and lock.get('game',{}).get('version','').split('.')[0]==self.build['version'].split('.')[0]:
                    drifted.append(f'游戏版本适配为当前安装的 {self.build["version"]}')
                    lock['game']=self.build
                else:
                    raise ValueError('锁文件与当前安装的游戏构建不匹配')
            new_packages={}
            for id,entry in lock['packages'].items():
                modid(id);h=digest(entry['sha256'])
                if (self.packages/h).exists():
                    if tree(self.packages/h)!=h:raise ValueError('本地包校验失败：'+id)
                    new_packages[id]=entry
                    continue
                item=entry.get('workshop','')
                matches=set()
                for root,w in self.roots.values():
                    if item and item!=w:continue
                    try:info=fields(metadata(root,self.build['version']))
                    except ValueError:continue
                    if info.get('id','').lstrip('\\')==id:matches.add(root)
                if sync and item and not any(tree(root)==h for root in matches):
                    from workshop_sync import fetch
                    directory=fetch(self.store,item)/'mods'
                    matches.update(root for root in directory.iterdir() if root.is_dir() and not linked(root))
                matched_exact=False
                for root in sorted(matches):
                    if tree(root)==h:
                        self.package(root,h);new_packages[id]=entry;matched_exact=True;break
                if not matched_exact:
                    if allow_drift and matches:
                        chosen=sorted(matches)[0]
                        new_h=self.package(chosen)
                        info=fields(metadata(chosen,self.build['version']))
                        new_packages[id]={**entry,'sha256':new_h,'modVersion':info.get('modversion','')}
                        drifted.append(id)
                    else:
                        raise ValueError('缺少精确版本：'+id+(f'（Workshop {item}）' if item else '')+'。同步来源后重试。')
            lock['packages']=new_packages
        else:
            if draft['version']!=self.build['version']:raise ValueError('规划目标与已安装版本不同，请重新读取游戏环境')
            all_maps=list(draft.get('maps',[]))
            lock=dict(format=FORMAT,game=self.build,order=draft['order'],maps=all_maps,rules=draft['rules'],
                      intent=draft.get('intent',{}),overrides=draft.get('overrides',[]),packages={})
            discovered_maps=[]
            for id in lock['order']:
                modid(id);src=draft['sources'].get(id)
                if src not in self.roots:raise ValueError('请先从本机游戏库读取此模组：'+id)
                root,workshop=self.roots[src]
                info=fields(metadata(root,self.build['version']))
                pkg_entry={'sha256':self.package(root),'workshop':workshop}
                if info.get('name'):pkg_entry['name']=info['name']
                if info.get('modversion'):pkg_entry['modVersion']=info['modversion']
                lock['packages'][id]=pkg_entry
                for mname in mod_maps(root,self.build['version']):
                    if mname not in discovered_maps:discovered_maps.append(mname)
            if draft.get('autoSyncMaps',True) and discovered_maps:
                merged=[m for m in discovered_maps if m!='Muldraugh, KY']+[m for m in all_maps if m not in discovered_maps and m!='Muldraugh, KY']
                merged.append('Muldraugh, KY')
                lock['maps']=merged
        preflight(lock,self.packages)
        key=checksum(lock);atomic(self.store/'locks'/(key+'.json'),lock)
        s=self.state(name)
        prev_order=[]
        if s['active']:
            try:prev_order=self.lock(s['active'])['order']
            except Exception:prev_order=[]
        if s['active']!=key:
            added=[i for i in lock['order'] if i not in prev_order]
            removed=[i for i in prev_order if i not in lock['order']]
            summary=f'锁定 {len(lock["order"])} 项模组'
            if prev_order:summary+=f'（+{len(added)} / -{len(removed)}）'
            if drifted:summary+=f' · 兼容更新 {len(drifted)} 项'
            s.setdefault('history',[]).append(key)
            s.setdefault('commits',[]).append({
                'key':key,'parent':s['active'],'time':now_iso(),'count':len(lock['order']),
                'added':added[:20],'removed':removed[:20],'summary':summary,'status':'verified' if s['good']==key else 'pending'
            })
            if len(s['commits'])>50:s['commits']=s['commits'][-50:]
            s['active']=key;s['lastRun']=None
        if drifted:s['lastDrift']=drifted
        else:s.pop('lastDrift',None)
        atomic(self.profile(name)/'state.json',s)
        return s
    def rollback(self,name,target_key=None):
        s=self.state(name)
        chosen=target_key or s['good']
        if not chosen:
            # Allow rolling back to previous commit even before explicit good confirmation
            prior=[k for k in reversed(s.get('history',[])) if k!=s['active']]
            if prior:chosen=prior[0]
            else:raise ValueError('本配置还没有可回退的历史记录')
        lock=self.lock(chosen)
        game=lock['game']
        if not (self.store/'runtimes'/checksum(game)).is_dir():
            self.refresh_game()
            if game!=self.build:raise ValueError('本地缺少已验证的游戏构建')
        preflight(lock,self.packages)
        s.setdefault('history',[]).append(chosen)
        s.setdefault('commits',[]).append({
            'key':chosen,'parent':s['active'],'time':now_iso(),'count':len(lock['order']),
            'added':[],'removed':[],'summary':'原子回滚至稳定状态' if chosen==s['good'] else f'回滚至历史提交 {chosen[:8]}',
            'status':'verified' if chosen==s['good'] else 'rollback'
        })
        s['active']=chosen
        if chosen==s['good']:
            s['lastRun']=s['goodRun'];s['progressRun']=s['goodRun']
        else:
            s['lastRun']=None
        atomic(self.profile(name)/'state.json',s)
        return s
    def create_profile(self,name,clone_from=None):
        dest=self.profile(name)
        if (dest/'state.json').is_file():return self.state(name)
        if clone_from:
            src_state=self.state(clone_from)
            s={'name':name,'active':src_state['active'],'good':None,'lastRun':None,'goodRun':None,
               'history':[src_state['active']] if src_state['active'] else [],
               'commits':[{'key':src_state['active'],'parent':None,'time':now_iso(),'count':len(self.lock(src_state['active'])['order']),
                           'added':[],'removed':[],'summary':f'克隆自玩法「{clone_from}」','status':'pending'}] if src_state['active'] else []}
        else:
            s={'name':name,'active':None,'good':None,'lastRun':None,'goodRun':None,'history':[],'commits':[]}
        atomic(dest/'state.json',s)
        return s
    def idle(self):
        if self.process:
            name,run,child,_=self.process
            if child.poll() is None:raise ValueError('请先退出正在运行的隔离游戏')
            self.inspect(name);self.process=None
    def runtime(self):
        # Zero-copy hardlink mirror (falling back to copy across volumes): original Steam installation stays 100% untouched.
        dest=self.store/'runtimes'/checksum(self.build)
        if dest.is_dir():return dest
        same_drive=Path(self.game).drive.lower()==dest.drive.lower()
        with trace_span('fs.runtime','build_isolated_runtime',target=str(dest),reason='同盘硬链接构建独立只读运行镜像' if same_drive else '跨盘复制构建独立只读运行镜像',attrs={'same_drive':same_drive}):
            dest.parent.mkdir(parents=True,exist_ok=True)
            with tempfile.TemporaryDirectory(dir=dest.parent) as tmp:
                image=Path(tmp)/'game'
                copy_or_hardlink_tree(self.game,image,reject_links=True)
                if read_file(image/'projectzomboid.jar')!=self.build['gameJar']:raise ValueError('建立隔离镜像期间游戏版本发生变化')
                image.rename(dest)
            return dest
    def mount(self,package,destination):
        # A junction may be writable. Only mount a replaceable materialization, never
        # the canonical package, Workshop directory, or original game installation.
        source=self.packages/digest(package)
        mounts=self.store/'mount-cache';mounts.mkdir(parents=True,exist_ok=True)
        view=mounts/package
        stamp_file=mounts/(package+'.clean.sha256')
        if tree(source)!=package:raise ValueError('锁定的模组缓存校验失败')
        expected_view=stamp_file.read_text(encoding='ascii').strip() if stamp_file.is_file() else package
        if view.is_dir() and tree(view)!=expected_view:
            view.rename(mounts/(package+'.modified-'+uuid.uuid4().hex))
        if not view.exists():
            with trace_span('fs.mount_prep',f'materialize_mount:{package[:12]}',target=str(destination),reason='初始化独立挂载视图并自动修复脏 mod.info 语法') as msp:
                with tempfile.TemporaryDirectory(dir=mounts) as tmp:
                    fresh=Path(tmp)/'view';fresh.mkdir()
                    if tree(source,fresh,hardlink=False)!=package:raise ValueError('建立挂载副本时文件发生变化')
                    repaired=sanitize_mounted_modinfos(fresh)
                    clean_hash=tree(fresh)
                    stamp_file.write_text(clean_hash,encoding='ascii')
                    fresh.rename(view)
                msp.update_attrs({'rebuilt':True,'repaired_modinfos':repaired})
        if os.name=='nt':
            import _winapi
            _winapi.CreateJunction(str(view.resolve()),str(destination.resolve()))
        else:destination.symlink_to(view.resolve(),target_is_directory=True)
    def unmount(self,run):
        mods=run/'data/mods'
        if not mods.is_dir():return
        cache_root=(self.store/'mount-cache').resolve()
        for entry in mods.glob('pkg-*'):
            if linked(entry):
                try:
                    resolved_ok=entry.resolve().parent==cache_root
                except OSError:
                    resolved_ok=True
                if resolved_ok:
                    if os.name=='nt':entry.rmdir()
                    else:entry.unlink()
    def launch(self,name,subset=None):
        s=self.state(name)
        if not s['active']:raise ValueError('请先采纳推荐方案')
        lock=self.lock(s['active'])
        runtime=self.store/'runtimes'/checksum(lock['game'])
        marker_file=runtime.parent/(runtime.name+'.marker.json')
        if runtime.is_dir() and marker_file.is_file():
            marker=checked(json.loads(marker_file.read_bytes()),r'\d{1,4}_\d{1,4}','构建重置标记无效')
            if read_file(runtime/'projectzomboid.jar')!=lock['game']['gameJar']:raise ValueError('独立游戏副本完整性校验失败')
        else:
            self.refresh_game()
            if lock['game']!=self.build:raise ValueError('本地缺少此锁文件对应的游戏版本')
            marker=self.marker
        if subset is not None:
            if not set(subset)<=set(lock['order']):raise ValueError('排查范围超出锁定组合')
            constraints=preflight(lock,self.packages);included=set(subset)
            while True:
                deps={r['to'] for r in constraints if r['type']=='requires' and r['from'] in included}
                if deps<=included:break
                included.update(deps)
            kept_maps=lock['maps']
            lock=dict(lock,intent={},order=[i for i in lock['order'] if i in included],maps=kept_maps,packages={i:lock['packages'][i] for i in included})
        if lock['order']:preflight(lock,self.packages)
        if not marker_file.exists() or not runtime.is_dir():
            runtime=self.runtime();atomic(marker_file,marker)
        # Keep stock legacy loaded.txt outside the private runtime's startup seed directory.
        legacy = runtime / 'mods' / 'loaded.txt'
        if legacy.is_file():
            legacy.replace(runtime.parent / (runtime.name + '.legacy-loaded.txt'))
        profile=self.profile(name);runid=uuid.uuid4().hex
        run=profile/'runs'/runid;data=run/'data';mods=data/'mods';mods.mkdir(parents=True)
        try:
            # Trial sessions run in a clean isolated sandbox so bisect never mutates real saves
            base=None if subset is not None else (s.get('progressRun') or s['goodRun'])
            if base:
                old=profile/'runs'/base/'data'
                if old.is_dir():
                    for child in old.iterdir():
                        if child.name in ('mods','Workshop','Logs','console.txt','logs.zip') or linked(child):continue
                        if child.is_dir():shutil.copytree(child,data/child.name,ignore=skip_links)
                        elif child.is_file():shutil.copy2(child,data/child.name)
            with trace_span('fs.mount_batch','mount_session_packages',target=str(mods),reason='通过 NTFS Junction 批量挂载当前会话模组槽位',attrs={'slot_count':len(lock['order'])}):
                for i,id in enumerate(lock['order']):
                    self.mount(lock['packages'][id]['sha256'],mods/f'pkg-{i:04d}')
            (mods/f'reset-mods-{marker}.txt').write_text('isolated profile',encoding='utf-8')
            (mods/'default.txt').write_text(config_text(lock['order'],lock['maps'],lock['game']['version']),encoding='utf-8')
            argv=[str(runtime/'ProjectZomboid64.exe'),'-nosteam','-modfolders','mods','-cachedir='+str(data)]
            with trace_span('proc.launch','spawn_projectzomboid64',target=str(runtime/'ProjectZomboid64.exe'),reason='启动独立 -cachedir 隔离游戏进程',attrs={'mod_count':len(lock['order']),'trial':bool(subset is not None)}) as lsp:
                with (run/'launcher.log').open('wb') as log:
                    child=subprocess.Popen(argv,cwd=runtime,stdout=log,stderr=subprocess.STDOUT)
                lsp.set_attr('pid',child.pid)
            self.process=(name,runid,child,subset is not None)
            atomic(run/'session.json',{'lock':s['active'],'pid':child.pid,'trial':subset is not None,'order':lock['order'],'startedAt':now_iso()})
            s['lastRun']=runid;atomic(profile/'state.json',s)
            return s
        except Exception:
            if not (run/'session.json').exists() and not self.process:force_rmtree(run)
            raise
    def _finalize_session(self,name,s,run,session,code):
        self.unmount(run)
        session['exit']=code
        session['endedAt']=now_iso()
        session['rosterOK']=matches_loaded_order(run/'data/console.txt',session['order'])
        atomic(run/'session.json',session)
        has_save=any((run/'data/Saves').glob('*/*/map_ver.bin'))
        for c in s.get('commits',[]):
            if c['key']==session.get('lock'):
                if code!=0:c['status']='crashed'
                elif not session['trial'] and session['rosterOK'] and has_save:c['status']='verified'
        if code==0 and not session['trial'] and session['rosterOK'] and has_save:
            s['progressRun']=s['lastRun']
            # Auto-checkpoint first verified clean save session if no good checkpoint exists yet
            if not s.get('good'):
                s['good']=session['lock']
                s['goodRun']=s['lastRun']
        atomic(self.profile(name)/'state.json',s)
    def inspect(self,name):
        s=self.state(name)
        saves_count=0
        base_run=s.get('progressRun') or s.get('goodRun') or s.get('lastRun')
        if base_run:
            saves_dir=self.profile(name)/'runs'/base_run/'data/Saves'
            if saves_dir.is_dir():
                saves_count=sum(1 for _ in saves_dir.glob('*/*/map_ver.bin'))
        info={'running':False,'ended':False,'confirmed':False,'suspects':[],'firstError':None,'fatalCrash':False,'trial':False,'savesCount':saves_count}
        if s['lastRun']:
            run=self.profile(name)/'runs'/s['lastRun']
            session_file=run/'session.json'
            if session_file.is_file():
                session=json.loads(session_file.read_bytes())
                if self.process and self.process[:2]==(name,s['lastRun']):
                    code=self.process[2].poll()
                    if code is not None and 'exit' not in session:
                        self._finalize_session(name,s,run,session,code)
                        s=self.state(name)
                    info['running']=code is None
                elif 'exit' not in session:
                    # Recover orphaned session if manager restarted while game ran
                    alive=pid_alive(session.get('pid',0))
                    info['running']=alive
                    if not alive:
                        roster=matches_loaded_order(run/'data/console.txt',session['order'])
                        self._finalize_session(name,s,run,session,0 if roster else -1)
                        s=self.state(name)
                info['ended']='exit' in session;info['exit']=session.get('exit');info['trial']=session['trial']
                info['confirmed']=bool(s['goodRun'] and s['goodRun']==s['lastRun'])
                if info['ended']:
                    info['rosterOK']=session.get('rosterOK',False)
                    names_map={}
                    try:
                        lock=self.lock(session['lock'])
                        names_map={mid:pkg.get('name',mid) for mid,pkg in lock.get('packages',{}).items()}
                    except Exception:pass
                    clues=parse_crash_clues(run/'data',session['order'],names_map)
                    info['suspects']=clues['suspects']
                    info['firstError']=clues['firstError']
                    info['fatalCrash']=clues['fatal'] or (info.get('exit') not in (None,0))
        return dict(s,**info)
    def confirm(self,name):
        info=self.inspect(name)
        if not info['ended'] or info['trial'] or info.get('exit')!=0:raise ValueError('需要完整组合已结束的正常游戏会话，并由玩家确认成功进入存档')
        s=self.state(name)
        if not info.get('rosterOK'):raise ValueError('游戏日志未证实完整的模组加载顺序，不能设为可玩。')
        data=self.profile(name)/'runs'/s['lastRun']/'data'
        if not (data/'console.txt').is_file() or not any((data/'Saves').glob('*/*/map_ver.bin')):
            raise ValueError('缺少本轮独立游戏日志或存档证据，暂不能设为回退点')
        s['good']=s['active'];s['goodRun']=s['lastRun']
        for c in s.get('commits',[]):
            if c['key']==s['active']:c['status']='verified'
        atomic(self.profile(name)/'state.json',s);return s

    def uninstall_mods(self,mod_ids,clean_residuals=True,unsubscribe=True,zomboid_home=None):
        """Cleanly uninstall selected mods and optionally purge caches, config refs, and Lua residuals."""
        self.idle()
        protected_suite={'PZPlannerMenu','PZPlannerCore','PZWorkshopIndex'}
        target_set={modid(m) for m in mod_ids if m and m not in protected_suite}
        if not target_set:
            raise ValueError('请至少选择一个可卸载的第三方模组')
        if not self.roots or not self.game:
            self.scan(include_files=False)
        _,libs=self.install()
        companion=(Path(__file__).resolve().parents[2]/'companion/mods').resolve()
        synced=self.store/'steamcmd/steamapps/workshop/content/108600'
        allowed_bases=[p.resolve() for p in [*libs,synced] if p.exists() and not linked(p) and p.resolve()!=companion]

        def is_safe_mod_path(p):
            if not p.exists() or linked(p):return False
            rp=p.resolve()
            if rp==companion or rp.is_relative_to(companion):return False
            return any(rp!=base and rp.is_relative_to(base) for base in allowed_bases)

        # Map all installed mod roots -> mod IDs
        root_ids={}
        root_workshop={}
        for uri,(root,witem) in list(self.roots.items()):
            for p in [root/'mod.info',*(d/'mod.info' for d in root.iterdir() if d.is_dir() and not linked(d))]:
                if p.is_file() and not linked(p):
                    mid=fields(p).get('id','').lstrip('\\').strip()
                    if mid:
                        root_ids.setdefault(root,set()).add(mid)
                        root_workshop[root]=witem

        removed_dirs=[]
        removed_ids=set()
        removed_maps=set()
        candidate_hashes=set()
        unsub_items=set()

        # Group roots to handle single-mod vs multi-mod Workshop bundles safely
        matching_roots=[r for r,mids in root_ids.items() if mids & target_set]
        processed_parents=set()
        for root in matching_roots:
            if not root.exists() or not is_safe_mod_path(root):
                continue
            witem=root_workshop.get(root,'')
            try:
                candidate_hashes.add(tree(root))
            except Exception:
                pass
            if self.build:
                try:
                    removed_maps.update(m for m in mod_maps(root,self.build['version']) if m!='Muldraugh, KY')
                except Exception:
                    pass
            removed_ids.update(root_ids.get(root,set()) & target_set)

            if witem and root.parent.name=='mods':
                item_dir=root.parents[1]
                if item_dir in processed_parents:
                    continue
                # Check if ALL sub-mods inside this Workshop item are being uninstalled
                sibling_mods=[d for d in (item_dir/'mods').iterdir() if d.is_dir() and not linked(d)] if (item_dir/'mods').is_dir() else []
                sibling_ids=set()
                for sib in sibling_mods:
                    if sib in root_ids:
                        sibling_ids.update(root_ids[sib])
                    else:
                        for mp in sib.rglob('mod.info'):
                            if mp.is_file():
                                mid=fields(mp).get('id','').lstrip('\\').strip()
                                if mid:sibling_ids.add(mid)
                if sibling_ids and sibling_ids<=target_set and is_safe_mod_path(item_dir):
                    force_rmtree(item_dir)
                    processed_parents.add(item_dir)
                    removed_dirs.append(str(item_dir))
                    unsub_items.add(witem)
                else:
                    force_rmtree(root)
                    removed_dirs.append(str(root))
            else:
                force_rmtree(root)
                removed_dirs.append(str(root))

        # Even if mod files were already missing on disk, still allow residual cleanup for target_set
        unsubscribed=[]
        if unsubscribe and unsub_items and self.game:
            unsubscribed=_try_steam_unsubscribe(self.game,sorted(unsub_items))

        residuals_count=0
        if clean_residuals:
            # 1. Clean sources.json index
            index_file=self.store/'sources.json'
            if index_file.is_file():
                try:
                    smap=json.loads(index_file.read_bytes())
                    before_len=len(smap)
                    for mid in target_set:smap.pop(mid,None)
                    if len(smap)!=before_len:
                        atomic(index_file,smap)
                        residuals_count+=before_len-len(smap)
                except Exception:
                    pass

            # 2. Clean unreferenced content-addressed packages & mount-cache views
            kept_hashes=set()
            for st_file in (self.store/'profiles').glob('*/state.json'):
                try:
                    st=json.loads(st_file.read_bytes())
                    for lkey in (st.get('good'),):
                        if lkey:
                            lk=self.lock(lkey)
                            for mid,pkg in lk.get('packages',{}).items():
                                if mid not in target_set:
                                    kept_hashes.add(pkg.get('sha256',''))
                except Exception:
                    pass
            mounts_dir=self.store/'mount-cache'
            for h in candidate_hashes:
                if h and h not in kept_hashes:
                    pkg_dir=self.packages/h
                    if pkg_dir.is_dir():
                        force_rmtree(pkg_dir)
                        residuals_count+=1
                    if mounts_dir.is_dir():
                        for mentry in mounts_dir.glob(h+'*'):
                            if mentry.is_dir():force_rmtree(mentry)
                            else:mentry.unlink(missing_ok=True)
                            residuals_count+=1

            # 3. Scrub ghost mod/map references from Zomboid/mods/default.txt (never touches Saves!)
            zhome=Path(zomboid_home) if zomboid_home else (Path.home()/'Zomboid')
            default_txt=zhome/'mods/default.txt'
            if default_txt.is_file() and not linked(default_txt):
                raw_txt=default_txt.read_text(encoding='utf-8-sig',errors='replace')
                kept_lines=[]
                changed_txt=False
                for line in raw_txt.splitlines(keepends=True):
                    m_mod=re.match(r'^\s*mod\s*=\s*\\?(.+?)\s*,?\s*$',line)
                    if m_mod and m_mod[1].strip() in target_set:
                        changed_txt=True;residuals_count+=1;continue
                    m_map=re.match(r'^\s*map\s*=\s*(.+?)\s*,?\s*$',line)
                    if m_map and m_map[1].strip() in removed_maps:
                        changed_txt=True;residuals_count+=1;continue
                    kept_lines.append(line)
                if changed_txt:
                    default_txt.write_text(''.join(kept_lines),encoding='utf-8')

            # 4. Clean mod-specific Lua config/cache residuals in Zomboid/Lua (never touches Saves!)
            lua_dir=zhome/'Lua'
            if lua_dir.is_dir() and not linked(lua_dir):
                low_targets={m.lower() for m in target_set if re.fullmatch(r'[A-Za-z0-9_.\-]{2,120}',m)}
                for child in list(lua_dir.iterdir()):
                    if linked(child):continue
                    cname=child.name.lower()
                    cstem=child.stem.lower()
                    if child.is_dir() and cname in low_targets:
                        force_rmtree(child);residuals_count+=1
                    elif child.is_file() and child.suffix.lower() in ('.ini','.cfg','.json','.txt','.xml') and (
                        cstem in low_targets or any(cstem==f'{t}_config' or cstem==f'{t}_settings' for t in low_targets)
                    ):
                        child.unlink(missing_ok=True);residuals_count+=1

        return {
            'removedIds':sorted(removed_ids | target_set),
            'removedDirsCount':len(removed_dirs),
            'residualsCleaned':residuals_count,
            'unsubscribed':unsubscribed
        }


def _try_steam_unsubscribe(game_dir,workshop_ids):
    """Best-effort unsubscribe via steam_api64.dll in an isolated short-lived subprocess."""
    if os.name!='nt' or not workshop_ids:return []
    dll=Path(game_dir)/'steam_api64.dll'
    if not dll.is_file():return []
    script=(
        "import ctypes, json, os, sys, time\n"
        "dll_path, ids = sys.argv[1], json.loads(sys.argv[2])\n"
        "lib = ctypes.CDLL(dll_path)\n"
        "ok = False\n"
        "try:\n"
        "    init_flat = getattr(lib, 'SteamAPI_InitFlat', None)\n"
        "    if init_flat:\n"
        "        buf = ctypes.create_string_buffer(1024)\n"
        "        ok = (init_flat(buf) == 0)\n"
        "    else:\n"
        "        init_fn = getattr(lib, 'SteamAPI_Init')\n"
        "        init_fn.restype = ctypes.c_bool\n"
        "        ok = bool(init_fn())\n"
        "except Exception:\n"
        "    ok = False\n"
        "if not ok: print('[]'); raise SystemExit(0)\n"
        "done_ids = []\n"
        "try:\n"
        "    ugc_fn = None\n"
        "    for v in ('v021','v020','v018','v017','v016','v015','v014'):\n"
        "        ugc_fn = getattr(lib, f'SteamAPI_SteamUGC_{v}', None)\n"
        "        if ugc_fn: break\n"
        "    if ugc_fn:\n"
        "        ugc_fn.restype = ctypes.c_void_p\n"
        "        ugc = ugc_fn()\n"
        "        unsub = getattr(lib, 'SteamAPI_ISteamUGC_UnsubscribeItem')\n"
        "        unsub.argtypes = [ctypes.c_void_p, ctypes.c_uint64]\n"
        "        unsub.restype = ctypes.c_uint64\n"
        "        run_cb = getattr(lib, 'SteamAPI_RunCallbacks', None)\n"
        "        for wid in ids:\n"
        "            if unsub(ugc, int(wid)): done_ids.append(wid)\n"
        "        if run_cb:\n"
        "            for _ in range(6): run_cb(); time.sleep(0.05)\n"
        "finally:\n"
        "    try: lib.SteamAPI_Shutdown()\n"
        "    except Exception: pass\n"
        "print(json.dumps(done_ids))\n"
    )
    env_vars=os.environ.copy()
    env_vars['SteamAppId']='108600'
    env_vars['SteamGameId']='108600'
    try:
        import sys
        res=subprocess.run(
            [sys.executable,'-B','-c',script,str(dll),json.dumps([str(x) for x in workshop_ids[:50]])],
            env=env_vars,capture_output=True,text=True,timeout=6,creationflags=0x08000000
        )
        last=(res.stdout or '').strip().splitlines()[-1:]
        return json.loads(last[0]) if last else []
    except Exception:
        return []

def skip_links(folder,names):
    return [name for name in names if linked(Path(folder)/name)]

def matches_loaded_order(log,order):
    if not log.is_file():return False
    loaded=[]
    saw_stage=False
    with log.open(encoding='utf8',errors='replace') as stream:
        for line in stream:
            if re.search(r'>\s*Loading Mods\s*$',line):
                loaded=[];saw_stage=True
            match=re.match(r'LOG\s*:\s*Mod\s+.*?>\s*loading\s+(.+?)\s*$',line)
            if match and saw_stage:loaded.append(match[1])
    return saw_stage and loaded==order
