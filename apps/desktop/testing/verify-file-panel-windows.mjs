import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";

// 文件面板增强的 Windows 实机验收：右栏文件页的编辑（编码与换行符、离开确认、冲突）、旧编码与大文件只读、
// 新建、改名、移到回收站、全文搜索、只读权限档下照常可用、深色与窄窗；可选第四个参数为 WSL 工作区，核对没有回收站时的永久删除。
const [productArg, evidenceArg, toolingArg, wslArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-file-panel-windows.mjs <正式 EXE> <新证据目录> <Playwright> [WSL 工作区 UNC 路径]",
);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "local-profile");
const workspace = join(evidence, "工作区");
const dialogLog = join(evidence, "dialogs.log");
const { _electron: electron } = createRequire(join(resolve(toolingArg), "package.json"))("playwright");

await mkdir(evidence);
const files = {
	"src/app.js": "const a = 1;\nconst b = 2;\n// 待办：拆分\n",
	"src/工具.js": "export const 工具 = true;\n",
	"crlf.txt": Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("第一行\r\n第二行\r\n")]),
	"wide.txt": Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("宽字符\n", "utf16le")]),
	"docs/计划.md": "# 计划\n\n待办事项\n",
	"data.csv": "名称,数量\n苹果,3\n",
	"gbk.txt": Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xc4, 0xda, 0xc8, 0xdd]), // 「中文内容」的 GBK 编码
	"big.txt": "大文件第一行\n".repeat(80_000),
	"notes.txt": "原文\n",
	"node_modules/pkg/index.js": "待办 in deps\n",
	".gitignore": "build/\n",
	"build/out.js": "// 待办 built\n",
	"图.png": Buffer.from(
		"89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4ea0000000049454e44ae426082",
		"hex",
	),
};
// 根目录多放一些文件，文件树超过一屏，核对失败说明仍在视野内。
for (let index = 1; index <= 40; index++) files[`填充-${String(index).padStart(2, "0")}.txt`] = `填充 ${index}\n`;
for (const [path, content] of Object.entries(files)) {
	await mkdir(join(workspace, ...path.split("/").slice(0, -1)), { recursive: true });
	await writeFile(join(workspace, ...path.split("/")), content);
}

/** 模型在「编辑文件」时把 notes.txt 的「原文」改成「模型改过」。 */
function reply(messages) {
	const text = (message) =>
		typeof message?.content === "string"
			? message.content
			: (message?.content ?? []).map((part) => part.text ?? "").join("");
	if (messages.at(-1).role === "tool") return { text: "已改好。" };
	if (text(messages.findLast(({ role }) => role === "user")).includes("编辑文件"))
		return {
			toolCall: { name: "edit_file", args: { path: "notes.txt", edits: [{ oldText: "原文", newText: "模型改过" }] } },
		};
	return { text: "好的。" };
}
// 标题用夹具缺省的「标题·<消息开头>」，两个会话在侧栏里可按消息区分。
const fixture = await startMockModel({ attachmentReply: reply });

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
const disk = (path, encoding = "utf8") => readFile(join(workspace, ...path.split("/")), encoding);
const row = (path) => page.locator(`#panel-content .panel-file-row[data-path="${path}"]`);
const viewer = () => page.frames().find((frame) => frame.url().includes("code-viewer.html"));
const dirty = () => by("panel-location").getAttribute("data-dirty");
const dialogs = async () =>
	(await readFile(dialogLog, "utf8").catch(() => ""))
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));

/** Monaco 当前模型的内容与是否可编辑。 */
const editor = () =>
	limit(
		viewer().evaluate(() => {
			// Monaco 首次加载完成前没有编辑器。
			if (!window.monaco) return {};
			const item = window.monaco.editor.getEditors().find((entry) => entry.getContainerDomNode().closest("#code"));
			return {
				value: item?.getModel()?.getValue(),
				readOnly: item?.getOption(window.monaco.editor.EditorOption.readOnly),
				line: item?.getPosition()?.lineNumber,
			};
		}),
		"读取编辑器",
	);
/** 在 Monaco 里把第一处 find 换成 replacement（模拟输入）。 */
const replaceInEditor = (find, replacement) =>
	limit(
		viewer().evaluate(
			([needle, text]) => {
				const item = window.monaco.editor.getEditors().find((entry) => entry.getContainerDomNode().closest("#code"));
				const [match] = item.getModel().findMatches(needle, false, false, true, null, false);
				item.executeEdits("qa", [{ range: match.range, text }]);
			},
			[find, replacement],
		),
		"编辑器输入",
	);
async function confirmDialog(button) {
	await by("confirm-dialog").waitFor();
	const text = await by("confirm-dialog").innerText();
	await by("confirm-dialog").getByRole("button", { name: button, exact: true }).click();
	await by("confirm-dialog").waitFor({ state: "hidden" });
	return text;
}
async function openFile(path) {
	// 切回「文件」页签时仍显示上次预览的文件，先回到文件树；文件树仍在读取时等它画好。
	const tree = by("panel-content").locator(".panel-tree");
	await until(async () => (await tree.count()) > 0 || (await by("panel-up").isVisible()), "文件页就绪");
	if (!(await tree.count())) await backToTree();
	if (!(await row(path).isVisible())) {
		const parts = path.split("/");
		for (let index = 1; index < parts.length; index++) {
			const folder = parts.slice(0, index).join("/");
			if ((await row(folder).getAttribute("aria-expanded")) !== "true") await row(folder).click();
		}
	}
	await row(path).click();
	await until(async () => (await by("panel-location").innerText()).includes(path.split("/").pop()), `预览 ${path}`);
}
async function startEditing() {
	await by("panel-edit").click();
	await until(async () => (await by("panel-edit").innerText()).includes("完成"), "进入编辑");
	await until(async () => viewer() && (await editor()).readOnly === false, "编辑器可编辑");
}
async function backToTree() {
	await by("panel-up").click();
	await by("panel-content").locator(".panel-tree").waitFor();
}
/** 元素是否在右栏可视范围内。 */
const inView = (id) =>
	evaluate((node) => {
		const box = document.getElementById(node).getBoundingClientRect();
		const view = document.getElementById("workspace-panel-view").getBoundingClientRect();
		return box.height > 0 && box.top >= view.top && box.bottom <= view.bottom;
	}, id);
async function noOverflow(label) {
	const [scroll, client] = await evaluate(() => {
		const element = document.getElementById("workspace-panel-view");
		return [element.scrollWidth, element.clientWidth];
	});
	assert(scroll <= client, `${label} 横向溢出 ${scroll} > ${client}`);
}

try {
	step("准备：启动候选包，配置回环模型，选择工作区并打开右栏");
	app = await electron.launch({
		executablePath: resolve(productArg),
		chromiumSandbox: true,
		timeout: 30000,
		args: [`--user-data-dir=${profile}`, "--force-device-scale-factor=1"],
	});
	page = await app.firstWindow();
	page.setDefaultTimeout(20_000);
	await app.evaluate(
		({ BrowserWindow, dialog, Menu }, [folder, log]) => {
			const fs = process.getBuiltinModule("node:fs");
			BrowserWindow.getAllWindows()[0].setContentSize(1282, 801);
			globalThis.panelQA = { folder, answer: 0, pick: "", menus: [] };
			dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [globalThis.panelQA.folder] });
			dialog.showMessageBox = async (_window, options) => {
				fs.appendFileSync(log, `${JSON.stringify({ message: options.message, detail: options.detail })}\n`);
				return { response: globalThis.panelQA.answer };
			};
			// 原生右键菜单无法在私有桌面点击：记录菜单项，并按 panelQA.pick 代为选择。
			const build = Menu.buildFromTemplate.bind(Menu);
			Menu.buildFromTemplate = (items) => {
				const menu = build(items);
				const labels = items.map((item) => item.label).filter(Boolean);
				if (!labels.includes("复制路径")) return menu;
				globalThis.panelQA.menus.push(labels);
				return {
					popup: ({ callback } = {}) => {
						const chosen = items.find((item) => item.label === globalThis.panelQA.pick);
						if (chosen) chosen.click();
						else callback?.();
					},
				};
			};
		},
		[workspace, dialogLog],
	);
	await page.waitForFunction(() => window.flower && document.querySelector("#prompt"));
	await page.locator("#new-session:not(:disabled)").waitFor();
	await evaluate(
		(baseUrl) => window.flower.saveModel({ serviceId: "", name: "本机回环", baseUrl, modelId: "local-test", apiKey: "" }),
		fixture.baseUrl,
	);
	const session = await evaluate(() => window.flower.chooseWorkspace());
	await until(async () => (await state()).selected === session, "选中工作区草稿");
	await evaluate((id) => window.flower.setWriteMode(id, "full"), session);
	await by("workspace-panel-toggle").click();
	await by("workspace-panel").waitFor();
	await row("src").waitFor();
	await shot("01-文件树");

	step("一、编辑：输入、Ctrl+S、编码与换行符保持，Markdown 与 CSV 编辑源文本");
	await openFile("src/app.js");
	assert(await by("panel-edit").isVisible(), "源码有「编辑」");
	await startEditing();
	await viewer().locator(".view-lines").click();
	await page.keyboard.press("Control+End");
	await page.keyboard.type("// 新增一行");
	await until(async () => (await dirty()) === "true", "未保存圆点");
	assert.equal(await by("panel-save").isDisabled(), false);
	assert.equal(await by("panel-open-with-group").isVisible(), false, "编辑中让出「打开方式」");
	assert.equal(await by("panel-reference").isVisible(), false, "编辑中让出「加入对话」");
	await shot("02-编辑中未保存");
	await page.keyboard.press("Control+S");
	await until(async () => (await dirty()) === "false", "保存后圆点消失");
	assert.equal(await disk("src/app.js"), `${files["src/app.js"]}// 新增一行`);
	await by("panel-edit").click();
	await until(async () => (await by("panel-edit").getAttribute("aria-label")) === "编辑", "退出编辑后为铅笔图标");
	assert(await by("panel-open-with-group").isVisible(), "退出编辑后恢复「打开方式」");
	await backToTree();

	await openFile("crlf.txt");
	await startEditing();
	await replaceInEditor("第二行", "第二行改");
	await until(async () => (await dirty()) === "true", "BOM 文件未保存");
	await by("panel-save").click();
	await until(async () => (await dirty()) === "false", "BOM 文件保存");
	assert.deepEqual(
		await disk("crlf.txt", null),
		Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("第一行\r\n第二行改\r\n")]),
	);
	await by("panel-edit").click();
	await backToTree();
	await openFile("wide.txt");
	await startEditing();
	await replaceInEditor("宽字符", "改过的宽字符");
	await by("panel-save").click();
	await until(async () => (await dirty()) === "false", "UTF-16 文件保存");
	assert.deepEqual(
		await disk("wide.txt", null),
		Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("改过的宽字符\n", "utf16le")]),
	);
	await by("panel-edit").click();
	await backToTree();

	await openFile("docs/计划.md");
	await by("panel-content").locator("article.markdown-reply").waitFor();
	await startEditing();
	assert.equal((await editor()).value, files["docs/计划.md"], "Markdown 编辑源文本");
	await replaceInEditor("待办事项", "待办事项\n\n新增的段落");
	await page.keyboard.press("Control+S");
	await until(async () => (await dirty()) === "false", "Markdown 保存");
	await by("panel-edit").click();
	await by("panel-content").locator("article.markdown-reply", { hasText: "新增的段落" }).waitFor();
	await backToTree();
	await openFile("data.csv");
	await by("panel-content").locator("table").waitFor();
	await startEditing();
	await replaceInEditor("苹果,3", "苹果,3\n香蕉,5");
	await by("panel-save").click();
	await until(async () => (await dirty()) === "false", "CSV 保存");
	await by("panel-edit").click();
	await by("panel-content").locator("td", { hasText: "香蕉" }).waitFor();
	await shot("03-CSV-保存后预览");
	results.push(
		"编辑：源码输入后出现未保存圆点，Ctrl+S 后消失且磁盘只多出输入的一行；UTF-8 BOM + CRLF、UTF-16LE 文件保存后编码与换行符不变；Markdown 与 CSV 编辑源文本，保存后预览为新内容",
	);

	step("二、离开确认：返回、换页签、收起右栏、换会话");
	await backToTree();
	await openFile("src/app.js");
	await startEditing();
	await replaceInEditor("const b = 2;", "const b = 20;");
	await until(async () => (await dirty()) === "true", "离开前未保存");
	await by("panel-up").click();
	const asked = await confirmDialog("取消");
	assert.match(asked, /保存修改？[\s\S]*「app\.js」有未保存的修改。/);
	assert.match(asked, /不保存/);
	assert.equal((await editor()).readOnly, false, "取消后仍在编辑");
	await shot("04-离开确认");
	await by("panel-git").click();
	await confirmDialog("不保存");
	await until(async () => (await by("panel-git").getAttribute("aria-pressed")) === "true", "不保存后到 Git 页");
	assert.equal(await disk("src/app.js"), `${files["src/app.js"]}// 新增一行`, "不保存时磁盘不变");
	await by("panel-files").click();
	await openFile("src/app.js");
	await startEditing();
	await replaceInEditor("const b = 2;", "const b = 22;");
	await until(async () => (await dirty()) === "true", "收起前未保存");
	await by("workspace-panel-close").click();
	await confirmDialog("保存");
	await by("workspace-panel").waitFor({ state: "hidden" });
	assert.match(await disk("src/app.js"), /const b = 22;/, "收起右栏前保存");
	// 换会话：两个会话各发一条消息，回到第一个会话编辑后在侧栏点第二个会话。
	const firstId = session;
	await evaluate((id) => window.flower.submit(id, "甲会话：整理文件"), firstId);
	const second = await evaluate(() => window.flower.chooseWorkspace());
	await evaluate((id) => window.flower.submit(id, "乙会话：另一件事"), second);
	await until(
		async () => (await page.locator(".session-row").filter({ hasText: "乙会话" }).count()) > 0,
		"侧栏出现乙会话",
	);
	await page.locator(".session-row").filter({ hasText: "甲会话" }).first().click();
	await until(async () => (await state()).selected === firstId, "回到第一个会话");
	await by("workspace-panel-toggle").click();
	await row("src").waitFor();
	await openFile("src/app.js");
	await startEditing();
	await replaceInEditor("const a = 1;", "const a = 11;");
	await until(async () => (await dirty()) === "true", "换会话前未保存");
	await page.locator(".session-row").filter({ hasText: "乙会话" }).first().click();
	await confirmDialog("取消");
	assert.equal((await state()).selected, firstId, "取消后留在原会话");
	await page.locator(".session-row").filter({ hasText: "乙会话" }).first().click();
	await confirmDialog("保存");
	await until(async () => (await state()).selected === second, "保存后切到乙会话");
	assert.match(await disk("src/app.js"), /const a = 11;/);
	// 退出应用：带上未保存的文件名，选「取消」不退出。
	await page.locator(".session-row").filter({ hasText: "甲会话" }).first().click();
	await until(async () => (await state()).selected === firstId, "再回到第一个会话");
	await row("src").waitFor();
	await openFile("src/app.js");
	await startEditing();
	await replaceInEditor("const a = 11;", "const a = 12;");
	await until(async () => (await dirty()) === "true", "退出前未保存");
	await app.evaluate(() => {
		globalThis.panelQA.answer = 1;
	});
	await app.evaluate(({ app: application }) => application.quit());
	const quitDialog = await until(async () => (await dialogs()).at(-1), "退出确认");
	assert.deepEqual(quitDialog, { message: "「app.js」有未保存的修改", detail: "关闭后修改会丢失。" });
	await until(async () => (await editor()).readOnly === false, "取消退出后仍在编辑");
	await by("panel-up").click();
	await confirmDialog("不保存");
	results.push(
		"离开确认：返回、换到 Git 页、收起右栏、在侧栏换会话都弹「保存修改？」（保存 / 不保存 / 取消），三种选择分别保存后离开、丢弃后离开、留在编辑；退出应用的确认框为「「app.js」有未保存的修改」",
	);

	step("三、冲突：模型 edit_file 改过、外部改动、文件被删除");
	await openFile("notes.txt");
	await startEditing();
	await replaceInEditor("原文", "我的修改");
	const turn = await evaluate((id) => window.flower.submit(id, "编辑文件"), firstId);
	await until(async () => (await disk("notes.txt")) === "模型改过\n", "模型改动 notes.txt", 600);
	await page.keyboard.press("Control+S");
	const conflict = await confirmDialog("取消");
	assert.match(conflict, /文件已在别处修改[\s\S]*覆盖[\s\S]*重新载入/);
	assert.equal(await dirty(), "true", "取消后保留编辑");
	await by("panel-save").click();
	await confirmDialog("重新载入");
	await until(async () => (await editor()).value === "模型改过\n", "重新载入模型的内容");
	assert.equal(await dirty(), "false");
	await replaceInEditor("模型改过", "我的第二次修改");
	await writeFile(join(workspace, "notes.txt"), "外部改动\n");
	await by("panel-save").click();
	await confirmDialog("覆盖");
	await until(async () => (await disk("notes.txt")) === "我的第二次修改\n", "覆盖外部改动");
	await replaceInEditor("我的第二次修改", "删除后重建");
	await rm(join(workspace, "notes.txt"));
	await by("panel-save").click();
	const missing = await confirmDialog("覆盖");
	assert.match(missing, /文件已被删除/);
	assert.doesNotMatch(missing, /重新载入/);
	await until(async () => (await disk("notes.txt").catch(() => "")) === "删除后重建\n", "重建被删除的文件");
	await shot("05-冲突后");
	await by("panel-edit").click();
	results.push(
		"冲突：编辑期间模型 edit_file 改了同一文件，保存时提示「文件已在别处修改」，「取消」保留编辑、「重新载入」显示模型的内容、外部改动后「覆盖」写入我的内容；文件被删除时提示「文件已被删除」（无「重新载入」），「覆盖」重建文件",
	);

	step("四、旧编码、大文件与图片只读");
	await backToTree();
	await openFile("gbk.txt");
	await by("panel-content").locator("pre", { hasText: "中文内容" }).waitFor();
	assert(await by("panel-edit").isDisabled(), "GBK 文件「编辑」停用");
	assert.match(await by("panel-edit").getAttribute("title"), /不是 UTF-8 编码/);
	assert.match(await by("panel-status").innerText(), /不是 UTF-8 编码/);
	await shot("06-GBK-只读");
	await backToTree();
	await openFile("big.txt");
	await until(async () => (await by("panel-status").innerText()).includes("仅预览文件开头的 1 MiB"), "大文件截断");
	assert(await by("panel-edit").isDisabled(), "大文件「编辑」停用");
	await backToTree();
	await openFile("图.png");
	await by("panel-content").locator("img").waitFor();
	assert.equal(await by("panel-edit").isVisible(), false, "图片没有「编辑」");
	await backToTree();
	results.push(
		"GBK 文件预览显示「中文内容」，「编辑」停用并说明不是 UTF-8 编码；超过 1 MiB 的文本只预览开头且不能编辑；图片没有「编辑」",
	);

	step("五、新建：工具条与右键菜单，名称校验，新文件直接编辑");
	await by("panel-new").click();
	await by("panel-new-file").click();
	const nameField = by("panel-content").locator(".panel-name-input");
	await nameField.fill("a:b.md");
	await nameField.press("Enter");
	await by("panel-content").locator(".panel-name-error", { hasText: "不能包含" }).waitFor();
	await shot("07-名称非法");
	await nameField.fill("新文件.md");
	await nameField.press("Enter");
	await until(async () => (await by("panel-edit").innerText()).includes("完成"), "新文件直接进入编辑");
	await viewer().locator(".view-lines").click();
	await page.keyboard.type("# 新文件");
	await page.keyboard.press("Control+S");
	await until(async () => (await dirty()) === "false", "新文件保存");
	assert.equal(await disk("新文件.md"), "# 新文件");
	assert.deepEqual(await evaluate((id) => window.flower.workspaceFiles(id, "新文件"), firstId), ["新文件.md"]);
	await by("panel-edit").click();
	await backToTree();
	await app.evaluate(() => {
		globalThis.panelQA.pick = "新建文件夹";
	});
	await row("src").click({ button: "right" });
	await nameField.waitFor();
	await nameField.fill("组件");
	await nameField.press("Enter");
	await row("src/组件").waitFor();
	const menuLabels = await app.evaluate(() => globalThis.panelQA.menus.at(-1));
	assert.deepEqual(menuLabels.slice(-4), ["新建文件", "新建文件夹", "重命名", "删除"]);
	await row("src").click({ button: "right" });
	await nameField.fill("组件");
	await nameField.press("Enter");
	await by("panel-content").locator(".panel-name-error", { hasText: "已有同名" }).waitFor();
	await nameField.press("Escape");
	// 文件行的右键「新建文件」建在它所在的目录。
	await app.evaluate(() => {
		globalThis.panelQA.pick = "新建文件";
	});
	await row("src/app.js").click({ button: "right" });
	assert.deepEqual((await app.evaluate(() => globalThis.panelQA.menus.at(-1))).slice(-4), [
		"新建文件",
		"新建文件夹",
		"重命名",
		"删除",
	]);
	await nameField.fill("同目录.txt");
	await nameField.press("Enter");
	await until(async () => (await by("panel-edit").innerText()).includes("完成"), "文件行新建后进入编辑");
	assert.match(await by("panel-location").innerText(), /src[\s\S]*同目录\.txt/);
	assert.equal(await disk("src/同目录.txt"), "");
	await by("panel-edit").click();
	await backToTree();
	results.push(
		"新建：工具条「新建文件」在原位输入，非法名称原位说明；新文件直接进入编辑并保存，@ 补全立即找到；目录与文件的右键菜单末尾都为「新建文件、新建文件夹、重命名、删除」，在 src 下新建文件夹、在 src/app.js 上新建的文件位于 src，重名时原位说明",
	);

	step("六、改名与删除：F2、右键、Delete，删除进回收站");
	await row("src/工具.js").focus();
	await page.keyboard.press("F2");
	await nameField.waitFor();
	await nameField.fill("帮助.js");
	await nameField.press("Enter");
	await row("src/帮助.js").waitFor();
	assert.equal(await disk("src/帮助.js"), files["src/工具.js"]);
	await app.evaluate(() => {
		globalThis.panelQA.pick = "重命名";
	});
	await row("src/组件").click({ button: "right" });
	await nameField.fill("界面");
	await nameField.press("Enter");
	await row("src/界面").waitFor();
	await row("src/帮助.js").focus();
	await page.keyboard.press("Delete");
	const deleting = await confirmDialog("删除");
	assert.match(deleting, /删除「帮助\.js」？[\s\S]*文件将移到回收站/);
	await row("src/帮助.js").waitFor({ state: "detached" });
	await assert.rejects(disk("src/帮助.js"));
	await app.evaluate(() => {
		globalThis.panelQA.pick = "删除";
	});
	await row("src/界面").click({ button: "right" });
	assert.match(await confirmDialog("删除"), /文件夹及其中的内容将移到回收站/);
	await row("src/界面").waitFor({ state: "detached" });
	const recycled = execFileSync(
		"powershell.exe",
		[
			"-NoProfile",
			"-Command",
			"(New-Object -ComObject Shell.Application).NameSpace(10).Items() | ForEach-Object { $_.Name }",
		],
		{ encoding: "utf8" },
	);
	assert.match(recycled, /帮助\.js/, "回收站里有帮助.js");
	assert.match(recycled, /界面/, "回收站里有界面文件夹");
	await shot("08-删除后");
	results.push(
		"改名与删除：F2 与右键「重命名」原位改名；Delete 与右键「删除」先确认（文件、文件夹各自的说明），确认后从文件树消失并出现在系统回收站",
	);

	step("七、全文搜索");
	assert(
		await evaluate(() => {
			const view = document.getElementById("workspace-panel-view");
			return view.scrollHeight > view.clientHeight;
		}),
		"文件树超过一屏",
	);
	await by("panel-search-regex").click();
	await by("panel-search-input").fill("(");
	await by("panel-search-input").press("Enter");
	await until(async () => (await by("panel-status").innerText()).includes("正则表达式无效"), "无效正则");
	assert.equal(await by("panel-search-input").getAttribute("aria-invalid"), "true");
	assert(await inView("panel-status"), "无效正则的说明在视野内");
	await shot("09a-无效正则");
	await by("panel-search-regex").click();
	await by("panel-search-input").fill("待办");
	await by("panel-search-input").press("Enter");
	const results1 = by("panel-content").locator(".panel-search-results");
	await results1.waitFor();
	const groups = await results1.locator(".panel-search-group").allInnerTexts();
	assert(groups.includes("src/app.js") && groups.includes("docs/计划.md"), `结果分组 ${groups}`);
	assert(!groups.some((group) => /node_modules|build/.test(group)), "跳过 node_modules 与 .gitignore");
	assert.equal(await results1.locator('.panel-search-hit[data-path="src/app.js"] mark').first().innerText(), "待办");
	await shot("09-搜索结果");
	await results1.locator('.panel-search-hit[data-path="src/app.js"]').first().click();
	await until(async () => (await editor()).line === 3, "定位到命中行");
	await by("panel-up").click();
	await results1.waitFor();
	await by("panel-search-glob").fill("*.md");
	await by("panel-search-input").press("Enter");
	await until(
		async () => (await results1.locator(".panel-search-group").allInnerTexts()).every((group) => group.endsWith(".md")),
		"文件筛选",
	);
	await by("panel-search-glob").fill("");
	await by("panel-search-input").fill("CONST");
	await by("panel-search-case").click();
	await until(async () => (await by("panel-status").innerText()).includes("没有匹配"), "区分大小写");
	await by("panel-search-case").click();
	await by("panel-search-input").fill("计划");
	await by("panel-search-input").press("Enter");
	await results1.locator(".panel-search-group", { hasText: "文件名" }).waitFor();
	await results1.locator('.panel-search-hit[data-path="docs/计划.md"]').first().waitFor();
	await by("panel-search-input").press("Escape");
	await by("panel-content").locator(".panel-tree").waitFor();
	results.push(
		"搜索：「待办」按文件分组、高亮命中，跳过 node_modules 与 .gitignore 列出的 build；点结果在 Monaco 中定位到第 3 行，返回仍是结果；*.md 筛选、区分大小写生效；文件树超过一屏时无效正则的说明紧接在搜索栏下、在视野内；文件名匹配列在顶部；Esc 回到文件树",
	);

	step("八、只读权限档下照常可用，本轮改动只有模型改的文件");
	await evaluate((id) => window.flower.setWriteMode(id, "read"), firstId);
	await openFile("src/app.js");
	await startEditing();
	await replaceInEditor("const a = 1", "const a = 13");
	await page.keyboard.press("Control+S");
	await until(async () => (await dirty()) === "false", "只读档保存");
	assert.match(await disk("src/app.js"), /const a = 13/);
	await by("panel-edit").click();
	await backToTree();
	const changes = await evaluate(([id, request]) => window.flower.turnChanges(id, request), [firstId, turn.requestId]);
	assert.deepEqual(
		changes.files.map(({ path }) => path),
		["notes.txt"],
	);
	results.push("只读权限档的会话里面板编辑、保存照常可用；模型那一轮的「本轮改动」只列出 notes.txt");

	step("九、深色与 660 像素窄窗");
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(660, 760));
	await evaluate(() => window.flowerTheme.apply({ ...window.flowerTheme.saved, mode: "dark" }));
	await until(
		() => evaluate(() => innerWidth === 660 && document.documentElement.dataset.scheme === "dark"),
		"切换深色窄窗",
	);
	await by("panel-search-input").fill("待办");
	await by("panel-search-input").press("Enter");
	await results1.waitFor();
	await noOverflow("窄窗搜索结果");
	await shot("10-搜索-深色窄窗");
	await by("panel-search-input").press("Escape");
	await by("panel-new").click();
	await by("panel-new-file").click();
	await nameField.fill("a:b");
	await nameField.press("Enter");
	await by("panel-content").locator(".panel-name-error").waitFor();
	await noOverflow("窄窗新建输入行");
	await shot("11-新建-深色窄窗");
	await nameField.press("Escape");
	await openFile("src/app.js");
	await startEditing();
	await replaceInEditor("const a = 13", "const a = 14");
	await until(async () => (await dirty()) === "true", "窄窗未保存");
	await noOverflow("窄窗编辑工具条");
	await shot("12-编辑-深色窄窗");
	await by("panel-save").click();
	await until(async () => (await dirty()) === "false", "窄窗保存");
	results.push("深色主题、660 像素窄窗下搜索结果、新建输入行与编辑工具条没有横向溢出");

	if (wslArg) {
		step("十、WSL 工作区：新建与删除");
		await app.evaluate((_electron, folder) => {
			globalThis.panelQA.folder = folder;
		}, wslArg);
		await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1282, 801));
		const wsl = await evaluate(() => window.flower.chooseWorkspace());
		await until(async () => (await state()).selected === wsl, "选中 WSL 工作区");
		const name = `永久 删除-${Date.now()}`;
		const linux = (path) => path.replace(/^\\\\[^\\]+\\[^\\]+/, "").replaceAll("\\", "/");
		const wslRun = (...args) =>
			execFileSync("wsl.exe", ["--distribution", wslArg.split("\\")[3], "--exec", ...args], { encoding: "utf8" });
		const root = linux(wslArg);
		// 文件夹里带一个指向外部的链接和一个断掉的链接：外部内容要留着，断链不能让删除停在一半。
		wslRun("mkdir", "-p", `${root}/${name}/子`, `${root}/${name}-外部`);
		wslRun("touch", `${root}/${name}/子/a.txt`, `${root}/${name}-外部/别删.txt`, `${root}/${name}.txt`);
		wslRun("ln", "-s", `${root}/${name}-外部`, `${root}/${name}/链接`);
		wslRun("ln", "-s", "/不存在", `${root}/${name}/断链`);
		if (!(await by("workspace-panel").isVisible())) await by("workspace-panel-toggle").click();
		await by("panel-refresh").click();
		await row(name).waitFor();
		await app.evaluate(() => {
			globalThis.panelQA.pick = "删除";
		});
		await row(`${name}.txt`).click({ button: "right" });
		await page.locator("#confirm-dialog", { hasText: "没有回收站" }).waitFor();
		await shot("13-WSL-永久删除确认");
		await confirmDialog("取消");
		assert(wslRun("ls", root).includes(`${name}.txt`), "取消后文件仍在");
		for (const target of [`${name}.txt`, name]) {
			await row(target).click({ button: "right" });
			const asked = await confirmDialog("永久删除");
			assert.match(asked, /删除后无法恢复/);
			await until(async () => !(await row(target).count()), `删除 ${target}`);
		}
		const left = wslRun("ls", root).split("\n");
		assert(!left.includes(name) && !left.includes(`${name}.txt`), "文件与文件夹都已删除");
		assert.equal(wslRun("ls", `${root}/${name}-外部`).trim(), "别删.txt");
		await shot("14-WSL-删除后");
		wslRun("rm", "-rf", "--", `${root}/${name}-外部`);
		results.push("WSL 工作区：说明没有回收站，取消不删；确认后文件与带链接的文件夹都删干净，链接指向的内容保留");
	}

	await writeFile(join(evidence, "文件面板验收.json"), `${JSON.stringify({ results }, null, "\t")}\n`);
	console.log(results.join("\n"));
	console.log("全部通过");
} catch (error) {
	console.error(error);
	await page?.screenshot({ path: join(evidence, "失败.png") }).catch(() => {});
	await writeFile(
		join(evidence, "文件面板验收.json"),
		`${JSON.stringify({ results, error: String(error) }, null, "\t")}\n`,
	).catch(() => {});
	process.exitCode = 1;
} finally {
	if (app) {
		await app
			.evaluate(() => {
				globalThis.panelQA.answer = 0;
			})
			.catch(() => {});
		await limit(app.close(), "关闭应用").catch(() => app.process().kill());
	}
	await fixture.close();
	globalThis.clearTimeout(watchdog);
}
