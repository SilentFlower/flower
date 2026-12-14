import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";
import { chooseFolder, clickSend } from "./workspace-chip.mjs";

// Git 拉取、推送与分支切换的 Windows 实机验收。远程由本机 git-daemon.exe 提供，不需要真实账号。
const [productArg, evidenceArg, toolingArg, gitArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && gitArg,
	"用法：verify-git-sync-windows.mjs <正式 EXE> <新证据目录> <Playwright> <Git EXE>",
);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "local-profile");
const remoteBase = join(evidence, "remote");
const work = join(evidence, "同步工作区");
const mate = join(remoteBase, "mate");
const executable = resolve(gitArg);
const require = createRequire(join(resolve(toolingArg), "package.json"));
const { _electron: electron } = require("playwright");
const env = { ...process.env };
const pathKey = Object.keys(env).find((name) => name.toUpperCase() === "PATH") ?? "Path";
env[pathKey] = [dirname(executable), env[pathKey]].filter(Boolean).join(";");
const gitEnv = {
	...env,
	GIT_AUTHOR_NAME: "Flower QA",
	GIT_AUTHOR_EMAIL: "qa@example.invalid",
	GIT_COMMITTER_NAME: "Flower QA",
	GIT_COMMITTER_EMAIL: "qa@example.invalid",
};
// 同步调用会挡住看门狗，给每条 Git 命令设上限。
const git = (root, ...args) =>
	execFileSync(executable, ["-C", root, ...args], { env: gitEnv, encoding: "utf8", windowsHide: true, timeout: 60_000 });
async function commit(root, name, content, message = name) {
	await mkdir(dirname(join(root, name)), { recursive: true });
	await writeFile(join(root, name), content);
	git(root, "add", "--", name);
	git(root, "commit", "-qm", message);
}
function freePort() {
	return new Promise((done) => {
		const server = createServer();
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address();
			server.close(() => done(port));
		});
	});
}

await mkdir(evidence);
await mkdir(join(remoteBase, "seed"), { recursive: true });
git(join(remoteBase, "seed"), "init", "-qb", "main");
git(join(remoteBase, "seed"), "config", "core.autocrlf", "false");
await commit(join(remoteBase, "seed"), "readme.md", "说明\n", "初始");
git(remoteBase, "clone", "-q", "--bare", "seed", "remote.git");
// 直接启动 git-daemon.exe，结束时能按进程号停止它和它为连接派生的子进程。
const daemonPort = await freePort();
const daemon = spawn(
	join(git(remoteBase, "--exec-path").trim(), "git-daemon.exe"),
	[
		"--reuseaddr",
		"--export-all",
		"--enable=receive-pack",
		`--base-path=${remoteBase}`,
		"--listen=127.0.0.1",
		`--port=${daemonPort}`,
	],
	{ env, stdio: "ignore", windowsHide: true },
);
const url = `git://127.0.0.1:${daemonPort}/remote.git`;
for (let attempt = 0; ; attempt++) {
	try {
		git(remoteBase, "ls-remote", url);
		break;
	} catch (error) {
		if (attempt > 100) throw error;
		await setTimeout(100);
	}
}
git(evidence, "clone", "-q", url, "同步工作区");
git(remoteBase, "clone", "-q", url, "mate");
for (const root of [work, mate]) {
	git(root, "config", "core.autocrlf", "false");
	git(root, "config", "commit.gpgSign", "false");
	// Git for Windows 向 git-daemon 推送时边带通道会死锁，receive-pack 与 pack-objects 互相等待；测试远程关掉推送边带。
	git(root, "config", "sendpack.sideband", "false");
}
// 只接受连接、不回应的远程，用来核对进行中与取消。
const silentSockets = [];
const silent = createServer((socket) => silentSockets.push(socket));
await new Promise((done) => silent.listen(0, "127.0.0.1", done));

let release = () => {};
const fixture = await startMockModel({
	async attachmentReply(messages) {
		const current = messages.findLast(({ role }) => role === "user")?.content;
		const input = typeof current === "string" ? current : current[0].text;
		if (input.includes("长任务")) await new Promise((done) => (release = done));
		return { text: `已处理：${input}` };
	},
});

const busyText = "Agent 正在这个工作区运行，结束后才能拉取或切换分支。";
const results = [];
let app;
let page;
const step = (name) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${name}`);
const watchdog = globalThis.setTimeout(() => {
	console.error("验收超时，结束应用进程");
	app?.process().kill();
	process.exit(2);
}, 900_000);
async function until(test, message = "等待 Windows 状态超时", attempts = 300) {
	for (let i = 0; i < attempts; i++) {
		const value = await test();
		if (value) return value;
		await setTimeout(100);
	}
	assert.fail(message);
}
const limit = (promise, label) =>
	Promise.race([
		promise,
		new Promise((_, reject) => globalThis.setTimeout(() => reject(new Error(`${label} 超时`)), 20_000)),
	]);
const by = (id) => page.locator(`#${id}`);
const evaluate = (fn, arg) => limit(page.evaluate(fn, arg), "页面调用");
const qa = (fn, arg) => limit(app.evaluate(fn, arg), "主进程调用");
const text = async (id) => ((await by(id).count()) ? (await by(id).innerText()).trim() : "");
const head = (root) => git(root, "rev-parse", "HEAD").trim();
// 同步行与菜单项是弹性布局，innerText 会在子项之间插入换行，按 textContent 比较。
const track = () => by("git-sync").locator(".git-sync-track").textContent();
const remoteSubject = () => git(join(remoteBase, "remote.git"), "log", "-1", "--format=%s", "main").trim();
async function refresh() {
	await by("panel-refresh").click();
	await by("git-sync").waitFor();
}
/** 点拉取或推送，等重读后的新结果行出现（上一次的结果行先标为旧的）。 */
async function sync(action) {
	await evaluate(() => document.getElementById("git-sync-result")?.setAttribute("data-stale", ""));
	await by(action).click();
	const fresh = page.locator("#git-sync-result:not([data-stale])");
	await until(async () => (await fresh.count()) && (await fresh.innerText()).trim(), `${action} 没有结果`, 600);
	return text("git-sync-result");
}
async function answer(response) {
	await qa((_electron, value) => {
		globalThis.gitQa.answer = value;
	}, response);
}
async function openBranchMenu() {
	await by("git-branch").click();
	await by("git-branch-filter").waitFor();
}
async function noOverflow(selector, label) {
	const [scroll, client] = await evaluate((query) => {
		const node = document.querySelector(query);
		return [node.scrollWidth, node.clientWidth];
	}, selector);
	assert(scroll <= client, `${label} 横向溢出 ${scroll} > ${client}`);
}

try {
	app = await electron.launch({
		executablePath: resolve(productArg),
		chromiumSandbox: true,
		timeout: 30000,
		env,
		args: [`--user-data-dir=${profile}`, "--force-device-scale-factor=1"],
	});
	page = await app.firstWindow();
	page.setDefaultTimeout(30_000);
	await app.evaluate(
		({ BrowserWindow, dialog }, { root }) => {
			BrowserWindow.getAllWindows()[0].setContentSize(1282, 801);
			globalThis.gitQa = { answer: 1, prompts: [] };
			dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [root] });
			dialog.showMessageBox = async (_window, options) => {
				globalThis.gitQa.prompts.push(options);
				return { response: globalThis.gitQa.answer };
			};
		},
		{ root: work },
	);
	await page.waitForFunction(() => window.flower && document.querySelector("#prompt"));
	await evaluate(
		(baseUrl) => window.flower.saveModel({ serviceId: "", name: "本机回环", baseUrl, modelId: "local-test", apiKey: "" }),
		fixture.baseUrl,
	);
	await chooseFolder(page);
	await until(() => evaluate(() => window.flower.state().then(({ draft }) => draft)), "选择工作区");
	await by("workspace-panel-toggle").click();
	await by("panel-git").click();
	await by("git-sync").waitFor();

	step("阶段 1：同步行与拉取");
	assert.equal(await text("git-branch"), "main");
	assert.equal(await track(), "main→origin/main");
	assert(await by("git-pull").isEnabled());
	assert(await by("git-push").isEnabled());
	await commit(mate, "docs/新资料.md", "队友的资料\n", "队友加入资料");
	git(mate, "push", "-q", "origin", "main");
	assert.equal(await sync("git-pull"), "已拉取 1 个提交，更新了 1 个文件。");
	assert.equal(await readFile(join(work, "docs", "新资料.md"), "utf8"), "队友的资料\n");
	assert.equal(head(work), head(mate));
	await page.screenshot({ path: join(evidence, "01-拉取完成-浅色.png") });
	assert.equal(await sync("git-pull"), "已是最新。");
	// 未提交的改动会被覆盖：拒绝并保留。
	await commit(mate, "readme.md", "队友改了说明\n", "队友改说明");
	git(mate, "push", "-q", "origin", "main");
	await writeFile(join(work, "readme.md"), "我的草稿\n");
	const before = head(work);
	assert.match(await sync("git-pull"), /未提交的改动会被覆盖/);
	assert.equal(await readFile(join(work, "readme.md"), "utf8"), "我的草稿\n");
	assert.equal(head(work), before);
	assert(await by("git-sync-terminal").isVisible(), "覆盖改动时给出打开终端");
	git(work, "checkout", "--", "readme.md");
	// 分叉：仓库保持原样，给出打开终端。
	await commit(work, "mine.txt", "我\n", "我的提交");
	const mine = head(work);
	assert.match(await sync("git-pull"), /本地和远程各有新提交，无法直接快进/);
	assert.equal(head(work), mine);
	await assert.rejects(stat(join(work, ".git", "MERGE_HEAD")), /ENOENT/);
	await page.screenshot({ path: join(evidence, "02-分叉提示.png") });
	await by("git-sync-terminal").click();
	await until(async () => (await by("panel-terminal").getAttribute("aria-pressed")) === "true", "切到终端页签");
	await by("panel-git").click();
	await by("git-sync").waitFor();
	git(work, "reset", "-q", "--hard", "origin/main");
	results.push(
		"拉取：快进显示「已拉取 1 个提交，更新了 1 个文件。」、再拉取「已是最新。」；覆盖改动与分叉被拒，仓库与改动保持原样并给出打开终端",
	);

	step("阶段 2：推送确认、钩子不运行、远程领先被拒");
	await mkdir(join(work, ".husky", "_"), { recursive: true });
	await writeFile(join(work, ".husky", "_", "pre-push"), "#!/bin/sh\n");
	const marker = join(work, "hook-ran.txt");
	await writeFile(join(work, ".husky", "pre-push"), `echo ran > "${marker.replaceAll("\\", "/")}"\nexit 1\n`);
	git(work, "config", "core.hooksPath", ".husky/_");
	await commit(work, "fix.txt", "修复\n", "修复登录跳转");
	await refresh();
	assert.equal(await by("git-sync").locator(".git-sync-counts").innerText(), "领先 1");
	await answer(1);
	await by("git-push").click();
	await until(() => qa(() => globalThis.gitQa.prompts.length === 1), "推送确认框");
	await by("git-push").waitFor();
	const prompt = await qa(() => globalThis.gitQa.prompts.at(-1));
	assert.equal(prompt.message, "将 1 个提交推送到 origin/main");
	assert.deepEqual(prompt.buttons, ["推送", "取消"]);
	assert.equal(
		prompt.detail,
		`仓库：同步工作区\n远程：${url}\n\n修复登录跳转\n\n不会运行仓库的推送前检查（.husky/pre-push）。`,
	);
	assert.equal(remoteSubject(), "队友改说明");
	await answer(0);
	assert.equal(await sync("git-push"), "已推送 1 个提交到 origin/main。");
	assert.equal(remoteSubject(), "修复登录跳转");
	await assert.rejects(stat(marker), /ENOENT/);
	assert.equal(await by("git-sync").locator(".git-sync-counts").count(), 0);
	// 远程领先：推送被拒。
	git(mate, "pull", "-q", "--ff-only");
	await commit(mate, "mate2.txt", "队友\n", "队友又提交");
	git(mate, "push", "-q", "origin", "main");
	await commit(work, "mine2.txt", "我\n", "我又提交");
	assert.equal(await sync("git-push"), "远程有你本地没有的提交，请先拉取。");
	await by("git-sync").locator("details summary").click();
	await page.screenshot({ path: join(evidence, "03-推送被拒与Git输出.png") });
	git(work, "fetch", "-q");
	git(work, "reset", "-q", "--hard", "origin/main");
	results.push(
		"推送：确认框列出仓库、远程地址、提交标题与「不会运行仓库的推送前检查（.husky/pre-push）」；取消不推送；确认后远程更新、钩子没有运行；远程领先时提示先拉取",
	);

	step("阶段 3：分支菜单");
	git(mate, "switch", "-qc", "release");
	await commit(mate, "release.txt", "发布\n", "发布准备");
	git(mate, "push", "-q", "origin", "release");
	git(work, "fetch", "-q");
	await refresh();
	await openBranchMenu();
	assert.deepEqual(
		await by("git-branch-list")
			.locator("[data-kind]")
			.evaluateAll((nodes) => nodes.map((node) => `${node.dataset.kind}:${node.dataset.name}`)),
		["local:main", "remote:origin/release"],
	);
	assert.equal(await by("git-branch-list").locator('[aria-checked="true"]').getAttribute("data-name"), "main");
	await page.screenshot({ path: join(evidence, "04-分支菜单-浅色.png") });
	await evaluate(() => document.getElementById("git-sync-result")?.setAttribute("data-stale", ""));
	await by("git-branch-list").locator('[data-name="origin/release"]').click();
	await until(async () => (await text("git-sync-result")) === "已切换到 release。", "切到远程分支");
	assert.equal(await text("git-branch"), "release");
	assert.equal(git(work, "rev-parse", "--abbrev-ref", "release@{upstream}").trim(), "origin/release");
	assert.equal(await readFile(join(work, "release.txt"), "utf8"), "发布\n");
	await openBranchMenu();
	await by("git-branch-filter").fill("bad name");
	await by("git-branch-filter").press("Enter");
	await until(async () => /分支名称不合法/.test(await text("git-branch-note")), "非法名称提示");
	// 完全同名优先：main-old 比 main 新，输入 main 按 Enter 仍切到 main；输入远程完整名时不出「新建分支」。
	// 搜索框有文字时 Esc 只清空文字，直接收起菜单。
	await evaluate(() => document.getElementById("git-branch-menu").hidePopover());
	git(work, "branch", "-q", "main-old", "release");
	git(mate, "switch", "-qc", "hotfix");
	await commit(mate, "hotfix.txt", "热修\n", "热修");
	git(mate, "push", "-q", "origin", "hotfix");
	git(work, "fetch", "-q");
	await refresh();
	await openBranchMenu();
	const kinds = () =>
		by("git-branch-list")
			.locator("[data-kind]")
			.evaluateAll((nodes) => nodes.map((node) => `${node.dataset.kind}:${node.dataset.name}`));
	await by("git-branch-filter").fill("origin/hotfix");
	assert.deepEqual(await kinds(), ["remote:origin/hotfix"]);
	await by("git-branch-filter").fill("main");
	assert.deepEqual(await kinds(), ["local:main", "local:main-old"]);
	await evaluate(() => document.getElementById("git-sync-result")?.setAttribute("data-stale", ""));
	await by("git-branch-filter").press("Enter");
	await until(async () => (await text("git-sync-result")) === "已切换到 main。", "Enter 选完全同名的 main");
	assert.equal(git(work, "branch", "--show-current").trim(), "main");
	await openBranchMenu();
	await by("git-branch-filter").fill("feature/qa");
	assert.equal(
		await by("git-branch-list").locator("[data-kind]").first().textContent(),
		"新建分支 feature/qa从当前位置新建并切换",
	);
	await by("git-branch-filter").press("Enter");
	await until(async () => (await text("git-sync-result")) === "已切换到 feature/qa。", "新建分支");
	assert.equal(await track(), "feature/qa还没有上游");
	assert.equal(await by("git-push").innerText(), "推送到 origin");
	assert.equal(await by("git-pull").count(), 0);
	await answer(0);
	assert.equal(await sync("git-push"), "已推送到 origin/feature/qa，并设为上游。");
	assert.equal(
		(await qa(() => globalThis.gitQa.prompts.at(-1))).message,
		"将 feature/qa 推送到 origin/feature/qa，并设为上游",
	);
	assert.equal(await track(), "feature/qa→origin/feature/qa");
	assert.match(git(mate, "ls-remote", "origin", "feature/qa"), /refs\/heads\/feature\/qa/);
	// 切换会覆盖未提交的改动：main 上没有 release.txt，写一个未跟踪的同名文件后切到 release，被拒。
	git(work, "switch", "-q", "main");
	await writeFile(join(work, "release.txt"), "我的草稿\n");
	await refresh();
	await openBranchMenu();
	await by("git-branch-list").locator('[data-name="release"]').click();
	await until(async () => /覆盖未提交的改动/.test(await text("git-branch-note")), "覆盖改动被拒");
	assert.equal(git(work, "branch", "--show-current").trim(), "main");
	assert.equal(await readFile(join(work, "release.txt"), "utf8"), "我的草稿\n");
	await page.keyboard.press("Escape");
	await rm(join(work, "release.txt"));
	await refresh();
	results.push(
		"分支菜单：列出本地与远程分支；切到 origin/release 后本地 release 跟踪它；输入 main 按 Enter 选完全同名的 main 而不是更新的 main-old，输入 origin/hotfix 不出新建；输入新名称按 Enter 新建并切换，非法名称说明原因；新分支推送到 origin 并设为上游；会覆盖改动的切换被拒",
	);

	step("阶段 4：Agent 运行时停用拉取与切换分支，结束后自动恢复");
	await by("prompt").fill("长任务：整理资料");
	await clickSend(page);
	await until(async () => (await text("git-sync-note")) === busyText, "运行中停用说明");
	assert(await by("git-pull").isDisabled());
	assert(await by("git-push").isEnabled());
	await openBranchMenu();
	assert.equal(await text("git-branch-note"), busyText);
	// 当前分支之外的每一项都停用。
	assert.equal(
		await by("git-branch-list").locator('[aria-disabled="true"]').count(),
		(await by("git-branch-list").locator("[data-kind]").count()) - 1,
	);
	await page.screenshot({ path: join(evidence, "05-运行中停用.png") });
	await page.keyboard.press("Escape");
	release();
	await until(async () => await by("git-pull").isEnabled(), "运行结束后恢复", 600);
	assert.equal(await text("git-sync-note"), "");
	results.push("Agent 运行时：拉取停用并写明原因，推送可用，分支菜单项停用；运行结束后不刷新即恢复");

	step("阶段 5：停用原因与失败说明");
	git(work, "config", "core.sshCommand", "ssh -i deploy");
	await refresh();
	assert.equal(
		await text("git-sync-note"),
		"仓库的 Git 配置指定了会运行的程序（core.sshcommand），请在终端里拉取和推送。",
	);
	assert(await by("git-pull").isDisabled());
	assert(await by("git-push").isDisabled());
	git(work, "config", "--unset", "core.sshCommand");
	// 多个远程、没有 origin、分支没有上游：无法确定推送目标，说明原因，不出推送按钮。
	git(work, "remote", "rename", "origin", "upstream");
	git(work, "remote", "add", "fork", url);
	git(work, "switch", "-qc", "lonely");
	await refresh();
	assert.equal(
		await text("git-sync-note"),
		"这个分支没有上游，仓库有多个远程。请在终端里推送一次并设上游（git push -u <远程> <分支>）。",
	);
	assert.equal(await by("git-push").count(), 0);
	assert.equal(await by("git-pull").count(), 0);
	git(work, "switch", "-q", "main");
	git(work, "branch", "-q", "-D", "lonely");
	git(work, "remote", "remove", "fork");
	git(work, "remote", "rename", "upstream", "origin");
	await mkdir(join(work, ".git", "lfs"));
	await refresh();
	assert.equal(await text("git-sync-note"), "这个仓库使用 Git LFS，Git 页不能拉取、推送或切换分支，请在终端里操作。");
	await page.screenshot({ path: join(evidence, "06-LFS停用.png") });
	await rm(join(work, ".git", "lfs"), { recursive: true });
	git(work, "remote", "set-url", "origin", `git://127.0.0.1:${daemonPort}/missing.git`);
	await refresh();
	assert.equal(await sync("git-pull"), "远程找不到这个仓库，或你没有访问权限。");
	await by("git-sync").locator("details summary").click();
	assert.match(await by("git-sync").locator("details pre").innerText(), /missing\.git|not exported|access denied/i);
	results.push(
		"仓库级 core.sshCommand、LFS 停用并写明原因；多个远程且没有上游时说明原因、不出推送按钮；远程仓库不存在时给出说明，可展开 Git 输出",
	);

	step("阶段 6：进行中与取消");
	git(work, "remote", "set-url", "origin", `git://127.0.0.1:${silent.address().port}/remote.git`);
	// 工作区里另一个带远程的仓库，用来核对进行中切过去、结束后按钮恢复。
	git(work, "clone", "-q", url, "子仓库");
	await refresh();
	await by("git-pull").click();
	await by("git-sync-cancel").waitFor();
	assert.equal(await text("git-sync-note"), "正在拉取…");
	assert(await by("git-branch").isDisabled());
	await page.screenshot({ path: join(evidence, "07-正在拉取.png") });
	await by("git-repo").click();
	await page.locator('#git-repo-menu [data-repo="子仓库"]').click();
	await until(
		async () => (await text("git-sync-note")) === "另一个 Git 联网操作正在进行。",
		"进行中切到子仓库，按钮停用",
	);
	assert(await by("git-pull").isDisabled());
	assert(await by("git-push").isDisabled());
	await evaluate(() => window.flower.gitCancel());
	await until(async () => await by("git-pull").isEnabled(), "拉取结束后子仓库按钮恢复");
	assert.equal(await text("git-sync-note"), "");
	await by("git-repo").click();
	await page.locator('#git-repo-menu [data-repo=""]').click();
	await until(async () => (await text("git-sync-result")) === "已取消。", "回到原仓库显示取消结果");
	assert(await by("git-pull").isEnabled());
	git(work, "remote", "set-url", "origin", url);
	assert.equal(await sync("git-pull"), "已是最新。");
	results.push(
		"拉取进行中显示「正在拉取…」与取消，分支按钮停用；进行中切到子仓库时那里的按钮停用，取消后不刷新即恢复；回到原仓库显示「已取消。」并可再次拉取",
	);

	step("阶段 7：深色与窄窗");
	await commit(work, "dark.txt", "深色\n", "深色截图");
	await refresh();
	await evaluate(() => window.flowerTheme.apply({ ...window.flowerTheme.saved, mode: "dark" }));
	await page.screenshot({ path: join(evidence, "08-同步行-深色.png") });
	await openBranchMenu();
	await page.screenshot({ path: join(evidence, "09-分支菜单-深色.png") });
	await page.keyboard.press("Escape");
	await evaluate(() => window.flowerTheme.apply({ ...window.flowerTheme.saved, mode: "light" }));
	await qa(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(660, 710));
	await page.waitForFunction(() => innerWidth === 660);
	if (!(await by("git-sync").isVisible())) {
		await by("workspace-panel-toggle").click();
		await by("git-sync").waitFor();
	}
	await noOverflow("#workspace-panel-view", "窄窗 Git 页");
	await noOverflow(".git-sync-line", "窄窗同步行");
	await page.screenshot({ path: join(evidence, "10-窄窗同步行.png") });
	await openBranchMenu();
	const menu = await by("git-branch-menu").boundingBox();
	assert(menu.x >= 0 && menu.x + menu.width <= 660, `窄窗分支菜单超出窗口 ${JSON.stringify(menu)}`);
	await page.screenshot({ path: join(evidence, "11-窄窗分支菜单.png") });
	await page.keyboard.press("Escape");
	results.push("深色主题下同步行与分支菜单可读；660 像素窄窗没有横向溢出，分支菜单在窗口内");

	await writeFile(join(evidence, "Git同步验收.json"), `${JSON.stringify({ results }, null, "\t")}\n`);
	console.log(results.join("\n"));
	console.log("全部通过");
} catch (error) {
	console.error(error);
	await page?.screenshot({ path: join(evidence, "失败.png") }).catch(() => {});
	await writeFile(
		join(evidence, "Git同步验收.json"),
		`${JSON.stringify({ results, error: String(error) }, null, "\t")}\n`,
	).catch(() => {});
	process.exitCode = 1;
} finally {
	release();
	if (app) await limit(app.close(), "关闭应用").catch(() => app.process().kill());
	await fixture.close();
	for (const socket of silentSockets) socket.destroy();
	silent.close();
	// git-daemon.exe 为每个连接派生子进程，按进程树结束。
	try {
		execFileSync("taskkill", ["/pid", String(daemon.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
	} catch {
		daemon.kill();
	}
	globalThis.clearTimeout(watchdog);
}
