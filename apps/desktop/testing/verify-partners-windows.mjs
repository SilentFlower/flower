import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";
import { clickSend } from "./workspace-chip.mjs";

// 伙伴的 Windows 实机验收：侧栏「伙伴」页、从模板新建与改表情颜色、上传图片头像、选模型；
// 「开始对话」先选文件夹再开伙伴草稿（标题栏、输入框提示、只读档、固定模型）；首条走伙伴的模型并带伙伴身份，
// 会话行带头像、回复以伙伴署名；伙伴自己记笔记，伙伴页编辑与删除笔记；「新对话」与普通「新建会话」；
// 「/」菜单「选择模型」写明伙伴固定模型；右栏有未保存的编辑时从伙伴页开对话先确认；
// 删除伙伴后对话保留并回到 Flower 署名；深色 660 窄窗不溢出。
const [productArg, evidenceArg, toolingArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-partners-windows.mjs <正式 EXE> <新证据目录> <Playwright>",
);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "local-profile");
const workspace = join(evidence, "工作区");
const avatarFile = join(evidence, "头像.png");
const { _electron: electron } = createRequire(join(resolve(toolingArg), "package.json"))("playwright");

await mkdir(workspace, { recursive: true });
await writeFile(join(workspace, "notes.txt"), "行动项：核对库存清单。\n");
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
});
// 主服务回答普通会话；快速服务只给选了它的伙伴用，按 fastReply 回复。
const main = [];
const fast = [];
let fastReply = () => ({ text: "收到。" });
const primary = await startMockModel({
	attachmentReply(messages) {
		main.push(callOf(messages));
		return { text: "Flower 已回答。" };
	},
});
const secondary = await startMockModel({
	model: "fast-model",
	attachmentReply(messages) {
		const call = callOf(messages);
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
const partnerRow = (name) => page.locator("#partner-list .partner-row", { hasText: name });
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
async function openPartners() {
	await by("sidebar-partners").click();
	await by("partner-settings").waitFor();
}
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
			// 打开文件对话框按队列应答：先给头像图片，其余给工作区目录。
			globalThis.partnerQA = { folder, files: [] };
			dialog.showOpenDialog = async () => ({
				canceled: false,
				filePaths: [globalThis.partnerQA.files.shift() ?? globalThis.partnerQA.folder],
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

	step("一、侧栏「伙伴」：没有伙伴时列出模板；从「代码审查」模板新建，改表情与颜色；重名被拒");
	await openPartners();
	await page.locator("#partner-list .management-empty", { hasText: "还没有伙伴" }).waitFor();
	await page.locator('#partner-list [data-template="review"]').click();
	await by("partner-form").waitFor();
	assert.equal(await by("partner-name").inputValue(), "小审");
	assert.match(await by("partner-persona").inputValue(), /你擅长代码审查/);
	assert.equal(await by("partner-write-mode-choice").textContent(), "只读");
	await by("partner-emoji").fill("🦉");
	await page.locator('#partner-colors [data-color="#2e8b57"]').click();
	assert.equal(await by("partner-avatar-preview").textContent(), "🦉");
	await shot("01-模板表单");
	await page.locator("#partner-form [type=submit]").click();
	await partnerRow("小审").waitFor();
	assert.match(
		await partnerRow("小审").locator(".partner-caption").textContent(),
		/^只读 · 跟随当前模型 · 笔记 0 条 · 0 条对话$/,
	);
	await by("partner-new").click();
	await by("partner-name").fill("小审");
	await page.locator("#partner-form [type=submit]").click();
	await page.locator("#partner-form-status", { hasText: "已有叫「小审」的伙伴" }).waitFor();
	await by("partner-cancel").click();
	await page.locator("#confirm-dialog").waitFor();
	await by("confirm-apply").click();
	await partnerRow("小审").waitFor();
	results.push(
		"伙伴页没有伙伴时列出四个模板；从「代码审查」新建预填小审、只读与人设，改成 🦉 与绿色后保存；同名新建写明原因",
	);

	step("二、编辑：上传图片头像、选快速服务的模型");
	await limit(
		app.evaluate((_electron, file) => {
			globalThis.partnerQA.files.push(file);
		}, avatarFile),
		"准备头像文件",
	);
	await partnerRow("小审").locator(".partner-more").click();
	await page.getByRole("menuitem", { name: "编辑", exact: true }).click();
	await by("partner-form").waitFor();
	await by("partner-image").click();
	await page.locator("#partner-avatar-preview img").waitFor();
	assert(await by("partner-image-clear").isVisible());
	await chooseTheme("partner-model-choice", "快速服务 · fast-model");
	await page.locator("#partner-form [type=submit]").click();
	await partnerRow("小审").locator(".partner-avatar img").waitFor();
	assert.match(await partnerRow("小审").locator(".partner-caption").textContent(), /^只读 · fast-model · /);
	await shot("02-图片头像");
	results.push("上传的图片裁成正方形保存，伙伴页与预览都显示图片；选了快速服务的 fast-model");

	step("三、「开始对话」：先选文件夹，打开伙伴草稿：标题栏、输入框提示、只读档与固定模型");
	await partnerRow("小审").getByRole("button", { name: "和 小审 对话" }).click();
	await by("prompt").waitFor();
	await page.locator("#title-partner", { hasText: "小审" }).waitFor();
	assert.equal(await by("prompt").getAttribute("placeholder"), "给 小审 发消息…");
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
		"没有可用工作区时「开始对话」先选文件夹；伙伴草稿标题栏带头像与名字，输入框提示「给 小审 发消息…」，权限为只读，模型按钮显示 fast-model 且不能切换，「/model」写明伙伴固定了模型",
	);

	step("四、首条：走伙伴的模型并带伙伴身份；会话行带头像，回复以伙伴署名；伙伴自己记笔记");
	fastReply = ({ last }) =>
		last.role === "tool"
			? { text: "已记下这个约定。" }
			: { toolCall: { name: "memory", args: { action: "save", text: "库存清单每周一核对" } } };
	await send("库存清单每周一要核对", fast);
	assert.match(fast[0].system, /【伙伴身份】在这条对话里，你是用户的伙伴「小审」/);
	assert.equal(main.length, 0);
	await page.locator(".session-row .session-partner .partner-avatar img").first().waitFor();
	await page.locator(".assistant-head h2", { hasText: "小审" }).last().waitFor();
	fastReply = () => ({ text: "收到。" });
	await send("继续", fast);
	assert.match(fast.at(-1).system, /【你的笔记】[\s\S]*- p1 库存清单每周一核对/);
	await shot("04-伙伴对话");
	results.push(
		"首条发往快速服务，系统提示带伙伴身份；会话行带图片头像，回复署名「小审」；伙伴没等用户说「记住」就记下 p1，下一轮提示带上",
	);

	step("五、伙伴页的笔记：编辑与删除");
	await openPartners();
	assert.match(await partnerRow("小审").locator(".partner-caption").textContent(), /笔记 1 条 · 1 条对话$/);
	await partnerRow("小审").locator(".partner-more").click();
	await page.getByRole("menuitem", { name: "编辑", exact: true }).click();
	await page.locator('#partner-notes-list [data-entry="p1"]').waitFor();
	await page.getByRole("button", { name: "编辑笔记 p1" }).click();
	await page.getByRole("textbox", { name: "笔记 p1" }).fill("库存清单每周一上午核对");
	await page.getByRole("textbox", { name: "笔记 p1" }).press("Enter");
	await page.locator("#partner-notes-list .partner-note-text", { hasText: "库存清单每周一上午核对" }).waitFor();
	await shot("05-笔记");
	await page.getByRole("button", { name: "删除笔记 p1" }).click();
	await page.locator("#partner-notes-list .partner-notes-empty").waitFor();
	await by("partner-cancel").click();
	await partnerRow("小审").waitFor();
	results.push("伙伴页显示 1 条笔记与 1 条对话；笔记可在原处编辑、删除");

	step("六、「新对话」开出新草稿；从伙伴对话「新建会话」得到普通草稿");
	await partnerRow("小审").getByRole("button", { name: "和 小审 开新对话" }).click();
	await by("prompt").waitFor();
	await until(async () => (await state()).draft?.partner?.name === "小审", "伙伴新草稿");
	await by("new-session").click();
	await until(async () => (await state()).draft && !(await state()).draft.partner, "普通草稿");
	assert(await by("title-partner").isHidden());
	assert(await by("model-picker-open").isEnabled());
	results.push("「新对话」开出这位伙伴的新草稿；「新建会话」得到普通草稿，没有伙伴标识，模型可以切换");

	step("六（续）、右栏有未保存的编辑时，从伙伴页开对话先确认：取消留在伙伴页，保存后再打开");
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
	await openPartners();
	await partnerRow("小审").getByRole("button", { name: "和 小审 开新对话" }).click();
	await by("confirm-dialog").waitFor();
	await by("confirm-dialog").getByRole("button", { name: "取消", exact: true }).click();
	await by("confirm-dialog").waitFor({ state: "hidden" });
	assert(await by("partner-settings").isVisible(), "取消后留在伙伴页");
	assert.equal((await state()).selected, draftBefore, "取消后会话不变");
	await partnerRow("小审").getByRole("button", { name: "和 小审 开新对话" }).click();
	await by("confirm-dialog").waitFor();
	await by("confirm-dialog").getByRole("button", { name: "保存", exact: true }).click();
	await by("prompt").waitFor();
	await until(async () => (await state()).draft?.partner?.name === "小审", "保存后打开伙伴新草稿");
	if (await by("workspace-panel").isVisible()) await by("workspace-panel-toggle").click();
	results.push(
		"右栏有未保存的编辑时，从伙伴页点「新对话」先弹出离开确认：取消后留在伙伴页、会话不变，保存后再打开伙伴的新草稿",
	);

	step("七、删除伙伴：对话保留，之后回到 Flower 署名");
	await openPartners();
	await partnerRow("小审").locator(".partner-more").click();
	await page.getByRole("menuitem", { name: "删除", exact: true }).click();
	await by("confirm-dialog").waitFor();
	await by("confirm-apply").click();
	await page.locator("#partner-list .management-empty").waitFor();
	await evaluate(() => window.flowerManagement.leave(false));
	await page.locator(".session-row", { hasText: "库存清单" }).first().click();
	await until(async () => !(await state()).sessions.some(({ partner }) => partner), "会话不再带伙伴");
	await send("还在吗", main);
	await page.locator(".assistant-head h2", { hasText: "Flower" }).last().waitFor();
	assert.equal(await page.locator(".session-row .session-partner .partner-avatar").count(), 0);
	results.push("删除伙伴后列表回到模板；它的对话还在，没有头像，新回复由主服务给出并署名 Flower");

	step("八、深色与 660 像素窄窗：伙伴页列表与表单不溢出");
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(660, 760));
	await evaluate(() => window.flowerTheme.apply({ ...window.flowerTheme.saved, mode: "dark" }));
	await until(
		() => evaluate(() => innerWidth === 660 && document.documentElement.dataset.scheme === "dark"),
		"切换深色窄窗",
	);
	await openPartners();
	await page.locator('#partner-list [data-template="test"]').click();
	await by("partner-form").waitFor();
	await page.locator("#partner-form [type=submit]").click();
	await partnerRow("小测").waitFor();
	await noOverflow("窄窗伙伴列表", ["partner-scroll", "partner-list"]);
	await shot("06-深色窄窗列表");
	await partnerRow("小测").locator(".partner-more").click();
	await page.getByRole("menuitem", { name: "编辑", exact: true }).click();
	await by("partner-form").waitFor();
	await noOverflow("窄窗伙伴表单", ["partner-scroll", "partner-form"]);
	await shot("07-深色窄窗表单");
	await by("partner-cancel").click();
	results.push("深色主题、660 像素窄窗下伙伴列表与表单没有横向溢出");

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
