import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";
import { clickSend } from "./workspace-chip.mjs";

// 记忆的 Windows 实机验收：设置 › 记忆 的开关、个人资料、偏好增删改与报错、离开确认；对话里「记住」写入与无关键词拒绝、
// 步骤标题与上下文详情；重启后补做摘要、记忆页查看、新会话按摘要找到并读取；逐条删除摘要、清空本工作区、全部清空；
// 关闭后不带记忆也不给工具；不说「记住」时自动归纳、回复下方「本次用到的记忆」展开与点开会话、转为手动与关掉自动归纳；
// 整理以前的会话与停止；深色 660 窄窗不溢出。
const [productArg, evidenceArg, toolingArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-memory-windows.mjs <正式 EXE> <新证据目录> <Playwright>",
);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "local-profile");
const workspace = join(evidence, "工作区");
const { _electron: electron } = createRequire(join(resolve(toolingArg), "package.json"))("playwright");

await mkdir(workspace, { recursive: true });

const text = (message) =>
	typeof message?.content === "string"
		? message.content
		: (message?.content ?? []).map((part) => part.text ?? "").join("");
// 回环模型：按队列给出 memory 工具调用，工具结果之后回一句话（replies 里排了脚本时按脚本回）；记下系统提示、工具名与工具回执。
// 归纳请求按 learned 应答；摘要请求在 hold 未兑现前不回，用来看整理旧会话的进度与停止。
const calls = [];
const replies = [];
const chats = [];
const receipts = [];
let summaries = 0;
let learned = [];
let hold;
const fixture = await startMockModel({
	attachmentReply(messages) {
		const last = messages.at(-1);
		chats.push({ system: text(messages.find(({ role }) => role === "system")), last });
		if (last.role === "tool") {
			receipts.push(text(last));
			return replies.shift() ?? { text: "已处理记忆。" };
		}
		const next = calls.shift();
		return next ? { toolCall: { name: "memory", args: next } } : (replies.shift() ?? { text: "已回答。" });
	},
	memoryReply: async () => {
		await hold;
		return { text: `目标：核对预算表。做了什么：核对了 B7，差额 37。（第 ${++summaries} 次整理）` };
	},
	learnReply: async () => ({ text: JSON.stringify({ preferences: learned }) }),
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
const memoryState = () => evaluate(() => window.flower.memoryState());
const shot = (name) => page.screenshot({ path: join(evidence, `${name}.png`) });
const idle = () =>
	until(async () => {
		const { sessions } = await state();
		return sessions.length > 0 && sessions.every(({ busy, indicator }) => !busy && indicator !== "running");
	}, "等待任务结束");
/** 发一条消息，可先排一个 memory 工具调用：等模型收到这轮请求，再等会话空闲。@param {string} input 消息 @param {object} [call] 工具参数 */
async function send(input, call) {
	if (call) calls.push(call);
	const before = chats.length;
	await by("prompt").fill(input);
	await clickSend(page);
	await until(() => chats.length > before, `「${input}」发出`);
	await idle();
}
async function settings(tab) {
	if (await by("theme-open").isVisible()) await by("theme-open").click();
	await page.locator(`#sidebar-settings [data-setting="${tab}"]`).click();
	await page.waitForFunction((name) => document.getElementById("workbench").dataset.management === name, tab);
}
async function leaveManagement() {
	await evaluate(() => window.flowerManagement.leave(false));
	await by("prompt").waitFor();
}
async function confirmDialog(apply = true) {
	await by("confirm-dialog").waitFor();
	if (apply) await by("confirm-apply").click();
	else await by("confirm-dialog").getByRole("button", { name: "取消", exact: true }).click();
	await by("confirm-dialog").waitFor({ state: "hidden" });
}
const group = (name) => page.locator("#memory-groups .memory-group", { hasText: name });
async function addPreference(scope, value) {
	await by("memory-add").click();
	await by("memory-form").waitFor();
	await by("memory-scope-choice").click();
	await page.getByRole("option", { name: scope, exact: true }).click();
	await by("memory-text").fill(value);
	await by("memory-form").getByRole("button", { name: "保存", exact: true }).click();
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
	await app.evaluate(({ BrowserWindow, dialog }, folder) => {
		BrowserWindow.getAllWindows()[0].setContentSize(1282, 801);
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
		dialog.showMessageBox = async () => ({ response: 0 });
	}, workspace);
	await page.waitForFunction(() => window.flower && document.querySelector("#prompt"));
	await page.locator("#new-session:not(:disabled)").waitFor();
}

try {
	step("准备：启动候选包，配置回环模型，进入工作区草稿");
	await boot();
	await evaluate(
		(baseUrl) => window.flower.saveModel({ serviceId: "", name: "回环夹具", baseUrl, modelId: "local-test", apiKey: "" }),
		fixture.baseUrl,
	);
	const first = await evaluate(() => window.flower.chooseWorkspace());
	await until(async () => (await state()).selected === first, "选中工作区草稿");
	await send("核对预算表 B7 的差额");
	assert.match(chats.at(-1).system, /memory 工具：/);
	assert(fixture.observations.tools.at(-1).includes("memory"));

	step("一、记忆页：缺省开启，填资料，加全局与工作区偏好，像密钥的内容被拒，资料未保存时离开先确认");
	await settings("memory");
	assert.equal(await page.locator("#memory-toggle-slot .switch").getAttribute("aria-checked"), "true");
	await by("memory-name").fill("小王");
	await by("memory-role").fill("财务");
	await by("memory-profile").getByRole("button", { name: "保存资料" }).click();
	await until(async () => (await by("memory-profile-status").innerText()).startsWith("已保存个人资料"), "保存资料");
	await addPreference("全局（所有工作区）", "回答用中文");
	await until(async () => (await group("全局").locator("li[data-entry]").count()) === 1, "全局偏好出现");
	await addPreference("工作区", "金额用万元");
	await until(async () => (await group("（当前）").locator("li[data-entry]").count()) === 1, "工作区偏好出现");
	await addPreference("全局（所有工作区）", "密码：hunter2");
	await until(async () => (await by("memory-form-status").innerText()).includes("像是密码"), "像密钥的内容被拒");
	await by("memory-form-cancel").click();
	await by("memory-name").fill("小王2");
	await page.locator('#sidebar-settings [data-setting="web"]').click();
	await confirmDialog(false);
	assert.equal(await evaluate(() => document.getElementById("workbench").dataset.management), "memory");
	await by("memory-name").fill("小王");
	await shot("01-记忆页");
	results.push("记忆页缺省开启；资料与全局、工作区偏好保存后列出，像密钥的内容被拒；资料改动未保存时切栏目先确认");

	step("二、对话里「记住」写入本工作区，无关键词时拒绝；步骤标题与上下文详情");
	await leaveManagement();
	await send("记住以后日期写全", { action: "save", text: "日期写全", evidence: "记住以后日期写全" });
	assert.match(receipts.at(-1), /已保存为 w2（本工作区）：日期写全/);
	assert.match(chats.at(-1).system, /【个人资料】\n称呼：小王\n岗位：财务/);
	await until(
		() => evaluate(() => document.getElementById("timeline").textContent.includes("记住 · 日期写全")),
		"步骤标题「记住 · 日期写全」",
	);
	await send("以后表格加合计行", { action: "save", text: "表格加合计行", evidence: "以后表格加合计行" });
	assert.match(receipts.at(-1), /未修改记忆：用户本轮没有明确要求记住或忘记/);
	await until(
		() =>
			evaluate(() =>
				document.getElementById("context-instructions").textContent.includes("已带入记忆（个人资料、3 条偏好）"),
			),
		"上下文详情显示已带入记忆",
	);
	const page1 = await memoryState();
	assert.deepEqual(
		page1.workspaces.find(({ current }) => current).entries.map(({ entry, text }) => [entry, text]),
		[
			["w1", "金额用万元"],
			["w2", "日期写全"],
		],
	);
	await by("context-usage").hover();
	await shot("02-对话记住");
	results.push(
		"「记住以后日期写全」保存为 w2，步骤显示「记住 · 日期写全」；没有「记住」类字眼时拒绝；上下文详情显示已带入记忆（个人资料、3 条偏好）",
	);

	step("三、重启后补做摘要，记忆页可查看；新会话按摘要找到并读取");
	await limit(app.close(), "关闭应用");
	await boot();
	await until(() => fixture.observations.memory.length >= 1, "重启后整理摘要");
	assert.match(fixture.observations.memory[0].body, /用户：核对预算表 B7 的差额/);
	// 摘要写好后顺带发一次归纳请求（缺省不归纳），同样计入后台整理次数。
	await until(() => fixture.observations.learns.length >= 1, "摘要后发归纳请求");
	await settings("memory");
	const summaryRow = group("（当前）").locator(`li[data-session="${first}"]`);
	await summaryRow.waitFor();
	await summaryRow.locator("summary").click();
	await until(async () => (await summaryRow.innerText()).includes("差额 37"), "展开摘要");
	await until(async () => /后台整理 2 次/.test(await by("memory-stats").innerText()), "后台整理次数");
	await shot("03-摘要");
	await leaveManagement();
	await by("new-session").click();
	await until(async () => (await state()).selected && (await state()).selected !== first, "新建会话");
	await send("接着上次那个预算表", { action: "search", query: "预算表" });
	const [hit] = JSON.parse(receipts.at(-1)).results;
	assert.deepEqual([hit.conversation, hit.source], [first, "摘要"]);
	await send("读一下", { action: "read", conversation: first });
	assert.match(JSON.parse(receipts.at(-1)).content, /差额 37/);
	results.push("重启后补做摘要并在记忆页按工作区列出、可展开；新会话说「接着上次」时按摘要找到并读取");

	step("四、逐条删除摘要、清空本工作区、全部清空");
	await settings("memory");
	await summaryRow.hover();
	await summaryRow.getByRole("button", { name: /^删除摘要/ }).click();
	await confirmDialog();
	await until(async () => (await summaryRow.count()) === 0, "摘要已删除");
	await group("（当前）").getByRole("button", { name: "清空本工作区记忆" }).click();
	await confirmDialog();
	await until(async () => (await group("（当前）").locator("li[data-entry]").count()) === 0, "本工作区已清空");
	assert.equal(await group("全局").locator("li[data-entry]").count(), 1);
	await by("memory-clear-all").click();
	await confirmDialog();
	await until(async () => (await group("全局").locator("li[data-entry]").count()) === 0, "全部清空");
	assert.equal(await by("memory-name").inputValue(), "");
	results.push("逐条删除摘要、清空本工作区（偏好与摘要）、全部清空（含资料与全局偏好）都先确认并立即生效");

	step("五、关闭后不带记忆、不给工具；再打开");
	await addPreference("全局（所有工作区）", "结论写在开头");
	await page.locator("#memory-toggle-slot .switch").click();
	await until(async () => (await by("memory-status").innerText()).startsWith("已保存，记忆已关闭"), "关闭记忆");
	await leaveManagement();
	await send("关掉之后的一问");
	assert.doesNotMatch(chats.at(-1).system, /memory 工具|【记住的偏好】/);
	assert.equal(fixture.observations.tools.at(-1).includes("memory"), false);
	await settings("memory");
	await page.locator("#memory-toggle-slot .switch").click();
	await until(async () => (await by("memory-status").innerText()).startsWith("已保存，记忆已开启"), "打开记忆");
	results.push("关闭后系统提示不含记忆段、没有 memory 工具；即改即存提示「已保存，…」");

	step("六、不说「记住」也自动归纳；回复下方「本次用到的记忆」展开与点开会话；转为手动、关掉自动归纳");
	await leaveManagement();
	// 新开一个会话：上一个会话停在关闭期间，留给整理以前的会话。
	const second = (await state()).selected;
	await by("new-session").click();
	await until(async () => ![first, second].includes((await state()).selected), "新建会话");
	await send("以后金额都用万元，保留两位小数");
	const third = (await state()).selected;
	learned = [{ text: "金额用万元，保留两位小数", quote: "以后金额都用万元，保留两位小数" }];
	await limit(app.close(), "关闭应用");
	await boot();
	const learnedEntry = await until(async () => {
		const current = (await memoryState()).workspaces.find((item) => item.current);
		return current?.entries.find(({ auto }) => auto);
	}, "重启后自动归纳出一条偏好");
	await settings("memory");
	const autoRow = group("（当前）").locator(`li[data-entry="${learnedEntry.entry}"]`);
	await autoRow.waitFor();
	assert.equal(await autoRow.getAttribute("data-auto"), "");
	assert.match(await autoRow.innerText(), /自动归纳[\s\S]*「以后金额都用万元，保留两位小数」· 来自「/);
	await shot("05-自动归纳");
	await leaveManagement();
	await until(async () => (await state()).selected === third, "回到归纳出偏好的会话");
	calls.push({ action: "read", conversation: first });
	replies.push({ chunks: ["金额已按万元", "列出。\n<mem", `ory-used>${learnedEntry.entry}</memory-used>`] });
	await send("接着上次的预算表");
	assert.match(
		chats.at(-1).system,
		new RegExp(`- ${learnedEntry.entry}（本工作区 · 自动归纳）金额用万元，保留两位小数`),
	);
	const used = page.locator("#timeline .turn-memory").last();
	await used.waitFor();
	assert.equal((await used.locator("summary").innerText()).trim(), "本次用到的记忆 · 2");
	assert.equal(await evaluate(() => document.getElementById("timeline").textContent.includes("memory-used")), false);
	await used.locator("summary").click();
	assert.match(await used.innerText(), /金额用万元，保留两位小数[\s\S]*自动归纳[\s\S]*以前的会话：/);
	await shot("06-本次用到的记忆");
	await used.locator(".turn-memory-session").click();
	await until(async () => (await state()).selected === first, "点开读过的会话");
	await settings("memory");
	await autoRow.hover();
	await autoRow.getByRole("button", { name: /^把偏好 .+ 转为手动$/ }).click();
	await until(async () => (await autoRow.getAttribute("data-auto")) === null, "转为手动");
	await page.locator("#memory-auto-slot .switch").click();
	await until(async () => (await by("memory-status").innerText()).startsWith("已保存，不再自动归纳"), "关掉自动归纳");
	assert.equal((await memoryState()).autoLearn, false);
	await page.locator("#memory-auto-slot .switch").click();
	await until(
		async () => (await by("memory-status").innerText()).startsWith("已保存，之后整理摘要时会顺带归纳"),
		"打开自动归纳",
	);
	results.push(
		"不说「记住」时重启后自动归纳出一条偏好，记忆页标「自动归纳」并写引文与来源会话；下一轮系统提示带上它；回复末尾的标记不显示，回复下方「本次用到的记忆 · 2」展开有条目与读过的会话，点开会话即切换；转为手动后去掉标签；自动归纳开关即改即存",
	);

	step("七、整理以前的会话：显示数量与预计字数，开始后显示进度，可停止，做完后显示都已整理");
	const note = by("memory-backfill-note");
	await until(
		async () => /有 1 个会话是在记忆开启前或关闭期间结束的[\s\S]*约读入 [\d,]+ 字/.test(await note.innerText()),
		"以前的会话数量",
	);
	let release;
	hold = new Promise((resolve) => {
		release = resolve;
	});
	const before = fixture.observations.memory.length;
	await by("memory-backfill").click();
	await until(async () => (await note.innerText()).startsWith("正在整理：0 / 1"), "整理进度");
	assert.equal((await by("memory-backfill").innerText()).trim(), "停止");
	await until(() => fixture.observations.memory.length > before, "整理请求发出");
	await shot("07-整理以前的会话");
	await by("memory-backfill").click();
	await until(async () => (await by("memory-status").innerText()).startsWith("已停止"), "停止整理");
	release();
	await until(async () => (await note.innerText()).startsWith("以前的会话都已整理"), "整理完成");
	assert(await group("（当前）").locator(`li[data-session="${second}"]`).count());
	results.push(
		"记忆页「以前的会话」显示数量与预计读入字数；开始后显示进度与「停止」，停止后正在整理的做完为止；之后显示都已整理，摘要列出",
	);

	step("八、深色与 660 像素窄窗：记忆页与回复下方的「本次用到的记忆」不溢出");
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(660, 760));
	await evaluate(() => window.flowerTheme.apply({ ...window.flowerTheme.saved, mode: "dark" }));
	await until(
		() => evaluate(() => innerWidth === 660 && document.documentElement.dataset.scheme === "dark"),
		"切换深色窄窗",
	);
	await noOverflow("窄窗记忆页", ["memory-settings", "memory-profile", "memory-groups"]);
	await shot("04-深色窄窗");
	await leaveManagement();
	await evaluate((id) => window.flower.selectSession(id), third);
	const narrow = page.locator("#timeline .turn-memory").last();
	await narrow.waitFor();
	if ((await narrow.getAttribute("open")) === null) await narrow.locator("summary").click();
	await noOverflow("窄窗回复", ["timeline"]);
	await shot("08-深色窄窗本次用到的记忆");
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1282, 801));
	results.push("深色主题、660 像素窄窗下记忆页与回复下方的「本次用到的记忆」没有横向溢出");

	await writeFile(join(evidence, "记忆验收.json"), `${JSON.stringify({ results }, null, "\t")}\n`);
	console.log(results.join("\n"));
	console.log("全部通过");
} catch (error) {
	console.error(error);
	await page?.screenshot({ path: join(evidence, "失败.png") }).catch(() => {});
	await writeFile(
		join(evidence, "记忆验收.json"),
		`${JSON.stringify({ results, error: String(error) }, null, "\t")}\n`,
	).catch(() => {});
	process.exitCode = 1;
} finally {
	if (app) await limit(app.close(), "关闭应用").catch(() => app.process().kill());
	await fixture.close();
	globalThis.clearTimeout(watchdog);
}
