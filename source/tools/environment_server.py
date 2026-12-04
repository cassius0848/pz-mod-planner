"""Single-user localhost bridge for the portable Project Zomboid planner."""
import json
import math
import msvcrt
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from loadout_env import Environments, atomic, checksum, force_rmtree, preflight_report
from telemetry_tracer import (
    collect_environment_snapshot,
    configure_telemetry_dir,
    current_trace_id,
    get_telemetry_store,
    trace_span,
)

ROOT=Path(__file__).resolve().parents[2]
STORE=ROOT/'environments'
configure_telemetry_dir(STORE/'diagnostics')
LOCAL_TMP=ROOT/'cache'/'tmp'
LOCAL_TMP.mkdir(parents=True,exist_ok=True)
os.environ['TEMP']=os.environ['TMP']=str(LOCAL_TMP)
tempfile.tempdir=str(LOCAL_TMP)
env=Environments(STORE)
gate=threading.Lock()
token=secrets.token_urlsafe(32)
notice=''
dashboard=''
hidden_game=None

def preferences():
    file=STORE/'launcher.json'
    return json.loads(file.read_bytes()) if file.is_file() else {'name':'默认玩法','showManager':False}

def quick_play():
    global notice,hidden_game
    pref=preferences()
    name=pref['name']
    try:
        env.idle()
        drift=env.changes_since_good(name)
        if drift:
            notice='启动前需要确认：'+'、'.join(drift)
        else:
            env.launch(name)
            notice=''
            if not pref['showManager']:
                hidden_game=env.process[2]
                return
    except (OSError,ValueError) as error:
        notice=str(error)
    open_app(dashboard)

def menu_event(directory,tick):
    # Only one fixed action is accepted. Never interpret mod-supplied paths or commands.
    if not directory.is_dir() or directory.is_symlink():return False
    request=directory/'pz-planner-open.txt'
    ping=directory/'pz-planner-ready.txt'
    if tick%4==0 and not ping.is_symlink():
        ping.write_text(str(int(time.time())),encoding='ascii')
    if not request.is_file() or request.is_symlink():return False
    fresh=abs(time.time()-request.stat().st_mtime)<15
    with request.open('rb') as f:accepted=f.read(5)==b'open'
    request.unlink()
    return fresh and accepted

def watch_sessions():
    global hidden_game,notice
    tick=0;last_open=0
    while True:
        time.sleep(1);tick+=1
        with gate:
            folders=[Path.home()/'Zomboid/Lua']
            if env.process:
                name,run,child,_=env.process
                folders.append(env.profile(name)/'runs'/run/'data/Lua')
                if child.poll() is not None:
                    state=env.inspect(name);env.process=None
                    if hidden_game is child and (state['exit']!=0 or not state.get('rosterOK')):
                        notice='上次游戏异常退出或模组加载不完整，可一键回退或自动二分排查。'
                        open_app(dashboard)
                    hidden_game=None
            for folder in folders:
                try:
                    if menu_event(folder,tick) and time.monotonic()-last_open>2:
                        open_app(dashboard);last_open=time.monotonic()
                except OSError:continue

def profile_summaries():
    items=[]
    for p in (STORE/'profiles').glob('*/state.json'):
        try:
            st=json.loads(p.read_bytes())
            pname=st.get('name','')
            if not pname:continue
            mod_count=0
            if st.get('active'):
                try:mod_count=len(env.lock(st['active'])['order'])
                except Exception:mod_count=0
            saves_count=0
            base_run=st.get('progressRun') or st.get('goodRun') or st.get('lastRun')
            if base_run:
                sdir=p.parent/'runs'/base_run/'data/Saves'
                if sdir.is_dir():saves_count=sum(1 for _ in sdir.glob('*/*/map_ver.bin'))
            items.append({
                'name':pname,
                'modCount':mod_count,
                'verified':bool(st.get('good') and st.get('good')==st.get('active')),
                'hasRollback':bool(st.get('good') or len(st.get('history',[]))>1),
                'commitsCount':len(st.get('commits',[])),
                'savesCount':saves_count
            })
        except Exception:
            continue
    if not any(x['name']=='默认玩法' for x in items):
        items.append({'name':'默认玩法','modCount':0,'verified':False,'hasRollback':False,'commitsCount':0,'savesCount':0})
    return sorted(items,key=lambda x:(0 if x['name']=='默认玩法' else 1,x['name']))

def public_state(name):
    info=env.inspect(name)
    info['notice']=notice
    info['preferences']=preferences()
    summaries=profile_summaries()
    info['profiles']=[x['name'] for x in summaries]
    info['profileDetails']=summaries
    if info['active']:
        lock=env.lock(info['active'])
        info['order']=lock['order'];info['maps']=lock['maps'];info['version']=lock['game']['version']
        info['rules']=lock['rules'];info['intent']=lock.get('intent',{})
        info['overrides']=lock.get('overrides',[])
        info['preflight']=preflight_report(lock,env.packages)
    path=env.profile(name)/'diagnosis.json'
    if path.is_file():
        d=json.loads(path.read_bytes())
        if d.get('key')==info['active']:info['diagnosis']=d
    return info

def dep_closure(subset,constraints,order):
    included=set(subset)
    while True:
        deps={r['to'] for r in constraints if r['type']=='requires' and r['from'] in included and r['to'] in order}
        if deps<=included:break
        included.update(deps)
    return [i for i in order if i in included]

def dep_dependents(targets,constraints,order):
    dropped=set(targets)
    while True:
        more={r['from'] for r in constraints if r['type']=='requires' and r['to'] in dropped and r['from'] in order}
        if more<=dropped:break
        dropped.update(more)
    return dropped

def estimate_remaining_steps(n):
    return 0 if n<=1 else max(1,int(math.ceil(math.log2(n))))

def advance_bisect(d,order,constraints):
    """DAG-aware logarithmic binary search (ddmin) with crash-log suspect fast-path."""
    candidates=d['candidates']
    keep=d.get('keep',[])
    if len(candidates)<=1:
        d['next']=None
        d['culprits']=list(candidates)
        d['estimatedSteps']=0
        return
    # Fast-path: if crash log pointed to a specific suspect not yet tested by leave-out, test without it first!
    lead=d.get('leadSuspects',[])
    if lead and not d.get('leadChecked'):
        d['leadChecked']=True
        dropped=dep_dependents(lead[:1],constraints,order)
        without_lead=[i for i in order if i not in dropped]
        if 0<len(without_lead)<len(order):
            d['phase']='suspect_check'
            d['checkingSuspect']=list(dropped)
            d['next']=without_lead
            d['estimatedSteps']=1+estimate_remaining_steps(len(candidates))
            return
    # Standard binary halving over topological candidates
    mid=max(1,len(candidates)//2)
    left=candidates[:mid]
    right=candidates[mid:]
    if d.get('phase')!='right_half':
        trial=dep_closure(keep+left,constraints,order)
        # Because candidates is in topological order, left is upward-closed within candidates
        if len(trial)<len(dep_closure(keep+candidates,constraints,order)):
            d['phase']='left_half'
            d['split']=mid
            d['next']=trial
            d['estimatedSteps']=estimate_remaining_steps(len(candidates))
            return
    # Test right half (with its required base dependencies)
    trial_right=dep_closure(keep+right,constraints,order)
    full_pool=dep_closure(keep+candidates,constraints,order)
    if len(trial_right)<len(full_pool):
        d['phase']='right_half'
        d['split']=mid
        d['next']=trial_right
        d['estimatedSteps']=estimate_remaining_steps(len(candidates))
        return
    # When right half pulls in all of left (e.g. ['Core', 'Cars'] where left=['Core'] already passed):
    # left alone passed, and left+right failed, so left becomes fixed context and right is the culprit pool!
    if len(right)==1:
        d['candidates']=right
        d['culprits']=right
        d['next']=None
        d['estimatedSteps']=0
        return
    d['keep']=list(dict.fromkeys(keep+left))
    d['candidates']=right
    d['phase']='init'
    advance_bisect(d,order,constraints)

def diagnosis(name,action,failed=False,skip_baseline=False):
    s=env.inspect(name)
    if not s['active']:raise ValueError('先采纳一个方案，再开始排查')
    lock=env.lock(s['active'])
    order=lock['order']
    constraints=preflight_report(lock,env.packages)['constraints']
    p=env.profile(name)/'diagnosis.json'
    if action=='diagnose':
        suspects=[i for i in s.get('suspects',[]) if i in order]
        d={
            'key':s['active'],
            'total':len(order),
            'candidates':list(order),
            'keep':[],
            'culprits':[],
            'interaction':False,
            'leadSuspects':suspects,
            'leadChecked':False,
            'phase':'baseline',
            'split':0,
            'step':0,
            'estimatedSteps':1+estimate_remaining_steps(len(order)),
            'next':[],
            'tested':[],
            'awaiting':None,
            'baseline':True
        }
        if skip_baseline:
            d['baseline']=False
            advance_bisect(d,order,constraints)
    else:
        if not p.is_file():raise ValueError('尚未初始化排查会话')
        d=json.loads(p.read_bytes())
        if d['key']!=s['active']:raise ValueError('方案已变更，请重新开始排查')
        if action=='trial':
            if d['next'] is None or d['awaiting']:raise ValueError('当前没有可执行的测试')
            new=env.launch(name,d['next']);d['awaiting']=new['lastRun']
        elif action=='feedback':
            if not s['ended'] or d['awaiting']!=s['lastRun']:raise ValueError('请等待本轮隔离游戏退出')
            session=json.loads((env.profile(name)/'runs'/s['lastRun']/'session.json').read_bytes())
            tested=session['order']
            d['awaiting']=None
            d['step']=d.get('step',0)+1
            d['tested'].append({'order':tested,'failed':bool(failed)})
            if d.get('baseline'):
                d['baseline']=False
                if failed:
                    d['next']=None;d['candidates']=[];d['culprits']=[];d['baseFailed']=True;d['estimatedSteps']=0
                else:
                    advance_bisect(d,order,constraints)
            elif d.get('phase')=='suspect_check':
                checked_group=d.get('checkingSuspect',[])
                if not failed:
                    # Removing the crash-log suspect fixed the crash immediately!
                    d['candidates']=checked_group
                    d['phase']='init'
                    if len(checked_group)<=1:
                        d['culprits']=checked_group;d['next']=None;d['estimatedSteps']=0
                    else:
                        d['keep']=[i for i in order if i not in checked_group]
                        advance_bisect(d,order,constraints)
                else:
                    # Still crashed without the suspect: narrow straight to tested!
                    d['candidates']=[i for i in d['candidates'] if i in tested]
                    d['phase']='init'
                    advance_bisect(d,order,constraints)
            elif d.get('phase')=='left_half':
                mid=d.get('split',max(1,len(d['candidates'])//2))
                left=d['candidates'][:mid]
                right=d['candidates'][mid:]
                if failed:
                    # Crash reproduced in left half! Drop right half completely.
                    d['candidates']=[i for i in left if i in tested]
                    d['phase']='init'
                    advance_bisect(d,order,constraints)
                else:
                    # Left half passed! Try right half next, or narrow straight to right if single-branch
                    d['leftPassed']=left
                    d['phase']='right_half'
                    advance_bisect(d,order,constraints)
                    # If advance_bisect couldn't test right_half smaller than full pool, it already narrowed to right!
            elif d.get('phase')=='right_half':
                mid=d.get('split',max(1,len(d['candidates'])//2))
                left=d['candidates'][:mid]
                right=d['candidates'][mid:]
                if failed:
                    # Right half (plus any required base mods from left) reproduced the crash!
                    # Since left alone already passed, the trigger is in right; keep required base deps in keep.
                    needed_from_left=[i for i in left if i in tested]
                    d['keep']=list(dict.fromkeys(d.get('keep',[])+needed_from_left))
                    d['candidates']=[i for i in right if i in tested]
                    d['phase']='init'
                    advance_bisect(d,order,constraints)
                else:
                    # Neither left nor right failed alone -> 2-mod interaction conflict across left & right!
                    d['interaction']=True
                    if d.get('partnerFound'):
                        # Second pass isolated the partner in left; combine both culprits!
                        d['culprits']=d['partnerFound']+right[:1]
                        d['candidates']=d['culprits']
                        d['next']=None
                        d['estimatedSteps']=0
                    elif len(right)==1 and len(left)==1:
                        d['culprits']=left+right
                        d['candidates']=d['culprits']
                        d['next']=None
                        d['estimatedSteps']=0
                    else:
                        # Hold left in keep to isolate the exact interacting mod in right first
                        d['partnerPool']=left
                        d['keep']=list(dict.fromkeys(d.get('keep',[])+left))
                        d['candidates']=right
                        d['phase']='init'
                        advance_bisect(d,order,constraints)
            else:
                advance_bisect(d,order,constraints)
            # If we finished isolating right's interacting mod while partnerPool awaits isolation:
            if d['next'] is None and d.get('interaction') and d.get('partnerPool') and not d.get('partnerFound'):
                isolated_right=list(d['culprits'])
                pool=d.pop('partnerPool')
                d['partnerFound']=isolated_right
                d['keep']=isolated_right
                d['candidates']=pool
                d['culprits']=[]
                d['phase']='init'
                advance_bisect(d,order,constraints)
    atomic(p,d)
    return public_state(name)

def perform(action,p):
    name=p.get('name','默认玩法')
    env.profile(name)
    if action=='quick':
        quick_play()
        return {}
    if action=='shutdown':
        env.idle()
        threading.Thread(target=lambda:(time.sleep(0.1),os._exit(0)),daemon=True).start()
        return {'stopping':True}
    if action=='preferences':
        atomic(STORE/'launcher.json',{'name':name,'showManager':p.get('showManager') is True})
        return public_state(name)
    if action=='scan':
        data=env.scan();return dict(data,state=public_state(name))
    if action=='state':return public_state(name)
    if action=='preflight':
        info=env.inspect(name)
        if not info['active']:raise ValueError('尚未锁定方案')
        return preflight_report(env.lock(info['active']),env.packages)
    if action=='profile_create':
        target=p.get('targetName','').strip()
        clone_from=p.get('cloneFrom')
        env.create_profile(target,clone_from=clone_from)
        return public_state(target)
    if action=='profile_delete':
        target=p.get('targetName','').strip()
        if target=='默认玩法':raise ValueError('默认玩法不可删除')
        if env.process and env.process[0]==target and env.process[2].poll() is None:
            raise ValueError('该配置正在运行游戏，请先退出')
        force_rmtree(env.profile(target))
        return public_state('默认玩法')
    if action=='export':
        info=env.inspect(name);key=info['active']
        if not key:raise ValueError('请先采纳并锁定当前方案')
        lock=env.lock(key)
        verified=bool(info['good']==key and info['goodRun'])
        payload={'format':'pz-share-1','sha256':key,'lock':lock,'publisherVerified':verified,'profileName':name}
        exports_dir=ROOT/'exports'
        exports_dir.mkdir(parents=True,exist_ok=True)
        safe_name=''.join(ch if ch not in '<>:"/\\|?*' else '_' for ch in name).strip() or 'profile'
        atomic(exports_dir/f'{safe_name}-{key[:8]}.pz-lock.json',payload)
        return payload
    if action=='lookup':
        from dependency_sources import find_candidates
        from loadout_env import modid
        id=modid(p['mod']);index=STORE/'sources.json'
        known=json.loads(index.read_bytes()).get(id,[]) if index.is_file() else []
        return find_candidates(id,p.get('parents',[]),local_known=known)
    if action=='resolve_missing':
        from dependency_sources import resolve_missing_batch
        index=STORE/'sources.json'
        known_map=json.loads(index.read_bytes()) if index.is_file() else {}
        return {'items':resolve_missing_batch(p.get('mods',[])[:20],local_known_map=known_map)}
    if action=='diagnostics_query':
        report=get_telemetry_store().query_diagnostics(
            limit_traces=p.get('limit',40),
            status_filter=p.get('status'),
            category_filter=p.get('category')
        )
        report['environment']=collect_environment_snapshot(ROOT,STORE,env.build)
        return report
    if action=='diagnostics_export':
        report=get_telemetry_store().query_diagnostics(limit_traces=120)
        bundle={
            'format':'pz-diagnostics-bundle-1',
            'exportedAt':time.strftime('%Y-%m-%dT%H:%M:%SZ',time.gmtime()),
            'activeProfile':name,
            'environment':collect_environment_snapshot(ROOT,STORE,env.build),
            'serverDiagnostics':report,
            'clientTelemetry':p.get('clientTelemetry',[])[:200]
        }
        exports_dir=ROOT/'exports'
        exports_dir.mkdir(parents=True,exist_ok=True)
        stamp=time.strftime('%Y%m%d-%H%M%S')
        out_path=exports_dir/f'pz-diagnostics-{stamp}.json'
        atomic(out_path,bundle)
        bundle['savedPath']=str(out_path)
        return bundle
    if action=='workshop_search':
        from dependency_sources import search_workshop
        return {'results':search_workshop(str(p.get('query',''))[:120])}
    env.idle()
    if action=='commit':env.commit(name,p['draft'])
    elif action=='import':
        if not env.roots:env.scan()
        lock=p['lock']
        if lock.get('format')=='pz-share-1':
            if checksum(lock['lock'])!=lock['sha256']:raise ValueError('分享文件的内容指纹不一致')
            lock=lock['lock']
        env.commit(name,lock,True,p.get('sync') is True,allow_drift=p.get('allowDrift') is not False)
    elif action=='fetch':
        from workshop_sync import fetch
        from loadout_env import fields, metadata, modid
        id=modid(p['mod']);item=p['item']
        folder=fetch(STORE,item)/'mods'
        supplied=set()
        for root in folder.iterdir():
            if root.is_dir():
                try:supplied.add(fields(metadata(root,env.build['version'])).get('id','').lstrip(chr(92)))
                except ValueError:continue
        if id not in supplied:raise ValueError('该条目未提供适用于当前游戏版本的 '+id)
        return dict(env.scan(),state=public_state(name))
    elif action=='fetch_batch':
        from workshop_sync import fetch_batch
        wids=[str(x) for x in p.get('items',[])[:30]]
        batch_res=fetch_batch(STORE,wids)
        scanned=env.scan()
        return dict(scanned,state=public_state(name),downloaded=list(batch_res['downloaded'].keys()),failed=batch_res['failed'])
    elif action=='uninstall':
        ids=[str(x) for x in p.get('mods',[])[:500]]
        clean_res=p.get('cleanResiduals') is not False
        unsub=p.get('unsubscribe') is not False
        report=env.uninstall_mods(ids,clean_residuals=clean_res,unsubscribe=unsub)
        scanned=env.scan()
        return dict(scanned,state=public_state(name),uninstallReport=report)
    elif action=='rollback':env.rollback(name,target_key=p.get('targetKey'))
    elif action=='launch':env.launch(name)
    elif action=='confirm':env.confirm(name)
    elif action in ('diagnose','trial','feedback'):
        return diagnosis(name,action,p.get('failed') is True,skip_baseline=p.get('skipBaseline') is True)
    else:raise ValueError('未知操作')
    return public_state(name)

class Handler(BaseHTTPRequestHandler):
    def log_message(self,*args):pass
    def reply(self,code,body,mime,extra_headers=None):
        self.send_response(code);self.send_header('Content-Type',mime)
        self.send_header('Cache-Control','no-store');self.send_header('X-Content-Type-Options','nosniff')
        self.send_header('Referrer-Policy','no-referrer')
        for hk,hv in (extra_headers or {}).items():
            self.send_header(hk,str(hv))
        self.send_header('Content-Length',str(len(body)));self.end_headers()
        try:self.wfile.write(body)
        except (BrokenPipeError,ConnectionResetError):pass
    def do_GET(self):
        if self.headers.get('Host')!=self.server.host or self.path!='/':
            self.reply(404,b'','text/plain');return
        with trace_span('api.http','GET /',target='/',reason='加载前端管理页面 HTML') as sp:
            html_bytes=(ROOT/'portable/planner.html').read_bytes()
            sp.update_attrs({'http_status':200,'resp_bytes':len(html_bytes)})
            self.reply(200,html_bytes,'text/html; charset=utf-8',{'X-Trace-Id':current_trace_id()})
    def do_POST(self):
        if self.path!='/environment' or self.headers.get('Host')!=self.server.host or self.headers.get('Origin')!='http://'+self.server.host or not secrets.compare_digest(self.headers.get('X-Planner-Token',''),token):
            self.reply(403,b'{}','application/json');return
        client_tid=self.headers.get('X-Trace-Id','').strip()
        req_t0=time.perf_counter_ns()
        try:
            length=int(self.headers.get('Content-Length','0'))
            if not 0<length<=12*1024*1024:raise ValueError('请求大小无效')
            body=json.loads(self.rfile.read(length))
            act_name=str(body.get('action','unknown'))[:64]
            prof_name=str(body.get('name','默认玩法'))[:64]
            if act_name=='diagnostics_query':
                with gate:result=perform(act_name,body)
                payload=json.dumps(result,ensure_ascii=False).encode()
                srv_ms=round((time.perf_counter_ns()-req_t0)/1_000_000,2)
                self.reply(200,payload,'application/json',{'X-Server-Duration-Ms':srv_ms})
                return
            with trace_span(
                'api.request',
                f'POST /environment [{act_name}]',
                target='/environment',
                trace_id=client_tid or None,
                reason=f'执行前端请求动作 {act_name}',
                attrs={'action':act_name,'profile':prof_name,'req_bytes':length}
            ) as sp:
                tid=current_trace_id()
                with gate:result=perform(act_name,body)
                payload=json.dumps(result,ensure_ascii=False).encode()
                srv_ms=round((time.perf_counter_ns()-req_t0)/1_000_000,2)
                sp.update_attrs({'http_status':200,'resp_bytes':len(payload)})
                self.reply(200,payload,'application/json',{'X-Trace-Id':tid,'X-Server-Duration-Ms':srv_ms})
        except Exception as e:
            srv_ms=round((time.perf_counter_ns()-req_t0)/1_000_000,2)
            err_payload=json.dumps({'error':str(e),'errorType':type(e).__name__,'traceId':client_tid},ensure_ascii=False).encode()
            self.reply(400,err_payload,'application/json',{'X-Trace-Id':client_tid,'X-Server-Duration-Ms':srv_ms})

def open_app(url):
    for path in [Path(os.environ.get('ProgramFiles(x86)',''))/'Microsoft/Edge/Application/msedge.exe',Path(os.environ.get('ProgramFiles',''))/'Google/Chrome/Application/chrome.exe']:
        if path.is_file():
            subprocess.Popen([str(path),'--no-first-run','--disable-sync','--user-data-dir='+str(ROOT/'cache/browser'),'--app='+url]);return
    os.startfile(url)

def code_stamp():
    watched=[Path(__file__).resolve(),Path(__file__).resolve().parent/'loadout_env.py',Path(__file__).resolve().parent/'dependency_sources.py',Path(__file__).resolve().parent/'workshop_sync.py',Path(__file__).resolve().parent/'telemetry_tracer.py']
    return checksum([p.stat().st_mtime_ns for p in watched if p.is_file()])[:16]

def main():
    global dashboard
    quick='--play' in sys.argv[1:]
    stamp=code_stamp()
    STORE.mkdir(parents=True,exist_ok=True)
    guard=(STORE/'service.guard').open('a+b')
    endpoint=STORE/'service.json'
    try:msvcrt.locking(guard.fileno(),msvcrt.LK_NBLCK,1)
    except OSError:
        for _ in range(30):
            try:
                entry=json.loads(endpoint.read_bytes())
                url='http://127.0.0.1:'+str(int(entry['port']))
                if entry.get('stamp')!=stamp:
                    # Stale daemon from an older code version: request graceful shutdown or replace it
                    try:
                        req=urllib.request.Request(url+'/environment',b'{"action":"shutdown"}',headers={'Origin':url,'X-Planner-Token':entry['token'],'Content-Type':'application/json'})
                        with urllib.request.urlopen(req,timeout=2):pass
                    except Exception:pass
                    time.sleep(0.4)
                    try:
                        msvcrt.locking(guard.fileno(),msvcrt.LK_NBLCK,1)
                        break
                    except OSError:pass
                with urllib.request.urlopen(url,timeout=1):pass
                if quick:
                    req=urllib.request.Request(url+'/environment',b'{"action":"quick"}',headers={'Origin':url,'X-Planner-Token':entry['token'],'Content-Type':'application/json'})
                    with urllib.request.urlopen(req,timeout=900):pass
                else:open_app(url+'#env='+entry['token'])
                return
            except (OSError,KeyError,ValueError):time.sleep(.1)
        else:
            raise RuntimeError('已有环境服务正在运行游戏或启动中')
    server=ThreadingHTTPServer(('127.0.0.1',0),Handler)
    server.host='127.0.0.1:'+str(server.server_port)
    atomic(endpoint,{'port':server.server_port,'token':token,'stamp':stamp})
    dashboard='http://'+server.host+'/#env='+token
    threading.Thread(target=watch_sessions,daemon=True).start()
    if quick:
        with gate:quick_play()
    else:open_app(dashboard)
    server.serve_forever()
if __name__=='__main__':main()
