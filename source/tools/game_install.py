"""Read the Steam install and version metadata without invoking the game."""
import hashlib
import os
from pathlib import Path
import re
import zipfile

def discover():
    libraries = [Path(f'{d}:/SteamLibrary') for d in 'CDEFGHIJKLMNOPQRSTUVWXYZ']
    steam = [Path(os.environ.get('ProgramFiles(x86)', 'C:/Program Files (x86)')) / 'Steam']
    if os.name == 'nt':
        import winreg
        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r'Software\Valve\Steam') as key:
                steam.insert(0, Path(winreg.QueryValueEx(key, 'SteamPath')[0]))
        except OSError:
            pass
    for lib in steam + libraries:
        register = lib / 'steamapps/libraryfolders.vdf'
        if register.is_file():
            libraries.extend(Path(s.replace('\\\\', '\\')) for s in re.findall(r'"path"\s*"([^"]+)"', register.read_text(errors='replace')))
    libraries = list(dict.fromkeys(steam + libraries))
    for lib in libraries:
        apps = lib / 'steamapps'
        game = apps / 'common/ProjectZomboid'
        if (game / 'ProjectZomboid64.exe').is_file() and (apps / 'appmanifest_108600.acf').is_file():
            return game, [p for p in dict.fromkeys([l/'steamapps/workshop/content/108600' for l in libraries]+[Path.home()/'Zomboid/mods']) if p.is_dir()]
    raise ValueError('未找到 Steam 版游戏。可继续使用离线组合规划。')


def constant_pool(raw):
    cp = [None]
    i = 10
    while len(cp) < int.from_bytes(raw[8:10], 'big'):
        tag = raw[i]
        i += 1
        if tag == 1:
            size = int.from_bytes(raw[i:i+2], 'big')
            i += 2
            value = raw[i:i+size].decode('utf-8', errors='replace')
        else:
            size = {3:4,4:4,5:8,6:8,7:2,8:2,9:4,10:4,11:4,12:4,15:3,16:2,17:4,18:4,19:2,20:2}[tag]
            value = raw[i:i+size]
        i += size
        cp.append((tag,value))
        if tag in (5,6):
            cp.append(None)
    return cp, i


def version_from_class(raw):
    # Recognize the GameVersion object assigned to Core.gameVersion in a static
    # initializer. Reject unfamiliar bytecode instead of guessing from an old log.
    cp, start = constant_pool(raw)
    def name(index):
        item = cp[index]
        return item[1] if item[0]==1 else name(int.from_bytes(item[1], 'big'))
    def member(index):
        owner, field = (int.from_bytes(cp[index][1][j:j+2],'big') for j in (0,2))
        return name(owner), name(int.from_bytes(cp[field][1][:2], 'big'))
    def number(i):
        if raw[i] == 16: return raw[i+1], i+2
        if 3 <= raw[i] <= 8: return raw[i]-3, i+1
        raise ValueError()
    for idx, obj in enumerate(cp):
        if not obj or obj[0]!=7 or name(idx)!='zombie/core/GameVersion': continue
        pattern = b'\xbb'+idx.to_bytes(2,'big')+b'\x59'
        for match in re.finditer(re.escape(pattern),raw[start:]):
            i=start+match.end()
            try:
                major,i=number(i); minor,i=number(i)
                if raw[i]==19: suffix=name(int.from_bytes(raw[i+1:i+3],'big'));i+=3
                elif raw[i]==18: suffix=name(raw[i+1]);i+=2
                else: continue
                if raw[i]!=183 or raw[i+3]!=179: continue
                if member(int.from_bytes(raw[i+4:i+6],'big'))!=('zombie/core/Core','gameVersion'):continue
                value=f'{major}.{minor}{suffix}'
                if re.fullmatch(r'(41|42)\.\d+(\.\d+)*',value):return value
            except (ValueError,KeyError,TypeError,IndexError):
                continue
    raise ValueError('此游戏构建的精确版本无法识别，隔离启动暂不可用。')


def identity(game):
    acf=(game.parents[1]/'appmanifest_108600.acf').read_text(errors='replace')
    build=re.search(r'"buildid"\s*"(\d+)"',acf)
    if not build:raise ValueError('Steam 构建号缺失')
    jar=game/'projectzomboid.jar'
    with zipfile.ZipFile(jar) as z:
        ver=version_from_class(z.read('zombie/core/Core.class'))
        pool,_=constant_pool(z.read('zombie/GameWindow.class'))
        markers={obj[1] for obj in pool if obj and obj[0]==1 and re.fullmatch(r'\d{1,4}_\d{1,4}',obj[1])}
    if len(markers)!=1:raise ValueError('无法确认此构建的模组重置标记')
    h=hashlib.sha256()
    with jar.open('rb') as f:
        for block in iter(lambda:f.read(1024*1024),b''):h.update(block)
    return {'version':ver,'build':build[1],'gameJar':h.hexdigest()},markers.pop()
