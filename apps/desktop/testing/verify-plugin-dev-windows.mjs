import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";

// 插件开发模式与作者工具验收（插件能力第 2 步）：作者工具 check 通过示例插件；「加载开发中的插件…」从文件夹加载
// （确认框写明文件夹与「未验证」），改文件约 1 秒内自动重新加载，清单写坏时标红、修好后恢复；打开开发者工具；
// 重启后仍在；移除只去掉记录不删文件夹；pack 打出的包能安装并生效。全程无页面安全策略报错。
// 用法：verify-plugin-dev-windows.mjs <EXE> <新证据目录> <Playwright> <plugin-kit 目录>
const [exeArg, evidenceArg, toolingArg, kitArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && kitArg,
	"用法：verify-plugin-dev-windows.mjs <EXE> <新证据目录> <Playwright> <plugin-kit 目录>",
);
const executablePath = resolve(exeArg);
const evidence = resolve(evidenceArg);
const kit = resolve(kitArg);
const profile = join(evidence, "profile");
const folder = join(evidence, "开发中", "hello");
const require = createRequire(join(resolve(toolingArg), "package.json"));
const { _electron: electron } = require("playwright");
const run = promisify(execFile);

await mkdir(evidence);
await cp(join(kit, "examples", "hello"), folder, { recursive: true });

let app;
let page;
const by = (id) => page.locator(`#${id}`);
const errors = [];
const blocked = [];
const watchdog = globalThis.setTimeout(
	() => {
		console.error("插件开发模式验收超时，看门狗结束进程");
		app?.process().kill();
		process.exit(2);
	},
	10 * 60 * 1000,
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
		await setTimeout(60);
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
	page.setDefaultTimeout(15000);
	page.on("pageerror", (error) => errors.push(error.message));
	page.on("console", (message) => {
		if (message.type() === "error" && /Content Security Policy|Refused to/i.test(message.text()))
			blocked.push(message.text());
	});
	await app.evaluate(({ app, BrowserWindow }, expected) => {
		if (!app.isPackaged || app.getPath("userData").toLowerCase() !== expected.toLowerCase())
			throw new Error("候选程序或隔离资料目录不匹配");
		BrowserWindow.getAllWindows()[0].setContentSize(1320, 860);
	}, profile);
	await until(() => by("prompt").isVisible(), "首页");
}
const shot = async (name) => {
	await setTimeout(400);
	await page.screenshot({ path: join(evidence, `${name}.png`) });
	console.log(`截图：${name}`);
};
const kitCommand = (...args) => run(process.execPath, [join(kit, "flower-plugin.mjs"), ...args], { cwd: evidence });
const row = () => page.locator('[data-plugin="hello"]');
const hint = () => row().locator(".settings-row-hint").textContent();
const feedback = () => page.locator('[aria-labelledby="plugins-title"] > p.feedback').textContent();
const stamp = () => page.evaluate(() => document.querySelector("link[data-plugin]")?.getAttribute("href") ?? "");
async function openSetting(id) {
	if (!(await page.locator("#sidebar-settings").isVisible())) await by("theme-open").click();
	await page.locator(`#sidebar-settings [data-setting="${id}"]`).click();
}
async function openPlugins() {
	await openSetting("plugins");
	await until(() => by("plugins-install").isVisible(), "插件页");
}
/** 让选择框返回指定路径。@param {string} path 文件或文件夹 */
const pick = (path) =>
	app.evaluate(({ dialog }, target) => {
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
	}, path);

try {
	// 作者工具：示例插件检查通过。
	const checked = await kitCommand("check", folder);
	assert.match(checked.stdout, /你好插件（hello 1\.0\.0，插件接口 1\.0）\s+检查通过/);

	await launch();
	await openPlugins();
	await pick(folder);
	await by("plugins-develop").click();
	await by("confirm-dialog").waitFor();
	assert.equal(await by("confirm-title").textContent(), "加载开发中的插件「你好插件」？");
	const detail = await by("confirm-detail").textContent();
	assert.ok(detail.includes(`文件夹：${folder}`), detail);
	assert.match(detail, /文件不复制，改动后自动重新加载。/);
	assert.match(detail, /未验证的插件。它能读取会话和工作区文件/);
	await shot("develop-confirm");
	await by("confirm-apply").click();
	await until(async () => (await feedback()) === "已加载开发中的插件「你好插件」1.0.0。", "加载结果");
	assert.equal(await hint(), "开发中 · 已启用。");
	assert.equal(await row().getByRole("button", { name: "打开开发者工具" }).count(), 1);
	assert.equal(await row().getByRole("button", { name: "移除" }).count(), 1);
	await openSetting("hello");
	await until(() => page.locator(".hello-title").isVisible(), "插件设置页");
	await shot("develop-loaded");

	// 改文件：去抖后自动重新加载，记下用时。
	const before = await stamp();
	const started = Date.now();
	await writeFile(join(folder, "lib", "greeting.mjs"), 'export function greeting() {\n\treturn "改过了";\n}\n');
	// 撤下旧样式表到新版本加载完之间地址是空的，计时到新地址出现为止。
	await until(
		async () => {
			const current = await stamp();
			return current && current !== before;
		},
		"改文件后重新加载",
		5000,
	);
	const elapsed = Date.now() - started;
	console.log(`改文件到重新加载：${elapsed}ms`);
	assert.ok(elapsed < 1500, `重新加载用了 ${elapsed}ms`);
	await openSetting("hello");
	await until(async () => (await page.locator(".hello-card p").first().textContent()) === "改过了", "新代码生效");

	// 清单写坏：标红并给原因；修好后自动恢复。
	await openPlugins();
	const manifest = await readFile(join(folder, "flower-plugin.json"), "utf8");
	await writeFile(join(folder, "flower-plugin.json"), "{坏");
	await until(async () => (await hint()) === "开发中 · 加载失败：flower-plugin.json 不是有效的 JSON", "清单写坏后标红");
	await shot("develop-broken");
	await writeFile(join(folder, "flower-plugin.json"), manifest);
	await until(async () => (await hint()) === "开发中 · 已启用。", "清单修好后恢复");

	// 开发者工具。
	await row().getByRole("button", { name: "打开开发者工具" }).click();
	await until(
		() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.isDevToolsOpened()),
		"开发者工具打开",
	);
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.closeDevTools());

	// 重启后仍在；移除只去掉记录，不删文件夹。
	await app.close();
	await launch();
	await openPlugins();
	await until(async () => (await hint()) === "开发中 · 已启用。", "重启后开发中的插件仍在");
	await row().getByRole("button", { name: "移除" }).click();
	await by("confirm-dialog").waitFor();
	assert.equal(await by("confirm-title").textContent(), "移除「你好插件」？");
	assert.match(await by("confirm-detail").textContent(), /不删除插件文件夹/);
	await by("confirm-apply").click();
	await until(async () => (await feedback()) === "已移除「你好插件」。", "移除");
	assert.equal(await row().count(), 0);
	assert.ok((await stat(join(folder, "flower-plugin.json"))).isFile(), "文件夹还在");

	// 打包后安装：输入框按钮把问候语接进输入框。
	await writeFile(join(folder, "lib", "greeting.mjs"), 'export function greeting() {\n\treturn "来自安装包";\n}\n');
	const packed = await kitCommand("pack", folder, join(evidence, "hello.flower-plugin"));
	assert.match(packed.stdout, /已打包：/);
	await pick(join(evidence, "hello.flower-plugin"));
	await by("plugins-install").click();
	await by("confirm-dialog").waitFor();
	assert.equal(await by("confirm-title").textContent(), "安装插件「你好插件」？");
	await by("confirm-apply").click();
	await until(async () => (await feedback()) === "已安装「你好插件」1.0.0。", "安装打出的包");
	assert.equal(await hint(), "未验证 · 已启用。");
	await page.locator(".management-back:visible").first().click();
	await until(() => by("prompt").isVisible(), "回到工作台");
	await page.locator('[data-part="composer-button"][data-id="hello"]').click();
	await until(async () => (await by("prompt").inputValue()).includes("来自安装包"), "按钮把问候语接进输入框");
	await shot("installed-button");
	await openPlugins();
	await row().getByRole("button", { name: "卸载" }).click();
	await by("confirm-apply").click();
	await until(async () => (await feedback()) === "已卸载「你好插件」。", "卸载");

	assert.deepEqual(errors, []);
	assert.deepEqual(blocked, [], "页面安全策略没有拦下任何加载");
	console.log("插件开发模式验收通过");
} catch (error) {
	console.error(error);
	await page?.screenshot({ path: join(evidence, "failure.png") }).catch(() => {});
	process.exitCode = 1;
} finally {
	const closed = await Promise.race([app?.close().then(() => true), setTimeout(10000, false)]).catch(() => false);
	if (app && !closed) app.process().kill();
	globalThis.clearTimeout(watchdog);
}
