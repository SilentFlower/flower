import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";

// 群聊负责人分工的 Windows 实机验收：群设置选负责人；「安排分工」出计划卡（未提交改动提醒、只读标记）；
// 卡上换人、删步、改说明；修改意见重拟（旧卡收起）；开始后逐步交接（第 N 步交接、文件标签、补充的话）与「分工完成」；
// 某步失败时重试与跳过；执行中停止；执行中关掉重启后标已停止与中断；深色 660 窄窗计划卡不溢出；
// 自动安排分工（群设置开关、没 @ 人的消息判为要分工后出卡、「改为讨论」、关掉开关后不判断）。
const [productArg, evidenceArg, toolingArg, gitArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-group-division-windows.mjs <正式 EXE> <新证据目录> <Playwright> [Git EXE]",
);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "local-profile");
const workspace = join(evidence, "分工工作区");
const { _electron: electron } = createRequire(join(resolve(toolingArg), "package.json"))("playwright");
await mkdir(workspace, { recursive: true });
// 工作区是 Git 项目且有一个未提交的改动，计划卡据此提醒。
const git = gitArg ? resolve(gitArg) : "git";
execFileSync(git, ["-C", workspace, "init", "-q"], { windowsHide: true });
await writeFile(join(workspace, "旧改动.txt"), "x");

const text = (message) =>
	typeof message?.content === "string"
		? message.content
		: (message?.content ?? []).map((part) => part.text ?? "").join("");
// 按系统提示里的伙伴身份取各自的回复脚本；脚本用完时回复 NO_REPLY。
const calls = [];
const scripts = new Map();
const script = (name, ...replies) => scripts.set(name, [...(scripts.get(name) ?? []), ...replies]);
// 自动判断要不要分工的应答队列，用完时不分工。
const verdicts = [];
const model = await startMockModel({
	divideReply: () => verdicts.shift() ?? { text: JSON.stringify({ divide: false }) },
	attachmentReply(messages) {
		const system = text(messages.find(({ role }) => role === "system" || role === "developer"));
		const call = {
			partner: system.match(/你是用户的伙伴「(.+?)」/)?.[1],
			system,
			user: text(messages.findLast(({ role }) => role === "user")),
		};
		calls.push(call);
		const next = scripts.get(call.partner)?.shift();
		return typeof next === "function" ? next(call) : (next ?? { text: "NO_REPLY" });
	},
});
const propose = (summary, steps) => ({
	toolCall: { name: "propose_division", args: { summary, steps: steps.map(([member, task]) => ({ member, task })) } },
});
const write = (path) => ({ toolCall: { name: "write_file", args: { path, content: path } } });
// 「测试」是自动编辑：先跑一条命令出审批卡（回环模型的审核缺省不放行），批准后再写工作区里的文件。
const check = { toolCall: { name: "run_command", args: { command: "node --version" } } };
const fault = () => model.faults.push({ status: 401, body: { error: { message: "invalid key" } } });

const results = [];
let app;
let page;
let groupId;
const step = (name) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${name}`);
const watchdog = globalThis.setTimeout(() => {
	console.error("验收超时，结束应用进程");
	app?.process().kill();
	process.exit(2);
}, 600_000);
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
const history = () => evaluate((id) => window.flower.groupHistory(id), groupId);
const shot = (name) => page.screenshot({ path: join(evidence, `${name}.png`) });
const cards = () => page.locator("#group-timeline .group-plan-card");
const lastCard = () => cards().last();
/** 等到第 count 张计划卡出现、群里空闲，返回最新一份计划。 */
async function planCard(count) {
	await until(async () => (await cards().count()) >= count, `等待第 ${count} 张计划卡`);
	await until(async () => (await state()).group?.running === false, "等待群里空闲");
	return (await history()).filter(({ kind }) => kind === "plan").at(-1);
}
const cardStatus = (status, label) =>
	until(async () => (await lastCard().getAttribute("data-status")) === status, `等待计划卡${label}`);
const stepTexts = (card) =>
	card
		.locator(".group-plan-step")
		.evaluateAll((rows) =>
			rows.map(
				(row) =>
					`${(row.querySelector(".group-plan-name") ?? row.querySelector(".theme-select-label")).textContent}:${row.querySelector(".group-plan-task")?.textContent ?? ""}:${row.querySelector(".group-plan-state")?.textContent ?? ""}`,
			),
		);
async function divide(input) {
	await by("group-prompt").fill(input);
	await by("group-divide").click();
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
		({ BrowserWindow, dialog }, { folder }) => {
			BrowserWindow.getAllWindows()[0].setContentSize(1282, 801);
			dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
			dialog.showMessageBox = async () => ({ response: 0 });
		},
		{ folder: workspace },
	);
	await page.waitForFunction(() => window.flower && document.querySelector("#prompt"));
	await page.locator("#new-session:not(:disabled)").waitFor();
}

try {
	step("准备：启动候选包，配置模型，建三位伙伴（审查只读、开发与测试自动编辑）与群");
	await boot();
	await evaluate(
		(baseUrl) => window.flower.saveModel({ serviceId: "", name: "主服务", baseUrl, modelId: "local-test", apiKey: "" }),
		model.baseUrl,
	);
	const ids = {};
	for (const [name, writeMode, preset] of [
		["审查", "read", "a01"],
		["开发", "auto", "a02"],
		["测试", "auto", "a03"],
	])
		ids[name] = (
			await evaluate((input) => window.flower.savePartner(input), {
				name,
				intro: `${name}的简介`,
				persona: "",
				writeMode,
				model: null,
				avatar: { preset },
			})
		).id;
	groupId = await evaluate(async (members) => {
		const workspaceId = await window.flower.pickGroupWorkspace();
		const group = await window.flower.saveGroup({ name: "登录页改版", members, workspaceId });
		await window.flower.selectGroup(group.id);
		return group.id;
	}, Object.values(ids));
	await by("group-chat").waitFor();

	step("一、群设置选负责人：缺省第一位，改为开发后保存；「安排分工」的说明写明负责人");
	await by("group-settings-open").click();
	await by("group-form").waitFor();
	assert.equal(await by("group-leader-choice").textContent(), "审查");
	await by("group-leader-choice").click();
	await page.getByRole("option", { name: "开发", exact: true }).click();
	await page.locator("#group-form [type=submit]").click();
	await by("group-chat").waitFor();
	await until(async () => (await state()).group?.leader === ids.开发, "负责人改为开发");
	await by("group-prompt").fill("随便写点");
	assert.match(await by("group-divide").getAttribute("title"), /交给负责人「开发」拆成几步/);
	assert.equal(await by("group-divide").isDisabled(), false);
	results.push(
		"群设置里「负责人」缺省为第一位成员「审查」，改为「开发」保存后生效；输入框有字时「安排分工」可用，说明写明交给负责人「开发」",
	);

	step("二、安排分工：负责人只读拟计划，出计划卡（3 步以上、未提交改动提醒、只读成员标记）");
	calls.length = 0;
	script(
		"开发",
		propose("先改再测，最后审查", [
			["开发", "改 a.txt"],
			["审查", "写测试 b.txt"],
			["开发", "顺手改 README"],
			["审查", "审查改动"],
		]),
	);
	await divide("把 a.txt 改成新版并补测试");
	let plan = await planCard(1);
	const card = lastCard();
	assert.equal(await card.getAttribute("data-status"), "draft");
	assert.equal(await card.locator(".group-plan-meta").textContent(), "开发 拟 · 4 步");
	assert.equal(
		await card.locator(".group-plan-warning").textContent(),
		"工作区有 1 个未提交的改动，分工的改动会和它们混在一起。",
	);
	assert.deepEqual(
		await card
			.locator(".group-plan-step")
			.evaluateAll((rows) => rows.map((row) => Boolean(row.querySelector(".group-plan-readonly")))),
		[false, true, false, true],
	);
	assert.match(calls[0].system, /当前是群聊分工/);
	assert.equal(await page.locator("#group-timeline .group-user .group-user-tag").last().textContent(), "安排分工");
	assert.equal(await by("group-prompt").getAttribute("placeholder"), "写修改意见，负责人会重拟计划…");
	await by("group-prompt").fill("再分一次");
	assert(await by("group-divide").isDisabled(), "有草稿时「安排分工」停用");
	await by("group-prompt").fill("");
	await shot("01-计划卡");
	results.push(
		"点「安排分工」后负责人以分工说明只读拟计划，群里出计划卡「开发 拟 · 4 步」，写明「工作区有 1 个未提交的改动」，只读的审查那两步标「只读」；任务消息上方标「安排分工」，输入框提示改为修改意见，有草稿时「安排分工」停用",
	);

	step("三、开始前调整：第 2 步换人为测试，删掉第 3 步，改第 4 步的说明");
	await by(`group-plan-${plan.id}-1`).click();
	await page.getByRole("option", { name: "测试", exact: true }).click();
	await until(async () => (await stepTexts(lastCard()))[1]?.startsWith("测试:"), "第 2 步换成测试");
	await lastCard().locator(".group-plan-step").nth(2).getByRole("button", { name: "删", exact: true }).click();
	await until(async () => (await lastCard().locator(".group-plan-step").count()) === 3, "删掉第 3 步");
	await lastCard().locator(".group-plan-step").nth(2).getByRole("button", { name: "改", exact: true }).click();
	const input = lastCard().locator(".group-plan-input");
	await input.fill("审查 a.txt 与 b.txt");
	await input.press("Enter");
	await until(async () => (await stepTexts(lastCard()))[2] === "审查:审查 a.txt 与 b.txt:", "改好第 3 步的说明");
	assert.deepEqual(await stepTexts(lastCard()), ["开发:改 a.txt:", "测试:写测试 b.txt:", "审查:审查 a.txt 与 b.txt:"]);
	assert.equal(await lastCard().locator(".group-plan-meta").textContent(), "开发 拟 · 3 步");
	await shot("02-调整后的计划卡");
	results.push(
		"计划卡上第 2 步用下拉换成「测试」（只读标记随之去掉），删掉第 3 步，第 3 步点「改」原处编辑、回车保存，卡上变为 3 步",
	);

	step("四、修改意见：输入框发的话交给负责人重拟，旧卡收起为「已重拟」，新卡代替");
	calls.length = 0;
	script(
		"开发",
		propose("先改再测，测试要跑一遍", [
			["开发", "改 a.txt"],
			["测试", "写测试 b.txt 并跑一遍"],
			["审查", "审查 a.txt 与 b.txt"],
		]),
	);
	await by("group-prompt").fill("测试那步也要跑一遍");
	await by("group-send").click();
	plan = await planCard(2);
	assert.equal(await cards().first().getAttribute("data-status"), "revised");
	assert.equal(await cards().first().locator(".group-plan-meta").textContent(), "已重拟");
	assert.equal(await cards().first().locator(".group-plan-step").count(), 0);
	assert.match(calls[0].user, /你上次拟的计划：先改再测，最后审查\n1\. 开发：改 a\.txt\n2\. 测试：写测试 b\.txt/);
	assert.equal(await page.locator("#group-timeline .group-user .group-user-tag").last().textContent(), "修改意见");
	results.push(
		"有草稿时在输入框写「测试那步也要跑一遍」发出，负责人收到旧计划与修改意见后重拟，旧卡收起为一行「已重拟」，新卡代替；这条消息上方标「修改意见」",
	);

	step("五、开始：逐步交接，第 2 步等批准时补充一句，交接贴进群里（第 N 步交接、文件标签），全部完成");
	calls.length = 0;
	script("开发", write("a.txt"), { text: "改好了 a.txt，下一位注意编码。" });
	script("测试", check, write("b.txt"), { text: "b.txt 写好了，测试已跑。" });
	script("审查", { text: "审查通过。" });
	await lastCard().getByRole("button", { name: "开始", exact: true }).click();
	await by("write-approval").waitFor();
	assert.match(await by("write-approval").textContent(), /测试/);
	assert.equal(await by("group-turns").textContent(), "分工进行中：测试 正在做");
	assert.equal(await lastCard().locator(".group-plan-meta").textContent(), "进行中 · 第 2 / 3 步");
	assert.equal(await by("group-prompt").getAttribute("placeholder"), "补充的话会带给分工里之后的每一步…");
	await by("group-prompt").fill("别动样式");
	await by("group-send").click();
	await until(async () => (await history()).some((item) => item.text === "别动样式"), "补充的话记进群里");
	await shot("03-执行中");
	await by("write-allow").click();
	await cardStatus("done", "完成");
	await until(async () => (await state()).group?.running === false, "分工结束");
	assert.equal(await lastCard().locator(".group-plan-meta").textContent(), "已完成 · 3 步");
	assert.deepEqual(await stepTexts(lastCard()), [
		"开发:改 a.txt:已完成",
		"测试:写测试 b.txt 并跑一遍:已完成",
		"审查:审查 a.txt 与 b.txt:已完成",
	]);
	const handoffs = await page
		.locator("#group-timeline .group-member")
		.evaluateAll((nodes) =>
			nodes
				.filter((node) => !node.querySelector(".group-handoff-tag").hidden)
				.map((node) => [
					node.querySelector(".group-handoff-tag").textContent,
					node.querySelector(".message-text").textContent.trim(),
					[...node.querySelectorAll(".group-file")].map((chip) => chip.textContent),
				]),
		);
	assert.deepEqual(handoffs, [
		["第 1 步交接", "改好了 a.txt，下一位注意编码。", ["a.txt"]],
		["第 2 步交接", "b.txt 写好了，测试已跑。", ["b.txt"]],
		["第 3 步交接", "审查通过。", []],
	]);
	assert.equal(
		await page.locator("#group-timeline .group-round").last().locator(".compaction-label").textContent(),
		"分工完成",
	);
	// 重拟时的修改意见也带给各步，排在执行中补充的话前面。
	assert.match(calls.at(-1).user, /用户补充的话：\n- 测试那步也要跑一遍\n- 别动样式/);
	assert.equal(await readFile(join(workspace, "a.txt"), "utf8"), "a.txt");
	await shot("04-分工完成");
	results.push(
		"点「开始」后按序交给开发、测试、审查；测试等批准时上方写「分工进行中：测试 正在做」、卡上「进行中 · 第 2 / 3 步」，这时补充「别动样式」记进群里，与修改意见一起带给第 3 步；每步交接以「第 N 步交接」贴进群里并列出改过的文件（a.txt、b.txt），卡上「已完成 · 3 步」，结束行「分工完成」",
	);

	step("六、失败：某步失败时卡上给「重试这一步 / 跳过 / 停止」，重试后继续，跳过后接着下一步");
	script(
		"开发",
		propose("三步", [
			["开发", "第一步"],
			["测试", "第二步"],
			["审查", "第三步"],
		]),
	);
	await divide("做三步");
	plan = await planCard(3);
	fault();
	await lastCard().getByRole("button", { name: "开始", exact: true }).click();
	await cardStatus("paused", "暂停");
	assert.equal(await lastCard().locator(".group-plan-meta").textContent(), "暂停 · 第 1 步失败");
	assert.equal(await by("group-turns").textContent(), "分工暂停：在计划卡上选择重试、跳过或停止");
	assert.equal(
		await page.locator("#group-timeline .group-member").last().locator(".group-handoff-tag").textContent(),
		"第 1 步",
	);
	await shot("05-某步失败");
	// 重试的第一步成功后，第二步的请求失败。
	script("开发", () => {
		fault();
		return { text: "重试成功。" };
	});
	await lastCard().getByRole("button", { name: "重试这一步", exact: true }).click();
	await until(
		async () => (await lastCard().locator(".group-plan-meta").textContent()) === "暂停 · 第 2 步失败",
		"第 2 步失败暂停",
	);
	script("审查", { text: "第三步做完。" });
	await lastCard().getByRole("button", { name: "跳过", exact: true }).click();
	await cardStatus("done", "完成");
	assert.deepEqual(
		(await stepTexts(lastCard())).map((line) => line.split(":").at(-1)),
		["已完成", "已跳过", "已完成"],
	);
	results.push(
		"第 1 步请求失败时卡上「暂停 · 第 1 步失败」并给出「重试这一步 / 跳过 / 停止」；重试后第 1 步完成、第 2 步失败，点「跳过」后第 3 步照常执行，卡上依次为已完成、已跳过、已完成",
	);

	step("七、停止：执行中点卡上的「停止」，正在做的那步与计划都标已停止");
	script(
		"开发",
		propose("写 c", [
			["测试", "写 c.txt"],
			["审查", "审查 c.txt"],
		]),
	);
	await divide("写 c");
	plan = await planCard(4);
	script("测试", check, write("c.txt"));
	await lastCard().getByRole("button", { name: "开始", exact: true }).click();
	await by("write-approval").waitFor();
	await lastCard().getByRole("button", { name: "停止", exact: true }).click();
	await cardStatus("stopped", "已停止");
	assert.deepEqual(
		(await stepTexts(lastCard())).map((line) => line.split(":").at(-1)),
		["已停止", "等待"],
	);
	assert.equal(
		await page.locator("#group-timeline .group-round").last().locator(".compaction-label").textContent(),
		"这一轮已停止",
	);
	await assert.rejects(access(join(workspace, "c.txt")));
	results.push(
		"执行中点卡上的「停止」，正在做的第 1 步与计划都标「已停止」，第 2 步仍「等待」，结束行「这一轮已停止」，c.txt 没有写入",
	);

	step("八、重启：执行中关掉，重启后计划卡标已停止、那步标已中断，不自动继续");
	script("开发", propose("写 d", [["测试", "写 d.txt"]]));
	await divide("写 d");
	plan = await planCard(5);
	script("测试", check, write("d.txt"));
	await lastCard().getByRole("button", { name: "开始", exact: true }).click();
	await by("write-approval").waitFor();
	await limit(app.close(), "关闭应用");
	await boot();
	await by("group-chat").waitFor();
	await until(async () => (await cards().count()) === 5, "重启后读回计划卡");
	assert.equal(await lastCard().getAttribute("data-status"), "stopped");
	assert.deepEqual(await stepTexts(lastCard()), ["测试:写 d.txt:已中断"]);
	assert.equal((await state()).group.running, false);
	results.push(
		"执行中关掉 Flower，重启后计划卡都在，最后一张标「已停止」、进行中的那步标「已中断」，群里没有进行中的轮次",
	);

	step("九、深色 660 窄窗：计划卡与群聊面板不溢出");
	script(
		"开发",
		propose("窄窗看卡", [
			["开发", "一个很长很长的说明，看看窄窗下会不会把卡片撑出去，说明要能换行显示完整"],
			["审查", "审查"],
		]),
	);
	await divide("窄窗看卡");
	await planCard(6);
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(660, 760));
	await evaluate(() => window.flowerTheme.apply({ ...window.flowerTheme.saved, mode: "dark" }));
	await until(
		() => evaluate(() => innerWidth === 660 && document.documentElement.dataset.scheme === "dark"),
		"切换深色窄窗",
	);
	await noOverflow("窄窗群聊", ["group-chat", "group-scroll", "group-composition"]);
	assert.equal(await lastCard().getByRole("button", { name: "开始", exact: true }).isDisabled(), false);
	const widths = await lastCard().evaluate((node) => [node.scrollWidth, node.clientWidth]);
	assert(widths[0] <= widths[1], `计划卡横向溢出 ${widths[0]} > ${widths[1]}`);
	await lastCard().scrollIntoViewIfNeeded();
	await shot("06-深色窄窗计划卡");
	results.push("深色主题、660 像素窄窗下计划卡（长说明换行、操作换到说明下方）与群聊面板都不溢出");

	step("十、自动安排分工（深色窄窗）：开关缺省开；没 @ 人的消息判为要分工后出卡，「改为讨论」后伙伴接话；关掉后不判断");
	await lastCard().getByRole("button", { name: "取消", exact: true }).click();
	await cardStatus("cancelled", "已取消");
	await by("group-settings-open").click();
	await by("group-form").waitFor();
	const autoSwitch = page.locator("#group-auto-divide-slot [role=switch]");
	assert.equal(await autoSwitch.getAttribute("aria-checked"), "true");
	await by("group-cancel").click();
	await by("group-chat").waitFor();
	verdicts.push({ text: JSON.stringify({ divide: true }), hangMs: 1500 });
	script(
		"开发",
		propose("先写再测", [
			["开发", "写 e.txt"],
			["测试", "测 e.txt"],
		]),
	);
	await by("group-prompt").fill("把 e.txt 写好并补测试");
	await by("group-send").click();
	await until(async () => (await by("group-turns").textContent()) === "开发 正在看要不要分工…", "显示正在判断");
	plan = await planCard(7);
	assert.equal(model.observations.divides.length, 1);
	assert.equal(plan.auto, true);
	assert.equal(await page.locator("#group-timeline .group-user .group-user-tag").last().textContent(), "自动安排分工");
	assert.deepEqual(await lastCard().locator(".group-plan-foot button").allTextContents(), ["改为讨论", "取消", "开始"]);
	await noOverflow("窄窗自动安排的计划卡", ["group-chat", "group-scroll", "group-composition"]);
	const autoWidths = await lastCard().evaluate((node) => [node.scrollWidth, node.clientWidth]);
	assert(autoWidths[0] <= autoWidths[1], `自动安排的计划卡横向溢出 ${autoWidths[0]} > ${autoWidths[1]}`);
	await lastCard().scrollIntoViewIfNeeded();
	await shot("07-自动安排的计划卡");
	script("审查", { text: "我先看看 e.txt。" });
	const rounds = await page.locator("#group-timeline .group-round").count();
	await lastCard().getByRole("button", { name: "改为讨论", exact: true }).click();
	await until(async () => (await page.locator("#group-timeline .group-round").count()) > rounds, "改为讨论后的结束行");
	await until(async () => (await state()).group?.running === false, "讨论结束");
	assert.equal(await lastCard().getAttribute("data-status"), "cancelled");
	assert.equal(await lastCard().locator(".group-plan-meta").textContent(), "已改为讨论");
	assert.equal(
		await page
			.locator("#group-timeline .group-member .message-text")
			.last()
			.textContent()
			.then((value) => value.trim()),
		"我先看看 e.txt。",
	);
	assert.match(
		calls.findLast(({ partner }) => partner === "开发").user,
		/用户：把 e\.txt 写好并补测试\n审查：我先看看 e\.txt。/,
	);
	await shot("08-改为讨论");
	await by("group-settings-open").click();
	await by("group-form").waitFor();
	await autoSwitch.click();
	assert.equal(await autoSwitch.getAttribute("aria-checked"), "false");
	await page.locator("#group-form [type=submit]").click();
	await by("group-chat").waitFor();
	await until(
		async () => (await state()).groups.find((group) => group.id === groupId)?.autoDivide === false,
		"开关关掉",
	);
	const roundsBefore = await page.locator("#group-timeline .group-round").count();
	await by("group-prompt").fill("随便聊聊");
	await by("group-send").click();
	await until(async () => (await page.locator("#group-timeline .group-round").count()) > roundsBefore, "关掉后照常讨论");
	assert.equal(model.observations.divides.length, 1);
	results.push(
		"群设置「自动安排分工」缺省开；没 @ 人发「把 e.txt 写好并补测试」，上方先写「开发 正在看要不要分工…」，判为要分工后消息标「自动安排分工」、负责人出卡，卡底为「改为讨论 / 取消 / 开始」，深色 660 窄窗不溢出；点「改为讨论」后卡收起为「已改为讨论」，伙伴们开放接话，负责人的提示里有原消息；关掉开关保存后发消息不再判断，照常讨论",
	);

	await writeFile(join(evidence, "分工验收.json"), `${JSON.stringify({ results }, null, "\t")}\n`);
	console.log(results.join("\n"));
	console.log("全部通过");
} catch (error) {
	console.error(error);
	await page?.screenshot({ path: join(evidence, "失败.png") }).catch(() => {});
	await writeFile(
		join(evidence, "分工验收.json"),
		`${JSON.stringify({ results, error: String(error) }, null, "\t")}\n`,
	).catch(() => {});
	process.exitCode = 1;
} finally {
	if (app) await limit(app.close(), "关闭应用").catch(() => app.process().kill());
	await model.close();
	globalThis.clearTimeout(watchdog);
}
