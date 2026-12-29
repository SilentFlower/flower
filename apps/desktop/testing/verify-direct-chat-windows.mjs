/**
 * 直接对话的 Windows 实机验收：全新资料打开就能打字发送、没有选文件夹的窗口；写文件、跑命令、点开路径与文件夹；
 * 中途加文件夹；侧栏「对话」一组；换到工作区再换回来；删除时一并移到回收站（真的移，只有一个小文件夹）；设置页；
 * 已经聊过的对话移到工作区。
 * 用法：verify-direct-chat-windows.mjs <EXE> <新证据目录> <Playwright>
 * 「文档」换成证据目录里的文件夹，不碰这台电脑真实的「文档」。
 */
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";

const [exeArg, evidenceArg, tooling] = process.argv.slice(2);
assert(process.platform === "win32" && tooling, "用法：verify-direct-chat-windows.mjs <EXE> <新证据目录> <Playwright>");
const { _electron: electron } = createRequire(join(resolve(tooling), "package.json"))("playwright");
const evidence = resolve(evidenceArg);
const profile = join(evidence, "profile");
const documents = join(evidence, "文档");
const workspace = join(evidence, "订单项目");
const data = join(evidence, "桌面上的数据");
const other = join(evidence, "自选位置");
for (const path of [evidence, documents, workspace, data, other]) await mkdir(path);
await writeFile(join(data, "库存.txt"), "库存-哨兵 42 箱");

const textOf = ({ content }) =>
	typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join("");
let say = "好的。";
const model = await startMockModel({
	attachmentReply(messages) {
		const last = messages.at(-1);
		if (last.role === "tool") return { text: `做好了。\n${textOf(last).slice(0, 400)}` };
		const prompt = textOf(messages.findLast(({ role }) => role === "user"));
		const [, path, content] = /写：([^=]+)=(.*)$/m.exec(prompt) ?? [];
		if (path) return { toolCall: { name: "write_file", args: { path, content } } };
		const command = /跑：(.+)$/m.exec(prompt)?.[1];
		if (command) return { toolCall: { name: "run_command", args: { command } } };
		const read = /读：(.+)$/m.exec(prompt)?.[1];
		if (read) return { toolCall: { name: "read_text_file", args: { path: read } } };
		return { text: say };
	},
});

let app;
let page;
const by = (id) => page.locator(`#${id}`);
const state = () => page.evaluate(() => window.flower.state());
const qa = () => app.evaluate(() => globalThis.directQA);
const settle = (id) =>
	by(id).evaluate((node) => Promise.all(node.getAnimations({ subtree: true }).map((animation) => animation.finished)));
const shot = (name) => page.screenshot({ path: join(evidence, `${name}.png`) });
const step = (text) => console.log(text);
const missing = (path) =>
	stat(path).then(
		() => false,
		() => true,
	);
async function until(check, label, timeout = 15_000) {
	const end = Date.now() + timeout;
	do {
		const found = await check();
		if (found) return found;
		await delay(100);
	} while (Date.now() < end);
	throw new Error(`等不到：${label}`);
}
async function boot() {
	app = await electron.launch({
		executablePath: resolve(exeArg),
		args: [`--user-data-dir=${profile}`, "--force-device-scale-factor=1"],
		chromiumSandbox: true,
		timeout: 45_000,
	});
	page = await app.firstWindow();
	page.setDefaultTimeout(15_000);
	await app.evaluate(({ app, dialog, shell }, folder) => {
		app.setPath("documents", folder);
		const qa = { picks: 0, folder: undefined, opened: [] };
		globalThis.directQA = qa;
		dialog.showOpenDialog = async () => {
			qa.picks++;
			return qa.folder ? { canceled: false, filePaths: [qa.folder] } : { canceled: true, filePaths: [] };
		};
		dialog.showMessageBox = async () => ({ response: 0 });
		shell.openPath = async (path) => {
			qa.opened.push(path);
			return "";
		};
	}, documents);
	await until(async () => (await state()).ready, "工作台就绪");
	await page.locator("#new-session:not(:disabled)").waitFor();
}
async function shutdown() {
	const closed = app.close();
	await Promise.race([closed, delay(15_000)]);
	app = undefined;
}
const choose = (folder) =>
	app.evaluate((_electron, path) => {
		globalThis.directQA.folder = path;
	}, folder);
/** 用键盘像用户一样发送，等这一轮结束。@returns {Promise<object>} 发送后的会话 */
async function ask(text) {
	const before = await page.locator(".task").count();
	await by("prompt").fill(text);
	await by("prompt").press("Enter");
	await page.waitForFunction((count) => document.querySelectorAll(".task").length > count, before);
	await page.waitForFunction(() =>
		["succeeded", "failed"].includes([...document.querySelectorAll(".task .status")].at(-1)?.dataset.state),
	);
	const next = await state();
	return next.sessions.find(({ id }) => id === next.selected);
}
const lastReply = () => page.locator(".task").last();
async function newSession() {
	const before = (await state()).selected;
	await by("new-session").click();
	await until(async () => (await state()).selected !== before && (await state()).draft, "新对话");
}
const size = async (width, height = 800) => {
	await app.evaluate(
		({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0].setContentSize(w, h),
		[width, height],
	);
	await page.waitForFunction((expected) => innerWidth === expected, width);
};
const scheme = async (mode) => {
	await page.evaluate((value) => window.flowerTheme.apply({ ...window.flowerTheme.saved, mode: value }), mode);
	await page.waitForFunction((value) => document.documentElement.dataset.scheme === value, mode);
};
async function settings(tab) {
	if (await by("theme-open").isVisible()) await by("theme-open").click();
	await page.locator(`#sidebar-settings [data-setting="${tab}"]`).click();
	await page.waitForFunction((name) => document.getElementById("workbench").dataset.management === name, tab);
}
const sessionRow = async (id) => {
	const { title } = (await state()).sessions.find((entry) => entry.id === id);
	return page
		.locator('#sessions .managed-row[data-type="session"]')
		.filter({ has: page.getByText(title, { exact: true }) })
		.first();
};
const optionNames = () => by("sidebar-options").locator("button").allInnerTexts();

const watchdog = globalThis.setTimeout(() => {
	console.error("验收超时");
	app?.process().kill();
	process.exit(2);
}, 230_000);

try {
	step("1. 全新资料：停在「直接对话」，打字按回车就发出，没有选文件夹的窗口，不留文件夹");
	await boot();
	assert.equal(await by("workspace-label").innerText(), "直接对话");
	await shot("1-首页");
	await page.evaluate(
		(baseUrl) =>
			window.flower.saveModel({
				serviceId: "",
				name: "本机模型",
				baseUrl,
				modelId: "local-test",
				apiKey: "",
				capability: { mode: "none", contextWindow: "65536", levels: [] },
			}),
		model.baseUrl,
	);
	// 打好没发的字，重开后还在。
	await by("prompt").fill("帮我做一份周计划");
	await delay(1000);
	await shutdown();
	await boot();
	assert.equal(await by("prompt").inputValue(), "帮我做一份周计划", "没发出的字重开后还在");
	const talk = await ask("你好");
	assert.equal(talk.direct, true);
	assert.equal((await qa()).picks, 0, "没有打开过选文件夹的窗口");
	assert.deepEqual(await readdir(documents), []);
	await by("workspace-panel-toggle").click();
	await by("panel-files").click();
	await by("panel-status").filter({ hasText: "这条对话还没有文件" }).waitFor();
	await shot("2-还没有文件");
	await by("panel-git").click();
	await by("panel-status").filter({ hasText: "直接对话没有代码仓库" }).waitFor();
	await by("panel-status").getByRole("button", { name: "选择工作区…" }).waitFor();
	await shot("3-Git");
	await by("workspace-panel-close").click();

	step("2. 写文件：按日期与对话名建出文件夹；回复里的完整路径能点开；「打开文件夹」打开它");
	await newSession();
	const work = await ask("写：周计划.md=# 周计划");
	const [day] = await readdir(join(documents, "Flower Desktop"));
	assert.match(day, /^\d{4}-\d{2}-\d{2}$/);
	assert.equal(await readFile(join(work.path, "周计划.md"), "utf8"), "# 周计划");
	assert.equal(resolve(work.path, ".."), join(documents, "Flower Desktop", day));
	say = `文件在 \`${join(work.path, "周计划.md")}\`，可以直接打开。`;
	await ask("放在哪里了");
	const link = lastReply().locator("[data-workspace-path]").first();
	await link.waitFor();
	await link.click();
	await by("panel-content").getByText("周计划").first().waitFor();
	await shot("4-写出文件并点开路径");
	await by("workspace-panel-close").click();
	say = "好的。";
	await (await sessionRow(work.id)).click({ button: "right" });
	assert((await optionNames()).includes("打开文件夹"), (await optionNames()).join("、"));
	await shot("5-对话菜单");
	await by("sidebar-options").getByRole("menuitem", { name: "打开文件夹" }).click();
	await until(async () => (await qa()).opened.at(-1) === work.path, "打开文件夹");

	step("3. 命令在自己的文件夹里跑，pwd 这类按表格显示的也有输出；只看不写的不留空文件夹");
	await newSession();
	await by("workspace-panel-toggle").click();
	await by("panel-terminal").click();
	await page.locator("#native-terminal-interrupt:not(:disabled)").waitFor();
	const terminal = (await state()).draft.path;
	assert.equal(await missing(terminal), false, "终端开在这条对话的文件夹里");
	await by("native-terminal-close").click();
	await until(() => missing(terminal), "只开过终端的空文件夹清掉");
	await by("workspace-panel-close").click();
	await page.evaluate(async () => window.flower.setWriteMode((await window.flower.state()).selected, "full"));
	const looked = await ask("跑：pwd");
	assert.match(await lastReply().innerText(), /文档/);
	await until(() => missing(looked.path), "空文件夹清掉");
	await ask("跑：echo 清单 > 命令写的.txt");
	assert.deepEqual(await readdir(looked.path), ["命令写的.txt"]);

	step("4. 「+」添加文件夹到这条对话，下一条就能读");
	await choose(data);
	await by("composer-add").click();
	assert.equal(await by("composer-add-folder").innerText(), "添加文件夹到这条对话…");
	await shot("6-加号菜单");
	await by("composer-add-folder").click();
	await page.getByText("已添加，下一条消息起 AI 就能读写它。").waitFor();
	await ask(`读：${join(data, "库存.txt")}`);
	assert.match(await lastReply().innerText(), /库存-哨兵/);

	step("5. 选工作区：菜单第一项是「直接对话」；选了以后新对话沿用工作区；还能换回来");
	await newSession();
	assert.equal(await by("workspace-label").innerText(), "直接对话");
	await by("prompt").fill("整理订单");
	await by("workspace").click();
	assert.equal(await by("workspace-menu").locator(".workspace-menu-name").first().innerText(), "直接对话");
	await settle("workspace-menu");
	await shot("7-工作区菜单");
	await choose(workspace);
	await by("workspace-menu").getByRole("menuitem", { name: "选择其他文件夹…", exact: true }).click();
	await until(async () => (await by("workspace-label").innerText()) === "订单项目", "换到工作区");
	assert.equal(await by("prompt").inputValue(), "整理订单", "文字带过去");
	const own = await ask("写：说明.txt=工作区里的");
	assert.equal(own.direct, undefined);
	assert.equal(await readFile(join(workspace, "说明.txt"), "utf8"), "工作区里的");
	await newSession();
	assert.equal(await by("workspace-label").innerText(), "订单项目");
	await by("workspace").click();
	await by("workspace-menu").locator(".workspace-menu-item").first().click();
	await until(async () => (await by("workspace-label").innerText()) === "直接对话", "换回直接对话");

	step("6. 侧栏：直接对话都在「对话」一组，菜单只有新建与置顶");
	await by("view-workspaces").click();
	const group = page.locator("#sessions .workspace-group").filter({ hasText: "对话" }).first();
	await group.waitFor();
	await shot("8-侧栏分组");
	await page.locator('#sessions .managed-row[data-type="workspace"]').filter({ hasText: "对话" }).first().click({
		button: "right",
	});
	assert.deepEqual(
		(await optionNames()).map((name) => name.trim()),
		["新建会话", "置顶"],
	);
	await page.keyboard.press("Escape");

	step("7. 删除：写明文件在哪里，缺省留着；勾选后真的移到回收站，刚停下的后台命令不挡路");
	await (await sessionRow(looked.id)).locator(".session-row").click();
	await until(async () => (await state()).selected === looked.id, "选中");
	await by("prompt").fill("");
	await until(
		async () => (await page.evaluate((id) => window.flower.directSessionFolder(id), looked.id)).recyclable,
		"记下文件夹身份",
	);
	await (await sessionRow(looked.id)).click({ button: "right" });
	await by("sidebar-options").getByRole("menuitem", { name: "删除会话" }).click();
	await by("sidebar-files").waitFor();
	assert((await by("sidebar-files-path").innerText()).includes(looked.path));
	assert.equal(await by("sidebar-files-trash").isChecked(), false);
	await settle("sidebar-dialog");
	await shot("9-删除确认");
	await by("sidebar-files-trash").check();
	await by("sidebar-apply").click();
	await until(() => missing(looked.path), "移到回收站");
	assert.equal(await readFile(join(data, "库存.txt"), "utf8"), "库存-哨兵 42 箱", "加进来的文件夹不动");
	assert.equal((await state()).sessions.length, 3);
	await (await sessionRow(work.id)).click({ button: "right" });
	await by("sidebar-options").getByRole("menuitem", { name: "删除会话" }).click();
	await by("sidebar-files").waitFor();
	await by("sidebar-apply").click();
	await until(async () => (await state()).sessions.length === 2, "删除第二条");
	assert.equal(await readFile(join(work.path, "周计划.md"), "utf8"), "# 周计划", "没勾选时留着");

	step("8. 设置 › 直接对话：看位置、更改、恢复默认；深色与 660 宽不出横向滚动");
	await settings("direct");
	const shown = () => by("direct-folder-path").innerText();
	await until(async () => (await shown()) === join(documents, "Flower Desktop"), "默认位置");
	await shot("10-设置");
	await choose(other);
	await by("direct-folder-choose").click();
	await until(async () => (await shown()) === other, "换位置");
	await shot("11-换了位置");
	await by("direct-folder-open").click();
	await until(async () => (await qa()).opened.at(-1) === other, "打开位置");
	await size(660, 760);
	await scheme("dark");
	await delay(300);
	assert(await by("management-page").evaluate((node) => node.scrollWidth <= node.clientWidth), "660 宽出现横向滚动");
	await shot("12-660深色");
	await size(1280);
	await by("settings-close-dialog").click();
	await newSession();
	await shot("13-首页深色");
	const moved = await ask("写：新位置.txt=新");
	assert(moved.path.startsWith(other), moved.path);
	await scheme("light");
	await settings("direct");
	await page
		.locator("#direct-settings")
		.getByRole("button", { name: /恢复默认/ })
		.click();
	await until(async () => (await shown()) === join(documents, "Flower Desktop"), "恢复默认");
	await by("settings-close-dialog").click();

	step("9. 技能页与权限页：没有真实工作区时说明并给出选择");
	await by("sidebar-extensions").click();
	await until(async () => (await by("extension-workspace").innerText()).trim() === "选择工作区", "技能页");
	await by("extension-workspace").click();
	assert(!(await by("workspace-menu").locator(".workspace-menu-name").allInnerTexts()).includes("直接对话"));
	await shot("14-技能页选工作区");
	await page.keyboard.press("Escape");
	await settings("permissions");
	await by("permission-add").click();
	assert.equal(await by("permission-workspace").evaluate((node) => node.selectedOptions[0].textContent), "直接对话");

	step("10. 移到工作区：「+」里选、确认后还是同一条对话；原来的文件点得开，不会认成工作区里的同名文件");
	await by("settings-close-dialog").click();
	await newSession();
	const trip = await ask("行程安排");
	await ask("写：说明.txt=对话里的");
	// 移动前就展开着改动卡：移过去后要按新位置重画，点它不能打开工作区里的同名文件。
	const changes = page.locator(".task").nth(1).locator("details.turn-changes");
	const card = changes.getByRole("button", { name: "说明.txt", exact: true });
	await changes.locator("summary").click();
	await card.waitFor();
	await by("composer-add").click();
	assert.equal(await by("composer-workspace").innerText(), "移到工作区…");
	await by("composer-workspace").click();
	assert(!(await by("workspace-menu").locator(".workspace-menu-name").allInnerTexts()).includes("直接对话"));
	await settle("workspace-menu");
	await shot("15-移到哪个工作区");
	const target = by("workspace-menu").locator(".workspace-menu-item").filter({ hasText: "订单项目" }).first();
	await target.click();
	await by("confirm-dialog").waitFor();
	assert.equal(await by("confirm-title").innerText(), "把这条对话移到「订单项目」？");
	assert.equal(await by("confirm-alternate").innerText(), "在那里新开对话");
	await settle("confirm-dialog");
	await shot("16-移动确认");
	await page.keyboard.press("Escape");
	assert.equal((await state()).sessions.find(({ id }) => id === trip.id).direct, true, "取消后不变");
	await (await sessionRow(trip.id)).click({ button: "right" });
	await by("sidebar-options").getByRole("menuitem", { name: "移到工作区…" }).click();
	await target.click();
	await by("confirm-dialog").waitFor();
	assert.equal(await by("confirm-alternate").isVisible(), false, "菜单里点的就是移动，不再问要不要新开");
	await by("confirm-apply").click();
	const landed = await until(
		async () => (await state()).sessions.find(({ id, moved: from }) => id === trip.id && from),
		"移过去",
	);
	assert.equal(landed.path, workspace);
	assert.equal((await state()).selected, trip.id, "还停在这条对话");
	await page.locator(".task").nth(1).waitFor();
	await by("title-workspace").filter({ hasText: "订单项目" }).waitFor();
	await until(async () => {
		if (!(await card.isVisible())) await changes.locator("summary").click({ timeout: 1000 });
		return card.isVisible();
	}, "改动卡重新画好");
	await card.click();
	await by("panel-content").getByText("对话里的").waitFor();
	await shot("17-原来的文件");
	await by("workspace-panel-close").click();
	await ask("读：说明.txt");
	assert.match(await lastReply().innerText(), /工作区里的/);
	await (await sessionRow(trip.id)).click({ button: "right" });
	assert(!(await optionNames()).some((name) => /移到工作区|打开文件夹/.test(name)));
	await page.keyboard.press("Escape");
	await shot("18-接着在工作区里做");

	// 改到一半就切走，再从侧栏移它：先请用户处理，不会把没存的内容存到工作区的同名文件里。
	const chats = (await state()).workspaces.find(({ direct }) => direct).workspaceId;
	await page.evaluate((id) => window.flower.manageSidebar("workspace", id, "create"), chats);
	await until(async () => (await state()).draft?.direct, "新的直接对话");
	const draft = await ask("出差准备");
	await ask("写：清单.txt=一样的");
	await changes.locator("summary").click();
	await changes.getByRole("button", { name: "清单.txt", exact: true }).click();
	const viewer = () => page.frames().find((frame) => frame.url().includes("code-viewer.html"));
	const text = () =>
		viewer()?.evaluate(() => {
			const { editor } = window.monaco ?? {};
			const item = editor?.getEditors().find((entry) => entry.getContainerDomNode().closest("#code"));
			return item && !item.getOption(editor.EditorOption.readOnly) ? item.getValue() : undefined;
		});
	await by("panel-edit").click();
	await until(async () => (await text()) === "一样的", "可以编辑");
	await viewer().evaluate(() => {
		const item = window.monaco.editor.getEditors().find((entry) => entry.getContainerDomNode().closest("#code"));
		item.executeEdits("qa", [{ range: item.getModel().getFullModelRange(), text: "改过的" }]);
	});
	await until(async () => (await by("panel-location").getAttribute("data-dirty")) === "true", "记下没存");
	const visit = (id) => page.evaluate((next) => window.flower.selectSession(next), id);
	await visit(trip.id);
	await by("title-workspace").filter({ hasText: "订单项目" }).waitFor();
	await (await sessionRow(draft.id)).click({ button: "right" });
	await by("sidebar-options").getByRole("menuitem", { name: "移到工作区…" }).click();
	await target.click();
	await page.getByText("还没保存的文件").waitFor();
	await shot("19-有没存的先不移");
	assert.equal((await state()).sessions.find(({ id }) => id === draft.id).direct, true);
	await visit(draft.id);
	await until(async () => (await text()) === "改过的", "没存的内容还在");
	await by("panel-save").click();
	await until(async () => (await readFile(join(draft.path, "清单.txt"), "utf8")) === "改过的", "存回原来的文件夹");
	await by("workspace-panel-close").click();

	step("11. 重开：对话、文件与文件夹都还在");
	const listed = (await state()).sessions.map(({ id }) => id);
	await shutdown();
	await boot();
	assert.deepEqual(
		(await state()).sessions.map(({ id }) => id),
		listed,
	);
	await page
		.evaluate((id) => window.flower.openDirectSessionFolder(id), moved.id)
		.catch(async () => {
			await page.evaluate((id) => window.flower.selectSession(id), moved.id);
			await page.evaluate((id) => window.flower.openDirectSessionFolder(id), moved.id);
		});
	assert.equal(basename((await qa()).opened.at(-1)), basename(moved.path));
	await shutdown();
	console.log("全部通过");
} catch (error) {
	if (page && app) await shot("失败").catch(() => {});
	console.error(error);
	process.exitCode = 1;
} finally {
	if (app) await shutdown().catch(() => {});
	await model.close();
	globalThis.clearTimeout(watchdog);
}
