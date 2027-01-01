"""在可推进的虚拟时钟下检查桌面双通道、候选竞选和制品交接。"""
from hashlib import sha256
import os
from pathlib import Path
import re
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

CI = Path(__file__).resolve().parents[1] / "ci"
sys.path.insert(0, str(CI))
import route
import standby
import transfer
import worker
sys.path.pop(0)

BASE = dict(GITHUB_EVENT_NAME="workflow_dispatch", GITHUB_REF="refs/heads/v2",
            GITHUB_REPOSITORY="SilentFlower/flower", GITHUB_ACTOR="SilentFlower",
            GITHUB_TRIGGERING_ACTOR="SilentFlower", STANDBY="auto")
WIN = "installer-windows / windows"
BACKUP = "windows-backup / windows"
PASS = dict(status="completed", conclusion="success")
FAIL = dict(status="completed", conclusion="failure")


def simulate(stage, read, mode="github"):
    """按时间调用 read 提供作业快照，返回 stage 在给定 mode 下的结果与决策时间。"""
    elapsed = 0

    def advance(seconds):
        """推进 seconds 秒。"""
        nonlocal elapsed
        elapsed += seconds

    result = route.observe(stage, mode, lambda: read(elapsed), lambda: elapsed, advance)
    return result, elapsed


class DesktopRoutes(unittest.TestCase):
    """使用真实的选择函数和文件摘要验证流水线行为。"""

    def test_eligible(self):
        """只允许所有者指定的预演或发行使用公司机器。"""
        self.assertEqual(route.plan(BASE), (True, True, True))
        self.assertEqual(route.plan(dict(BASE, STANDBY="")), (True, False, True))
        for override in (dict(GITHUB_EVENT_NAME="pull_request"), dict(GITHUB_TRIGGERING_ACTOR="someone"),
                         dict(GITHUB_REF="refs/heads/test"), dict(GITHUB_REPOSITORY="fork/flower"),
                         dict(HOSTED_ONLY="true")):
            self.assertEqual(route.plan({**BASE, **override}), (True, False, False))

    def test_tag_scope(self):
        """发行标签写明了才在 GitHub 构建，补发和预演标签本身就是构建请求，只用公共机的配置随本次标签传递。"""
        def check(name, message, **override):
            """推送标签 name 时的计划，message 为附注说明，None 表示轻量标签。"""
            tag = {"git/ref/tags/" + name: {"object": dict(type="commit" if message is None else "tag", sha="1")},
                   "git/tags/1": {"message": message}}
            env = dict(BASE, GITHUB_EVENT_NAME="push", GITHUB_REF="refs/tags/" + name, **override)
            with patch.object(route, "api", side_effect=tag.__getitem__):
                return route.plan(env)
        release = "flower-desktop-v0.2.0-beta.3"
        for message in (None, "Flower Desktop 0.2.0-beta.3\n", "说明里提到 flower-build=github 不算\n"):
            self.assertEqual(check(release, message), (False, False, False))
        self.assertEqual(check(release, "发版\n\nflower-build=github\n"), (True, True, True))
        self.assertEqual(check(release, "发版\n\nflower-build=github-only\n"), (True, False, False))
        self.assertEqual(check(release, "发版\n\nflower-build=github\n", GITHUB_ACTOR="someone"), (True, False, False))
        with self.assertRaisesRegex(ValueError, "githb"):
            check(release, "发版\nflower-build=githb\n")
        self.assertEqual(check("flower-desktop-installers-v0.2.0-beta.3", None), (True, True, True))
        self.assertEqual(check("flower-desktop-setup-v0.2.0-beta.3-r1", "flower-build=github-only"), (True, False, False))
        self.assertEqual(check("flower-desktop-preview-v0.0.1", None), (True, False, False))

    def test_stall_resets_on_progress(self):
        """进度变化时重置计时，第一次失败必须保留。"""
        def pending(t):
            """在 t 等于 300 秒时从排队进入编译。"""
            return {WIN: dict(id=1, status="queued" if t < 300 else "in_progress")}
        self.assertEqual(simulate("watch", pending), ("backup", 660))
        self.assertEqual(simulate("watch", lambda t: pending(t) if t < 600 else {WIN: PASS}), ("primary", 600))
        with self.assertRaises(RuntimeError):
            simulate("watch", lambda t: {WIN: FAIL})
        with self.assertRaises(RuntimeError):
            simulate("watch", pending, "github-only")

    def test_network_and_failure(self):
        """接口故障不能当成作业停滞。"""
        def disconnected(_):
            """模拟 API 连接中断。"""
            raise ConnectionError()
        with self.assertRaisesRegex(RuntimeError, "读取作业"):
            simulate("watch", disconnected)

        def transient(t):
            """接近阈值时临时断连，恢复后重新观察。"""
            if t == 340:
                raise ConnectionError()
            return {WIN: dict(id=1, status="queued")}
        self.assertEqual(simulate("watch", transient), ("backup", 715))

    def test_step_progress_and_cancel(self):
        """同一个作业内进入下一阶段会重新计时，取消后阻断。"""
        def read(t):
            """在 t 到达 320 秒时模拟步骤变化。"""
            return {WIN: dict(id=1, status="in_progress", steps=[{"number": 1 + (t >= 320), "status": "in_progress"}])}
        self.assertEqual(simulate("watch", read), ("backup", 680))
        with self.assertRaisesRegex(RuntimeError, "取消"):
            simulate("watch", lambda _: {WIN: dict(status="completed", conclusion="cancelled")})

    def test_server_identity(self):
        """本地接单许可绑定受信调用、提交、尝试、观察结果和独占标签。"""
        run = dict(id=77, run_attempt=2, status="in_progress", actor=dict(login="SilentFlower"),
                   triggering_actor=dict(login="SilentFlower"), head_repository=dict(full_name=standby.REPO),
                   event="push", head_branch="flower-desktop-installers-v0.2.0-beta.3", head_sha="a" * 40,
                   path=".github/workflows/desktop-installers.yml")
        jobs = [dict(name=WIN, status="in_progress", labels=["windows-2022"]),
                dict(name="windows-watch / observe", labels=["ubuntu-24.04"], **PASS),
                dict(name=BACKUP, status="queued", labels=[standby.LABEL])]
        def fetch(path):
            """只允许读取当前运行和本次尝试。"""
            if path.startswith("runs?status=in_progress"):
                return dict(total_count=1, workflow_runs=[run])
            self.assertEqual(path, "runs/77/attempts/2/jobs?per_page=100")
            return dict(total_count=len(jobs), jobs=jobs)
        permit = standby.pending(fetch)
        self.assertEqual(permit["GITHUB_SHA"], run["head_sha"])
        self.assertEqual(permit["GITHUB_RUN_ATTEMPT"], "2")
        self.assertEqual(permit["GITHUB_REF"], "refs/tags/" + run["head_branch"])
        for change in (dict(event="pull_request"), dict(triggering_actor=dict(login="guest")),
                       dict(head_repository=dict(full_name="guest/flower")), dict(path="other.yml"),
                       dict(head_branch="v2")):
            with patch.dict(run, change):
                self.assertIsNone(standby.pending(fetch))
        for index, change in [(1, FAIL), (2, dict(labels=["windows-2022"])), (2, PASS)]:
            with patch.dict(jobs[index], change):
                self.assertIsNone(standby.pending(fetch))
        jobs.append(dict(name="other", labels=[standby.LABEL]))
        self.assertIsNone(standby.pending(fetch))

    def test_current_attempt_only(self):
        """选出的候选文件来自本轮，选择器不等待另一个终态。"""
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "outputs"
            with patch.dict(os.environ, dict(GITHUB_RUN_ID="45", GITHUB_RUN_ATTEMPT="3", GITHUB_OUTPUT=str(out),
                                             PREVIOUS="backup", BUILD_MODE="github")), patch.object(sys, "argv", ["", "select"]), \
                    patch.object(route, "api", return_value=dict(total_count=1, jobs=[dict(name=BACKUP, **PASS)])) as read:
                route.main()
                read.assert_called_once_with("actions/runs/45/attempts/3/jobs?per_page=100")
            self.assertIn("artifact=candidate-backup-3", out.read_text())

    def test_workflow_wiring(self):
        """两个入口只消费选择器返回的单一候选，备用机使用和观察器一致的作业名。"""
        root = CI.parents[2]
        for name in ("desktop-release.yml", "desktop-installers.yml"):
            text = (root / ".github/workflows" / name).read_text(encoding="utf8")
            for job in ("installer-windows", "windows-backup", "windows-watch", "windows-select"):
                self.assertIn(f"\n  {job}:\n", text)
            self.assertEqual(text.count("name: ${{ needs.windows-select.outputs.artifact }}"), 1)
            self.assertNotIn("pattern: installer-*", text)
            self.assertNotIn("GITLAB", text)
        build = (root / ".github/workflows/desktop-installer-builds.yml").read_text(encoding="utf8")
        self.assertIn(standby.LABEL, build)
        self.assertIn("candidate-${{ inputs.standby && 'backup' || 'primary' }}-${{ github.run_attempt }}", build)

    def test_release_tag_gate(self):
        """最先开工的作业都看是否构建的结论，其余作业等它们成功，标签没写明时一个都不会跑。"""
        text = (CI.parents[2] / ".github/workflows/desktop-release.yml").read_text(encoding="utf8")
        jobs = dict(re.findall(r"(?ms)^  ([a-z-]+):\n(.*?)(?=^  (?:#|[a-z-]+:\n)|\Z)", text.split("\njobs:\n")[1]))
        first = [name for name, body in jobs.items() if re.search(r"(?m)^    needs: version$", body)]
        self.assertEqual(sorted(first), ["installer-macos", "macos", "windows", "windows-update"])
        for name in first:
            self.assertRegex(jobs[name], r"(?m)^    if: .*needs\.version\.outputs\.build == 'true'")

    def test_first_verified_artifact(self):
        """主机与备用的独立终态不会互相覆盖。"""
        self.assertEqual(simulate("select", lambda _: {WIN: PASS, BACKUP: PASS}), ("primary", 0))
        self.assertEqual(simulate("select", lambda _: {WIN: FAIL, BACKUP: PASS}), ("backup", 0))
        self.assertEqual(simulate("select", lambda _: {WIN: PASS, BACKUP: FAIL}), ("primary", 0))
        with self.assertRaisesRegex(RuntimeError, "均未通过"):
            simulate("select", lambda _: {WIN: FAIL, BACKUP: FAIL})

    def test_package(self):
        """每个作业单独留档，拒绝越界写入。"""
        self.assertEqual(transfer.package("42", "ok.exe"), "/packages/generic/flower-desktop-ci/42/ok.exe")
        with self.assertRaises(ValueError):
            transfer.package("123", "../evil")

    def package_windows(self, verify=lambda: None, send=lambda file: None):
        """用替身走完 Windows 打包，返回清单与先后记录。verify 在安装验收时调用，send 在上传每个文件时调用。"""
        log = []

        def run(*args):
            """替代外部命令，只留下后续步骤要读的文件。"""
            step = Path(str(args[3] if args[0] == "pwsh" else args[-1])).name
            log.append(step)
            if step == "windows.ps1":
                updates = work / "windows-release/updates"
                updates.mkdir(parents=True)
                for name in ("Flower-Desktop-0.2.0-win32-x64-portable.zip", "flower-desktop-update.json"):
                    (updates / name).write_text(name)
            elif step == "build-windows.ps1":
                (result / "setup").mkdir()
                (result / "setup/Flower-Desktop-0.2.0-win32-x64-setup.exe").write_text("setup")
            elif step == "verify-setup-windows.ps1":
                verify()
                log.append("验收结束")

        def upload(path, file):
            """替代上传，记下传完的文件。"""
            send(file)
            log.append(path)

        with tempfile.TemporaryDirectory() as tmp:
            cache, work, result = (Path(tmp) / name for name in ("cache", "work", "result"))
            for folder in (cache, work, result):
                folder.mkdir()
            (cache / "innosetup-7.1.1-x64.exe").write_text("inno")
            with patch.object(worker, "run", run), patch.object(worker, "upload", upload), \
                    patch.object(worker, "cleanup"), patch.dict(os.environ, {"CI_JOB_ID": "42"}):
                files = worker.windows(cache, cache / "electron.zip", work, result, "0.2.0", "0.2.0-beta.1")
            self.assertEqual(files["setup/Flower-Desktop-0.2.0-win32-x64-setup.exe"], sha256(b"setup").hexdigest())
        return files, log

    def test_upload_during_verify(self):
        """验收还没结束，三个成品就已经传完；清单带上每个文件的摘要。"""
        sent = threading.Semaphore(0)

        def verify():
            """等三个文件都传完才算验收结束；上传若排在验收后面，这里等不到。"""
            for _ in range(3):
                self.assertTrue(sent.acquire(timeout=5))

        files, log = self.package_windows(verify, lambda file: sent.release())
        self.assertEqual(sorted(files), [
            "main/Flower-Desktop-0.2.0-win32-x64-portable.zip", "main/flower-desktop-update.json",
            "setup/Flower-Desktop-0.2.0-win32-x64-setup.exe"])
        self.assertEqual(sum(step.startswith("/packages/generic/flower-desktop-ci/42/") for step in log), 3)

    def test_failed_verify_or_upload(self):
        """安装验收没过、任一文件没传成，都让整次打包失败，给不出清单。"""
        def refuse(*_):
            """替代失败的步骤。"""
            raise ValueError("没过")

        for broken in (dict(verify=refuse), dict(send=refuse),
                       dict(send=lambda file: file.suffix == ".exe" and refuse())):
            with self.subTest(broken=list(broken)), self.assertRaisesRegex(ValueError, "没过"):
                self.package_windows(**broken)

    def test_lock_recovery(self):
        """仅本程序的已退出进程可被接管，现存 mini 文件锁和其他作业不可删除。"""
        with tempfile.TemporaryDirectory() as tmp:
            lock = Path(tmp) / ".active"
            lock.mkdir()
            self.assertFalse(worker.claim(lock, "1"))
            (lock / "gitlab-owner").write_text("8:99999999")
            self.assertTrue(worker.claim(lock, "9"))
            worker.release(lock, "8")
            self.assertFalse(worker.claim(lock, "10"))
            worker.release(lock, "9")
            self.assertFalse(lock.exists())

    def test_protected(self):
        """在仓库操作前拒绝未保护引用。"""
        with patch.dict(os.environ, {"CI_COMMIT_REF_PROTECTED": "false"}):
            with self.assertRaises(ValueError):
                worker.build()
