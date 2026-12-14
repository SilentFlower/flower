import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";
import { clickSend } from "./workspace-chip.mjs";

// 子代理可配置的 Windows 实机验收：「技能与扩展 › 子代理」新建角色并选另一个模型、工作区 .claude/agents 直接生效、
// 从 Claude Code 同步、内置角色停用与改提示词再恢复、派出后按所选模型与工具范围运行、中途汇报显示在卡片、
// 输入框「@」点名、运行策略（同时运行 1 个、关后台）、工作流等待前置步骤、WSL 工作区「@」耗时、深色 660 窄窗。
// 可选第 4 个参数为 WSL 工作区（\\wsl.localhost\…），运行前在 WSL 内准备：
//   mkdir -p /tmp/sc-wsl-ws/.claude && cp -r <仓库>/.claude/agents <仓库>/.claude/skills /tmp/sc-wsl-ws/.claude/
const [productArg, evidenceArg, toolingArg, wslArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-subagent-config-windows.mjs <正式 EXE> <新证据目录> <Playwright> [WSL 工作区]",
);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "local-profile");
const workspace = join(evidence, "工作区");
const home = join(evidence, "claude-home");
const { _electron: electron } = createRequire(join(resolve(toolingArg), "package.json"))("playwright");
const childMarker = "你是主会话派出的子代理";

await mkdir(join(workspace, ".claude", "agents"), { recursive: true });
await writeFile(join(workspace, "notes.txt"), "行动项：核对库存清单。\n");
await writeFile(
	join(workspace, ".claude", "agents", "doc-writer.md"),
	"---\nname: doc-writer\ndescription: 整理文档\ntools: Read, Grep\n---\n只整理 docs 目录。\n",
);
await mkdir(join(home, ".claude", "agents"), { recursive: true });
await writeFile(
	join(home, ".claude", "agents", "researcher.md"),
	"---\nname: researcher\ndescription: 查资料并列出来源\ntools: Read, Grep, WebSearch\nmodel: sonnet\n---\n先查后答，列出来源。\n",
);

const text = (message) =>
	typeof message?.content === "string"
		? message.content
		: (message?.content ?? []).map((part) => part.text ?? "").join("");
const callOf = (messages) => ({
	system: text(messages.find(({ role }) => role === "system" || role === "developer")),
	user: text(messages.findLast(({ role }) => role === "user")),
	last: messages.at(-1),
	messages,
});
// 主服务：主会话按 scene 依次回复；没选模型的子代理回「完成：任务首行」，hold 设了时先等放行。
const main = [];
let scene = () => ({ text: "收到。" });
let hold;
let childDelay = 0;
let active = 0;
let peak = 0;
const sequence = (steps) => {
	let index = 0;
	return () => steps[Math.min(index++, steps.length - 1)];
};
const primary = await startMockModel({
	async attachmentReply(messages) {
		const call = callOf(messages);
		main.push(call);
		if (!call.system.includes(childMarker)) return scene(call);
		active += 1;
		peak = Math.max(peak, active);
		try {
			if (hold && call.user.startsWith(hold.task)) await hold.promise;
			if (childDelay) await setTimeout(childDelay);
			return { text: `完成：${call.user.split("\n")[0]}` };
		} finally {
			active -= 1;
		}
	},
});
// 快速服务：只给选了它的角色用，先提一个问题再交结果。
const fast = [];
const secondary = await startMockModel({
	model: "fast-model",
	attachmentReply(messages) {
		const call = callOf(messages);
		fast.push(call);
		return call.last.role === "tool"
			? { text: "审查完成：没有问题。" }
			: { toolCall: { name: "report_to_parent", args: { message: "notes.txt 缺少日期", kind: "question" } } };
	},
});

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
		new Promise((_, reject) => globalThis.setTimeout(() => reject(new Error(`${label} 超时`)), 30_000)),
	]);
const by = (id) => page.locator(`#${id}`);
const evaluate = (fn, arg) => limit(page.evaluate(fn, arg), "页面调用");
const state = () => evaluate(() => window.flower.state());
const shot = (name) => page.screenshot({ path: join(evidence, `${name}.png`) });
// 草稿的首条消息被接受前会话列表是空的，空列表不能算空闲：至少要有一个会话且都已结束。
const idle = () =>
	until(async () => {
		const { sessions } = await state();
		return sessions.length > 0 && sessions.every(({ busy, indicator }) => !busy && indicator !== "running");
	}, "等待任务结束");
/** 发一条消息：等主服务收到这轮请求，再等会话空闲。@param {string} input 消息 @returns {Promise<void>} */
async function send(input) {
	const before = mainCalls().length;
	await by("prompt").fill(input);
	await clickSend(page);
	await until(() => mainCalls().length > before, `「${input}」发出`);
	await idle();
}
const mainCalls = () => main.filter(({ system }) => !system.includes(childMarker));
const row = (label) => page.locator(`#extension-list .directory-row[data-package-kind="agent"]`, { hasText: label });
const menuNames = () =>
	evaluate(() => {
		const list = document.getElementById("mention-list");
		if (list.hidden) return null;
		return [...list.querySelectorAll(".mention-option .mention-name")].map((node) => node.textContent);
	});
async function chooseTheme(trigger, label) {
	await by(trigger).click();
	await page.getByRole("option", { name: label, exact: true }).click();
}
async function openAgents() {
	await by("sidebar-extensions").click();
	await by("extension-settings").waitFor();
	await page.locator('[data-package-filter="agent"]').click();
	await by("agent-runtime").waitFor();
}
async function leaveManagement() {
	await evaluate(() => window.flowerManagement.leave(false));
	await by("prompt").waitFor();
}
async function noOverflow(label, ids) {
	const sizes = await evaluate(
		(names) =>
			names.map((id) => {
				const element = document.getElementById(id);
				return [id, element.scrollWidth, element.clientWidth];
			}),
		ids,
	);
	for (const [id, scroll, client] of sizes) assert(scroll <= client, `${label} ${id} 横向溢出 ${scroll} > ${client}`);
}

async function boot() {
	app = await electron.launch({
		executablePath: resolve(productArg),
		chromiumSandbox: true,
		timeout: 30000,
		args: [`--user-data-dir=${profile}`, "--force-device-scale-factor=1"],
	});
	page = await app.firstWindow();
	page.setDefaultTimeout(20_000);
	await app.evaluate(
		({ app: electronApp, BrowserWindow, dialog }, { folder, fakeHome }) => {
			BrowserWindow.getAllWindows()[0].setContentSize(1282, 801);
			dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [globalThis.agentQA.folder] });
			dialog.showMessageBox = async () => ({ response: 0 });
			globalThis.agentQA = { folder };
			// 从 Claude Code 同步只读这个假主目录，不碰本机真实的 ~/.claude。
			const getPath = electronApp.getPath.bind(electronApp);
			electronApp.getPath = (name) => (name === "home" ? fakeHome : getPath(name));
		},
		{ folder: workspace, fakeHome: home },
	);
	await page.waitForFunction(() => window.flower && document.querySelector("#prompt"));
	await page.locator("#new-session:not(:disabled)").waitFor();
}

try {
	step("准备：启动候选包，配置主服务与快速服务，进入工作区草稿");
	await boot();
	await evaluate(
		(baseUrl) => window.flower.saveModel({ serviceId: "", name: "快速服务", baseUrl, modelId: "fast-model", apiKey: "" }),
		secondary.baseUrl,
	);
	await evaluate(
		(baseUrl) => window.flower.saveModel({ serviceId: "", name: "主服务", baseUrl, modelId: "local-test", apiKey: "" }),
		primary.baseUrl,
	);
	const session = await evaluate(() => window.flower.chooseWorkspace());
	await until(async () => (await state()).selected === session, "选中工作区草稿");
	await evaluate((id) => window.flower.setWriteMode(id, "auto"), session);

	step("一、技能与扩展 › 子代理：内置三个、工作区 doc-writer 直接生效；新建只读、关联网、选快速服务的 code-reviewer");
	await openAgents();
	for (const label of ["调研", "核对", "执行", "doc-writer"]) await row(label).waitFor();
	await row("doc-writer").locator(".package-type", { hasText: "工作区子代理" }).waitFor();
	await by("extension-import-more").click();
	await by("agent-new").click();
	await by("agent-form").waitFor();
	await by("agent-name").fill("code-reviewer");
	await by("agent-description").fill("审查改动，列出问题");
	await by("agent-prompt").fill("逐项审查，只列问题。");
	await page.locator("#agent-web-slot .switch").click();
	await chooseTheme("agent-model-choice", "快速服务 · fast-model");
	await page.locator("#agent-form [type=submit]").click();
	await by("extension-heading").filter({ hasText: "code-reviewer" }).waitFor();
	await page.locator("#extension-identity .extension-ability", { hasText: "只读 · MCP · fast-model" }).waitFor();
	await shot("01-新建子代理");
	results.push("子代理筛选列出内置三个与工作区 .claude/agents 的角色；表单新建只读、关联网、选快速服务模型的个人角色");

	step("二、从 Claude Code 同步 agent 文件");
	await page.locator("#extension-crumbs").getByRole("button", { name: "技能与扩展" }).click();
	await by("extension-import-more").click();
	await by("skill-sync-open").click();
	const sync = page.locator("#skill-sync-list .skill-sync-row", { hasText: "researcher" });
	await sync.locator(".package-type", { hasText: "子代理" }).waitFor();
	await sync.locator("input").check();
	await by("skill-sync-apply").click();
	await by("skill-sync-dialog").waitFor({ state: "hidden" });
	await row("researcher").waitFor();
	const researcher = (await evaluate((id) => window.flower.listAgents(id), session)).agents.find(
		({ name }) => name === "researcher",
	);
	assert.deepEqual(researcher.scope, { write: false, web: true, mcp: false });
	assert.equal(researcher.origin.source, "Windows");
	results.push("从 Claude Code 同步列出 ~/.claude/agents 的角色并装为个人子代理，tools 换算为只读、联网");

	step("三、内置角色：停用「核对」；改「执行」的提示词后恢复默认");
	await row("核对").click();
	await by("extension-detail-toggle").click();
	await until(
		async () =>
			!(await evaluate((id) => window.flower.composerAgents(id), session)).some(({ name }) => name === "reviewer"),
		"停用核对",
	);
	await page.locator("#extension-crumbs").getByRole("button", { name: "技能与扩展" }).click();
	await row("执行").click();
	await page.locator("#extension-detail-actions .row-more").click();
	await page.getByRole("menuitem", { name: "编辑", exact: true }).click();
	assert(await by("agent-identity").isHidden());
	await by("agent-prompt").fill("只改测试文件。");
	await page.locator("#agent-form [type=submit]").click();
	await page.locator("#extension-identity .skill-note", { hasText: "提示词已改过" }).waitFor();
	await page.locator("#extension-detail-actions .row-more").click();
	await page.getByRole("menuitem", { name: "编辑", exact: true }).click();
	await by("agent-reset").click();
	assert.match(await by("agent-prompt").inputValue(), /^你的角色是执行/);
	await page.locator("#agent-form [type=submit]").click();
	await by("extension-heading").filter({ hasText: "执行" }).waitFor();
	assert.equal(await page.locator("#extension-identity .skill-note", { hasText: "提示词已改过" }).count(), 0);
	results.push("内置「核对」停用后不再可点名；「执行」改提示词后标明已改，「恢复默认提示词」保存后还原");

	step("四、派出 code-reviewer：子代理走快速服务、按角色提示词与只读范围运行，中途提问显示在卡片");
	await leaveManagement();
	scene = sequence([
		{ toolCall: { name: "subagent", args: { agent: "code-reviewer", task: "审查 notes.txt" } } },
		{ text: "已汇总审查结果。" },
	]);
	await send("请审查");
	assert.equal(fast.length, 2);
	assert.match(fast[0].system, /逐项审查，只列问题。/);
	const childTools = secondary.observations.tools[0];
	assert(childTools.includes("report_to_parent"));
	for (const name of ["write_file", "run_command", "read_web_page"]) assert(!childTools.includes(name), name);
	assert(mainCalls().some(({ messages }) => messages.some((message) => text(message).includes("notes.txt 缺少日期"))));
	const card = page.locator(".subagent-card .subagent-row", { hasText: "code-reviewer" });
	await card.locator(".subagent-report.question", { hasText: "notes.txt 缺少日期" }).waitFor();
	const usage = await until(async () =>
		(await evaluate(() => window.flower.usageStats("today"))).models.find(({ model }) => model === "fast-model"),
	);
	assert.equal(usage.service, "快速服务");
	await shot("02-派出与汇报");
	results.push(
		"主代理派出 code-reviewer，子代理在快速服务上按角色提示词运行，没有写入、命令与联网工具；提问送到主代理并显示在卡片，用量记在 fast-model",
	);

	step("五、输入框「@」点名：子代理排在文件前，选中后显示标签，发出后带所点角色；计划模式不列可写角色");
	scene = () => ({ text: "收到。" });
	await by("prompt").fill("@code");
	await page.locator("#mention-list .mention-group", { hasText: "子代理" }).waitFor();
	assert.deepEqual((await menuNames())[0], "@code-reviewer");
	await by("prompt").press("Enter");
	await page.locator("#composer-agent-name", { hasText: "子代理 · @code-reviewer" }).waitFor();
	await send("帮我看看改动");
	await page.locator(".user-message .user-message-agent", { hasText: "@code-reviewer" }).waitFor();
	assert(await by("composer-agent").isHidden());
	assert.match(mainCalls().at(-1).user, /【用户指定子代理】本条消息请派「code-reviewer」子代理/);
	await shot("03-点名");
	// 先点名可写的「执行」，再打开计划开关：标签被移除并提示。
	await by("prompt").fill("@执");
	await page.locator("#mention-list .mention-option", { hasText: "@执行" }).waitFor();
	await by("prompt").press("Enter");
	await page.locator("#composer-agent-name", { hasText: "子代理 · @执行" }).waitFor();
	await by("plan-mode").click();
	await until(async () => (await by("plan-mode").getAttribute("aria-pressed")) === "true", "打开计划模式");
	await by("composer-agent").waitFor({ state: "hidden" });
	await page.locator("#toasts", { hasText: "计划模式下只能点名只读的子代理，已移除「@执行」" }).waitFor();
	await by("prompt").fill("@");
	await page.locator("#mention-list .mention-group", { hasText: "子代理" }).waitFor();
	const planned = await menuNames();
	assert(planned.includes("@code-reviewer") && !planned.includes("@执行"));
	await by("prompt").fill("");
	await by("plan-mode").click();
	await until(async () => (await by("plan-mode").getAttribute("aria-pressed")) === "false", "关闭计划模式");
	results.push(
		"「@」把子代理排在文件前，选中后显示「子代理 · @code-reviewer」，发出后气泡标所点角色，主代理收到点名说明；点名「执行」后打开计划开关，标签被移除并提示；计划模式下只列只读角色",
	);

	step("六、运行策略：同时运行 1 个、关掉后台；工作流里实现等待调研");
	await openAgents();
	await chooseTheme("agent-concurrent-choice", "1 个");
	await page.locator("#agent-runtime-status", { hasText: "已保存" }).waitFor();
	await page.locator("#agent-background-slot .switch").click();
	await until(
		async () => !(await evaluate((id) => window.flower.listAgents(id), session)).runtime.background,
		"关闭后台",
	);
	assert.deepEqual((await evaluate((id) => window.flower.listAgents(id), session)).runtime, {
		maxConcurrent: 1,
		timeoutMinutes: 30,
		background: false,
	});
	await leaveManagement();
	let release;
	hold = { task: "调研", promise: new Promise((done) => (release = done)) };
	scene = sequence([
		{
			toolCall: {
				name: "subagent",
				args: {
					tasks: [
						{ id: "scan", agent: "scout", task: "调研：读 notes.txt", title: "调研" },
						{ id: "build", agent: "worker", task: "实现：按调研整理清单", title: "实现", after: ["scan"] },
					],
				},
			},
		},
		{ text: "按步骤完成。" },
	]);
	await by("prompt").fill("分两步做");
	await clickSend(page);
	const waiting = page.locator(".subagent-card .subagent-row", { hasText: "实现" });
	await waiting.locator(".subagent-meta", { hasText: "等待前置步骤" }).waitFor();
	await shot("04-等待前置步骤");
	release();
	hold = undefined;
	await idle();
	const build = main.find(({ system, user }) => system.includes(childMarker) && user.startsWith("实现"));
	assert.match(build.user, /【前置步骤结果】\n## 调研（scout）\n完成：调研：读 notes.txt/);
	childDelay = 300;
	peak = 0;
	scene = sequence([
		{ toolCall: { name: "subagent", args: { agent: "scout", task: "后台调研", mode: "background" } } },
		{
			toolCall: {
				name: "subagent",
				args: {
					tasks: [
						{ agent: "scout", task: "查甲" },
						{ agent: "scout", task: "查乙" },
					],
				},
			},
		},
		{ text: "都查完了。" },
	]);
	await send("并行查两项");
	childDelay = 0;
	assert.equal(peak, 1);
	assert(!main.some(({ user }) => user === "后台调研"));
	results.push(
		"运行策略即改即存；工作流里实现显示「等待前置步骤」，调研结束后带上其结果开始；同时运行 1 个时并行的两项逐个运行，关掉后台后后台方式被拒绝",
	);

	if (wslArg) {
		step("七、WSL 工作区：.claude/agents 直接生效，「@」列出子代理不变慢");
		await limit(
			app.evaluate((_electron, folder) => {
				globalThis.agentQA.folder = folder;
			}, wslArg),
			"切换工作区目录",
		);
		const wslSession = await evaluate(() => window.flower.chooseWorkspace());
		await until(async () => (await state()).selected === wslSession, "选中 WSL 工作区");
		const timings = [];
		for (const round of [1, 2]) {
			await by("prompt").fill("");
			const started = Date.now();
			await by("prompt").fill("@trellis");
			await until(async () => (await menuNames())?.some((name) => name.startsWith("@trellis-")), "列出 WSL 子代理");
			timings.push(Date.now() - started);
			if (round === 1) await shot("05-WSL点名");
		}
		await by("prompt").fill("");
		assert(timings[1] <= 800, `WSL 工作区再次「@」用了 ${timings[1]} ms`);
		results.push(`WSL 工作区的 .claude/agents 直接出现在「@」：首次 ${timings[0]} ms、再次 ${timings[1]} ms 列出`);
	}

	step("八、深色与 660 像素窄窗：子代理列表、运行策略与表单不溢出");
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(660, 760));
	await evaluate(() => window.flowerTheme.apply({ ...window.flowerTheme.saved, mode: "dark" }));
	await until(
		() => evaluate(() => innerWidth === 660 && document.documentElement.dataset.scheme === "dark"),
		"切换深色窄窗",
	);
	await openAgents();
	await noOverflow("窄窗子代理列表", ["extension-scroll", "extension-list", "agent-runtime"]);
	await shot("06-深色窄窗列表");
	await by("extension-import-more").click();
	await by("agent-new").click();
	await by("agent-form").waitFor();
	await noOverflow("窄窗子代理表单", ["extension-scroll", "agent-form"]);
	await shot("07-深色窄窗表单");
	await by("agent-cancel").click();
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1282, 801));
	results.push("深色主题、660 像素窄窗下子代理列表、运行策略与表单没有横向溢出");

	await writeFile(join(evidence, "子代理可配置验收.json"), `${JSON.stringify({ results }, null, "\t")}\n`);
	console.log(results.join("\n"));
	console.log("全部通过");
} catch (error) {
	console.error(error);
	await page?.screenshot({ path: join(evidence, "失败.png") }).catch(() => {});
	await writeFile(
		join(evidence, "子代理可配置验收.json"),
		`${JSON.stringify({ results, error: String(error) }, null, "\t")}\n`,
	).catch(() => {});
	process.exitCode = 1;
} finally {
	if (app) await limit(app.close(), "关闭应用").catch(() => app.process().kill());
	await primary.close();
	await secondary.close();
	globalThis.clearTimeout(watchdog);
}
