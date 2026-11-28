"""Fetch a numerically identified Workshop package into the private manager cache."""
import io
from pathlib import Path
import re
import subprocess
import tempfile
import urllib.request
import zipfile

def fetch(store,item):
    if not isinstance(item,str) or not re.fullmatch(r'[0-9]{1,20}',item):raise ValueError('缺少有效 Workshop ID')
    directory=store/'steamcmd';directory.mkdir(parents=True,exist_ok=True)
    exe=directory/'steamcmd.exe'
    if not exe.is_file():
        url='https://steamcdn-a.akamaihd.net/client/installer/steamcmd.zip'
        with urllib.request.urlopen(url,timeout=45) as response:
            raw=response.read(16*1024*1024+1)
        if len(raw)>16*1024*1024:raise ValueError('SteamCMD 安装包过大')
        with zipfile.ZipFile(io.BytesIO(raw)) as archive:
            payload=archive.read('steamcmd.exe')
        with tempfile.NamedTemporaryFile(dir=directory,delete=False) as f:
            f.write(payload);tmp=Path(f.name)
        tmp.replace(exe)
    out=directory/'steamapps/workshop/content/108600'/item
    with (directory/'latest-download.log').open('wb') as log:
        job=subprocess.run([str(exe),'+login','anonymous','+workshop_download_item','108600',item,'validate','+quit'],
                           cwd=directory,stdout=log,stderr=subprocess.STDOUT,timeout=1800)
    if job.returncode or not (out/'mods').is_dir():
        raise ValueError('Steam 未能提供 Workshop '+item+'，请检查网络或订阅权限')
    return out
