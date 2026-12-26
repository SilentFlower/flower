import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";
import { clickSend } from "./workspace-chip.mjs";

// 技能体系升级的 Windows 实机验收：升级迁移、文件夹技能与脚本、工作区 .claude/skills 与同名覆盖、「/」菜单、
// 新建与编辑、让 AI 帮我写、从 Claude Code 同步、深色与窄窗。
// 先用改动前的候选包按旧方式导入技能并保存计划，再用新候选包打开同一份资料。
// Claude Code 的用户目录用证据目录下的假主目录；WSL 发行版按本机实际情况只读列出，不导入。
const [productArg, evidenceArg, toolingArg, baselineArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && baselineArg,
	"用法：verify-skills-plus-windows.mjs <正式 EXE> <新证据目录> <Playwright> <改动前的 EXE>",
);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "local-profile");
const store = join(profile, "local-workbench");
const workspaceA = join(evidence, "甲工作区");
const workspaceB = join(evidence, "乙工作区");
const fakeHome = join(evidence, "fake-home");
const legacyFile = join(evidence, "旧版周报.md");
const folderSkill = join(evidence, "来源", "qa-report");
const craftSource = join(fakeHome, ".claude", "skills", "craft");
const { _electron: electron } = createRequire(join(resolve(toolingArg), "package.json"))("playwright");
const meetingSkill =
	"---\nname: meeting-notes\ndescription: 整理会议纪要，列出结论与待办。用户要写会议纪要时使用。\n---\n# 会议纪要\n\n1. 按议题列出结论。\n2. 待办写明负责人与日期。\n";

const skillText = (name, description, body, extra = "") =>
	`---\nname: ${name}\ndescription: ${description}\n${extra}---\n${body}`;
async function put(path, text) {
	await mkdir(join(path, ".."), { recursive: true });
	await writeFile(path, text);
}

await mkdir(evidence);
await Promise.all([mkdir(workspaceA), mkdir(workspaceB)]);
await writeFile(join(workspaceA, "说明.md"), "甲工作区资料\n");
await writeFile(join(workspaceB, "说明.md"), "乙工作区资料\n");
await writeFile(legacyFile, skillText("weekly-report", "草拟周报。", "# 周报工作流\n\n内部标记 LEGACY-517。\n"));
await put(
	join(folderSkill, "SKILL.md"),
	skillText(
		"qa-report",
		"运行日报脚本，汇总工作区资料。",
		"# 日报\n\n运行 scripts/report.cmd 得到日报。内部标记 FOLDER-204。\n",
	),
);
await put(join(folderSkill, "scripts", "report.cmd"), "@echo REPORT-QA-42\r\n");
await put(join(folderSkill, "__pycache__", "report.cpython-312.pyc"), "x");
await put(join(craftSource, "SKILL.md"), skillText("craft", "做幻灯片。", "# 幻灯片\n", "allowed-tools: Bash\n"));
await put(join(craftSource, "templates", "a.md"), "A\n");
const pluginRoot = join(fakeHome, ".claude", "plugins", "cache", "tools");
await put(join(pluginRoot, "skills", "beta", "SKILL.md"), skillText("beta", "插件里的技能。", "# beta\n"));
await put(
	join(fakeHome, ".claude", "plugins", "installed_plugins.json"),
	JSON.stringify({ version: 2, plugins: { "tools@market": [{ scope: "user", installPath: pluginRoot }] } }),
);

const requests = [];
const fixture = await startMockModel({
	attachmentReply(messages) {
		const last = messages.at(-1);
		const user = JSON.stringify(messages.findLast(({ role }) => role === "user")?.content ?? "");
		requests.push(user);
		// 压缩上下文的摘要请求把整段对话放进一条用户消息，先于下面的关键字判断。
		if (user.includes("有序会话记录片段")) return { text: "摘要：运行过日报脚本。" };
		if (last.role === "tool") {
			const content = typeof last.content === "string" ? last.content : JSON.stringify(last.content);
			// 读取技能后按「技能目录」运行附带脚本。
			const where = /技能目录：(.+)/.exec(content)?.[1]?.trim();
			if (where && user.includes("运行日报脚本"))
				return { toolCall: { name: "run_command", args: { command: `& "${where}\\scripts\\report.cmd"` } } };
			if (content.includes("REPORT-QA-42")) return { text: "脚本输出：REPORT-QA-42。" };
			return { text: "已完成。" };
		}
		if (user.includes("运行日报脚本")) return { toolCall: { name: "skill", args: { skill: "qa-report" } } };
		if (user.includes("帮我写一个会议纪要技能"))
			return {
				toolCall: {
					name: "write_file",
					args: { path: ".claude/skills/meeting-notes/SKILL.md", content: meetingSkill },
				},
			};
		return { text: "好的，已处理。" };
	},
});

const results = [];
let app;
let page;
const step = (name) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${name}`);
const watchdog = globalThis.setTimeout(() => {
	console.error("验收超时，结束应用进程");
	app?.process().kill();
	process.exit(2);
}, 1_200_000);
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
const qa = (patch) => app.evaluate((_electron, value) => Object.assign(globalThis.skillsQA, value), patch);
const lastBox = () => app.evaluate(() => globalThis.skillsQA.boxes.at(-1));
const row = (key) => page.locator(`#extension-list [data-extension="${key}"]`);
const named = (name) => by("extension-list").getByRole("button", { name, exact: true });

async function launch(executable) {
	app = await electron.launch({
		executablePath: resolve(executable),
		chromiumSandbox: true,
		timeout: 30000,
		args: [`--user-data-dir=${profile}`, "--force-device-scale-factor=1"],
	});
	page = await app.firstWindow();
	page.setDefaultTimeout(20_000);
	await app.evaluate(({ BrowserWindow, dialog }, folder) => {
		BrowserWindow.getAllWindows()[0].setContentSize(1282, 801);
		// 文件对话框返回预设路径；确认框选第一个按钮（旧版「安装」，新版「装为个人技能」）。
		globalThis.skillsQA = { file: "", folder, boxes: [] };
		dialog.showOpenDialog = async (_window, options) => ({
			canceled: false,
			filePaths: [options.properties.includes("openDirectory") ? globalThis.skillsQA.folder : globalThis.skillsQA.file],
		});
		dialog.showMessageBox = async (_window, options) => {
			globalThis.skillsQA.boxes.push({ message: options.message, buttons: options.buttons, detail: options.detail });
			return { response: 0 };
		};
	}, workspaceA);
	await page.waitForFunction(() => window.flower && document.querySelector("#prompt"));
	await page.locator("#new-session:not(:disabled)").waitFor();
}
async function close() {
	await limit(app.close(), "关闭应用").catch(() => app.process().kill());
	app = undefined;
}
async function leavePage() {
	if (await by("settings-close-dialog").isVisible()) await by("settings-close-dialog").click();
	await until(() => evaluate(() => !document.getElementById("workbench").dataset.management), "回到会话");
}
async function skillsPage() {
	await leavePage();
	await by("sidebar-extensions").click();
	await until(
		() => evaluate(() => document.getElementById("workbench").dataset.management === "extensions"),
		"打开技能页",
	);
	await by("extension-list").locator("[data-package-kind]").first().waitFor();
}
async function importMenu(id) {
	// 导入按钮只在列表显示；在详情页时先经面包屑回到列表。
	if (!(await by("extension-import-more").isVisible()))
		await by("extension-crumbs").getByRole("button", { name: "技能与扩展", exact: true }).click();
	await by("extension-import-more").click();
	await by(id).click();
}
async function detailMenu(item) {
	await by("extension-detail-actions")
		.getByRole("button", { name: /^更多操作/ })
		.click();
	await by("extension-package-menu").getByRole("menuitem", { name: item, exact: true }).click();
}
async function select(id) {
	await evaluate((session) => window.flower.selectSession(session), id);
	await until(async () => (await state()).selected === id, "切换会话");
}
/** 发送一条消息，出现审批卡时批准并记下。返回最终记录与审批。 */
async function send(session, text, approvalShot) {
	const history = () => evaluate((id) => window.flower.history(id).catch(() => []), session);
	const before = (await history()).length;
	await by("prompt").fill(text);
	await clickSend(page);
	const approvals = [];
	const record = await until(
		async () => {
			const current = await state();
			if (current.approval?.session === session && !approvals.some(({ id }) => id === current.approval.id)) {
				approvals.push(current.approval);
				await by("write-approval").waitFor();
				if (approvalShot && approvals.length === 1) await shot(approvalShot);
				await by("write-allow").click();
			}
			const rows = await history();
			const last = rows.at(-1);
			return rows.length > before && last && !["queued", "running", "cancelling"].includes(last.status) ? last : undefined;
		},
		`回复：${text}`,
		900,
	);
	return { record, approvals };
}
async function slash(text) {
	await by("prompt").fill(text);
	await by("mention-list").locator(".mention-option").first().waitFor();
	// 「/」先列出命令，技能读完前技能分组只有占位行；等它读完再核对候选。
	await by("mention-list").getByText("正在读取技能…").waitFor({ state: "detached" });
}
async function noOverflow(label, id = "management-page") {
	const [scroll, client] = await evaluate((node) => {
		const element = document.getElementById(node);
		return [element.scrollWidth, element.clientWidth];
	}, id);
	assert(scroll <= client, `${label} 横向溢出 ${scroll} > ${client}`);
}

try {
	step("阶段 0：改动前的候选包按工作区导入技能，保存选用它的计划");
	await launch(baselineArg);
	await evaluate(
		(baseUrl) => window.flower.saveModel({ serviceId: "", name: "本机回环", baseUrl, modelId: "local-test", apiKey: "" }),
		fixture.baseUrl,
	);
	const sessionA = await evaluate(() => window.flower.chooseWorkspace());
	await send(sessionA, "登记甲工作区");
	await qa({ file: legacyFile });
	const legacy = await evaluate((id) => window.flower.installLocalExtension(id, "skill"), sessionA);
	assert.equal(legacy.kind, "skill");
	const workspaceIdA = (await state()).sessions.find(({ id }) => id === sessionA).workspaceId;
	const planId = await evaluate(
		(workspaceId) =>
			window.flower.saveAutomation(undefined, {
				title: "旧技能周报",
				workspaceId,
				prompt: "整理本周周报",
				frequency: "daily",
				time: "03:00",
				weekday: 0,
				writeMode: "read",
				skill: "weekly-report",
			}),
		workspaceIdA,
	);
	await close();

	step("阶段 1：升级迁移");
	await launch(productArg);
	await select(sessionA);
	await skillsPage();
	const legacyRow = named("weekly-report");
	assert.equal(await legacyRow.getAttribute("data-package-place"), "stored");
	assert.equal(
		await by("extension-list").getByRole("switch", { name: "启用 weekly-report" }).getAttribute("aria-checked"),
		"true",
	);
	assert.doesNotMatch(await readFile(join(store, "local-extensions.json"), "utf8"), /weekly-report/);
	await shot("01-迁移后的旧技能");
	const run = await evaluate((id) => window.flower.runAutomation(id), planId);
	const finished = await until(
		async () =>
			(await evaluate(() => window.flower.automationState())).runs.find(
				(item) => item.id === run && !["queued", "starting", "running"].includes(item.status),
			),
		"计划没有结束",
		600,
	);
	assert.equal(finished.status, "succeeded");
	assert(
		requests.some((user) => user.includes("整理本周周报") && user.includes("LEGACY-517")),
		"计划请求没有带上技能",
	);
	results.push(
		"改动前候选包按工作区导入的技能升级后显示为「工作区技能」、已启用，local-extensions.json 不再含技能；选用它的计划照常成功，请求带技能正文",
	);

	step("阶段 2：从文件夹导入个人技能，另一个工作区运行其中的脚本");
	await qa({ folder: workspaceB });
	const sessionB = await evaluate(() => window.flower.chooseWorkspace());
	await until(async () => (await state()).selected === sessionB, "选中乙工作区");
	await skillsPage();
	assert.equal(await legacyRow.count(), 0, "旧技能只在原工作区可见");
	await qa({ folder: folderSkill });
	await importMenu("skill-import-folder");
	await by("extension-status").filter({ hasText: "已导入「qa-report」，跳过 1 项缓存、版本库或链接。" }).waitFor();
	const box = await lastBox();
	assert.deepEqual(box.buttons, ["装为个人技能", "装到「乙工作区」", "取消"]);
	assert.match(box.detail, /共 2 个文件，跳过 1 项/);
	await named("qa-report").click();
	await by("skill-file-list").getByText("scripts/report.cmd", { exact: true }).waitFor();
	assert.match(await by("skill-location").innerText(), /local-workbench\\skills\\/);
	assert.equal(await by("extension-heading").locator(".package-type").textContent(), "个人技能");
	await shot("02-文件夹技能详情");
	await leavePage();
	const scripted = await send(sessionB, "运行日报脚本", "03-脚本命令审批");
	assert.equal(scripted.approvals.length, 1);
	assert.equal(scripted.approvals[0].category, "command");
	assert.match(scripted.record.text, /REPORT-QA-42/);
	assert(scripted.record.steps.some(({ toolName }) => toolName === "skill"));
	results.push(
		"从文件夹导入为个人技能（确认框可选个人或当前工作区，写明跳过 1 项缓存）；在另一个工作区里模型读取技能后经命令审批运行 scripts/report.cmd",
	);

	step("阶段 3：工作区 .claude/skills 自动生效并覆盖同名个人技能");
	await put(
		join(workspaceB, ".claude", "skills", "qa-report", "SKILL.md"),
		skillText("qa-report", "仓库版日报。", "# 仓库版日报\n"),
	);
	await skillsPage();
	const projectRow = row("project:qa-report");
	await projectRow.waitFor();
	assert.equal(await projectRow.getAttribute("data-package-place"), "project");
	const shadowed = by("extension-list")
		.locator("[data-package-kind='skill']")
		.filter({ hasText: "被同名的工作区技能覆盖" });
	assert.equal(await shadowed.count(), 1);
	await shot("04-工作区技能覆盖个人技能");
	const place = async () =>
		(await evaluate((id) => window.flower.composerSkills(id), sessionB)).find(({ id }) => id === "qa-report").place;
	assert.equal(await place(), "project");
	await projectRow.click();
	await by("extension-detail-toggle").click();
	await by("extension-status").filter({ hasText: "已停用" }).waitFor();
	assert.equal(await place(), "personal");
	await by("extension-detail-toggle").click();
	await by("extension-status").filter({ hasText: "已启用" }).waitFor();
	assert.equal(await place(), "project");
	await by("extension-detail-actions")
		.getByRole("button", { name: /^更多操作/ })
		.click();
	assert.deepEqual(await by("extension-package-menu").getByRole("menuitem").allInnerTexts(), [
		"编辑",
		"打开文件夹",
		"复制为个人技能",
	]);
	await page.keyboard.press("Escape");
	results.push(
		"工作区 .claude/skills 不用导入即列为「工作区技能」，同名个人技能注明被覆盖；停用后个人技能接替，重新启用后恢复；菜单没有「删除」",
	);

	step("阶段 4：「/」菜单");
	await leavePage();
	await slash("/com");
	const compact = by("mention-list").locator(".mention-option").filter({ hasText: "/compact" });
	await compact.waitFor();
	assert.deepEqual(await by("mention-list").locator(".mention-group").allInnerTexts(), ["命令"]);
	await shot("05-斜杠菜单-命令");
	await by("prompt").press("Enter");
	await page.getByText("已压缩上下文", { exact: false }).first().waitFor();
	assert.equal(await by("prompt").inputValue(), "");
	await slash("/权限");
	await by("mention-list").locator(".mention-option").filter({ hasText: "/permission" }).waitFor();
	await by("prompt").press("Enter");
	await by("write-mode-picker").waitFor();
	await page.keyboard.press("Escape");
	await by("write-mode-picker").waitFor({ state: "hidden" });
	// 逐字快速输入：列表刚打开时连续按键，技能仍要列出。
	await by("prompt").fill("");
	await by("prompt").pressSequentially("/qa", { delay: 30 });
	await by("mention-list").locator(".mention-option").filter({ hasText: "/qa-report" }).waitFor();
	assert.deepEqual(await by("mention-list").locator(".mention-group").allInnerTexts(), ["技能"]);
	await shot("06-斜杠菜单-技能");
	await by("prompt").press("Enter");
	await by("composer-skill").getByText("技能 · qa-report").waitFor();
	await send(sessionB, "用仓库技能整理");
	const selectedNote = requests.findLast((user) => user.includes("用仓库技能整理"));
	assert.match(selectedNote, /本轮所选工作流技能资料/);
	assert.match(selectedNote, /技能目录：\.claude\/skills\/qa-report/);
	await by("prompt").fill("请看 /com");
	await setTimeout(500);
	assert(await by("mention-list").isHidden(), "行中的「/」不弹出菜单");
	await slash("/mo");
	await by("prompt").press("Escape");
	await by("mention-list").waitFor({ state: "hidden" });
	assert.equal(await by("prompt").inputValue(), "/mo");
	await by("prompt").fill("");
	results.push(
		"「/com」选中执行压缩，「/权限」打开权限选择；「/qa」选中技能后出现技能标签，请求带技能正文与 .claude/skills 目录；行中「/」不弹出，Esc 关闭后文字保留",
	);

	step("阶段 5：新建与编辑技能");
	await skillsPage();
	await importMenu("skill-new");
	assert.equal(await by("extension-crumbs").innerText(), "技能与扩展\n›\n新建技能");
	await by("skill-name").fill("Bad Name");
	await by("skill-description").fill("核对发票。");
	await by("skill-body").fill("# 核对\n\n1. 核对金额。\n");
	await by("skill-form").getByRole("button", { name: "保存", exact: true }).click();
	await by("skill-form-status").filter({ hasText: "名称只能用小写英文、数字和连字符" }).waitFor();
	await by("skill-name").fill("invoice-check");
	await page.locator("#skill-scope label", { hasText: "当前工作区" }).click();
	assert.match(await by("skill-scope-desc").innerText(), /\.claude\/skills/);
	await shot("07-新建技能表单");
	await by("skill-form").getByRole("button", { name: "保存", exact: true }).click();
	await by("extension-status").filter({ hasText: "已保存「invoice-check」。" }).waitFor();
	assert.match(await readFile(join(workspaceB, ".claude", "skills", "invoice-check", "SKILL.md"), "utf8"), /核对发票/);
	await detailMenu("编辑");
	await by("skill-description").fill("核对发票与报销。");
	await by("skill-form").getByRole("button", { name: "保存", exact: true }).click();
	await by("extension-description").filter({ hasText: "核对发票与报销。" }).waitFor();
	// 同名拒绝；有未保存的修改时 Esc 先确认。
	await by("extension-crumbs").getByRole("button", { name: "技能与扩展", exact: true }).click();
	await importMenu("skill-new");
	await by("skill-name").fill("qa-report");
	await by("skill-description").fill("重复。");
	await by("skill-body").fill("x");
	await page.locator("#skill-scope label", { hasText: "当前工作区" }).click();
	await by("skill-form").getByRole("button", { name: "保存", exact: true }).click();
	await by("skill-form-status").filter({ hasText: "工作区已有同名技能「qa-report」" }).waitFor();
	await by("skill-body").press("Escape");
	await by("confirm-dialog").waitFor();
	await by("confirm-apply").click();
	await by("extension-install").waitFor();
	results.push(
		"新建表单：不合规名称与同名写明原因；存到当前工作区后 .claude/skills/invoice-check/SKILL.md 出现；编辑说明后详情更新；有未保存修改时 Esc 先确认",
	);

	step("阶段 6：让 AI 帮我写");
	await importMenu("skill-write-ai");
	await by("composer-skill").getByText("技能 · 创建技能").waitFor();
	const writer = (await state()).selected;
	assert.notEqual(writer, sessionB);
	await by("prompt").fill("/re");
	const rename = by("mention-list").locator(".mention-option").filter({ hasText: "/rename" });
	await rename.waitFor();
	assert.equal(await rename.getAttribute("aria-disabled"), "true");
	assert.match(await rename.innerText(), /发送第一条消息后可用/);
	await by("prompt").press("Escape");
	const written = await send(writer, "帮我写一个会议纪要技能");
	assert.equal(written.record.status, "succeeded");
	assert.match(
		requests.findLast((user) => user.includes("会议纪要")),
		/# 创建技能/,
	);
	assert.match(await readFile(join(workspaceB, ".claude", "skills", "meeting-notes", "SKILL.md"), "utf8"), /会议纪要/);
	await skillsPage();
	await row("project:meeting-notes").click();
	await detailMenu("复制为个人技能");
	await by("extension-status").filter({ hasText: "已复制为个人技能「meeting-notes」，所有工作区可用。" }).waitFor();
	// 不带会话时列出的就是个人与内置技能，即所有工作区都能用的部分。
	const shared = (await evaluate(() => window.flower.listSkills())).skills;
	assert.ok(shared.some(({ id, place }) => id === "meeting-notes" && place === "personal"));
	results.push(
		`「让 AI 帮我写」新开会话并选用「创建技能」，草稿里「/rename」停用并写原因；AI 写出 .claude/skills/meeting-notes/SKILL.md（审批 ${written.approvals.length} 次），复制为个人技能后不选工作区也列出`,
	);

	step("阶段 7：从 Claude Code 同步");
	await app.evaluate(({ app: electronApp }, home) => {
		const original = electronApp.getPath.bind(electronApp);
		electronApp.getPath = (name) => (name === "home" ? home : original(name));
	}, fakeHome);
	const group = (heading) =>
		by("skill-sync-list")
			.locator("section")
			.filter({ has: page.getByRole("heading", { name: heading, exact: true }) });
	await importMenu("skill-sync-open");
	await group("Windows").locator("label", { hasText: "craft" }).waitFor({ timeout: 60_000 });
	const wsl = by("skill-sync-list")
		.locator("section")
		.filter({ has: page.locator("h3", { hasText: /^WSL（/ }) });
	const wslRows = await wsl.locator("label").count();
	const wslNotes = await wsl.locator(".skill-sync-unavailable").allInnerTexts();
	assert(wslRows > 0 || wslNotes.length > 0, "没有列出 WSL 来源");
	await shot("08-同步预览");
	await group("Windows").locator("label", { hasText: "craft" }).locator("input").check();
	await group("Windows · 插件 tools").locator("label", { hasText: "beta" }).locator("input").check();
	assert.equal(await by("skill-sync-apply").innerText(), "同步 2 项");
	await by("skill-sync-apply").click();
	await by("extension-status").filter({ hasText: "已同步 2 项。" }).waitFor();
	await put(
		join(craftSource, "SKILL.md"),
		skillText("craft", "做幻灯片，含导出。", "# 幻灯片\n", "allowed-tools: Bash\n"),
	);
	await importMenu("skill-sync-open");
	const craftRow = group("Windows").locator("label", { hasText: "craft" });
	await craftRow.getByText("已同步，勾选后覆盖").waitFor({ timeout: 60_000 });
	await craftRow.locator("input").check();
	await by("skill-sync-apply").click();
	await by("extension-status").filter({ hasText: "覆盖 1 项。" }).waitFor();
	const craft = by("extension-list")
		.locator("[data-package-kind='skill']")
		.filter({ hasText: "Windows · 做幻灯片，含导出。" });
	await craft.click();
	await by("extension-identity").getByText("同步自 Windows", { exact: false }).waitFor();
	await detailMenu("编辑");
	await by("skill-body").fill("# 幻灯片\n\n改过的正文。\n");
	await by("skill-form").getByRole("button", { name: "保存", exact: true }).click();
	await by("extension-skill-text").getByText("改过的正文。").waitFor();
	const location = await by("skill-location").innerText();
	assert.match(await readFile(join(location, "SKILL.md"), "utf8"), /allowed-tools: Bash/);
	await rm(craftSource, { recursive: true });
	await detailMenu("重新同步");
	await by("extension-status").filter({ hasText: "来源已不存在" }).waitFor();
	await by("extension-skill-text").getByText("改过的正文。").waitFor();
	results.push(
		`从 Claude Code 同步：Windows 用户目录与插件的技能勾选后成为个人技能，WSL 列出 ${wslRows} 个技能${wslNotes.length ? `（${wslNotes.join("；")}）` : ""}；来源改动后再同步覆盖；编辑后其他 YAML 头字段保留；来源删除后重新同步写明原因并保留副本`,
	);

	step("阶段 8：深色与窄窗");
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(660, 760));
	await evaluate(() => window.flowerTheme.apply({ ...window.flowerTheme.saved, mode: "dark" }));
	await until(
		() => evaluate(() => innerWidth === 660 && document.documentElement.dataset.scheme === "dark"),
		"切换深色窄窗",
	);
	await skillsPage();
	await noOverflow("窄窗技能列表");
	await shot("09-技能列表-深色窄窗");
	await named("qa-report").first().click();
	await noOverflow("窄窗技能详情");
	await by("extension-crumbs").getByRole("button", { name: "技能与扩展", exact: true }).click();
	await importMenu("skill-new");
	await noOverflow("窄窗技能表单");
	await shot("10-技能表单-深色窄窗");
	await by("skill-cancel").click();
	await importMenu("skill-sync-open");
	// 阶段 7 已删掉 craft 的来源，Windows 用户目录下不再有技能，只剩插件分组。
	await group("Windows · 插件 tools").waitFor({ timeout: 60_000 });
	await noOverflow("窄窗同步预览", "skill-sync-dialog");
	await shot("11-同步预览-深色窄窗");
	await by("skill-sync-dialog").getByRole("button", { name: "取消", exact: true }).click();
	await select(sessionB);
	await leavePage();
	await slash("/");
	const [right, width] = await evaluate(() => [
		document.getElementById("mention-list").getBoundingClientRect().right,
		innerWidth,
	]);
	assert(right <= width, `「/」菜单超出窗口 ${right} > ${width}`);
	await noOverflow("窄窗会话", "workbench");
	await shot("12-斜杠菜单-深色窄窗");
	await by("prompt").press("Escape");
	await by("prompt").fill("");
	results.push("深色主题、660 像素窄窗下技能列表、详情、表单、同步预览与「/」菜单没有横向溢出");

	await writeFile(join(evidence, "技能体系升级验收.json"), `${JSON.stringify({ results }, null, "\t")}\n`);
	console.log(results.join("\n"));
	console.log("全部通过");
} catch (error) {
	console.error(error);
	await page?.screenshot({ path: join(evidence, "失败.png") }).catch(() => {});
	await writeFile(
		join(evidence, "技能体系升级验收.json"),
		`${JSON.stringify({ results, error: String(error) }, null, "\t")}\n`,
	).catch(() => {});
	process.exitCode = 1;
} finally {
	if (app) await limit(app.close(), "关闭应用").catch(() => app.process().kill());
	await fixture.close();
	globalThis.clearTimeout(watchdog);
}
