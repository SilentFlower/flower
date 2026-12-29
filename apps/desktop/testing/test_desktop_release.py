"""校验双平台发行契约及稳定频道变更失败后的恢复。"""
import hashlib
import importlib.util
import json
import plistlib
import re
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from zipfile import ZipFile

spec = importlib.util.spec_from_file_location("desktop_release", Path(__file__).resolve().parents[1] / "scripts/publish-desktop.py")
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


class Hub:
    """内存里的 GitHub 仓库，接住发布器的全部 gh 调用。fail_at 为第几次写操作时断线（已写入的保留）。"""

    def __init__(self):
        self.releases, self.serial, self.writes, self.fail_at, self.log = {}, 0, 0, None, []

    def write(self, label):
        self.writes += 1
        self.log.append(label)
        if self.writes == self.fail_at:
            raise RuntimeError("模拟断线：" + label)

    def add(self, tag, name, data):
        self.serial += 1
        self.releases[tag]["files"][name] = {"id": self.serial, "data": data}

    def files(self, tag):
        return {name: item["data"] for name, item in self.releases[tag]["files"].items()} if tag in self.releases else {}

    def view(self, item):
        return {key: item[key] for key in ("id", "tag_name", "draft", "prerelease")}

    def gh(self, *args, missing_ok=False):
        args = [str(value) for value in args]
        return self.api(args, missing_ok) if args[0] == "api" else self.command(args)

    def api(self, args, missing_ok):
        path = args[1].removeprefix(f"repos/{release.REPO}/")
        fields = dict(value.split("=", 1) for flag, value in zip(args, args[1:]) if flag in ("-f", "-F"))
        if path.startswith("commits/"):
            return json.dumps({"sha": "3" * 40})
        if path == "releases" and "POST" in args:
            self.serial += 1
            self.releases[fields["tag_name"]] = {"id": self.serial, "tag_name": fields["tag_name"], "draft": True,
                                                 "prerelease": False, "latest": False, "title": fields["name"], "files": {}}
            self.write("创建草稿 " + fields["tag_name"])
            return json.dumps(self.view(self.releases[fields["tag_name"]]))
        if path.startswith("releases/tags/"):
            item = self.releases.get(path.removeprefix("releases/tags/"))
            if item and not item["draft"]:
                return json.dumps(self.view(item))
            assert missing_ok
            return None
        if path.startswith("releases?"):
            return json.dumps([[self.view(item) for item in self.releases.values()]])
        if match := re.fullmatch(r"releases/(\d+)/assets\?per_page=100", path):
            item = next(item for item in self.releases.values() if item["id"] == int(match[1]))
            return json.dumps([[{"id": f["id"], "name": name, "state": "uploaded", "size": len(f["data"]),
                                 "digest": "sha256:" + hashlib.sha256(f["data"]).hexdigest()}
                                for name, f in item["files"].items()]])
        number = int(path.removeprefix("releases/assets/"))
        files, name = next((item["files"], name) for item in self.releases.values()
                           for name, f in item["files"].items() if f["id"] == number)
        if "DELETE" in args:
            del files[name]
        else:
            assert fields["name"] not in files, "改名时目标已存在"
            files[fields["name"]] = files.pop(name)
        self.write(f"改动附件 {name}")
        return "{}"

    def command(self, args):
        action, tag = args[1], args[2]
        item = self.releases[tag]
        if action == "upload":
            for path in args[3:args.index("--repo")]:
                if path != "--clobber":
                    assert "--clobber" in args or Path(path).name not in item["files"]
                    self.add(tag, Path(path).name, Path(path).read_bytes())
                    self.write(f"上传 {tag} {Path(path).name}")
        elif action == "download":
            folder = Path(args[args.index("--dir") + 1])
            wanted = args[args.index("--pattern") + 1] if "--pattern" in args else None
            for name, file in item["files"].items():
                if wanted in (None, name):
                    (folder / name).write_bytes(file["data"])
        else:
            item["draft"] = item["draft"] and "--draft=false" not in args
            item["prerelease"] = "--prerelease" in args or (item["prerelease"] and "--prerelease=false" not in args)
            if "--title" in args:
                item["title"] = args[args.index("--title") + 1]
            if "--latest" in args:
                for other in self.releases.values():
                    other["latest"] = other is item
            self.write("公开 " + tag)
        return ""

    def feed(self, tag):
        return json.loads(self.files(tag)[release.FEED])

    def stable(self):
        """日志里各版本是否发过稳定版。"""
        return {v["version"]: v["stable"] for v in json.loads(self.files(release.STABLE)[release.CHANGELOG])["versions"]}


class ReleaseTests(unittest.TestCase):
    """用小型真实 ZIP 与内存里的仓库验证发布顺序和恢复边界。"""

    def setUp(self):
        self.scratch = tempfile.TemporaryDirectory()
        self.addCleanup(self.scratch.cleanup)
        self.root = Path(self.scratch.name) / "assets"
        self.build("0.1.103")

    def build(self, version):
        """生成一个版本的全部制品。"""
        self.root.mkdir(exist_ok=True)
        for old in self.root.iterdir():
            old.unlink()
        self.version = version
        self.prefix = f"Flower-Desktop-{version}-"
        self.win = self.prefix + "win32-x64.zip"
        base = {"product": "Flower Desktop", "version": self.version, "platform": "win32-x64", "channel": "stable"}
        # 包内标记另带插件接口版本（package-windows 写入，企业组包据此核对扩展）；更新清单里没有这一项。
        marker = {**base, "pluginApiVersion": "1.1"}
        payload = {"Flower Desktop.exe": b"app", "resources/app.asar": b"workbench",
                   "flower-desktop-build.json": json.dumps(marker).encode()}
        with ZipFile(self.root / self.win, "w") as output:
            for name, data in payload.items():
                output.writestr(name, data)
        with ZipFile(self.root / (self.prefix + "win32-x64-portable.zip"), "w") as output:
            output.writestr("current.txt", self.version)
            output.writestr("Flower Desktop.exe", b"launcher")
            output.writestr(".flower-desktop-managed", "flower-desktop-portable-1")
            for name, data in payload.items():
                output.writestr(f"versions/{self.version}/{name}", data)
        data = (self.root / self.win).read_bytes()
        self.winfeed = {**base, "size": len(data), "sha256": hashlib.sha256(data).hexdigest(), "download": self.win}
        (self.root / release.FEED).write_text(json.dumps(self.winfeed))
        for arch in ("x64", "arm64"):
            base = self.prefix + "darwin-" + arch
            (self.root / (base + ".dmg")).write_bytes(b"disk")
            with ZipFile(self.root / (base + ".zip"), "w") as output:
                output.writestr("Flower Desktop.app/Contents/Info.plist", plistlib.dumps(
                    {"CFBundleShortVersionString": self.version, "CFBundleIdentifier": "com.silentflower.flower-desktop"}))
            feed = {"currentRelease": self.version, "releases": [{"version": self.version, "updateTo": {"version": self.version,
                    "url": f"https://github.com/{release.REPO}/releases/download/{release.STABLE}/{base}.zip"}}]}
            (self.root / f"flower-desktop-mac-{arch}.json").write_text(json.dumps(feed))

    def test_validate_complete_cohort(self):
        binaries, updates, manifests = release.validate(self.root, self.version, stable=True)
        self.assertEqual((len(binaries), len(updates), len(manifests)), (6, 3, 3))

    def test_update_marker_must_be_public_stable_with_plugin_api(self):
        base = {"product": "Flower Desktop", "version": self.version, "platform": "win32-x64", "channel": "stable"}
        for marker in (base, {**base, "pluginApiVersion": "1.1", "enterprise": {"name": "示例", "appId": "example.office"}},
                       {**base, "channel": "enterprise", "pluginApiVersion": "1.1"}, {**base, "pluginApiVersion": 1}):
            with ZipFile(self.root / self.win, "w") as output:
                output.writestr("Flower Desktop.exe", b"app")
                output.writestr("resources/app.asar", b"workbench")
                output.writestr("flower-desktop-build.json", json.dumps(marker))
            data = (self.root / self.win).read_bytes()
            (self.root / release.FEED).write_text(json.dumps(
                {**self.winfeed, "size": len(data), "sha256": hashlib.sha256(data).hexdigest()}))
            with self.assertRaisesRegex(ValueError, "包内标记不符", msg=json.dumps(marker, ensure_ascii=False)):
                release.validate(self.root, self.version, stable=True, target="windows")

    def test_windows_release_checks_only_its_own_assets(self):
        for file in self.root.iterdir():
            if "darwin-" in file.name or "desktop-mac-" in file.name:
                file.unlink()
        binaries, updates, manifests = release.validate(self.root, self.version, stable=True, target="windows")
        self.assertEqual(binaries, [self.prefix + "win32-x64-portable.zip", self.win])
        self.assertEqual(updates, [self.win])
        self.assertEqual(manifests, [release.FEED])
        with self.assertRaises(FileNotFoundError):
            release.validate(self.root, self.version, stable=True)
        (self.root / self.win).write_bytes(b"broken")
        with self.assertRaisesRegex(ValueError, "摘要"):
            release.validate(self.root, self.version, target="windows")

    def test_reject_corrupt_payload_and_wrong_arch(self):
        self.winfeed["sha256"] = "0" * 64
        (self.root / release.FEED).write_text(json.dumps(self.winfeed))
        with self.assertRaisesRegex(ValueError, "摘要"):
            release.validate(self.root, self.version)
        self.winfeed["sha256"] = release.digest(self.root / self.win)
        (self.root / release.FEED).write_text(json.dumps(self.winfeed))
        feed = self.root / "flower-desktop-mac-arm64.json"
        feed.write_text(feed.read_text().replace("darwin-arm64.zip", "darwin-x64.zip"))
        with self.assertRaisesRegex(ValueError, "架构|下载地址"):
            release.validate(self.root, self.version)

    def test_preview_cannot_be_published(self):
        with ZipFile(self.root / (self.prefix + "darwin-arm64.zip"), "w") as output:
            output.writestr("Flower Desktop.app/Contents/Info.plist", plistlib.dumps(
                {"CFBundleShortVersionString": self.version, "CFBundleIdentifier": "com.silentflower.flower-desktop.preview"}))
        release.validate(self.root, self.version)
        with self.assertRaisesRegex(ValueError, "应用身份"):
            release.validate(self.root, self.version, stable=True)

    def test_manifest_restored_on_failure_and_retry_can_promote(self):
        old = {"id": 10, "digest": "sha256:old"}
        new = {"id": 11, "digest": "sha256:new"}
        item = {"id": 7}
        staged = release.FEED + ".next-new"
        remote = {release.FEED: old, staged: new}

        def rename(asset, name):
            if asset == new and fail:
                raise RuntimeError("模拟网络错误")
            key = next(k for k, v in remote.items() if v == asset)
            self.assertNotIn(name, remote)
            remote[name] = remote.pop(key)

        def delete(path, *_args):
            del remote[next(k for k, v in remote.items() if path.endswith("/" + str(v['id'])))]

        with patch.object(release, "assets", side_effect=lambda _: dict(remote)), \
                patch.object(release, "rename_asset", side_effect=rename), patch.object(release, "api", side_effect=delete):
            fail = True
            with self.assertRaises(RuntimeError):
                release.advance_feed(item, release.FEED, new, "new")
            self.assertEqual(remote[release.FEED], old)
            fail = False
            release.advance_feed(item, release.FEED, new, "new")
            release.advance_feed(item, release.FEED, new, "new")
            self.assertEqual(remote, {release.FEED: new, release.FEED + ".previous": old})

    def repository(self):
        """一个已经发过 0.1.102 稳定版、还没有测试版频道与更新日志的仓库，说明目录另备。"""
        hub = Hub()
        hub.releases[release.STABLE] = {"id": 1, "tag_name": release.STABLE, "draft": False, "prerelease": False,
                                        "latest": False, "files": {}}
        hub.serial = 1
        hub.add(release.STABLE, release.FEED, json.dumps({"version": "0.1.102"}).encode())
        desktop = Path(self.scratch.name) / "desktop"
        notes = desktop / "release-notes"
        notes.mkdir(parents=True, exist_ok=True)
        for version, text in {"0.1.101": "修复很早的问题。", "0.1.102": "日志：旧写法", "0.1.103": "新功能\n渠道：能选测试版",
                              "0.1.104": "修复\n启动：更快\n仅测试版\n修好 0.1.103 的闪退",
                              "0.2.0-beta.1": "新功能\n甲：一", "0.2.0-beta.2": "修复\n乙：二", "0.2.0-beta.3": "丙：三",
                              "0.2.1-beta.1": "丁：四"}.items():
            (notes / f"{version}.txt").write_text(text)
        real = release.DESKTOP
        run = release.subprocess.run
        # 命令行用真的，只把说明目录换成夹具的。
        call = lambda command, **options: run([value.replace(str(desktop), str(real)) if value.endswith(".mjs") else value
                                               for value in command], **options)
        for name, value in {"gh": hub.gh, "DESKTOP": desktop}.items():
            patcher = patch.object(release, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        patcher = patch.object(release.subprocess, "run", call)
        patcher.start()
        self.addCleanup(patcher.stop)
        return hub

    def publish(self, version):
        self.build(version)
        release.publish(self.root, version, "3" * 40, target="windows")

    def test_tag_goes_to_beta_then_promote_switches_the_same_bytes_to_stable(self):
        hub = self.repository()
        self.publish("0.1.103")
        page = hub.releases[release.TAG_PREFIX + "0.1.103"]
        self.assertEqual((page["draft"], page["prerelease"], page["latest"]), (False, True, False))
        self.assertEqual(hub.feed(release.STABLE)["version"], "0.1.102", "稳定版用户看不到")
        self.assertEqual(hub.feed(release.BETA)["version"], "0.1.103")
        self.assertEqual(hub.stable(), {"0.1.103": False, "0.1.102": True, "0.1.101": True}, "首次由说明目录生成")
        self.publish("0.1.104")
        release.promote("0.1.104", target="windows")
        stable, beta = hub.feed(release.STABLE), hub.feed(release.BETA)
        self.assertEqual(stable.pop("notes"), "新功能\n渠道：能选测试版\n修复\n启动：更快", "并入没转正的 0.1.103，略去仅测试版")
        beta.pop("notes", None)
        self.assertEqual(stable, beta, "同一份制品")
        archive = "Flower-Desktop-0.1.104-win32-x64.zip"
        self.assertEqual(hub.files(release.STABLE)[archive], hub.files(release.BETA)[archive])
        self.assertEqual(hub.stable(), {"0.1.104": True, "0.1.103": False, "0.1.102": True, "0.1.101": True})
        page = hub.releases[release.TAG_PREFIX + "0.1.104"]
        self.assertEqual((page["prerelease"], page["latest"]), (False, True))
        before = {tag: hub.files(tag) for tag in hub.releases}
        release.promote("0.1.104", target="windows")
        self.publish("0.1.104")
        self.assertEqual({tag: hub.files(tag) for tag in hub.releases}, before, "重跑什么都不变，也不会改回测试版")
        self.build("0.1.103")
        writes = hub.writes
        with self.assertRaisesRegex(ValueError, "拒绝降到"):
            release.publish(self.root, "0.1.103", "3" * 40, target="windows")
        with self.assertRaisesRegex(ValueError, "拒绝降到"):
            release.promote("0.1.103", target="windows")
        self.assertEqual(hub.writes, writes, "拒绝之前没有写过任何东西")

    def test_suffixed_betas_share_one_number_and_only_the_last_becomes_stable(self):
        hub = self.repository()
        self.publish("0.2.0")
        self.publish("0.2.0-2")
        page = hub.releases["flower-desktop-v0.2.0-beta.2"]
        self.assertEqual((page["title"], page["prerelease"]), ("Flower Desktop 0.2.0-beta.2", True))
        self.assertEqual(hub.releases["flower-desktop-v0.2.0-beta.1"]["title"], "Flower Desktop 0.2.0-beta.1")
        self.assertEqual(hub.feed(release.BETA)["version"], "0.2.0-2", "清单与文件名写包里的版本，旧客户端认得")
        writes = hub.writes
        with self.assertRaisesRegex(ValueError, "最新的测试版是 0.2.0-beta.2"):
            release.promote("0.2.0", target="windows")
        self.assertEqual((hub.writes, hub.feed(release.STABLE)["version"]), (writes, "0.1.102"), "有更新的测试版时不能转旧的")
        release.promote("0.2.0-2", target="windows")
        self.assertEqual((page["title"], page["prerelease"], page["latest"]), ("Flower Desktop 0.2.0", False, True))
        self.assertEqual(hub.feed(release.STABLE)["version"], "0.2.0-2", "用的是测试过的包")
        self.assertEqual(hub.feed(release.STABLE)["notes"], "新功能\n甲：一\n修复\n乙：二")
        release.promote("0.2.0-2", target="windows")
        self.publish("0.2.0-2")
        writes = hub.writes
        with self.assertRaisesRegex(ValueError, "0.2.0 已经是稳定版"):
            self.publish("0.2.0-3")
        self.assertEqual(hub.writes, writes, "拒绝之前没有写过任何东西")
        self.publish("0.2.1")
        self.assertIn("flower-desktop-v0.2.1-beta.1", hub.releases)

    def test_older_beta_stays_beta_while_the_next_one_is_half_published(self):
        # 第 2 个测试版换了清单、还没登记日志就断了：日志里最新的仍是第 1 个，但已经有人用上第 2 个，不能把第 1 个转正。
        hub = self.repository()
        self.publish("0.2.0")
        with patch.object(release, "changelog", side_effect=RuntimeError("断线")), self.assertRaisesRegex(RuntimeError, "断线"):
            self.publish("0.2.0-2")
        writes = hub.writes
        with self.assertRaisesRegex(ValueError, "最新的测试版是 0.2.0-beta.2，不能转 0.2.0-beta.1"):
            release.promote("0.2.0", target="windows")
        self.assertEqual(hub.writes, writes, "拒绝之前没有写过任何东西")
        self.publish("0.2.0-2")
        release.promote("0.2.0-2", target="windows")
        self.assertEqual(hub.feed(release.STABLE)["version"], "0.2.0-2")

    def test_any_interruption_can_be_rerun_to_the_same_result(self):
        def flow(hub, fail_at=None):
            hub.fail_at = fail_at
            interrupted = False
            for step in (lambda: self.publish("0.1.103"), lambda: self.publish("0.1.104"),
                         lambda: release.promote("0.1.104", target="windows")):
                try:
                    step()
                except RuntimeError:
                    interrupted = True
                    step()
            return interrupted

        def result(hub):
            return {tag: ({k: v for k, v in hub.files(tag).items() if ".next-" not in k}, item["draft"], item["prerelease"],
                          item["latest"]) for tag, item in hub.releases.items()}

        # 每次重建的 ZIP 字节相同，中断后重跑的结果才可以逐字节比较。
        with patch("zipfile.time.localtime", return_value=(2026, 12, 28, 0, 0, 0, 0, 0, 0)):
            clean = self.repository()
            flow(clean)
            expected = result(clean)
            for fail_at in range(1, clean.writes + 1):
                hub = Hub()
                hub.releases = {release.STABLE: {**clean.releases[release.STABLE], "files": {}}}
                hub.serial = 1
                hub.add(release.STABLE, release.FEED, json.dumps({"version": "0.1.102"}).encode())
                with self.subTest(fail_at=fail_at), patch.object(release, "gh", hub.gh):
                    self.assertTrue(flow(hub, fail_at))
                    actual = result(hub)
                    # 改名中断后重试时备份会是同一份内容或上一份，不影响应用读取。
                    for files in (actual, expected):
                        for tag in files:
                            for name in [name for name in files[tag][0] if name.endswith(".previous")]:
                                del files[tag][0][name]
                    self.assertEqual(actual, expected, hub.log[fail_at - 1])

    def test_version_that_never_reached_beta_cannot_be_promoted(self):
        # 0.1.103 的更新包没传上测试版频道就断了，随后 0.1.104 正常发布：没人用过的 0.1.103 不能转正。
        hub = self.repository()
        real = hub.gh

        def cut(*args, **options):
            if args[:3] == ("release", "upload", release.BETA):
                raise RuntimeError("断线")
            return real(*args, **options)

        with patch.object(release, "gh", cut), self.assertRaisesRegex(RuntimeError, "断线"):
            self.publish("0.1.103")
        self.publish("0.1.104")
        self.assertEqual(hub.stable(), {"0.1.104": False, "0.1.102": True, "0.1.101": True})
        with self.assertRaises(release.subprocess.CalledProcessError):
            release.promote("0.1.103", target="windows")
        self.assertEqual(hub.feed(release.STABLE)["version"], "0.1.102")

    def test_next_release_logs_a_beta_that_broke_off_before_logging(self):
        # 0.1.103 的清单已经切换、日志没登记就断了；直接发 0.1.104 时一并补上，转正的说明不漏它的改动。
        hub = self.repository()
        with patch.object(release, "changelog", side_effect=RuntimeError("断线")), self.assertRaisesRegex(RuntimeError, "断线"):
            self.publish("0.1.103")
        self.assertEqual(hub.feed(release.BETA)["version"], "0.1.103")
        self.assertNotIn(release.CHANGELOG, hub.files(release.STABLE))
        self.publish("0.1.104")
        self.assertEqual(hub.stable(), {"0.1.104": False, "0.1.103": False, "0.1.102": True, "0.1.101": True})
        release.promote("0.1.104", target="windows")
        self.assertIn("渠道：能选测试版", hub.feed(release.STABLE)["notes"])

    def test_promote_requires_a_finished_beta(self):
        hub = self.repository()
        with self.assertRaisesRegex(ValueError, "还没有公开"):
            release.promote("0.1.103", target="windows")
        self.publish("0.1.103")
        del hub.releases[release.BETA]["files"][release.FEED]
        with self.assertRaisesRegex(ValueError, "没有清单"):
            release.promote("0.1.103", target="windows")
        hub.add(release.BETA, release.FEED, json.dumps({"version": "0.1.102"}).encode())
        with self.assertRaisesRegex(ValueError, "还没有发布完成"):
            release.promote("0.1.103", target="windows")
        hub.add(release.BETA, release.FEED, json.dumps({"version": "0.1.103", "sha256": "0" * 64}).encode())
        with self.assertRaisesRegex(ValueError, "还没有发布完成"):
            release.promote("0.1.103", target="windows")
        self.assertEqual(hub.feed(release.STABLE)["version"], "0.1.102")


if __name__ == "__main__":
    unittest.main()
