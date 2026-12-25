#!/usr/bin/env python3
"""
capsule 模块离线单元测试：验证注入幂等性、精确还原、asar_tool 真包闭环与 app_bundle 辅助函数。
"""

import os
import plistlib
import sys
import tempfile
import unittest

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

import app_bundle  # noqa: E402
import asar_tool  # noqa: E402
import patch_capsule  # noqa: E402


class TestCapsulePatch(unittest.TestCase):
    def setUp(self):
        self.engine_code = patch_capsule.load_capsule_engine_code()
        self.orig_main = 'const electron_1 = require("electron");\nconsole.log("main");\n'
        self.orig_preload = 'const electron_1 = require("electron");\nconsole.log("preload-base");\n'

    def test_apply_is_idempotent_and_appends_eof(self):
        fm = {
            "dist/main.js": self.orig_main.encode("utf-8"),
            "dist/preload.js": self.orig_preload.encode("utf-8"),
        }
        res1 = patch_capsule.apply_capsule_to_file_map(fm, self.engine_code)
        self.assertTrue(res1["main_changed"])
        self.assertTrue(res1["preload_changed"])
        self.assertEqual(res1["placement"], "eof")

        preload = fm["dist/preload.js"].decode("utf-8")
        self.assertIn(patch_capsule.PRELOAD_START, preload)
        self.assertIn(patch_capsule.PRELOAD_END, preload)
        self.assertTrue(preload.rstrip().endswith(patch_capsule.PRELOAD_END))

        # 重复 apply 应完全幂等
        snap_main = fm["dist/main.js"]
        snap_preload = fm["dist/preload.js"]
        res2 = patch_capsule.apply_capsule_to_file_map(fm, self.engine_code)
        self.assertFalse(res2["main_changed"])
        self.assertFalse(res2["preload_changed"])
        self.assertEqual(fm["dist/main.js"], snap_main)
        self.assertEqual(fm["dist/preload.js"], snap_preload)

    def test_uninstall_restores_exact_original_bytes(self):
        fm = {
            "dist/main.js": self.orig_main.encode("utf-8"),
            "dist/preload.js": self.orig_preload.encode("utf-8"),
        }
        patch_capsule.apply_capsule_to_file_map(fm, self.engine_code)
        rem = patch_capsule.remove_capsule_from_file_map(fm)
        self.assertTrue(rem["main_changed"])
        self.assertTrue(rem["preload_changed"])
        self.assertEqual(fm["dist/main.js"].decode("utf-8"), self.orig_main)
        self.assertEqual(fm["dist/preload.js"].decode("utf-8"), self.orig_preload)

    def test_asar_roundtrip_and_inspect_status(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            asar_path = os.path.join(tmpdir, "app.asar")
            header = {
                "files": {
                    "dist": {
                        "files": {
                            "main.js": {"size": 0, "offset": "0"},
                            "preload.js": {"size": 0, "offset": "0"},
                        }
                    }
                }
            }
            fm = {
                "dist/main.js": self.orig_main.encode("utf-8"),
                "dist/preload.js": self.orig_preload.encode("utf-8"),
            }
            sha_before = asar_tool.write_archive_from_memory(asar_path, header, fm)
            self.assertEqual(len(sha_before), 64)
            self.assertEqual(
                patch_capsule.inspect_asar_capsule_status(asar_path),
                {"main_patched": False, "preload_patched": False},
            )

            hdr2, fm2 = asar_tool.read_archive_into_memory(asar_path)
            patch_capsule.apply_capsule_to_file_map(fm2, self.engine_code)
            sha_after = asar_tool.write_archive_from_memory(asar_path, hdr2, fm2)
            self.assertNotEqual(sha_before, sha_after)
            self.assertEqual(
                patch_capsule.inspect_asar_capsule_status(asar_path),
                {"main_patched": True, "preload_patched": True},
            )

            hdr3, fm3 = asar_tool.read_archive_into_memory(asar_path)
            patch_capsule.remove_capsule_from_file_map(fm3)
            asar_tool.write_archive_from_memory(asar_path, hdr3, fm3)
            self.assertEqual(
                patch_capsule.inspect_asar_capsule_status(asar_path),
                {"main_patched": False, "preload_patched": False},
            )
            _, fm4 = asar_tool.read_archive_into_memory(asar_path)
            self.assertEqual(fm4["dist/main.js"].decode("utf-8"), self.orig_main)
            self.assertEqual(fm4["dist/preload.js"].decode("utf-8"), self.orig_preload)

    def test_app_bundle_helpers(self):
        self.assertEqual(app_bundle.parse_version_tuple("2.43.1"), (2, 43, 1))
        self.assertGreater(
            app_bundle.parse_version_tuple("2.43.10"),
            app_bundle.parse_version_tuple("2.43.2"),
        )
        self.assertEqual(app_bundle.parse_version_tuple(""), (0,))

        with tempfile.TemporaryDirectory() as tmpdir:
            # macOS 目录布局与 Info.plist 版本/哈希同步
            mac_app = os.path.join(tmpdir, "Antigravity.app")
            mac_res = os.path.join(mac_app, "Contents", "Resources")
            os.makedirs(mac_res)
            plist_path = os.path.join(mac_app, "Contents", "Info.plist")
            with open(plist_path, "wb") as f:
                plistlib.dump(
                    {
                        "CFBundleShortVersionString": "2.43.1",
                        "ElectronAsarIntegrity": {
                            "Resources/app.asar": {"algorithm": "SHA256", "hash": "oldhash"}
                        },
                    },
                    f,
                )
            self.assertEqual(app_bundle._resolve_resources_dir(mac_app), mac_res)
            self.assertEqual(app_bundle.get_app_version(mac_app), "2.43.1")
            app_bundle.update_info_plist_asar_integrity(mac_app, "newhash123")
            with open(plist_path, "rb") as f:
                updated = plistlib.load(f)
            self.assertEqual(
                updated["ElectronAsarIntegrity"]["Resources/app.asar"]["hash"],
                "newhash123",
            )

            # Linux 目录布局探测
            linux_app = os.path.join(tmpdir, "antigravity-linux")
            linux_res = os.path.join(linux_app, "resources")
            os.makedirs(linux_res)
            self.assertEqual(app_bundle._resolve_resources_dir(linux_app), linux_res)


if __name__ == "__main__":
    unittest.main()
