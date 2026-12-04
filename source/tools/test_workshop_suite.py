"""Unit tests for the Single-Package All-in-One Steam Workshop Mod Manager builder,
Kahlua2 UTF-8 byte escaper, zero-prerequisite metadata, and 256x256 PNG generator.
"""
from __future__ import annotations

import struct
import unittest

from build_workshop_suite import (
    COMPANION_MODS,
    PKG_ROOT,
    kahlua_escape_lua_source,
    make_badge_png,
)


class WorkshopSuiteTests(unittest.TestCase):
    def test_kahlua_escape_preserves_utf8_bytes_even_for_0x5c_low_byte_chars(self):
        raw = '-- 中文注释 昊\nlocal label = "角色外观与动作"\nreturn label\n'
        escaped = kahlua_escape_lua_source(raw)
        self.assertTrue(all(ord(c) < 128 for c in escaped))
        self.assertIn("\\228\\189\\156", escaped)
        self.assertNotIn("动作", escaped)

    def test_png_badge_is_valid_256x256_rgba(self):
        png = make_badge_png((46, 196, 118), "MOD MANAGER", "ALL IN ONE B42/41")
        self.assertEqual(png[:8], b"\x89PNG\r\n\x1a\n")
        self.assertLess(len(png), 1024 * 1024)
        ihdr_len = struct.unpack(">I", png[8:12])[0]
        self.assertEqual(ihdr_len, 13)
        self.assertEqual(png[12:16], b"IHDR")
        w, h, bit_depth, color_type = struct.unpack(">IIBB", png[16:26])
        self.assertEqual((w, h, bit_depth, color_type), (256, 256, 8, 6))

    def test_single_all_in_one_package_has_zero_prereqs_and_pure_ascii_lua(self):
        # Legacy split packages must not exist
        self.assertFalse((PKG_ROOT / "PZPlannerCore").exists())
        self.assertFalse((PKG_ROOT / "PZWorkshopIndex").exists())
        self.assertFalse((COMPANION_MODS / "PZPlannerCore").exists())
        self.assertFalse((COMPANION_MODS / "PZWorkshopIndex").exists())

        pdir = PKG_ROOT / "PZPlannerMain"
        self.assertTrue((pdir / "workshop.txt").is_file())
        self.assertTrue((pdir / "preview.png").is_file())

        mdir = pdir / "Contents/mods/PZPlannerMenu"
        info42 = (mdir / "42/mod.info").read_text(encoding="utf-8")
        info41 = (mdir / "mod.info").read_text(encoding="utf-8")
        self.assertNotIn("require=", info42)
        self.assertNotIn("require=", info41)

        lua_files = list(mdir.rglob("*.lua"))
        self.assertEqual(len(lua_files), 10)  # 5 in common/media + 5 in root media/
        for lf in lua_files:
            data = lf.read_bytes()
            self.assertTrue(all(b < 128 for b in data), f"Non-ASCII byte in {lf}")


if __name__ == "__main__":
    unittest.main()
