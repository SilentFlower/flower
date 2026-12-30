"""登录桌面只轮询公开状态。发现已核准的 Windows 备用任务才启动单次监听。"""
import http.client
import json
import os
from pathlib import Path
import re
import subprocess
import time
import urllib.request

ROOT = Path(__file__).resolve().parent
REPO = "SilentFlower/flower"
LABEL = "flower-windows-standby"
CLIENT = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def read(path):
    """从仓库的公开 Actions 接口读取 path，返回解析后的运行或作业列表。"""
    with CLIENT.open(f"https://api.github.com/repos/{REPO}/actions/{path}", timeout=15) as response:
        return json.load(response)


def allowed(run):
    """对运行 run 校验来源、发起者、事件与调用工作流，返回允许的完整引用。"""
    if (run["status"] != "in_progress" or run["actor"]["login"] != "SilentFlower" or
            run["triggering_actor"]["login"] != "SilentFlower" or run["head_repository"]["full_name"] != REPO):
        return None
    branch = run["head_branch"]
    if run["event"] == "workflow_dispatch" and branch == "v2" and run["path"] == ".github/workflows/desktop-release.yml":
        return "refs/heads/v2"
    if run["event"] != "push":
        return None
    match = re.fullmatch(r"flower-desktop-(installers-|setup-)?v\d+\.\d+\.\d+(?:-beta\.\d+)?(?:-r\d+)?", branch)
    if match and run["path"] == ".github/workflows/desktop-" + ("installers" if match[1] else "release") + ".yml":
        return "refs/tags/" + branch
    return None


def pending(fetch):
    """通过 fetch 读取当前尝试，只有唯一排队的备用任务通过才返回钩子所需的身份。"""
    page = fetch("runs?status=in_progress&per_page=20")
    active = page["workflow_runs"]
    if len(active) != page["total_count"]:
        return None
    # 公开仓库不能让并行的外部任务抢占短暂的接单窗口。
    if any(not allowed(r) for r in active):
        return None
    # 并发发行时先处理最早的备用任务，独立核对每个运行。
    for run in reversed(active):
        identity = candidate(fetch, run, allowed(run))
        if identity:
            return identity
    return None


def candidate(fetch, run, ref):
    """按运行 run 和受信引用 ref 核对 fetch 返回的作业，返回匹配身份。"""
    path = f"runs/{run['id']}/attempts/{run['run_attempt']}/jobs?per_page=100"
    page = fetch(path)
    jobs = {j["name"]: j for j in page["jobs"]}
    if len(jobs) != page["total_count"]:
        return None
    backup = jobs.get("windows-backup / windows", {})
    if (backup.get("status") != "queued" or backup.get("labels") != [LABEL] or
            jobs.get("windows-watch / observe", {}).get("conclusion") != "success" or
            "installer-windows / windows" not in jobs or
            any(j["name"] != "windows-backup / windows" and LABEL in j["labels"] for j in page["jobs"])):
        return None
    return dict(GITHUB_REPOSITORY=REPO, GITHUB_ACTOR="SilentFlower", GITHUB_TRIGGERING_ACTOR="SilentFlower",
                GITHUB_RUN_ID=str(run["id"]), GITHUB_RUN_ATTEMPT=str(run["run_attempt"]), GITHUB_REF=ref,
                GITHUB_EVENT_NAME=run["event"], GITHUB_SHA=run["head_sha"], GITHUB_JOB="windows")


def listen(identity):
    """将 identity 写到工作目录外，限定一次监听与作业开始时限。"""
    permit = ROOT / "permit.json"
    runner = ROOT / "github"
    hook = ROOT / "guard.ps1"
    if not hook.is_file():
        raise FileNotFoundError("缺少接单校验")
    if identity:
        permit.write_text(json.dumps(dict(identity, expires=int(time.time()) + 150)), encoding="utf8")
    else:
        # 长期空闲的注册会被回收。保活时没有许可，钩子一律拒绝作业。
        permit.unlink(missing_ok=True)
    try:
        env = dict(os.environ, ACTIONS_RUNNER_HOOK_JOB_STARTED=str(hook), FLOWER_CI_CACHE=str(ROOT / "tools"))
        proc = subprocess.Popen([runner / "bin/Runner.Listener.exe", "run", "--once"], env=env, cwd=runner)
        # 钩子成功后会消费许可。空等超时只结束本次监听，避免误杀正在验收的进程。
        try:
            proc.wait(timeout=160 if identity else 45)
        except subprocess.TimeoutExpired:
            if not identity or permit.exists():
                proc.terminate()
            proc.wait()
    finally:
        permit.unlink(missing_ok=True)


def dispatch(identity):
    """有任务时先取得共享桌面锁，空闲时每天短暂连接一次以维持注册。"""
    import msvcrt
    if identity:
        with (ROOT / "desktop.lock").open("a+b") as handle:
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            listen(identity)
    else:
        stamp = ROOT / "heartbeat"
        if not stamp.exists() or time.time() - stamp.stat().st_mtime > 86400:
            listen(None)
            stamp.touch()


def serve():
    """轮询公开状态，网络故障时保留本地诊断并等待下一轮。"""
    import msvcrt
    with (ROOT / "standby.lock").open("a+b") as handle:
        msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        while True:
            try:
                identity = pending(read)
                status = "waiting" if not identity else "dispatch " + identity["GITHUB_RUN_ID"]
                (ROOT / "standby.status").write_text(time.ctime() + " " + status)
                dispatch(identity)
            except (OSError, ValueError, KeyError, TypeError, http.client.HTTPException) as error:
                (ROOT / "standby.status").write_text(time.ctime() + " " + str(error))
            # 匿名接口按出口限流，空闲时每轮一个请求。
            time.sleep(135)


if __name__ == "__main__":
    serve()
