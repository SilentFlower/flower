import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { chooseFolder, clickSend } from "./workspace-chip.mjs";

const [exeArg, evidenceArg, toolingArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-sidebar-sessions-windows.mjs <EXE> <新证据目录> <Playwright>",
);
const executablePath = resolve(exeArg);
const evidence = resolve(evidenceArg);
// 自动编辑下改工作区外的文件要批准，用它构造等待批准的会话。
const outsideNotes = join(evidence, "外部-notes.txt");
const profile = join(evidence, "profile");
const store = join(profile, "local-workbench");
const workspace = join(evidence, "侧栏会话验收");
const require = createRequire(join(resolve(toolingArg), "package.json"));
const { _electron: electron } = require("playwright");

let releaseLong;
const longGate = new Promise((done) => {
	releaseLong = done;
});
const requests = [];
let edits = 0;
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
					id: "flower-sidebar-qa",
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
			edits += 1;
			emit({
				role: "assistant",
				tool_calls: [
					{
						index: 0,
						id: `call_edit_${edits}`,
						type: "function",
						function: {
							name: "edit_file",
							arguments: JSON.stringify({ path: outsideNotes, edits: [{ oldText: "旧", newText: `新${edits}` }] }),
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
await mkdir(workspace);
let app;
let page;
const by = (id) => page.locator(`#${id}`);
const state = () => page.evaluate(() => window.flower.state());
const qa = () => app.evaluate(() => globalThis.sidebarQA);
const results = [];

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

/** 启动候选包并安装主进程替身：选目录、关窗确认、系统通知、任务栏闪烁与模拟失焦。 */
async function boot() {
	app = await electron.launch({
		executablePath,
		chromiumSandbox: true,
		timeout: 30_000,
		args: [`--user-data-dir=${profile}`],
	});
	page = await app.firstWindow();
	page.setDefaultTimeout(15000);
	await app.evaluate(
		({ app, BrowserWindow, Notification, dialog }, ids) => {
			if (!app.isPackaged || app.getPath("userData").toLowerCase() !== ids.profile.toLowerCase())
				throw new Error("候选程序或隔离资料目录不匹配");
			const qa = { notices: [], flashes: [], boxes: [], unfocused: false };
			globalThis.sidebarQA = qa;
			dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [ids.workspace] });
			// 关窗确认选「仍然关闭」，用于构造运行中退出的中断会话。
			dialog.showMessageBox = async (_window, options) => {
				qa.boxes.push(options.message);
				return { response: 0 };
			};
			Notification.prototype.show = function () {
				qa.notices.push({ title: this.title, body: this.body });
			};
			const flash = BrowserWindow.prototype.flashFrame;
			BrowserWindow.prototype.flashFrame = function (value) {
				qa.flashes.push(value);
				return flash.call(this, value);
			};
			// 私有桌面没有真实前台切换，用替身模拟窗口在后台。
			const focused = BrowserWindow.prototype.isFocused;
			BrowserWindow.prototype.isFocused = function () {
				return qa.unfocused ? false : focused.call(this);
			};
		},
		{ profile, workspace },
	);
	await page.waitForFunction(() => document.querySelector("#model-picker-open")?.disabled === false);
}

async function sessionId(title) {
	return (await state()).sessions.find((entry) => entry.title === title)?.id;
}

const rowOf = (title) =>
	page.locator("#sessions .managed-row").filter({ has: page.locator(".session-name", { hasText: title }) });

/** 侧栏会话列表的可见顺序：日期标题记为「# 标题」，会话行记为标题。 */
const listing = () =>
	page.evaluate(() =>
		[...document.querySelector("#sessions").children].map((node) =>
			node.matches("h3") ? `# ${node.textContent}` : (node.querySelector(".session-name")?.textContent ?? "?"),
		),
	);

async function menu(title, item) {
	await rowOf(title).first().click({ button: "right" });
	await page.locator("#sidebar-options").getByRole("menuitem", { name: item, exact: true }).click();
}

async function send(text) {
	const id = (await state()).selected;
	// 草稿还没有历史。
	const before = (await page.evaluate((session) => window.flower.history(session).catch(() => []), id)).length;
	await by("prompt").fill(text);
	await clickSend(page);
	return before;
}

async function settled(title, count) {
	await until(async () => {
		const id = await sessionId(title);
		const rows = id ? await page.evaluate((session) => window.flower.history(session), id) : [];
		// 只看最后一轮：被中断的会话中更早的一轮保持「已中断」。
		return rows.length === count && rows.at(-1).status === "succeeded";
	}, `「${title}」第 ${count} 轮完成`);
}

/** 本机某天中午的时刻；offset 为距今天的天数。 */
function noon(offset) {
	const date = new Date();
	return new Date(date.getFullYear(), date.getMonth(), date.getDate() - offset, 12).getTime();
}

const titles = ["今天会话", "昨天会话", "五天前会话", "三十天前会话", "置顶会话", "旧版会话"];

try {
	// 一、建 6 个会话，各发一条消息。
	await boot();
	await by("theme-open").click();
	await by("service-name").fill("本地验收模型");
	await by("base-url").fill(baseUrl);
	await by("model-id").fill("sidebar-local");
	await by("save-settings").click();
	await by("model-overview").waitFor();
	await by("settings-close-dialog").click();
	await chooseFolder(page);
	await page.waitForFunction(() => window.flower.state().then(({ selected }) => Boolean(selected)));
	for (const [index, title] of titles.entries()) {
		if (index) {
			await by("new-session").click();
			await until(async () => Boolean((await state()).draft), "新建会话");
		}
		await send(title);
		await settled(title, 1);
	}
	const ids = Object.fromEntries(await Promise.all(titles.map(async (title) => [title, await sessionId(title)])));
	assert(Object.values(ids).every(Boolean), JSON.stringify(ids));
	await until(
		async () => (await state()).sessions.every(({ createdAt, activeAt }) => createdAt && activeAt),
		"新会话带创建与活动时间",
	);
	await app.close();

	// 二、改写时间：模拟跨越多天的会话与一个升级前（没有时间字段）的会话。记录文件的请求时间同步改写，
	// 否则启动扫描会按记录文件把最近活动校正回今天。
	const today = Math.max(noon(0) - 12 * 3600000 + 60000, Date.now() - 60000);
	const seeds = {
		今天会话: { createdAt: noon(40), activeAt: today },
		昨天会话: { createdAt: noon(1), activeAt: noon(1) },
		五天前会话: { createdAt: noon(5), activeAt: noon(5) },
		三十天前会话: { createdAt: noon(30), activeAt: noon(30) },
		置顶会话: { createdAt: noon(20), activeAt: noon(20), pinned: true },
		旧版会话: { legacy: noon(3) },
	};
	const workbenchPath = join(store, "workbench.json");
	const saved = JSON.parse(await readFile(workbenchPath, "utf8"));
	for (const [title, seed] of Object.entries(seeds)) {
		const entry = saved.sessions.find(({ id }) => id === ids[title]);
		delete entry.createdAt;
		delete entry.activeAt;
		if (!seed.legacy) Object.assign(entry, seed);
		const recordPath = join(store, "sessions", `${ids[title]}.json`);
		const record = JSON.parse(await readFile(recordPath, "utf8"));
		const moment = seed.legacy ?? seed.activeAt;
		for (const request of record.requests) {
			request.startedAt = moment - 2000;
			request.endedAt = moment - 1000;
		}
		await writeFile(recordPath, JSON.stringify(record));
	}
	await writeFile(workbenchPath, JSON.stringify(saved));
	await writeFile(outsideNotes, "旧");

	// 三、按最近活动分组；升级前的会话按请求时间回填到「近 7 天」。
	await boot();
	const byActivity = [
		"# 置顶",
		"置顶会话",
		"# 今天",
		"今天会话",
		"# 昨天",
		"昨天会话",
		"# 近 7 天",
		"旧版会话",
		"五天前会话",
		"# 更早",
		"三十天前会话",
	];
	await until(async () => JSON.stringify(await listing()) === JSON.stringify(byActivity), "按最近活动分组");
	const legacy = (await state()).sessions.find(({ id }) => id === ids.旧版会话);
	assert.equal(legacy.createdAt, seeds.旧版会话.legacy - 2000);
	assert.equal(await by("sessions-sort").getAttribute("title"), "排序：最近活动");
	await page.screenshot({ path: join(evidence, "日期分组.png") });
	results.push("平铺视图按置顶、今天、昨天、近 7 天、更早分组，组内按最近活动；升级前会话按请求时间回填");

	// 行尾相对时间：与排序同一个时间；置顶行显示图钉不显示时间；悬停时让位给「⋯」。
	const timeOf = (title) => rowOf(title).first().locator(".session-time");
	const expectTimes = async (expected) => {
		for (const [title, pattern] of Object.entries(expected)) {
			const time = timeOf(title);
			if (!pattern) assert.equal(await time.isVisible(), false, `${title} 不显示时间`);
			else assert.match(await time.textContent(), pattern, title);
		}
	};
	const activityTimes = {
		今天会话: /^(?:now|[1-9]m)$/,
		昨天会话: /^(?:1[2-9]h|2[0-3]h|1d)$/,
		旧版会话: /^[23]d$/,
		五天前会话: /^[45]d$/,
		三十天前会话: /^(?:29d|1mo)$/,
		置顶会话: undefined,
	};
	await expectTimes(activityTimes);
	await rowOf("五天前会话").first().hover();
	assert.equal(await timeOf("五天前会话").evaluate((node) => getComputedStyle(node).visibility), "hidden");
	await page.mouse.move(1, 1);
	assert.equal(await timeOf("五天前会话").evaluate((node) => getComputedStyle(node).visibility), "visible");
	await page.locator("aside.sidebar").screenshot({ path: join(evidence, "行尾时间.png") });
	results.push(
		"会话行尾显示相对时间（今天的 now 或几分钟、昨天的几小时或 1d、5 天前 4d/5d、30 天前 29d/1mo），置顶行不显示，悬停时让位给「⋯」",
	);

	// 工作区视图：没有日期标题，组内同样排序、置顶在前。
	await by("view-workspaces").click();
	await until(
		async () =>
			JSON.stringify(await page.locator("#sessions .session-name").allTextContents()) ===
			JSON.stringify(byActivity.filter((item) => !item.startsWith("#"))),
		"工作区视图组内排序",
	);
	assert.equal(await page.locator("#sessions .session-section").count(), 0);
	await expectTimes(activityTimes);
	await page.locator("aside.sidebar").screenshot({ path: join(evidence, "工作区视图行尾时间.png") });
	await by("view-sessions").click();
	await page.locator("#sessions .session-section").first().waitFor();
	results.push("工作区视图无日期标题，组内按所选方式排序且置顶在前，行尾同样显示相对时间");

	// 按创建时间：「今天会话」创建于 40 天前，移到「更早」末尾。
	await by("sessions-sort").click();
	assert.equal(
		await page
			.locator("#sidebar-options")
			.getByRole("menuitemradio", { name: "按最近活动" })
			.getAttribute("aria-checked"),
		"true",
	);
	await page.locator("#sidebar-options").getByRole("menuitemradio", { name: "按创建时间" }).click();
	const byCreation = [
		"# 置顶",
		"置顶会话",
		"# 昨天",
		"昨天会话",
		"# 近 7 天",
		"旧版会话",
		"五天前会话",
		"# 更早",
		"三十天前会话",
		"今天会话",
	];
	await until(async () => JSON.stringify(await listing()) === JSON.stringify(byCreation), "按创建时间分组");
	assert.equal(await by("sessions-sort").getAttribute("title"), "排序：创建时间");
	// 「今天会话」创建于 40 天前：按创建时间排序时行尾随之显示 1mo。
	await until(async () => (await timeOf("今天会话").textContent()) === "1mo", "按创建时间的行尾时间");
	results.push("切换为按创建时间后分组与顺序随之变化，行尾时间改按创建时间");

	// 运行中不可归档；运行中关闭应用，下次启动列入中断提示。
	await rowOf("五天前会话").first().click();
	await until(async () => (await state()).selected === ids.五天前会话, "选中五天前会话");
	await send("长任务");
	await until(async () => (await state()).sessions.find(({ id }) => id === ids.五天前会话)?.busy, "长任务运行");
	await menu("五天前会话", "归档");
	await page.getByText("请先结束此会话正在运行或排队的任务。").first().waitFor();
	assert.equal((await state()).sessions.find(({ id }) => id === ids.五天前会话).archived, false);
	results.push("运行中归档被拒并提示原因");
	await app.close();

	// 四、重启：排序偏好保留；切回最近活动。
	await boot();
	await until(async () => (await by("sessions-sort").getAttribute("title")) === "排序：创建时间", "排序偏好保留");
	await until(async () => (await listing()).at(-1) === "今天会话", "重启后仍按创建时间");
	results.push("重启后排序偏好保留");
	await by("sessions-sort").click();
	await page.locator("#sidebar-options").getByRole("menuitemradio", { name: "按最近活动" }).click();
	await until(async () => (await listing())[3] === "五天前会话", "发过消息的会话在今天最前");

	// 五、归档中断的会话：从列表、中断提示与后台任务中消失，搜索仍可找到。
	await by("interrupted-banner").waitFor();
	assert.match(await by("interrupted-list").textContent(), /五天前会话/);
	assert((await page.evaluate(() => window.flower.backgroundTasks())).some(({ session }) => session === ids.五天前会话));
	await menu("五天前会话", "归档");
	await page.getByText("已归档「五天前会话」。").first().waitFor();
	await until(async () => !(await listing()).includes("五天前会话"), "归档后从列表消失");
	await by("interrupted-banner").waitFor({ state: "hidden" });
	assert(
		!(await page.evaluate(() => window.flower.backgroundTasks())).some(({ session }) => session === ids.五天前会话),
	);
	await by("session-search").fill("长任务");
	await rowOf("五天前会话").locator(".session-archived").waitFor();
	assert.equal(await rowOf("五天前会话").locator(".session-archived").textContent(), "已归档");
	await page.locator(".session-snippet").first().waitFor();
	await page.screenshot({ path: join(evidence, "搜索已归档.png") });
	results.push("归档后不在列表、中断提示与后台任务中；搜索正文命中并标「已归档」");

	// 「已归档」筛选中取消归档，回到列表与中断提示。
	await by("session-search").fill("");
	await by("session-filters").getByRole("button", { name: "已归档", exact: true }).click();
	await until(async () => JSON.stringify(await listing()) === JSON.stringify(["# 今天", "五天前会话"]), "已归档筛选");
	await page.screenshot({ path: join(evidence, "已归档筛选.png") });
	await menu("五天前会话", "取消归档");
	await until(async () => !(await listing()).includes("五天前会话"), "取消归档后不在已归档筛选中");
	await by("session-search").press("Escape");
	await until(async () => (await listing()).includes("五天前会话"), "取消归档后回到列表");
	await by("interrupted-banner").waitFor();
	results.push("「已归档」筛选中可取消归档，中断提示恢复");

	// 再次归档后打开它发消息，请求被接受后自动回到列表。
	await menu("五天前会话", "归档");
	await until(async () => !(await listing()).includes("五天前会话"), "再次归档");
	await by("session-search").fill("五天前会话");
	await rowOf("五天前会话").locator(".session-row").click();
	await until(async () => (await state()).selected === ids.五天前会话, "从搜索结果打开已归档会话");
	await by("session-search").press("Escape");
	const archivedTurns = await send("归档后再问");
	await settled("五天前会话", archivedTurns + 1);
	await until(async () => (await listing())[3] === "五天前会话", "发消息后回到今天最前");
	assert.equal((await state()).sessions.find(({ id }) => id === ids.五天前会话).archived, false);
	results.push("在已归档会话中发消息后自动取消归档并回到列表");

	// 在旧会话发消息，移到「今天」最前。
	await rowOf("三十天前会话").first().click();
	await until(async () => (await state()).selected === ids.三十天前会话, "选中三十天前会话");
	await send("旧会话新消息");
	await settled("三十天前会话", 2);
	await until(async () => (await listing())[3] === "三十天前会话", "旧会话移到今天最前");
	results.push("在旧会话发消息后移到「今天」最前");

	// 六、免打扰：完成时不通知、不闪烁，侧栏仍标未读；等待批准仍提醒；取消后恢复。
	await menu("今天会话", "免打扰");
	await rowOf("今天会话").locator(".sidebar-muted").waitFor();
	await rowOf("今天会话").first().click();
	await until(async () => (await state()).selected === ids.今天会话, "选中今天会话");
	await app.evaluate(() => {
		globalThis.sidebarQA.unfocused = true;
	});
	const quiet = await qa();
	const turns = await send("安静一问");
	await settled("今天会话", turns + 1);
	await until(
		async () => (await rowOf("今天会话").locator(".session-indicator").getAttribute("data-indicator")) === "done",
		"免打扰会话仍标未读",
	);
	assert.equal((await qa()).notices.length, quiet.notices.length);
	assert.equal((await qa()).flashes.length, quiet.flashes.length);
	await page.screenshot({ path: join(evidence, "免打扰.png") });
	await send("编辑文件");
	const { approval } = await until(async () => {
		const current = await state();
		return current.approval && current;
	}, "等待批准");
	const asked = await until(
		async () => (await qa()).notices.at(-1)?.body.includes("需要你批准") && (await qa()),
		"批准提醒",
	);
	assert.equal(asked.notices.length, quiet.notices.length + 1);
	assert(asked.flashes.length > quiet.flashes.length);
	await page.evaluate((id) => window.flower.decideApproval(id, "once"), approval.id);
	await settled("今天会话", turns + 2);
	assert.equal((await qa()).notices.length, asked.notices.length, "免打扰会话完成不提醒");
	await menu("今天会话", "取消免打扰");
	await rowOf("今天会话").locator(".sidebar-muted").waitFor({ state: "hidden" });
	await send("恢复提醒");
	await settled("今天会话", turns + 3);
	await until(async () => (await qa()).notices.at(-1)?.body === "任务已完成", "取消免打扰后完成提醒");
	await app.evaluate(() => {
		globalThis.sidebarQA.unfocused = false;
	});
	results.push("免打扰（模拟后台）：完成不通知不闪烁但标未读；等待批准仍提醒；取消后恢复");

	// 七、移除含已归档会话的工作区：确认框数量包含已归档，移除后记录文件删除。
	await menu("昨天会话", "归档");
	await until(async () => !(await listing()).includes("昨天会话"), "归档昨天会话");
	await by("view-workspaces").click();
	await page.locator("#sessions .workspace-group-toggle").first().click({ button: "right" });
	await page.locator("#sidebar-options").getByRole("menuitem", { name: "移除工作区", exact: true }).click();
	assert.match(await by("sidebar-detail").textContent(), /及其 6 条会话（含 1 条已归档）/);
	await by("sidebar-apply").click();
	await until(async () => !(await state()).sessions.length, "工作区移除");
	// 确认框提交不等待清理，记录文件在侧栏移除后随即删除。
	await until(async () => {
		const left = await Promise.all(
			Object.values(ids).map((id) =>
				stat(join(store, "sessions", `${id}.json`)).then(
					() => id,
					() => undefined,
				),
			),
		);
		return left.every((id) => !id);
	}, "记录文件删除");
	results.push("移除工作区时确认框计入已归档会话，移除后记录文件删除");

	await writeFile(join(evidence, "result.json"), JSON.stringify({ results, requests }, null, 2));
	console.log(`Windows 侧栏会话管理验收通过：\n- ${results.join("\n- ")}`);
} catch (error) {
	await page?.screenshot({ path: join(evidence, "failure.png"), timeout: 2000 }).catch(() => {});
	await writeFile(join(evidence, "failure.json"), JSON.stringify({ results, requests }, null, 2)).catch(() => {});
	throw error;
} finally {
	releaseLong();
	await app?.close();
	server.closeAllConnections();
	await new Promise((resolveClose) => server.close(resolveClose));
}
