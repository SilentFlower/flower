import assert from "node:assert/strict";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";
import { clickSend } from "./workspace-chip.mjs";

// 伙伴的 Windows 实机验收：侧栏「伙伴」分组（空状态、「＋」与模板库、内置插画头像、上传图片、选模型）；
// 点侧栏伙伴先选文件夹再开伙伴草稿（新对话页的伙伴标识、标题栏、输入框提示、只读档、固定模型）；首条走伙伴的模型并带伙伴身份，
// 会话行带头像、回复以伙伴署名；伙伴自己记笔记，编辑表单里改与删笔记，版本历史里恢复；重启后整理合并重复笔记，「撤销整理」回到整理前；
// 「⋯ → 新对话」与普通「新建会话」；
// 「/」菜单「选择模型」写明伙伴固定模型；右栏有未保存的编辑时从侧栏开对话先确认；
// 分组排序、超过 5 位的「全部 N 位」、整组收起重启后保持、窄侧栏只显示头像；
// 伙伴页的专属技能（新建、编辑、导入、停用，未保存离开先确认）与参考资料（PDF、Word、Excel、Markdown，扫描件拒收，查看与重新读取），
// 伙伴私聊的「/」菜单与查阅参考资料；
// 伙伴页「自动化」一节与由伙伴执行的自动化（新建预选执行者与权限、换执行者改权限与技能、计划行头像、运行走伙伴的模型与技能、
// 会话行头像与署名、侧栏点伙伴不打开它）；
// Flower 把事当场交给伙伴（往来卡片、等待说明、审批卡出现在发起对话并写明伙伴、查看过程、停止）；
// 删除伙伴后对话保留并回到 Flower 署名，专属技能与参考资料一并删除，它执行的自动化暂停并标「执行者已删除」；深色 660 窄窗不溢出。
// 参考资料夹具在 WSL 里用 `node testing/knowledge-fixtures.mjs <目录>` 生成（Windows 侧没有 jszip、ExcelJS）。
const [productArg, evidenceArg, toolingArg, fixturesArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && fixturesArg,
	"用法：verify-partners-windows.mjs <正式 EXE> <新证据目录> <Playwright> <参考资料夹具目录>",
);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "local-profile");
const workspace = join(evidence, "工作区");
const avatarFile = join(evidence, "头像.png");
// 夹具复制进证据目录：重新读取的验收要改其中的 Markdown，不动原夹具。
const knowledgeFiles = join(evidence, "参考资料");
const skillSource = join(evidence, "技能来源", "lint-rules");
const { _electron: electron } = createRequire(join(resolve(toolingArg), "package.json"))("playwright");

await mkdir(workspace, { recursive: true });
await writeFile(join(workspace, "notes.txt"), "行动项：核对库存清单。\n");
await cp(resolve(fixturesArg), knowledgeFiles, { recursive: true });
await mkdir(join(skillSource, "scripts"), { recursive: true });
await writeFile(
	join(skillSource, "SKILL.md"),
	"---\nname: lint-rules\ndescription: 按团队规则检查代码风格\n---\n# 检查\n\n运行 scripts/check.cmd。\n",
);
await writeFile(join(skillSource, "scripts", "check.cmd"), "@echo lint ok\r\n");
// 4×4 的不透明 PNG，真实 Electron 会解码、裁成正方形后保存。
await writeFile(
	avatarFile,
	Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEElEQVR4nGPQ6w6HIwbiOAC3sxEBvcZG2wAAAABJRU5ErkJggg==",
		"base64",
	),
);

const text = (message) =>
	typeof message?.content === "string"
		? message.content
		: (message?.content ?? []).map((part) => part.text ?? "").join("");
const callOf = (messages) => ({
	system: text(messages.find(({ role }) => role === "system" || role === "developer")),
	user: text(messages.findLast(({ role }) => role === "user")),
	last: messages.at(-1),
	// 最近一条用户消息之后的工具结果，按它判断同一轮走到了第几步。
	results: messages
		.slice(messages.findLastIndex(({ role }) => role === "user") + 1)
		.filter(({ role }) => role === "tool"),
});
// 主服务回答普通会话（按 mainReply）；快速服务只给选了它的伙伴用，按 fastReply 回复。
const main = [];
const fast = [];
let mainReply = () => ({ text: "Flower 已回答。" });
let fastReply = () => ({ text: "收到。" });
const primary = await startMockModel({
	attachmentReply(messages, tools) {
		const call = { ...callOf(messages), tools: tools.map(({ function: spec }) => spec) };
		main.push(call);
		return mainReply(call);
	},
	// 整理伙伴笔记走当前模型（主服务）：验收段准备的重复笔记合并掉，其余原样交回。
	tidyReply(body) {
		const notes = body
			.split("\n")
			.filter((line) => /^p\d+ /.test(line))
			.map((line) => line.replace(/^p\d+ /, ""));
		return { text: JSON.stringify({ notes: notes.filter((note) => note !== "每周一核对库存清单") }) };
	},
});
const secondary = await startMockModel({
	model: "fast-model",
	attachmentReply(messages, tools) {
		const call = { ...callOf(messages), tools: tools.map(({ function: spec }) => spec) };
		fast.push(call);
		return fastReply(call);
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
}, 600_000);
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
const partnerRow = (name) => page.locator("#sidebar-partner-list .sidebar-partner", { hasText: name });
/** 侧栏分组里看得见的伙伴名字，自上而下。 */
const sidebarNames = () =>
	evaluate(() =>
		[...document.querySelectorAll("#sidebar-partner-list .sidebar-partner")]
			.filter((row) => row.checkVisibility())
			.map((row) => row.querySelector(".sidebar-partner-name").textContent),
	);
const idle = () =>
	until(async () => {
		const { sessions } = await state();
		return sessions.length > 0 && sessions.every(({ busy, indicator }) => !busy && indicator !== "running");
	}, "等待任务结束");
async function send(input, calls) {
	const before = calls.length;
	await by("prompt").fill(input);
	await clickSend(page);
	await until(() => calls.length > before, `「${input}」发出`);
	await idle();
}
async function chooseTheme(trigger, label) {
	await by(trigger).click();
	await page.getByRole("option", { name: label, exact: true }).click();
}
/** 右栏文件页的 Monaco 编辑器内容与是否可编辑。 */
const viewer = () => page.frames().find((frame) => frame.url().includes("code-viewer.html"));
const editor = () =>
	limit(
		viewer().evaluate(() => {
			if (!window.monaco) return {};
			const item = window.monaco.editor.getEditors().find((entry) => entry.getContainerDomNode().closest("#code"));
			return {
				value: item?.getModel()?.getValue(),
				readOnly: item?.getOption(window.monaco.editor.EditorOption.readOnly),
			};
		}),
		"读取编辑器",
	);
/** 侧栏伙伴行的「⋯」菜单。 */
async function partnerMenu(name, item) {
	await partnerRow(name).hover();
	await partnerRow(name).locator(".sidebar-partner-more").click();
	await page.getByRole("menuitem", { name: item, exact: true }).click();
}
/** 内置头像在预览或头像节点里的编号，上传的图片返回 "blob"。 */
const avatarOf = (locator) =>
	locator
		.locator("img")
		.getAttribute("src")
		.then((src) => (src.startsWith("blob:") ? "blob" : src.match(/(a\d\d)\.webp$/)?.[1]));
async function noOverflow(label, ids) {
	const sizes = await evaluate(
		(names) =>
			names.map((id) => {
				const element = document.getElementById(id);
				return [id, element.scrollWidth, element.clientWidth];
			}),
		ids,
	);
	for (const [id, scroll, client] of sizes) assert(scroll <= client, `${label} ${id} 横向溢出 ${scroll} > ${client}`);
}

async function boot() {
	app = await electron.launch({
		executablePath: resolve(productArg),
		chromiumSandbox: true,
		timeout: 30000,
		args: [`--user-data-dir=${profile}`, "--force-device-scale-factor=1"],
	});
	page = await app.firstWindow();
	page.setDefaultTimeout(20_000);
	await app.evaluate(
		({ BrowserWindow, dialog }, { folder }) => {
			BrowserWindow.getAllWindows()[0].setContentSize(1282, 801);
			// 打开文件对话框按队列应答：头像图片、技能文件夹或一组参考资料（数组），其余给工作区目录。
			globalThis.partnerQA = { folder, files: [] };
			dialog.showOpenDialog = async () => ({
				canceled: false,
				filePaths: [globalThis.partnerQA.files.shift() ?? globalThis.partnerQA.folder].flat(),
			});
			dialog.showMessageBox = async () => ({ response: 0 });
		},
		{ folder: workspace },
	);
	await page.waitForFunction(() => window.flower && document.querySelector("#prompt"));
	await page.locator("#new-session:not(:disabled)").waitFor();
}

try {
	step("准备：启动候选包，配置主服务与快速服务");
	await boot();
	await evaluate(
		(baseUrl) => window.flower.saveModel({ serviceId: "", name: "快速服务", baseUrl, modelId: "fast-model", apiKey: "" }),
		secondary.baseUrl,
	);
	await evaluate(
		(baseUrl) => window.flower.saveModel({ serviceId: "", name: "主服务", baseUrl, modelId: "local-test", apiKey: "" }),
		primary.baseUrl,
	);

	step("一、侧栏「伙伴」分组：在「技能与扩展」之后；没有伙伴时只有「从模板新建一位伙伴」；从「代码审查」模板新建");
	assert.equal(await page.locator("#sidebar-partners").count(), 0, "原「伙伴」导航入口已去掉");
	assert(
		await evaluate(() => {
			const group = document.getElementById("sidebar-partner-group");
			return (
				group.previousElementSibling.classList.contains("sidebar-workflows") &&
				group.nextElementSibling.classList.contains("session-list")
			);
		}),
		"分组在「技能与扩展」与会话列表之间",
	);
	await by("partner-group-empty").click();
	await by("partner-library").waitFor();
	assert.deepEqual(
		await page.locator("#partner-library [data-template]").evaluateAll((rows) => rows.map((row) => row.dataset.template)),
		["review", "test", "docs", "research", "blank"],
	);
	assert.deepEqual(await page.locator("#partner-library [data-template] strong").allTextContents(), [
		"代码审查",
		"测试",
		"文档",
		"调研",
		"空白伙伴",
	]);
	assert.deepEqual(await page.locator('#partner-library [data-part="template-note"]').allTextContents(), [
		"只读",
		"可写文件",
		"可写文件",
		"只读",
	]);
	await page.locator('#partner-library [data-template="review"]').click();
	await by("partner-form").waitFor();
	assert.equal(await by("partner-name").inputValue(), "代码审查");
	assert.match(await by("partner-persona").inputValue(), /你擅长代码审查/);
	assert.equal(await by("partner-write-mode-choice").textContent(), "只读");
	assert.equal(await avatarOf(by("partner-avatar-preview")), "a01");
	assert.equal(await page.locator('#partner-presets [aria-checked="true"]').getAttribute("data-preset"), "a01");
	assert.equal(await page.locator("#partner-presets .partner-preset").count(), 12);
	await shot("01-模板表单");
	await page.locator("#partner-form [type=submit]").click();
	await page.locator("#partner-form-status", { hasText: "已保存「代码审查」" }).waitFor();
	assert.equal(await by("partner-heading").textContent(), "编辑「代码审查」");
	await partnerRow("代码审查").waitFor();
	assert(await by("partner-chat").isVisible(), "新建后没有「开始对话」");
	assert.equal(await avatarOf(partnerRow("代码审查")), "a01");
	// 空白新建：缺省头像是第一张没被用过的通用头像 a05；同名被拒；取消回模板库。「＋」是菜单：新建伙伴、新建群聊。
	await by("partner-add").click();
	assert.deepEqual(await page.locator("#partner-row-menu [role=menuitem]").allTextContents(), ["新建伙伴", "新建群聊"]);
	await page.getByRole("menuitem", { name: "新建伙伴", exact: true }).click();
	await by("partner-library").waitFor();
	await page.locator('#partner-library [data-template="blank"]').click();
	await by("partner-form").waitFor();
	assert.equal(await avatarOf(by("partner-avatar-preview")), "a05");
	await page.locator('#partner-presets button[data-preset="a08"]').click();
	assert.equal(await avatarOf(by("partner-avatar-preview")), "a08");
	await by("partner-name").fill("代码审查");
	await page.locator("#partner-form [type=submit]").click();
	await page.locator("#partner-form-status", { hasText: "已有叫「代码审查」的伙伴" }).waitFor();
	await by("partner-cancel").click();
	await page.locator("#confirm-dialog").waitFor();
	await by("confirm-apply").click();
	await by("partner-library").waitFor();
	await page.keyboard.press("Escape");
	await by("partner-settings").waitFor({ state: "hidden" });
	results.push(
		"侧栏「伙伴」分组在「技能与扩展」之后、原导航入口已去掉；空状态打开模板库（代码审查、测试、文档、调研、空白伙伴）；从「代码审查」新建预填名字、人设、只读与 a01 插画头像，12 张内置头像可选；保存后留在表单并出现在侧栏；空白新建缺省 a05、可换，同名写明原因，取消回模板库",
	);

	step("二、「⋯ → 编辑」：上传图片头像、选快速服务的模型");
	await limit(
		app.evaluate((_electron, file) => {
			globalThis.partnerQA.files.push(file);
		}, avatarFile),
		"准备头像文件",
	);
	await partnerMenu("代码审查", "编辑");
	await by("partner-form").waitFor();
	assert.equal(await by("partner-heading").textContent(), "编辑「代码审查」");
	await by("partner-image").click();
	await page.locator("#partner-avatar-preview img[src^='blob:']").waitFor();
	assert.equal(await page.locator('#partner-presets [aria-checked="true"]').count(), 0);
	await chooseTheme("partner-model-choice", "快速服务 · fast-model");
	await page.locator("#partner-form [type=submit]").click();
	await page.locator("#partner-form-status", { hasText: "已保存「代码审查」" }).waitFor();
	await partnerRow("代码审查").locator(".partner-avatar img[src^='blob:']").waitFor();
	await shot("02-图片头像");
	await by("partner-cancel").click();
	await by("partner-settings").waitFor({ state: "hidden" });
	results.push(
		"上传的图片裁成正方形保存，预览与侧栏都显示图片，内置头像不再选中；选了快速服务的 fast-model；编辑时「取消」回工作台",
	);

	step("三、点侧栏伙伴：先选文件夹，打开伙伴草稿：新对话页的伙伴标识、标题栏、输入框提示、只读档与固定模型");
	await partnerRow("代码审查").getByRole("button", { name: "和 代码审查 对话" }).click();
	await by("prompt").waitFor();
	await page.locator("#title-partner", { hasText: "代码审查" }).waitFor();
	await by("home-partner").waitFor();
	assert.equal(await by("home-partner-name").textContent(), "代码审查");
	assert.equal(await by("home-partner-intro").textContent(), "审查改动，指出问题与风险");
	assert(await page.locator("#empty .home-identity").isHidden(), "伙伴草稿不显示 Flower 标识");
	assert.equal(await partnerRow("代码审查").getAttribute("aria-current"), "true");
	assert.equal(await by("prompt").getAttribute("placeholder"), "给 代码审查 发消息…");
	assert.equal(await by("write-mode-name").textContent(), "只读");
	assert.equal(await by("model").textContent(), "fast-model");
	assert(await by("model-picker-open").isDisabled());
	// 「/」菜单的「选择模型」同样停用，并写明是伙伴固定了模型，不是工作台没就绪。
	await by("prompt").fill("/mo");
	const modelCommand = by("mention-list").locator(".mention-option").filter({ hasText: "/model" });
	await modelCommand.waitFor();
	assert.equal(await modelCommand.getAttribute("aria-disabled"), "true");
	assert.match(await modelCommand.innerText(), /这位伙伴固定用「快速服务 · fast-model」，可在伙伴页修改/);
	await by("prompt").press("Escape");
	await by("prompt").fill("");
	await shot("03-伙伴草稿");
	results.push(
		"没有可用工作区时点侧栏伙伴先选文件夹；伙伴草稿的新对话页显示伙伴头像、名字与简介，不显示 FLOWER；侧栏该行高亮；标题栏带头像与名字，输入框提示「给 代码审查 发消息…」，权限为只读，模型按钮显示 fast-model 且不能切换，「/model」写明伙伴固定了模型",
	);

	step("四、首条：走伙伴的模型并带伙伴身份；会话行带头像，回复以伙伴署名；伙伴自己记笔记");
	fastReply = ({ last }) =>
		last.role === "tool"
			? { text: "已记下这个约定。" }
			: { toolCall: { name: "memory", args: { action: "save", text: "库存清单每周一核对" } } };
	await send("库存清单每周一要核对", fast);
	assert.match(fast[0].system, /【伙伴身份】在这条对话里，你是用户的伙伴「代码审查」/);
	assert.equal(main.length, 0);
	await page.locator(".session-row .session-partner .partner-avatar img").first().waitFor();
	await page.locator(".assistant-head h2", { hasText: "代码审查" }).last().waitFor();
	fastReply = () => ({ text: "收到。" });
	await send("继续", fast);
	assert.match(fast.at(-1).system, /【你的笔记】[\s\S]*- p1 库存清单每周一核对/);
	await shot("04-伙伴对话");
	results.push(
		"首条发往快速服务，系统提示带伙伴身份；会话行带图片头像，回复署名「代码审查」；伙伴没等用户说「记住」就记下 p1，下一轮提示带上",
	);

	step("五、编辑表单里的笔记：编辑与删除");
	await partnerMenu("代码审查", "编辑");
	await page.locator('#partner-notes-list [data-entry="p1"]').waitFor();
	await page.getByRole("button", { name: "编辑笔记 p1" }).click();
	await page.getByRole("textbox", { name: "笔记 p1" }).fill("库存清单每周一上午核对");
	await page.getByRole("textbox", { name: "笔记 p1" }).press("Enter");
	await page.locator("#partner-notes-list .partner-note-text", { hasText: "库存清单每周一上午核对" }).waitFor();
	await shot("05-笔记");
	await page.getByRole("button", { name: "删除笔记 p1" }).click();
	await page.locator("#partner-notes-list .partner-notes-empty").waitFor();
	// 编辑与删除前各留一版：版本历史最新的在前，恢复「修改 p1 前」回到编辑前的文字。
	await by("partner-notes-history").click();
	assert.equal(await by("partner-notes-history").getAttribute("aria-expanded"), "true");
	// 按当前页面取：重启后 page 换成新的窗口，旧定位器会指向已关闭的页面。
	const versionRows = () => page.locator("#partner-versions-list .partner-version summary");
	await until(async () => (await versionRows().count()) === 2, "版本历史列出 2 个版本");
	const edits = await versionRows().allTextContents();
	assert.match(edits[0], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} · 删除 p1 前 · 1 条$/);
	assert.match(edits[1], / · 修改 p1 前 · 1 条$/);
	const edited = page.locator("#partner-versions-list .partner-version", { hasText: "修改 p1 前" });
	await edited.locator("summary").click();
	await edited.locator(".partner-note-text", { hasText: "库存清单每周一核对" }).waitFor();
	await edited.getByRole("button", { name: /^恢复到 .+ 的版本$/ }).click();
	await by("confirm-dialog").waitFor();
	assert.match(await by("confirm-dialog").textContent(), /恢复到这个版本？[\s\S]*当前没有笔记。/);
	await by("confirm-apply").click();
	await page.locator("#partner-notes-list .partner-note-text", { hasText: "库存清单每周一核对" }).waitFor();
	await page.locator("#partner-notes-status", { hasText: /^已恢复到 .+ 的版本。$/ }).waitFor();
	await shot("05a-版本历史");
	await by("partner-cancel").click();
	await by("partner-settings").waitFor({ state: "hidden" });
	results.push(
		"编辑表单下方列出笔记，可在原处编辑、删除；编辑与删除前各留一版，「版本历史」按时间倒序写明「删除 p1 前」「修改 p1 前」与条数，展开看内容，恢复前确认（当前没有笔记），恢复后 p1 回到编辑前的文字",
	);

	step("六、「⋯ → 新对话」开出新草稿；从伙伴对话「新建会话」得到普通草稿，新对话页回到 Flower");
	await partnerMenu("代码审查", "新对话");
	await until(async () => (await state()).draft?.partner?.name === "代码审查", "伙伴新草稿");
	await by("new-session").click();
	await until(async () => (await state()).draft && !(await state()).draft.partner, "普通草稿");
	assert(await by("title-partner").isHidden());
	assert(await by("model-picker-open").isEnabled());
	assert(await by("home-partner").isHidden());
	assert(await page.locator("#empty .home-identity").isVisible());
	results.push(
		"「⋯ → 新对话」开出这位伙伴的新草稿；「新建会话」得到普通草稿，没有伙伴标识，模型可以切换，新对话页回到 FLOWER",
	);

	step("六（续）、右栏有未保存的编辑时，从侧栏开伙伴对话先确认：取消后会话不变，保存后再打开");
	if (!(await by("workspace-panel").isVisible())) await by("workspace-panel-toggle").click();
	const noteRow = page.locator('#panel-content .panel-file-row[data-path="notes.txt"]');
	await noteRow.click();
	await until(async () => (await by("panel-location").innerText()).includes("notes.txt"), "预览 notes.txt");
	await by("panel-edit").click();
	await until(async () => viewer() && (await editor()).readOnly === false, "编辑器可编辑");
	await limit(
		viewer().evaluate(() => {
			const item = window.monaco.editor.getEditors().find((entry) => entry.getContainerDomNode().closest("#code"));
			item.executeEdits("qa", [{ range: item.getModel().getFullModelRange(), text: "行动项：核对库存清单与报表。\n" }]);
		}),
		"编辑器输入",
	);
	await until(async () => (await by("panel-location").getAttribute("data-dirty")) === "true", "未保存圆点");
	const draftBefore = (await state()).selected;
	await partnerMenu("代码审查", "新对话");
	await by("confirm-dialog").waitFor();
	await by("confirm-dialog").getByRole("button", { name: "取消", exact: true }).click();
	await by("confirm-dialog").waitFor({ state: "hidden" });
	assert.equal((await state()).selected, draftBefore, "取消后会话不变");
	await partnerMenu("代码审查", "新对话");
	await by("confirm-dialog").waitFor();
	await by("confirm-dialog").getByRole("button", { name: "保存", exact: true }).click();
	await until(async () => (await state()).draft?.partner?.name === "代码审查", "保存后打开伙伴新草稿");
	if (await by("workspace-panel").isVisible()) await by("workspace-panel-toggle").click();
	results.push("右栏有未保存的编辑时，从侧栏「⋯ → 新对话」先弹出离开确认：取消后会话不变，保存后再打开伙伴的新草稿");

	step("七、排序、超过 5 位的「全部 N 位」、整组收起重启后保持、窄侧栏只显示头像");
	for (const [index, name] of ["一号", "二号", "三号", "四号", "五号"].entries())
		await evaluate(
			({ name, preset }) =>
				window.flower.savePartner({ name, intro: "", persona: "", writeMode: "auto", model: null, avatar: { preset } }),
			{ name, preset: `a${String(index + 5).padStart(2, "0")}` },
		);
	await until(async () => (await sidebarNames())[0] === "五号", "新建的排在最上");
	assert.deepEqual(await sidebarNames(), ["五号", "四号", "三号", "二号", "一号"]);
	await by("partner-group-more").waitFor();
	assert.equal(await by("partner-group-more").textContent(), "全部 6 位");
	// 列表里只有伙伴行，「全部 N 位」在列表之外。
	assert(
		await evaluate(() =>
			[...document.getElementById("sidebar-partner-list").children].every(
				(row) => row.getAttribute("role") === "listitem",
			),
		),
		"伙伴列表只含列表项",
	);
	await by("partner-group-more").click();
	assert.deepEqual(await sidebarNames(), ["五号", "四号", "三号", "二号", "一号", "代码审查"]);
	assert.equal(await by("partner-group-more").textContent(), "收起");
	// 点「代码审查」打开它最近的那条对话；发一条消息后它回到最上面。
	await partnerRow("代码审查").getByRole("button", { name: "和 代码审查 对话" }).click();
	await until(async () => {
		const current = await state();
		return current.sessions.find(({ id }) => id === current.selected)?.partner?.name === "代码审查";
	}, "打开代码审查最近的对话");
	await send("今天的清单", fast);
	await until(async () => (await sidebarNames())[0] === "代码审查", "刚聊过的排到最上");
	await by("partner-group-more").click();
	assert.equal((await sidebarNames()).length, 5);
	await shot("06-侧栏分组");
	// 整组收起，重启后仍收起；再展开。
	await by("partner-group-toggle").click();
	assert.equal(await by("partner-group-toggle").getAttribute("aria-expanded"), "false");
	assert.deepEqual(await sidebarNames(), []);
	await limit(app.close(), "关闭应用");
	await boot();
	await by("partner-group-toggle").waitFor();
	assert.equal(await by("partner-group-toggle").getAttribute("aria-expanded"), "false");
	assert.deepEqual(await sidebarNames(), []);
	await by("partner-group-toggle").click();
	await until(async () => (await sidebarNames()).length === 5, "展开后列出 5 位");
	// 窄侧栏：只显示前 5 位的头像，名字在悬停提示里。
	await by("sidebar-toggle").click();
	await until(() => evaluate(() => document.querySelector(".workbench").dataset.sidebar === "collapsed"), "窄侧栏");
	assert.equal((await sidebarNames()).length, 5);
	assert(await partnerRow("代码审查").locator(".sidebar-partner-name").isHidden());
	assert(await by("partner-group-toggle").isHidden());
	assert.match(await partnerRow("代码审查").locator(".sidebar-partner-open").getAttribute("title"), /^代码审查/);
	await shot("07-窄侧栏");
	await by("sidebar-toggle").click();
	results.push(
		"新建的伙伴排在最上，和某位伙伴发消息后它回到最上；超过 5 位时只列 5 位，「全部 6 位」展开、「收起」收回；点分组标题整组收起，重启后仍收起；窄侧栏只显示前 5 位头像，名字在悬停提示里",
	);

	step("七（续）、重启后整理合并重复笔记，伙伴页「撤销整理」回到整理前，版本历史留下整理前与恢复前；深色窄窗不溢出");
	const reviewer = (await state()).partners.find(({ name }) => name === "代码审查").id;
	for (const note of ["每周一核对库存清单", "回答先列问题"])
		await evaluate(({ id, text }) => window.flower.savePartnerNote(id, { text }), { id: reviewer, text: note });
	await limit(app.close(), "关闭应用");
	await boot();
	await until(
		() => evaluate((id) => window.flower.partnerNotes(id).then(({ tidy }) => Boolean(tidy)), reviewer),
		"重启后整理代码审查的笔记",
	);
	assert.equal(primary.observations.tidy.length, 1);
	await partnerMenu("代码审查", "编辑");
	await by("partner-notes-tidy").waitFor();
	assert.equal(await by("partner-notes-tidy-text").textContent(), "上次整理把 3 条合并成了 2 条。");
	assert.deepEqual(await page.locator("#partner-notes-list .partner-note-id").allTextContents(), ["p1", "p3"]);
	await by("partner-notes-tidy").scrollIntoViewIfNeeded();
	await shot("05b-整理后");
	await by("partner-notes-undo").click();
	await page.locator("#partner-notes-status", { hasText: "已撤销整理，恢复到整理前的 3 条。" }).waitFor();
	assert(await by("partner-notes-tidy").isHidden());
	assert.deepEqual(await page.locator("#partner-notes-list .partner-note-id").allTextContents(), ["p1", "p2", "p3"]);
	await by("partner-notes-history").click();
	await until(async () => (await versionRows().count()) === 4, "版本历史列出 4 个版本");
	const tidied = await versionRows().allTextContents();
	assert.match(tidied[0], / · 恢复前 · 2 条$/);
	assert.match(tidied[1], / · 整理前 · 3 条$/);
	// 深色 660 窄窗：展开一个版本，笔记区不溢出；之后回到原尺寸与主题。
	const theme = await evaluate(() => window.flowerTheme.saved);
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(660, 760));
	await evaluate(() => window.flowerTheme.apply({ ...window.flowerTheme.saved, mode: "dark" }));
	await until(
		() => evaluate(() => innerWidth === 660 && document.documentElement.dataset.scheme === "dark"),
		"切换深色窄窗",
	);
	await versionRows().nth(1).click();
	await noOverflow("窄窗笔记区", ["partner-scroll", "partner-notes"]);
	await shot("05c-深色窄窗版本历史");
	await evaluate((value) => window.flowerTheme.apply(value), theme);
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1282, 801));
	await until(() => evaluate(() => innerWidth === 1282), "恢复窗口尺寸");
	await by("partner-cancel").click();
	await by("partner-settings").waitFor({ state: "hidden" });
	results.push(
		"重启后整理把重复的 p2 合并掉，伙伴页写「上次整理把 3 条合并成了 2 条。」；「撤销整理」不需确认，回到 p1–p3 并不再显示；版本历史顶上是「恢复前 · 2 条」「整理前 · 3 条」；深色 660 窄窗下笔记区与版本历史不溢出",
	);

	step("七（再续）、伙伴页的专属技能与参考资料；私聊「/」菜单与查阅参考资料；深色窄窗不溢出");
	await partnerMenu("代码审查", "编辑");
	await by("partner-skills").waitFor();
	await page.locator("#partner-skills-list .partner-notes-empty", { hasText: "还没有专属技能。" }).waitFor();
	await page.locator("#partner-knowledge-list .partner-notes-empty", { hasText: "还没有参考资料。" }).waitFor();
	// 新建：在本节内展开表单；未保存就离开伙伴页先确认。
	await by("partner-skill-new").click();
	await by("partner-skill-name").fill("draft-skill");
	await by("partner-cancel").click();
	await by("confirm-dialog").waitFor();
	await by("confirm-apply").click();
	await by("partner-settings").waitFor({ state: "hidden" });
	await partnerMenu("代码审查", "编辑");
	await by("partner-skills").waitFor();
	assert(await by("partner-skill-form").isHidden(), "重新打开时技能表单收起");
	await by("partner-skill-new").click();
	await by("partner-skill-name").fill("Review Checklist");
	await by("partner-skill-description").fill("审查清单");
	await by("partner-skill-body").fill("# 审查清单\n\n先看测试，再看实现。");
	await page.locator("#partner-skill-form [type=submit]").click();
	await page.locator("#partner-skill-form-status", { hasText: "名称只能用小写英文" }).waitFor();
	await by("partner-skill-name").fill("review-checklist");
	await page.locator("#partner-skill-form [type=submit]").click();
	await page.locator("#partner-skills-status", { hasText: "已保存「review-checklist」。" }).waitFor();
	assert(await by("partner-skill-form").isHidden());
	await page.getByRole("button", { name: "编辑技能 review-checklist" }).click();
	assert.equal(await by("partner-skill-form-title").textContent(), "编辑「review-checklist」");
	assert.equal(await by("partner-skill-body").inputValue(), "# 审查清单\n\n先看测试，再看实现。");
	await by("partner-skill-description").fill("审查清单（第二版）");
	await page.locator("#partner-skill-form [type=submit]").click();
	await page.locator("#partner-skills-list .partner-resource-detail", { hasText: "审查清单（第二版）" }).waitFor();
	// 从文件夹导入，确认框答「导入」；之后停用。
	await limit(
		app.evaluate((_electron, folder) => {
			globalThis.partnerQA.files.push(folder);
		}, skillSource),
		"准备技能文件夹",
	);
	await by("partner-skill-import").click();
	await page.locator("#partner-skills-status", { hasText: "已导入「lint-rules」。" }).waitFor();
	await page.getByRole("button", { name: "停用技能 lint-rules" }).click();
	await page
		.locator("#partner-skills-list .partner-resource-row", { hasText: "lint-rules" })
		.locator(".management-badge", { hasText: "已停用" })
		.waitFor();
	assert.equal(await by("partner-skills-meta").textContent(), "2 个");
	// 参考资料：一次选 5 个文件，扫描件被拒收并写明原因，其余 4 份照常添加。
	const picked = ["产品手册.pdf", "交付说明.docx", "预算.xlsx", "退货流程.md", "扫描件.pdf"].map((name) =>
		join(knowledgeFiles, name),
	);
	await limit(
		app.evaluate((_electron, files) => {
			globalThis.partnerQA.files.push(files);
		}, picked),
		"准备参考资料",
	);
	const started = Date.now();
	await by("partner-knowledge-add").click();
	await page.locator("#partner-knowledge-status", { hasText: "已添加 4 份。" }).waitFor({ timeout: 90_000 });
	const addMs = Date.now() - started;
	assert.match(
		await by("partner-knowledge-status").textContent(),
		/没有添加：扫描件\.pdf（读不出文字（可能是扫描件或图片）。）/,
	);
	assert.deepEqual(await page.locator("#partner-knowledge-list .partner-resource-copy strong").allTextContents(), [
		"产品手册.pdf",
		"交付说明.docx",
		"预算.xlsx",
		"退货流程.md",
	]);
	assert.match(await by("partner-knowledge-meta").textContent(), /^4 份 · 已用 .+ \/ 100 万字$/);
	await page.getByRole("button", { name: "查看参考资料 产品手册.pdf 的文字" }).click();
	const manualText = page.locator("#partner-knowledge-list .partner-knowledge-text").first();
	await manualText.waitFor();
	assert.match(await manualText.textContent(), /第 28 页\nRefund policy: returns within 14 days, code SEASALT/);
	await shot("05d-技能与参考资料");
	// 原文件改了点「重新读取」。
	await writeFile(join(knowledgeFiles, "退货流程.md"), "# 退货流程\n\n第二版：签收后 14 天内可退。\n");
	await page.getByRole("button", { name: "重新读取参考资料 退货流程.md" }).click();
	await page.locator("#partner-knowledge-status", { hasText: "已重新读取「退货流程.md」。" }).waitFor();
	await page.getByRole("button", { name: "查看参考资料 退货流程.md 的文字" }).click();
	await page
		.locator("#partner-knowledge-list .partner-knowledge-text", { hasText: "第二版：签收后 14 天内可退。" })
		.waitFor();
	// 深色 660 窄窗：两节与展开的文字不溢出。
	const savedTheme = await evaluate(() => window.flowerTheme.saved);
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(660, 760));
	await evaluate(() => window.flowerTheme.apply({ ...window.flowerTheme.saved, mode: "dark" }));
	await until(
		() => evaluate(() => innerWidth === 660 && document.documentElement.dataset.scheme === "dark"),
		"切换深色窄窗",
	);
	await by("partner-knowledge").scrollIntoViewIfNeeded();
	await noOverflow("窄窗技能与参考资料", ["partner-scroll", "partner-skills", "partner-knowledge"]);
	await shot("05e-深色窄窗技能与参考资料");
	await evaluate((value) => window.flowerTheme.apply(value), savedTheme);
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1282, 801));
	await until(() => evaluate(() => innerWidth === 1282), "恢复窗口尺寸");
	await by("partner-cancel").click();
	await by("partner-settings").waitFor({ state: "hidden" });
	// 私聊：「/」菜单列出专属技能；伙伴用查阅参考资料搜到第 28 页；工具定义里有专属技能与资料，停用的不在。
	await partnerRow("代码审查").getByRole("button", { name: "和 代码审查 对话" }).click();
	await until(async () => {
		const current = await state();
		return current.sessions.find(({ id }) => id === current.selected)?.partner?.name === "代码审查";
	}, "打开代码审查的对话");
	await by("prompt").fill("/review");
	await by("mention-list").locator(".mention-option", { hasText: "review-checklist" }).waitFor();
	await by("prompt").press("Escape");
	await by("prompt").fill("");
	const receipts = [];
	fastReply = ({ last }) => {
		if (last.role === "tool") {
			receipts.push(text(last));
			return { text: "退货政策在第 28 页。" };
		}
		return { toolCall: { name: "knowledge", args: { query: "seasalt" } } };
	};
	await send("退货暗号是什么", fast);
	assert.match(receipts[0], /《产品手册\.pdf》 offset=\d+（第 28 页）/);
	const tools = fast.at(-1).tools;
	const skillTool = tools.find(({ name }) => name === "skill");
	assert.match(skillTool.description, /- review-checklist：审查清单（第二版）/);
	assert.doesNotMatch(skillTool.description, /lint-rules/);
	assert.match(tools.find(({ name }) => name === "knowledge").description, /- 产品手册\.pdf（PDF，/);
	await page.locator(".assistant-message", { hasText: "退货政策在第 28 页。" }).last().waitFor();
	await shot("05f-查阅参考资料");
	fastReply = () => ({ text: "收到。" });
	// 普通草稿的「/」技能里没有它。
	await by("new-session").click();
	await until(async () => (await state()).draft && !(await state()).draft.partner, "普通草稿");
	assert(
		!(
			await evaluate(async () => {
				const current = await window.flower.state();
				return (await window.flower.composerSkills(current.selected)).map(({ id }) => id);
			})
		).includes("review-checklist"),
		"普通会话没有专属技能",
	);
	results.push(
		`伙伴页「技能」一节：新建（名称不规范写明原因）、编辑后说明更新、从文件夹导入 lint-rules 并停用标「已停用」；技能表单未保存就离开先确认；「参考资料」一次选 5 个文件，扫描件写明「读不出文字」，其余 PDF（30 页）、Word、Excel、Markdown 4 份添加（选完到列出共 ${addMs} 毫秒），查看文字有第 28 页内容，改了原文件「重新读取」拿到新内容；伙伴私聊「/review」列出专属技能，查阅参考资料搜到第 28 页，工具定义里有专属技能与资料、没有停用的；普通草稿没有；深色 660 窄窗两节不溢出`,
	);

	step(
		"七（三续）、伙伴页「自动化」：新建预选执行者与权限，换执行者改权限与技能；立即执行走伙伴的模型与技能；会话不算和它的对话",
	);
	await partnerMenu("代码审查", "编辑");
	await by("partner-automations").waitFor();
	await page
		.locator("#partner-automations-list .partner-notes-empty", { hasText: "还没有由它执行的自动化。" })
		.waitFor();
	await by("partner-automation-new").click();
	await by("automation-form").waitFor();
	await until(async () => (await by("automation-partner").inputValue()) === reviewer, "新建表单预选执行者");
	assert.equal(await by("automation-permission").inputValue(), "read", "权限取伙伴新对话的档（只读）");
	await page.locator('#automation-skill option[value="review-checklist"]').waitFor({ state: "attached" });
	// 换成 Flower：权限不动，技能里没有它的专属技能；换回它：权限改成它的档。
	await chooseTheme("automation-permission-choice", "自动编辑");
	await chooseTheme("automation-partner-choice", "Flower");
	await until(
		async () => (await page.locator('#automation-skill option[value="review-checklist"]').count()) === 0,
		"Flower 执行时没有专属技能",
	);
	assert.equal(await by("automation-permission").inputValue(), "auto");
	await chooseTheme("automation-partner-choice", "代码审查");
	assert.equal(await by("automation-permission").inputValue(), "read");
	await page.locator('#automation-skill option[value="review-checklist"]').waitFor({ state: "attached" });
	await by("automation-name").fill("发版巡检");
	await by("automation-prompt").fill("整理今天的改动");
	await chooseTheme("automation-skill-choice", "review-checklist");
	await page.locator("#automation-form [type=submit]").click();
	await by("automation-form").waitFor({ state: "hidden" });
	const planCard = page.locator(".automation-plan", { hasText: "发版巡检" });
	await planCard.waitFor();
	assert.match(await planCard.locator(".automation-copy p").textContent(), /代码审查执行/);
	assert.equal(await planCard.locator(".package-mark img").count(), 1, "计划行是伙伴头像");
	await shot("05g-由伙伴执行的计划");
	// 立即执行：发往快速服务，带伙伴身份、专属技能与参考资料；成功后照常自动归档。
	const runsBefore = fast.length;
	fastReply = () => ({ text: "巡检完成。" });
	await page.getByRole("button", { name: "立即执行 发版巡检" }).click();
	await until(() => fast.length > runsBefore, "自动化请求发往伙伴的模型");
	const automationCall = fast.at(-1);
	assert.match(automationCall.system, /你是用户的伙伴「代码审查」/);
	assert.match(automationCall.user, /【本轮所选工作流技能资料】\nreview-checklist/);
	assert(
		automationCall.tools.some(({ name }) => name === "knowledge"),
		"自动化运行有查阅参考资料",
	);
	const run = await until(
		() =>
			evaluate(async () =>
				(await window.flower.automationState()).runs.find(
					(entry) => entry.title === "发版巡检" && entry.status === "succeeded",
				),
			),
		"自动化运行完成",
	);
	assert.equal(run.partner, reviewer);
	// 「立即执行」会打开右栏的任务列表；关掉它，否则窄窗下右栏成抽屉，侧栏不可点（第九步要点侧栏）。
	if (await by("workspace-panel").isVisible()) await by("workspace-panel-close").click();
	await by("workspace-panel").waitFor({ state: "hidden" });
	await until(async () => (await state()).sessions.find(({ id }) => id === run.id)?.archived, "成功后自动归档");
	// 取消归档后会话行带它的头像；侧栏点它打开的不是这条；打开这条时回复署名它。
	await evaluate((id) => window.flower.manageSidebar("session", id, "archive", false), run.id);
	const automationRow = page.locator(".session-row", { hasText: "发版巡检" }).first();
	await automationRow.locator(".session-partner").waitFor();
	await partnerRow("代码审查").getByRole("button", { name: "和 代码审查 对话" }).click();
	await until(async () => {
		const current = await state();
		return current.selected && current.selected !== run.id
			? (current.draft ?? current.sessions.find(({ id }) => id === current.selected))?.partner?.name === "代码审查"
			: false;
	}, "侧栏点伙伴打开和它的对话");
	await automationRow.click();
	await until(async () => (await state()).selected === run.id, "打开自动化会话");
	await page.locator(".assistant-head h2", { hasText: "代码审查" }).last().waitFor();
	await shot("05h-伙伴执行的自动化会话");
	// 伙伴页「自动化」一节列出它，「编辑」打开自动化页的这个计划；深色 660 窄窗下两处都不溢出。
	await partnerMenu("代码审查", "编辑");
	const ownPlan = page.locator("#partner-automations-list .partner-resource-row", { hasText: "发版巡检" });
	await ownPlan.waitFor();
	assert.match(await ownPlan.locator(".partner-resource-detail").textContent(), /^每天 09:00 · 下次 /);
	assert.equal(await by("partner-automations-meta").textContent(), "1 项");
	const themeBefore = await evaluate(() => window.flowerTheme.saved);
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(660, 760));
	await evaluate(() => window.flowerTheme.apply({ ...window.flowerTheme.saved, mode: "dark" }));
	await until(
		() => evaluate(() => innerWidth === 660 && document.documentElement.dataset.scheme === "dark"),
		"切换深色窄窗",
	);
	await by("partner-automations").scrollIntoViewIfNeeded();
	await noOverflow("窄窗伙伴页自动化", ["partner-scroll", "partner-automations"]);
	await page.getByRole("button", { name: "编辑自动化 发版巡检" }).click();
	await by("automation-form").waitFor();
	assert.equal(await by("automation-name").inputValue(), "发版巡检");
	await until(async () => (await by("automation-partner").inputValue()) === reviewer, "编辑表单的执行者");
	await noOverflow("窄窗计划表单", ["automation-scroll", "automation-form"]);
	await shot("05i-深色窄窗计划表单");
	await evaluate((value) => window.flowerTheme.apply(value), themeBefore);
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1282, 801));
	await until(() => evaluate(() => innerWidth === 1282), "恢复窗口尺寸");
	await by("automation-cancel-edit").click();
	await by("automation-form").waitFor({ state: "hidden" });
	fastReply = () => ({ text: "收到。" });
	results.push(
		"伙伴页「自动化」一节：空状态，「新建自动化」打开的表单执行者是代码审查、权限是它的只读；换成 Flower 权限不动、技能里没有它的专属技能，换回后权限改为只读；保存后计划行是它的头像与「代码审查执行」；立即执行发往快速服务，带伙伴身份、选用的专属技能与查阅参考资料，成功后自动归档；取消归档后会话行带头像，侧栏点伙伴打开的不是这条，这条的回复署名代码审查；伙伴页列出它、「编辑」打开这个计划；深色 660 窄窗不溢出",
	);

	step("七（四续）、Flower 把事交给「一号」：往来卡片与等待说明，审批卡出现在发起对话并写明伙伴，查看过程，停止");
	// 主服务同时回答 Flower 与一号（一号没选模型）：带【委派】说明的是一号这边。
	const outside = join(evidence, "外部", "一号.txt");
	const hold = { release: () => {} };
	mainReply = (call) => {
		if (call.system.includes("【委派】")) {
			if (call.user === "慢慢整理") return new Promise((done) => (hold.release = () => done({ text: "迟到的回复。" })));
			if (call.results.length === 0)
				return { toolCall: { name: "write_file", args: { path: "交接.txt", content: "一号写的交接\n" } } };
			if (call.results.length === 1)
				return { toolCall: { name: "write_file", args: { path: outside, content: "外部\n" } } };
			return { text: "交接与外部文件都写好了。" };
		}
		if (call.last.role === "tool") return { text: `一号那边：${text(call.last).split("\n").at(-1)}` };
		if (call.user.includes("慢慢"))
			return { toolCall: { name: "ask_partner", args: { partner: "一号", task: "慢慢整理" } } };
		return { toolCall: { name: "ask_partner", args: { partner: "一号", task: "写交接，再写一份到工作区外" } } };
	};
	// 上一段停在自动化页：「新建会话」回到会话区，开出 Flower 的草稿。
	await by("new-session").click();
	await by("automation-settings").waitFor({ state: "hidden" });
	await until(async () => {
		const current = await state();
		return current.draft && current.selected === current.draft.id && !current.draft.partner;
	}, "Flower 的新草稿");
	await by("prompt").fill("让一号写交接");
	await clickSend(page);
	// 一号写工作区外时，审批卡出现在这条 Flower 对话里，标题写明是一号。
	await by("write-approval").waitFor();
	assert.match(await by("write-approval-title").textContent(), /^允许「一号」/);
	const flowerSession = (await state()).selected;
	assert.equal((await state()).approval.via, flowerSession);
	const pendingRow = page.locator(".delegation-row", { hasText: "一号" }).last();
	await pendingRow.waitFor();
	assert.match(await pendingRow.locator(".delegation-meta").textContent(), /^正在处理 · /);
	await pendingRow.getByRole("button", { name: "停止「一号」这次处理" }).waitFor();
	// 等待说明写在步骤标题里；这一轮除往来卡片外没有别的步骤，步骤列表不显示，只核对已经生成。
	await page.getByText("等待「一号」回复").last().waitFor({ state: "attached" });
	await shot("05k-委派审批卡");
	await by("write-allow").click();
	await idle();
	await page.locator(".delegation-row .delegation-meta", { hasText: "已回复" }).last().waitFor();
	assert.equal(await readFile(join(workspace, "交接.txt"), "utf8"), "一号写的交接\n");
	assert.equal(await readFile(outside, "utf8"), "外部\n");
	await page.locator(".assistant-message", { hasText: "一号那边：交接与外部文件都写好了。" }).last().waitFor();
	// 一号的写入记在这一轮的变更卡里。
	const firstTurn = (await evaluate((id) => window.flower.history(id), flowerSession)).at(-1);
	const changed = await evaluate(({ id, requestId }) => window.flower.turnChanges(id, requestId), {
		id: flowerSession,
		requestId: firstTurn.requestId,
	});
	assert(
		changed.files.some(({ path }) => path === "交接.txt"),
		"变更卡列出交接.txt",
	);
	// 查看过程：右栏「伙伴往来」显示 Flower 交给一号的事、一号的步骤与回复。
	await page.getByRole("button", { name: "查看「一号」的处理过程" }).last().click();
	await by("delegation-view").waitFor();
	assert.equal(await by("panel-title").textContent(), "伙伴往来");
	await page.locator(".delegation-view-title", { hasText: "一号" }).waitFor();
	await page.locator(".delegation-ask-label", { hasText: "Flower 交给一号" }).first().waitFor();
	await page.locator("#delegation-view .markdown-reply", { hasText: "交接与外部文件都写好了。" }).waitFor();
	await shot("05l-伙伴往来");
	// 停止：一号处理中点卡片上的停止，Flower 收到「已停止」后接着回答。
	await by("prompt").fill("再让一号慢慢整理");
	await clickSend(page);
	const slowRow = page.locator(".delegation-row", { hasText: "慢慢整理" });
	await slowRow.getByRole("button", { name: "停止「一号」这次处理" }).click();
	await idle();
	hold.release();
	await slowRow.locator(".delegation-meta", { hasText: "「一号」的处理已停止。" }).waitFor();
	assert.equal(await slowRow.getByRole("button", { name: "停止「一号」这次处理" }).isHidden(), true);
	await page.locator(".assistant-message", { hasText: "「一号」的处理已停止。" }).last().waitFor();
	// 右栏开着时随往来追加：第二次往来写「已停止。」。
	await page.locator("#delegation-view .message-error", { hasText: "已停止。" }).waitFor();
	assert.equal(await page.locator(".delegation-view-meta").textContent(), "本对话里的 2 次往来");
	if (await by("workspace-panel").isVisible()) await by("workspace-panel-close").click();
	await by("workspace-panel").waitFor({ state: "hidden" });
	// 深色 660 窄窗：往来卡片不溢出。
	const themeSaved = await evaluate(() => window.flowerTheme.saved);
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(660, 760));
	await evaluate(() => window.flowerTheme.apply({ ...window.flowerTheme.saved, mode: "dark" }));
	await until(
		() => evaluate(() => innerWidth === 660 && document.documentElement.dataset.scheme === "dark"),
		"切换深色窄窗",
	);
	await slowRow.scrollIntoViewIfNeeded();
	assert(
		await evaluate(() =>
			[...document.querySelectorAll(".delegation-card")].every((node) => node.scrollWidth <= node.clientWidth),
		),
		"窄窗往来卡片不溢出",
	);
	await shot("05m-深色窄窗往来卡片");
	await evaluate((value) => window.flowerTheme.apply(value), themeSaved);
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1282, 801));
	await until(() => evaluate(() => innerWidth === 1282), "恢复窗口尺寸");
	results.push(
		"Flower 对话里交给一号：一号写工作区外时审批卡出现在这条 Flower 对话、标题写「允许「一号」…」，往来卡片写「正在处理」并可停止，回复头写「等待「一号」回复」；批准后卡片为「已回复」，交接.txt 进了这一轮的变更卡，Flower 接着回答；「查看过程」打开右栏「伙伴往来」，显示「Flower 交给一号」、一号的步骤与回复；再交一件事时点卡片上的停止，卡片写「「一号」的处理已停止。」，Flower 收到后接着回答，开着的右栏随之追加第二次往来（已停止）；深色 660 窄窗往来卡片不溢出",
	);

	step(
		"七（五续）、Flower 把查资料的事交给「代码审查」（有专属技能、参考资料并执行过自动化的那位）：它那边带着这些，回复交回",
	);
	// 代码审查选的是快速服务：它这边先查参考资料，再回复；Flower 收到后接着回答。
	mainReply = (call) => {
		if (call.last.role === "tool") return { text: `Flower 转述：${text(call.last).split("\n").at(-1)}` };
		return { toolCall: { name: "ask_partner", args: { partner: "代码审查", task: "查参考资料里的退货暗号" } } };
	};
	fastReply = (call) =>
		call.results.length === 0
			? { toolCall: { name: "knowledge", args: { query: "seasalt" } } }
			: { text: "退货暗号在产品手册第 28 页。" };
	const lookupFrom = fast.length;
	await by("prompt").fill("让代码审查查一下退货暗号");
	await clickSend(page);
	await idle();
	const reviewRow = page.locator(".delegation-row", { hasText: "查参考资料里的退货暗号" });
	await reviewRow.locator(".delegation-meta", { hasText: "已回复" }).waitFor();
	await page.locator(".assistant-message", { hasText: "Flower 转述：退货暗号在产品手册第 28 页。" }).last().waitFor();
	const [asked, looked] = fast.slice(lookupFrom);
	assert.match(asked.system, /你是用户的伙伴「代码审查」/);
	assert.match(asked.system, /【委派】这条对话里的消息是「Flower」在与用户的对话中交给你的事/);
	assert.match(asked.tools.find(({ name }) => name === "skill").description, /- review-checklist：审查清单（第二版）/);
	assert.match(asked.tools.find(({ name }) => name === "knowledge").description, /- 产品手册\.pdf（PDF，/);
	assert.match(text(looked.results[0]), /《产品手册\.pdf》 offset=\d+（第 28 页）/);
	await reviewRow.scrollIntoViewIfNeeded();
	await shot("05n-交给代码审查");
	results.push(
		"同一条 Flower 对话里交给代码审查（有专属技能、参考资料并执行过发版巡检的那位）：请求发往快速服务，带它的身份、【委派】说明、专属技能 review-checklist 与查阅参考资料；它搜到产品手册第 28 页，往来卡片「已回复」，Flower 接着转述",
	);
	mainReply = () => ({ text: "Flower 已回答。" });
	fastReply = () => ({ text: "收到。" });
	// 回到自动化页：下一段要开着它删除伙伴，核对计划行马上改写。
	await by("sidebar-automation").click();
	await page.locator(".automation-plan", { hasText: "发版巡检" }).waitFor();

	step("八、删除伙伴：对话保留，之后回到 Flower 署名");
	await partnerMenu("代码审查", "删除");
	await by("confirm-dialog").waitFor();
	assert.match(await by("confirm-dialog").textContent(), /它执行的自动化会暂停/);
	await by("confirm-apply").click();
	await until(async () => !(await sidebarNames()).includes("代码审查"), "侧栏不再列出代码审查");
	// 上一段停在自动化页：开着它删除伙伴，计划行马上改写「执行者已删除」，不再是它的头像。
	const pausedRow = page.locator(".automation-plan", { hasText: "发版巡检" });
	await pausedRow.locator(".automation-copy p", { hasText: "执行者已删除" }).waitFor();
	assert.equal(await pausedRow.locator(".package-mark img").count(), 0, "执行者已删除后不再显示它的头像");
	await page.locator(".session-row", { hasText: "库存清单" }).first().click();
	await until(
		async () => !(await state()).sessions.some(({ partner }) => partner?.name === "代码审查"),
		"会话不再带伙伴",
	);
	await send("还在吗", main);
	await page.locator(".assistant-head h2", { hasText: "Flower" }).last().waitFor();
	const partnersFolder = join(profile, "local-workbench", "partners");
	assert.deepEqual(JSON.parse(await readFile(join(partnersFolder, "skills.json"), "utf8")).skills, []);
	assert.deepEqual(JSON.parse(await readFile(join(partnersFolder, "knowledge.json"), "utf8")).documents, []);
	// 它执行的自动化暂停并标「执行者已删除」，启用被拒。
	await by("sidebar-automation").click();
	const orphan = page.locator(".automation-plan", { hasText: "发版巡检" });
	await orphan.waitFor();
	assert.match(await orphan.locator(".automation-copy p").textContent(), /执行者已删除.*已暂停/);
	assert.equal(await orphan.getByRole("switch").getAttribute("aria-checked"), "false");
	await orphan.getByRole("switch").click();
	await page.locator("#automation-status", { hasText: "执行这项自动化的伙伴已删除" }).waitFor();
	assert.equal(await orphan.getByRole("switch").getAttribute("aria-checked"), "false");
	await shot("05j-执行者已删除");
	// 回到会话：窄窗下管理页盖住侧栏，第九步要点侧栏的「＋」。
	await page.locator(".session-row", { hasText: "库存清单" }).first().click();
	await by("automation-settings").waitFor({ state: "hidden" });
	results.push(
		"从侧栏删除伙伴后它不再列出（确认文案写明它执行的自动化会暂停）；它的对话还在，没有头像，新回复由主服务给出并署名 Flower；它的专属技能与参考资料记录都清空；它执行的计划暂停并标「执行者已删除」，启用被拒并写明原因",
	);

	step("九、深色与 660 像素窄窗：侧栏分组、模板库与表单不溢出");
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(660, 760));
	await evaluate(() => window.flowerTheme.apply({ ...window.flowerTheme.saved, mode: "dark" }));
	await until(
		() => evaluate(() => innerWidth === 660 && document.documentElement.dataset.scheme === "dark"),
		"切换深色窄窗",
	);
	await noOverflow("窄窗侧栏分组", ["sidebar-partner-group"]);
	await by("partner-add").click();
	await page.getByRole("menuitem", { name: "新建伙伴", exact: true }).click();
	await by("partner-library").waitFor();
	await noOverflow("窄窗模板库", ["partner-scroll", "partner-library"]);
	await shot("08-深色窄窗模板库");
	await page.locator('#partner-library [data-template="blank"]').click();
	await by("partner-form").waitFor();
	await noOverflow("窄窗伙伴表单", ["partner-scroll", "partner-form"]);
	await shot("09-深色窄窗表单");
	await page.keyboard.press("Escape");
	await by("partner-library").waitFor();
	results.push("深色主题、660 像素窄窗下侧栏分组、模板库与表单没有横向溢出");

	step("十、伙伴资料读不出时：侧栏写明原因，不显示「从模板新建一位伙伴」");
	await limit(app.close(), "关闭应用");
	await writeFile(
		join(profile, "local-workbench", "partners", "index.json"),
		JSON.stringify({ version: 2, partners: [] }),
	);
	await boot();
	await by("partner-group-unavailable").waitFor();
	assert.match(await by("partner-group-unavailable").textContent(), /伙伴资料暂时无法读取/);
	assert.equal(await page.locator("#partner-group-empty").count(), 0);
	assert.equal(await page.locator("#sidebar-partner-list .sidebar-partner").count(), 0);
	await shot("10-资料读不出");
	results.push("伙伴资料读不出（版本 2）时侧栏写明原因，列表为空，不显示「从模板新建一位伙伴」");

	await writeFile(join(evidence, "伙伴验收.json"), `${JSON.stringify({ results }, null, "\t")}\n`);
	console.log(results.join("\n"));
	console.log("全部通过");
} catch (error) {
	console.error(error);
	await page?.screenshot({ path: join(evidence, "失败.png") }).catch(() => {});
	await writeFile(
		join(evidence, "伙伴验收.json"),
		`${JSON.stringify({ results, error: String(error) }, null, "\t")}\n`,
	).catch(() => {});
	process.exitCode = 1;
} finally {
	if (app) await limit(app.close(), "关闭应用").catch(() => app.process().kill());
	await primary.close();
	await secondary.close();
	globalThis.clearTimeout(watchdog);
}
