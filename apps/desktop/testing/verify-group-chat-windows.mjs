import assert from "node:assert/strict";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";

// 伙伴群聊的 Windows 实机验收：「＋ → 新建群聊」选文件夹与成员、伙伴「⋯ → 发起群聊」预选；侧栏群行与标题栏；
// 「@」补全与点名回答、没 @ 时轮流接话（没话说的不显示）与「伙伴们说完了 · 继续讨论」；写工作区外文件的伙伴在群里出带名字的审批卡；
// 停止与「这一轮已停止」；群设置改名移人；群里点「新建会话」回到首页；重启后群与记录都在；窄侧栏群头像；深色 660 不溢出；删除群。
const [productArg, evidenceArg, toolingArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-group-chat-windows.mjs <正式 EXE> <新证据目录> <Playwright>",
);
const evidence = resolve(evidenceArg);
// 自动编辑的测试写工作区外的文件要批准，用它构造群里的审批卡。
const outside = (name) => join(evidence, "外部", name);
const profile = join(evidence, "local-profile");
const workspace = join(evidence, "群聊工作区");
const { _electron: electron } = createRequire(join(resolve(toolingArg), "package.json"))("playwright");
await mkdir(workspace, { recursive: true });

const text = (message) =>
	typeof message?.content === "string"
		? message.content
		: (message?.content ?? []).map((part) => part.text ?? "").join("");
// 按系统提示里的伙伴身份取各自的回复脚本；脚本用完时回复 NO_REPLY。
const calls = [];
const scripts = new Map();
const script = (name, ...replies) => scripts.set(name, [...(scripts.get(name) ?? []), ...replies]);
const model = await startMockModel({
	attachmentReply(messages) {
		const system = text(messages.find(({ role }) => role === "system" || role === "developer"));
		const call = {
			partner: system.match(/你是用户的伙伴「(.+?)」/)?.[1],
			system,
			user: text(messages.findLast(({ role }) => role === "user")),
		};
		calls.push(call);
		return scripts.get(call.partner)?.shift() ?? { text: "NO_REPLY" };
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
const groupRow = (name) => page.locator("#sidebar-group-list .sidebar-group", { hasText: name });
const rounds = () => page.locator("#group-timeline .group-round").count();
/** 等到群里写了第 count 条轮次结束行。 */
const roundEnd = (count) => until(async () => (await rounds()) >= count, `等待第 ${count} 轮结束`);
/** 群里看得见的成员发言：名字与正文。 */
const memberLines = () =>
	page
		.locator("#group-timeline .group-member")
		.evaluateAll((nodes) =>
			nodes.map(
				(node) => `${node.querySelector("h2").textContent}：${node.querySelector(".message-text").textContent.trim()}`,
			),
		);
async function sendGroup(input) {
	await by("group-prompt").fill(input);
	await by("group-send").click();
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
			dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
			dialog.showMessageBox = async () => ({ response: 0 });
		},
		{ folder: workspace },
	);
	await page.waitForFunction(() => window.flower && document.querySelector("#prompt"));
	await page.locator("#new-session:not(:disabled)").waitFor();
}

try {
	step("准备：启动候选包，配置模型，建三位伙伴（审查只读、测试与文档自动编辑）");
	await boot();
	await evaluate(
		(baseUrl) => window.flower.saveModel({ serviceId: "", name: "主服务", baseUrl, modelId: "local-test", apiKey: "" }),
		model.baseUrl,
	);
	for (const [name, writeMode, preset] of [
		["审查", "read", "a01"],
		["测试", "auto", "a02"],
		["文档", "auto", "a03"],
	])
		await evaluate((input) => window.flower.savePartner(input), {
			name,
			intro: `${name}的简介`,
			persona: "",
			writeMode,
			model: null,
			avatar: { preset },
		});
	await page.locator("#sidebar-partner-list .sidebar-partner").nth(2).waitFor();

	step("一、伙伴「⋯ → 发起群聊」预选这位；「＋ → 新建群聊」选文件夹与成员，保存后进入群聊");
	const reviewRow = page.locator("#sidebar-partner-list .sidebar-partner", { hasText: "审查" });
	await reviewRow.hover();
	await reviewRow.locator(".sidebar-partner-more").click();
	await page.getByRole("menuitem", { name: "发起群聊", exact: true }).click();
	await by("group-form").waitFor();
	assert.equal(await by("group-heading").textContent(), "新建群聊");
	assert.deepEqual(
		await page
			.locator("#group-members input:checked")
			.evaluateAll((inputs) =>
				inputs.map((input) => input.closest("label").querySelector(".group-member-name").textContent),
			),
		["审查"],
	);
	await by("group-cancel").click();
	await by("partner-add").click();
	await page.getByRole("menuitem", { name: "新建群聊", exact: true }).click();
	await by("group-form").waitFor();
	await page.locator("#group-workspace-choice").click();
	await page.getByRole("option", { name: "选择文件夹…", exact: true }).click();
	await until(async () => (await page.locator("#group-workspace-choice").textContent()) === "群聊工作区", "选好文件夹");
	for (const name of ["审查", "测试", "文档"]) await page.locator(".group-member-option", { hasText: name }).click();
	assert.equal(await by("group-name").getAttribute("placeholder"), "审查、测试、文档");
	assert.match(await by("group-members-hint").textContent(), /已选 3 位/);
	// 勾选的先后就是发言顺序，卡片上标数字（卡片本身按侧栏里的先后排）。
	for (const [index, name] of ["审查", "测试", "文档"].entries())
		assert.equal(
			await page.locator(".group-member-option", { hasText: name }).locator(".group-member-order").textContent(),
			String(index + 1),
		);
	await shot("01-新建群聊");
	await by("group-name").fill("登录页改版");
	await page.locator("#group-form [type=submit]").click();
	await by("group-chat").waitFor();
	await groupRow("登录页改版").waitFor();
	// 空群列出成员与用法；点头像在光标处点名，紧挨着字时补空格。
	await by("group-intro").waitFor();
	assert.equal(await page.locator("#group-intro button").count(), 3);
	await by("group-prompt").fill("请");
	await by("group-intro").getByRole("button", { name: "点名 审查", exact: true }).click();
	assert.equal(await by("group-prompt").inputValue(), "请 @审查 ");
	await shot("01b-空群说明与点名");
	await by("group-prompt").fill("");
	assert.equal(await groupRow("登录页改版").locator(".sidebar-group-count").textContent(), "3");
	assert.equal(await groupRow("登录页改版").getAttribute("aria-current"), "true");
	assert.equal(await by("title").textContent(), "登录页改版");
	assert.equal(await by("title-workspace").textContent(), "群聊工作区");
	assert(await by("title-group").isVisible(), "标题栏有成员头像与群设置");
	assert.equal((await state()).sessions.length, 0, "群聊不进会话列表");
	// 新建的空群读完记录后不再显示「正在读取群聊…」。
	await until(() => by("group-status").isHidden(), "空群读完记录后仍显示「正在读取群聊…」", 50);
	results.push(
		"「⋯ → 发起群聊」预选这位伙伴；「＋ → 新建群聊」选文件夹与三位成员（群名占位按勾选先后把名字相连），保存后进入群聊，侧栏伙伴下面出现群行（人数 3、选中），标题栏显示群名、工作区与成员头像，会话列表为空，空群读完记录后不显示「正在读取群聊…」",
	);

	step("二、「@」补全与点名：只有被 @ 的回答，名字高亮");
	script("审查", { text: "令牌放在 localStorage 不安全。" });
	await by("group-prompt").fill("");
	await by("group-prompt").pressSequentially("@审");
	await page.locator("#group-mention-menu .group-mention-option", { hasText: "审查" }).waitFor();
	await page.keyboard.press("Enter");
	assert.equal(await by("group-prompt").inputValue(), "@审查 ");
	await by("group-prompt").pressSequentially("看下登录页");
	await by("group-send").click();
	await roundEnd(1);
	assert.deepEqual(await memberLines(), ["审查：令牌放在 localStorage 不安全。"]);
	assert.equal(await page.locator("#group-timeline .group-user .group-mention").first().textContent(), "@审查");
	assert.deepEqual(
		calls.map(({ partner }) => partner),
		["审查"],
	);
	assert.match(calls[0].system, /【群聊】这条对话是你在群「登录页改版」里的视角/);
	await shot("02-点名回答");
	results.push(
		"输入「@审」弹出成员补全，回车填入「@审查 」；发出后只有审查回答，用户消息里的「@审查」高亮，系统提示带群聊说明",
	);

	step("三、没 @：按成员顺序问，没话说的不显示，一圈没人说话显示「伙伴们说完了 · 继续讨论」");
	calls.length = 0;
	script("审查", { text: "建议改成 HttpOnly Cookie。" });
	await sendGroup("大家怎么看");
	await roundEnd(2);
	assert.deepEqual((await memberLines()).slice(1), ["审查：建议改成 HttpOnly Cookie。"]);
	assert.deepEqual(
		calls.map(({ partner }) => partner),
		["审查", "测试", "文档"],
	);
	assert.match(calls[1].user, /审查：建议改成 HttpOnly Cookie。/);
	const lastRound = page.locator("#group-timeline .group-round").last();
	assert.equal(await lastRound.locator(".compaction-label").textContent(), "伙伴们说完了");
	assert(await lastRound.locator(".group-continue").isVisible(), "最后一行带「继续讨论」");
	await shot("03-轮流接话");
	results.push(
		"不 @ 时三位按顺序被问，后问的看到前面的回答；测试、文档回 NO_REPLY 不显示；结束行「伙伴们说完了」带「继续讨论」",
	);

	step("四、测试写工作区外的文件：群里出带名字的审批卡，批准后写入");
	script(
		"测试",
		{ toolCall: { name: "write_file", args: { path: outside("b.txt"), content: "x" } } },
		{ text: "写好了。" },
	);
	await sendGroup("@测试 写个文件");
	await by("write-approval").waitFor();
	assert(
		await evaluate(() => document.getElementById("group-chat").contains(document.getElementById("write-approval"))),
		"审批卡在群聊面板里",
	);
	assert.match(await by("write-approval").textContent(), /测试/);
	await shot("04-群里的审批卡");
	await by("write-allow").click();
	await roundEnd(3);
	assert.equal((await memberLines()).at(-1), "测试：写好了。");
	assert.equal(await readFile(outside("b.txt"), "utf8"), "x");
	results.push("测试写工作区外的文件时，审批卡出现在群聊面板里并写明「测试」，批准后写入 b.txt 并回复");

	step("五、停止：测试等审批时点发送键（输入为空时是停止键），它标「已停止」，结束行「这一轮已停止」");
	script("测试", { toolCall: { name: "write_file", args: { path: outside("c.txt"), content: "x" } } });
	await sendGroup("@测试 再写一个");
	await by("write-approval").waitFor();
	await page.waitForFunction(() => document.querySelector("#group-send").dataset.state === "stop");
	assert.equal(await by("group-send").getAttribute("title"), "停止这一轮");
	assert.match(await by("group-turns").textContent(), /正在说：测试/);
	// 空输入回车不停止：发送键仍是停止键，这一轮还在。
	await by("group-prompt").press("Enter");
	assert.equal(await by("group-send").getAttribute("data-state"), "stop");
	// 有字时发送键回到发送（讨论中插话）。
	await by("group-prompt").fill("补一句");
	assert.equal(await by("group-send").getAttribute("data-state"), "send");
	await by("group-prompt").fill("");
	await by("group-send").click();
	await roundEnd(4);
	assert.equal(await page.locator("#group-timeline .group-member").last().locator(".status").textContent(), "已停止");
	assert.equal(
		await page.locator("#group-timeline .group-round").last().locator(".compaction-label").textContent(),
		"这一轮已停止",
	);
	await assert.rejects(access(outside("c.txt")));
	results.push(
		"等审批时空输入的发送键为停止键（回车不停止、有字时回到发送）、上方写「正在说：测试」；点停止后测试标「已停止」，结束行「这一轮已停止」，c.txt 没有写入",
	);

	step("六、继续讨论：开一轮开放接话");
	calls.length = 0;
	await page.locator("#group-timeline .group-round").last().locator(".group-continue").click();
	await roundEnd(5);
	assert.match(calls[0].user, /用户请大家接着讨论。/);
	results.push("点「继续讨论」开一轮没有点名的接话，提示写明用户请大家接着讨论");

	step("七、群设置：改名并移出审查，侧栏与标题栏随之更新");
	await by("group-settings-open").click();
	await by("group-form").waitFor();
	assert.equal(await by("group-heading").textContent(), "群设置「登录页改版」");
	assert(await page.locator("#group-workspace-choice").isDisabled(), "工作区建好后不能换");
	await by("group-name").fill("发版群");
	await page.locator(".group-member-option", { hasText: "审查" }).click();
	await page.locator("#group-form [type=submit]").click();
	await groupRow("发版群").waitFor();
	assert.equal(await groupRow("发版群").locator(".sidebar-group-count").textContent(), "2");
	assert.equal(await by("title").textContent(), "发版群");
	results.push("群设置里工作区不可改；改名「发版群」并移出审查后，侧栏群行人数 2，标题栏随之更新");

	step("七之二、群里点「新建会话」回到首页的新对话，再点群行回到群聊");
	await by("new-session").click();
	await until(async () => !(await by("group-chat").isVisible()) && (await by("empty").isVisible()), "回到首页");
	assert.equal((await state()).selected, "");
	await groupRow("发版群").locator(".sidebar-partner-open").click();
	await by("group-chat").waitFor();
	results.push("群聊中点「新建会话」离开群聊、显示首页新对话；点侧栏群行回到群聊");

	step("八、重启：群与记录都在");
	await limit(app.close(), "关闭应用");
	await boot();
	await groupRow("发版群").waitFor();
	await by("group-chat").waitFor();
	await until(async () => (await rounds()) === 5, "重启后读回群聊记录");
	assert((await memberLines()).includes("审查：令牌放在 localStorage 不安全。"), "移出的成员以前的发言保留署名");
	results.push("重启后侧栏群行与群聊记录都在，移出的审查以前的发言仍署名显示");

	step("九、窄侧栏只显示群头像；深色 660 窄窗不溢出");
	await by("sidebar-toggle").click();
	await until(() => evaluate(() => document.getElementById("workbench").dataset.sidebar === "collapsed"), "收起侧栏");
	assert(await groupRow("发版群").locator(".partner-stack").isVisible(), "窄侧栏显示群的叠放头像");
	assert.equal(await groupRow("发版群").locator(".sidebar-partner-name").isVisible(), false);
	await shot("05-窄侧栏");
	await by("sidebar-toggle").click();
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(660, 760));
	await evaluate(() => window.flowerTheme.apply({ ...window.flowerTheme.saved, mode: "dark" }));
	await until(
		() => evaluate(() => innerWidth === 660 && document.documentElement.dataset.scheme === "dark"),
		"切换深色窄窗",
	);
	await noOverflow("窄窗群聊", ["group-chat", "group-scroll", "group-composition"]);
	await shot("06-深色窄窗群聊");
	results.push("窄侧栏只显示群的叠放头像；深色主题、660 像素窄窗下群聊面板不溢出");

	step("十、删除群：确认后侧栏不再列出，伙伴不受影响");
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1282, 801));
	await groupRow("发版群").hover();
	await groupRow("发版群").locator(".sidebar-partner-more").click();
	await page.getByRole("menuitem", { name: "删除群", exact: true }).click();
	await by("confirm-dialog").waitFor();
	await by("confirm-apply").click();
	await until(async () => (await groupRow("发版群").count()) === 0, "群行消失");
	assert.equal(await by("group-chat").isVisible(), false);
	assert.equal(await page.locator("#sidebar-partner-list .sidebar-partner").count(), 3);
	results.push("「⋯ → 删除群」确认后群行消失、群聊面板关闭，三位伙伴仍在");

	await writeFile(join(evidence, "群聊验收.json"), `${JSON.stringify({ results }, null, "\t")}\n`);
	console.log(results.join("\n"));
	console.log("全部通过");
} catch (error) {
	console.error(error);
	await page?.screenshot({ path: join(evidence, "失败.png") }).catch(() => {});
	await writeFile(
		join(evidence, "群聊验收.json"),
		`${JSON.stringify({ results, error: String(error) }, null, "\t")}\n`,
	).catch(() => {});
	process.exitCode = 1;
} finally {
	if (app) await limit(app.close(), "关闭应用").catch(() => app.process().kill());
	await model.close();
	globalThis.clearTimeout(watchdog);
}
