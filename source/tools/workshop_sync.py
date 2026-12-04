"""Fetch one or multiple Steam Workshop packages into the isolated manager cache via SteamCMD (with full tracing)."""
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
from telemetry_tracer import trace_span

_STEAMCMD_LOCK = threading.Lock()


def ensure_steamcmd(store):
    directory = Path(store) / 'steamcmd'
    directory.mkdir(parents=True, exist_ok=True)
    exe = directory / ('steamcmd.exe' if os.name == 'nt' else 'steamcmd.sh')
    if exe.is_file():
        return directory, exe
    url = 'https://steamcdn-a.akamaihd.net/client/installer/steamcmd.zip'
    with trace_span(
        'http.outbound',
        'GET steamcmd.zip',
        target=url,
        reason='首次初始化下载官方 SteamCMD 客户端压缩包'
    ) as sp:
        with urllib.request.urlopen(url, timeout=45) as response:
            status_code = getattr(response, 'status', 200)
            raw = response.read(16 * 1024 * 1024 + 1)
        sp.update_attrs({'http_status': status_code, 'rx_bytes': len(raw)})
        if len(raw) > 16 * 1024 * 1024:
            raise ValueError('SteamCMD 安装包大小异常')
        with zipfile.ZipFile(io.BytesIO(raw)) as archive:
            payload = archive.read('steamcmd.exe')
        with tempfile.NamedTemporaryFile(dir=directory, delete=False) as f:
            f.write(payload)
            tmp = Path(f.name)
        tmp.replace(exe)
        sp.set_attr('extracted_exe_bytes', len(payload))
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
        return {'downloaded': {}, 'failed': []}

    with trace_span(
        'proc.steamcmd',
        'steamcmd.fetch_batch',
        target=','.join(clean_items),
        reason='启动 SteamCMD 单会话批量拉取创意工坊模组文件',
        attrs={'requested_items': clean_items, 'item_count': len(clean_items)}
    ) as sp:
        with _STEAMCMD_LOCK:
            directory, exe = ensure_steamcmd(store)
            args = [str(exe), '+login', 'anonymous']
            for wid in clean_items:
                args.extend(['+workshop_download_item', '108600', wid, 'validate'])
            args.append('+quit')

            creationflags = 0x08000000 if os.name == 'nt' else 0  # CREATE_NO_WINDOW
            log_path = directory / 'latest-download.log'
            events = queue.Queue()
            session_t0 = time.perf_counter_ns()
            item_elapsed_ms = {}

            with log_path.open('wb') as log_file:
                proc = subprocess.Popen(
                    args,
                    cwd=directory,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    creationflags=creationflags
                )
                sp.set_attr('pid', proc.pid)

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
                            item_elapsed_ms[wid] = round((time.perf_counter_ns() - session_t0) / 1_000_000, 1)
                            deadline = time.monotonic() + timeout_per_item
                            if len(finished) >= len(clean_items):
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
                            sp.set_reason(f'SteamCMD 超过 {timeout_per_item}s 无进展超时终止')
                            raise ValueError('SteamCMD 下载超时，请检查网络连接后重试')

            exit_code = proc.poll()
            results = {}
            failed = []
            base = directory / 'steamapps/workshop/content/108600'
            for wid in clean_items:
                out = base / wid
                if (out / 'mods').is_dir():
                    results[wid] = out
                else:
                    failed.append(wid)

            log_tail = ''
            if failed and log_path.is_file():
                try:
                    lines = log_path.read_text(encoding='utf-8', errors='replace').splitlines()
                    log_tail = '\n'.join(lines[-12:])[:1200]
                except OSError:
                    pass

            sp.update_attrs({
                'exit_code': exit_code,
                'downloaded_ids': list(results.keys()),
                'failed_ids': failed,
                'item_cumulative_ms': item_elapsed_ms,
                **({'log_tail': log_tail} if log_tail else {})
            })
            if failed and not results:
                sp.set_reason('SteamCMD 未能成功拉取任何请求条目（可能作者限制匿名拉取或网络阻断）')
                raise ValueError(
                    f'Steam 未能匿名下载创意工坊条目 {", ".join(failed)}（可能作者限制了匿名下载或网络受阻，可在弹窗点击「Steam 打开」订阅）。'
                )
            return {'downloaded': results, 'failed': failed}


def fetch(store, item):
    res = fetch_batch(store, [item])
    out = res['downloaded'].get(str(item))
    if not out:
        raise ValueError(f'Steam 未能提供 Workshop {item}，请检查网络或订阅权限')
    return out
