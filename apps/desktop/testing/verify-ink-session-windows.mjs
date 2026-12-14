import assert from "node:assert/strict";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";
import { clickSend } from "./workspace-chip.mjs";

// Windows 实机验收：墨刻底座与会话区（代码块、审批卡与记住规则、运行中切换权限、卡片内撤销与恢复位置、
// 已归档入口、输入法吞掉按下时的 Ctrl+,）。用隔离资料目录、回环模型和合成工作区，在私有桌面运行。
const [exeArg, evidenceArg, toolingArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-ink-session-windows.mjs <EXE> <新证据目录> <Playwright>",
);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "profile");
const workspace = join(evidence, "墨刻验收工作区");
const require = createRequire(join(resolve(toolingArg), "package.json"));
const { _electron: electron } = require("playwright");
await mkdir(evidence);
await mkdir(workspace);
const original = "标题\r\n旧内容\r\n结尾\r\n";
await writeFile(join(workspace, "notes.txt"), original);

const textOf = (message) =>
	typeof message?.content === "string"
		? message.content
		: (message?.content ?? []).map((part) => part.text ?? "").join("");
const reply = [
	"无语言的输出块与带语言的代码块：",
	"",
	"```",
	"├── src",
	"│   └── index.ts",
	"└── package.json",
	"```",
	"",
	"```js",
	"const total = items.reduce((sum, item) => sum + item.price, 0);",
	"```",
	"",
	"| 文件 | 行数 |",
	"| --- | --- |",
	"| index.ts | 12 |",
].join("\n");
const compound = 'Write-Output "第一段"; Write-Output "第二段"';
const multiline = 'Write-Output "甲"\nWrite-Output "乙"';
const fixture = await startMockModel({
	attachmentReply(messages) {
		const last = messages.at(-1);
		const input = textOf(messages.findLast(({ role }) => role === "user"));
		// 本轮已执行的工具数：编辑并新建依次调用两个工具。
		const done = messages
			.slice(messages.findLastIndex(({ role }) => role === "user"))
			.filter(({ role }) => role === "tool");
		const call = (name, args) => ({ toolCall: { name, args } });
		if (input.includes("编辑并新建")) {
			if (done.length === 0)
				return call("edit_file", { path: "notes.txt", edits: [{ oldText: "旧内容", newText: "新内容" }] });
			if (done.length === 1) return call("write_file", { path: "新建说明.txt", content: "新建的文件\n" });
			return { text: "已编辑并新建。" };
		}
		if (last.role === "tool") return { text: `结果：${textOf(last)}` };
		if (input.includes("代码块")) return { text: reply };
		if (input.includes("多行命令")) return call("run_command", { command: multiline });
		if (input.includes("复合命令")) return call("run_command", { command: compound });
		if (input.includes("编辑一次"))
			return call("edit_file", { path: "notes.txt", edits: [{ oldText: "旧内容", newText: "新内容" }] });
		if (input.includes("查看版本")) return call("run_command", { command: "node --version" });
		return { text: "好的" };
	},
});
const results = [];
const record = (item, detail = "") => {
	results.push({ item, result: "通过", detail });
	console.log(`通过：${item}${detail ? `（${detail}）` : ""}`);
};
let app;
let page;
let session;
const watchdog = setTimeout(() => {
	console.error("验收超过 10 分钟，强制结束");
	app?.process().kill();
	process.exit(2);
}, 10 * 60_000);

const within = (promise, label, ms = 20_000) =>
	Promise.race([promise, delay(ms).then(() => Promise.reject(new Error(`${label} 超时`)))]);
const state = () =>
	within(
		page.evaluate(() => window.flower.state()),
		"读取状态",
	);
const call = (method, ...args) =>
	within(
		page.evaluate(({ method, args }) => window.flower[method](...args), { method, args }),
		`调用 ${method}`,
	);
const qa = () => app.evaluate(() => globalThis.inkQA);
async function until(check, label, ms = 30_000) {
	const deadline = Date.now() + ms;
	for (;;) {
		const value = await check().catch(() => undefined);
		if (value) return value;
		if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
		await delay(100);
	}
}

async function boot() {
	app = await electron.launch({
		executablePath: resolve(exeArg),
		chromiumSandbox: true,
		timeout: 30_000,
		args: [`--user-data-dir=${profile}`],
	});
	page = await app.firstWindow();
	page.setDefaultTimeout(15_000);
	await app.evaluate(
		({ app, dialog, shell }, ids) => {
			if (!app.isPackaged || app.getPath("userData").toLowerCase() !== ids.profile.toLowerCase())
				throw new Error("候选程序或隔离资料目录不匹配");
			const qa = { opened: [], boxes: [] };
			globalThis.inkQA = qa;
			dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [ids.workspace] });
			// 撤销不再弹系统对话框；其余确认框记下文字并选第一项。
			dialog.showMessageBox = async (_window, options) => {
				qa.boxes.push(options.message);
				return { response: 0 };
			};
			// 「打开恢复位置」只记录路径，不在私有桌面里真的打开资源管理器。
			shell.openPath = async (path) => {
				qa.opened.push(path);
				return "";
			};
		},
		{ profile, workspace },
	);
	await until(async () => (await state()).ready, "工作台就绪");
}

/** 发送一条消息并等到这一轮结束；decide 处理途中出现的审批卡。 */
async function send(text, decide) {
	const before = (await page.evaluate((id) => window.flower.history(id).catch(() => []), session)).length;
	await page.locator("#prompt").fill(text);
	await clickSend(page);
	const seen = [];
	const row = await until(
		async () => {
			const current = await state();
			if (current.approval?.session === session && !seen.some(({ id }) => id === current.approval.id)) {
				if (!decide) throw new Error(`「${text}」出现了不应出现的审批卡`);
				seen.push(current.approval);
				await page.locator("#write-approval").waitFor();
				await decide(current.approval);
			}
			const rows = await page.evaluate((id) => window.flower.history(id).catch(() => []), session);
			const last = rows.at(-1);
			return rows.length > before && last && !["queued", "running", "cancelling"].includes(last.status) ? last : undefined;
		},
		`回复：${text}`,
		90_000,
	);
	return { row, approvals: seen };
}

/** 提交后等到审批卡出现，不处理它。 */
async function pending(text) {
	await page.locator("#prompt").fill(text);
	await clickSend(page);
	return until(async () => (await state()).approval, `审批卡：${text}`);
}

async function lastReply() {
	return (await page.evaluate((id) => window.flower.history(id), session)).at(-1);
}

async function openModeMenu() {
	await page.locator("#write-mode-open").click();
	const picker = page.locator("#write-mode-picker");
	await picker.waitFor();
	return picker;
}

try {
	await boot();
	await call("saveModel", {
		serviceId: "",
		name: "墨刻验收模型",
		baseUrl: fixture.baseUrl,
		modelId: fixture.modelId,
		apiKey: "",
	});
	session = await call("chooseWorkspace");
	assert.equal((await state()).writeMode, "auto");

	// 一、输入法吞掉 Ctrl+, 的按下时，只凭抬起也能打开设置；未改过外观时默认强调色为花红。
	await page.locator("#prompt").focus();
	await page.evaluate(() =>
		document.dispatchEvent(new KeyboardEvent("keyup", { key: ",", code: "Comma", ctrlKey: true, bubbles: true })),
	);
	await page.locator("#model-dialog").waitFor();
	await page.locator("#settings-close-dialog").click();
	await page.locator("#model-dialog").waitFor({ state: "hidden" });
	// 实际的 --accent 会按对比度微调，核对未改过外观时保存的默认值。
	assert.equal(await page.evaluate(() => window.flowerTheme.saved.accent), "#c8304f");
	record("只收到抬起的 Ctrl+, 打开设置；默认强调色为花红");

	// 二、代码块：浅色主题下也是墨色，无语言显示「文本」，代码用内置 JetBrains Mono。
	await send("代码块");
	const blocks = page.locator(".markdown-reply .code-block");
	await until(async () => (await blocks.count()) === 2, "两个代码块");
	assert.deepEqual(await page.locator(".markdown-reply .code-language").allTextContents(), ["文本", "js"]);
	const look = await blocks.first().evaluate(async (node) => {
		await document.fonts.ready;
		const code = node.querySelector("code");
		return {
			background: getComputedStyle(node).backgroundColor,
			font: getComputedStyle(code).fontFamily,
			loaded: document.fonts.check('13px "JetBrains Mono"', "├── src"),
		};
	});
	assert.equal(look.background, "rgb(28, 30, 35)");
	assert.match(look.font, /^"JetBrains Mono"/);
	assert.ok(look.loaded, "JetBrains Mono 已加载");
	const copy = blocks.first().locator(".code-copy");
	await copy.click();
	await copy.getByText("已复制", { exact: true }).waitFor();
	assert.equal(
		await app.evaluate(({ clipboard }) => clipboard.readText()),
		"├── src\n│   └── index.ts\n└── package.json",
	);
	await page.screenshot({ path: join(evidence, "代码块-浅色.png") });
	await page.evaluate(() => window.flowerTheme.apply({ ...window.flowerTheme.saved, mode: "dark" }));
	await page.screenshot({ path: join(evidence, "代码块-深色.png") });
	await page.evaluate(() => window.flowerTheme.apply(window.flowerTheme.saved));
	record("代码块两种主题都是墨色，标题栏显示「文本」与语言，复制原文", look.font);

	// 三、复合命令：「本会话内」按完整命令记住，同一命令不再询问。
	let result = await send("复合命令", async (approval) => {
		assert.equal(approval.remember, "command");
		assert.equal(await page.locator("#write-approval-title").textContent(), "允许运行命令？");
		assert.equal(await page.locator("#write-approval-mode").textContent(), "当前权限「自动编辑」下，命令需要你确认");
		assert(await page.locator("#approval-prefixes").isHidden(), "复合命令没有前缀选项");
		await page.locator('input[name="approval-scope"][value="session"]').check();
		assert.equal(await page.locator("#write-allow").textContent(), "本会话允许");
		assert.match(await page.locator("#write-approval-rule-text").textContent(), /本会话内，这条命令一字不差时自动允许/);
		await page.screenshot({ path: join(evidence, "审批卡-复合命令.png") });
		await page.locator("#write-allow").click();
	});
	assert.match(result.row.text, /第二段/);
	result = await send("复合命令");
	assert.equal(result.approvals.length, 0);
	record("复合命令选「本会话内」后同一命令不再询问");

	// 三之二、多行命令选「始终」：规则页显示「完整命令」与首行，悬停看全文，删除后再次询问。
	result = await send("多行命令", async () => {
		await page.locator('input[name="approval-scope"][value="always"]').check();
		assert.equal(await page.locator("#write-allow").textContent(), "始终允许");
		await page.locator("#write-allow").click();
	});
	assert.match(result.row.text, /乙/);
	assert.equal((await send("多行命令")).approvals.length, 0);
	await page.locator("#theme-open").click();
	await page.locator("#settings-permissions").click();
	await page.locator("#permission-title").waitFor();
	const ruleRow = page.locator("#permission-list li", { hasText: "完整命令" });
	await ruleRow.waitFor();
	assert.equal(await ruleRow.locator("code").textContent(), 'Write-Output "甲" …');
	assert.equal(await ruleRow.locator("code").getAttribute("title"), multiline);
	await page.screenshot({ path: join(evidence, "权限规则-完整命令.png") });
	await ruleRow.getByRole("button", { name: '删除规则：完整命令 Write-Output "甲" …', exact: true }).click();
	// 删除规则前先确认。
	await page.locator("#confirm-apply").click();
	await ruleRow.waitFor({ state: "detached" });
	await page.locator("#settings-close-dialog").click();
	await page.locator("#management-page").waitFor({ state: "hidden" });
	result = await send("多行命令", async () => page.locator("#write-deny").click());
	assert.equal(result.approvals.length, 1);
	record("多行命令选「始终」后规则页显示「完整命令」与首行，删除后再次询问");

	// 四、简单命令显示前缀选项；运行中切到完全访问（菜单内确认）后等待中的命令自动运行。
	let approval = await pending("查看版本");
	assert.equal(approval.remember, "prefix");
	await page.locator('input[name="approval-scope"][value="always"]').check();
	assert.deepEqual(await page.locator("#approval-prefixes .approval-prefix").allTextContents(), [
		"node",
		"node --version",
	]);
	await page.locator("#approval-prefixes .approval-prefix", { hasText: "node --version" }).click();
	assert.match(await page.locator("#write-approval-rule-text").textContent(), /以「node --version」开头的命令自动允许/);
	await page.screenshot({ path: join(evidence, "审批卡-前缀.png") });
	await page.locator('input[name="approval-scope"][value="once"]').check();
	let picker = await openModeMenu();
	assert.match(await page.locator("#write-mode-scope").textContent(), /等你批准的 1 个请求会按新权限重新判断/);
	// 菜单打开时档位芯片用强调色描边（与主按钮底色同为强调色）。
	const chip = await page.evaluate(() => ({
		border: getComputedStyle(document.querySelector("#write-mode-open")).borderTopColor,
		accent: getComputedStyle(document.querySelector("#write-allow")).backgroundColor,
	}));
	assert.equal(chip.border, chip.accent);
	await picker.locator('[data-write-mode="full"]').click();
	await page.locator("#write-mode-confirm").waitFor();
	await page.screenshot({ path: join(evidence, "权限菜单-确认完全访问.png") });
	await page.locator("#write-mode-confirm-full").click();
	await picker.waitFor({ state: "hidden" });
	await page.getByText("已切换到「完全访问」，从下一个操作起生效。", { exact: true }).waitFor();
	await until(async () => (await lastReply()).status === "succeeded", "完全访问后命令运行");
	assert.match((await lastReply()).text, /v\d+\./);
	assert.equal(await page.locator("#write-mode-open").getAttribute("data-mode"), "full");
	record("运行中切到完全访问需菜单内确认，等待中的命令随即运行");

	// 五、切到请求批准：工作区内编辑的规则说明随范围变化；再切只读，等待中的命令按只读拒绝。
	picker = await openModeMenu();
	await picker.locator('[data-write-mode="ask"]').click();
	await picker.waitFor({ state: "hidden" });
	approval = await pending("编辑一次");
	assert.equal(approval.remember, "workspace");
	const ruleText = () => page.locator("#write-approval-rule-text").textContent();
	await page.locator('input[name="approval-scope"][value="session"]').check();
	assert.equal(await ruleText(), "本会话内，工作区内的文件改动自动允许；关闭会话后失效。");
	await page.locator('input[name="approval-scope"][value="always"]').check();
	assert.equal(await ruleText(), "此工作区内，文件改动自动允许；保存到「设置 → 权限规则」，可随时删除。");
	await page.locator("#write-deny").click();
	await until(async () => (await lastReply()).status !== "running", "拒绝编辑后结束");
	assert.equal(await readFile(join(workspace, "notes.txt"), "utf8"), original);
	approval = await pending("查看版本");
	picker = await openModeMenu();
	await picker.locator('[data-write-mode="read"]').click();
	await picker.waitFor({ state: "hidden" });
	await until(async () => (await lastReply()).status !== "running", "只读后命令结束");
	assert.match((await lastReply()).text, /只读/);
	assert.equal((await state()).approval, undefined);
	picker = await openModeMenu();
	await picker.locator('[data-write-mode="auto"]').click();
	await picker.waitFor({ state: "hidden" });
	record("运行中切到只读，等待中的命令按只读拒绝");

	// 六、撤销：卡片内确认写明删除与还原的数量，恢复副本在资料目录，工作区不留 .flower-撤销-*。
	await send("编辑并新建");
	assert.equal(await readFile(join(workspace, "notes.txt"), "utf8"), "标题\r\n新内容\r\n结尾\r\n");
	const card = page.locator(".turn-changes").last();
	await card.locator("summary").click();
	await card.locator(".turn-changes-file", { hasText: "新建说明.txt" }).waitFor();
	await card.getByRole("button", { name: "撤销本轮文件…" }).click();
	assert.equal(
		await card.locator(".turn-changes-question").textContent(),
		"撤销本轮的文件变更？将删除 1 个新建的文件，还原 1 个修改过的文件；之后又被修改的文件会保留，撤销前的内容会存入恢复位置。",
	);
	await page.screenshot({ path: join(evidence, "撤销-卡片内确认.png") });
	await card.locator(".turn-changes-confirm").getByRole("button", { name: "撤销变更", exact: true }).click();
	const bar = card.locator(".turn-changes-recovery-bar");
	await bar.waitFor();
	const location = (await bar.locator(".turn-changes-recovery-text").textContent()).replace("撤销前的内容保存在 ", "");
	assert.equal(location.toLowerCase().startsWith(join(profile, "local-workbench", "撤销恢复").toLowerCase()), true);
	assert.equal(await readFile(join(workspace, "notes.txt"), "utf8"), original);
	const entries = await readdir(workspace);
	assert(!entries.includes("新建说明.txt"), "新建的文件已移走");
	assert.deepEqual(
		entries.filter((name) => name.startsWith(".flower-撤销-")),
		[],
	);
	assert.equal(await readFile(join(location, "notes.txt"), "utf8"), "标题\r\n新内容\r\n结尾\r\n");
	assert.equal(await readFile(join(location, "新建说明.txt"), "utf8"), "新建的文件\n");
	await bar.getByRole("button", { name: "打开恢复位置" }).click();
	await until(async () => (await qa()).opened.at(-1) === location, "打开恢复位置");
	await bar.getByRole("button", { name: "复制路径" }).click();
	await until(async () => (await app.evaluate(({ clipboard }) => clipboard.readText())) === location, "复制恢复路径");
	assert.deepEqual((await qa()).boxes, []);
	await page.screenshot({ path: join(evidence, "撤销-恢复位置.png") });
	record("卡片内确认撤销，恢复副本在资料目录，可打开与复制", location);

	// 七、归档：提示带「撤销」；列表底部「已归档（N）」进入已归档视图，可返回。
	const row = page.locator("#sessions .managed-row").first();
	await row.click({ button: "right" });
	await page.locator("#sidebar-options").getByRole("menuitem", { name: "归档", exact: true }).click();
	const toast = page.locator(".toast", { hasText: "已归档「" });
	await toast.waitFor();
	await toast.getByRole("button", { name: "撤销" }).click();
	await until(async () => !(await state()).sessions.find(({ id }) => id === session).archived, "撤销归档");
	await row.click({ button: "right" });
	await page.locator("#sidebar-options").getByRole("menuitem", { name: "归档", exact: true }).click();
	const entry = page.locator("#archived-entry");
	await entry.waitFor();
	assert.equal(await entry.textContent(), "已归档（1）");
	await entry.click();
	await page.locator("#archived-head").waitFor();
	await page.locator("#sessions .managed-row .session-archived").waitFor();
	await page.screenshot({ path: join(evidence, "已归档视图.png") });
	await page.locator("#archived-back").click();
	await entry.waitFor();
	assert(await page.locator("#archived-head").isHidden());
	record("归档提示可撤销，列表底部已归档入口可进入与返回");

	await writeFile(join(evidence, "墨刻会话区验收.json"), JSON.stringify({ results }, null, "\t"));
	console.log("全部通过");
} catch (error) {
	console.error(error);
	process.exitCode = 1;
	await page?.screenshot({ path: join(evidence, "失败现场.png") }).catch(() => {});
	await writeFile(join(evidence, "失败.json"), JSON.stringify({ results }, null, "\t")).catch(() => {});
} finally {
	clearTimeout(watchdog);
	await within(app?.close() ?? Promise.resolve(), "关闭应用").catch(() => app?.process().kill());
	await fixture.close();
}
