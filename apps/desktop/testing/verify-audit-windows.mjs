import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { access, cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { startMockModel } from "./mock-model.mjs";
import { chooseFolder } from "./workspace-chip.mjs";

// 事件与裁决验收（企业扩展底座第 3a 步）：把审计演示扩展放进候选包 resources/extensions，在它的设置页填关键词：
// 命令含确认关键词时出审批卡，卡上「企业策略」一行写明理由、没有记住范围，切到完全访问也不放行，允许一次后照常运行；
// 含拒绝关键词时不出卡，回复里写明「企业策略拒绝」；勾选暂停模型调用后发消息，这一轮失败并写明企业理由；
// 模型写文件照常写成、「写入快照」列出这次写入（3b）；路径含拒绝关键词的右栏保存被拒、文件不生成；
// 设置页「最近的事件」列出轮次、工具、审批、命令、模型、读取与写入事件。全程没有页面错误与页面安全策略报错。结束时删除放进去的扩展。
// 用法：verify-audit-windows.mjs <EXE> <新证据目录> <Playwright> [plugin-kit 目录]
const [exeArg, evidenceArg, toolingArg, kitArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-audit-windows.mjs <EXE> <新证据目录> <Playwright> [plugin-kit 目录]",
);
const executablePath = resolve(exeArg);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "profile");
const workspace = join(evidence, "客户资料");
const shipped = join(dirname(executablePath), "resources", "extensions");
// 示例扩展取自 plugin-kit；验收机上 plugin-kit 与测试目录分开放时由第 4 个参数指定。
const example = kitArg
	? join(resolve(kitArg), "examples", "audit-demo")
	: fileURLToPath(new URL("../plugin-kit/examples/audit-demo/", import.meta.url));
const require = createRequire(join(resolve(toolingArg), "package.json"));
const { _electron: electron } = require("playwright");

// 候选包里原本就有扩展目录时不动它（可能是企业包），免得结束时误删。
await assert.rejects(access(shipped), { code: "ENOENT" }, `${shipped} 已存在，请换一个开源候选包`);
await mkdir(evidence);
await mkdir(workspace);
await writeFile(join(workspace, "README.md"), "# 客户名单\n");

const textOf = (message) =>
	typeof message?.content === "string"
		? message.content
		: (message?.content ?? []).map((part) => part.text ?? "").join("");
let model;
let app;
let page;
const by = (id) => page.locator(`#${id}`);
const errors = [];
const blocked = [];
// 看门狗直接退出进程，finally 不会执行：先同步删掉放进候选包的扩展，免得残留影响同一候选包的其他验收。
const watchdog = globalThis.setTimeout(
	() => {
		console.error("事件与裁决验收超时，看门狗结束进程");
		app?.process().kill();
		rmSync(shipped, { recursive: true, force: true });
		process.exit(2);
	},
	6 * 60 * 1000,
);

async function until(check, description, timeout = 15000) {
	const end = Date.now() + timeout;
	let last;
	do {
		try {
			last = await check();
			if (last) return last;
		} catch (error) {
			last = error;
		}
		await setTimeout(60);
	} while (Date.now() < end);
	throw new Error(`等待超时：${description}（最后一次：${last?.message ?? JSON.stringify(last)}）`);
}
const shot = async (name) => {
	await setTimeout(400);
	await page.screenshot({ path: join(evidence, `${name}.png`) });
	console.log(`截图：${name}`);
};
const selected = () => page.evaluate(() => window.flower.state().then((state) => state.selected));
const invoke = (name) => page.evaluate((name) => window.flower.extensions.invoke("audit-demo", name, []), name);
/** 打开一个设置栏目。@param {string} id 栏目 */
async function openSetting(id) {
	if (!(await page.locator("#sidebar-settings").isVisible())) await by("theme-open").click();
	await page.locator(`#sidebar-settings [data-setting="${id}"]`).click();
}
/** 关掉设置页回到对话。 */
async function closeSettings() {
	if (await page.locator("#management-page").isVisible()) await page.locator("#settings-close-dialog").click();
	await by("management-page").waitFor({ state: "hidden" });
}
/**
 * 在审计演示的设置页改规则并保存。
 * @param {{ask: string, deny: string, block: boolean}} rules 关键词（顿号分隔）与是否暂停模型调用
 */
async function saveRules({ ask, deny, block }) {
	await openSetting("audit-demo");
	await page.getByLabel("要人工确认的关键词").fill(ask);
	await page.getByLabel("直接拒绝的关键词").fill(deny);
	await page.getByLabel("暂停模型调用").setChecked(block);
	await page.getByRole("button", { name: "保存", exact: true }).click();
	// 以主进程里的规则为准：设置页的「已保存」可能是上一次留下的。
	await until(async () => (await invoke("rules")).blockModels === block, "规则已保存");
}
/**
 * 发一条消息并等它结束；出现审批卡时交给 choose。
 * @param {string} text 消息 @param {() => Promise<void>} [choose] 审批卡出现时的操作
 * @returns {Promise<{asked: boolean, row: object}>} 是否出过卡与这一轮的历史行
 */
async function send(text, choose) {
	const session = await selected();
	const before = (await page.evaluate((id) => window.flower.history(id).catch(() => []), session)).length;
	await by("prompt").fill(text);
	await until(() => by("send").isEnabled(), "可以发送");
	await by("prompt").press("Enter");
	let asked = false;
	const row = await until(
		async () => {
			if (!asked && (await by("write-approval").isVisible())) {
				asked = true;
				if (!choose) throw new Error("不应弹审批卡");
				await choose();
			}
			const rows = await page.evaluate((id) => window.flower.history(id), await selected());
			const last = rows.at(-1);
			return rows.length > before && last && !["queued", "running", "cancelling"].includes(last.status) ? last : undefined;
		},
		`回复：${text}`,
		60_000,
	);
	return { asked, row };
}

try {
	// 从第一次写入候选包起就在 try 里：任何一步失败，finally 都会删掉放进去的扩展。
	await cp(example, join(shipped, "audit-demo"), { recursive: true });
	model = await startMockModel({
		titleReply: () => ({ text: "审计" }),
		attachmentReply(messages) {
			const last = messages.at(-1);
			if (last.role === "tool") return { text: `结果：${textOf(last)}` };
			const prompt = textOf(messages.findLast(({ role }) => role === "user"));
			const command = /跑：(.+)$/.exec(prompt)?.[1];
			if (command) return { toolCall: { name: "run_command", args: { command } } };
			const write = /写：(\S+)｜(.+)/.exec(prompt);
			if (write) return { toolCall: { name: "write_file", args: { path: write[1], content: write[2] } } };
			const path = /读：(\S+)/.exec(prompt)?.[1];
			if (path) return { toolCall: { name: "read_text_file", args: { path } } };
			return { text: "好的。" };
		},
	});
	app = await electron.launch({
		executablePath,
		chromiumSandbox: true,
		timeout: 30_000,
		args: [`--user-data-dir=${profile}`, "--force-device-scale-factor=1"],
	});
	page = await app.firstWindow();
	page.setDefaultTimeout(15000);
	page.on("pageerror", (error) => errors.push(error.message));
	page.on("console", (message) => {
		if (message.type() === "error" && /Content Security Policy|Refused to/i.test(message.text()))
			blocked.push(message.text());
	});
	await app.evaluate(({ app, BrowserWindow }, expected) => {
		if (!app.isPackaged || app.getPath("userData").toLowerCase() !== expected.toLowerCase())
			throw new Error("候选程序或隔离资料目录不匹配");
		BrowserWindow.getAllWindows()[0].setContentSize(1320, 860);
	}, profile);
	await until(() => by("prompt").isVisible(), "首页");
	await page.evaluate(() => window.flowerTheme.save({ ...window.flowerTheme.saved, mode: "light" }));
	await page.evaluate(
		(baseUrl) => window.flower.saveModel({ serviceId: "", name: "回环夹具", baseUrl, modelId: "local-test", apiKey: "" }),
		model.baseUrl,
	);

	// 设置页：填确认与拒绝关键词。
	await saveRules({ ask: "导出", deny: "删除", block: false });
	await shot("01-audit-settings");
	await closeSettings();
	await app.evaluate(({ dialog }, target) => {
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
	}, workspace);
	await chooseFolder(page);

	// 要求确认：卡片写明企业策略理由、不给记住范围；切到完全访问也不放行；允许一次后照常运行。
	let result = await send("跑：echo 导出", async () => {
		assert.equal(await by("write-approval-title").innerText(), "允许运行命令？");
		const details = by("write-details");
		assert.match(await details.innerText(), /企业策略\s*包含「导出」的操作要人工确认/);
		assert.equal(await by("approval-scope").isVisible(), false, "企业要求确认时不给记住范围");
		assert.equal(await by("write-approval-rule-text").innerText(), "只允许这一次，下次同样询问。");
		await shot("02-forced-card");
		const session = await selected();
		await page.evaluate((id) => window.flower.setWriteMode(id, "full"), session);
		await setTimeout(500);
		assert.equal(await by("write-approval").isVisible(), true, "完全访问不放行企业要求确认的操作");
		await by("write-allow").click();
	});
	assert.equal(result.asked, true);
	assert.equal(result.row.status, "succeeded");
	assert.match(result.row.text, /结果：.*导出/s);
	await page.evaluate((id) => window.flower.setWriteMode(id, "auto"), await selected());

	// 企业拒绝：不出卡，理由交回模型。
	result = await send("跑：echo 删除");
	assert.equal(result.asked, false);
	assert.match(result.row.text, /企业策略拒绝：包含「删除」的操作不允许/);
	await shot("03-denied");

	// 读取工作区文件（file.read）。
	result = await send("读：README.md");
	assert.match(result.row.text, /客户名单/);

	// 写入：模型写文件照常写成，审计演示收下快照；路径含拒绝关键词的右栏保存被拒、文件不生成。
	result = await send("写：笔记.txt｜第一版");
	assert.equal(result.row.status, "succeeded");
	assert.equal(await readFile(join(workspace, "笔记.txt"), "utf8"), "第一版");
	await assert.rejects(
		page.evaluate(
			(id) => window.flower.saveWorkspaceFile(id, "删除清单.txt", { text: "x", hash: "", bom: "", force: true }),
			await selected(),
		),
		/不允许写入含「删除」的文件/,
	);
	await assert.rejects(access(join(workspace, "删除清单.txt")), { code: "ENOENT" });
	const note = join(workspace, "笔记.txt").toLowerCase();
	await until(
		async () =>
			(await invoke("snapshots")).some(
				({ path, size }) => path.toLowerCase() === note && size === Buffer.byteLength("第一版"),
			),
		"写入快照",
	);

	// 暂停模型调用：这一轮失败，失败说明写明企业理由。
	await saveRules({ ask: "导出", deny: "删除", block: true });
	await closeSettings();
	result = await send("你好");
	assert.equal(result.row.status, "failed");
	const failure = page.locator(".task").filter({ hasText: "你好" }).last().locator(".message-error");
	await until(
		async () => /企业策略拒绝了这次模型调用：演示：管理员暂停了模型调用/.test(await failure.textContent()),
		"失败说明写明企业理由",
	);
	await shot("04-model-blocked");
	await saveRules({ ask: "", deny: "", block: false });

	// 事件：扩展收到了每一种；设置页列出最近 20 条。
	const wanted = [
		"session.created",
		"turn.started",
		"turn.finished",
		"tool.called",
		"tool.finished",
		"approval.decided",
		"command.finished",
		"model.finished",
		"file.read",
		"file.written",
	];
	const events = await until(async () => {
		const recent = await invoke("events");
		return wanted.every((name) => recent.some(({ event }) => event === name)) && recent;
	}, "扩展收到每一种事件");
	const of = (name) => events.filter(({ event }) => event === name);
	assert.ok(of("approval.decided").some(({ by, decision }) => by === "user" && decision === "allow"));
	assert.ok(of("approval.decided").some(({ by, decision }) => by === "hook" && decision === "deny"));
	assert.ok(of("command.finished").some(({ command, exitCode }) => command === "echo 导出" && exitCode === 0));
	assert.ok(
		of("file.read").some(
			({ source, path }) => source === "agent" && path.toLowerCase() === join(workspace, "README.md").toLowerCase(),
		),
	);
	assert.ok(of("model.finished").some(({ ok, error }) => !ok && /企业策略拒绝了这次模型调用/.test(error ?? "")));
	await page.getByRole("button", { name: "刷新", exact: true }).click();
	await until(async () => /turn\.finished/.test(await page.locator(".audit-demo-events").innerText()), "设置页列出事件");
	await shot("05-events");
	await until(async () => /笔记\.txt/.test(await page.locator(".audit-demo-snapshots").innerText()), "设置页列出快照");
	await page.locator(".audit-demo-snapshots").scrollIntoViewIfNeeded();
	await shot("06-snapshots");

	assert.deepEqual(errors, []);
	assert.deepEqual(blocked, [], "页面安全策略没有拦下任何加载");
	console.log("事件与裁决验收通过");
} catch (error) {
	console.error(error);
	await page?.screenshot({ path: join(evidence, "failure.png") }).catch(() => {});
	process.exitCode = 1;
} finally {
	const closed = await Promise.race([app?.close().then(() => true), setTimeout(10000, false)]).catch(() => false);
	if (app && !closed) app.process().kill();
	await model?.close();
	await rm(shipped, { recursive: true, force: true });
	globalThis.clearTimeout(watchdog);
}
