import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { clickSend } from "./workspace-chip.mjs";

const [exeArg, evidenceArg, toolingArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-sidebar-home-windows.mjs <EXE> <新证据目录> <Playwright>",
);
const executablePath = resolve(exeArg);
const evidence = resolve(evidenceArg);
// 自动编辑下改工作区外的文件要批准，用它构造等待批准的会话。
const outsideNotes = join(evidence, "外部-notes.txt");
const profile = join(evidence, "profile");
// 五个工作区：两个同名的「资料」检查区分路径，「市场调研」归档唯一会话后成为空组。
const ws = {
	orders: join(evidence, "工作", "订单分析"),
	contract: join(evidence, "工作", "合同"),
	docsA: join(evidence, "项目甲", "资料"),
	docsB: join(evidence, "项目乙", "资料"),
	market: join(evidence, "工作", "市场调研"),
};
const require = createRequire(join(resolve(toolingArg), "package.json"));
const { _electron: electron } = require("playwright");

let releaseLong;
const longGate = new Promise((done) => {
	releaseLong = done;
});
const requests = [];
const server = createServer(async (req, res) => {
	try {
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
		const emit = (delta, finish_reason = null) =>
			res.write(
				`data: ${JSON.stringify({
					id: "flower-home-qa",
					object: "chat.completion.chunk",
					created: 1790000000,
					model: input.model,
					choices: [{ index: 0, delta, finish_reason }],
				})}\n\n`,
			);
		const say = (text) => {
			emit({ role: "assistant", content: text });
			emit({}, "stop");
			res.end("data: [DONE]\n\n");
		};
		// 会话标题直接取首条消息，侧栏按标题定位会话。
		if (system.includes("生成会话标题")) return say(prompt.match(/<user_message>\n([^\n]+)/)?.[1].trim() ?? "会话");
		requests.push(prompt.slice(0, 40));
		if (input.messages.at(-1).role === "tool") return say("已改好。");
		if (prompt.startsWith("编辑文件")) {
			emit({
				role: "assistant",
				tool_calls: [
					{
						index: 0,
						id: "call_edit_1",
						type: "function",
						function: {
							name: "edit_file",
							arguments: JSON.stringify({ path: outsideNotes, edits: [{ oldText: "旧", newText: "新" }] }),
						},
					},
				],
			});
			emit({}, "tool_calls");
			res.end("data: [DONE]\n\n");
			return;
		}
		if (prompt.startsWith("长任务")) await longGate;
		say(`回答：${prompt.slice(0, 20)}`);
	} catch {
		res.destroy();
	}
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
await mkdir(evidence);
for (const path of Object.values(ws)) await mkdir(path, { recursive: true });
await writeFile(outsideNotes, "旧");
let app;
let page;
const by = (id) => page.locator(`#${id}`);
const state = () => page.evaluate(() => window.flower.state());
const qa = () => app.evaluate(() => globalThis.homeQA);
const results = [];
// 看门狗：任何一步卡住都在收尾后以失败退出，不让私有桌面里的进程一直挂着。
const watchdog = globalThis.setTimeout(
	() => {
		console.error("验收超时，看门狗结束进程");
		process.exit(2);
	},
	10 * 60 * 1000,
);

async function until(check, description, timeout = 20000) {
	const end = Date.now() + timeout;
	do {
		try {
			const value = await check();
			if (value) return value;
		} catch {
			// 列表或菜单可能正在重绘，等待目标状态。
		}
		await setTimeout(100);
	} while (Date.now() < end);
	throw new Error(`等待超时：${description}`);
}

/** 启动候选包并安装主进程替身：选目录按 homeQA.folder 返回（为空即取消）、关窗确认选「仍然关闭」。 */
async function boot() {
	app = await electron.launch({
		executablePath,
		chromiumSandbox: true,
		timeout: 30_000,
		args: [`--user-data-dir=${profile}`],
	});
	page = await app.firstWindow();
	page.setDefaultTimeout(15000);
	await app.evaluate(({ app, dialog }, expected) => {
		if (!app.isPackaged || app.getPath("userData").toLowerCase() !== expected.toLowerCase())
			throw new Error("候选程序或隔离资料目录不匹配");
		const qa = { picks: 0, folder: undefined, boxes: [] };
		globalThis.homeQA = qa;
		dialog.showOpenDialog = async () => {
			qa.picks++;
			const folder = qa.folder;
			qa.folder = undefined;
			return folder ? { canceled: false, filePaths: [folder] } : { canceled: true, filePaths: [] };
		};
		dialog.showMessageBox = async (_window, options) => {
			qa.boxes.push(options.message);
			return { response: 0 };
		};
	}, profile);
	await page.waitForFunction(() => !document.querySelector("#new-session").disabled);
}

const pickFolder = (path) =>
	app.evaluate((_electron, folder) => {
		globalThis.homeQA.folder = folder;
	}, path);
const shot = (name) => page.screenshot({ path: join(evidence, `${name}.png`) });
const sessionId = async (title) => (await state()).sessions.find((entry) => entry.title === title)?.id;
const rowOf = (title) =>
	page.locator("#sessions .managed-row").filter({ has: page.locator(".session-name", { hasText: title }) });
const groupAt = (path) =>
	page.locator("#sessions .workspace-group").filter({ has: page.getByTitle(path, { exact: true }) });
/** 侧栏列出的会话标题（不含日期标题）。 */
const names = () => page.locator("#sessions .session-name").allTextContents();
const chip = () => by("workspace");
const otherFolder = () => by("workspace-menu").getByRole("menuitem", { name: "选择其他文件夹…", exact: true });

async function settled(title, count) {
	await until(async () => {
		const id = await sessionId(title);
		const rows = id ? await page.evaluate((session) => window.flower.history(session), id) : [];
		return rows.length === count && rows.at(-1).status === "succeeded";
	}, `「${title}」第 ${count} 轮完成`);
}

async function newDraft() {
	const before = (await state()).selected;
	await by("new-session").click();
	await until(async () => {
		const next = await state();
		return next.draft && next.selected !== before;
	}, "新建草稿");
}

/** 在当前草稿里经工作区标签「选择其他文件夹…」换到指定目录，返回时已在新草稿里。 */
async function switchFolder(path) {
	await pickFolder(path);
	await chip().click();
	await otherFolder().click();
	await until(async () => (await state()).draft?.path.toLowerCase() === path.toLowerCase(), `换到 ${path}`);
}

async function menu(title, item) {
	await rowOf(title).first().click({ button: "right" });
	await page.locator("#sidebar-options").getByRole("menuitem", { name: item, exact: true }).click();
}

try {
	await boot();
	await by("theme-open").click();
	await by("service-name").fill("本地验收模型");
	await by("base-url").fill(baseUrl);
	await by("model-id").fill("home-local");
	await by("save-settings").click();
	await by("model-overview").waitFor();
	await by("settings-close-dialog").click();

	// 一、侧栏骨架：入口顺序、已移除的入口、设置行。
	for (const id of ["assistant-home", "sidebar-tools", "sidebar-view", "session-search-toggle"])
		assert.equal(await by(id).count(), 0, `${id} 应已移除`);
	const order = await page.evaluate(() =>
		[
			"new-session",
			"session-search",
			"sidebar-automation",
			"sidebar-extensions",
			"partner-group-toggle",
			"view-sessions",
			"theme-open",
		].map((id) => document.getElementById(id).getBoundingClientRect().top),
	);
	assert(
		order.every((top, index) => !index || top > order[index - 1]),
		JSON.stringify(order),
	);
	const footer = await by("theme-open").evaluate((node) => {
		const style = getComputedStyle(node);
		return {
			border: style.borderTopWidth,
			radius: style.borderTopLeftRadius,
			height: node.getBoundingClientRect().height,
			gear: getComputedStyle(node.querySelector(":scope > .icon")).display,
			version: document.getElementById("desktop-version").textContent,
		};
	});
	assert.equal(footer.border, "0px");
	assert.equal(footer.radius, "6px");
	assert(footer.height <= 40, JSON.stringify(footer));
	assert.equal(footer.gear, "none");
	assert.match(footer.version, /^\d+\.\d+\.\d+/);
	// 搜索平时与侧栏其他行同形：透明底与边框，占位文字「搜索」，右侧快捷键提示，筛选按钮隐藏。
	const searchRest = await page.locator(".session-search").evaluate((node) => ({
		border: getComputedStyle(node).borderTopColor,
		background: getComputedStyle(node).backgroundColor,
		placeholder: node.querySelector("input").placeholder,
		key: node.querySelector(".session-search-key").textContent,
	}));
	assert.deepEqual(searchRest, {
		border: "rgba(0, 0, 0, 0)",
		background: "rgba(0, 0, 0, 0)",
		placeholder: "搜索",
		key: "Ctrl K",
	});
	assert(await by("session-filter-open").isHidden());
	// 「会话 | 工作区」是文字页签：无底色，选中项加粗并带强调色短线。
	const tabs = await page.evaluate(() => {
		const style = (id, pseudo) => getComputedStyle(document.getElementById(id), pseudo);
		return {
			group: getComputedStyle(document.querySelector(".sidebar-view")).backgroundColor,
			weight: style("view-sessions").fontWeight,
			mark: style("view-sessions", "::after").backgroundColor,
			idleMark: style("view-workspaces", "::after").content,
		};
	});
	const accent = await page.evaluate(() => {
		const probe = document.createElement("span");
		probe.style.color = "var(--accent)";
		document.body.append(probe);
		const color = getComputedStyle(probe).color;
		probe.remove();
		return color;
	});
	assert.deepEqual(tabs, { group: "rgba(0, 0, 0, 0)", weight: "600", mark: accent, idleMark: "none" });
	results.push(`侧栏顺序为新建、搜索、自动化、技能与扩展、列表标题、设置；设置行 ${JSON.stringify(footer)}`);
	results.push(`「会话 | 工作区」为文字页签，选中项加粗、短线为强调色 ${accent}`);
	results.push("搜索平时是一行「搜索 Ctrl K」，无边框、无底色、无筛选按钮");

	// 二、首页：工作区标签停在「直接对话」、字标字体、四列建议卡片只填入不发送。
	assert(await chip().isVisible());
	assert.equal(await chip().getAttribute("data-empty"), null);
	assert.equal(await by("workspace-label").textContent(), "直接对话");
	const brand = await by("home-wordmark").evaluate((node) => ({
		family: getComputedStyle(node).fontFamily,
		transform: getComputedStyle(node).transform,
		loaded: document.fonts.check('900 16px "HarmonyOS Sans SC"'),
	}));
	assert(brand.family.startsWith('"HarmonyOS Sans SC"'), brand.family);
	assert.equal(brand.transform, "none");
	assert(brand.loaded);
	const cards = await page.locator('#home-suggestions [data-part="home-suggestion"]').evaluateAll((nodes) =>
		nodes.map((node) => {
			const rect = node.getBoundingClientRect();
			return [Math.round(rect.x), Math.round(rect.y), node.querySelector(".suggestion-detail").textContent];
		}),
	);
	assert.equal(cards.length, 4);
	// 1282 宽窗口下四张排成一行，从左到右。
	assert(
		cards.every(([x, y], index) => y === cards[0][1] && (!index || x > cards[index - 1][0])),
		JSON.stringify(cards),
	);
	assert(cards.every(([, , text]) => text));
	// 建议从 20 条里随机取 4 条，点击把这条的完整提问填入输入框。
	await page.locator('#home-suggestions [data-part="home-suggestion"]').first().click();
	assert.match(await by("prompt").inputValue(), /^请.+。$/);
	assert.equal((await state()).sessions.length, 0);
	await shot("首页-未选工作区");
	results.push(`首页字标 ${brand.family.split(",")[0]}、无压缩；建议为一行四张卡片，点击只填入`);

	// 三、先写好再选工作区：取消对话框文字留着、还是直接对话；选定后文字带过去，发出只有一条会话。
	await by("prompt").fill("整理第三季度报表");
	await chip().click();
	await otherFolder().click();
	await until(async () => (await qa()).picks === 1, "打开目录对话框");
	assert.equal(await by("prompt").inputValue(), "整理第三季度报表");
	assert.equal((await state()).draft.direct, true);
	await switchFolder(ws.orders);
	assert.equal(await by("prompt").inputValue(), "整理第三季度报表");
	await clickSend(page);
	await settled("整理第三季度报表", 1);
	assert.equal((await qa()).picks, 2);
	assert.equal((await state()).sessions.length, 1);
	results.push("写好后再选工作区：取消对话框文字保留；选定目录后文字带过去，发出只有一条会话");

	// 四、顶栏「工作区 / 标题」；会话里不显示工作区标签。
	assert(await by("title-workspace").isVisible());
	assert.equal(await by("title-workspace").textContent(), "订单分析");
	assert.equal(await by("title").innerText(), "整理第三季度报表");
	assert(await chip().isHidden());
	await shot("顶栏工作区名");
	results.push("会话顶栏显示「订单分析 / 整理第三季度报表」，#title 仍只有会话名");

	// 五、草稿里经工作区标签换到另一个目录：文字带过去，侧栏不新增会话。
	await newDraft();
	assert(await chip().isVisible());
	assert.equal(await by("workspace-label").textContent(), "订单分析");
	await by("prompt").fill("合同条款比对");
	await chip().click();
	await by("workspace-menu").waitFor();
	assert.equal(
		await by("workspace-menu").locator('[aria-checked="true"] .workspace-menu-name').textContent(),
		"订单分析",
	);
	await shot("工作区菜单");
	await pickFolder(ws.contract);
	await otherFolder().click();
	await until(async () => (await state()).draft?.path.toLowerCase() === ws.contract.toLowerCase(), "换到合同目录");
	assert.equal(await by("prompt").inputValue(), "合同条款比对");
	assert.equal(await by("workspace-label").textContent(), "合同");
	assert.equal((await state()).sessions.length, 1);
	await clickSend(page);
	await settled("合同条款比对", 1);
	results.push("草稿里换工作区后文字保留、标签更新、侧栏不新增会话，发送后归入新工作区");

	// 六、其余工作区各一条会话；合同里一条等待批准，订单分析里一条长任务。
	for (const [path, title] of [
		[ws.docsA, "资料甲验收"],
		[ws.docsB, "资料乙验收"],
		[ws.market, "市场调研草案"],
	]) {
		await newDraft();
		await by("prompt").fill(title);
		await switchFolder(path);
		await clickSend(page);
		await settled(title, 1);
	}
	await rowOf("合同条款比对").locator(".session-row").click();
	await until(async () => (await state()).selected === (await sessionId("合同条款比对")), "选中合同会话");
	await newDraft();
	await by("prompt").fill("编辑文件 notes");
	await clickSend(page);
	await until(async () => (await state()).sessions.some(({ awaitingWrite }) => awaitingWrite), "等待批准");
	await rowOf("整理第三季度报表").locator(".session-row").click();
	await newDraft();
	await by("prompt").fill("长任务：订单数据清洗");
	await clickSend(page);
	await until(
		async () => (await state()).sessions.some(({ title, busy }) => title.startsWith("长任务") && busy),
		"长任务运行",
	);
	await rowOf("合同条款比对").locator(".session-row").click();

	// 七、行首状态位：运行中圆环、待批准琥珀点加文字、空闲留空占位且标题对齐；结束后为完成未读。
	const slot = (title) =>
		rowOf(title)
			.locator(".session-row")
			.evaluate((row) => {
				const dot = row.firstElementChild;
				const style = getComputedStyle(dot);
				return {
					first: dot.classList.contains("session-indicator"),
					indicator: dot.dataset.indicator,
					visibility: style.visibility,
					background: style.backgroundColor,
					border: style.borderTopColor,
					nameX: row.querySelector(".session-name").getBoundingClientRect().x,
				};
			});
	const warn = await page.evaluate(() => {
		const probe = document.createElement("span");
		probe.style.color = "var(--warn)";
		document.body.append(probe);
		const color = getComputedStyle(probe).color;
		probe.remove();
		return color;
	});
	const running = await until(async () => {
		const value = await slot("长任务：订单数据清洗");
		return value.indicator === "running" && value;
	}, "运行中状态位");
	const approval = await until(async () => {
		const value = await slot("编辑文件 notes");
		return value.indicator === "approval" && value;
	}, "待批准状态位");
	const idle = await slot("资料甲验收");
	assert(running.first && running.visibility === "visible", JSON.stringify(running));
	assert.equal(approval.background, warn);
	assert(await rowOf("编辑文件 notes").getByText("待批准", { exact: true }).isVisible());
	assert.equal(idle.indicator, "");
	assert.equal(idle.visibility, "hidden");
	assert(Math.abs(idle.nameX - running.nameX) <= 0.5, JSON.stringify({ idle, running }));
	await shot("侧栏会话-浅色");
	releaseLong();
	await until(async () => (await slot("长任务：订单数据清洗")).indicator === "done", "完成未读");
	results.push(`行首状态位：运行中、待批准（${warn}）、完成未读；空闲留空占位，标题左对齐`);

	// 八、搜索常驻：Ctrl+K、状态标签、工作区下拉、点会话区不清空、Esc 清空。
	await page.keyboard.press("Control+K");
	await until(() => page.evaluate(() => document.activeElement?.id === "session-search"), "Ctrl+K 聚焦搜索框");
	await by("session-filters").waitFor();
	assert.equal(await by("session-search").getAttribute("placeholder"), "搜索标题或内容…");
	assert(await by("session-filter-open").isVisible());
	assert(await by("session-search-key").isHidden());
	const filters = by("session-filters");
	await filters.getByRole("button", { name: "待批准", exact: true }).click();
	await until(async () => JSON.stringify(await names()) === JSON.stringify(["编辑文件 notes"]), "待批准筛选");
	assert.equal(await filters.getByRole("button", { name: "待批准", exact: true }).getAttribute("aria-pressed"), "true");
	await shot("搜索筛选");
	await by("session-workspace-filter").click();
	await page.locator("#sidebar-options").getByRole("menuitemradio", { name: "订单分析", exact: true }).click();
	await by("session-search-empty").waitFor();
	await filters.getByRole("button", { name: "全部", exact: true }).click();
	await until(
		async () => JSON.stringify(await names()) === JSON.stringify(["长任务：订单数据清洗", "整理第三季度报表"]),
		"工作区筛选",
	);
	assert.equal(await by("session-workspace-filter-label").textContent(), "订单分析");
	await by("prompt").click();
	assert(await filters.isVisible());
	assert(await by("session-search-clear").isVisible());
	assert.equal((await names()).length, 2);
	await by("session-search").press("Escape");
	await until(async () => (await names()).length === 7, "Esc 清空后恢复完整列表");
	await by("prompt").click();
	await filters.waitFor({ state: "hidden" });
	assert(await by("session-search-key").isVisible());
	assert.equal(await by("session-search").getAttribute("placeholder"), "搜索");
	results.push(
		"Ctrl+K 就地变成输入框并展开筛选；状态与工作区筛选生效且标签保持选中；点会话区不清空，Esc 清空，离开后恢复为一行",
	);

	// 九、工作区视图：同名带路径、无竖线对齐、空组新建、组头「+」、折叠计数、重启保持。
	await menu("市场调研草案", "归档");
	await until(async () => !(await names()).includes("市场调研草案"), "归档市场调研");
	await by("view-workspaces").click();
	assert(await groupAt(ws.orders).locator(".workspace-group-path").isHidden());
	assert.equal(await groupAt(ws.docsA).locator(".workspace-group-path").textContent(), "…\\项目甲");
	assert.equal(await groupAt(ws.docsB).locator(".workspace-group-path").textContent(), "…\\项目乙");
	const layout = await groupAt(ws.orders).evaluate((group) => ({
		line: getComputedStyle(group.querySelector(".workspace-group-entries")).borderInlineStartWidth,
		groupX: group.querySelector(".workspace-group-name").getBoundingClientRect().x,
		rowX: group.querySelector(".session-name").getBoundingClientRect().x,
	}));
	assert.equal(layout.line, "0px");
	assert(Math.abs(layout.groupX - layout.rowX) <= 1, JSON.stringify(layout));
	const market = groupAt(ws.market);
	assert.equal(await market.locator(".workspace-group-empty").textContent(), "暂无会话 · 新建会话");
	await market.getByRole("button", { name: "新建会话", exact: true }).click();
	await until(async () => (await state()).draft?.path.toLowerCase() === ws.market.toLowerCase(), "空组新建");
	assert.equal(await by("workspace-label").textContent(), "市场调研");
	await groupAt(ws.orders).locator(".workspace-group-toggle").hover();
	const plus = groupAt(ws.orders).locator(".sidebar-create");
	assert.equal(await plus.getAttribute("aria-label"), "在「订单分析」新建会话");
	await until(async () => (await plus.evaluate((node) => getComputedStyle(node).opacity)) === "1", "悬停显示「+」");
	await plus.click();
	await until(async () => (await state()).draft?.path.toLowerCase() === ws.orders.toLowerCase(), "组头新建");
	const contract = groupAt(ws.contract).locator(".workspace-group-toggle");
	await contract.click();
	assert.equal(await contract.getAttribute("aria-expanded"), "false");
	// 悬停时状态让位给「+」与「⋯」，移开指针再看折叠后的计数与待批准。
	await page.mouse.move(600, 400);
	assert.equal(await contract.locator(".workspace-group-count").textContent(), "2");
	// 读屏名称同样带上折叠后可见的会话数与待处理状态。
	assert.match(await contract.getAttribute("aria-label"), /^合同，.+，待批准，2 个会话$/);
	assert(await contract.getByText("待批准", { exact: true }).isVisible());
	await shot("工作区分组-浅色");
	await app.close();
	app = undefined;
	await boot();
	await until(async () => (await by("view-workspaces").getAttribute("aria-pressed")) === "true", "重启后仍为工作区视图");
	await until(
		async () => (await groupAt(ws.contract).locator(".workspace-group-toggle").getAttribute("aria-expanded")) === "false",
		"重启后合同组仍折叠",
	);
	assert.equal(await groupAt(ws.orders).locator(".workspace-group-toggle").getAttribute("aria-expanded"), "true");
	results.push(
		"工作区视图：唯一名一行、同名带「…\\项目甲/乙」、无竖线且对齐、空组与组头「+」可新建、折叠显示 2 与待批准、重启保持折叠",
	);

	// 十、窄侧栏：自动化、技能与扩展与设置图标可见。
	await by("sidebar-toggle").click();
	assert(await by("sidebar-automation").isVisible());
	assert(await by("sidebar-extensions").isVisible());
	assert(await by("new-session").isHidden());
	assert(await by("theme-open").locator(":scope > .icon").isVisible());
	await shot("窄侧栏");
	await by("sidebar-toggle").click();
	results.push("窄侧栏显示自动化、技能与扩展与设置图标");

	// 十一、回到首页：新对话沿用上次用的工作区，不用再选；菜单第一项是「直接对话」，换到已有的工作区不打开对话框。
	await page.evaluate(() => window.flower.selectSession(""));
	await until(async () => (await state()).draft && !(await state()).draft.direct, "回到沿用工作区的首页");
	const before = (await state()).sessions.length;
	const picks = (await qa()).picks;
	await by("prompt").fill("汇总回款数据");
	await chip().click();
	await by("workspace-menu").waitFor();
	assert.equal(await by("workspace-menu").locator(".workspace-menu-name").first().textContent(), "直接对话");
	await shot("首页工作区菜单");
	await page.keyboard.press("Escape");
	await by("workspace-menu").waitFor({ state: "hidden" });
	assert.equal(await by("prompt").inputValue(), "汇总回款数据");
	await chip().click();
	await by("workspace-menu")
		.locator(".workspace-menu-item")
		.filter({ has: page.locator(".workspace-menu-name", { hasText: "订单分析" }) })
		.click();
	await until(async () => (await by("workspace-label").textContent()) === "订单分析", "换到订单分析");
	await clickSend(page);
	await settled("汇总回款数据", 1);
	assert.equal((await state()).sessions.length, before + 1);
	assert.equal((await state()).selected, await sessionId("汇总回款数据"));
	assert.equal((await qa()).picks, picks);
	results.push("回到首页沿用上次的工作区；菜单第一项是「直接对话」，换到「订单分析」后发出，只多一条会话");

	// 十二、深色主题截图。
	await page.evaluate(() => window.flowerTheme.apply({ ...window.flowerTheme.saved, mode: "dark" }));
	await page.waitForFunction(() => document.documentElement.dataset.scheme === "dark");
	await shot("工作区分组-深色");
	await by("view-sessions").click();
	await shot("侧栏会话-深色");
	await page.evaluate(() => window.flower.selectSession(""));
	await until(async () => Boolean((await state()).draft), "深色首页");
	await shot("首页-深色");
	await page.evaluate(() => window.flowerTheme.apply({ ...window.flowerTheme.saved, mode: "light" }));
	await shot("首页-浅色");
	results.push("深浅主题截图：侧栏会话、工作区分组、首页");

	await writeFile(join(evidence, "result.json"), JSON.stringify({ results, requests }, null, 2));
	console.log(`Windows 侧栏与首页验收通过：\n- ${results.join("\n- ")}`);
} catch (error) {
	console.error(error);
	process.exitCode = 1;
	await page?.screenshot({ path: join(evidence, "failure.png"), timeout: 2000 }).catch(() => {});
	await writeFile(join(evidence, "failure.json"), JSON.stringify({ results, requests }, null, 2)).catch(() => {});
} finally {
	releaseLong();
	if (app) {
		const closing = app.close();
		const closed = await Promise.race([closing.then(() => true), setTimeout(15000).then(() => false)]);
		if (!closed) app.process().kill();
	}
	server.closeAllConnections();
	await new Promise((resolveClose) => server.close(resolveClose));
	globalThis.clearTimeout(watchdog);
}
