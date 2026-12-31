import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { startMockModel } from "./mock-model.mjs";
import { chooseFolder } from "./workspace-chip.mjs";

// 插话、后台命令、运行状态与操作电脑按画面位置操作的实机验收。放在私有桌面里运行：驱动只看得到那个桌面上的窗口。
// 用法：verify-steer-computer-windows.mjs <EXE> <新证据目录> <Playwright 目录> <Edge 或 Cent Browser 的 EXE>
const [exeArg, evidenceArg, toolingArg, browserArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && browserArg,
	"用法：verify-steer-computer-windows.mjs <EXE> <新证据目录> <Playwright> <浏览器 EXE>",
);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "profile");
const workspace = join(evidence, "验收工作区");
const { _electron: electron } = createRequire(join(resolve(toolingArg), "package.json"))("playwright");
await mkdir(workspace, { recursive: true });
await writeFile(
	join(workspace, "loop.mjs"),
	"let n = 7648; setInterval(() => console.log('[进度] ' + (n -= 50) + ' 次后解锁'), 400);\n",
);

const textOf = ({ content }) =>
	typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join("");
const use = (args) => ({ toolCall: { name: "computer", args } });
let canvas;
// 画布在窗口里的位置：浏览器应用窗口的标题栏高 30 像素，左边没有边框。
const at = (x, y) => `${x},${y + 30}`;
/** 操作画布的固定几步，按已有的工具结果数往下走。 */
const steps = [
	() => use({ action: "windows" }),
	() => use({ action: "screenshot", window: canvas }),
	() => use({ action: "drag", window: canvas, from: at(65, 350), to: at(430, 350) }),
	() => use({ action: "click", window: canvas, at: at(350, 150), times: 6, every: 400 }),
	() => use({ action: "click", window: canvas, at: at(600, 100), kind: "hold" }),
	() => use({ action: "click", window: canvas, at: at(350, 150), risk: "pay" }),
	// 页面把收到的真实事件写进标题，最后列一次窗口取回来核对。
	() => use({ action: "windows" }),
];
let listed = "";
const model = await startMockModel({
	titleReply: () => ({ text: "体验验收" }),
	async attachmentReply(messages) {
		// 工具结果里的截图按接口要求另放在一条用户消息里，不算提问。
		const from = messages.findLastIndex(
			(message) =>
				message.role === "user" &&
				!(Array.isArray(message.content) && message.content.some(({ type }) => type === "image_url")),
		);
		const prompt = textOf(messages[from]);
		const results = messages.slice(from + 1).filter(({ role }) => role === "tool");
		if (prompt.includes("跑循环") && !results.length)
			return { toolCall: { name: "run_command", args: { command: "node loop.mjs", timeout: 120 } } };
		if (prompt.includes("两个窗口一起来")) {
			await setTimeout(5000);
			return { text: "看到你的插话了，命令还在后台跑。" };
		}
		if (prompt.includes("慢慢想")) {
			await setTimeout(8000);
			return { text: "想好了。" };
		}
		if (prompt.includes("跑一小会儿") && !results.length)
			return {
				toolCall: { name: "run_command", args: { command: "Start-Sleep -Seconds 6; '点完了'", background: true } },
			};
		if (prompt.includes("系统在后台命令结束后自动发出的")) return { text: "命令跑完了，接着做好了。" };
		if (prompt.includes("操作画布")) {
			canvas ??= /\[(w\d+)\] \S+ — 画布/.exec(results.map(textOf).join("\n"))?.[1];
			if (results.length < steps.length) return steps[results.length]();
			listed = textOf(results.at(-1));
			return { text: "画布操作完了。" };
		}
		return { text: "好的。" };
	},
});
await mkdir(join(profile, "local-workbench"), { recursive: true });
await writeFile(
	join(profile, "local-workbench", "model.json"),
	JSON.stringify({
		version: 2,
		activeId: "local",
		services: [
			{
				id: "local",
				name: "本机模型",
				baseUrl: model.baseUrl,
				modelId: model.modelId,
				models: [{ id: model.modelId, input: ["text", "image"] }],
			},
		],
	}),
);

let app;
let browser;
const results = [];
const errors = [];
const watchdog = globalThis.setTimeout(() => {
	console.error("验收超时，看门狗结束进程");
	stop();
	process.exit(2);
}, 150_000);
function stop() {
	// 拿到的是外层的启动进程，只结束它会把工作台和驱动留在后台：连同整棵进程树一起结束。
	for (const child of [app?.process(), browser])
		if (child) spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore" });
}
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
		await setTimeout(100);
	} while (Date.now() < end);
	throw new Error(`等待超时：${description}（最后一次：${last?.message ?? JSON.stringify(last)}）`);
}

try {
	app = await electron.launch({
		executablePath: resolve(exeArg),
		chromiumSandbox: true,
		timeout: 30_000,
		args: [`--user-data-dir=${profile}`, "--force-device-scale-factor=1"],
	});
	const page = await app.firstWindow();
	page.setDefaultTimeout(15000);
	page.on("pageerror", (error) => errors.push(error.message));
	await app.evaluate(
		({ app, BrowserWindow, dialog }, { expected, folder }) => {
			if (!app.isPackaged || app.getPath("userData").toLowerCase() !== expected.toLowerCase())
				throw new Error("候选程序或隔离资料目录不匹配");
			BrowserWindow.getAllWindows()[0].setContentSize(1180, 800);
			dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
		},
		{ expected: profile, folder: workspace },
	);
	const by = (id) => page.locator(`#${id}`);
	const shot = async (name) => {
		await page.screenshot({ path: join(evidence, `${name}.png`) });
		console.log(`截图：${name}`);
	};
	const send = async (text) => {
		await by("prompt").fill(text);
		await by("send").click();
	};
	const turn = () => page.locator("#timeline > .task").last();
	const finished = (count) =>
		until(
			async () => (await page.locator('#timeline > .task[data-status="succeeded"]').count()) >= count,
			`第 ${count} 轮完成`,
			40000,
		);
	await until(() => by("prompt").isVisible(), "首页");
	await chooseFolder(page);
	await send("你好");
	await finished(1);
	const session = (await page.evaluate(() => window.flower.state())).selected;
	await page.evaluate((id) => window.flower.setWriteMode(id, "full"), session);

	// 一、命令运行中：状态行写这一步，收起也看得到最新输出；插话后命令转到后台，会话里有一行可停。
	await send("跑循环");
	const running = turn();
	await until(
		async () => /正在运行 node loop\.mjs/.test(await running.locator(".step-list .step-title").first().textContent()),
		"状态行写正在运行",
	);
	await running.locator(".step-list > summary").click();
	await until(async () => /次后解锁/.test(await running.locator(".step-latest").textContent()), "收起时显示最新输出");
	assert.match(await running.locator(".step-clock").textContent(), /^· \d+ 秒$/);
	await shot("1-运行中收起");
	await send("两个窗口一起来");
	const clicked = Date.now();
	await running.locator(".steer-row:not(.steer-waiting)").waitFor({ timeout: 5000 });
	assert.equal(await by("queue").isVisible(), false, "插话不在排队栏里再列一遍");
	const delivered = Date.now() - clicked;
	assert.ok(delivered < 3000, `插话 ${delivered} 毫秒送达`);
	await until(() => by("jobs").locator(".job-row").isVisible(), "会话里出现后台命令行");
	await until(
		async () => /次后解锁/.test(await by("jobs").locator(".job-output").textContent()),
		"后台命令行有最新输出",
	);
	await until(async () => /等模型回复/.test(await running.locator(".reply-live").textContent()), "插话后末尾写在等模型");
	await shot("2-插话送达命令转后台");
	await finished(2);
	assert.equal(await by("jobs").locator(".job-row").count(), 1, "这一轮结束后命令仍在后台跑");
	await shot("3-一轮结束后台仍在跑");
	await by("jobs")
		.getByRole("button", { name: /^停止后台命令/ })
		.click();
	await until(async () => !(await by("jobs").isVisible()), "停止后收起");
	results.push(`命令运行中插话 ${delivered} 毫秒送达，命令转到后台继续；会话里能看到输出并停止`);

	// 二、后台命令在一轮结束后跑完：自动接着做，用分隔线说明，不冒充用户说的话。
	await send("跑一小会儿");
	await finished(3);
	await finished(4);
	const followed = turn();
	assert.equal(await followed.locator(".goal-divider").textContent(), "后台命令跑完了，接着做");
	assert.match(await followed.textContent(), /命令跑完了，接着做好了/);
	await shot("4-跑完自动接着做");
	results.push("后台命令跑完后自动开一轮接着做");

	// 三、停止并发送：立刻换成那一条。
	await send("跑循环");
	await until(
		async () => /正在运行/.test(await turn().locator(".step-list .step-title").first().textContent()),
		"第二次循环在跑",
	);
	await by("prompt").fill("先做这个");
	await by("prompt").press("Control+Enter");
	await by("queue").getByRole("button", { name: "更多操作" }).click();
	await shot("5-停止并发送");
	await page.getByRole("menuitem", { name: "停止并发送" }).click();
	await finished(5);
	assert.match(await turn().textContent(), /先做这个[\s\S]*好的/);
	assert.equal(await by("queue").isVisible(), false);
	results.push("停止并发送后当前一轮停下，那一条马上发出");

	// 模型还在回复时插话送不进去：气泡挂在回复末尾等着，等久了可以直接停止并发送。
	await send("慢慢想");
	await turn().locator('.status[data-state="running"]').waitFor();
	await send("换成这件");
	const waiting = page.locator(".steer-waiting", { hasText: "换成这件" });
	await waiting.waitFor({ timeout: 2000 });
	assert.equal(await by("queue").isVisible(), false, "等待送达的插话不在排队栏里再列一遍");
	const now = waiting.getByRole("button", { name: "停止并发送", exact: true });
	await until(async () => (await now.evaluate((node) => getComputedStyle(node).visibility)) === "visible", "按钮出现");
	await shot("5-等待送达的插话");
	await now.click();
	await finished(6);
	assert.match(await turn().textContent(), /换成这件[\s\S]*好的/);
	assert.equal(await waiting.count(), 0);
	results.push("等待送达的插话显示在回复末尾，点停止并发送后马上作为下一轮发出");

	// 四、操作画布：滑动解锁、连点、长按，标明付款的一下出审批卡并附位置截图。
	await page.evaluate(() => window.flower.setComputerUse(true));
	browser = spawn(
		resolve(browserArg),
		[
			`--user-data-dir=${join(evidence, "browser")}`,
			"--no-first-run",
			"--no-default-browser-check",
			// 不加的话 Edge 会弹同步提示框，窗口被它锁住，操作会被（正确地）拒绝。
			"--disable-sync",
			"--window-position=1200,20",
			"--window-size=716,480",
			`--app=${pathToFileURL(join(import.meta.dirname, "fixtures", "canvas-gestures.html")).href}`,
		],
		{ stdio: "ignore" },
	);
	await setTimeout(3500);
	await send("操作画布");
	await until(async () => /已点 \d+ \/ 6 下/.test(await turn().locator(".step-list").textContent()), "连点进度", 30000);
	await shot("6-连点进度");
	const spot = page.locator(".approval-spot");
	await until(
		() => spot.locator("img").evaluate((node) => node.complete && node.naturalWidth > 0),
		"审批卡附位置截图",
		30000,
	);
	assert.equal(await spot.locator(".approval-spot-mark").count(), 1);
	await shot("7-审批卡位置截图");
	await by("write-deny").click();
	await finished(7);
	const history = await page.evaluate((id) => window.flower.history(id), session);
	assert.deepEqual(
		history.at(-1).steps.map(({ target, isError }) => [target.replace(/ w\d+$/, ""), Boolean(isError)]),
		[
			["查看打开的窗口", false],
			["窗口截图", false],
			["拖动 (65,380) → (430,380)", false],
			["点击 (350,180) × 6", false],
			["长按 (600,130)", false],
			["点击 (350,180)", true],
			["查看打开的窗口", false],
		],
	);
	const seen = JSON.parse(/画布 (\{.*?\})/.exec(listed)[1]);
	assert.equal(seen.unlocked, 1);
	assert.equal(seen.quench, 6, "拒绝付款的那一下没有点");
	assert.ok(seen.hold >= 750);
	results.push(`画布：滑动解锁 1 次、连点 6 下、长按 ${seen.hold} 毫秒都收到；拒绝的一下没有点`);
	assert.deepEqual(errors, []);
	console.log(results.map((line) => `通过：${line}`).join("\n"));
} catch (error) {
	console.error(error);
	process.exitCode = 1;
	await app
		?.firstWindow()
		.then((page) => page.screenshot({ path: join(evidence, "失败.png") }))
		.catch(() => {});
} finally {
	stop();
	await model.close();
	globalThis.clearTimeout(watchdog);
}
process.exit();
