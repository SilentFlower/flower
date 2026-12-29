"""核对历史版本补发范围，以及部分上传后重试的公开字节。"""
import hashlib
import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("installers", Path(__file__).resolve().parents[1] / "installer/publish.py")
installers = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installers)


class InstallerTests(unittest.TestCase):
    """以小型附件验证版本页和既有稳定清单之间的写入边界。"""

    def test_partial_retry_and_public_checksums(self):
        version = "0.1.5"
        tag = "flower-desktop-v" + version
        prefix = "Flower-Desktop-" + version
        setup = prefix + "-win32-x64-setup.exe"
        names = [setup, prefix + "-darwin-arm64-manual.dmg", prefix + "-darwin-x64-manual.dmg"]
        remote = {"SHA256SUMS.txt": b"original sums", "flower-desktop-update.json": b"original feed", setup: b"first EXE"}
        item = {"id": 1, "tag_name": tag, "draft": False, "prerelease": False, "body": "original notes"}
        uploaded = []

        def assets(_id):
            self.assertEqual(_id, 1)
            return {name: {"state": "uploaded", "size": len(data), "digest": "sha256:" + hashlib.sha256(data).hexdigest()}
                    for name, data in remote.items()}

        def gh(command, action, release_tag, path, *args):
            self.assertEqual((command, action, release_tag), ("release", "upload", tag))
            self.assertNotIn(path.name, remote)
            uploaded.append(path.name)
            remote[path.name] = path.read_bytes()

        def api(path, *args):
            if args:
                self.assertEqual((path, *args[:3]), ("releases/1", "-X", "PATCH", "-f"))
                item["body"] = args[3].removeprefix("body=")
            else:
                self.assertEqual(path, "releases/tags/" + tag)
            return item

        with tempfile.TemporaryDirectory() as temp, patch.object(installers, "release_assets", side_effect=assets), \
                patch.object(installers, "gh", side_effect=gh), patch.object(installers, "api", side_effect=api):
            root = Path(temp)
            for name in names:
                (root / name).write_bytes(b"new " + name.encode())
            installers.publish(root, version, version, True)
            installers.publish(root, version, version, True)
            self.assertEqual(uploaded, names[1:] + [installers.SUMS])
            expected = "".join(f"{hashlib.sha256(remote[n]).hexdigest()}  {n}\n" for n in sorted(names))
            self.assertEqual(remote[installers.SUMS].decode(), expected)
            self.assertEqual(remote[setup], b"first EXE")
            self.assertEqual(remote["SHA256SUMS.txt"], b"original sums")
            self.assertEqual(remote["flower-desktop-update.json"], b"original feed")
            self.assertEqual(item["body"].count("### 首次安装"), 1)

    def test_revision_keeps_app_version_and_existing_downloads(self):
        prefix = "Flower-Desktop-0.1.5-win32-x64-setup"
        known = {prefix + ".exe": {"id": 1}}
        tag = "flower-desktop-v0.1.5"
        item = {"id": 9, "draft": False, "prerelease": False, "tag_name": tag,
                "body": "### 首次安装\n- Windows x64：初版\n- macOS：原有下载"}
        with tempfile.TemporaryDirectory() as tmp, patch.object(installers, "api", return_value=item) as api, \
                patch.object(installers, "release_assets", return_value=known), \
                patch.object(installers, "upload", side_effect=lambda tag, rid, path, old: installers.sha(path)) as uploaded:
            folder = Path(tmp)
            (folder / (prefix + ".exe")).write_bytes(b"windows")
            installers.publish(folder, "0.1.5", "0.1.5", False, "2")
            self.assertEqual([c.args[2].name for c in uploaded.call_args_list], [prefix + "-r2.exe", prefix + "-r2.exe.sha256"])
            self.assertIn("- macOS：原有下载", api.call_args.args[-1])
            self.assertIn(prefix + "-r2.exe", api.call_args.args[-1])
            for f in folder.iterdir():
                f.unlink()
            (folder / (prefix + ".exe")).write_bytes(b"previous")
            known[prefix + "-r3.exe"] = {"id": 3}
            with self.assertRaisesRegex(ValueError, "更新"):
                installers.publish(folder, "0.1.5", "0.1.5", False, "2")

    def test_portable_digest_must_match_public_release(self):
        # 附件按包里的版本命名，版本页按标签写法找。
        version, label = "0.2.0-2", "0.2.0-beta.2"
        tag = "flower-desktop-v" + label
        portable = f"Flower-Desktop-{version}-win32-x64-portable.zip"
        setup = f"Flower-Desktop-{version}-win32-x64-setup.exe"
        public = hashlib.sha256(b"public portable").hexdigest()
        item = {"id": 2, "tag_name": tag, "draft": False, "prerelease": False, "body": ""}
        known = {portable: {"state": "uploaded", "size": 15, "digest": "sha256:" + public}}
        with tempfile.TemporaryDirectory() as temp, patch.object(installers, "api", return_value=item) as api, \
                patch.object(installers, "release_assets", return_value=known), \
                patch.object(installers, "upload", side_effect=lambda tag, rid, path, old: installers.sha(path)) as uploaded:
            root = Path(temp)
            (root / setup).write_bytes(b"setup")
            # 版本页公开后重跑时重建的便携包字节不同：拒绝上架，不上传任何文件。
            rebuilt = hashlib.sha256(b"rebuilt portable").hexdigest()
            with self.assertRaisesRegex(ValueError, f"flower-desktop-installers-v{label} 补发"):
                installers.publish(root, version, label, False, portable=rebuilt)
            uploaded.assert_not_called()
            installers.publish(root, version, label, False, portable=public)
            self.assertEqual([c.args[2].name for c in uploaded.call_args_list], [setup, installers.SUMS])
            self.assertEqual(api.call_args_list[0].args[0], "releases/tags/" + tag)

    def test_draft_is_not_modified(self):
        with patch.object(installers, "api", return_value={"draft": True}), patch.object(installers, "gh") as gh:
            with self.assertRaisesRegex(ValueError, "已公开的版本"):
                installers.publish(Path("."), "0.1.5", "0.1.5", True)
            gh.assert_not_called()


if __name__ == "__main__":
    unittest.main()
