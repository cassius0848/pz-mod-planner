"""Build the Single-Package All-in-One Project Zomboid Steam Workshop Mod Manager:
- Package folder: PZPlannerMain (Steam Workshop ID: 3850408498, Mod ID: PZPlannerMenu)
- Zero external prerequisites (all solver, 9-category, 3-bucket bulk triage, live Steam UGC
  prerequisite resolver, live Workshop search, and 3-column DMM-style UI modules bundled in 1 mod!)

Compiles human-readable UTF-8 Lua sources in source/lua_suite/PZPlannerMenu/ into 100% ASCII
Kahlua2-safe \\ddd UTF-8 byte-escaped Lua files, generates crisp 256x256 PNG preview/poster,
purges obsolete split packages, syncs companion/mods/PZPlannerMenu, and stages ~/Zomboid/Workshop/PZPlannerMain.
"""
from __future__ import annotations

import json
from pathlib import Path
import re
import shutil
import struct
import zlib

ROOT = Path(__file__).resolve().parents[2]
LUA_SUITE_SRC = ROOT / "source/lua_suite/PZPlannerMenu"
PKG_ROOT = ROOT / "companion/workshop-packages"
COMPANION_MODS = ROOT / "companion/mods"
ZOMBOID_WORKSHOP = Path.home() / "Zomboid/Workshop"

WORKSHOP_ITEM_ID = "3850408498"

LUA_MODULE_MAP = [
    ("shared/PZPlanner/Telemetry.lua", "media/lua/shared/PZPlanner/Telemetry.lua"),
    ("shared/PZPlanner/Categories.lua", "media/lua/shared/PZPlanner/Categories.lua"),
    ("shared/PZPlanner/Solver.lua", "media/lua/shared/PZPlanner/Solver.lua"),
    ("shared/PZPlanner/SteamLive.lua", "media/lua/shared/PZPlanner/SteamLive.lua"),
    ("client/PZPlannerUI.lua", "media/lua/client/PZPlannerUI.lua"),
]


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
    """Transform readable UTF-8 Lua 5.1 source into 100% ASCII source safe for PZ Kahlua2 LexState."""
    out: list[str] = []
    n = len(src)
    i = 0
    while i < n:
        ch = src[i]
        if ch == "-" and i + 1 < n and src[i + 1] == "-":
            eq = _match_long_bracket(src, i + 2)
            if eq >= 0:
                close_pat = "]" + ("=" * eq) + "]"
                end_idx = src.find(close_pat, i + 4 + eq)
                end_idx = n if end_idx == -1 else end_idx + len(close_pat)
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


def purge_obsolete_split_packages() -> None:
    """Remove obsolete PZPlannerCore & PZWorkshopIndex split folders everywhere."""
    obsolete_paths = [
        ROOT / "source/lua_suite/PZPlannerCore",
        ROOT / "source/lua_suite/PZWorkshopIndex",
        ROOT / "source/lua_suite/PZPlannerMenu/PZPlannerUI.lua",
        PKG_ROOT / "PZPlannerCore",
        PKG_ROOT / "PZWorkshopIndex",
        COMPANION_MODS / "PZPlannerCore",
        COMPANION_MODS / "PZWorkshopIndex",
        ZOMBOID_WORKSHOP / "PZPlannerCore",
        ZOMBOID_WORKSHOP / "PZWorkshopIndex",
    ]
    for p in obsolete_paths:
        if p.is_dir():
            shutil.rmtree(p)
        elif p.is_file():
            p.unlink()


def detect_existing_workshop_id(pkg_dir: Path) -> str:
    """Preserve existing Steam Workshop published ID from ~/Zomboid/Workshop/PZPlannerMain/workshop.txt if present."""
    for candidate in (ZOMBOID_WORKSHOP / "PZPlannerMain/workshop.txt", pkg_dir / "workshop.txt"):
        if candidate.is_file():
            txt = candidate.read_text(encoding="utf-8", errors="replace")
            m = re.search(r"^id\s*=\s*(\d+)", txt, flags=re.M)
            if m:
                return m.group(1)
    return WORKSHOP_ITEM_ID


def build_single_all_in_one_package() -> dict[str, object]:
    purge_obsolete_split_packages()

    pkg_dir = PKG_ROOT / "PZPlannerMain"
    ws_id = detect_existing_workshop_id(pkg_dir)

    if pkg_dir.exists():
        shutil.rmtree(pkg_dir)

    mod_dir = pkg_dir / "Contents/mods/PZPlannerMenu"
    common_dir = mod_dir / "common"
    v42_dir = mod_dir / "42"
    common_dir.mkdir(parents=True, exist_ok=True)
    v42_dir.mkdir(parents=True, exist_ok=True)

    compiled_count = 0
    for src_rel, out_rel in LUA_MODULE_MAP:
        src_file = LUA_SUITE_SRC / src_rel
        raw_utf8 = src_file.read_text(encoding="utf-8")
        safe_ascii = kahlua_escape_lua_source(raw_utf8)

        dst_common = common_dir / out_rel
        dst_common.parent.mkdir(parents=True, exist_ok=True)
        dst_common.write_text(safe_ascii, encoding="ascii")

        # Mirror into root media/ for Build 41 compatibility
        dst_b41 = mod_dir / out_rel
        dst_b41.parent.mkdir(parents=True, exist_ok=True)
        dst_b41.write_text(safe_ascii, encoding="ascii")
        compiled_count += 1

    png_bytes = make_badge_png((46, 196, 118), "MOD MANAGER", "ALL IN ONE B42/41")
    (pkg_dir / "preview.png").write_bytes(png_bytes)
    (mod_dir / "poster.png").write_bytes(png_bytes)
    (common_dir / "poster.png").write_bytes(png_bytes)
    (v42_dir / "poster.png").write_bytes(png_bytes)

    mod_desc = (
        "大强兼Mod管理器（零前置单包内置版）：接管主菜单/新档/旧存档模组界面，"
        "带海报缩略图、鼠标拖拽调序、模组分组包、智能防冲突排序、批量加Mod试拼与Steam实时查前置。"
    )
    info_b42 = (
        "name=大强兼Mod管理器 · 游戏内置单包版\n"
        "id=PZPlannerMenu\n"
        f"description={mod_desc}\n"
        "poster=poster.png\n"
        "modversion=2.0.0\n"
        "versionMin=42.0\n"
    )
    info_b41 = (
        "name=大强兼Mod管理器 · 游戏内置单包版\n"
        "id=PZPlannerMenu\n"
        f"description={mod_desc}\n"
        "poster=poster.png\n"
    )
    (v42_dir / "mod.info").write_text(info_b42, encoding="utf-8")
    (mod_dir / "mod.info").write_text(info_b41, encoding="utf-8")

    ws_desc_lines = [
        "【零前置单包 · 订阅这 1 个就能用！】",
        "直接接管游戏「模组」界面（主菜单、新建游戏、单独给旧存档改 Mod 全支持），也在主菜单右下角提供「◆ 大强模组管理」快捷按钮。",
        "",
        "核心手感与功能：",
        "• 海报图标 + 三栏检视：带缩略图、★收藏夹，点选任意 Mod 右侧直接看大图、简介、需要谁/被谁需要。",
        "• 鼠标按住直接拖拽调序：想调顺序直接按住上下拖；也能点「智能排好」一键把前置排前、汉化补丁排后。",
        "• 模组分组包（Mod Groups）：把常用的枪械包、载具包存成分组，随时一键整组叠加开启或关闭。",
        "• 批量加 Mod 不炸档：一次加几十个新 Mod 时点「批量试拼」，自动挑出可直装与冲突二选一。",
        "• Steam 实时搜工坊 & 实时找前置：无需任何笨重字典包！直接向 Steam 实时反查缺失前置并弹出订阅窗，顶部还能随时实时搜工坊新 Mod，下载完列表自动刷新！",
    ]

    ws_lines = ["version=1"]
    if ws_id:
        ws_lines.append(f"id={ws_id}")
    ws_lines.append("title=[B42/B41] 大强兼Mod管理器 · 游戏内置单包版")
    for dline in ws_desc_lines:
        ws_lines.append(f"description={dline}")
    ws_lines.append("tags=Build 41;Build 42;Interface;QoL")
    ws_lines.append("visibility=public")
    (pkg_dir / "workshop.txt").write_text("\n".join(ws_lines) + "\n", encoding="utf-8")

    # Sync companion/mods/PZPlannerMenu and ~/Zomboid/Workshop/PZPlannerMain
    COMPANION_MODS.mkdir(parents=True, exist_ok=True)
    dst_comp = COMPANION_MODS / "PZPlannerMenu"
    if dst_comp.exists():
        shutil.rmtree(dst_comp)
    shutil.copytree(mod_dir, dst_comp)

    ZOMBOID_WORKSHOP.mkdir(parents=True, exist_ok=True)
    dst_ws = ZOMBOID_WORKSHOP / "PZPlannerMain"
    if dst_ws.exists():
        shutil.rmtree(dst_ws)
    shutil.copytree(pkg_dir, dst_ws)

    total_bytes = sum(f.stat().st_size for f in pkg_dir.rglob("*") if f.is_file())
    return {
        "workshopId": ws_id,
        "compiledModules": compiled_count,
        "packageSizeKB": round(total_bytes / 1024, 1),
        "stagedPath": str(dst_ws),
    }


def main() -> None:
    res = build_single_all_in_one_package()
    print(json.dumps({"status": "ok", **res}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
