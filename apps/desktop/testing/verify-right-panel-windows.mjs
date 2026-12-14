import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { clickSend } from "./workspace-chip.mjs";

const [exeArg, evidenceArg, toolingArg, gitArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-right-panel-windows.mjs <EXE> <新证据目录> <Playwright> [Git EXE]",
);
const executablePath = resolve(exeArg);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "profile");
const project = join(evidence, "项目资料");
const multiple = join(evidence, "多个仓库");
// 假的编辑器安装目录：打开方式按 LOCALAPPDATA 检测 VS Code，启动由主进程替身记录参数而不真正运行。
const fakeLocal = join(evidence, "本机程序");
const fakeCode = join(fakeLocal, "Programs", "Microsoft VS Code", "Code.exe");
const gitExecutable = gitArg ? resolve(gitArg) : "git";
const gitEnv = { ...process.env };
if (gitArg) {
	const key = Object.keys(gitEnv).find((name) => name.toUpperCase() === "PATH") ?? "Path";
	gitEnv[key] = [dirname(gitExecutable), gitEnv[key]].filter(Boolean).join(";");
}
const git = (root, ...args) =>
	execFileSync(gitExecutable, ["-c", "protocol.file.allow=always", "-C", root, ...args], {
		env: gitEnv,
		encoding: "utf8",
		windowsHide: true,
	});
const require = createRequire(join(resolve(toolingArg), "package.json"));
const { _electron: electron } = require("playwright");

let releaseLong;
const longGate = new Promise((done) => {
	releaseLong = done;
});
// 浏览器的本机网页先挂起，用来观察加载中的进度线。
let releaseSlow;
const slowGate = new Promise((done) => {
	releaseSlow = done;
});
const server = createServer(async (req, res) => {
	try {
		if (req.method === "GET" && req.url === "/slow-page") {
			await slowGate;
			res
				.writeHead(200, { "content-type": "text/html; charset=utf-8" })
				.end("<!doctype html><title>慢网页</title><p>慢网页</p>");
			return;
		}
		if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
			res.writeHead(404).end();
			return;
		}
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		const content = input.messages.findLast(({ role }) => role === "user").content;
		const prompt = typeof content === "string" ? content : content.map((part) => part.text ?? "").join("");
		const system = JSON.stringify(input.messages[0]?.content ?? "");
		res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
		const say = (text) => {
			for (const delta of [{ role: "assistant", content: text }, {}])
				res.write(
					`data: ${JSON.stringify({
						id: "flower-panel-qa",
						object: "chat.completion.chunk",
						created: 1790000000,
						model: input.model,
						choices: [{ index: 0, delta, finish_reason: delta.content ? null : "stop" }],
					})}\n\n`,
				);
			res.end("data: [DONE]\n\n");
		};
		if (system.includes("生成会话标题")) return say(prompt.match(/<user_message>\n([^\n]+)/)?.[1].trim() ?? "会话");
		if (prompt.startsWith("长任务")) await longGate;
		say(`回答：${prompt.slice(0, 20)}`);
	} catch {
		res.destroy();
	}
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;

async function write(root, files) {
	for (const [name, content] of Object.entries(files)) {
		await mkdir(dirname(join(root, name)), { recursive: true });
		await writeFile(join(root, name), content);
	}
}
async function repository(root, files) {
	await mkdir(root, { recursive: true });
	git(root, "init", "-qb", "main");
	for (const [key, value] of [
		["user.name", "Flower QA"],
		["user.email", "flower-qa@example.invalid"],
		["core.hooksPath", "/dev/null"],
		["commit.gpgSign", "false"],
		["core.autocrlf", "false"],
	])
		git(root, "config", key, value);
	await write(root, files);
	git(root, "add", "-A");
	git(root, "commit", "-qm", "初始");
}

// 工作区：Git 仓库，含子模块、未登记的独立仓库、上游领先落后，以及树形与 Monaco 用的文件。
await mkdir(evidence);
const longScript = `${Array.from({ length: 4000 }, (_, index) => `const value${index} = ${index}; // 第 ${index + 1} 行`).join("\n")}\n// 结尾标记\n`;
await repository(join(evidence, "库"), { "core.txt": "a\n" });
git(evidence, "init", "-q", "--bare", "-b", "main", "origin.git");
await repository(project, {
	"数据/原始/订单明细.csv": "日期,金额\n12/01,1280\n",
	"数据/费用.csv": "日期,类别,金额\n12/01,差旅,1280\n12/02,办公,463\n",
	"周报/十二月/第一周.md": "# 第一周\n",
	"周报/项目周报.md": "# 项目周报\n\n| 项目 | 状态 |\n| --- | --- |\n| 需求确认 | 已完成 |\n",
	"交付/第二轮/客户反馈/汇总表.csv": "客户,意见\n甲,通过\n",
	"旧/草稿.txt": "旧版草稿\n",
	"样式.css": ".report {\n  display: grid;\n}\n",
	"report.js": "export function summarize(rows) {\n  return rows.length; // 汇总\n}\n",
	"长文件.js": longScript,
	"超大.js": `// 超过 1 MiB\n${"x".repeat(1100 * 1024)}\n`,
	"启动.ps1": "Write-Output 1\n",
});
git(project, "remote", "add", "origin", join(evidence, "origin.git"));
git(project, "push", "-q", "origin", "main");
git(project, "branch", "-q", "--set-upstream-to=origin/main");
git(project, "submodule", "add", "-q", "../库", "libs/core");
git(project, "commit", "-qm", "子模块");
git(project, "push", "-q", "origin", "main");
git(evidence, "clone", "-q", join(evidence, "origin.git"), "他人");
await writeFile(join(evidence, "他人", "远端.txt"), "他人提交\n");
git(join(evidence, "他人"), "-c", "user.name=QA", "-c", "user.email=qa@example.invalid", "add", "远端.txt");
git(join(evidence, "他人"), "-c", "user.name=QA", "-c", "user.email=qa@example.invalid", "commit", "-qm", "远端");
git(join(evidence, "他人"), "push", "-q", "origin", "main");
git(project, "fetch", "-q");
await writeFile(join(project, "本地.txt"), "本地提交\n");
git(project, "add", "本地.txt");
git(project, "commit", "-qm", "本地");
await write(join(project, "libs", "core"), { "core.txt": "a\nb\n" });
git(
	join(project, "libs", "core"),
	"-c",
	"user.name=QA",
	"-c",
	"user.email=qa@example.invalid",
	"commit",
	"-qam",
	"子模块新提交",
);
await repository(join(project, "tools", "scripts"), { "run.sh": "echo\n" });
await write(join(project, "tools", "scripts"), { "同步.ps1": "Write-Output 同步\n" });
await write(project, {
	"数据/费用.csv": "日期,类别,金额\n12/01,差旅,1280\n12/02,办公,436\n",
	"交付/第二轮/客户反馈/汇总表.csv": "客户,意见\n甲,通过\n乙,补充\n",
	"会议纪要.md": "# 会议纪要\n",
	"周报/项目周报.md": "# 项目周报\n\n本周完成客户访谈。\n\n| 项目 | 状态 |\n| --- | --- |\n| 需求确认 | 已完成 |\n",
});
git(project, "add", "周报/项目周报.md");
await rm(join(project, "旧", "草稿.txt"));
await repository(join(multiple, "甲"), { "a.txt": "a\n", "深色.js": "export const 深色标记 = 1;\n" });
await repository(join(multiple, "分组", "乙"), { "b.txt": "b\n" });
await mkdir(dirname(fakeCode), { recursive: true });
await copyFile(process.execPath, fakeCode);

let app;
let page;
const by = (id) => page.locator(`#${id}`);
const state = () => page.evaluate(() => window.flower.state());
const qa = () => app.evaluate(() => globalThis.panelQA);
const shot = (name) => page.screenshot({ path: join(evidence, `${name}.png`) });
const results = [];
const step = (name) => {
	results.push(name);
	console.log(`步骤：${name}`);
};
const watchdog = globalThis.setTimeout(
	() => {
		console.error("验收超时，看门狗结束进程");
		process.exit(2);
	},
	12 * 60 * 1000,
);

async function until(check, description, timeout = 20000) {
	const end = Date.now() + timeout;
	let last;
	do {
		try {
			const value = await check();
			if (value) return value;
		} catch (error) {
			last = error;
		}
		await setTimeout(120);
	} while (Date.now() < end);
	throw new Error(`等待超时：${description}${last ? `（${last.message}）` : ""}`);
}

/** 启动候选包并安装主进程替身：选目录、确认框、编辑器启动、系统打开与原生菜单都只记录。 */
async function boot() {
	app = await electron.launch({
		executablePath,
		chromiumSandbox: true,
		timeout: 30_000,
		args: [`--user-data-dir=${profile}`, "--force-device-scale-factor=1"],
		env: { ...gitEnv, LOCALAPPDATA: fakeLocal },
	});
	page = await app.firstWindow();
	page.setDefaultTimeout(15000);
	page.on("pageerror", (error) => console.error(`页面错误：${error.message}`));
	await app.evaluate(
		({ app, dialog, shell, Menu }, { expected, code }) => {
			if (!app.isPackaged || app.getPath("userData").toLowerCase() !== expected.toLowerCase())
				throw new Error("候选程序或隔离资料目录不匹配");
			const qa = { folder: undefined, boxes: [], launches: [], opened: [], revealed: [], menus: [] };
			globalThis.panelQA = qa;
			dialog.showOpenDialog = async () => {
				const folder = qa.folder;
				qa.folder = undefined;
				return folder ? { canceled: false, filePaths: [folder] } : { canceled: true, filePaths: [] };
			};
			dialog.showMessageBox = async (_window, options) => {
				qa.boxes.push({ message: options.message, detail: options.detail });
				return { response: 0 };
			};
			shell.openPath = async (path) => {
				qa.opened.push(path);
				return "";
			};
			shell.showItemInFolder = (path) => qa.revealed.push(path);
			Menu.buildFromTemplate = (items) => {
				qa.menus.push(
					items.map((item) =>
						item.type === "separator" ? "—" : `${item.label}${item.enabled === false ? "（停用）" : ""}`,
					),
				);
				return { popup: ({ callback }) => callback?.() };
			};
			// 只替换假编辑器的启动，其余子进程照常。
			const processes = process.getBuiltinModule("node:child_process");
			const original = processes.spawn;
			const { EventEmitter } = process.getBuiltinModule("node:events");
			processes.spawn = (command, args, options) => {
				if (command.toLowerCase() !== code.toLowerCase()) return original(command, args, options);
				qa.launches.push({ command, args, env: Object.keys(options.env ?? {}).filter((key) => /^ELECTRON_/i.test(key)) });
				const child = new EventEmitter();
				child.unref = () => {};
				queueMicrotask(() => child.emit("spawn"));
				return child;
			};
			process.getBuiltinModule("node:module").syncBuiltinESMExports();
		},
		{ expected: profile, code: fakeCode },
	);
	// 记录主文档的 CSP 拦截，Monaco 的放宽只应发生在独立内嵌页里。
	await page.evaluate(() => {
		window.panelViolations = [];
		document.addEventListener("securitypolicyviolation", (event) =>
			window.panelViolations.push(`${event.violatedDirective} ${event.blockedURI}`),
		);
	});
	await page.waitForFunction(() => !document.querySelector("#new-session").disabled);
}

const pickFolder = (path) =>
	app.evaluate((_electron, folder) => {
		globalThis.panelQA.folder = folder;
	}, path);
const viewer = () => page.frames().find((frame) => frame.url().includes("code-viewer.html"));
const row = (path) => page.locator(`#panel-content .panel-file-row[data-path="${path}"]`);
const pressed = (id) => by(id).getAttribute("aria-pressed");
async function tab(id) {
	if (!(await by("workspace-panel").isVisible())) await by("workspace-panel-toggle").click();
	await by(id).click();
	await until(async () => (await pressed(id)) === "true", `切到 ${id}`);
}
async function editorInfo() {
	return viewer().evaluate(() => {
		const editor = window.monaco.editor.getEditors().find((item) => item.getContainerDomNode().closest("#code"));
		const model = editor?.getModel();
		return {
			language: model?.getLanguageId(),
			lines: model?.getLineCount(),
			end: model?.getValue().slice(-12),
			wrap: editor?.getOption(window.monaco.editor.EditorOption.wordWrap),
			numbers: document.querySelectorAll("#code .line-numbers").length,
			background: getComputedStyle(document.querySelector("#code .monaco-editor-background")).backgroundColor,
		};
	});
}
async function openFile(path) {
	await row(path).click();
	await until(async () => (await by("panel-location").innerText()).includes(path.split("/").pop()), `预览 ${path}`);
}

try {
	await boot();
	await by("theme-open").click();
	await by("service-name").fill("本地验收模型");
	await by("base-url").fill(baseUrl);
	await by("model-id").fill("panel-local");
	await by("save-settings").click();
	await by("model-overview").waitFor();
	await by("settings-close-dialog").click();
	await pickFolder(project);
	await by("prompt").fill("整理本周项目资料");
	await clickSend(page);
	await until(async () => (await state()).sessions.some((item) => item.title === "整理本周项目资料"), "首条会话");
	await by("workspace-panel-toggle").click();
	await by("workspace-panel").waitFor();

	step("一、页签常驻，没有「+」菜单，选中加粗并带强调色短线");
	assert.equal(await page.locator("#panel-more-tools, #panel-tool-menu, #panel-current-tool").count(), 0);
	const tabs = ["panel-files", "panel-git", "panel-terminal", "panel-browser", "panel-tasks"];
	for (const id of tabs) assert(await by(id).isVisible(), id);
	const tabStyle = await by("panel-files").evaluate((node) => ({
		weight: getComputedStyle(node).fontWeight,
		bar: getComputedStyle(node, "::after").backgroundColor,
		accent: getComputedStyle(document.documentElement).getPropertyValue("--accent").trim(),
	}));
	assert.equal(tabStyle.weight, "600");
	assert.notEqual(tabStyle.bar, "rgba(0, 0, 0, 0)");
	const radius = await by("panel-refresh").evaluate((node) => getComputedStyle(node).borderTopLeftRadius);
	assert.equal(radius, "6px");
	// 拖到最窄（320px）时页签只留图标，仍有名称。
	await by("workspace-panel-resize").focus();
	await page.keyboard.press("Home");
	await until(
		async () => (await by("workspace-panel").evaluate((node) => node.getBoundingClientRect().width)) < 400,
		"最窄面板",
	);
	const narrowTabs = await page.evaluate(
		(ids) =>
			ids.map((id) => {
				const node = document.getElementById(id);
				return {
					label: node.getAttribute("aria-label"),
					text: getComputedStyle(node.querySelector("span")).display,
					icon: getComputedStyle(node.querySelector("svg")).display,
				};
			}),
		tabs,
	);
	assert(
		narrowTabs.every(({ label, text, icon }) => label && text === "none" && icon !== "none"),
		JSON.stringify(narrowTabs),
	);
	await shot("窄面板页签");
	await page.keyboard.press("End");

	step("二、文件树：原地展开、预览后返回不变、键盘、全部折叠、单色图标");
	await row("数据").waitFor();
	assert.equal(await row("数据").getAttribute("aria-expanded"), "false");
	await row("数据").click();
	await row("数据/原始").click();
	await row("数据/原始/订单明细.csv").waitFor();
	await row("周报").click();
	await row("周报/项目周报.md").waitFor();
	const icons = await page.evaluate(() => {
		const color = (path) =>
			getComputedStyle(
				document.querySelector(`#panel-content .panel-file-row[data-path="${path}"] > .icon:not(.panel-twisty)`),
			).color;
		return {
			table: color("数据/费用.csv"),
			code: color("report.js"),
			muted: getComputedStyle(document.querySelector("#panel-status")).color,
		};
	});
	assert.equal(icons.table, icons.code, "文件类型图标为单色");
	await by("workspace-panel-view").evaluate((node) => {
		node.scrollTop = 40;
	});
	const scrolled = await by("workspace-panel-view").evaluate((node) => node.scrollTop);
	await openFile("周报/项目周报.md");
	const markdownBorder = await page
		.locator("#panel-content > .markdown-reply")
		.evaluate((node) => getComputedStyle(node).borderTopWidth);
	assert.equal(markdownBorder, "0px", "文档预览不套外框");
	await by("panel-up").click();
	await row("周报/项目周报.md").waitFor();
	assert.equal(await row("数据/原始").getAttribute("aria-expanded"), "true");
	assert.equal(await by("workspace-panel-view").evaluate((node) => node.scrollTop), scrolled);
	assert.equal(await page.evaluate(() => document.activeElement?.dataset.path), "周报/项目周报.md");
	await shot("文件树");
	await row("数据").focus();
	await page.keyboard.press("ArrowLeft");
	await until(async () => (await row("数据").getAttribute("aria-expanded")) === "false", "← 折叠");
	await page.keyboard.press("ArrowRight");
	await until(async () => (await row("数据").getAttribute("aria-expanded")) === "true", "→ 展开");
	await page.keyboard.press("ArrowRight");
	assert.equal(await page.evaluate(() => document.activeElement?.dataset.path), "数据/原始");
	await page.keyboard.press("ArrowLeft");
	await page.keyboard.press("ArrowLeft");
	assert.equal(await page.evaluate(() => document.activeElement?.dataset.path), "数据");
	await by("panel-collapse-tree").click();
	assert.equal(await page.locator('#panel-content [aria-expanded="true"]').count(), 0);
	// 切到逐级浏览后重启，仍是逐级浏览；再切回树形继续后面的步骤。
	await by("panel-file-view").click();
	await until(async () => (await by("panel-file-view").getAttribute("aria-label")) === "改为树形浏览", "切到逐级浏览");
	await app.close();
	await boot();
	await page.locator(".session-row").filter({ hasText: "整理本周项目资料" }).first().click();
	await tab("panel-files");
	await until(
		async () => (await by("panel-file-view").getAttribute("aria-label")) === "改为树形浏览",
		"重启后仍是逐级浏览",
	);
	assert.equal(await row("数据").getAttribute("aria-label"), "进入目录：数据");
	assert.equal(await row("数据").getAttribute("aria-expanded"), null, "逐级浏览的目录行不可原地展开");
	await shot("重启后逐级浏览");
	await by("panel-file-view").click();
	await until(async () => (await row("数据").getAttribute("aria-expanded")) === "false", "切回树形浏览");

	step("三、Monaco 只读查看：行号、语言、中文查找、换行、墨色底，主文档无 CSP 拦截");
	await openFile("report.js");
	await until(async () => viewer() && (await editorInfo()).language === "javascript", "Monaco 加载 report.js");
	const info = await editorInfo();
	assert(info.numbers > 0);
	assert.equal(info.background, "rgb(28, 30, 35)");
	await page.frameLocator(".panel-code-frame").locator("#code .view-lines").click();
	await page.keyboard.press("Control+f");
	const find = page.frameLocator(".panel-code-frame").locator(".find-widget textarea, .find-widget input").first();
	await find.waitFor();
	assert.equal(await find.getAttribute("placeholder"), "查找");
	await shot("Monaco查找");
	await page.keyboard.press("Escape");
	await by("panel-wrap").click();
	await until(async () => (await editorInfo()).wrap === "on", "自动换行");
	await by("panel-up").click();
	await openFile("长文件.js");
	await until(async () => (await editorInfo()).end?.endsWith("// 结尾标记\n"), "64 KiB 以上的文件显示到结尾");
	assert.equal(await by("panel-status").isVisible(), false);
	await by("panel-up").click();
	await openFile("超大.js");
	await until(
		async () => (await by("panel-status").innerText()).includes("仅预览文件开头的 1 MiB。"),
		"超过 1 MiB 的提示",
	);
	assert(await by("panel-status").getByRole("button", { name: "用编辑器打开" }).isVisible());
	assert.deepEqual(await page.evaluate(() => window.panelViolations), [], "主工作台没有新的 CSP 拦截");

	step("四、打开方式：检测到的编辑器、默认程序、资源管理器、复制路径，带行号打开并记住");
	await by("panel-up").click();
	await openFile("report.js");
	await by("panel-open-with-more").click();
	const items = await page.locator("#panel-open-with-menu button").allInnerTexts();
	assert.deepEqual(
		items.map((text) => text.trim()),
		["VS Code", "默认程序", "在资源管理器中显示", "复制路径"],
	);
	await page.locator('#panel-open-with-menu [data-open^="editor:"]').click();
	await until(async () => (await qa()).launches.length === 1, "VS Code 启动");
	const launch = (await qa()).launches[0];
	assert.equal(launch.args[0], "--goto");
	assert.match(launch.args[1], /report\.js:\d+$/);
	assert.deepEqual(launch.env, [], "启动编辑器不带 ELECTRON_ 环境变量");
	assert.equal((await by("panel-open-with-label").innerText()).trim(), "VS Code");
	await by("panel-up").click();
	await by("panel-open-with").click();
	await until(async () => (await qa()).launches.length === 2, "打开工作区文件夹");
	assert.equal((await qa()).launches[1].args[0].toLowerCase(), project.toLowerCase());
	await openFile("启动.ps1");
	await by("panel-open-with-more").click();
	assert(await page.locator('#panel-open-with-menu [data-open="default"]').isDisabled());
	await page.keyboard.press("Escape");
	await by("panel-open-with-more").click();
	await page.locator('#panel-open-with-menu [data-action="reveal"]').click();
	await until(async () => (await qa()).revealed.length === 1, "在资源管理器中显示");
	await by("panel-up").click();
	await row("启动.ps1").click({ button: "right" });
	await until(async () => (await qa()).menus.length, "文件行右键菜单");
	// 文件页的文件行另有新建、重命名与删除（12-11 文件面板增强）。
	assert.deepEqual((await qa()).menus.at(-1), [
		"用 VS Code 打开",
		"用默认程序打开（停用）",
		"—",
		"在资源管理器中显示",
		"复制路径",
		"—",
		"新建文件",
		"新建文件夹",
		"重命名",
		"删除",
	]);

	step("五、Git：状态文字、路径一行、悬停暂存、页顶提交、领先落后、Monaco 差异");
	await tab("panel-git");
	await page.locator(".git-row").first().waitFor();
	assert.equal((await page.locator(".git-sync-counts").innerText()).trim(), "领先 1 · 落后 1");
	assert.match(await page.locator(".git-sync-counts").getAttribute("title"), /origin\/main/);
	const feedbackRow = page.locator('.git-row[title="交付/第二轮/客户反馈/汇总表.csv"]');
	assert.equal(await feedbackRow.locator(".git-dir").innerText(), "交付/第二轮/客户反馈/");
	assert.equal(await feedbackRow.locator(".git-name").innerText(), "汇总表.csv");
	assert.equal(await feedbackRow.locator(".git-state").innerText(), "修改");
	assert.equal(await page.locator('.git-row[title="会议纪要.md"] .git-state').innerText(), "新增");
	assert.equal(await page.locator('.git-row[title="旧/草稿.txt"] .git-state').innerText(), "删除");
	assert.equal(
		await page.locator(".git-row:not(.git-repo-row)").filter({ hasText: /^\?$/ }).count(),
		0,
		"没有无名的「?」行",
	);
	const stage = page.locator('.git-operation-row:has(.git-row[title="会议纪要.md"]) .git-stage');
	assert.equal(await stage.evaluate((node) => getComputedStyle(node).opacity), "0");
	await page.locator('.git-row[title="会议纪要.md"]').hover();
	await until(async () => (await stage.evaluate((node) => getComputedStyle(node).opacity)) === "1", "悬停出现暂存");
	await shot("Git列表");
	await stage.click();
	await until(async () => (await page.locator("#git-commit-status").innerText()).includes("2 个文件"), "暂存后提交说明");
	await by("git-commit-message").fill("更新周报与会议纪要");
	await by("git-commit-message").press("Control+Enter");
	await until(async () => (await by("panel-status").innerText()).includes("已提交"), "页顶提交");
	const box = (await qa()).boxes.at(-1);
	assert.match(box.detail, /^仓库：项目资料/);
	assert.equal(git(project, "log", "-1", "--format=%s").trim(), "更新周报与会议纪要");
	assert(await by("git-commit").isDisabled(), "无已暂存文件时提交停用");
	await page.locator('.git-row[title="数据/费用.csv"]').click();
	await until(
		async () =>
			viewer() &&
			(await viewer().evaluate(() => Boolean(document.querySelector("#diff:not([hidden]) .monaco-diff-editor")))),
		"Monaco 差异",
	);
	await setTimeout(600);
	const header = await page.evaluate(() => {
		const [name, label] = document.querySelectorAll("#panel-location > *");
		return label.getBoundingClientRect().left - name.getBoundingClientRect().right;
	});
	assert(header < 20, `差异标题的「工作区更改」紧跟文件名：间距 ${header}`);
	await shot("Git差异");
	// 放大面板后切换左右对照，原文一侧出现。
	await by("workspace-panel-expand").click();
	await by("panel-diff-layout").click();
	await until(
		async () =>
			viewer().evaluate(
				() => (document.querySelector("#diff .editor.original")?.getBoundingClientRect().width ?? 0) > 100,
			),
		"左右对照",
	);
	await shot("Git差异-左右对照");
	await by("workspace-panel-expand").click();
	await by("panel-up").click();

	step("六、子模块与独立仓库：列出、切换、暂存与提交只改该仓库");
	const repoRows = page.locator(".git-repo-row");
	await until(async () => (await repoRows.count()) === 2, "子模块与其他仓库");
	assert.match(await repoRows.nth(0).innerText(), /libs\/core[\s\S]*子模块[\s\S]*有新提交/);
	assert.match(await repoRows.nth(1).innerText(), /tools\/scripts[\s\S]*独立仓库[\s\S]*1 项变更/);
	await repoRows.nth(1).click();
	await until(async () => (await page.locator("#git-repo strong").innerText()) === "tools/scripts", "切到独立仓库");
	await page.locator('.git-row[title="同步.ps1"]').hover();
	await page.locator('.git-operation-row:has(.git-row[title="同步.ps1"]) .git-stage').click();
	await until(async () => !(await by("git-commit").isDisabled()), "独立仓库暂存");
	await by("git-commit-message").fill("加入同步脚本");
	await by("git-commit").click();
	await until(async () => (await by("panel-status").innerText()).includes("已提交"), "独立仓库提交");
	assert.match((await qa()).boxes.at(-1).detail, /^仓库：tools\/scripts/);
	assert.equal(git(join(project, "tools", "scripts"), "log", "-1", "--format=%s").trim(), "加入同步脚本");
	assert.equal(git(project, "log", "-1", "--format=%s").trim(), "更新周报与会议纪要");
	await by("git-repo").click();
	assert.equal(await page.locator("#git-repo-menu [data-repo]").count(), 3);
	await page.locator('#git-repo-menu [data-repo=""]').click();
	await until(async () => (await page.locator("#git-repo strong").innerText()) === "项目资料", "回到工作区仓库");

	step("七、终端：切页签、收起右栏都保留进程与输出，墨色底与 JetBrains Mono，换会话关闭");
	await tab("panel-terminal");
	await until(async () => (await page.locator(".native-terminal-state").innerText()) === "运行中", "终端运行中");
	const terminal = page.frameLocator("#native-terminal-frame");
	const lines = () => terminal.locator(".xterm-rows").innerText();
	await terminal.locator(".xterm-helper-textarea").focus();
	await page.keyboard.type("1..6 | % { Write-Output ('FLOWER-TICK-' + $_); Start-Sleep -Milliseconds 700 }");
	await page.keyboard.press("Enter");
	await until(async () => (await lines()).includes("FLOWER-TICK-1"), "命令开始输出");
	await tab("panel-files");
	await setTimeout(2500);
	await tab("panel-terminal");
	await until(async () => (await lines()).includes("FLOWER-TICK-6"), "切回后命令仍在运行、输出连续");
	for (let tick = 1; tick <= 6; tick++) assert((await lines()).includes(`FLOWER-TICK-${tick}`), `第 ${tick} 行输出`);
	await by("workspace-panel-close").click();
	await by("workspace-panel-toggle").click();
	await tab("panel-terminal");
	assert((await lines()).includes("FLOWER-TICK-6"), "收起再打开右栏后终端仍在");
	const terminalStyle = await page.frame({ url: /native-terminal\.html/ }).evaluate(() => ({
		background: getComputedStyle(document.body).backgroundColor,
		font: getComputedStyle(document.querySelector(".xterm-rows")).fontFamily,
		fonts: document.fonts.check('13px "JetBrains Mono"'),
	}));
	assert.equal(terminalStyle.background, "rgb(28, 30, 35)");
	assert.match(terminalStyle.font, /JetBrains Mono/);
	assert(terminalStyle.fonts);
	assert(await by("native-terminal-interrupt").isVisible());
	assert(await by("native-terminal-close").isVisible());
	assert(!(await by("native-terminal-start").isVisible()));
	// 终端下方没有黑边：视口透明，最下方露出的是墨色底。
	const bottom = await page.frame({ url: /native-terminal\.html/ }).evaluate(() => ({
		viewport: getComputedStyle(document.querySelector(".xterm-viewport")).backgroundColor,
		body: getComputedStyle(document.body).backgroundColor,
	}));
	assert.equal(bottom.viewport, "rgba(0, 0, 0, 0)", "终端视口透明");
	await shot("终端");
	await writeFile(join(evidence, "终端底部.json"), JSON.stringify(bottom, null, 2));

	step("八、浏览器：没有「打开」，回车打开，错误居中，加载中有进度线");
	await tab("panel-browser");
	assert.equal(await by("native-browser-go").count(), 0);
	assert.equal((await page.locator(".native-browser-empty strong").innerText()).trim(), "输入网址后按回车打开");
	await by("native-browser-address").fill("file:///D:/Flower-Forbidden.txt");
	await by("native-browser-address").press("Enter");
	await until(
		async () => (await page.locator(".native-browser-empty strong").innerText()) === "无法打开这个地址",
		"错误居中",
	);
	await shot("浏览器错误");
	const loading = () => page.locator(".native-browser-progress").getAttribute("data-loading");
	await by("native-browser-address").fill(`http://127.0.0.1:${server.address().port}/slow-page`);
	await by("native-browser-address").press("Enter");
	await until(async () => (await loading()) === "true", "加载中显示进度线");
	// 系统关闭动效时进度线为静止整条，只断言线已画出。
	assert.equal(
		await page.evaluate(() => getComputedStyle(document.querySelector(".native-browser-progress"), "::before").content),
		'""',
		"进度线已显示",
	);
	releaseSlow();
	await until(async () => (await loading()) === "false", "加载完成后进度线收起");

	step("九、任务：进行中与已结束分组、状态位、悬停停止");
	await by("prompt").fill("长任务：汇总三家报价");
	await clickSend(page);
	await tab("panel-tasks");
	const running = page.locator('.background-row:has(.background-indicator[data-indicator="running"])').first();
	await running.waitFor();
	assert.equal(
		await page
			.locator(".background-group")
			.first()
			.innerText()
			.then((text) => text.replace(/\d+$/, "").trim()),
		"进行中",
	);
	assert.equal(await running.locator(".background-indicator").getAttribute("data-indicator"), "running");
	assert.match(await running.locator(".background-name").innerText(), /^长任务：汇总三家报价/);
	await running.hover();
	await until(
		async () => (await running.locator(".background-cancel").evaluate((node) => getComputedStyle(node).opacity)) === "1",
		"悬停出现取消",
	);
	await shot("任务");
	releaseLong();
	await until(
		async () => (await page.locator('.background-indicator[data-indicator="running"]').count()) === 0,
		"长任务结束",
	);
	assert.equal(await page.locator(".background-heading").count(), 0);

	step("十、侧边追问：页头只有「⋯」，菜单两项");
	const session = (await state()).selected;
	await page.evaluate((id) => window.flower.openSideChat(id), session);
	await by("panel-side").waitFor();
	await by("panel-side").click();
	await by("side-chat-more").waitFor();
	await by("side-chat-more").click();
	assert.deepEqual(
		(await page.locator("#side-chat-menu button").allInnerTexts()).map((text) => text.trim()),
		["重新开始", "关闭并删除"],
	);
	await page.keyboard.press("Escape");

	step("十一、非仓库工作区直接列出下面的仓库；换会话关闭终端");
	await by("new-session").click();
	await pickFolder(multiple);
	await by("workspace").click();
	await by("workspace-menu").getByRole("menuitem", { name: "选择其他文件夹…", exact: true }).click();
	await until(async () => (await state()).draft?.path.toLowerCase() === multiple.toLowerCase(), "换到多个仓库");
	await by("prompt").fill("看看这几个仓库");
	await clickSend(page);
	await until(async () => (await state()).sessions.some((item) => item.title === "看看这几个仓库"), "第二个会话");
	await tab("panel-git");
	await until(async () => (await page.locator("#git-repo strong").innerText()) === "甲", "非仓库工作区自动选第一个仓库");
	await by("git-repo").click();
	assert.deepEqual(
		await page.locator("#git-repo-menu [data-repo]").evaluateAll((nodes) => nodes.map((node) => node.dataset.repo)),
		["甲", "分组/乙"],
	);
	await page.keyboard.press("Escape");
	await tab("panel-terminal");
	await until(async () => (await page.locator(".native-terminal-state").innerText()) === "运行中", "新会话的终端");
	assert(!(await lines()).includes("FLOWER-TICK"), "换会话后是新终端");

	step("十二、深色主题与 660 宽窗口");
	await page.evaluate(() => window.flowerTheme.apply({ ...window.flowerTheme.saved, mode: "dark" }));
	await page.waitForFunction(() => document.documentElement.dataset.scheme === "dark");
	await tab("panel-files");
	await row("甲").click();
	await row("甲/a.txt").waitFor();
	await shot("文件-深色");
	await openFile("甲/深色.js");
	await until(async () => viewer() && (await editorInfo()).end?.includes("深色标记"), "Monaco 加载 深色.js");
	await until(async () => (await editorInfo()).background === "rgb(14, 15, 17)", "深色主题下 Monaco 为墨色底");
	await shot("Monaco-深色");
	await by("panel-up").click();
	await tab("panel-git");
	await page.locator("#git-repo").waitFor();
	await shot("Git-深色");
	await tab("panel-tasks");
	await shot("任务-深色");
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(660, 615));
	await page.waitForFunction(() => innerWidth === 660);
	assert(await page.evaluate(() => document.documentElement.scrollWidth === innerWidth), "660 宽无横向滚动");
	await shot("窄窗-深色");
	assert.deepEqual(await page.evaluate(() => window.panelViolations), [], "全程主工作台没有 CSP 拦截");

	await writeFile(
		join(evidence, "result.json"),
		JSON.stringify({ results, launches: (await qa()).launches, bottom }, null, 2),
	);
	console.log(`通过：${results.length} 步`);
} catch (error) {
	console.error(error);
	await page?.screenshot({ path: join(evidence, "失败现场.png") }).catch(() => {});
	process.exitCode = 1;
} finally {
	clearTimeout(watchdog);
	releaseLong();
	await app?.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.destroy()).catch(() => {});
	await app?.close().catch(() => {});
	server.close();
}
