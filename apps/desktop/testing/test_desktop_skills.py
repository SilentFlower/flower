"""校验技能发布：任何一步断线后重跑都得到同样的线上文件，取不到现有文件时不会当成第一次发布。"""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


skills = load("desktop_skills", HERE.parent / "scripts/publish-skills.py")
Hub = load("desktop_release_tests", HERE / "test_desktop_release.py").Hub
STABLE, BETA = skills.FEEDS

SCRIPT = """
import { createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { updateFeeds } from "%s";
const [action, version, directory, source] = process.argv.slice(1);
updateFeeds({ action, version, directory, source, privateKey: createPrivateKey(process.env.KEY) });
""" % (HERE.parent / "scripts/skills-feed.mjs").as_uri()


class SkillTests(unittest.TestCase):
    """用内存里的仓库与真实的签名脚本走一遍发布。"""

    @classmethod
    def setUpClass(cls):
        cls.key = subprocess.run(
            ["node", "-p", "require('crypto').generateKeyPairSync('ed25519').privateKey.export({type:'pkcs8',format:'pem'})"],
            check=True, capture_output=True, text=True).stdout

    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.source = Path(scratch.name)
        (self.source / "office-pptx").mkdir()
        self.version("1.0.0")

    def version(self, version):
        """改仓库里的技能版本。"""
        (self.source / "release.json").write_text(json.dumps({"version": version, "minApp": "0.1.31", "needs": {}}))
        (self.source / "office-pptx/SKILL.md").write_text(f"---\nname: office-pptx\ndescription: x\n---\n{version}\n")

    def update(self, action, version, directory):
        """代替正式密钥与仓库里的技能源，其余与正式脚本相同。"""
        subprocess.run(["node", "--input-type=module", "-e", SCRIPT, action, version, str(directory), str(self.source)],
                       check=True, env={**os.environ, "KEY": self.key}, capture_output=True)

    def hub(self):
        hub = Hub()
        hub.releases = {skills.COMPONENTS: {"id": 1, "tag_name": skills.COMPONENTS, "draft": False, "prerelease": True,
                                            "latest": False, "files": {}}}
        hub.serial = 1
        return hub

    def run_steps(self, hub, fail_at=None):
        """发 1.0.0、1.1.0，转正 1.0.0，再作废 1.1.0；断线的那一步重跑一次。"""
        hub.fail_at = fail_at
        for action, version in (("publish", "1.0.0"), ("publish", "1.1.0"), ("promote", "1.0.0"), ("revoke", "1.1.0")):
            self.version(version)
            try:
                skills.publish(action, version)
            except RuntimeError:
                skills.publish(action, version)
        files = hub.files(skills.COMPONENTS)
        return {name: files[name] for name in (STABLE, BETA)}

    def test_any_interruption_can_be_rerun_to_the_same_result(self):
        with patch.object(skills, "update", self.update):
            clean = self.hub()
            with patch.object(skills.desktop, "gh", clean.gh):
                expected = self.run_steps(clean)
            listed = json.loads(json.loads(expected[STABLE])["payload"])
            self.assertEqual([entry["version"] for entry in listed["versions"]], ["1.1.0", "1.0.0"])
            self.assertTrue(listed["versions"][0]["revoked"])
            for fail_at in range(1, clean.writes + 1):
                hub = self.hub()
                with self.subTest(fail_at=fail_at), patch.object(skills.desktop, "gh", hub.gh):
                    self.assertEqual(self.run_steps(hub, fail_at), expected, hub.log[fail_at - 1])

    def test_failed_download_stops_before_anything_is_written(self):
        hub = self.hub()
        with patch.object(skills, "update", self.update), patch.object(skills.desktop, "gh", hub.gh):
            skills.publish("publish", "1.0.0")
            before = hub.files(skills.COMPONENTS)

            def broken(*args, **options):
                if "download" in args:
                    raise RuntimeError("取不下来")
                return hub.gh(*args, **options)

            self.version("1.1.0")
            with patch.object(skills.desktop, "gh", broken), self.assertRaisesRegex(RuntimeError, "取不下来"):
                skills.publish("publish", "1.1.0")
            self.assertEqual(hub.files(skills.COMPONENTS), before)

    def test_feed_names_match_the_app(self):
        names = subprocess.run(
            ["node", "--input-type=module", "-e",
             f'import {{ feedName }} from "{(HERE.parent / "workbench/official-skills.mjs").as_uri()}";'
             'console.log(["stable", "beta"].map((track) => feedName("flower-office", track)).join(" "))'],
            check=True, capture_output=True, text=True).stdout.split()
        self.assertEqual(names, list(skills.FEEDS))


if __name__ == "__main__":
    unittest.main()
