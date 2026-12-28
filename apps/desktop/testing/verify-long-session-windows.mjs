import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";
import { chooseFolder } from "./workspace-chip.mjs";

// 长对话测量（UI 调整 3g，长对话性能任务沿用）：用本机假模型在真实界面里跑满 200 轮（回复含标题、列表，每 3 轮一个代码块、
// 每 5 轮一张表，每 4 轮一次读文件步骤、每 6 轮一段思考），再量：每轮从发送到完成的耗时随轮数的变化、流式输出期间的帧间隔、
// 两个会话来回切（时间线仍在内存）、逐出内存后与重启后首次打开的耗时、从底部逐帧滚到顶部的帧间隔与跳动。
// 最后 4 轮依次为：一行短回复、流式输出（量帧间隔）、流式输出时点导航刻度跳转、一行短回复（回到底部后继续跟随）。
// 网关一次请求最多带 500 条消息（超出按上下文超长处理）：200 轮里 49 次读文件各多 2 条，最后一轮发出时是 497 条。
// 功能检查（阅读位置按轮次恢复、切到群聊再回来、贴底切回仍贴底、跳转不被流式输出打断、回到底部后继续跟随、
// 用量浮卡完整且在最上层、滚动不跳）不通过时记下继续量，最后列出并以非零退出；数字打印并写进 result.json。
// 等待完成用定时轮询，不用定位器的逐帧轮询，免得测量本身每帧强制排版。
// 用法：verify-long-session-windows.mjs <EXE> <新证据目录> <Playwright> [轮数，默认 200，至少 30]
const [exeArg, evidenceArg, toolingArg, roundsArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-long-session-windows.mjs <EXE> <新证据目录> <Playwright> [轮数]",
);
const executablePath = resolve(exeArg);
const evidence = resolve(evidenceArg);
const rounds = Number(roundsArg ?? 200);
const profile = join(evidence, "profile");
const workspace = join(evidence, "长对话工作区");
const require = createRequire(join(resolve(toolingArg), "package.json"));
const { _electron: electron } = require("playwright");
await mkdir(evidence);
await mkdir(workspace);
await writeFile(join(workspace, "说明.txt"), "核对每一批订单的数量与金额。");
const text = (message) => JSON.stringify(message?.content ?? "");
const toolResults = (messages) =>
	messages.slice(messages.findLastIndex(({ role }) => role === "user") + 1).filter(({ role }) => role === "tool").length;

/** 第 n 轮的回复：长度与版式接近日常回答。@param {number} n 轮次 @returns {string} Markdown */
function answer(n) {
	const parts = [
		`## 第 ${n} 批订单小结`,
		`这一批共核对 ${40 + (n % 17)} 条订单，其中 ${n % 5} 条金额与明细不一致，已按部门列出差异与可能的原因。整体数量较上一批${n % 2 ? "略有增加" : "基本持平"}，退货集中在少数几个品类。`,
		[
			"- 华东区：数量与金额一致",
			`- 华南区：${n % 3} 条重复录入`,
			"- 西北区：缺少两张发票",
			"- 其余部门：未发现问题",
		].join("\n"),
	];
	if (n % 3 === 0)
		parts.push(
			[
				"```js",
				...Array.from({ length: 14 }, (_, line) => `const total${line} = sum(batch${n}, ${line}); // 第 ${line + 1} 项`),
				"```",
			].join("\n"),
		);
	if (n % 5 === 0)
		parts.push(
			[
				"| 部门 | 订单数 | 金额 |",
				"| --- | --- | --- |",
				...["华东", "华南", "华北", "西北"].map(
					(name, row) => `| ${name} | ${10 + row + (n % 7)} | ${(n * 37 + row * 113) % 9000} |`,
				),
			].join("\n"),
		);
	parts.push("下一步建议先补齐西北区的发票，再复核重复录入的几条。");
	return parts.join("\n\n");
}

// 本机假模型：按提问里的轮次作答；每 4 轮先读一次文件，每 6 轮先给一段思考，「简短」只回一行。每次调用都带用量。标题按会话区分。
const model = await startMockModel({
	usage: { prompt_tokens: 1200, completion_tokens: 300, total_tokens: 1500 },
	titleReply: (body) => ({
		text: body.includes("另一个会话") ? "短会话" : body.includes("第三个会话") ? "第三个会话" : "长会话",
	}),
	attachmentReply(messages) {
		const prompt = text(messages.findLast(({ role }) => role === "user"));
		if (prompt.includes("简短")) return { text: "收到。" };
		const n = Number(/第 (\d+) 轮/.exec(prompt)?.[1] ?? 0);
		if (n && n % 4 === 0 && !toolResults(messages))
			return { toolCall: { name: "read_text_file", args: { path: "说明.txt" } } };
		return {
			...(n % 6 === 0 && { reasoning: ["先对照上一批的结果。", "再看这批有没有新的差异。"] }),
			text: n ? answer(n) : "收到。",
		};
	},
});
await mkdir(join(profile, "local-workbench"), { recursive: true });
await writeFile(
	join(profile, "local-workbench", "model.json"),
	JSON.stringify({
		version: 2,
		activeId: "local",
		services: [
			// 声明足够大的上下文窗口并关闭自动压缩，N 轮都留在上下文里（默认 32768 在 90 多轮时就满了）。
			{
				id: "local",
				name: "本机模型",
				baseUrl: model.baseUrl,
				modelId: model.modelId,
				models: [{ id: model.modelId, contextWindow: 2_000_000 }],
			},
		],
	}),
);

let app;
let page;
const by = (id) => page.locator(`#${id}`);
const errors = [];
const failures = [];
const result = { rounds };
/** 记下一项功能检查，不通过时继续量完再一并报告。@param {boolean} ok 是否通过 @param {string} message 说明 @returns {void} */
const check = (ok, message) => {
	if (!ok) failures.push(message);
};
const watchdog = globalThis.setTimeout(
	() => {
		console.error("长对话测量超时，看门狗结束进程");
		app?.process().kill();
		process.exit(2);
	},
	30 * 60 * 1000,
);

async function until(check, description, timeout = 15000) {
	const end = Date.now() + timeout;
	let last;
	do {
		try {
			last = await check();
			if (last) return last;
		} catch (error) {
			last = error;
		}
		await setTimeout(50);
	} while (Date.now() < end);
	throw new Error(`等待超时：${description}（最后一次：${last?.message ?? JSON.stringify(last)}）`);
}

async function launch() {
	app = await electron.launch({
		executablePath,
		chromiumSandbox: true,
		timeout: 30_000,
		args: [`--user-data-dir=${profile}`, "--force-device-scale-factor=1"],
	});
	page = await app.firstWindow();
	page.setDefaultTimeout(30000);
	page.on("pageerror", (error) => errors.push(error.message));
	await app.evaluate(
		({ app, BrowserWindow, dialog }, { expected, folder }) => {
			if (!app.isPackaged || app.getPath("userData").toLowerCase() !== expected.toLowerCase())
				throw new Error("候选程序或隔离资料目录不匹配");
			BrowserWindow.getAllWindows()[0].setContentSize(1320, 860);
			dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
		},
		{ expected: profile, folder: workspace },
	);
	await until(() => by("prompt").isVisible(), "首页");
}

async function relaunch() {
	await app.close();
	await launch();
}

/** 帧间隔统计。@param {number[]} gaps 相邻两帧的间隔（毫秒） @returns {object} 帧数、平均、P95、最长与超过 33/50ms 的帧数 */
function frames(gaps) {
	const sorted = [...gaps].sort((left, right) => left - right);
	const mean = gaps.reduce((sum, gap) => sum + gap, 0) / (gaps.length || 1);
	const round = (value) => Math.round(value * 10) / 10;
	return {
		frames: gaps.length,
		fps: round(1000 / mean),
		mean: round(mean),
		p95: round(sorted[Math.floor(sorted.length * 0.95)] ?? 0),
		max: round(sorted.at(-1) ?? 0),
		over33: gaps.filter((gap) => gap > 33.4).length,
		over50: gaps.filter((gap) => gap > 50).length,
	};
}
const median = (values) => [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)];
const tasks = () => page.locator("#timeline > .task");

/** 等第 count 轮显示完成（定时轮询）。@param {number} count 轮数 @returns {Promise<void>} */
const done = (count) =>
	page.waitForFunction(
		(count) =>
			document.querySelectorAll("#timeline > .task")[count - 1]?.querySelector('.status[data-state="succeeded"]'),
		count,
		{ polling: 50, timeout: 60000 },
	);

/** 填好提问并点发送。@param {string} prompt 提问 @returns {Promise<number>} 点发送的时刻 */
async function send(prompt) {
	await by("prompt").fill(prompt);
	await until(async () => (await by("send").getAttribute("data-state")) === "send", "发送键可发送");
	const start = Date.now();
	await by("send").click();
	return start;
}

/** 发一轮并等它完成，返回从点发送到这一轮显示完成的毫秒数。@param {string} prompt 提问 @param {number} count 发完后应有的轮数 */
async function turn(prompt, count) {
	const start = await send(prompt);
	await done(count);
	return Date.now() - start;
}

/** 视口里最上面那一轮与它开头到视口顶部的距离，以及离底部还差多少。@returns {Promise<object>} 阅读位置 */
const reading = () =>
	page.evaluate(() => {
		const scroll = document.getElementById("thread-scroll");
		const top = scroll.getBoundingClientRect().top;
		const node = [...document.querySelectorAll("#timeline > .task")].find(
			(item) => item.getBoundingClientRect().bottom > top,
		);
		return {
			request: node?.dataset.request,
			offset: Math.round(top - (node?.getBoundingClientRect().top ?? top)),
			bottom: Math.round(scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop),
		};
	});

/** 在会话区中间用滚轮往上翻（真实的用户滚动，滚动停下后才算离开位置）。@param {number} delta 像素 @returns {Promise<void>} */
async function wheelUp(delta) {
	const box = await by("thread-scroll").boundingBox();
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
	await page.mouse.wheel(0, -delta);
	await setTimeout(800);
}

/**
 * 悬停某一轮的用量，看浮卡是否完整在会话区内、在最上层（卡片中心点取到的是卡片自己）。
 * @param {number} index 第几轮（从 0 起）
 * @returns {Promise<{inside: boolean, onTop: boolean}>} 结果
 */
async function usageCard(index) {
	const task = tasks().nth(index);
	await task.locator(".turn-usage-total").hover();
	await setTimeout(400);
	return task.locator(".turn-usage-card").evaluate((card) => {
		const area = document.getElementById("thread-scroll").getBoundingClientRect();
		const box = card.getBoundingClientRect();
		const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
		// 浮卡出现时从上方下移 4px（动效），贴底时底边可能多出这 4px，不算显示不全。
		return { inside: box.top >= area.top - 1 && box.bottom <= area.bottom + 5, onTop: card.contains(hit) };
	});
}

/**
 * 在页面里点侧栏的会话行，量到这个会话的各轮都已插入、再过两帧（已绘制）为止的耗时，以及期间最长的主线程长任务；
 * 期间出现过「正在读取历史」即为从本机历史读出（时间线不在内存）。
 * @param {string} title 会话标题
 * @param {number} count 这个会话的轮数
 * @returns {Promise<{shown: number, painted: number, longest: number, read: boolean, bottom: number}>} 毫秒、是否读了历史与离底部的距离
 */
const open = (title, count) =>
	page.evaluate(
		async ({ title, count }) => {
			const frame = () => new Promise(requestAnimationFrame);
			const row = [...document.querySelectorAll("#sessions .session-row")].find(
				(node) => node.querySelector('[data-part="session-title"]')?.textContent.trim() === title,
			);
			const long = [];
			const observer = new PerformanceObserver((list) => long.push(...list.getEntries().map(({ duration }) => duration)));
			observer.observe({ type: "longtask" });
			const status = document.getElementById("history-status");
			let read = false;
			const watcher = new MutationObserver(() => {
				read ||= !status.hidden;
			});
			watcher.observe(status, { attributes: true, attributeFilter: ["hidden"] });
			const start = performance.now();
			row.click();
			while (
				document.getElementById("title").textContent !== title ||
				document.querySelectorAll("#timeline > .task").length !== count
			)
				await frame();
			const shown = performance.now() - start;
			await frame();
			await frame();
			const painted = performance.now() - start;
			long.push(...observer.takeRecords().map(({ duration }) => duration));
			observer.disconnect();
			watcher.disconnect();
			const round = (value) => Math.round(value);
			const scroll = document.getElementById("thread-scroll");
			return {
				shown: round(shown),
				painted: round(painted),
				longest: round(Math.max(0, ...long)),
				read,
				bottom: round(scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop),
			};
		},
		{ title, count },
	);

/** 在页面里逐帧记录帧间隔与长任务，直到 stop。 */
const startProbe = () =>
	page.evaluate(() => {
		const probe = { gaps: [], long: [], running: true };
		const observer = new PerformanceObserver((list) =>
			probe.long.push(...list.getEntries().map(({ duration }) => duration)),
		);
		observer.observe({ type: "longtask" });
		probe.stop = () => {
			probe.long.push(...observer.takeRecords().map(({ duration }) => duration));
			observer.disconnect();
			probe.running = false;
			return { gaps: probe.gaps, long: probe.long };
		};
		let last;
		const loop = (now) => {
			if (last !== undefined) probe.gaps.push(now - last);
			last = now;
			if (probe.running) requestAnimationFrame(loop);
		};
		requestAnimationFrame(loop);
		window.flowerProbe = probe;
	});
const stopProbe = () => page.evaluate(() => window.flowerProbe.stop());

/**
 * 从底部逐帧往上滚到顶部（每帧 step 像素，约等于快速滚轮），返回帧间隔与跳动：视口里最上面那一轮这一帧的位移与滚动量相差超过 2 像素即为跳动。
 * @param {number} step 每帧像素
 * @returns {Promise<{gaps: number[], jumps: number[]}>} 帧间隔与各次跳动的像素
 */
const scrollUp = (step) =>
	page.evaluate(async (step) => {
		const scroll = document.getElementById("thread-scroll");
		const frame = () => new Promise(requestAnimationFrame);
		scroll.scrollTop = scroll.scrollHeight;
		await frame();
		await frame();
		const gaps = [];
		const jumps = [];
		const top = scroll.getBoundingClientRect().top;
		let last = await frame();
		while (scroll.scrollTop > 0 && gaps.length < 3000) {
			const anchor = [...document.querySelectorAll("#timeline > .task")].find(
				(node) => node.getBoundingClientRect().bottom > top + 1,
			);
			const before = anchor.getBoundingClientRect().top;
			const from = scroll.scrollTop;
			scroll.scrollTop -= step;
			const moved = from - scroll.scrollTop;
			const now = await frame();
			gaps.push(now - last);
			last = now;
			const jump = anchor.getBoundingClientRect().top - before - moved;
			if (Math.abs(jump) > 2) jumps.push(Math.round(jump));
		}
		return { gaps, jumps };
	}, step);

try {
	await launch();
	await page.evaluate(() => window.flower.saveCompaction(false, 80));
	// 先量空闲时的帧间隔，作为这台机器与这个桌面的基线。
	await startProbe();
	await setTimeout(2000);
	result.idle = frames((await stopProbe()).gaps);

	// 一、跑满 N - 4 轮：记下每轮从点发送到完成的耗时，看是否随轮数变慢。
	await chooseFolder(page);
	const durations = [];
	const normal = rounds - 4;
	for (let n = 1; n <= normal; n++) {
		durations.push(await turn(`第 ${n} 轮：请核对第 ${n} 批订单并小结。`, n));
		if (n % 50 === 0) console.log(`已完成 ${n} 轮`);
	}
	await until(async () => (await by("title").textContent()) === "长会话", "长会话的标题");
	const band = (from, to) => median(durations.slice(from - 1, to));
	result.turn = {
		first20: band(1, 20),
		middle20: band(Math.floor(normal / 2) - 9, Math.floor(normal / 2) + 10),
		last20: band(normal - 19, normal),
	};
	await turn(`第 ${rounds - 3} 轮：简短回答`, rounds - 3);

	// 二、流式输出：回复分 120 片、每片间隔 50ms，贴底跟随，量输出期间的帧间隔与长任务。
	model.faults.push({ slow: { chunks: 120, gapMs: 50 } });
	await by("prompt").fill(`第 ${rounds - 2} 轮：流式输出`);
	await until(async () => (await by("send").getAttribute("data-state")) === "send", "发送键可发送");
	await startProbe();
	await by("send").click();
	await done(rounds - 2);
	const streamed = await stopProbe();
	result.stream = { ...frames(streamed.gaps), longest: Math.round(Math.max(0, ...streamed.long)) };
	assert.match(
		await tasks()
			.nth(rounds - 3)
			.textContent(),
		/片段120。/,
	);

	// 三、流式贴底时点导航刻度跳到中间一轮：跳转不被后续分片拉回底部，输出结束后仍停在那里；再点「回到底部」，下一轮继续跟随。
	model.faults.push({ slow: { chunks: 80, gapMs: 50 } });
	await send(`第 ${rounds - 1} 轮：流式输出时跳转`);
	await page.waitForFunction(
		() => document.querySelector("#timeline > .task:last-child")?.textContent.includes("片段5。"),
		null,
		{ polling: 50 },
	);
	const target = Math.floor(rounds / 2);
	await page.locator("#navigator-ticks .navigator-tick").nth(target).click();
	await setTimeout(1500);
	const landing = () =>
		page.evaluate((index) => {
			const scroll = document.getElementById("thread-scroll");
			const node = document.querySelectorAll("#timeline > .task")[index];
			return Math.round(node.getBoundingClientRect().top - scroll.getBoundingClientRect().top);
		}, target);
	const jumped = await landing();
	await done(rounds - 1);
	const stayed = await landing();
	result.jump = { landed: jumped, afterStream: stayed };
	check(Math.abs(jumped - 12) <= 16, `流式输出时点导航刻度，目标轮次开头离视口顶部 ${jumped}px（应为 12±16）`);
	check(Math.abs(stayed - jumped) <= 2, `跳转后流式输出结束，目标轮次从 ${jumped}px 移到 ${stayed}px`);
	// 跳转被拉回底部时没有「回到底部」按钮。
	if (await by("back-to-bottom").isVisible()) await by("back-to-bottom").click();
	else check(false, "跳转后已被拉回底部，没有「回到底部」按钮");
	await setTimeout(1500);
	result.backToBottom = (await reading()).bottom;
	check(result.backToBottom < 4, `点「回到底部」后离底部还有 ${result.backToBottom}px`);
	await turn(`第 ${rounds} 轮：简短回答`, rounds);
	await setTimeout(300);
	check((await reading()).bottom < 4, "回到底部后下一轮没有继续跟随");
	assert.equal(await tasks().count(), rounds);

	// 四、用量浮卡：贴底时最后一轮（一行短回复）的浮卡完整显示；中段一行短回复的浮卡盖在下一轮之上。
	result.usage = { last: await usageCard(rounds - 1) };
	check(
		result.usage.last.inside && result.usage.last.onTop,
		`贴底时最后一轮的用量浮卡 ${JSON.stringify(result.usage.last)}`,
	);
	await page.evaluate((index) => {
		const scroll = document.getElementById("thread-scroll");
		const node = document.querySelectorAll("#timeline > .task")[index];
		scroll.scrollTop += node.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 150;
	}, rounds - 4);
	await setTimeout(300);
	result.usage.middle = await usageCard(rounds - 4);
	check(result.usage.middle.onTop, `中段一轮的用量浮卡被下一轮盖住 ${JSON.stringify(result.usage.middle)}`);
	await page.screenshot({ path: join(evidence, "usage-card-middle.png") });
	await page.mouse.move(2, 2);
	await page.evaluate(() => {
		const scroll = document.getElementById("thread-scroll");
		scroll.scrollTop = scroll.scrollHeight;
	});
	await setTimeout(300);
	result.page = await page.evaluate(() => ({
		nodes: document.getElementsByTagName("*").length,
		height: document.getElementById("thread-scroll").scrollHeight,
		heap: Math.round((performance.memory?.usedJSHeapSize ?? 0) / 1048576),
	}));
	await page.screenshot({ path: join(evidence, "long-session-bottom.png") });

	// 五、另起一个短会话，然后来回切：时间线仍在内存，量切过去与切回来的耗时；贴底离开的切回仍贴底。
	await by("new-session").click();
	await send("这是另一个会话");
	await done(1);
	await until(async () => (await by("title").textContent()) === "短会话", "短会话的标题");
	const toLong = [];
	const toShort = [];
	for (let index = 0; index < 5; index++) {
		toLong.push(await open("长会话", rounds));
		await setTimeout(300);
		toShort.push(await open("短会话", 1));
		await setTimeout(300);
	}
	const summary = (list) => ({
		median: median(list.map(({ painted }) => painted)),
		max: Math.max(...list.map(({ painted }) => painted)),
		longest: Math.max(...list.map(({ longest }) => longest)),
		runs: list,
	});
	result.warm = { toLong: summary(toLong), toShort: summary(toShort) };
	assert(!toLong.some(({ read }) => read), "来回切换时长会话的时间线仍在内存");
	check(
		toLong.every(({ bottom }) => bottom < 4),
		`贴底离开后切回没有贴底：${toLong.map(({ bottom }) => bottom).join("/")}px`,
	);

	// 停在中段离开，切到短会话再切回，回到同一轮的同一位置。
	await open("长会话", rounds);
	await wheelUp(30000);
	const middle = await reading();
	await page.screenshot({ path: join(evidence, "long-session-middle.png") });
	await open("短会话", 1);
	await setTimeout(300);
	result.warm.middle = await open("长会话", rounds);
	const restored = await reading();
	result.restore = { left: middle, back: restored };
	check(
		restored.request === middle.request && Math.abs(restored.offset - middle.offset) <= 2,
		`切回后没有回到同一轮同一位置：离开 ${JSON.stringify(middle)}，回来 ${JSON.stringify(restored)}`,
	);

	// 停在中段，切到群聊再切回：选中群聊时会话区先被藏起，仍回到同一轮的同一位置。
	for (const name of ["甲", "乙"])
		await page.evaluate(
			(name) =>
				window.flower.savePartner({
					name,
					intro: `${name}的简介`,
					persona: "",
					writeMode: "read",
					model: null,
					avatar: { preset: "a01" },
				}),
			name,
		);
	await page.evaluate(async () => {
		const state = await window.flower.state();
		await window.flower.saveGroup({
			name: "长对话群",
			members: state.partners.slice(0, 2).map(({ id }) => id),
			workspaceId: state.workspaces.find(({ direct }) => !direct).workspaceId,
		});
	});
	await open("长会话", rounds);
	await wheelUp(20000);
	const beforeGroup = await reading();
	await page.locator("#sidebar-group-list .sidebar-group", { hasText: "长对话群" }).click();
	await by("group-chat").waitFor();
	await setTimeout(300);
	await open("长会话", rounds);
	const afterGroup = await reading();
	result.restoreGroup = { left: beforeGroup, back: afterGroup };
	check(
		afterGroup.request === beforeGroup.request && Math.abs(afterGroup.offset - beforeGroup.offset) <= 2,
		`切到群聊再切回没有回到同一轮同一位置：离开 ${JSON.stringify(beforeGroup)}，回来 ${JSON.stringify(afterGroup)}`,
	);

	// 六、内存里只留当前与上一个会话：再建第三个会话，依次切到短会话、第三个会话后，长会话的时间线已逐出，
	// 再打开要从本机历史读出并全部画出。共量 5 次。
	await by("new-session").click();
	await send("这是第三个会话");
	await done(1);
	await until(async () => (await by("title").textContent()) === "第三个会话", "第三个会话的标题");
	const evicted = [];
	for (let index = 0; index < 5; index++) {
		await open("短会话", 1);
		await setTimeout(300);
		await open("第三个会话", 1);
		await setTimeout(300);
		evicted.push(await open("长会话", rounds));
		await setTimeout(300);
	}
	assert(
		evicted.every(({ read }) => read),
		"逐出后再打开长会话从本机历史读出",
	);
	result.evicted = summary(evicted);

	// 七、滚动：从底部逐帧滚到顶部，每帧 100 像素（约每秒 6000 像素的快速滚轮）。
	const scrolled = await scrollUp(100);
	result.scroll = {
		...frames(scrolled.gaps),
		jumps: scrolled.jumps.length,
		maxJump: Math.max(0, ...scrolled.jumps.map(Math.abs)),
	};
	check(
		scrolled.jumps.length === 0,
		`往上滚时可视内容跳动 ${scrolled.jumps.length} 次，最大 ${result.scroll.maxJump}px`,
	);

	// 八、重启后首次打开：停在短会话上关窗，重启并等后台就绪、稍候片刻再点长会话，共 3 次。
	const cold = [];
	for (let index = 0; index < 3; index++) {
		await open("短会话", 1);
		await setTimeout(500);
		await relaunch();
		await page.locator("#new-session:not(:disabled)").waitFor();
		await until(async () => (await page.locator("#sessions .session-row").count()) === 3, "侧栏三个会话");
		await setTimeout(1500);
		cold.push(await open("长会话", rounds));
	}
	result.cold = summary(cold);
	result.longtask = await page.evaluate(() => PerformanceObserver.supportedEntryTypes.includes("longtask"));

	assert.deepEqual(errors, []);
	result.failures = failures;
	await writeFile(join(evidence, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
	const line = ({ fps, mean, p95, max, over33, over50, frames: count }) =>
		`平均 ${mean}ms（${fps} 帧/秒），P95 ${p95}ms，最长 ${max}ms，共 ${count} 帧，超过 33ms ${over33} 帧、超过 50ms ${over50} 帧`;
	console.log(
		[
			`长对话测量（${rounds} 轮；长任务观测${result.longtask ? "可用" : "不可用"}）：`,
			`- 页面：${result.page.nodes} 个元素，时间线高 ${result.page.height} 像素，JS 堆 ${result.page.heap} MB`,
			`- 每轮从发送到完成（中位数）：前 20 轮 ${result.turn.first20}ms，中间 20 轮 ${result.turn.middle20}ms，最后 20 轮 ${result.turn.last20}ms`,
			`- 切到长会话（内存中）：中位数 ${result.warm.toLong.median}ms，最长 ${result.warm.toLong.max}ms，最长任务 ${result.warm.toLong.longest}ms；停在中段离开后切回 ${result.warm.middle.painted}ms`,
			`- 切到短会话：中位数 ${result.warm.toShort.median}ms，最长 ${result.warm.toShort.max}ms，最长任务 ${result.warm.toShort.longest}ms`,
			`- 逐出内存后再打开长会话：中位数 ${result.evicted.median}ms，最长 ${result.evicted.max}ms，最长任务 ${result.evicted.longest}ms`,
			`- 重启后首次打开长会话：中位数 ${result.cold.median}ms，最长 ${result.cold.max}ms，最长任务 ${result.cold.longest}ms`,
			`- 空闲基线：${line(result.idle)}`,
			`- 从底部滚到顶部：${line(result.scroll)}，跳动 ${result.scroll.jumps} 次`,
			`- 第 ${rounds - 2} 轮流式输出：${line(result.stream)}，最长任务 ${result.stream.longest}ms`,
			`- 流式时跳转：目标轮次离视口顶部 ${result.jump.landed}px，输出结束后 ${result.jump.afterStream}px；回到底部后离底部 ${result.backToBottom}px`,
		].join("\n"),
	);
	if (failures.length) {
		console.error(`功能检查未通过 ${failures.length} 项：\n- ${failures.join("\n- ")}`);
		process.exitCode = 1;
	}
} catch (error) {
	console.error(error);
	await page?.screenshot({ path: join(evidence, "failure.png") }).catch(() => {});
	process.exitCode = 1;
} finally {
	const closed = await Promise.race([app?.close().then(() => true), setTimeout(10000, false)]).catch(() => false);
	if (app && !closed) app.process().kill();
	await model.close();
	globalThis.clearTimeout(watchdog);
}
