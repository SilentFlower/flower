"""验证桌面发行制品，并用 GitHub CLI 发布版本和推进公开更新频道。

标签发布的版本先进测试版频道（版本页为预发布）；确认没问题后用 --promote 转成稳定版。两个频道用的是同一份制品，
转正只切换稳定频道的清单，不重新构建。

命令行收的是包里的版本（0.2.0-2），标签、版本页标题写给人看的样子（0.2.0-beta.2，转正后标题为 0.2.0），
两种写法的对应见 workbench/desktop-version.mjs。
"""
import argparse
import hashlib
import json
from pathlib import Path
import plistlib
import re
import subprocess
import tempfile
import time
from zipfile import ZipFile

REPO = "SilentFlower/flower"
STABLE = "flower-desktop-stable"
BETA = "flower-desktop-beta"
CHANGELOG = "flower-desktop-changelog.json"
DESKTOP = Path(__file__).resolve().parents[1]
TAG_PREFIX = "flower-desktop-v"
FEED = "flower-desktop-update.json"
VERSION = r"(?:0|[1-9][0-9]{0,7})\.(?:0|[1-9][0-9]{0,7})\.(?:0|[1-9][0-9]{0,7})(?:-(?:[2-9]|[1-9][0-9]{1,3}))?"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def semver(version):
    """比较用的四段数字，第四段是第几次打包，不带的是第 1 次。"""
    require(isinstance(version, str) and re.fullmatch(VERSION, version), f"无效的桌面版本 {version}")
    number, _, build = version.partition("-")
    return (*map(int, number.split(".")), int(build or 1))


def label(version, stable=False):
    """给人看的写法：0.2.0-2 是 0.2.0-beta.2，转正后是 0.2.0。0.2.0 之前的版本没有后缀。"""
    number = semver(version)
    if number < (0, 2):
        return version
    released = version.partition("-")[0]
    return released if stable else f"{released}-beta.{number[3]}"


def tag_of(version):
    return TAG_PREFIX + label(version)


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def validate(directory, version, stable=False, target="all"):
    """核对每个平台的首装布局、更新版本与固定下载地址，返回版本化文件和频道清单。"""
    semver(version)
    require(target in ("all", "windows"), "未知的发行平台范围")
    prefix = f"Flower-Desktop-{version}-"
    winzip = prefix + "win32-x64.zip"
    portable = prefix + "win32-x64-portable.zip"
    win = json.loads((directory / FEED).read_bytes())
    require(win.get("product") == "Flower Desktop" and win.get("platform") == "win32-x64"
            and win.get("version") == version and win.get("channel") == "stable"
            and win.get("download") == winzip, "Windows 稳定清单与发行版本不一致")
    require(win.get("size") == (directory / winzip).stat().st_size and win.get("sha256") == digest(directory / winzip),
            "Windows 更新 ZIP 大小或摘要有误")
    with ZipFile(directory / portable) as first, ZipFile(directory / winzip) as update:
        require(first.read("current.txt").decode().strip() == version and
                first.read(".flower-desktop-managed").decode().strip() == "flower-desktop-portable-1" and
                "Flower Desktop.exe" in first.namelist(), "Windows 首装包缺少固定入口")
        marker = json.loads(update.read("flower-desktop-build.json"))
        # 包内标记另带插件接口版本（企业组包据此核对扩展）；其余字段必须正好是公开稳定版的，企业包等多出字段的一律拒绝。
        expected = {"product": "Flower Desktop", "platform": "win32-x64", "version": version, "channel": "stable"}
        require(set(marker) == {*expected, "pluginApiVersion"} and isinstance(marker["pluginApiVersion"], str)
                and all(marker[key] == value for key, value in expected.items()), "更新 ZIP 的包内标记不符")
        nested = f"versions/{version}/"
        for name in ("Flower Desktop.exe", "flower-desktop-build.json", "resources/app.asar"):
            require(first.getinfo(nested + name).CRC == update.getinfo(name).CRC and
                    first.getinfo(nested + name).file_size == update.getinfo(name).file_size, "首装和更新包的载荷不匹配")
    binaries = [portable, winzip]
    updates = [winzip]
    feeds = [FEED]
    if target == "windows":
        return binaries, updates, feeds
    for arch in ("arm64", "x64"):
        base = prefix + "darwin-" + arch
        dmg, archive, feed = base + ".dmg", base + ".zip", f"flower-desktop-mac-{arch}.json"
        require((directory / dmg).stat().st_size > 0, f"{arch} 磁盘映像为空")
        mac = json.loads((directory / feed).read_bytes())
        require(mac.get("currentRelease") == version, f"{arch} 的更新清单版本不符")
        entries = [r["updateTo"] for r in mac["releases"] if r["version"] == version]
        url = f"https://github.com/{REPO}/releases/download/{STABLE}/{archive}"
        require(len(entries) == 1 and entries[0].get("version") == version and entries[0].get("url") == url,
                f"{arch} 的更新包与版本或稳定下载地址不一致")
        with ZipFile(directory / archive) as bundle:
            info = plistlib.loads(bundle.read("Flower Desktop.app/Contents/Info.plist"))
            app_id = "com.silentflower.flower-desktop"
            allowed_ids = {app_id} if stable else {app_id, app_id + ".preview"}
            require(info.get("CFBundleIdentifier") in allowed_ids, f"{arch} 应用身份和发布渠道不匹配")
            require(info.get("CFBundleShortVersionString") == version, f"{arch} 的 .app 版本不一致")
        binaries.extend([dmg, archive])
        updates.append(archive)
        feeds.append(feed)
    return binaries, updates, feeds


def gh(*args, missing_ok=False):
    result = subprocess.run(["gh", *map(str, args)], capture_output=True, text=True)
    if result.returncode:
        if missing_ok and "HTTP 404" in result.stderr:
            return None
        raise RuntimeError(result.stderr.strip() or "GitHub CLI 调用失败")
    return result.stdout


def api(path, *options, missing_ok=False):
    data = gh("api", f"repos/{REPO}/{path}", *options, missing_ok=missing_ok)
    return json.loads(data) if data else None


def release(tag):
    found = api("releases/tags/" + tag, missing_ok=True)
    if found:
        return found
    # 按标签的 API 可能忽略草稿；重跑时查找原草稿，避免创建重名发行。
    pages = api("releases?per_page=100", "--paginate", "--slurp")
    return next((r for page in pages for r in page if r["tag_name"] == tag), None)


def create_draft(tag, commit, title, notes):
    """创建草稿，并等候后续按标签上传的 CLI 能查到本次创建的 Release。"""
    created = api("releases", "-X", "POST", "-f", f"tag_name={tag}", "-f", f"target_commitish={commit}",
                  "-f", f"name={title}", "-f", f"body={notes}", "-F", "draft=true")
    # GitHub 的读取可能落后于创建响应。按返回的 ID 匹配，避免将文件传给同名草稿。
    for delay in (0, 1, 2, 4, 8, 16, 30):
        if delay:
            time.sleep(delay)
        visible = release(tag)
        if visible and visible["id"] == created["id"]:
            return created
    raise RuntimeError(f"草稿 {created['id']} 已创建，按标签 {tag} 查询仍未就绪，请重跑本标签的发布作业")


def assets(item):
    pages = api(f"releases/{item['id']}/assets?per_page=100", "--paginate", "--slurp")
    return {asset["name"]: asset for page in pages for asset in page}


def upload(tag, path):
    gh("release", "upload", tag, path, "--repo", REPO)


def download(tag, name, directory):
    gh("release", "download", tag, "--repo", REPO, "--pattern", name, "--dir", directory, "--clobber")
    return directory / name


def ensure_asset(tag, item, known, path, sha):
    old = known.get(path.name)
    if old and old["state"] == "starter" and not old["size"]:
        # GitHub 在上传中断时可能留下一个空占位符。
        api(f"releases/assets/{old['id']}", "-X", "DELETE")
        old = None
    if not old:
        upload(tag, path)
        old = assets(item)[path.name]
    require(old.get("state") == "uploaded" and old.get("size") == path.stat().st_size
            and old.get("digest") == "sha256:" + sha, f"远端附件内容不符，请保留已发布版本：{path.name}")
    known[path.name] = old
    return old


def rename_asset(asset, name):
    api(f"releases/assets/{asset['id']}", "-X", "PATCH", "-f", f"name={name}")


def advance_feed(item, name, staged, sha):
    known = assets(item)
    current, backup = known.get(name), known.get(name + ".previous")
    if current and current.get("digest") == "sha256:" + sha:
        return
    # 先上传校验新清单，切换名称时留存上一份。重试可从两次命名之间继续。
    if current:
        if backup:
            api(f"releases/assets/{backup['id']}", "-X", "DELETE")
        rename_asset(current, name + ".previous")
        backup = current
    try:
        rename_asset(staged, name)
    except RuntimeError:
        if backup and name not in assets(item):
            rename_asset(backup, name)
        raise


def changelog(*args):
    """调用 scripts/changelog.mjs 登记或转正一个版本，返回它打印的合并说明。"""
    script = DESKTOP / "scripts" / "changelog.mjs"
    return subprocess.run(["node", str(script), *map(str, args)], check=True, stdout=subprocess.PIPE, text=True).stdout


def feed_version(name, content):
    return content["version" if name == FEED else "currentRelease"]


def fetch_json(tag, known, name, directory):
    """取频道里的清单或日志。上次改名中断时正式名称缺失，改读 .previous；两者都没有才算没有。"""
    for existing in (name, name + ".previous"):
        if existing in known:
            return download(tag, existing, directory)
    return None


def replace_files(tag, item, files, scratch):
    """逐个切换频道里固定名称的文件：先全部上传校验，再改名。内容没变的跳过。"""
    known = assets(item)
    staged = []
    for path in files:
        sha = digest(path)
        if known.get(path.name, {}).get("digest") == "sha256:" + sha:
            continue
        copy = scratch / f"{path.name}.next-{sha[:16]}"
        copy.write_bytes(path.read_bytes())
        staged.append((path.name, ensure_asset(tag, item, known, copy, sha), sha))
    for name, asset, sha in staged:
        advance_feed(item, name, asset, sha)
    final = assets(item)
    for path in files:
        require(final.get(path.name, {}).get("digest") == "sha256:" + digest(path), f"{tag} 复核失败：{path.name}")


def channel(tag, title, body, commit):
    """取固定频道的 Release，没有时创建草稿。"""
    return release(tag) or create_draft(tag, commit, title, body)


def open_channel(tag, item):
    if item["draft"]:
        gh("release", "edit", tag, "--draft=false", "--latest=false", "--repo", REPO)


def verified_release(tag, item, version, target, directory):
    """取回已公开版本页的原制品并逐个核对摘要。签名及公证会使重建包的字节不同，版本页是之后每一步的唯一来源。"""
    gh("release", "download", tag, "--repo", REPO, "--dir", directory)
    binaries, updates, feeds = validate(directory, version, stable=True, target=target)
    originals = assets(item)
    for name in binaries + feeds:
        require(originals[name].get("digest") == "sha256:" + digest(directory / name), f"版本附件摘要不符：{name}")
    return updates, feeds


def publish(directory, version, commit, target="all"):
    """发布标签选定的平台制品（预发布），再推进测试版频道并登记更新日志。"""
    binaries, _, feeds = validate(directory, version, stable=True, target=target)
    tag = tag_of(version)
    require(re.fullmatch(r"[a-f0-9]{40}", commit) and api(f"commits/{tag}")["sha"] == commit,
            "远程版本标签与本次构建提交不一致")
    stable, beta = release(STABLE), release(BETA)
    with tempfile.TemporaryDirectory(prefix="flower-release-") as tmp:
        scratch = Path(tmp)
        stable_assets, beta_assets = (assets(item) if item else {} for item in (stable, beta))
        current = {}
        for item_tag, known in ((STABLE, stable_assets), (BETA, beta_assets)):
            for existing in (FEED, FEED + ".previous"):
                if existing not in known:
                    continue
                prior = feed_version(FEED, json.loads(download(item_tag, existing, scratch).read_bytes()))
                current.setdefault(item_tag, prior)
                require(semver(version) >= semver(prior), f"频道 {item_tag} 已在 {prior}，拒绝降到 {version}")
        # 转正用的是测试过的包：同一个号转过以后再发，就会有两个不同的包都叫 0.2.0。
        released = current.get(STABLE, version)
        require(released == version or semver(released)[:3] != semver(version)[:3],
                f"{label(version, stable=True)} 已经是稳定版，测试版要用更高的号")
        tagged = release(tag)
        if not tagged:
            notes = "Windows x64 首次安装请下载 portable.zip，完整解压后打开顶层的 Flower Desktop.exe。"
            if target == "all":
                notes += "macOS 首次安装请选择对应处理器的 DMG。"
            notes += "已安装的工作台会按所选的更新渠道自动检查更新。"
            tagged = create_draft(tag, commit, f"Flower Desktop {label(version)}", notes)
        canonical = scratch / "version"
        canonical.mkdir()
        if tagged["draft"]:
            sums = {name: digest(directory / name) for name in binaries + feeds}
            (directory / "SHA256SUMS.txt").write_text("".join(f"{sha}  {name}\n" for name, sha in sorted(sums.items())))
            gh("release", "upload", tag, *(directory / name for name in [*binaries, *feeds, "SHA256SUMS.txt"]),
               "--clobber", "--repo", REPO)
            originals = assets(tagged)
            for name, sha in sums.items():
                require(originals[name].get("digest") == "sha256:" + sha, f"草稿附件摘要不符：{name}")
            gh("release", "edit", tag, "--draft=false", "--prerelease", "--latest=false", "--repo", REPO)
            canonical = directory
        else:
            verified_release(tag, tagged, version, target, canonical)
        # Mac 清单里写死了稳定频道的下载地址，测试版只推进 Windows。
        beta = beta or channel(BETA, "Flower Desktop 测试版更新频道",
                               "此频道为选了测试版的 Flower Desktop 提供更新。首次安装请从对应版本的 Release 下载。", commit)
        archive = canonical / f"Flower-Desktop-{version}-win32-x64.zip"
        ensure_asset(BETA, beta, assets(beta), archive, digest(archive))
        replace_files(BETA, beta, [canonical / FEED], scratch)
        open_channel(BETA, beta)
        # 更新日志放在稳定频道，两个频道的应用读同一份。清单切换完才登记：转正只认日志里有的版本，
        # 提前登记会让中途失败、没人用过的版本也能转正。应用在这之间看到新版本时，先用清单里的说明。
        stable = stable or channel(STABLE, "Flower Desktop 稳定更新频道",
                                   "此频道为已安装的 Flower Desktop 提供更新。首次安装请从对应版本的 Release 下载。", commit)
        log = scratch / CHANGELOG
        saved = fetch_json(STABLE, stable_assets, CHANGELOG, scratch)
        if saved and saved != log:
            log.write_bytes(saved.read_bytes())
        through = ["--stable-through", current[STABLE]] if STABLE in current else []
        logged = {entry["version"] for entry in json.loads(log.read_bytes())["versions"]} if saved else set()
        # 上一个测试版可能断在切换清单之后、登记日志之前：它已经有人在用，又不能再重跑，这次一并补上。
        if current.get(BETA, version) not in logged | {version}:
            changelog("publish", log, current[BETA], DESKTOP / "release-notes", *through)
        changelog("publish", log, version, DESKTOP / "release-notes", *through)
        replace_files(STABLE, stable, [log], scratch)
        open_channel(STABLE, stable)


def promote(version, target="all"):
    """把已在测试版频道的版本转成稳定版：同一份制品，清单说明换成与上一个稳定版以来的合并说明。可重复执行。"""
    tag = tag_of(version)
    tagged, stable, beta = release(tag), release(STABLE), release(BETA)
    require(tagged and not tagged["draft"], f"版本页 {tag} 还没有公开")
    require(stable and beta, "更新频道还没有建立，请先发布测试版")
    with tempfile.TemporaryDirectory(prefix="flower-promote-") as tmp:
        scratch = Path(tmp)
        stable_assets, beta_assets = assets(stable), assets(beta)
        canonical = scratch / "version"
        canonical.mkdir()
        updates, feeds = verified_release(tag, tagged, version, target, canonical)
        latest = fetch_json(BETA, beta_assets, FEED, scratch)
        require(latest, "测试版频道没有清单，请先重跑这个版本的发布作业")
        latest = json.loads(latest.read_bytes())
        released = json.loads((canonical / FEED).read_bytes())
        require(semver(latest["version"]) >= semver(version) and
                (latest["version"] != version or latest["sha256"] == released["sha256"]),
                f"测试版频道在 {latest['version']}，{version} 还没有发布完成，请先重跑它的发布作业")
        # 新的测试版换了清单、还没登记日志就断了时，日志认不出它：只看日志会把旧的那个转正，用着新测试版的人就收不到了。
        require(latest["version"] == version or semver(latest["version"])[:3] != semver(version)[:3],
                f"最新的测试版是 {label(latest['version'])}，不能转 {label(version)}")
        for name in feeds:
            prior = fetch_json(STABLE, stable_assets, name, scratch)
            if prior:
                prior = feed_version(name, json.loads(prior.read_bytes()))
                require(semver(version) >= semver(prior), f"稳定频道已在 {prior}，拒绝降到 {version}")
        log = scratch / CHANGELOG
        saved = fetch_json(STABLE, stable_assets, CHANGELOG, scratch)
        require(saved, "没有更新日志，请先重跑这个版本的发布作业")
        if saved != log:
            log.write_bytes(saved.read_bytes())
        released["notes"] = changelog("promote", log, version)
        # 0.1.30 及以前的应用读这份清单，字段与上限都不能变。
        (canonical / FEED).write_text(json.dumps(released, ensure_ascii=False, indent=2) + "\n")
        require((canonical / FEED).stat().st_size <= 32 * 1024, "稳定清单超过 32 KB，旧版应用读不了")
        known = assets(stable)
        for name in updates:
            ensure_asset(STABLE, stable, known, canonical / name, digest(canonical / name))
        replace_files(STABLE, stable, [canonical / name for name in feeds], scratch)
        replace_files(STABLE, stable, [log], scratch)
        # 标签名仍是第几个测试版，标题换成稳定版的写法。
        gh("release", "edit", tag, "--title", f"Flower Desktop {label(version, stable=True)}", "--prerelease=false",
           "--latest", "--repo", REPO)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path, nargs="?")
    parser.add_argument("version")
    parser.add_argument("--target", choices=["all", "windows"], default="all", help="标签选定的发行平台范围")
    action = parser.add_mutually_exclusive_group()
    action.add_argument("--publish-commit", help="将已验证制品发布到此标签提交，并推进测试版频道")
    action.add_argument("--promote", action="store_true", help="把已在测试版频道的版本转成稳定版")
    args = parser.parse_args()
    require(args.promote or args.directory, "需要制品目录")
    if args.promote:
        promote(args.version, target=args.target)
        print(f"Flower Desktop {args.version} 已转为稳定版（{args.target}）。")
    else:
        if args.publish_commit:
            publish(args.directory, args.version, args.publish_commit, target=args.target)
        else:
            validate(args.directory, args.version, target=args.target)
        print(f"Flower Desktop {args.version} 发行制品已核对（{args.target}）。")
