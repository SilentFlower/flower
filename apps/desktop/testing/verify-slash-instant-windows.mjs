import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";

// 「/」菜单即时弹出的 Windows 实机验收：技能读取慢时（WSL 助手不可用、发行版冷启动，逐个访问要好几秒），命令仍须立即列出，
// 技能读完自动补入；同一工作区再次打开直接用缓存；读取中关闭不再弹出；进出管理页后不显示旧技能。
// WSL 助手可用时读一次只要一百多毫秒，脚本在主进程给 composer-skills 加 2 秒延迟，稳定复现慢读取。
// 运行前在 WSL 内准备工作区（技能数量按实际断言，见 PRD）：
//   mkdir -p /tmp/si-wsl-ws/.claude && cp -r <仓库>/.claude/skills /tmp/si-wsl-ws/.claude/skills
const [productArg, evidenceArg, toolingArg, workspaceArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && workspaceArg,
	"用法：verify-slash-instant-windows.mjs <正式 EXE> <新证据目录> <Playwright> <\\\\wsl.localhost\\…\\WSL 工作区>",
);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "local-profile");
const local = join(evidence, "本地工作区");
const { _electron: electron } = createRequire(join(resolve(toolingArg), "package.json"))("playwright");
const commands = ["/new", "/compact", "/model", "/permission", "/plan", "/goal", "/side", "/rename"];
const loading = "正在读取技能…";
// 打「/」到菜单出现的上限：补全器合并查询 120 毫秒，其余是渲染与 Playwright 往返。
const instant = 500;

let app;
let page;
const results = [];
const steps = [];
const step = (name) => {
	steps.push(name);
	console.log(`[${new Date().toISOString()}] ${name}`);
};
const limit = (promise, label) =>
	Promise.race([
		promise,
		new Promise((_, reject) => globalThis.setTimeout(() => reject(new Error(`${label} 超时`)), 20_000)),
	]);
const by = (id) => page.locator(`#${id}`);
const evaluate = (fn, arg) => limit(page.evaluate(fn, arg), "页面调用");
const host = (fn, arg) => limit(app.evaluate(fn, arg), "主进程调用");
const shot = (name) => page.screenshot({ path: join(evidence, `${name}.png`) });
async function until(check, label, timeout = 30_000) {
	const deadline = Date.now() + timeout;
	for (;;) {
		const value = await check();
		if (value) return value;
		if (Date.now() > deadline) throw new Error(`等待「${label}」超时`);
		await setTimeout(100);
	}
}
// 菜单当前的候选名称（不含分组标题）；收起时为 null。
const menu = () =>
	evaluate(() => {
		const list = document.getElementById("mention-list");
		if (list.hidden) return null;
		return [...list.querySelectorAll(".mention-option .mention-name")].map((node) => node.textContent);
	});
const highlighted = () =>
	evaluate(() => {
		const id = document.getElementById("prompt").getAttribute("aria-activedescendant");
		return id ? document.getElementById(id)?.querySelector(".mention-name")?.textContent : undefined;
	});
const skillNames = (names) => (names ?? []).filter((name) => !commands.includes(name) && name !== loading);

/** 清空输入框后用键盘输入，返回从按键到菜单出现的毫秒数与此时的候选。 */
async function slash(text) {
	await by("prompt").fill("");
	await by("prompt").focus();
	const started = Date.now();
	await page.keyboard.type(text);
	const names = await until(menu, `「${text}」菜单出现`, 10_000);
	return { ms: Date.now() - started, names };
}
async function closeMenu() {
	await by("prompt").press("Escape");
	await by("prompt").fill("");
}
/** 让文件对话框返回指定目录并选为工作区，等到进入对应草稿。返回草稿标识。 */
async function chooseFolder(folder) {
	await host((_electron, value) => {
		globalThis.slashQA.folder = value;
	}, folder);
	const id = await evaluate(() => window.flower.chooseWorkspace());
	await until(() => evaluate((value) => window.flower.state().then((s) => s.draft?.id === value), id), "进入草稿");
	return id;
}
/** 进出一次技能页：渲染层在 managementchange 时清空技能缓存。 */
async function roundTripSkillsPage(change) {
	await by("sidebar-extensions").click();
	await until(
		() => evaluate(() => document.getElementById("workbench").dataset.management === "extensions"),
		"打开技能页",
	);
	if (change) await change();
	await by("settings-close-dialog").click();
	await until(() => evaluate(() => !document.getElementById("workbench").dataset.management), "回到会话");
}

// 证据目录必须是新的：前缀与早先的运行重复时报 EEXIST，不覆盖已有证据。
await mkdir(evidence);
const watchdog = globalThis.setTimeout(() => {
	console.error("看门狗：验收超过 6 分钟");
	app?.process().kill();
	process.exit(3);
}, 360_000);
try {
	await mkdir(local);
	await writeFile(join(local, "说明.md"), "# 本地工作区\n");
	app = await electron.launch({
		executablePath: resolve(productArg),
		chromiumSandbox: true,
		timeout: 30000,
		args: [`--user-data-dir=${profile}`, "--force-device-scale-factor=1"],
	});
	page = await app.firstWindow();
	page.setDefaultTimeout(20_000);
	await host(({ BrowserWindow, dialog, ipcMain }, folder) => {
		BrowserWindow.getAllWindows()[0].setContentSize(1282, 801);
		// 文件对话框返回 slashQA.folder，换工作区时改它。
		globalThis.slashQA = { folder };
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [globalThis.slashQA.folder] });
		dialog.showMessageBox = async () => ({ response: 0 });
		const read = ipcMain._invokeHandlers.get("flower:composer-skills");
		ipcMain._invokeHandlers.set("flower:composer-skills", async (...args) => {
			await new Promise((resolve) => setTimeout(resolve, 2000));
			return read(...args);
		});
	}, workspaceArg);
	await page.waitForFunction(() => window.flower && document.querySelector("#prompt"));
	await page.locator("#new-session:not(:disabled)").waitFor();

	step("阶段 1：首页未选工作区");
	{
		const { ms, names } = await slash("/");
		assert(ms <= instant, `未选工作区时「/」用了 ${ms} ms`);
		assert.deepEqual(names, commands);
		await closeMenu();
		results.push(`首页未选工作区：${ms} ms 列出 ${commands.length} 个命令，没有技能分组`);
	}

	step("阶段 2：WSL 工作区首次打开");
	const draft = await chooseFolder(workspaceArg);
	assert(draft, "没有建出 WSL 工作区草稿");
	{
		const started = Date.now();
		const { ms, names } = await slash("/");
		assert(ms <= instant, `WSL 工作区首次「/」用了 ${ms} ms`);
		assert.deepEqual(names, [...commands, loading]);
		await shot("01-WSL首次-命令与占位");
		const filled = await until(async () => {
			const current = await menu();
			return current && !current.includes(loading) && skillNames(current).length ? current : undefined;
		}, "技能补入");
		const skills = skillNames(filled);
		assert(skills.length >= 24, `只补入 ${skills.length} 个技能`);
		assert.deepEqual(filled.slice(0, commands.length), commands);
		await shot("02-WSL首次-技能补入");
		results.push(
			`WSL 工作区首次「/」：${ms} ms 列出 ${commands.length} 个命令与「${loading}」；不再输入，${Date.now() - started} ms 后自动补入 ${skills.length} 个技能`,
		);
		await closeMenu();
	}

	step("阶段 3：再次打开与新草稿使用缓存");
	{
		const again = await slash("/");
		assert(again.ms <= instant, `再次「/」用了 ${again.ms} ms`);
		assert(!again.names.includes(loading) && skillNames(again.names).length >= 24, "再次打开没有直接显示技能");
		await closeMenu();
		// 对同一目录再选一次会回到当前草稿：先换到本地目录，再选回 WSL 目录，得到同一工作区的新草稿。
		await chooseFolder(local);
		const next = await chooseFolder(workspaceArg);
		assert(next && next !== draft, "没有建出第二个草稿");
		const fresh = await slash("/");
		assert(fresh.ms <= instant, `新草稿「/」用了 ${fresh.ms} ms`);
		assert(!fresh.names.includes(loading) && skillNames(fresh.names).length >= 24, "新草稿没有直接显示技能");
		await shot("03-新草稿-缓存");
		results.push(`同一工作区再次打开 ${again.ms} ms、新草稿 ${fresh.ms} ms，命令与技能同时出现`);
		await closeMenu();
	}

	step("阶段 4：读取中按 Esc，读完不再弹出");
	{
		await roundTripSkillsPage();
		const { names } = await slash("/");
		assert(names.includes(loading), "进出技能页后没有回到读取状态");
		await by("prompt").press("Escape");
		await setTimeout(8000);
		assert.equal(await menu(), null, "读取完成后菜单又弹出");
		assert.equal(await by("prompt").inputValue(), "/");
		results.push("读取中按 Esc 关闭，8 秒后菜单仍关闭，输入框保留「/」");
		await by("prompt").fill("");
	}

	step("阶段 5：读取中输入「/com」与只匹配技能的查询");
	{
		await roundTripSkillsPage();
		const compact = await slash("/com");
		assert(compact.ms <= instant, `读取中「/com」用了 ${compact.ms} ms`);
		// 还没有缓存时可能也有技能匹配「com」，占位行照常跟在命令后面。
		assert.deepEqual(compact.names, ["/compact", loading]);
		await closeMenu();
		await roundTripSkillsPage();
		const only = await slash("/trellis-brai");
		assert.deepEqual(only.names, [loading]);
		const found = await until(async () => {
			const current = await menu();
			return current && !current.includes(loading) ? current : undefined;
		}, "技能匹配结果");
		assert.deepEqual(found, ["/trellis-brainstorm"]);
		await closeMenu();
		await roundTripSkillsPage();
		const none = await slash("/zzz");
		assert.deepEqual(none.names, [loading]);
		await until(async () => (await menu()) === null, "无匹配时收起");
		await closeMenu();
		results.push("读取中「/com」立即列出 /compact 与占位行；「/trellis-brai」先占位后列出技能；「/zzz」读完后收起");
	}

	step("阶段 6：技能补入时高亮保持在原命令上");
	{
		await roundTripSkillsPage();
		const { names } = await slash("/");
		assert(names.includes(loading));
		await by("prompt").press("ArrowDown");
		assert.equal(await highlighted(), "/compact");
		await until(async () => skillNames(await menu()).length, "技能补入");
		assert.equal(await highlighted(), "/compact");
		results.push("高亮移到 /compact 后技能补入，高亮仍在 /compact");
		await closeMenu();
	}

	step("阶段 7：技能页停用后不再列出");
	{
		await roundTripSkillsPage(async () => {
			const id = await evaluate(() => window.flower.state().then((s) => s.selected));
			await evaluate(
				(session) =>
					window.flower.listSkills(session).then(({ skills }) => {
						const entry = skills.find((item) => item.id === "trellis-brainstorm");
						return window.flower.enableSkill(session, entry.ref, false);
					}),
				id,
			);
		});
		await slash("/trellis-brai");
		await until(async () => {
			const current = await menu();
			return current === null || !current.includes(loading);
		}, "读取完成");
		const after = await menu();
		assert(!after?.includes("/trellis-brainstorm"), "停用的技能仍在菜单里");
		await shot("04-停用后");
		results.push("技能页停用 trellis-brainstorm 后回到会话，「/trellis-brai」不再列出它");
		await closeMenu();
	}

	await writeFile(join(evidence, "「斜杠」菜单验收.json"), `${JSON.stringify({ steps, results }, null, 2)}\n`);
	for (const line of results) console.log(`✓ ${line}`);
} catch (error) {
	console.error(`失败于「${steps.at(-1)}」：${error.stack ?? error}`);
	process.exitCode = 1;
	if (page) await shot("失败现场").catch(() => {});
} finally {
	if (app) {
		await host(({ dialog }) => {
			dialog.showMessageBox = async () => ({ response: 0 });
		}).catch(() => {});
		await limit(app.close(), "关闭应用").catch(() => app.process().kill());
	}
	globalThis.clearTimeout(watchdog);
}
