"""在受保护的 GitLab 桌面执行器上离线组包，调用原发行脚本完成真实验收。"""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager

# 嵌入式 Windows Python 默认不把脚本目录放进模块路径。
sys.path.insert(0, str(Path(__file__).resolve().parent))
from transfer import digest, package, upload
sys.path.pop(0)


def run(*args):
    """运行参数 args 指定的命令，失败时终止本阶段。"""
    subprocess.run(args, check=True)


def prepare(cache, target):
    """准备 target 的离线依赖，返回通过摘要检查的 Electron ZIP。"""
    electron = json.loads(Path("apps/desktop/package.json").read_text(encoding="utf8"))["config"]["electronVersion"]
    archive = cache / f"electron-v{electron}-{target}.zip"
    sums = (cache / "SHASUMS256.txt").read_text().splitlines()
    checksum = digest(archive)
    if not {f"{checksum}  {archive.name}", f"{checksum} *{archive.name}"}.intersection(sums):
        raise ValueError("Electron 校验失败")
    os.environ.update(npm_config_cache=str(cache / "npm"), npm_config_offline="true",
                      npm_config_registry="https://registry.npmjs.org/",
                      npm_config_update_notifier="false", GOTOOLCHAIN="local", GOPROXY="off")
    npm = shutil.which("npm.cmd" if sys.platform == "win32" else "npm")
    if not npm:
        raise FileNotFoundError("需要安装 npm")
    run(npm, "ci", "--offline", "--ignore-scripts", "--no-fund", "--no-audit")
    return archive


def deliver(pool, result, folder):
    """用线程池 pool 开始上传 result 下 folder 目录里的全部成品，返回 {相对路径: 传完后给出 SHA-256 的任务}。"""
    def send(file):
        upload(package(os.environ["CI_JOB_ID"], file.name), file)
        return digest(file)
    return {f"{folder}/{file.name}": pool.submit(send, file) for file in (result / folder).iterdir()}


def windows(cache, archive, work, result, version, label):
    """用缓存 cache、Electron 包 archive 和临时目录 work 生成版本 version，按 label 取说明。

    成品放入 result 并传到通用包仓库，返回 {相对路径: SHA-256}。
    """
    os.environ["RUNNER_TEMP"] = str(work)
    downloads = work / "downloads"
    downloads.mkdir()
    portable = f"Flower-Desktop-{version}-win32-x64-portable.zip"
    run("node", "--test", "apps/desktop/testing/desktop-update.test.mjs",
        "apps/desktop/testing/portable-update-install.test.mjs")
    run("pwsh", "-NoProfile", "-File", "apps/desktop/ci/windows.ps1", "-Version", version,
        "-Label", label, "-Electron", archive, "-Sums", cache / "SHASUMS256.txt")
    # 在安装编译器前释放测试副本，避免同一磁盘同时承载三个版本和解压后的安装载荷。
    shutil.move(work / "windows-release/updates", result / "main")
    # 写完的成品马上开始传，编译和验收安装器时不用等它。验收没过照样抛错，不写清单，传上去的没有人会取。
    with ThreadPoolExecutor(3) as pool:
        sent = deliver(pool, result, "main")
        for name in ("modules", "qa-release-0.0.1", "qa-release-0.0.2", "windows-release"):
            cleanup(work / name)
        shutil.copyfile(result / "main" / portable, downloads / portable)
        (downloads / "SHA256SUMS.txt").write_text(f"{digest(downloads / portable)}  {portable}\n")
        inno = "innosetup-7.1.1-x64.exe"
        shutil.copyfile(cache / inno, downloads / inno)
        out = result / "setup"
        run("pwsh", "-NoProfile", "-File", "apps/desktop/installer/build-windows.ps1", "-Version", version,
            "-Downloads", downloads, "-BuildDir", work / "build", "-Output", out)
        sent.update(deliver(pool, result, "setup"))
        run("pwsh", "-NoProfile", "-File", "apps/desktop/testing/verify-setup-windows.ps1", "-Version", version,
            "-Setup", out / f"Flower-Desktop-{version}-win32-x64-setup.exe")
        return {name: job.result() for name, job in sent.items()}


def release(lock, job):
    """只释放作业 job 留下的 lock，兼容旧调度器创建的空目录。"""
    marker = lock / "gitlab-owner"
    if marker.is_file() and marker.read_text().split(":")[0] == job:
        marker.unlink()
        lock.rmdir()


def claim(lock, job):
    """为作业 job 申请目录 lock，持有者仍在或归属不明时返回 False。"""
    marker = lock / "gitlab-owner"
    if marker.is_file():
        owner, pid = marker.read_text().split(":")
        try:
            os.kill(int(pid), 0)
        except ProcessLookupError:
            release(lock, owner)
    try:
        lock.mkdir(parents=True)
    except FileExistsError:
        return False
    marker.write_text(f"{job}:{os.getpid()}")
    return True


@contextmanager
def workspace(mac):
    """为本轮分配临时目录。mac 使用外部桌面锁，Windows 与 GitHub 争用同一个文件句柄。"""
    handle = None
    if not mac:
        import msvcrt
        handle = (Path(os.environ["LOCALAPPDATA"]) / "FlowerDesktopCI" / "desktop.lock").open("a+b")
        # 进程意外退出时，系统会释放字节锁。
        try:
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError:
            handle.close()
            yield None
            return
    work = Path(tempfile.mkdtemp(prefix="flower-build-"))
    try:
        yield work
    finally:
        if handle:
            handle.close()
        cleanup(work)


def cleanup(path):
    """清理本轮临时路径 path，给实时防护程序留出释放编译器文件的时间。"""
    for delay in (0, 1, 3, 5):
        time.sleep(delay)
        try:
            shutil.rmtree(path)
            return
        except FileNotFoundError:
            return
        except PermissionError:
            if delay == 5:
                print("临时文件仍被占用，请稍后清理", path)


def build():
    """核对受保护分支和构建身份，执行当前平台的离线构建，返回流水线退出码。"""
    env = os.environ
    if env["CI_COMMIT_REF_PROTECTED"] != "true" or env["CI_COMMIT_BRANCH"] != "v2":
        raise ValueError("内网构建仅允许受保护 v2")
    mac = sys.platform == "darwin"
    sha = env["CI_COMMIT_SHA"]
    if subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip() != sha:
        raise ValueError("源码提交漂移")
    label = env["DESKTOP_LABEL"]
    if not env.get("FLOWER_CI_CACHE"):
        print("未配置离线缓存")
        return 75
    if mac:
        env["PATH"] = str(Path(env["FLOWER_CI_CACHE"]) / "node-arm64/bin") + os.pathsep + env["PATH"]
    version = subprocess.check_output(["node", "apps/desktop/scripts/version.mjs", label], text=True).strip()
    if env["CI_JOB_NAME"] != {"darwin": "desktop-mac", "win32": "desktop-windows"}.get(sys.platform):
        raise ValueError("桌面执行器平台不匹配")
    result = Path("desktop-result").resolve()
    result.mkdir()
    # GitLab 与 GitHub 各自调度，只有本机能判断同一桌面是否已经被占用。
    lock = Path.home() / "flower-ci/.active"
    if mac and not claim(lock, env["CI_JOB_ID"]):
        print("桌面正被占用")
        return 75
    try:
        with workspace(mac) as work:
            if work is None:
                print("桌面正被占用")
                return 75
            path = env["PATH"]
            for arch in (["arm64", "x64"] if mac else ["x64"]):
                try:
                    cache = Path(env["FLOWER_CI_CACHE"]).resolve()
                    if mac:
                        env["PATH"] = str(cache / f"node-{arch}/bin") + os.pathsep + path
                        env["FLOWER_MAC_REQUIRE_SIGNING"] = "0"
                    if subprocess.check_output(["node", "-p", "process.arch"], text=True).strip() != arch:
                        raise ValueError(f"需要 {arch} Node")
                    if not mac:
                        run("pwsh", "-NoProfile", "-File", "apps/desktop/ci/check-desktop.ps1")
                        if digest(cache / "innosetup-7.1.1-x64.exe") != "8a5a6711c3766a6e5fb74f280ba0e3551e719ce94538d901fdbd1f8f9920b3f0":
                            raise ValueError("Inno Setup 缓存损坏")
                    archive = prepare(cache, f"darwin-{arch}" if mac else "win32-x64")
                except (KeyError, OSError, ValueError, subprocess.CalledProcessError) as error:
                    print("离线环境未就绪", error)
                    return 75
                run("node", "node_modules/typescript/bin/tsc", "--build", "packages/agent-runtime")
                if not mac:
                    files = windows(cache, archive, work, result, version, label)
                    continue
                args = ("--version", version, "--arch", arch, "--output", work / arch)
                run("node", "apps/desktop/scripts/release-macos.mjs", *args, "--electron-zips", cache)
                run("node", "apps/desktop/testing/verify-macos-release.mjs", *args)
                base = f"Flower-Desktop-{version}-darwin-{arch}"
                (result / "setup").mkdir(exist_ok=True)
                shutil.move(work / arch / f"{base}.dmg", result / "setup" / f"{base}-manual.dmg")
    finally:
        if mac:
            release(lock, env["CI_JOB_ID"])
    # 大包单独存放，流水线制品只携带摘要和来源，避免默认制品大小限制。
    # 几个大包同时传；有一个没传成，取结果时就抛错。
    if mac:
        with ThreadPoolExecutor(3) as pool:
            files = {name: job.result() for name, job in deliver(pool, result, "setup").items()}
    manifest = dict(sha=sha, label=label, job=env["CI_JOB_ID"], files=files)
    (result / (env["CI_JOB_NAME"] + ".json")).write_text(json.dumps(manifest))
    return 0


if __name__ == "__main__":
    if sys.argv[1:] == ["release-lock"] and sys.platform == "darwin":
        release(Path.home() / "flower-ci/.active", os.environ["CI_JOB_ID"])
        sys.exit(0)
    code = build()
    if code == 75:
        Path("desktop-environment.json").write_text('{"unavailable":true}')
    sys.exit(code)
