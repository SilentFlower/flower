"""GitHub 托管观察作业。只认当前尝试的作业，避免候选作业互相等待。"""
import json
import os
import re
import subprocess
import sys
import time


def api(path):
    """用只读运行令牌查询仓库内的 path，返回 JSON。"""
    return json.loads(subprocess.check_output(["gh", "api", "repos/SilentFlower/flower/" + path], timeout=18))


def requested(ref):
    """读取标签 ref 附注说明里 flower-build= 一行的值，轻量标签或没有这一行时返回空串。"""
    obj = api("git/ref/" + ref.removeprefix("refs/"))["object"]
    if obj["type"] != "tag":
        return ""
    lines = api("git/tags/" + obj["sha"])["message"].splitlines()
    value = next((line.removeprefix("flower-build=") for line in lines if line.startswith("flower-build=")), "")
    # 写错时直接报错。当成没写会不声不响地不构建，发版的人还在等。
    if value not in ("", "github", "github-only"):
        raise ValueError(f"标签说明里的 flower-build={value} 无效，只能写 github 或 github-only")
    return value


def plan(env):
    """根据触发信息 env 返回是否在 GitHub 构建，以及 Windows 备用机、Mac mini 两个许可。

    发行标签平时只标记源码，成品在内网构建后由维护者上传，要在这里构建须在标签说明里写明。
    PR、预演和补发本身就是明确的构建请求。PR 和纯托管模式均不使用自建机器。
    """
    event, ref = env["GITHUB_EVENT_NAME"], env["GITHUB_REF"]
    if env["GITHUB_REPOSITORY"] != "SilentFlower/flower":
        return True, False, False
    trusted = env["GITHUB_ACTOR"] == "SilentFlower" and env["GITHUB_TRIGGERING_ACTOR"] == "SilentFlower"
    tag = event == "push" and re.fullmatch(
        r"refs/tags/flower-desktop-(installers-|setup-)?v[0-9.]+(?:-beta\.[0-9]+)?(?:-r[0-9]+)?", ref)
    if tag:
        value = requested(ref)
        if not tag[1] and not value:
            return False, False, False
        own = trusted and value != "github-only"
    else:
        own = trusted and event == "workflow_dispatch" and ref == "refs/heads/v2" and env.get("HOSTED_ONLY") != "true"
    return True, own and env.get("STANDBY") == "auto", own


def observe(kind, mode, fetch, clock=time.monotonic, sleep=time.sleep):
    """按 kind 观察公共安装器或竞选结果。mode 决定可否派备用，fetch、clock、sleep 提供真实或模拟事件。"""
    start = changed = clock()
    previous = None
    failures = 0
    while clock() - start < 1800:
        try:
            jobs = fetch()
            failures = 0
        except (subprocess.SubprocessError, OSError, json.JSONDecodeError):
            # API 中断不能算作构建机卡死。
            failures += 1
            if failures >= 5:
                raise RuntimeError("连续五次无法读取作业状态")
            changed = clock()
            sleep(15)
            continue
        primary = jobs.get("installer-windows / windows", {})
        if kind == "watch":
            if primary.get("conclusion") == "success":
                return "primary"
            if primary.get("status") == "completed":
                raise RuntimeError("公共机已明确失败或取消")
            state = (primary.get("id"), primary.get("status"), [(s["number"], s["status"]) for s in primary.get("steps", [])])
            if state != previous:
                previous, changed = state, clock()
            elif primary and clock() - changed >= 360:
                if mode == "github":
                    return "backup"
            elif not primary and clock() - start >= 150:
                raise RuntimeError("本次尝试缺少 Windows 作业，请重跑完整流水线")
        else:
            backup = jobs.get("windows-backup / windows", {})
            for name, job in [("primary", primary), ("backup", backup)]:
                if job.get("conclusion") == "success":
                    return name
            if all(job.get("status") == "completed" for job in (primary, backup)):
                raise RuntimeError("两个 Windows 候选均未通过")
        sleep(20)
    raise RuntimeError("等待构建超过总时限")


def main():
    """执行工作流指定的观察阶段，将唯一决定写到 GitHub 输出。"""
    env = os.environ
    task = sys.argv[1]
    if task == "plan":
        build, standby, mini = plan(env)
        values = dict(build=str(build).lower(), standby=str(standby).lower(), mini=str(mini).lower())
    else:
        def fetch():
            """只返回当前运行尝试中唯一的作业记录。"""
            path = f"actions/runs/{env['GITHUB_RUN_ID']}/attempts/{env['GITHUB_RUN_ATTEMPT']}/jobs?per_page=100"
            page = api(path)
            if len(page["jobs"]) != page["total_count"]:
                raise ValueError("作业清单不完整")
            return {j["name"]: j for j in page["jobs"]}
        if task == "select" and env["PREVIOUS"] == "primary":
            result = "primary"
        else:
            result = observe(task, env["BUILD_MODE"], fetch)
        values = {"result": result}
        if task == "select":
            source = result
            values["artifact"] = f"candidate-{source}-{env['GITHUB_RUN_ATTEMPT']}"
    print("本轮调度", values)
    with open(env["GITHUB_OUTPUT"], "a") as stream:
        for key, value in values.items():
            print(f"{key}={value}", file=stream)


if __name__ == "__main__":
    main()
