"""Unit tests for the Steam Workshop In-Game Mod Manager Suite builder, Kahlua2 UTF-8 byte escaper,
64-shard Workshop index hash parity, and 256x256 PNG generator.
"""
from __future__ import annotations

from pathlib import Path
import struct
import unittest

from build_workshop_suite import (
    PKG_ROOT,
    SHARD_COUNT,
    kahlua_escape_lua_source,
    make_badge_png,
    norm_key,
    shard_index,
)


class WorkshopSuiteTests(unittest.TestCase):
    def test_kahlua_escape_preserves_utf8_bytes_even_for_0x5c_low_byte_chars(self):
        # '作' is U+4F5C (low byte 0x5C == '\\') which breaks raw UTF-16->byte[] LexState in PZ!
        raw = '-- 中文注释 昊\nlocal label = "角色外观与动作"\nreturn label\n'
        escaped = kahlua_escape_lua_source(raw)
        self.assertTrue(all(ord(c) < 128 for c in escaped))
        self.assertIn("\\228\\189\\156", escaped)  # UTF-8 bytes of '作'
        self.assertNotIn("动作", escaped)

    def test_png_badge_is_valid_256x256_rgba(self):
        png = make_badge_png((46, 196, 118), "MOD MANAGER", "MAIN MENU + B42/B41")
        self.assertEqual(png[:8], b"\x89PNG\r\n\x1a\n")
        self.assertLess(len(png), 1024 * 1024)
        ihdr_len = struct.unpack(">I", png[8:12])[0]
        self.assertEqual(ihdr_len, 13)
        self.assertEqual(png[12:16], b"IHDR")
        w, h, bit_depth, color_type = struct.unpack(">IIBB", png[16:26])
        self.assertEqual((w, h, bit_depth, color_type), (256, 256, 8, 6))

    def test_built_packages_and_64_shards_are_pure_ascii_and_complete(self):
        for pkg, mod_folder in [
            ("PZPlannerCore", "PZPlannerCore"),
            ("PZWorkshopIndex", "PZWorkshopIndex"),
            ("PZPlannerMain", "PZPlannerMenu"),
        ]:
            pdir = PKG_ROOT / pkg
            self.assertTrue((pdir / "workshop.txt").is_file(), pkg)
            self.assertTrue((pdir / "preview.png").is_file(), pkg)
            mdir = pdir / "Contents/mods" / mod_folder
            self.assertTrue((mdir / "42/mod.info").is_file(), pkg)
            self.assertTrue((mdir / "mod.info").is_file(), pkg)
            self.assertTrue((mdir / "common/media").is_dir(), pkg)
            self.assertTrue((mdir / "media").is_dir(), pkg)
            for lua_file in mdir.rglob("*.lua"):
                data = lua_file.read_bytes()
                self.assertTrue(all(b < 128 for b in data), f"Non-ASCII byte in {lua_file}")

        # Verify tsarslib resolves in exact expected shard
        key = norm_key("tsarslib")
        idx = shard_index(key)
        self.assertTrue(0 <= idx < SHARD_COUNT)
        shard_file = (
            PKG_ROOT
            / f"PZWorkshopIndex/Contents/mods/PZWorkshopIndex/common/media/lua/shared/PZWorkshopIndex/shards/shard_{idx:02d}.lua"
        )
        self.assertIn('["tsarslib"]="2392709985|', shard_file.read_text(encoding="ascii"))


if __name__ == "__main__":
    unittest.main()
