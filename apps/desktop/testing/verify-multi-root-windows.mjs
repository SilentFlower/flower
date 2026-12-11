import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";

// 多目录工作区的 Windows 实机验收：右栏与侧栏添加目录、多根文件树与逐级浏览、附加目录里的预览编辑新建搜索、
// @ 补全、模型在两档权限下修改附加目录、Git 页仓库切换、移除与失效目录、深色窄窗；
// 可选第四个参数为 WSL 目录（UNC），核对 WSL 主目录加 Windows 附加目录与反过来的情形。
const [productArg, evidenceArg, toolingArg, wslArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-multi-root-windows.mjs <正式 EXE> <新证据目录> <Playwright> [WSL 目录 UNC 路径]",
);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "local-profile");
const main = join(evidence, "项目");
const data = join(evidence, "数据");
const docs = join(evidence, "资料");
const table = join(data, "表.csv");
const { _electron: electron } = createRequire(join(resolve(toolingArg), "package.json"))("playwright");

await mkdir(evidence);
for (const [path, content] of [
	[join(main, "说明.md"), "# 说明\n\n待办：主目录\n"],
	[join(main, "src", "app.js"), "const a = 1;\n"],
	[table, "名称,状态\n报价,待办\n"],
	[join(data, "FLOWER.md"), "附加目录里的约定不应生效\n"],
	[join(docs, "备注.txt"), "资料\n"],
]) {
	await mkdir(join(path, ".."), { recursive: true });
	await writeFile(path, content);
}
const git = (...args) => execFileSync("git", ["-C", data, ...args], { encoding: "utf8", windowsHide: true });
git("init", "-qb", "qa");
git("config", "user.name", "Flower QA");
git("config", "user.email", "flower-qa@example.invalid");

const prompts = [];
/** 模型在「改数据」时把附加目录里表格的「待办」改成「已办」（用绝对路径）。 */
function reply(messages) {
	const text = (message) =>
		typeof message?.content === "string"
			? message.content
			: (message?.content ?? []).map((part) => part.text ?? "").join("");
	prompts.push(text(messages.find(({ role }) => role === "system" || role === "developer")));
	if (messages.at(-1).role === "tool") return { text: "已改好。" };
	if (text(messages.findLast(({ role }) => role === "user")).includes("改数据"))
		return { toolCall: { name: "edit_file", args: { path: table, edits: [{ oldText: "待办", newText: "已办" }] } } };
	return { text: "好的。" };
}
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
const row = (path) => page.locator(`#panel-content .panel-file-row[data-path="${path}"]`);
const toast = (text) => page.locator("#toasts", { hasText: text });
const choose = (folder, pick = "") =>
	app.evaluate(
		(_electron, [path, item]) => {
			globalThis.rootsQA.folder = path;
			globalThis.rootsQA.pick = item;
		},
		[folder, pick],
	);
const folders = async (session) => {
	const current = await state();
	const owner = current.draft ?? current.sessions.find(({ id }) => id === session);
	return current.workspaces.find(({ workspaceId }) => workspaceId === owner?.workspaceId)?.folders ?? [];
};
async function noOverflow(label) {
	const [scroll, client] = await evaluate(() => {
		const element = document.getElementById("workspace-panel-view");
		return [element.scrollWidth, element.clientWidth];
	});
	assert(scroll <= client, `${label} 横向溢出 ${scroll} > ${client}`);
}
async function finished(requestId) {
	await until(
		async () => (await state()).sessions.every(({ busy, indicator }) => !busy && indicator !== "running"),
		`等待 ${requestId} 结束`,
	);
}

try {
	step("准备：启动候选包，配置回环模型，选择主目录并打开右栏");
	app = await electron.launch({
		executablePath: resolve(productArg),
		chromiumSandbox: true,
		timeout: 30000,
		args: [`--user-data-dir=${profile}`, "--force-device-scale-factor=1"],
	});
	page = await app.firstWindow();
	page.setDefaultTimeout(20_000);
	await app.evaluate(({ BrowserWindow, dialog, Menu }, folder) => {
		BrowserWindow.getAllWindows()[0].setContentSize(1282, 801);
		globalThis.rootsQA = { folder, pick: "", menus: [] };
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [globalThis.rootsQA.folder] });
		dialog.showMessageBox = async () => ({ response: 0 });
		// 原生右键菜单无法在私有桌面点击：记录菜单项，并按 rootsQA.pick 代为选择。
		const build = Menu.buildFromTemplate.bind(Menu);
		Menu.buildFromTemplate = (items) => {
			const menu = build(items);
			const labels = items.map((item) => item.label).filter(Boolean);
			if (!labels.includes("复制路径")) return menu;
			globalThis.rootsQA.menus.push(labels);
			return {
				popup: ({ callback } = {}) => {
					const chosen = items.find((item) => item.label === globalThis.rootsQA.pick);
					if (chosen) chosen.click();
					else callback?.();
				},
			};
		};
	}, main);
	await page.waitForFunction(() => window.flower && document.querySelector("#prompt"));
	await page.locator("#new-session:not(:disabled)").waitFor();
	await evaluate(
		(baseUrl) => window.flower.saveModel({ serviceId: "", name: "本机回环", baseUrl, modelId: "local-test", apiKey: "" }),
		fixture.baseUrl,
	);
	const session = await evaluate(() => window.flower.chooseWorkspace());
	await until(async () => (await state()).selected === session, "选中工作区草稿");
	await by("workspace-panel-toggle").click();
	await by("workspace-panel").waitFor();
	await row("src").waitFor();
	assert.equal(await row(".").count(), 0, "没有附加目录时没有主目录行");

	step("一、右栏添加目录：草稿登记工作区，文件树顶层为主目录与附加目录；重复被拒");
	await choose(data);
	await by("panel-new").click();
	await by("panel-add-root").click();
	const [added] = await until(async () => {
		const list = await folders(session);
		return list.length === 1 && list;
	}, "添加附加目录");
	assert.equal(added.label, "数据");
	const prefix = `:${added.id}`;
	await row(".").waitFor();
	await row(`${prefix}/表.csv`).waitFor();
	assert.equal(await row(".").getAttribute("aria-expanded"), "true");
	assert.equal((await row(prefix).innerText()).trim(), "数据");
	await shot("01-多根文件树");
	await by("panel-new").click();
	await by("panel-add-root").click();
	await until(() => toast("这个目录已在工作区中").isVisible(), "重复添加的说明");
	results.push(
		"右栏「新建 › 添加目录到工作区…」：草稿的工作区随之登记，文件树顶层为主目录（展开）与「数据」，重复添加用提示条说明",
	);

	step("二、侧栏工作区菜单添加目录");
	await by("view-workspaces").click();
	const group = page.locator('#sessions .managed-row[data-type="workspace"]', { hasText: "项目" });
	await group.click({ button: "right" });
	await choose(docs);
	await page.locator("#sidebar-options button", { hasText: "添加目录…" }).click();
	await until(async () => (await folders(session)).length === 2, "侧栏添加目录");
	await row(`:${(await folders(session))[1].id}`).waitFor();
	results.push("侧栏工作区右键「添加目录…」添加「资料」，右栏随之多出一个根");

	step("三、附加目录里的预览、编辑保存、新建、改名、搜索与逐级浏览");
	await row(`${prefix}/表.csv`).click();
	await until(async () => (await by("panel-location").innerText()).includes("数据"), "路径栏为目录名");
	assert.doesNotMatch(await by("panel-location").innerText(), /:/);
	await by("panel-edit").click();
	const viewer = () => page.frames().find((frame) => frame.url().includes("code-viewer.html"));
	await until(
		async () =>
			viewer() &&
			(await viewer().evaluate(() =>
				window.monaco?.editor
					.getEditors()
					.some((item) => item.getOption(window.monaco.editor.EditorOption.readOnly) === false),
			)),
		"进入编辑",
	);
	await viewer().evaluate(() => {
		const item = window.monaco.editor.getEditors().find((entry) => entry.getContainerDomNode().closest("#code"));
		const [match] = item.getModel().findMatches("报价", false, false, true, null, false);
		item.executeEdits("qa", [{ range: match.range, text: "报价单" }]);
	});
	await page.keyboard.press("Control+S");
	await until(async () => (await readFile(table, "utf8")).includes("报价单"), "附加目录保存");
	await by("panel-edit").click();
	await by("panel-up").click();
	const shown = await app.evaluate(() => globalThis.rootsQA.menus.length);
	await row(prefix).click({ button: "right" });
	const rootMenu = await until(
		() => app.evaluate((_electron, count) => globalThis.rootsQA.menus[count], shown),
		"附加目录根的右键菜单",
	);
	assert(rootMenu.includes("从工作区移除") && !rootMenu.includes("重命名"), "附加目录根的菜单");
	await choose(data, "新建文件");
	await row(prefix).click({ button: "right" });
	await page.locator("#panel-content .panel-name-input").fill("新建.txt");
	await page.locator("#panel-content .panel-name-input").press("Enter");
	await until(async () => (await readFile(join(data, "新建.txt"), "utf8").catch(() => null)) === "", "附加目录新建");
	// 新建的文件直接进入编辑：完成编辑后回到文件树，在新文件上按 F2 改名。
	await by("panel-edit").click();
	await by("panel-up").click();
	await row(`${prefix}/新建.txt`).focus();
	await page.keyboard.press("F2");
	await page.locator("#panel-content .panel-name-input").fill("改名.txt");
	await page.locator("#panel-content .panel-name-input").press("Enter");
	await row(`${prefix}/改名.txt`).waitFor();
	await by("panel-search-input").fill("待办");
	await by("panel-search-input").press("Enter");
	const groups = page.locator("#panel-content .panel-search-group");
	await until(async () => (await groups.allInnerTexts()).includes("数据/表.csv"), "搜索结果按目录名分组");
	assert((await groups.allInnerTexts()).includes("说明.md"));
	await shot("02-搜索-附加目录");
	await by("panel-search-input").press("Escape");
	await by("panel-file-view").click();
	await row(prefix).waitFor();
	assert.match(await row(prefix).innerText(), /附加目录/);
	await row(prefix).click();
	await until(
		async () => (await by("panel-location").innerText()).replace(/\s/g, "") === "数据",
		"逐级浏览进入附加目录",
	);
	await shot("03-逐级浏览-附加目录");
	await by("panel-up").click();
	await row("src").waitFor();
	await by("panel-file-view").click();
	results.push(
		"附加目录里预览、编辑保存、右键新建、F2 改名照常；路径栏与搜索分组显示「数据/表.csv」，没有目录 ID；附加目录根的右键菜单有「从工作区移除」、没有重命名；逐级浏览时列在主目录最前并标「附加目录」",
	);

	step("四、@ 补全与加入对话");
	await by("prompt").fill("@表");
	const option = page.locator("#mention-list [role=option]", { hasText: "表.csv" });
	await option.waitFor();
	assert.match(await option.innerText(), /数据/);
	await option.click();
	await until(
		async () => (await state()).draft?.attachments?.some(({ id }) => id === `file:${prefix}/表.csv`),
		"引用附件",
	);
	await by("prompt").fill("");
	results.push("@ 补全列出附加目录的文件并标出「数据」，选中后按工作区文件引用加入");

	step("五、自动编辑档：模型修改附加目录里的文件不询问，本轮改动显示目录名");
	await evaluate((id) => window.flower.setWriteMode(id, "auto"), session);
	await writeFile(table, "名称,状态\n报价,待办\n");
	const turn = await evaluate((id) => window.flower.submit(id, "改数据"), session);
	await until(async () => (await readFile(table, "utf8")) === "名称,状态\n报价,已办\n", "模型改附加目录", 600);
	await finished(turn.requestId);
	assert(
		prompts.some((text) => text.includes(`- 数据：${data}`)),
		"系统提示列出附加目录",
	);
	assert(!prompts.some((text) => text.includes("附加目录里的约定")), "附加目录的 FLOWER.md 不生效");
	const changes = await evaluate(([id, request]) => window.flower.turnChanges(id, request), [session, turn.requestId]);
	assert.deepEqual(
		changes.files.map(({ label, open }) => [label, open]),
		[["数据/表.csv", `${prefix}/表.csv`]],
	);
	await shot("04-本轮改动");
	results.push(
		"自动编辑档：模型以绝对路径改附加目录里的表格，不弹审批；系统提示列出附加目录，附加目录的 FLOWER.md 不生效；本轮改动显示「数据/表.csv」",
	);

	step("六、请求批准档：审批卡显示目录名");
	await evaluate((id) => window.flower.setWriteMode(id, "ask"), session);
	await writeFile(table, "名称,状态\n报价,待办\n");
	const asked = await evaluate((id) => window.flower.submit(id, "改数据"), session);
	const approval = await until(async () => {
		const current = await state();
		return current.approval?.requestId === asked.requestId && current.approval;
	}, "审批卡");
	assert.equal(approval.file, "数据/表.csv");
	await until(async () => (await by("write-details").innerText()).includes("数据/表.csv"), "审批卡显示目录名");
	await shot("05-审批卡");
	await by("write-deny").click();
	await finished(asked.requestId);
	assert.equal(await readFile(table, "utf8"), "名称,状态\n报价,待办\n");
	results.push("请求批准档：审批卡显示「数据/表.csv」，拒绝后文件不变");

	step("七、Git 页：附加目录的仓库可切换");
	await by("panel-git").click();
	await by("git-repo").waitFor();
	await until(async () => (await by("git-repo").innerText()).includes("数据"), "Git 页显示附加目录的仓库");
	await shot("06-Git-附加目录");
	await by("panel-files").click();
	results.push("主目录不在仓库中时，Git 页直接显示附加目录「数据」的仓库与变更");

	step("八、目录失效与移除");
	const second = (await folders(session))[1];
	await rename(docs, `${docs}-移走`);
	await by("panel-refresh").click();
	await row(`:${second.id}`).click();
	const note = page.locator("#panel-content .panel-tree-note", { hasText: "找不到这个目录" });
	await note.waitFor();
	await shot("07-目录失效");
	await note.getByRole("button", { name: "移除" }).click();
	await until(async () => (await folders(session)).length === 1, "移除失效目录");
	await rename(`${docs}-移走`, docs);
	await choose(data, "从工作区移除");
	await row(prefix).click({ button: "right" });
	await until(async () => (await folders(session)).length === 0, "右键移除附加目录");
	await row(".").waitFor({ state: "detached" });
	await readFile(table);
	// 移除前 Git 页选中的是附加目录的仓库：回到 Git 页时改回工作区自身，不报目录已移除。
	await by("panel-git").click();
	await until(async () => !(await by("panel-status").innerText()).includes("正在读取"), "Git 页读取完成");
	assert.doesNotMatch(await by("workspace-panel-view").innerText(), /已不在工作区中/);
	await by("panel-files").click();
	await row("src").waitFor();
	results.push(
		"附加目录移走后显示「找不到这个目录」并可移除；右键「从工作区移除」后文件树回到单根，磁盘上的文件仍在，Git 页回到工作区自身、不报目录已移除",
	);

	step("九、深色与 660 像素窄窗");
	await choose(data);
	await by("panel-new").click();
	await by("panel-add-root").click();
	await row(".").waitFor();
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(660, 760));
	await evaluate(() => window.flowerTheme.apply({ ...window.flowerTheme.saved, mode: "dark" }));
	await until(
		() => evaluate(() => innerWidth === 660 && document.documentElement.dataset.scheme === "dark"),
		"切换深色窄窗",
	);
	await noOverflow("窄窗多根文件树");
	await shot("08-多根-深色窄窗");
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1282, 801));
	results.push("深色主题、660 像素窄窗下多根文件树没有横向溢出");

	if (wslArg) {
		step("十、WSL 与 Windows 目录混用");
		const before = prompts.length;
		await choose(wslArg);
		const wsl = await evaluate(() => window.flower.chooseWorkspace());
		await until(async () => (await state()).selected === wsl, "选中 WSL 主目录");
		await choose(data);
		await evaluate((id) => window.flower.addWorkspaceFolder({ session: id }), wsl);
		const [mixed] = await folders(wsl);
		const listed = await evaluate(([id, path]) => window.flower.listWorkspaceEntries(id, path, 0), [wsl, `:${mixed.id}`]);
		assert(listed.entries.some(({ name }) => name === "表.csv"));
		await evaluate((id) => window.flower.submit(id, "你好"), wsl);
		const drive = data[0].toLowerCase();
		const mount = `/mnt/${drive}/${data.slice(3).replaceAll("\\", "/")}`;
		await until(() => prompts.slice(before).some((text) => text.includes(`（命令中用 ${mount}）`)), "WSL 命令路径");
		await finished("WSL");
		results.push(`WSL 主目录加 Windows 附加目录：右栏可列出，系统提示给出命令路径 ${mount}`);
		await choose(main);
		const windows = await evaluate(() => window.flower.chooseWorkspace());
		await until(async () => (await state()).selected === windows, "回到 Windows 主目录");
		await choose(wslArg);
		await evaluate((id) => window.flower.addWorkspaceFolder({ session: id }), windows);
		const share = (await folders(windows)).find(({ path }) => path.toLowerCase() === wslArg.toLowerCase());
		assert(share, "Windows 主目录添加 WSL 目录");
		await evaluate(([id, path]) => window.flower.listWorkspaceEntries(id, path, 0), [windows, `:${share.id}`]);
		results.push("Windows 主目录加 WSL 附加目录：右栏可列出");
	}

	await writeFile(join(evidence, "多目录验收.json"), `${JSON.stringify({ results }, null, "\t")}\n`);
	console.log(results.join("\n"));
	console.log("全部通过");
} catch (error) {
	console.error(error);
	await page?.screenshot({ path: join(evidence, "失败.png") }).catch(() => {});
	await writeFile(
		join(evidence, "多目录验收.json"),
		`${JSON.stringify({ results, error: String(error) }, null, "\t")}\n`,
	).catch(() => {});
	process.exitCode = 1;
} finally {
	if (app) await limit(app.close(), "关闭应用").catch(() => app.process().kill());
	await fixture.close();
	globalThis.clearTimeout(watchdog);
}
