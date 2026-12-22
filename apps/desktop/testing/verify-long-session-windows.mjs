import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";
import { chooseFolder } from "./workspace-chip.mjs";

// 长对话测量（UI 调整 3g）：用本机假模型在真实界面里跑满 200 轮（回复含标题、列表，每 3 轮一个代码块、每 5 轮一张表，
// 每 4 轮一次读文件步骤、每 6 轮一段思考），再量：两个会话来回切（时间线仍在内存）与重启后首次打开的耗时、
// 从底部逐帧滚到顶部的帧间隔、第 200 轮流式输出期间的帧间隔，以及每轮从发送到完成的耗时随轮数的变化。
// 网关一次请求最多带 500 条消息（超出按上下文超长处理，开着自动压缩时会先压缩）：200 轮里 50 次读文件各多 2 条，
// 第 200 轮发出时是 497 条，所以流式输出放在第 200 轮，切换与滚动在 200 轮全部完成后再量。
// 只断言功能（各轮都在、切回后回到离开时的位置、页面无报错），数字打印并写进 result.json，是否超标由人判断。
// 用法：verify-long-session-windows.mjs <EXE> <新证据目录> <Playwright> [轮数，默认 200]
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

// 本机假模型：按提问里的轮次作答；每 4 轮先读一次文件，每 6 轮先给一段思考。标题按会话区分。
const model = await startMockModel({
	titleReply: (body) => ({
		text: body.includes("另一个会话") ? "短会话" : body.includes("第三个会话") ? "第三个会话" : "长会话",
	}),
	attachmentReply(messages) {
		const prompt = text(messages.findLast(({ role }) => role === "user"));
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
const result = { rounds };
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

/** 发一轮并等它完成，返回从点发送到这一轮显示完成的毫秒数。@param {string} prompt 提问 @param {number} count 发完后应有的轮数 */
async function turn(prompt, count) {
	await by("prompt").fill(prompt);
	await until(async () => (await by("send").getAttribute("data-state")) === "send", "发送键可发送");
	const start = Date.now();
	await by("send").click();
	await tasks()
		.nth(count - 1)
		.locator('.status[data-state="succeeded"]')
		.waitFor({ timeout: 60000 });
	return Date.now() - start;
}

/**
 * 在页面里点侧栏的会话行，量到这个会话的各轮都已插入、再过两帧（已绘制）为止的耗时，以及期间最长的主线程长任务；
 * 期间出现过「正在读取历史」即为从本机历史读出（时间线不在内存）。
 * @param {string} title 会话标题
 * @param {number} count 这个会话的轮数
 * @returns {Promise<{shown: number, painted: number, longest: number, read: boolean}>} 毫秒与是否读了历史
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
			return { shown: round(shown), painted: round(painted), longest: round(Math.max(0, ...long)), read };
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

/** 从底部逐帧往上滚到顶部（每帧 step 像素，约等于快速滚轮），返回帧间隔。@param {number} step 每帧像素 */
const scrollUp = (step) =>
	page.evaluate(async (step) => {
		const scroll = document.getElementById("thread-scroll");
		const frame = () => new Promise(requestAnimationFrame);
		scroll.scrollTop = scroll.scrollHeight;
		await frame();
		await frame();
		const gaps = [];
		let last = await frame();
		while (scroll.scrollTop > 0 && gaps.length < 3000) {
			scroll.scrollTop -= step;
			const now = await frame();
			gaps.push(now - last);
			last = now;
		}
		return gaps;
	}, step);

try {
	await launch();
	await page.evaluate(() => window.flower.saveCompaction(false, 80));
	// 先量空闲时的帧间隔，作为这台机器与这个桌面的基线。
	await startProbe();
	await setTimeout(2000);
	result.idle = frames((await stopProbe()).gaps);

	// 一、跑满 N - 1 轮：记下每轮从点发送到完成的耗时，看是否随轮数变慢。
	await chooseFolder(page);
	const durations = [];
	for (let n = 1; n < rounds; n++) {
		durations.push(await turn(`第 ${n} 轮：请核对第 ${n} 批订单并小结。`, n));
		if (n % 50 === 0) console.log(`已完成 ${n} 轮`);
	}
	await until(async () => (await by("title").textContent()) === "长会话", "长会话的标题");
	const band = (from, to) => median(durations.slice(from - 1, to));
	result.turn = {
		first20: band(1, 20),
		middle20: band(Math.floor(rounds / 2) - 9, Math.floor(rounds / 2) + 10),
		last20: band(rounds - 20, rounds - 1),
	};

	// 二、第 N 轮流式输出：回复分 60 片、每片间隔 50ms，贴底跟随，量输出期间的帧间隔与长任务。
	model.faults.push({ slow: { chunks: 60, gapMs: 50 } });
	await by("prompt").fill(`第 ${rounds} 轮：流式输出`);
	await until(async () => (await by("send").getAttribute("data-state")) === "send", "发送键可发送");
	await startProbe();
	await by("send").click();
	await tasks()
		.nth(rounds - 1)
		.locator('.status[data-state="succeeded"]')
		.waitFor({ timeout: 60000 });
	const streamed = await stopProbe();
	result.stream = { ...frames(streamed.gaps), longest: Math.round(Math.max(0, ...streamed.long)) };
	assert.match(
		await tasks()
			.nth(rounds - 1)
			.textContent(),
		/片段60。/,
	);
	assert.equal(await tasks().count(), rounds);
	result.page = await page.evaluate(() => ({
		nodes: document.getElementsByTagName("*").length,
		height: document.getElementById("thread-scroll").scrollHeight,
		heap: Math.round((performance.memory?.usedJSHeapSize ?? 0) / 1048576),
	}));
	await page.screenshot({ path: join(evidence, "long-session-bottom.png") });

	// 三、另起一个短会话，然后来回切：时间线仍在内存，量切过去与切回来的耗时。
	await by("new-session").click();
	await by("prompt").fill("这是另一个会话");
	await by("send").click();
	await tasks().first().locator('.status[data-state="succeeded"]').waitFor({ timeout: 60000 });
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

	// 切回后回到离开时的位置：停在中段离开，再切回来核对。
	await open("长会话", rounds);
	const middle = await page.evaluate(() => {
		const scroll = document.getElementById("thread-scroll");
		scroll.scrollTop = Math.round((scroll.scrollHeight - scroll.clientHeight) * 0.4);
		return scroll.scrollTop;
	});
	await setTimeout(300);
	await page.screenshot({ path: join(evidence, "long-session-middle.png") });
	await open("短会话", 1);
	await setTimeout(300);
	result.warm.middle = await open("长会话", rounds);
	const restored = await page.evaluate(() => document.getElementById("thread-scroll").scrollTop);
	assert(Math.abs(restored - middle) <= 2, `切回后回到离开时的位置（离开 ${middle}，回来 ${restored}）`);

	// 内存里只留当前与上一个会话：再建第三个会话，依次切到短会话、第三个会话后，长会话的时间线已逐出，
	// 再打开要从本机历史读出并全部画出。共量 5 次。
	await by("new-session").click();
	await by("prompt").fill("这是第三个会话");
	await by("send").click();
	await tasks().first().locator('.status[data-state="succeeded"]').waitFor({ timeout: 60000 });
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

	// 四、滚动：从底部逐帧滚到顶部，每帧 100 像素（约每秒 6000 像素的快速滚轮）。
	result.scroll = frames(await scrollUp(100));

	// 五、重启后首次打开：停在短会话上关窗，重启并等后台就绪、稍候片刻再点长会话，共 3 次。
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
	await writeFile(join(evidence, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
	const line = ({ fps, mean, p95, max, over33, over50 }) =>
		`平均 ${mean}ms（${fps} 帧/秒），P95 ${p95}ms，最长 ${max}ms，超过 33ms ${over33} 帧、超过 50ms ${over50} 帧`;
	console.log(
		[
			`长对话测量（${rounds} 轮；长任务观测${result.longtask ? "可用" : "不可用"}）：`,
			`- 页面：${result.page.nodes} 个元素，时间线高 ${result.page.height} 像素，JS 堆 ${result.page.heap} MB`,
			`- 每轮从发送到完成（中位数）：前 20 轮 ${result.turn.first20}ms，中间 20 轮 ${result.turn.middle20}ms，最后 20 轮 ${result.turn.last20}ms`,
			`- 切到长会话（内存中）：中位数 ${result.warm.toLong.median}ms，最长 ${result.warm.toLong.max}ms，最长任务 ${result.warm.toLong.longest}ms；停在中段离开后切回 ${result.warm.middle.painted}ms，回到原位置`,
			`- 切到短会话：中位数 ${result.warm.toShort.median}ms，最长 ${result.warm.toShort.max}ms，最长任务 ${result.warm.toShort.longest}ms`,
			`- 逐出内存后再打开长会话：中位数 ${result.evicted.median}ms，最长 ${result.evicted.max}ms，最长任务 ${result.evicted.longest}ms`,
			`- 重启后首次打开长会话：中位数 ${result.cold.median}ms，最长 ${result.cold.max}ms，最长任务 ${result.cold.longest}ms`,
			`- 空闲基线：${line(result.idle)}`,
			`- 从底部滚到顶部：${line(result.scroll)}`,
			`- 第 ${rounds} 轮流式输出：${line(result.stream)}，最长任务 ${result.stream.longest}ms`,
		].join("\n"),
	);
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
