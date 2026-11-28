"""Fetch one or multiple Steam Workshop packages into the isolated manager cache via SteamCMD."""
import io
import os
from pathlib import Path
import queue
import re
import subprocess
import tempfile
import threading
import time
import urllib.request
import zipfile

_STEAMCMD_LOCK = threading.Lock()


def ensure_steamcmd(store):
    directory = Path(store) / 'steamcmd'
    directory.mkdir(parents=True, exist_ok=True)
    exe = directory / ('steamcmd.exe' if os.name == 'nt' else 'steamcmd.sh')
    if exe.is_file():
        return directory, exe
    url = 'https://steamcdn-a.akamaihd.net/client/installer/steamcmd.zip'
    with urllib.request.urlopen(url, timeout=45) as response:
        raw = response.read(16 * 1024 * 1024 + 1)
    if len(raw) > 16 * 1024 * 1024:
        raise ValueError('SteamCMD 安装包大小异常')
    with zipfile.ZipFile(io.BytesIO(raw)) as archive:
        payload = archive.read('steamcmd.exe')
    with tempfile.NamedTemporaryFile(dir=directory, delete=False) as f:
        f.write(payload)
        tmp = Path(f.name)
    tmp.replace(exe)
    return directory, exe


def fetch_batch(store, items, timeout_per_item=900):
    """Download multiple Workshop item IDs in a single anonymous SteamCMD session."""
    clean_items = []
    for item in items:
        s = str(item).strip()
        if not re.fullmatch(r'[0-9]{1,20}', s):
            raise ValueError(f'无效的创意工坊 ID：{item}')
        if s not in clean_items:
            clean_items.append(s)
    if not clean_items:
        return {}

    with _STEAMCMD_LOCK:
        directory, exe = ensure_steamcmd(store)
        args = [str(exe), '+login', 'anonymous']
        for wid in clean_items:
            args.extend(['+workshop_download_item', '108600', wid, 'validate'])
        args.append('+quit')

        creationflags = 0x08000000 if os.name == 'nt' else 0  # CREATE_NO_WINDOW
        log_path = directory / 'latest-download.log'
        events = queue.Queue()

        with log_path.open('wb') as log_file:
            proc = subprocess.Popen(
                args,
                cwd=directory,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                creationflags=creationflags
            )

            def reader():
                try:
                    for raw_line in iter(proc.stdout.readline, b''):
                        log_file.write(raw_line)
                        log_file.flush()
                        line = raw_line.decode('utf-8', errors='replace')
                        m = re.search(r'Downloaded item\s+(\d+)', line)
                        if m:
                            events.put(('done', m[1]))
                finally:
                    try:
                        proc.stdout.close()
                    except Exception:
                        pass

            t = threading.Thread(target=reader, daemon=True)
            t.start()

            finished = set()
            deadline = time.monotonic() + timeout_per_item
            while True:
                try:
                    kind, wid = events.get(timeout=0.3)
                    if kind == 'done':
                        finished.add(wid)
                        deadline = time.monotonic() + timeout_per_item
                        if len(finished) >= len(clean_items):
                            # Give SteamCMD a brief moment to quit cleanly; don't block on stray child handles
                            try:
                                proc.wait(timeout=4)
                            except subprocess.TimeoutExpired:
                                proc.kill()
                            break
                except queue.Empty:
                    if proc.poll() is not None:
                        while not events.empty():
                            k, w = events.get_nowait()
                            if k == 'done':
                                finished.add(w)
                        break
                    if time.monotonic() > deadline:
                        proc.kill()
                        raise ValueError('SteamCMD 下载超时，请检查网络连接后重试')

        results = {}
        failed = []
        base = directory / 'steamapps/workshop/content/108600'
        for wid in clean_items:
            out = base / wid
            if (out / 'mods').is_dir():
                results[wid] = out
            else:
                failed.append(wid)
        if failed and not results:
            raise ValueError(
                f'Steam 未能匿名下载创意工坊条目 {", ".join(failed)}（可能作者限制了匿名下载或网络受阻，可在弹窗点击「唤起 Steam 客户端订阅」）。'
            )
        return {'downloaded': results, 'failed': failed}


def fetch(store, item):
    res = fetch_batch(store, [item])
    out = res['downloaded'].get(str(item))
    if not out:
        raise ValueError(f'Steam 未能提供 Workshop {item}，请检查网络或订阅权限')
    return out
