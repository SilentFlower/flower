import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";
import { chooseFolder } from "./workspace-chip.mjs";

// 零件替换验收（界面开放二期第 1 步）：开发中的测试插件把输入区换成自己的文本框（带字数）、发送键换成文字、回复正文按原文显示。
// 核对：Flower 的输入框看不见但仍是文字来源，聚焦时转给插件编辑器；「@」补全工作区文件并变成附件、「/」菜单随光标移出移回关上再打开；
// 组字期间回车不发送；粘贴长文本变成附件；回车发送、运行中发送键写「停止」、有字时写「发送」、Ctrl + 回车进入排队；↑ 召回上一条；
// 回复正文按原文显示（不渲染 Markdown），输出中与完成后各看一次；切换会话后编辑器显示该会话的草稿；
// 停用插件后输入框、发送键与回复正文都回到 Flower 自带的。全程没有页面错误与页面安全策略报错。浅色、深色各截替换后的界面。
// 用法：verify-plugin-parts-windows.mjs <EXE> <新证据目录> <Playwright>
const [exeArg, evidenceArg, toolingArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-plugin-parts-windows.mjs <EXE> <新证据目录> <Playwright>",
);
const executablePath = resolve(exeArg);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "profile");
const store = join(profile, "local-workbench");
const workspace = join(evidence, "项目资料");
const folder = join(evidence, "插件", "qa-parts");
const require = createRequire(join(resolve(toolingArg), "package.json"));
const { _electron: electron } = require("playwright");

await mkdir(evidence);
await mkdir(workspace);
await mkdir(store, { recursive: true });
await mkdir(folder, { recursive: true });
await writeFile(join(workspace, "README.md"), "# 项目资料\n");
await writeFile(
	join(folder, "flower-plugin.json"),
	JSON.stringify({
		id: "qa-parts",
		name: "零件替换",
		version: "1.0.0",
		flower: "1.0",
		renderer: "ui.mjs",
		styles: ["ui.css"],
	}),
);
// 与示例插件 hello 的「自己的输入区与发送键」「纯文字回复」同一写法。
await writeFile(
	join(folder, "ui.mjs"),
	`export function activate(ctx) {
	const { element } = ctx.components;
	ctx.composer.replace({
		part: "input",
		mount(el, api) {
			const editor = element("textarea", "qa-parts-editor");
			editor.rows = 2;
			editor.setAttribute("aria-label", "任务");
			const count = element("span", "qa-parts-count");
			const sync = () => {
				api.sync(editor.value, editor.selectionStart);
				count.textContent = editor.value.length + " 字";
			};
			editor.addEventListener("input", sync);
			editor.addEventListener("keyup", sync);
			editor.addEventListener("pointerup", sync);
			editor.addEventListener("keydown", (event) => {
				if (api.key(event)) event.preventDefault();
			});
			el.append(editor, count);
			return {
				update({ text, caret, placeholder, disabled, maxLength }) {
					if (editor.value !== text) {
						editor.value = text;
						editor.setSelectionRange(caret, caret);
					}
					editor.placeholder = placeholder;
					editor.disabled = disabled;
					editor.maxLength = maxLength;
					count.textContent = text.length + " 字";
				},
				focus: () => editor.focus(),
			};
		},
	});
	ctx.composer.replace({
		part: "send",
		mount(el) {
			const label = element("span", "qa-parts-send", "发送");
			el.append(label);
			return {
				update({ state }) {
					label.textContent = { stop: "停止", queue: "排队" }[state] ?? "发送";
				},
			};
		},
	});
	ctx.messages.replace({
		part: "body",
		mount(el) {
			const text = element("p", "qa-parts-plain");
			el.append(text);
			return {
				update(state) {
					text.textContent = state.text;
					text.dataset.done = String(state.done);
				},
			};
		},
	});
}
`,
);
await writeFile(
	join(folder, "ui.css"),
	[
		".qa-parts-editor { width: 100%; min-height: 48px; padding: 7px 6px; border: 0; outline: none; background: transparent; color: var(--ink); font: var(--text-l) / 20px var(--body); }",
		".qa-parts-count { justify-self: end; color: var(--muted); font-size: var(--text-s); }",
		".qa-parts-send { padding-inline: 4px; font-size: var(--text-s); font-weight: 600; }",
		'[data-part="send-button"][data-part-replaced] { width: auto; padding-inline: 8px; }',
		".qa-parts-plain { margin: 0; white-space: pre-wrap; }",
	].join("\n"),
);
// 第一条消息先输出一段 Markdown 原文、停 3 秒再结束（运行中再发一条应进入排队），之后的立即回复。
const model = await startMockModel({
	titleReply: () => ({ text: "整理资料" }),
	attachmentReply: () => ({ text: "收到。" }),
	faults: [{ silenceMs: 3000, text: "**正在处理**" }],
});
await writeFile(
	join(store, "model.json"),
	JSON.stringify({
		version: 2,
		activeId: "local",
		services: [
			{ id: "local", name: "本机模型", baseUrl: model.baseUrl, modelId: model.modelId, models: [{ id: model.modelId }] },
		],
	}),
);

let app;
let page;
const by = (id) => page.locator(`#${id}`);
const editor = () => page.locator(".qa-parts-editor");
const errors = [];
const blocked = [];
const watchdog = globalThis.setTimeout(
	() => {
		console.error("零件替换验收超时，看门狗结束进程");
		app?.process().kill();
		process.exit(2);
	},
	8 * 60 * 1000,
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
const pick = (path) =>
	app.evaluate(({ dialog }, target) => {
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
	}, path);
async function openPlugins() {
	if (!(await page.locator("#sidebar-settings").isVisible())) await by("theme-open").click();
	await page.locator('#sidebar-settings [data-setting="plugins"]').click();
	await until(() => by("plugins-install").isVisible(), "插件页");
}
async function backToWorkbench() {
	await page.locator(".management-back:visible").first().click();
	await until(() => page.locator("#composer").isVisible(), "回到工作台");
}
const sendLabel = () => page.locator("#send .qa-parts-send").textContent();
const replies = () => page.locator('#timeline [data-part="message"][data-role="assistant"]').count();
const listVisible = () => by("mention-list").isVisible();

try {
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
	const builtinField = await page.evaluate(() =>
		[...document.querySelector(".composer-field").children].map((node) => node.id || node.tagName),
	);

	// 加载测试插件：输入区、发送键换成插件的实现。
	await openPlugins();
	await pick(folder);
	await by("plugins-develop").click();
	await by("confirm-apply").click();
	await until(
		() => page.locator('[data-plugin="qa-parts"] .settings-row-hint').filter({ hasText: "开发中 · 已启用。" }).count(),
		"加载测试插件",
	);
	await backToWorkbench();
	await until(() => editor().isVisible(), "插件编辑器");
	// Flower 的输入框留着 1×1 的布局框（要能接收焦点），Playwright 仍算它可见；按计算样式核对看不见、点不到。
	assert.deepEqual(
		await by("prompt").evaluate((node) => {
			const style = getComputedStyle(node);
			return { opacity: style.opacity, pointer: style.pointerEvents, width: node.getBoundingClientRect().width };
		}),
		{ opacity: "0", pointer: "none", width: 1 },
		"Flower 的输入框看不见",
	);
	assert.equal(await by("prompt").getAttribute("tabindex"), "-1");
	assert.equal(await sendLabel(), "发送");
	assert.equal(await by("send").getAttribute("data-part-replaced"), "send");

	// 选工作区，再看 Flower 聚焦输入框时转给插件编辑器。
	await pick(workspace);
	await chooseFolder(page);
	await until(async () => (await by("workspace-label").textContent()) === "项目资料", "选好工作区");
	await by("prompt").focus();
	assert.equal(await page.evaluate(() => document.activeElement?.className), "qa-parts-editor");
	await shot("parts-light");
	await page.evaluate(() => window.flowerTheme.save({ ...window.flowerTheme.saved, mode: "dark" }));
	await shot("parts-dark");
	await page.evaluate(() => window.flowerTheme.save({ ...window.flowerTheme.saved, mode: "light" }));

	// 「@」补全工作区文件：方向键与回车由 Flower 处理，选中的文件成为附件，查询文字从编辑器里删掉。
	await editor().click();
	await page.keyboard.type("@READ");
	await by("mention-list").locator(".mention-option").filter({ hasText: "README.md" }).waitFor();
	await page.keyboard.press("Enter");
	await by("attachment").getByText("README.md").waitFor();
	await until(async () => (await editor().inputValue()) === "", "查询文字删掉");
	assert.equal(await by("prompt").inputValue(), "");

	// 「/」菜单跟着光标：移到开头关上，移回末尾再打开。
	await page.keyboard.type("/pla");
	await by("mention-list").locator(".mention-option").filter({ hasText: "/plan" }).waitFor();
	await page.keyboard.press("Home");
	await until(async () => !(await listVisible()), "光标移出查询后列表关上");
	await page.keyboard.press("End");
	await until(listVisible, "光标移回后列表再打开");
	await page.keyboard.press("Escape");
	await editor().fill("");

	// 组字期间回车不发送（组字事件由内核转到 Flower 的输入框）。
	await editor().fill("组字中的文字");
	await editor().evaluate((node) => node.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
	await page.keyboard.press("Enter");
	await editor().evaluate((node) => node.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));
	await setTimeout(500);
	assert.equal(await replies(), 0, "组字期间的回车没有发送");
	await editor().fill("");

	// 粘贴长文本：从插件编辑器冒泡到输入框，照常变成附件。
	const lines = Array.from({ length: 25 }, (_, index) => `第 ${index + 1} 行资料${"，补充说明".repeat(100)}`);
	await editor().evaluate((node, text) => {
		const data = new DataTransfer();
		data.setData("text/plain", text);
		node.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
	}, lines.join("\r\n"));
	await by("attachment").getByText("粘贴的文本（25 行）.txt").waitFor();

	// 回车发送；运行中发送键写「停止」，有字时写「发送」（直接插话），Ctrl + 回车进入排队。
	await editor().fill("整理一下资料");
	await until(() => by("send").isEnabled(), "可以发送");
	await editor().press("Enter");
	await until(async () => (await sendLabel()) === "停止", "运行中发送键写「停止」");
	// 回复正文按原文显示：输出中是未完成的原文，没有渲染出的加粗。
	const body = page.locator('#timeline [data-part="message-body"]').first();
	await until(async () => (await body.locator(".qa-parts-plain").textContent()) === "**正在处理**", "输出中的原文");
	assert.equal(await body.locator(".qa-parts-plain").getAttribute("data-done"), "false");
	assert.equal(await body.locator("strong").count(), 0);
	await shot("parts-streaming");
	await editor().fill("再补一句");
	await until(async () => (await sendLabel()) === "发送", "有字时发送键写「发送」");
	await editor().press("Control+Enter");
	await until(() => by("queue").isVisible(), "排队");
	await until(async () => (await replies()) >= 2, "排队的一条也发出", 30000);
	await until(async () => (await sendLabel()) === "发送", "运行结束", 30000);
	await until(
		async () => (await body.locator(".qa-parts-plain").getAttribute("data-done")) === "true",
		"完成后正文标为完成",
	);
	assert.match(await body.locator(".qa-parts-plain").textContent(), /^\*\*正在处理\*\*静默之后的内容。/);
	await shot("parts-done");

	// ↑ 召回上一条。
	await editor().click();
	await page.keyboard.press("ArrowUp");
	await until(async () => (await editor().inputValue()) === "再补一句", "召回上一条");
	await page.keyboard.press("Escape");
	await until(async () => (await editor().inputValue()) === "", "Esc 恢复空草稿");

	// 切换会话：编辑器显示各自会话的草稿。
	await editor().fill("留在这个会话的草稿");
	await by("new-session").click();
	await until(async () => (await editor().inputValue()) !== "留在这个会话的草稿", "新会话的输入框");
	await page.locator(".session-row").filter({ hasText: "整理资料" }).first().click();
	await until(async () => (await editor().inputValue()) === "留在这个会话的草稿", "回到原会话看到它的草稿");
	assert.equal(await by("prompt").inputValue(), "留在这个会话的草稿");
	await editor().fill("");

	// 停用：输入区、发送键与回复正文回到 Flower 自带的。
	await openPlugins();
	const swap = page.locator('[data-plugin="qa-parts"] [role="switch"]');
	await swap.click();
	await until(async () => (await swap.getAttribute("aria-checked")) === "false", "停用");
	await backToWorkbench();
	await until(
		() => by("prompt").evaluate((node) => getComputedStyle(node).opacity === "1" && node.offsetWidth > 1),
		"Flower 的输入框回来",
	);
	assert.deepEqual(
		await page.evaluate(() =>
			[...document.querySelector(".composer-field").children].map((node) => node.id || node.tagName),
		),
		builtinField,
	);
	assert.equal(await by("prompt").getAttribute("tabindex"), null);
	assert.equal(await page.locator(".part-replacement").count(), 0);
	assert.equal(await by("send").locator("svg").isVisible(), true);
	await until(async () => (await body.locator("strong").count()) === 1, "正文按 Markdown 画回");
	await shot("parts-restored");

	assert.deepEqual(errors, []);
	assert.deepEqual(blocked, [], "页面安全策略没有拦下任何加载");
	console.log("零件替换验收通过");
} catch (error) {
	console.error(error);
	await page?.screenshot({ path: join(evidence, "failure.png") }).catch(() => {});
	process.exitCode = 1;
} finally {
	const closed = await Promise.race([app?.close().then(() => true), setTimeout(10000, false)]).catch(() => false);
	if (app && !closed) app.process().kill();
	await model.close();
	globalThis.clearTimeout(watchdog);
}
