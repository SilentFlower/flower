import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { access, mkdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";
import { chooseFolder } from "./workspace-chip.mjs";

// 受信扩展的会话接口验收：扩展补记的问答马上出现在打开的对话里，标「语音」并写出通话时长，输入框里没发的字与附件都还在；
// 扩展派的活不用等做完就看得到提问；忙时补记不列在排队栏、派的活列出来并标「语音」；扩展代用户批准后审批卡收起。
// 全程没有页面错误。结束时删除放进候选包的扩展，不影响同一候选包的其他验收。
// 用法：verify-extension-sessions-windows.mjs <EXE> <新证据目录> <Playwright>
const [exeArg, evidenceArg, toolingArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-extension-sessions-windows.mjs <EXE> <新证据目录> <Playwright>",
);
const executablePath = resolve(exeArg);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "profile");
const store = join(profile, "local-workbench");
const workspace = join(evidence, "周报资料");
const shipped = join(dirname(executablePath), "resources", "extensions");
const require = createRequire(join(resolve(toolingArg), "package.json"));
const { _electron: electron } = require("playwright");

// 候选包里原本就有扩展目录时不动它（可能是企业包），免得结束时误删。
await assert.rejects(access(shipped), { code: "ENOENT" }, `${shipped} 已存在，请换一个开源候选包`);
await mkdir(evidence);
await mkdir(workspace);
await mkdir(store, { recursive: true });
await writeFile(join(workspace, "README.md"), "# 周报资料\n");

const textOf = (message) =>
	typeof message?.content === "string"
		? message.content
		: (message?.content ?? []).map((part) => part.text ?? "").join("");
let release;
let model;
let app;
let page;
const by = (id) => page.locator(`#${id}`);
const errors = [];
// 看门狗直接退出进程，finally 不会执行：先同步删掉放进候选包的扩展。
const watchdog = globalThis.setTimeout(
	() => {
		console.error("会话接口验收超时，看门狗结束进程");
		app?.process().kill();
		rmSync(shipped, { recursive: true, force: true });
		process.exit(2);
	},
	3 * 60 * 1000,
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
/** 调扩展的 api.sessions。@param {string} name 方法 @param {unknown[]} args 参数 @returns {Promise<unknown>} 结果 */
const talk = (name, ...args) =>
	page.evaluate(
		([method, rest]) => window.flower.extensions.invoke("talk", "sessions", [method, ...rest]),
		[name, args],
	);
/** 对话里看得见的各轮：分隔线、标记与提问。@returns {Promise<string[]>} 各轮 */
const turns = () =>
	page.evaluate(() =>
		[...document.querySelectorAll("#timeline .task")].map((node) =>
			[".call-divider", ".user-message-voice", ".user-message-text"]
				.map((selector) => node.querySelector(selector))
				.filter((found) => found?.checkVisibility())
				.map((found) => found.textContent)
				.join("|"),
		),
	);

try {
	await mkdir(join(shipped, "talk"), { recursive: true });
	await writeFile(
		join(shipped, "talk", "flower-plugin.json"),
		JSON.stringify({ id: "talk", name: "通话", version: "1.0.0", flower: "1.18", main: "main.mjs" }),
	);
	await writeFile(
		join(shipped, "talk", "main.mjs"),
		'export function activate(api) { api.ipc.handle("sessions", (name, ...args) => api.sessions[name](...args)); }',
	);
	model = await startMockModel({
		titleReply: () => ({ text: "通话" }),
		async attachmentReply(messages) {
			const last = messages.at(-1);
			if (last.role === "tool") return { text: "命令做完了。" };
			const prompt = textOf(messages.findLast(({ role }) => role === "user"));
			if (prompt.includes("慢慢"))
				await new Promise((done) => {
					release = done;
				});
			if (prompt.includes("跑命令"))
				return { toolCall: { name: "run_command", args: { command: "node -e \"console.log('口头批准')\"" } } };
			return { text: `做完了：${prompt.split("\n")[0]}` };
		},
	});
	await writeFile(join(store, "model.json"), JSON.stringify({ baseUrl: model.baseUrl, modelId: model.modelId }));
	app = await electron.launch({
		executablePath,
		chromiumSandbox: true,
		timeout: 30_000,
		args: [`--user-data-dir=${profile}`, "--force-device-scale-factor=1"],
	});
	page = await app.firstWindow();
	page.setDefaultTimeout(15000);
	page.on("pageerror", (error) => errors.push(error.message));
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1320, 860));
	await until(() => by("prompt").isVisible(), "首页");
	await page.evaluate(() => window.flowerTheme.save({ ...window.flowerTheme.saved, mode: "light" }));
	await app.evaluate(({ dialog }, target) => {
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
	}, workspace);
	await chooseFolder(page);

	// 空白新对话里第一句就是闲聊：马上出现，输入框里没发的字与附件都还在。
	const session = await talk("current");
	await page.evaluate((id) => window.flower.pasteText(id, "还没发出去的附件"), session);
	await by("prompt").fill("还没发出去的字");
	const call = "call-1";
	const from = Date.now() - 200_000;
	await talk("record", session, {
		input: "今天星期几？",
		text: "星期五。",
		startedAt: from,
		endedAt: from + 6000,
		call,
	});
	await until(async () => (await turns()).length === 1, "补记马上出现");
	assert.deepEqual(await turns(), ["语音通话 6 秒|语音|今天星期几？"]);
	assert.equal(await by("prompt").inputValue(), "还没发出去的字");
	const drafts = await page.evaluate(() =>
		window.flower.state().then(({ selected, sessions }) => sessions.find(({ id }) => id === selected).attachments),
	);
	assert.equal(drafts.length, 1, "没发的附件还在");
	await talk("record", session, {
		input: "那离月底还有几天？",
		text: "还有三十天。",
		startedAt: from + 180_000,
		endedAt: from + 192_000,
		call,
	});
	await until(async () => (await turns())[0].startsWith("语音通话 3 分 12 秒"), "通话时长随后说的变长");
	assert.equal((await turns())[1], "语音|那离月底还有几天？");
	await shot("recorded");

	// 派的活：还在做就看得到提问；忙时补记不列出来，再派的一件列在排队栏并标「语音」。
	await talk("send", session, "慢慢整理周报", { call, said: "帮我整理周报" });
	await until(async () => (await turns())[2] === "语音|慢慢整理周报", "正在做时就显示提问");
	await talk("record", session, {
		input: "在忙吗？",
		text: "在整理。",
		startedAt: from + 195_000,
		endedAt: from + 197_000,
		call,
	});
	await talk("send", session, "再查一下销量", { call, said: "查销量" });
	await until(async () => (await page.locator(".queue-item").count()) === 1, "排队栏只有派的活");
	assert.match(await page.locator(".queue-item").innerText(), /语音/);
	assert.match(await page.locator(".queue-item").innerText(), /再查一下销量/);
	assert.equal(await page.locator(".queue-item").getByText("插话", { exact: true }).isVisible(), false, "不能插话");
	await shot("queued");
	await until(() => release, "模型已收到");
	release();
	await until(async () => (await turns()).length === 5, "都落进对话");
	assert.deepEqual((await turns()).slice(3), ["语音|在忙吗？", "语音|再查一下销量"]);
	await until(async () => (await page.locator('#timeline .task[data-status="succeeded"]').count()) === 5, "都做完");

	// 扩展代用户批准：卡片收起，命令照跑。
	await talk("send", session, "跑命令", { call, said: "跑一下" });
	await by("write-approval").waitFor();
	const card = await talk("pending", session);
	assert.equal(card.kind, "approval");
	await shot("approval");
	assert.equal(await talk("decide", card.id, "once"), true);
	await by("write-approval").waitFor({ state: "hidden" });
	await until(async () => /命令做完了/.test(await page.locator("#timeline .task").last().innerText()), "批准后继续");
	await page.evaluate(() => window.flowerTheme.save({ ...window.flowerTheme.saved, mode: "dark" }));
	await shot("dark");
	assert.deepEqual(errors, []);
	console.log("会话接口验收通过");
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
