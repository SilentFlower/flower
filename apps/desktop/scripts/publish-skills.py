"""发布「Office 文档」的技能：取线上两份文件，交给 skills-feed.mjs 改好并签名，再传回去。

动作：publish 发到测试版，promote 转成稳定版，revoke 两边作废。中断后重跑同一个动作会接着做完。
企业的下载源把两份签好的文件原样转存即可，不需要私钥。
"""
import argparse
import importlib.util
from pathlib import Path
import subprocess
import tempfile

spec = importlib.util.spec_from_file_location("desktop_release", Path(__file__).with_name("publish-desktop.py"))
desktop = importlib.util.module_from_spec(spec)
spec.loader.exec_module(desktop)

COMPONENTS = "flower-desktop-components"
FEEDS = ("flower-office-skills.json", "flower-office-skills-beta.json")


def update(action, version, directory):
    """改目录里的两份文件并签名。"""
    script = Path(__file__).with_name("skills-feed.mjs")
    subprocess.run(["node", str(script), action, version, str(directory)], check=True)


def publish(action, version):
    """完成一个动作：先把改过的文件都传上去核对，再逐个换名；没变的不动。"""
    desktop.semver(version)
    item = desktop.release(COMPONENTS)
    desktop.require(item and not item["draft"], f"发行 {COMPONENTS} 还没有公开")
    with tempfile.TemporaryDirectory(prefix="flower-skills-") as tmp:
        fetched, work, scratch = (Path(tmp) / name for name in ("fetched", "work", "scratch"))
        for folder in (fetched, work, scratch):
            folder.mkdir()
        known = desktop.assets(item)
        for name in FEEDS:
            # 按附件列表判断有没有，上次换名中断时改读 .previous；取不下来会报错停下，不会当成第一次发布。
            saved = desktop.fetch_json(COMPONENTS, known, name, fetched)
            if saved:
                (work / name).write_bytes(saved.read_bytes())
        update(action, version, work)
        desktop.replace_files(COMPONENTS, item, [work / name for name in FEEDS if (work / name).exists()], scratch)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["publish", "promote", "revoke"])
    parser.add_argument("version")
    args = parser.parse_args()
    publish(args.action, args.version)
    print(f"技能 {args.version} 的 {args.action} 已完成。")
