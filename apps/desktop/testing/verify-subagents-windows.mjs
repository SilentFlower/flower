import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";
import { clickSend } from "./workspace-chip.mjs";

const [entry, output, tooling] = process.argv.slice(2).map((part) => resolve(part));
assert(process.platform === "win32" && tooling, "需要 Windows 应用、独立证据目录和 Playwright 路径。");
const { _electron: electron } = createRequire(join(tooling, "package.json"))("playwright");
const profile = join(output, "profile");
const workspace = join(output, "采购核对");
await mkdir(join(workspace, "报价"), { recursive: true });
await writeFile(
	join(workspace, "报价", "三家报价汇总.txt"),
	"A 公司 128,400 元，交付 20 天\nB 公司 第 4 项 1,280 元\n",
);

const childMarker = "你是主会话派出的子代理";
const gates = new Map();
/** 按名称取得受控的放行点，测试决定子代理何时回复。 */
function gate(name) {
	if (!gates.has(name)) {
		let release;
		const promise = new Promise((done) => {
			release = done;
		});
		gates.set(name, { promise, release, waiting: false });
	}
	return gates.get(name);
}
const textOf = (message) =>
	typeof message?.content === "string"
		? message.content
		: (message?.content ?? []).map((part) => part.text ?? "").join("");
const dispatch = {
	前台: {
		tasks: [
			{ agent: "scout", task: "读取报价并汇总 A 公司合计与交付周期", title: "汇总 A 公司报价", thinking: "high" },
			{ agent: "reviewer", task: "核对 B 公司报价的单价与税率", title: "核对 B 公司单价" },
		],
	},
	后台: { agent: "worker", task: "根据三家报价生成核对报告", title: "生成核对报告", mode: "background" },
};
const model = await startMockModel({
	titleReply: () => ({ text: "三家报价核对" }),
	async attachmentReply(messages) {
		const system = textOf(messages.find(({ role }) => role === "system" || role === "developer"));
		const last = messages.at(-1);
		const input = textOf(messages.findLast(({ role }) => role === "user"));
		if (system.includes(childMarker)) {
			if (input.includes("继续完成")) return { text: "续跑完成：已补齐剩余核对。" };
			if (input.includes("补充要求")) return { text: "已按补充要求列出税率。" };
			const long = input.match(/任务[甲乙丙]/)?.[0];
			// 任务甲先在受控时刻读取一次文件，用于核对输入插话期间到达的步骤事件不打断输入。
			if (long === "任务甲" && last.role !== "tool") {
				gate("任务甲-读取").waiting = true;
				await gate("任务甲-读取").promise;
				return { toolCall: { name: "read_text_file", args: { path: "报价/三家报价汇总.txt" } } };
			}
			if (long) {
				gate(long).waiting = true;
				await gate(long).promise;
				return { text: "初步结果" };
			}
			if (system.includes("你的角色是执行")) {
				// 先跑一条命令（自动编辑下要批准，审核缺省不放行），再写报告（工作区内直接放行）。
				const done = messages.filter(({ role }) => role === "tool").length;
				if (done === 0) return { toolCall: { name: "run_command", args: { command: "node --version" } } };
				if (done === 1) return { markdown: "# 三家报价核对\n\nB 公司第 4 项单价偏高。" };
				gate("报告").waiting = true;
				await gate("报告").promise;
				return { text: "已生成核对报告。" };
			}
			if (last.role !== "tool") return { toolCall: { name: "read_text_file", args: { path: "报价/三家报价汇总.txt" } } };
			// 留出可观察的运行阶段，界面应显示刚完成的步骤。
			await delay(3000);
			return {
				text: system.includes("你的角色是调研") ? "A 公司合计 128,400 元，交付 20 天。" : "B 公司第 4 项单价偏高。",
			};
		}
		if (last.role === "tool")
			return {
				text: input.includes("两个子代理")
					? "两个子代理已完成：A 公司合计 128,400 元；B 公司第 4 项单价偏高。"
					: "已派出。",
			};
		if (input.includes("看看后台结果"))
			return {
				text: messages.some(
					({ role, content }) => role === "user" && textOf({ content }).includes("此前派出的子代理已有结果"),
				)
					? "已收到后台报告结果。"
					: "没有收到后台结果。",
			};
		const long = input.match(/任务[甲乙丙]/)?.[0];
		if (long)
			return { toolCall: { name: "subagent", args: { agent: "scout", task: long, title: long, mode: "background" } } };
		return { toolCall: { name: "subagent", args: input.includes("两个子代理") ? dispatch.前台 : dispatch.后台 } };
	},
});

let app;
let page;
const errors = [];
const result = { screenshots: [] };
const watchdog = globalThis.setTimeout(() => {
	app?.process().kill();
	process.exit(2);
}, 300_000);
const by = (id) => page.locator(`#${id}`);
const call = (read, input) =>
	Promise.race([page.evaluate(read, input), delay(20000).then(() => assert.fail("渲染层调用超时"))]);
const qa = (read, input) =>
	Promise.race([app.evaluate(read, input), delay(20000).then(() => assert.fail("主进程调用超时"))]);
const state = () => call(() => window.flower.state());
async function shot(name) {
	await page.screenshot({ path: join(output, `${name}.png`) });
	result.screenshots.push(`${name}.png`);
}
async function until(test, message = "等待 Windows 状态超时") {
	for (let i = 0; i < 300; i++) {
		const value = await test();
		if (value) return value;
		await delay(100);
	}
	assert.fail(message);
}
const task = (text) => page.locator(".task").filter({ hasText: text }).last();
const row = (title) => page.locator(".subagent-card .subagent-row").filter({ hasText: title }).last();
// 状态与计时在同一处，如「运行中 · 12 秒」，只取状态。
const rowState = async (title) => (await row(title).locator(".subagent-meta").innerText()).split(" · ")[0];
// 插话与续跑在右栏记录底部的输入框里进行。应用重启后 page 会换成新窗口，每次按当前页面取。
const composer = () => page.locator("#subagent-view .subagent-composer textarea");
async function openRecord(title) {
	await row(title).locator(".subagent-open").click();
	await page.locator("#subagent-view:not([hidden]) .subagent-view-title").filter({ hasText: title }).waitFor();
}
async function send(text) {
	await by("prompt").fill(text);
	await clickSend(page);
	await task(text).waitFor();
}

async function open() {
	app = await electron.launch({
		executablePath: entry,
		args: [`--user-data-dir=${profile}`, "--force-device-scale-factor=1"],
		timeout: 45000,
	});
	page = await app.firstWindow();
	page.setDefaultTimeout(15000);
	page.on("pageerror", (error) => errors.push(error.message));
	await qa(
		({ app, BrowserWindow, Notification, dialog }, { profile, workspace }) => {
			if (app.getPath("userData").toLowerCase() !== profile.toLowerCase()) throw new Error("验收资料路径不符");
			const record = { notices: [] };
			globalThis.flowerQA = record;
			dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [workspace] });
			// 关窗确认第一项为「仍然关闭」。
			dialog.showMessageBox = async () => ({ response: 0 });
			const show = Notification.prototype.show;
			Notification.prototype.show = function () {
				record.notices.push({ title: this.title, body: this.body });
				return show.call(this);
			};
			BrowserWindow.getAllWindows()[0].setContentSize(1282, 800);
		},
		{ profile, workspace },
	);
	await page.locator("#new-session:not(:disabled)").waitFor();
}

async function shutdown() {
	if (!app) return;
	const owned = app;
	app = undefined;
	await Promise.race([owned.close(), delay(8000).then(() => owned.process().kill())]);
}

try {
	await open();
	await call(
		(baseUrl) => window.flower.saveModel({ serviceId: "", baseUrl, modelId: "local-test", apiKey: "" }),
		model.baseUrl,
	);
	await call(() => window.flower.chooseWorkspace());
	await page.waitForFunction(() => document.querySelector("#send").title === "提交任务");

	// AC1 前台派出两个只读子代理：卡片显示运行中的步骤，结束后显示结果。
	await send("请派两个子代理分别汇总 A 公司报价并核对 B 公司单价");
	const session = (await state()).selected;
	await until(
		async () =>
			(await page.locator(".subagent-card .subagent-detail").allInnerTexts()).filter((text) => text.includes("已读取"))
				.length === 2,
	);
	assert.deepEqual(await Promise.all(["汇总 A 公司报价", "核对 B 公司单价"].map(rowState)), ["运行中", "运行中"]);
	// 主代理给子代理选的推理档位显示在卡片上，没选的不显示。
	assert.equal(await row("汇总 A 公司报价").locator(".subagent-thinking").innerText(), "思考 高");
	assert.equal(await row("核对 B 公司单价").locator(".subagent-thinking").isVisible(), false);
	await shot("01-前台子代理运行中");
	await task("请派两个子代理").getByText("两个子代理已完成", { exact: false }).waitFor();
	await until(
		async () => (await rowState("汇总 A 公司报价")) === "已完成" && (await rowState("核对 B 公司单价")) === "已完成",
	);
	assert.match(await row("汇总 A 公司报价").locator(".subagent-detail").innerText(), /128,400/);
	await shot("02-前台子代理完成");

	// AC2 后台执行子代理：父会话的命令审批注明子代理，批准后运行并写报告；空闲时提醒，下一轮带入结果。
	await call((id) => window.flower.setWriteMode(id, "auto"), session);
	await send("在后台生成核对报告");
	await by("write-approval").waitFor();
	assert.equal(await by("write-approval-title").innerText(), "允许执行子代理运行命令？");
	assert.equal(await by("write-cancel-task").innerText(), "停止子代理");
	assert.equal((await state()).sessions.find(({ id }) => id === session).indicator, "approval");
	await shot("03-子代理待批准");
	await by("write-allow").click();
	await until(() => gate("报告").waiting);
	await task("在后台生成核对报告").getByText("已派出。", { exact: true }).waitFor();
	assert.equal(await rowState("生成核对报告"), "运行中");
	assert(await row("生成核对报告").locator(".subagent-mode").isVisible());

	// AC4 右栏后台任务列出后台子代理，点击打开完整记录。
	if (await by("workspace-panel").isHidden()) await by("workspace-panel-toggle").click();
	await by("panel-tasks").click();
	const backgroundRow = page
		.locator("#background-tasks .background-row")
		.filter({ hasText: "执行子代理 · 生成核对报告" });
	await backgroundRow.waitFor();
	assert.equal(await backgroundRow.locator(".background-indicator").getAttribute("data-indicator"), "running");
	await shot("04-后台任务列出子代理");
	await backgroundRow.locator(".background-open").click();
	await page.locator("#subagent-view:not([hidden]) .subagent-view-title").filter({ hasText: "生成核对报告" }).waitFor();
	await page.locator("#subagent-view .subagent-round").first().waitFor();
	// 子代理记录属于「任务」：该页签保持选中，其余页签照常显示。
	assert.equal(await by("panel-tasks").getAttribute("aria-pressed"), "true", "子代理记录时「任务」为选中");
	assert(await by("panel-files").isVisible(), "子代理记录时页签仍常驻");
	await shot("05-右栏子代理记录");

	await by("new-session").click();
	await page.waitForFunction((id) => window.flower.state().then(({ selected }) => selected !== id), session);
	await qa(({ BrowserWindow }) => {
		globalThis.flowerQA.isFocused = BrowserWindow.prototype.isFocused;
		BrowserWindow.prototype.isFocused = () => false;
	});
	gate("报告").release();
	await until(
		() => qa(() => globalThis.flowerQA.notices.some(({ body }) => body === "子代理已完成")),
		"没有发出子代理完成通知",
	);
	await until(async () => (await state()).sessions.find(({ id }) => id === session).indicator === "done");
	result.notice = await qa(() => globalThis.flowerQA.notices.find(({ body }) => body === "子代理已完成"));
	await qa(({ BrowserWindow }) => {
		BrowserWindow.prototype.isFocused = globalThis.flowerQA.isFocused;
	});
	await call((id) => window.flower.selectSession(id), session);
	await row("生成核对报告").locator(".subagent-pending:not([hidden])").waitFor();
	await shot("06-后台完成待交付");
	await send("继续，看看后台结果");
	await task("继续，看看后台结果").getByText("已收到后台报告结果。", { exact: true }).waitFor();
	const delivered = task("继续，看看后台结果").locator(".subagent-delivered:not([hidden])");
	assert.equal(await delivered.locator("summary").innerText(), "已带入 1 个子代理结果");
	await delivered.locator("summary").click();
	assert.equal(await delivered.locator("li").innerText(), "执行 · 生成核对报告");
	const changes = task("在后台生成核对报告").locator(".turn-changes");
	await changes.waitFor();
	await changes.locator("summary").click();
	await changes.locator(".turn-changes-file").filter({ hasText: "核对报告.md" }).waitFor();
	await shot("07-带入标签与本轮变更");

	// AC3 插话（键盘操作）、停止与续跑：在右栏记录底部的输入框里进行。
	await send("派出任务甲");
	await until(() => gate("任务甲-读取").waiting);
	await until(async () => (await rowState("任务甲")) === "运行中");
	await openRecord("任务甲");
	await composer().focus();
	assert.equal(await call(() => document.activeElement.getAttribute("aria-label")), "插话：任务甲");
	await page.keyboard.type("补充要求：");
	// 输入期间放行一次读取，工具开始与结束事件刷新卡片和右栏记录后焦点和已输入内容仍在。
	gate("任务甲-读取").release();
	await until(async () => (await row("任务甲").locator(".subagent-detail").innerText()).includes("已读取"));
	await until(() => gate("任务甲").waiting);
	await page.keyboard.type("列出税率");
	assert.equal(await call(() => document.activeElement.value), "补充要求：列出税率");
	result.focusKept = true;
	await page.keyboard.press("Enter");
	await page.locator("#subagent-view .subagent-note").getByText("插话已发送。", { exact: true }).waitFor();
	gate("任务甲").release();
	await until(async () => (await rowState("任务甲")) === "已完成");
	assert.match(await row("任务甲").locator(".subagent-detail").innerText(), /已按补充要求列出税率/);

	await send("派出任务乙");
	await until(() => gate("任务乙").waiting);
	await until(async () => (await rowState("任务乙")) === "运行中");
	await row("任务乙").getByRole("button", { name: /^停止/ }).click();
	await until(async () => (await rowState("任务乙")) === "已停止");
	// 结束后同一个输入框改为续跑。
	await openRecord("任务乙");
	await until(async () => (await composer().getAttribute("aria-label")) === "续跑：任务乙");
	await composer().focus();
	await page.keyboard.type("继续完成剩余部分");
	await page.keyboard.press("Enter");
	await until(async () => (await rowState("任务乙")) === "已完成");
	assert.match(await row("任务乙").locator(".subagent-detail").innerText(), /续跑完成/);
	await shot("08-插话停止续跑");

	// 窄窗深色与常规浅色。窄窗时右栏覆盖会话区，先收起右栏。
	if (await by("workspace-panel").isVisible()) await by("workspace-panel-close").click();
	await by("workspace-panel").waitFor({ state: "hidden" });
	await qa(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(660, 615));
	await page.emulateMedia({ colorScheme: "dark" });
	await row("任务乙").scrollIntoViewIfNeeded();
	assert.equal(await call(() => document.documentElement.scrollWidth > innerWidth), false);
	await shot("09-窄窗深色");
	await page.emulateMedia({ colorScheme: "light" });
	await qa(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1282, 800));

	// AC5 运行中重启：显示中断，续跑后完成。
	await send("派出任务丙");
	await until(() => gate("任务丙").waiting);
	await until(async () => (await rowState("任务丙")) === "运行中");
	await shutdown();
	await open();
	await call((id) => window.flower.selectSession(id), session);
	await until(async () => (await row("任务丙").count()) > 0 && (await rowState("任务丙")) === "已中断");
	assert(await row("任务丙").locator(".subagent-pending").isHidden());
	await shot("10-重启后中断");
	await openRecord("任务丙");
	await until(async () => (await composer().getAttribute("aria-label")) === "续跑：任务丙");
	await composer().focus();
	await page.keyboard.type("继续完成");
	await page.keyboard.press("Enter");
	await until(async () => (await rowState("任务丙")) === "已完成");
	await shot("11-重启后续跑完成");

	result.session = session;
	result.subagents = (await call((id) => window.flower.subagents(id), session)).map(
		({ role, title, mode, status, delivered }) => ({
			role,
			title,
			mode,
			status,
			delivered,
		}),
	);
	result.errors = errors;
	assert.deepEqual(errors, []);
	await writeFile(join(output, "子代理验收.json"), JSON.stringify(result, null, 2));
	console.log("子代理验收通过", JSON.stringify(result.subagents));
} catch (error) {
	console.error(error);
	if (page) await page.screenshot({ path: join(output, "失败现场.png") }).catch(() => {});
	await writeFile(
		join(output, "子代理验收.json"),
		JSON.stringify({ ...result, errors, failure: String(error?.stack ?? error) }, null, 2),
	);
	process.exitCode = 1;
} finally {
	for (const { release } of gates.values()) release();
	await shutdown().catch(() => {});
	await model.close();
	globalThis.clearTimeout(watchdog);
}
