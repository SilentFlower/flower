"""向已发布的版本附加通过原生验收的首装包，保留更新频道与原制品。"""
import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess
import tempfile
import time

REPO = "SilentFlower/flower"
SUMS = "INSTALLER-SHA256SUMS.txt"


def gh(*arguments):
    """执行 GitHub CLI 并返回标准输出，非零退出时中止发布。"""
    return subprocess.check_output(["gh", *map(str, arguments)], text=True)


def api(path, *args):
    """读取或更新当前公开仓库的 GitHub REST 资源。"""
    return json.loads(gh("api", f"repos/{REPO}/{path}", *args))


def sha(path):
    """以流方式计算安装文件的 SHA-256。"""
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def release_assets(release_id):
    """按文件名索引版本页上的所有附件。"""
    pages = api(f"releases/{release_id}/assets?per_page=100", "--paginate", "--slurp")
    return {item["name"]: item for page in pages for item in page}


def upload(tag, release_id, path, existing):
    """清理中断的上传占位符，复用完整附件或上传并核对本地字节。"""
    if existing and existing["state"] == "starter" and not existing["size"]:
        gh("api", f"repos/{REPO}/releases/assets/{existing['id']}", "-X", "DELETE")
        existing = None
    if not existing:
        gh("release", "upload", tag, path, "--repo", REPO)
        # 列表读取偶尔落后于刚完成的上传，先等附件可见再核对摘要。
        for delay in (0, 1, 2, 4, 8):
            if delay:
                time.sleep(delay)
            existing = release_assets(release_id).get(path.name)
            if existing and existing["state"] == "uploaded":
                break
        if not existing or existing.get("digest") != "sha256:" + sha(path) or existing["size"] != path.stat().st_size:
            raise ValueError(f"远端摘要与本次上传不符：{path.name}")
    if existing["state"] != "uploaded" or not existing["size"] or not re.fullmatch(r"sha256:[a-f0-9]{64}", existing.get("digest") or ""):
        raise ValueError(f"版本页附件不完整：{path.name}")
    return existing["digest"].removeprefix("sha256:")


def publish_revision(directory, item, known, tag, setup, revision):
    """在同一版本页发布 Windows 安装向导修订版，按公开字节生成独立校验值。"""
    if not re.fullmatch(r"[1-9][0-9]{0,5}", revision) or not known.get(setup):
        raise ValueError("安装器修订号无效或尚无初版 EXE")
    if {p.name for p in directory.iterdir()} != {setup}:
        raise ValueError("修订作业应仅提供 Windows 安装器")
    name = setup.removesuffix(".exe") + f"-r{revision}.exe"
    matcher = re.compile(re.escape(setup.removesuffix(".exe")) + r"-r([1-9][0-9]*)\.exe")
    if any(int(match[1]) > int(revision) for n in known if (match := matcher.fullmatch(n))):
        raise ValueError("版本页已有更新的安装向导修订版")
    revision_exe = directory / name
    (directory / setup).rename(revision_exe)
    digest = upload(tag, item["id"], revision_exe, known.get(name))
    checksum = directory / (name + ".sha256")
    checksum.write_text(f"{digest}  {name}\n")
    if upload(tag, item["id"], checksum, known.get(checksum.name)) != sha(checksum):
        raise ValueError("安装向导修订版校验不符")
    base = f"https://github.com/{REPO}/releases/download/{tag}/"
    body = item.get("body") or ""
    line = (f"- Windows x64：[下载新版安装 EXE]({base}{name}) · [校验值]({base}{checksum.name})。"
            "可选择安装目录和桌面快捷方式。")
    new_body, count = re.subn(r"(?m)^- Windows x64：[^\n]*", lambda _: line, body, count=1)
    if not count:
        new_body = line + "\n\n" + body
    new_body = new_body.replace("三种安装包的校验值见", "两款 Mac DMG 和初版 Windows 安装包的校验值见")
    if new_body != body:
        api(f"releases/{item['id']}", "-X", "PATCH", "-f", "body=" + new_body)


def publish(directory, version, label, manual_mac, revision="", portable=""):
    """上传选定平台的安装包，按版本页已有附件恢复中断的补发。

    version 是包里的版本（0.2.0-2），附件按它命名；label 是标签用的写法（0.2.0-beta.2），按它找版本页。

    portable 为安装器所用便携 ZIP 的 SHA-256。主发行工作流在版本页公开前就用本次运行的制品构建安装器，
    版本页公开后重跑时本次重建的便携包可能与公开的字节不同，因此上架前必须与版本页的便携包摘要一致。
    """
    if not re.fullmatch(r"(?:0|[1-9][0-9]{0,7})(?:\.(?:0|[1-9][0-9]{0,7})){2}(?:-(?:[2-9]|[1-9][0-9]{1,3}))?", version):
        raise ValueError("无效的桌面版本")
    tag = "flower-desktop-v" + label
    item = api("releases/tags/" + tag)
    if item["draft"] or item["tag_name"] != tag:
        raise ValueError("仅支持已公开的版本")
    known = release_assets(item["id"])
    prefix = f"Flower-Desktop-{version}-"
    if portable and known.get(prefix + "win32-x64-portable.zip", {}).get("digest") != "sha256:" + portable:
        raise ValueError(f"安装器所含便携包与已公开版本不一致，请推送 flower-desktop-installers-v{label} 补发")
    names = [prefix + "win32-x64-setup.exe"]
    if revision:
        if manual_mac:
            raise ValueError("Windows 安装器修订模式只接受 EXE")
        return publish_revision(directory, item, known, tag, names[0], revision)
    if manual_mac:
        names.extend(prefix + f"darwin-{arch}-manual.dmg" for arch in ("arm64", "x64"))
    if {p.name for p in directory.iterdir()} != set(names):
        raise ValueError("验收通过的文件与平台范围不一致")
    if known.get(SUMS, {}).get("state") == "uploaded" and not set(names).issubset(known):
        raise ValueError("已有安装包校验清单，补发范围与已发布版本不一致")
    checks = {}
    for name in names:
        path = directory / name
        if path.stat().st_size == 0:
            raise ValueError(f"安装包为空：{name}")
        # 重建 DMG 和安装 EXE 的字节可能变化。已公开的版本化附件是重试时的依据。
        checks[name] = upload(tag, item["id"], path, known.get(name))
    with tempfile.TemporaryDirectory() as temp:
        sums = Path(temp) / SUMS
        sums.write_text("".join(f"{checks[n]}  {n}\n" for n in sorted(names)))
        if upload(tag, item["id"], sums, known.get(SUMS)) != sha(sums):
            raise ValueError("安装包校验清单不一致")
    heading = "### 首次安装"
    base = f"https://github.com/{REPO}/releases/download/{tag}/"
    section = [heading, "", f"- Windows x64：[下载安装程序]({base}{names[0]})，安装后从开始菜单打开 Flower Desktop。"]
    if manual_mac:
        section += [f"- macOS：[Apple Silicon]({base}{names[1]}) 或 [Intel]({base}{names[2]})。打开 DMG，把应用拖入“应用程序”。",
                    "- Mac 版采用临时签名，未经 Apple 公证。首次打开时系统可能提示无法验证开发者。确认来源后可查阅 [Apple 打开说明](https://support.apple.com/zh-cn/102445)。后续更新请下载新版 DMG 并替换应用。"]
    section.append(f"- 三种安装包的校验值见 [{SUMS}]({base}{SUMS})。" if manual_mac else f"- 安装程序的校验值见 [{SUMS}]({base}{SUMS})。")
    body = item.get("body") or ""
    block = "\n".join(section)
    if heading not in body:
        api("releases/" + str(item["id"]), "-X", "PATCH", "-f", "body=" + block + "\n\n" + body)
    print(f"已核对 {len(names)} 个安装包，并更新 {tag} 的安装说明。")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    parser.add_argument("version", help="包里的版本，如 0.2.0-2")
    parser.add_argument("label", help="标签用的写法，如 0.2.0-beta.2")
    parser.add_argument("manual_mac", choices=["true", "false"])
    parser.add_argument("revision", nargs="?", default="")
    parser.add_argument("--portable-sha", default="", help="安装器所用便携 ZIP 的 SHA-256，须与版本页一致")
    options = parser.parse_args()
    publish(options.folder, options.version, options.label, options.manual_mac == "true", options.revision, options.portable_sha)
