"""Build the 3-package Project Zomboid Steam Workshop In-Game Mod Manager Suite:
1. PZPlannerCore    — Core DAG solver, 9 categories, 3-bucket bulk triage & millisecond telemetry
2. PZWorkshopIndex  — 64-shard offline 75,400+ ModID -> WorkshopID dictionary & Steam Overlay helper
3. PZPlannerMain    — In-Game Main Menu button & minimalist ISUI full-screen Mod Manager workbench

Compiles human-readable UTF-8 Lua sources in source/lua_suite/ into Kahlua2-safe ASCII \\ddd
UTF-8 byte-escaped Lua files (preventing Project Zomboid IndieFileLoader + LexState byte[]
UTF-16 truncation bugs), generates 256x256 PNG badges & workshop.txt, syncs companion/mods/,
and stages ready-to-upload folders into ~/Zomboid/Workshop/.
"""
from __future__ import annotations

import gzip
import json
from pathlib import Path
import shutil
import struct
import zlib

ROOT = Path(__file__).resolve().parents[2]
SEED_GZ = ROOT / "source/crates/core/data/mod-index.json.gz"
LUA_SUITE_SRC = ROOT / "source/lua_suite"
PKG_ROOT = ROOT / "companion/workshop-packages"
COMPANION_MODS = ROOT / "companion/mods"
ZOMBOID_WORKSHOP = Path.home() / "Zomboid/Workshop"

SHARD_COUNT = 64
TOP_POPULAR_LIMIT = 1200

HANDWRITTEN_LUA_MAP = [
    (
        "PZPlannerCore/Telemetry.lua",
        "PZPlannerCore/Contents/mods/PZPlannerCore/common/media/lua/shared/PZPlannerCore/Telemetry.lua",
    ),
    (
        "PZPlannerCore/Categories.lua",
        "PZPlannerCore/Contents/mods/PZPlannerCore/common/media/lua/shared/PZPlannerCore/Categories.lua",
    ),
    (
        "PZPlannerCore/Solver.lua",
        "PZPlannerCore/Contents/mods/PZPlannerCore/common/media/lua/shared/PZPlannerCore/Solver.lua",
    ),
    (
        "PZWorkshopIndex/Lookup.lua",
        "PZWorkshopIndex/Contents/mods/PZWorkshopIndex/common/media/lua/shared/PZWorkshopIndex/Lookup.lua",
    ),
    (
        "PZPlannerMenu/PZPlannerUI.lua",
        "PZPlannerMain/Contents/mods/PZPlannerMenu/common/media/lua/client/PZPlannerUI.lua",
    ),
]


def norm_key(s: str) -> str:
    out = []
    for ch in s:
        o = ord(ch)
        if 65 <= o <= 90:
            out.append(chr(o + 32))
        else:
            out.append(ch)
    return "".join(out)


def shard_index(raw_id: str) -> int:
    total = 0
    pos = 0
    for ch in raw_id:
        b = ord(ch)
        if b < 128:
            if 65 <= b <= 90:
                b += 32
            pos += 1
            total = (total + b * pos) % SHARD_COUNT
    return total


def lua_escape(s: str) -> str:
    """Escape string for Kahlua2 double-quoted literal, encoding non-ASCII as \\ddd UTF-8 bytes."""
    out = []
    for ch in s:
        o = ord(ch)
        if ch == "\\":
            out.append("\\\\")
        elif ch == '"':
            out.append('\\"')
        elif ch == "\r":
            out.append("\\r")
        elif ch == "\n":
            out.append("\\n")
        elif ch == "\t":
            out.append("\\t")
        elif o == 0:
            continue
        elif o < 32 or o == 127:
            out.append(f"\\{o:03d}")
        elif o >= 128:
            for b in ch.encode("utf-8"):
                out.append(f"\\{b:03d}")
        else:
            out.append(ch)
    return "".join(out)


def _match_long_bracket(src: str, pos: int) -> int:
    """If src[pos:] starts with [=*[ return count of '=', else -1."""
    n = len(src)
    if pos >= n or src[pos] != "[":
        return -1
    j = pos + 1
    while j < n and src[j] == "=":
        j += 1
    if j < n and src[j] == "[":
        return j - pos - 1
    return -1


def kahlua_escape_lua_source(src: str) -> str:
    """Transform readable UTF-8 Lua 5.1 source into 100% ASCII source safe for PZ Kahlua2 LexState.

    - Non-ASCII chars inside '...' or "..." become \\ddd 3-digit UTF-8 decimal byte escapes
      (which PZ's LexState.newstring(byte[], "UTF-8") reconstructs into exact UTF-16 Java Strings).
    - Non-ASCII chars inside -- comments become <U+XXXX> so byte truncation never breaks line endings.
    """
    out: list[str] = []
    n = len(src)
    i = 0
    while i < n:
        ch = src[i]
        # 1. Check comment (-- or --[=*[)
        if ch == "-" and i + 1 < n and src[i + 1] == "-":
            eq = _match_long_bracket(src, i + 2)
            if eq >= 0:
                close_pat = "]" + ("=" * eq) + "]"
                end_idx = src.find(close_pat, i + 4 + eq)
                if end_idx == -1:
                    end_idx = n
                else:
                    end_idx += len(close_pat)
                seg = src[i:end_idx]
                out.extend(c if ord(c) < 128 else f"<U+{ord(c):04X}>" for c in seg)
                i = end_idx
                continue
            else:
                end_idx = src.find("\n", i + 2)
                if end_idx == -1:
                    end_idx = n
                seg = src[i:end_idx]
                out.extend(c if ord(c) < 128 else f"<U+{ord(c):04X}>" for c in seg)
                i = end_idx
                continue

        # 2. Check long string [=*[ ... ]=*]
        if ch == "[":
            eq = _match_long_bracket(src, i)
            if eq >= 0:
                close_pat = "]" + ("=" * eq) + "]"
                end_idx = src.find(close_pat, i + 2 + eq)
                if end_idx == -1:
                    raise ValueError("Unclosed Lua long string")
                body = src[i + 2 + eq : end_idx]
                if any(ord(c) >= 128 for c in body):
                    out.append('"' + lua_escape(body) + '"')
                else:
                    out.append(src[i : end_idx + len(close_pat)])
                i = end_idx + len(close_pat)
                continue

        # 3. Check short string "..." or '...'
        if ch in ('"', "'"):
            quote = ch
            out.append(quote)
            i += 1
            while i < n:
                c = src[i]
                if c == "\\":
                    if i + 1 < n:
                        nxt = src[i + 1]
                        if ord(nxt) >= 128:
                            out.append("\\")
                            i += 1
                            continue
                        out.append(c)
                        out.append(nxt)
                        i += 2
                        continue
                    out.append(c)
                    i += 1
                elif c == quote:
                    out.append(quote)
                    i += 1
                    break
                elif ord(c) >= 128:
                    for b in c.encode("utf-8"):
                        out.append(f"\\{b:03d}")
                    i += 1
                else:
                    out.append(c)
                    i += 1
            continue

        if ord(ch) >= 128:
            raise ValueError(f"Unexpected non-ASCII identifier/token {ch!r} outside string/comment")
        out.append(ch)
        i += 1

    compiled = "".join(out)
    assert all(ord(c) < 128 for c in compiled), "Compiled Lua must be 100% pure ASCII"
    return compiled


def compile_handwritten_lua_modules() -> int:
    LUA_SUITE_SRC.mkdir(parents=True, exist_ok=True)
    count = 0
    for src_rel, pkg_rel in HANDWRITTEN_LUA_MAP:
        canonical_src = LUA_SUITE_SRC / src_rel
        pkg_dst = PKG_ROOT / pkg_rel
        if not canonical_src.is_file() and pkg_dst.is_file():
            canonical_src.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(pkg_dst, canonical_src)
        raw_utf8 = canonical_src.read_text(encoding="utf-8")
        safe_ascii = kahlua_escape_lua_source(raw_utf8)
        pkg_dst.parent.mkdir(parents=True, exist_ok=True)
        pkg_dst.write_text(safe_ascii, encoding="ascii")
        count += 1
    return count


# Minimal crisp 5x7 bitmap font for pure-Python 256x256 PNG Workshop preview generation
FONT_5X7 = {
    "A": ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
    "B": ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
    "C": ["01111", "10000", "10000", "10000", "10000", "10000", "01111"],
    "D": ["11110", "10001", "10001", "10001", "10001", "10001", "11110"],
    "E": ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
    "F": ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
    "G": ["01111", "10000", "10000", "10011", "10001", "10001", "01111"],
    "H": ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
    "I": ["11111", "00100", "00100", "00100", "00100", "00100", "11111"],
    "K": ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
    "L": ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
    "M": ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
    "N": ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
    "O": ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
    "P": ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
    "R": ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
    "S": ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
    "T": ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
    "U": ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
    "V": ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
    "W": ["10001", "10001", "10001", "10101", "10101", "11011", "10001"],
    "X": ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
    "Y": ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
    "Z": ["11111", "00001", "00010", "00100", "01000", "10000", "11111"],
    "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
    "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
    "2": ["01110", "10001", "00001", "00110", "01000", "10000", "11111"],
    "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
    "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
    "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
    "6": ["01110", "10000", "11110", "10001", "10001", "10001", "01110"],
    "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
    "+": ["00000", "00100", "00100", "11111", "00100", "00100", "00000"],
    "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
    "/": ["00001", "00010", "00010", "00100", "01000", "01000", "10000"],
    " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
}


def make_badge_png(accent_rgb: tuple[int, int, int], headline: str, subline: str) -> bytes:
    """Render a crisp 256x256 RGBA PNG badge for Steam Workshop preview.png & poster.png."""
    w = h = 256
    ar, ag, ab = accent_rgb
    buf = bytearray(w * h * 4)

    def put_px(x: int, y: int, r: int, g: int, b: int, a: int = 255) -> None:
        if 0 <= x < w and 0 <= y < h:
            idx = (y * w + x) * 4
            buf[idx] = r
            buf[idx + 1] = g
            buf[idx + 2] = b
            buf[idx + 3] = a

    def fill_rect(x0: int, y0: int, rw: int, rh: int, r: int, g: int, b: int) -> None:
        for yy in range(max(0, y0), min(h, y0 + rh)):
            row_off = yy * w * 4
            for xx in range(max(0, x0), min(w, x0 + rw)):
                i = row_off + xx * 4
                buf[i] = r
                buf[i + 1] = g
                buf[i + 2] = b
                buf[i + 3] = 255

    for y in range(h):
        r_bg = 12 + (y * 10) // h
        g_bg = 16 + (y * 14) // h
        b_bg = 24 + (y * 22) // h
        row_off = y * w * 4
        for x in range(w):
            i = row_off + x * 4
            buf[i] = r_bg
            buf[i + 1] = g_bg
            buf[i + 2] = b_bg
            buf[i + 3] = 255

    for t in range(4):
        for x in range(8 + t, w - 8 - t):
            put_px(x, 8 + t, ar, ag, ab)
            put_px(x, h - 9 - t, ar, ag, ab)
        for y in range(8 + t, h - 8 - t):
            put_px(8 + t, y, ar, ag, ab)
            put_px(w - 9 - t, y, ar, ag, ab)

    # Geometric 3-brick puzzle emblem
    fill_rect(76, 40, 104, 24, 38, 178, 108)
    fill_rect(96, 32, 20, 10, 38, 178, 108)
    fill_rect(140, 32, 20, 10, 38, 178, 108)

    fill_rect(60, 72, 136, 26, ar, ag, ab)
    fill_rect(84, 64, 22, 10, ar, ag, ab)
    fill_rect(150, 64, 22, 10, ar, ag, ab)

    fill_rect(76, 106, 104, 24, 224, 158, 46)
    fill_rect(96, 98, 20, 10, 224, 158, 46)
    fill_rect(140, 98, 20, 10, 224, 158, 46)

    def draw_str(text: str, cy: int, scale: int, col: tuple[int, int, int]) -> None:
        s = text.upper()
        char_w = 5 * scale + scale
        total_w = len(s) * char_w - scale
        sx = (w - total_w) // 2
        cr, cg, cb = col
        for ci, ch in enumerate(s):
            glyph = FONT_5X7.get(ch, FONT_5X7[" "])
            gx0 = sx + ci * char_w
            for gy in range(7):
                line = glyph[gy]
                for gx in range(5):
                    if line[gx] == "1":
                        fill_rect(gx0 + gx * scale, cy + gy * scale, scale, scale, cr, cg, cb)

    draw_str("PZ PLANNER", 150, 3, (238, 244, 255))
    draw_str(headline, 184, 3, (min(255, ar + 55), min(255, ag + 55), min(255, ab + 55)))
    draw_str(subline, 218, 2, (162, 180, 206))

    raw_scanlines = bytearray()
    stride = w * 4
    for y in range(h):
        raw_scanlines.append(0)
        raw_scanlines.extend(buf[y * stride : (y + 1) * stride])

    def png_chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0)
    idat = zlib.compress(bytes(raw_scanlines), level=9)
    return b"\x89PNG\r\n\x1a\n" + png_chunk(b"IHDR", ihdr) + png_chunk(b"IDAT", idat) + png_chunk(b"IEND", b"")


def generate_workshop_index_shards() -> dict[str, int]:
    """Generate 64 pure-ASCII Kahlua2-safe hash shards + TopPopular.lua from mod-index.json.gz."""
    if not SEED_GZ.is_file():
        raise FileNotFoundError(f"Missing seed index: {SEED_GZ}")

    with gzip.open(SEED_GZ, "rt", encoding="utf-8") as f:
        raw = json.load(f)

    items = raw.get("items", {})
    sorted_items = sorted(items.items(), key=lambda kv: int(kv[1].get("s", 0)), reverse=True)

    shards: list[dict[str, str]] = [{} for _ in range(SHARD_COUNT)]
    top_lines: list[str] = []
    distinct_keys = 0

    for wid, entry in sorted_items:
        subs = int(entry.get("s", 0))
        mod_ids = [str(m).strip() for m in entry.get("i", []) if str(m).strip()]
        if not mod_ids:
            continue

        if len(top_lines) < TOP_POPULAR_LIMIT:
            joined = ",".join(mod_ids[:6]).replace("|", "/")
            top_lines.append(f"{wid}|{subs}|{joined}")

        packed = f"{wid}|{subs}"
        for mid in mod_ids:
            for key_variant in (norm_key(mid), mid.lower()):
                if not key_variant:
                    continue
                s_idx = shard_index(key_variant)
                bucket = shards[s_idx]
                if key_variant not in bucket:
                    bucket[key_variant] = packed
                    distinct_keys += 1

    base_lua_dir = (
        PKG_ROOT
        / "PZWorkshopIndex/Contents/mods/PZWorkshopIndex/common/media/lua/shared/PZWorkshopIndex"
    )
    shards_dir = base_lua_dir / "shards"
    shards_dir.mkdir(parents=True, exist_ok=True)

    max_shard_entries = 0
    for idx in range(SHARD_COUNT):
        bucket = shards[idx]
        max_shard_entries = max(max_shard_entries, len(bucket))
        lines = [f"-- Auto-generated offline Workshop shard {idx:02d} ({len(bucket)} Mod IDs)\nreturn {{\n"]
        for k in sorted(bucket.keys()):
            v = bucket[k]
            lines.append(f'["{lua_escape(k)}"]="{lua_escape(v)}",\n')
        lines.append("}\n")
        (shards_dir / f"shard_{idx:02d}.lua").write_text("".join(lines), encoding="ascii")

    top_out = ["-- Auto-generated Top Popular Workshop items for substring search\nreturn {\n"]
    for row in top_lines:
        top_out.append(f'"{lua_escape(row)}",\n')
    top_out.append("}\n")
    (base_lua_dir / "TopPopular.lua").write_text("".join(top_out), encoding="ascii")

    return {
        "workshop_items": len(items),
        "distinct_keys": distinct_keys,
        "max_shard_entries": max_shard_entries,
        "top_popular": len(top_lines),
    }


def write_package_metadata_and_previews() -> None:
    specs = [
        {
            "pkg_folder": "PZPlannerCore",
            "mod_folder": "PZPlannerCore",
            "mod_id": "PZPlannerCore",
            "mod_name": "PZ Mod Planner - Core Solver & Telemetry Lib",
            "ws_title": "[B42/B41] 大强模组管理 - 前置核心算法与诊断库 (PZPlannerCore)",
            "accent": (72, 108, 238),
            "headline": "CORE SOLVER",
            "subline": "DAG + 3-BUCKET + TRACE",
            "require": "",
            "tags": "Build 42;Build 41;Framework;QoL",
            "desc": "大强模组管理器前置核心库：提供 9 大模组职能自动归类、DAG 拓扑防冲突排序、底座锁护红黄绿三格批量试拼算法，以及毫秒级全链路耗时诊断记录。",
            "ws_desc": (
                "[h1]大强模组管理器 · 前置核心算法与诊断库 (PZPlannerCore)[/h1]\n"
                "本包为《大强模组管理器（首页内置版）》的前置 1 核心算法库，纯 Lua 编写，零外部副作用：\n"
                "[list]\n"
                "[*] 9 大模组职能自动识别与彩色标签归类（框架/地图/载具/武器/角色/玩法/界面/视听/补丁）\n"
                "[*] 确定性 DAG 拓扑排序与隐式汉化/兼容补丁自动置后挂载\n"
                "[*] 底座锁护「红/黄/绿」三格批量试拼与极大独立集无冲突求解\n"
                "[*] 毫秒级全链路操作/检索/读写耗时与错误瀑布流追踪\n"
                "[/list]"
            ),
        },
        {
            "pkg_folder": "PZWorkshopIndex",
            "mod_folder": "PZWorkshopIndex",
            "mod_id": "PZWorkshopIndex",
            "mod_name": "PZ Mod Planner - Offline 75k Workshop Index",
            "ws_title": "[B42/B41] 大强模组管理 - 离线工坊字典库 (PZWorkshopIndex)",
            "accent": (32, 178, 170),
            "headline": "75K INDEX",
            "subline": "64 SHARDS + OVERLAY",
            "require": "",
            "tags": "Build 42;Build 41;Framework;QoL",
            "desc": "大强模组管理器前置离线工坊字典库：按 64 分片懒加载收录 7.5 万+ ModID 到创意工坊 ID 的精确映射，支持游戏内零延迟定位缺失前置并直接弹出 Steam 覆盖层一键订阅。",
            "ws_desc": (
                "[h1]大强模组管理器 · 离线 7.5 万工坊前置字典库 (PZWorkshopIndex)[/h1]\n"
                "解决僵毁模组管理最大痛点：mod.info 只声明 require=ModID 英文名，不写创意工坊数字 ID！\n"
                "[list]\n"
                "[*] 内置 64 哈希分片按需懒加载（启动耗时 0ms，不占常驻内存）\n"
                "[*] 覆盖 67,000+ 创意工坊条目、75,400+ ModID 精确映射\n"
                "[*] 支持在游戏内直接唤起 Steam 覆盖层打开缺失前置页面一键点击订阅\n"
                "[/list]"
            ),
        },
        {
            "pkg_folder": "PZPlannerMain",
            "mod_folder": "PZPlannerMenu",
            "mod_id": "PZPlannerMenu",
            "mod_name": "PZ Mod Planner - In-Game Main Menu Manager",
            "ws_title": "[B42/B41] 大强模组管理器 · 游戏首页内置极简版",
            "accent": (46, 196, 118),
            "headline": "MOD MANAGER",
            "subline": "MAIN MENU + B42/B41",
            "require": "PZPlannerCore,PZWorkshopIndex",
            "tags": "Build 42;Build 41;Interface;QoL",
            "desc": "在游戏主菜单首页植入「◆ 大强模组管理」入口：积木式一键开关、自动防冲突排序、批量导入红黄绿试拼、游戏内一键定位订阅缺失前置、流派预设与一键回退。",
            "ws_desc": (
                "[h1]大强模组管理器 · 游戏首页内置极简版[/h1]\n"
                "订阅即可用，无需打开 GitHub 或外部命令行，直接在《专案僵尸毁灭工程》游戏主菜单右下角点击 [b]「◆ 大强模组管理」[/b] 即可管理百模组！\n"
                "[list]\n"
                "[*] [b]积木式极简交互[/b]：9 大职能分类筛选，一键启用自动补齐前置与兼容补丁\n"
                "[*] [b]批量导入三格试拼[/b]：锁护现行稳定底座，自动分拣「可直装 / 二选一 / 已隔离」\n"
                "[*] [b]缺失前置游戏内直订[/b]：依托前置离线字典直接弹出 Steam 游戏内覆盖层订阅页面\n"
                "[*] [b]流派预设与安全回退[/b]：每次应用自动备份上次稳定快照，支持一键回退与全链路耗时诊断导出\n"
                "[/list]"
            ),
        },
    ]

    for sp in specs:
        pkg_dir = PKG_ROOT / sp["pkg_folder"]
        mod_dir = pkg_dir / "Contents/mods" / sp["mod_folder"]
        common_dir = mod_dir / "common"
        v42_dir = mod_dir / "42"
        common_dir.mkdir(parents=True, exist_ok=True)
        v42_dir.mkdir(parents=True, exist_ok=True)

        png_bytes = make_badge_png(sp["accent"], sp["headline"], sp["subline"])
        (pkg_dir / "preview.png").write_bytes(png_bytes)
        (mod_dir / "poster.png").write_bytes(png_bytes)
        (common_dir / "poster.png").write_bytes(png_bytes)
        (v42_dir / "poster.png").write_bytes(png_bytes)

        req_line_b42 = f"\nrequire=\\{sp['require'].replace(',', ',\\')}" if sp["require"] else ""
        req_line_b41 = f"\nrequire={sp['require']}" if sp["require"] else ""

        info_b42 = (
            f"name={sp['mod_name']}\n"
            f"id={sp['mod_id']}\n"
            f"description={sp['desc']}\n"
            f"poster=poster.png\n"
            f"modversion=1.0.0\n"
            f"versionMin=42.0{req_line_b42}\n"
        )
        info_b41 = (
            f"name={sp['mod_name']}\n"
            f"id={sp['mod_id']}\n"
            f"description={sp['desc']}\n"
            f"poster=poster.png{req_line_b41}\n"
        )
        (v42_dir / "mod.info").write_text(info_b42, encoding="utf-8")
        (mod_dir / "mod.info").write_text(info_b41, encoding="utf-8")

        # Mirror media/ from common/media to root media/ so Build 41 (< 42.0) loads all 3 packages seamlessly too
        root_media = mod_dir / "media"
        if root_media.exists():
            shutil.rmtree(root_media)
        shutil.copytree(common_dir / "media", root_media)

        ws_lines = ["version=1", f"title={sp['ws_title']}"]
        for dline in sp["ws_desc"].splitlines():
            ws_lines.append(f"description={dline}")
        ws_lines.append(f"tags={sp['tags']}")
        ws_lines.append("visibility=unlisted")
        (pkg_dir / "workshop.txt").write_text("\n".join(ws_lines) + "\n", encoding="utf-8")


def sync_companion_and_stage_workshop() -> dict[str, str]:
    """Sync companion/mods/ and stage ready-to-upload folders in ~/Zomboid/Workshop/."""
    COMPANION_MODS.mkdir(parents=True, exist_ok=True)
    ZOMBOID_WORKSHOP.mkdir(parents=True, exist_ok=True)

    mapping = [
        ("PZPlannerCore", "PZPlannerCore"),
        ("PZWorkshopIndex", "PZWorkshopIndex"),
        ("PZPlannerMain", "PZPlannerMenu"),
    ]
    staged = {}
    for pkg_name, mod_folder in mapping:
        src_pkg = PKG_ROOT / pkg_name
        src_mod = src_pkg / "Contents/mods" / mod_folder

        dst_comp = COMPANION_MODS / mod_folder
        if dst_comp.exists():
            shutil.rmtree(dst_comp)
        shutil.copytree(src_mod, dst_comp)

        dst_ws = ZOMBOID_WORKSHOP / pkg_name
        if dst_ws.exists():
            shutil.rmtree(dst_ws)
        shutil.copytree(src_pkg, dst_ws)
        staged[pkg_name] = str(dst_ws)

    return staged


def main() -> None:
    compiled_modules = compile_handwritten_lua_modules()
    stats = generate_workshop_index_shards()
    write_package_metadata_and_previews()
    staged = sync_companion_and_stage_workshop()
    print(
        json.dumps(
            {
                "status": "ok",
                "compiledLuaModules": compiled_modules,
                "indexStats": stats,
                "stagedWorkshopDirs": staged,
            },
            ensure_ascii=False,
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
