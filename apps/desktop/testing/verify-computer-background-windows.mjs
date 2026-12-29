import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { startMockModel } from "./mock-model.mjs";
import { chooseFolder } from "./workspace-chip.mjs";

// 操作电脑的实机验收：浏览器窗口被工作台完全挡住、最小化时，照样能读、点、填、选、按位置点，用完收回。
// 放在私有桌面里运行：驱动只看得到那个桌面上的窗口。那里没有前台窗口，「不抢焦点」要另在真实桌面上核对。
// 用法：verify-computer-background-windows.mjs <EXE> <新证据目录> <Playwright 目录> <Edge 或 Cent Browser 的 EXE>
const [exeArg, evidenceArg, toolingArg, browserArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && browserArg,
	"用法：verify-computer-background-windows.mjs <EXE> <新证据目录> <Playwright> <浏览器 EXE>",
);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "profile");
const workspace = join(evidence, "验收工作区");
const { _electron: electron } = createRequire(join(resolve(toolingArg), "package.json"))("playwright");
await mkdir(join(profile, "local-workbench"), { recursive: true });
await mkdir(workspace, { recursive: true });

const textOf = ({ content }) =>
	typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join("");
const use = (args) => ({ toolCall: { name: "computer", args } });
const found = (pattern, text) => {
	const [, value] = pattern.exec(text) ?? [];
	assert.ok(value, `工具结果里没有 ${pattern}：${text.slice(0, 600)}`);
	return value;
};
let target;
/** 一轮里的固定几步：每一步拿到上一步的结果。 */
const steps = (note, sort) => [
	() => use({ action: "windows" }),
	(text) => {
		target = found(/\[(w\d+)\] \S+ — 后台窗口验收/, text);
		return use({ action: "read", window: target });
	},
	(text) => use({ action: "type", window: target, ref: found(/\[(e\d+)\] Edit "备注"/, text), text: note }),
	(text) => use({ action: "click", window: target, ref: found(/\[(e\d+)\] Button "加一"/, text) }),
	(text) => use({ action: "type", window: target, ref: found(/\[(e\d+)\] ComboBox "排序"/, text), text: sort }),
	() => use({ action: "screenshot", window: target }),
	// 画布在页面的 (300, 40)，大小 200×80；浏览器应用窗口的标题栏高 30 像素，左边没有边框。
	() => use({ action: "click", window: target, at: "400,110" }),
];
const said = [];
const model = await startMockModel({
	titleReply: () => ({ text: "后台窗口" }),
	async attachmentReply(messages) {
		// 工具结果里的截图按接口要求另放在一条用户消息里，不算提问。
		const from = messages.findLastIndex(
			(message) =>
				message.role === "user" &&
				!(Array.isArray(message.content) && message.content.some(({ type }) => type === "image_url")),
		);
		const [, note, sort] = /填「(.+?)」选「(.+?)」/.exec(textOf(messages[from])) ?? [];
		if (!note) return { text: "好的。" };
		const done = messages.slice(from + 1).filter(({ role }) => role === "tool");
		const step = steps(note, sort)[done.length];
		if (step) return step(done.length ? textOf(done.at(-1)) : "");
		said.push(done.map(textOf).join("\n"));
		return { text: "操作完了。" };
	},
});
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

// 按标题找到浏览器窗口，最小化它或读出状态。
const script = join(evidence, "window.ps1");
await writeFile(
	script,
	`\ufeffparam([string]$act)
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type @"
using System; using System.Text; using System.Runtime.InteropServices;
public static class W {
  delegate bool Each(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(Each e, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int how);
  public static string Do(string act) {
    string said = "";
    EnumWindows((h, l) => {
      var text = new StringBuilder(600); GetWindowText(h, text, 600);
      if (!text.ToString().StartsWith("后台窗口验收 {")) return true;
      if (act == "minimize") ShowWindow(h, 6);
      said = (IsIconic(h) ? "1" : "0") + text.ToString().Substring(7);
      return false;
    }, IntPtr.Zero);
    return said;
  }
}
"@
[W]::Do($act)
`,
);
/** 浏览器窗口现在的样子。@param {string} [act] minimize 为先最小化 @returns {{minimized: boolean, page: string}} 状态与页面记下的事实 */
function browserState(act = "look") {
	const args = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, act];
	const said = spawnSync("powershell.exe", args, { encoding: "utf8", windowsHide: true, timeout: 20_000 }).stdout.trim();
	assert.match(said, /^[01]\{/, "没找到浏览器窗口");
	return { minimized: said[0] === "1", ...JSON.parse(said.slice(1)) };
}

let app;
let browser;
const errors = [];
function stop() {
	// 拿到的是外层的启动进程，只结束它会把工作台和驱动留在后台：连同整棵进程树一起结束。
	for (const child of [app?.process(), browser])
		if (child) spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore" });
}
const watchdog = globalThis.setTimeout(() => {
	console.error("验收超时，看门狗结束进程");
	stop();
	process.exit(2);
}, 100_000);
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
	browser = spawn(
		resolve(browserArg),
		[
			`--user-data-dir=${join(evidence, "browser")}`,
			"--no-first-run",
			"--no-default-browser-check",
			// 不加的话 Edge 会弹同步提示框，窗口被它锁住，操作会被（正确地）拒绝。
			"--disable-sync",
			"--force-device-scale-factor=1",
			"--window-position=100,60",
			"--window-size=716,480",
			`--app=${pathToFileURL(join(import.meta.dirname, "fixtures", "background-window.html")).href}`,
		],
		{ stdio: "ignore" },
	);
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
		({ app, dialog }, { expected, folder }) => {
			if (!app.isPackaged || app.getPath("userData").toLowerCase() !== expected.toLowerCase())
				throw new Error("候选程序或隔离资料目录不匹配");
			dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
		},
		{ expected: profile, folder: workspace },
	);
	const by = (id) => page.locator(`#${id}`);
	/** 工作台盖满屏幕，浏览器窗口完全被挡住。 */
	const cover = () =>
		app.evaluate(({ BrowserWindow }) => {
			const [window] = BrowserWindow.getAllWindows();
			window.maximize();
			// 私有桌面里没有前台窗口，只提到最前不一定管用：先置顶再取消。
			window.setAlwaysOnTop(true);
			window.setAlwaysOnTop(false);
		});
	const send = async (text, count) => {
		await by("prompt").fill(text);
		await by("send").click();
		const task = page.locator("#timeline > .task").nth(count - 1);
		const status = await until(
			async () => {
				const now = await task.getAttribute("data-status");
				return ["succeeded", "failed", "cancelled"].includes(now) && now;
			},
			`第 ${count} 轮完成`,
			45000,
		);
		assert.equal(status, "succeeded", `第 ${count} 轮没有做完：${await task.innerText()}`);
	};
	/** 核对页面收到的操作；说明都来自页面自己，不看工具怎么说。 */
	const check = (state, facts, name) => {
		const { minimized, page, ...got } = state;
		assert.deepEqual(got, facts, name);
	};
	await until(() => by("prompt").isVisible(), "首页");
	await chooseFolder(page);
	await send("你好", 1);
	const session = (await page.evaluate(() => window.flower.state())).selected;
	await page.evaluate((id) => window.flower.setWriteMode(id, "full"), session);
	await page.evaluate(() => window.flower.setComputerUse(true));

	// 一、完全挡住：画面本来停着，操作都生效，结束后画面重新停下。
	// 浏览器刚启动时会自己再跳到前面一次，正好赶在盖住之后就白盖了：没挡住就再盖一次。
	await until(async () => {
		await cover();
		await setTimeout(500);
		return browserState().page === "hidden";
	}, "浏览器认为自己被完全挡住");
	await send("填「被挡住」选「销量」", 2);
	const covered = await until(() => {
		const state = browserState();
		return state.page === "hidden" && state;
	}, "用完后画面重新停下");
	check(covered, { added: 1, painted: 1, note: "被挡住", sort: "销量" }, "被完全挡住时的操作");
	assert.equal(covered.minimized, false);
	assert.doesNotMatch(said[0], /挡住了|露出来|原来是最小化/);
	await page.screenshot({ path: join(evidence, "1-被挡住.png") });

	// 二、最小化：先还原到后面，操作都生效，结束后收回。
	assert.equal(browserState("minimize").minimized, true);
	await send("填「最小化」选「价格」", 3);
	const tucked = await until(() => {
		const state = browserState();
		return state.minimized && state;
	}, "用完后收回最小化");
	check(tucked, { added: 2, painted: 2, note: "最小化", sort: "价格" }, "最小化时的操作");
	assert.match(said[1], /后台窗口验收.*（最小化）/);
	assert.equal(said[1].match(/原来是最小化的，已在后台还原/g).length, 1, "只交代一次");
	await page.screenshot({ path: join(evidence, "2-最小化.png") });

	const history = await page.evaluate((id) => window.flower.history(id), session);
	for (const { steps } of history.slice(1))
		assert.deepEqual(
			steps.filter(({ isError }) => isError),
			[],
			"每一步都成功",
		);
	assert.deepEqual(errors, []);
	console.log("✓ 完全挡住与最小化的窗口都能读、填、点、选、按位置点；用完画面停下、收回最小化");
} catch (error) {
	console.error(error);
	if (said.length) console.error(said.at(-1).slice(-1500));
	process.exitCode = 1;
} finally {
	stop();
	await model.close();
	globalThis.clearTimeout(watchdog);
}
process.exit();
