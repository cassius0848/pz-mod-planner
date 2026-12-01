"""Archive selected mod directories and profile files under the portable project."""
import hashlib
import json
import os
from pathlib import Path
import stat
import tempfile
import threading
import uuid
from datetime import datetime

BLOCK = 1024 * 1024
ROOT = Path(__file__).resolve().parents[2]
STORE = ROOT / 'snapshots'
LOCAL_TMP = ROOT / 'cache' / 'tmp'
LOCAL_TMP.mkdir(parents=True, exist_ok=True)
os.environ['TEMP'] = os.environ['TMP'] = str(LOCAL_TMP)
tempfile.tempdir = str(LOCAL_TMP)


def read_file(path, destination=None):
    before = path.stat()
    digest = hashlib.sha256()
    with path.open('rb') as src:
        while chunk := src.read(BLOCK):
            digest.update(chunk)
            if destination:
                destination.write(chunk)
    after = path.stat()
    if (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
        raise OSError(f'读取时文件发生变化，请稍后重试：{path}')
    return digest.hexdigest()


def linked(path):
    info = path.lstat()
    return path.is_symlink() or bool(getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def inventory(roots, store, archive=False):
    files, dirs = {}, []
    objects = store / 'objects'
    if archive:
        objects.mkdir(parents=True, exist_ok=True)
    for index, original in enumerate(roots, 1):
        root = Path(original)
        if not archive and not root.exists() and not root.is_symlink():
            continue
        if linked(root):
            raise ValueError(f'请选择实际目录：{root}')
        root = root.resolve(strict=True)
        if root.is_relative_to(store) or store.is_relative_to(root):
            raise ValueError('模组来源与快照库目录重叠。')
        prefix = f'{index:02d}-{root.name}'
        def visit(path):
            relative = (Path(prefix) / path.relative_to(root)).as_posix()
            if linked(path):
                raise ValueError(f'检测到链接，无法完整归档：{path}')
            if path.is_dir():
                dirs.append(relative)
                for child in sorted(path.iterdir()):
                    visit(child)
            elif path.is_file():
                if archive:
                    temp = None
                    try:
                        with tempfile.NamedTemporaryFile(dir=objects, delete=False) as dest:
                            temp = Path(dest.name)
                            digest = read_file(path, dest)
                        target = objects / digest
                        if not target.exists():
                            os.replace(temp, target)
                    finally:
                        if temp:
                            temp.unlink(missing_ok=True)
                else:
                    digest = read_file(path)
                files[relative] = digest
            else:
                raise ValueError(f'无法读取：{path}')
        visit(root)
    return files, dirs


def create(roots, store=STORE):
    roots = [str(Path(p).absolute()) for p in roots]
    if not roots:
        raise ValueError('请先添加模组目录或配置文件。')
    files, dirs = inventory(roots, store, True)
    name = datetime.now().strftime('%Y%m%d-%H%M%S') + '-' + uuid.uuid4().hex[:8]
    path = store / (name + '.json')
    tmp = path.with_suffix('.tmp')
    tmp.write_text(json.dumps(dict(roots=roots, files=files, dirs=dirs), ensure_ascii=False), encoding='utf-8')
    tmp.replace(path)
    return path


def compare(path, store=STORE):
    data = json.loads(path.read_text(encoding='utf-8'))
    current, _ = inventory(data['roots'], store)
    old = data['files']
    return ([k for k in current if k not in old], [k for k in old if k not in current],
            [k for k in current if k in old and old[k] != current[k]])


def safe_child(base, name):
    parts = name.split('/')
    if any(not p or p in {'.', '..'} or p.endswith(('.', ' ')) or any(c in p for c in '\\:<>|?*"') or
           getattr(os.path, 'isreserved', lambda n: Path(n).is_reserved())(p) for p in parts):
        raise ValueError(f'无效快照路径：{name}')
    return base.joinpath(*parts)


def restore(path, store=STORE):
    data = json.loads(path.read_text(encoding='utf-8'))
    out = store / 'restored'
    out.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=out) as temp:
        stage = Path(temp) / 'content'
        stage.mkdir()
        for name in data['dirs']:
            safe_child(stage, name).mkdir(parents=True, exist_ok=True)
        for name, digest in data['files'].items():
            if len(digest) != 64 or any(c not in '0123456789abcdef' for c in digest):
                raise ValueError('无效文件指纹')
            dest = safe_child(stage, name)
            dest.parent.mkdir(parents=True, exist_ok=True)
            with dest.open('xb') as target:
                if read_file(store / 'objects' / digest, target) != digest:
                    raise OSError(f'快照内容校验失败：{name}')
        final = out / (path.stem + '-' + uuid.uuid4().hex[:8])
        stage.rename(final)
    return final


def main():
    import tkinter as tk
    from tkinter import filedialog, ttk
    from queue import Queue, Empty
    root = tk.Tk()
    root.title('Project Zomboid · 版本快照')
    root.geometry('760x580')
    frame = ttk.Frame(root, padding=16)
    frame.pack(fill='both', expand=True)
    ttk.Label(frame, text='模组版本快照', font=('Microsoft YaHei', 19)).pack(anchor='w')
    ttk.Label(frame, text='添加要保留的模组目录及 default.txt。快照保存完整文件，可在更新后比较，并恢复到 G 盘独立目录。', wraplength=680).pack(anchor='w', pady=6)
    sources = tk.Listbox(frame, height=5)
    sources.pack(fill='x')
    def add(path):
        if path and path not in sources.get(0, 'end'):
            sources.insert('end', path)
    bar = ttk.Frame(frame)
    bar.pack(fill='x', pady=6)
    ttk.Button(bar, text='添加目录', command=lambda:add(filedialog.askdirectory())).pack(side='left')
    ttk.Button(bar, text='添加配置文件', command=lambda:add(filedialog.askopenfilename())).pack(side='left')
    ttk.Button(bar, text='移除选中项', command=lambda:[sources.delete(i) for i in reversed(sources.curselection())]).pack(side='left')
    ttk.Label(frame, text='已保存的快照').pack(anchor='w')
    choice = ttk.Combobox(frame, state='readonly'); choice.pack(fill='x')
    def refresh():
        names = sorted((p.name for p in STORE.glob('*.json')), reverse=True)
        choice.configure(values=names)
        if names and choice.get() not in names:
            choice.set(names[0])
    refresh()
    actions = ttk.Frame(frame); actions.pack(fill='x', pady=6)
    output = tk.Text(frame, wrap='word'); output.pack(fill='both',expand=True)
    events = Queue()
    def start(action):
        paths = list(sources.get(0, 'end'))
        snapshot = choice.get()
        for button in actions.winfo_children():
            button.configure(state='disabled')
        output.delete('1.0','end'); output.insert('end','正在读取文件…')
        def work():
            try:
                if action == 'create':
                    msg = '已保存：' + str(create(paths))
                elif not snapshot:
                    raise ValueError('请先选择快照。')
                elif action == 'restore':
                    msg = '已校验并恢复至新目录：' + str(restore(STORE / snapshot))
                else:
                    groups = compare(STORE / snapshot)
                    msg = '\n\n'.join(f'{label} · {len(items)}\n'+'\n'.join(items) for label,items in zip(('新增','删除','内容改变'),groups))
            except Exception as exc:
                msg = '操作未完成：' + str(exc)
            events.put(msg)
        threading.Thread(target=work).start()
        def poll():
            try:
                msg = events.get_nowait()
            except Empty:
                root.after(120,poll); return
            output.delete('1.0','end'); output.insert('end',msg)
            for button in actions.winfo_children():
                button.configure(state='normal')
            refresh()
        poll()
    for action,label in [('create','保存快照'),('compare','比较当前文件'),('restore','恢复到新目录')]:
        ttk.Button(actions,text=label,command=lambda a=action:start(a)).pack(side='left')
    root.mainloop()


if __name__ == '__main__':
    main()
