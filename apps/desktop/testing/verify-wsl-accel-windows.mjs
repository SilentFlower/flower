import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, rename, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";

// WSL 加速的 Windows 实机验收：用用户资料副本与 WSL 工作区，只读、不发消息。
// 1 首次「/」菜单技能、依次点开 3 个 WSL 会话、文件树、全文搜索的耗时；
// 2 对拍夹具（隐藏条目、链接、.gitignore、大文件、GBK、UTF-16）经助手的结果；
// 3 诊断页显示已启用；4 结束助手并移走程序后功能照常、诊断页写明原因，结果与经助手相同；
// 5 放回程序、冷却期过后重新启用；6 新资料目录（没有工作区）也弹出工作区菜单，「选择 WSL 文件夹…」从主目录打开。
// 运行前在 WSL 内重建对拍夹具：见 .trellis/spec/flower-desktop/frontend/windows-verification.md「WSL 加速」。
const [productArg, evidenceArg, toolingArg, profileArg, workspaceArg, fixtureArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && fixtureArg,
	"用法：verify-wsl-accel-windows.mjs <正式 EXE> <新证据目录> <Playwright> <用户资料副本> <\\\\wsl.localhost\\…\\WSL 工作区> <\\\\wsl.localhost\\…\\对拍夹具>",
);
const product = resolve(productArg);
const evidence = resolve(evidenceArg);
const helperDirectory = join(dirname(product), "resources", "wsl");
const distro = /^\\\\wsl\.localhost\\([^\\]+)\\/i.exec(workspaceArg)?.[1];
assert(distro, "WSL 工作区须为 \\\\wsl.localhost\\<发行版>\\… 路径");
const { _electron: electron } = createRequire(join(resolve(toolingArg), "package.json"))("playwright");
const commands = ["/new", "/compact", "/model", "/permission", "/plan", "/side", "/rename"];
const loading = "正在读取技能…";
const fast = 500;
const treeLimit = 100;

let app;
let page;
const results = [];
const timings = {};
const step = (name) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${name}`);
const limit = (promise, label, ms = 60_000) =>
	Promise.race([
		promise,
		new Promise((_, reject) => globalThis.setTimeout(() => reject(new Error(`${label} 超时`)), ms)),
	]);
const by = (id) => page.locator(`#${id}`);
const evaluate = (fn, arg) => limit(page.evaluate(fn, arg), "页面调用");
const host = (fn, arg) => limit(app.evaluate(fn, arg), "主进程调用");
const state = () => evaluate(() => window.flower.state());
const shot = (name) => page.screenshot({ path: join(evidence, `${name}.png`) });
async function until(check, label, timeout = 30_000) {
	const deadline = Date.now() + timeout;
	for (;;) {
		const value = await check();
		if (value) return value;
		if (Date.now() > deadline) throw new Error(`等待「${label}」超时`);
		await setTimeout(50);
	}
}
/** 在渲染层里计时调用一个 window.flower 接口。@returns {Promise<{ ms: number, value: any }>} */
const timed = (name, ...args) =>
	evaluate(
		async ([method, values]) => {
			const started = performance.now();
			const value = await window.flower[method](...values);
			return { ms: Math.round(performance.now() - started), value };
		},
		[name, args],
	);

async function launch(profile) {
	app = await electron.launch({
		executablePath: product,
		chromiumSandbox: true,
		timeout: 30000,
		args: [`--user-data-dir=${profile}`, "--force-device-scale-factor=1"],
	});
	page = await app.firstWindow();
	page.setDefaultTimeout(20_000);
	await host(({ BrowserWindow, dialog, ipcMain }) => {
		BrowserWindow.getAllWindows()[0].setContentSize(1282, 801);
		// 文件对话框记下起始位置，返回 wslQA.folder；为空时视为取消。
		globalThis.wslQA = { folder: null, defaultPath: undefined, log: [] };
		dialog.showOpenDialog = async (_window, options) => {
			globalThis.wslQA.defaultPath = options?.defaultPath;
			const folder = globalThis.wslQA.folder;
			return folder ? { canceled: false, filePaths: [folder] } : { canceled: true, filePaths: [] };
		};
		dialog.showMessageBox = async () => ({ response: 0 });
		// 记录每个 IPC 的开始时刻与耗时，核对点开会话时各调用花了多久。
		for (const [channel, handler] of ipcMain._invokeHandlers) {
			ipcMain._invokeHandlers.set(channel, async (...args) => {
				const start = performance.now();
				try {
					return await handler(...args);
				} finally {
					globalThis.wslQA.log.push({ channel: channel.replace("flower:", ""), start, ms: performance.now() - start });
				}
			});
		}
	});
	await page.waitForFunction(() => window.flower && document.querySelector("#prompt"));
	await page.locator("#new-session:not(:disabled)").waitFor();
}
async function close() {
	if (app) await limit(app.close(), "关闭应用", 20_000).catch(() => app.process().kill());
	app = undefined;
}
// 菜单当前的候选名称（不含分组标题）；收起时为 null。
const menu = () =>
	evaluate(() => {
		const list = document.getElementById("mention-list");
		if (list.hidden) return null;
		return [...list.querySelectorAll(".mention-option .mention-name")].map((node) => node.textContent);
	});
const skillNames = (names) => (names ?? []).filter((name) => !commands.includes(name) && name !== loading);
/** 点开侧栏里的会话，返回从点击到读历史、算上下文用量都完成的毫秒数（主进程计时）与各调用耗时。 */
async function openSession(title) {
	const base = await host(() => {
		globalThis.wslQA.log.length = 0;
		return performance.now();
	});
	await page.locator(".session-row", { hasText: title }).first().click();
	const log = await until(
		() =>
			host(() => globalThis.wslQA.log).then(
				(entries) =>
					["history", "context-usage"].every((name) => entries.some(({ channel }) => channel === name)) && entries,
			),
		`点开「${title}」`,
	);
	await page.waitForFunction(() => document.getElementById("history-status").hidden);
	const done = Math.max(
		...log.filter(({ channel }) => ["history", "context-usage"].includes(channel)).map(({ start, ms }) => start + ms),
	);
	return {
		ms: Math.round(done - base),
		calls: log.map(({ channel, start, ms }) => `${channel} +${Math.round(start - base)} ${Math.round(ms)} ms`),
	};
}
/**
 * 设置 › 诊断里该发行版的 WSL 加速行：{ badge, hint }。进入页面后先显示上次的行，读到新状态才替换，等到徽标为 expected。
 * @param {string} expected 期望的徽标文字
 */
async function diagnosticsRow(expected) {
	if (await by("theme-open").isVisible()) await by("theme-open").click();
	await page.locator('#sidebar-settings [data-setting="diagnostics"]').click();
	await until(
		() => evaluate(() => document.getElementById("workbench").dataset.management === "diagnostics"),
		"打开诊断页",
	);
	const row = await until(
		() =>
			evaluate((name) => {
				for (const item of document.querySelectorAll("#diagnostics-wsl .settings-row"))
					if (item.querySelector(".settings-row-name").textContent.toLowerCase() === `wsl 加速 · ${name.toLowerCase()}`)
						return {
							badge: item.querySelector(".management-badge").textContent,
							hint: item.querySelector(".settings-row-hint").textContent,
						};
			}, distro).then((value) => value?.badge === expected && value),
		`诊断页的 WSL 加速行显示「${expected}」`,
	);
	return row;
}
async function leaveSettings() {
	await by("settings-close-dialog").click();
	await until(() => evaluate(() => !document.getElementById("workbench").dataset.management), "回到会话");
}
/** 在对拍夹具里经界面接口取一组结果：全文搜索、文件树、回复路径核对、工作区技能。 */
async function fixtureResults() {
	await host((_electron, folder) => {
		globalThis.wslQA.folder = folder;
	}, fixtureArg);
	const id = await evaluate(() => window.flower.chooseWorkspace());
	await until(() => state().then((value) => value.draft?.id === id), "进入对拍夹具的草稿");
	const search = await evaluate((session) => window.flower.searchWorkspace(session, { query: "待办" }), id);
	return {
		search,
		root: await evaluate((session) => window.flower.listWorkspaceEntries(session, "."), id),
		src: await evaluate((session) => window.flower.listWorkspaceEntries(session, "src"), id),
		mentions: await evaluate(
			(session) =>
				window.flower.resolveReplyPaths(session, [
					"README.md",
					"util.ts",
					"linked.md",
					"src/secret.txt",
					"missing.md",
					"node_modules/pkg/index.js",
				]),
			id,
		),
		skills: (await evaluate((session) => window.flower.composerSkills(session), id)).map(({ id: skill }) => skill),
	};
}
/** 回到指定会话：对拍夹具会切到自己的草稿，读工作区的接口只认当前会话。 */
async function reselect(id) {
	await evaluate((value) => window.flower.selectSession(value), id);
	await until(() => state().then((value) => value.selected === id), "回到 WSL 会话");
}
/**
 * 结束本候选包启动的助手并移走程序：运行中的助手占着程序，Windows 不允许改名；结束与改名之间可能有请求重新启动它，
 * 因此用 WSL 内的 pkill（按程序路径匹配，不影响其他进程）结束后立即改名，失败就重来。改名成功后再也无法启动。
 * @param {string} linux 助手目录在 WSL 里的路径
 */
async function disableHelpers(linux) {
	await until(async () => {
		try {
			execFileSync("wsl.exe", ["--distribution", distro, "--exec", "pkill", "-f", `${linux}/flower-wsl-`]);
		} catch {
			// 没有在运行的助手时 pkill 返回 1。
		}
		return rename(helperDirectory, `${helperDirectory}.off`).then(
			() => true,
			(error) => {
				if (error.code !== "EPERM" && error.code !== "EBUSY") throw error;
				return false;
			},
		);
	}, "结束助手并移走程序");
}

// 证据目录必须是新的：前缀与早先的运行重复时报 EEXIST，不覆盖已有证据。
await mkdir(evidence);
const watchdog = globalThis.setTimeout(() => {
	console.error("看门狗：验收超过 12 分钟");
	app?.process().kill();
	process.exit(3);
}, 720_000);
let moved = false;
try {
	const profile = join(evidence, "资料副本");
	await cp(resolve(profileArg), profile, {
		recursive: true,
		filter: (path) => !/[\\/](LOCK|DevToolsActivePort|SingletonLock)$/.test(path),
	});
	await launch(profile);
	const initial = await state();
	const space = initial.workspaces.find(({ path }) => path.toLowerCase() === workspaceArg.toLowerCase());
	assert(space, "资料副本里没有这个 WSL 工作区");
	const sessions = initial.sessions.filter(
		(entry) => entry.workspaceId === space.workspaceId && entry.id !== initial.selected && !entry.archived,
	);
	assert(sessions.length >= 4, "资料副本里这个 WSL 工作区至少要有 4 个未归档会话");

	step("阶段 1：首次「/」菜单技能、依次点开 3 个会话、文件树、全文搜索");
	timings.firstSession = await openSession(sessions[0].title);
	await by("prompt").fill("");
	await by("prompt").focus();
	const slashBase = await host(() => {
		globalThis.wslQA.log.length = 0;
		return performance.now();
	});
	const typed = Date.now();
	await page.keyboard.type("/");
	const names = await until(
		() => menu().then((value) => skillNames(value).length && value),
		"「/」菜单列出技能",
		10_000,
	);
	timings.slashSkills = Date.now() - typed;
	timings.slashCalls = (await host(() => globalThis.wslQA.log)).map(
		({ channel, start, ms }) => `${channel} +${Math.round(start - slashBase)} ${Math.round(ms)} ms`,
	);
	await shot("01-首次斜杠菜单");
	await by("prompt").press("Escape");
	await by("prompt").fill("");
	assert(timings.slashSkills <= fast, `首次「/」菜单列出技能用了 ${timings.slashSkills} ms`);
	timings.sessions = [];
	for (const entry of sessions.slice(1, 4))
		timings.sessions.push({ title: entry.title, ...(await openSession(entry.title)) });
	for (const { title, ms } of timings.sessions) assert(ms <= fast, `点开「${title}」用了 ${ms} ms`);
	const selected = (await state()).selected;
	timings.tree = [];
	for (const directory of [".", "apps", "apps/desktop", "packages"]) {
		const { ms } = await timed("listWorkspaceEntries", selected, directory);
		timings.tree.push({ directory, ms });
	}
	for (const { directory, ms } of timings.tree) assert(ms <= treeLimit, `文件树展开 ${directory} 用了 ${ms} ms`);
	const query = { query: "createSkills" };
	const helperSearch = await timed("searchWorkspace", selected, query);
	timings.search = helperSearch.ms;
	assert(helperSearch.value.files.length > 0, "全文搜索没有结果");
	assert(timings.search <= fast, `全文搜索用了 ${timings.search} ms`);
	await shot("02-点开会话");
	results.push(
		`首次「/」菜单 ${timings.slashSkills} ms 列出 ${skillNames(names).length} 个技能；点开 3 个会话 ${timings.sessions.map(({ ms }) => ms).join("、")} ms；文件树 ${timings.tree.map(({ ms }) => ms).join("、")} ms；全文搜索 ${timings.search} ms（${helperSearch.value.files.length} 个文件）`,
	);

	step("阶段 2：对拍夹具经助手");
	const viaHelper = await fixtureResults();
	const paths = viaHelper.search.files.map(({ path }) => path);
	assert(paths.includes("gbk.txt") && paths.includes("utf16.txt"), "GBK 或 UTF-16 文件没有被搜到");
	for (const skipped of ["node_modules/pkg/index.js", "dist/out.js", "debug.log", "big.txt", "src/secret.txt"])
		assert(!paths.includes(skipped), `不应搜到 ${skipped}`);
	assert.deepEqual(viaHelper.mentions.slice(2), [{}, {}, {}, { path: "node_modules/pkg/index.js" }]);
	results.push(`对拍夹具经助手：搜到 ${paths.length} 个文件，隐藏、node_modules、忽略路径、链接与大文件已跳过`);

	step("阶段 3：诊断页显示已启用");
	const enabled = await diagnosticsRow("已启用");
	assert.equal(enabled.badge, "已启用");
	assert.match(enabled.hint, /助手 \d+\.\d+\.\d+ · amd64/);
	await shot("03-诊断已启用");
	await leaveSettings();
	results.push(`诊断页：${distro} ${enabled.badge}，${enabled.hint}`);

	step("阶段 4：结束助手并移走程序");
	const helperLinux = execFileSync("wsl.exe", ["--distribution", distro, "--exec", "wslpath", "-u", helperDirectory], {
		encoding: "utf8",
	}).trim();
	await disableHelpers(helperLinux);
	moved = true;
	await reselect(selected);
	// 大仓库逐个访问可能用满 15 秒的搜索上限，只返回部分结果（与加速前相同）；没超时时结果须与经助手相同。
	const fallbackSearch = await timed("searchWorkspace", selected, query);
	const slow = fallbackSearch.value.timedOut;
	if (!slow) assert.deepEqual(fallbackSearch.value, helperSearch.value, "逐个访问的全文搜索结果与经助手不同");
	const viaUnc = await fixtureResults();
	assert.deepEqual(viaUnc, viaHelper, "对拍夹具逐个访问与经助手的结果不同");
	const failed = await diagnosticsRow("不可用");
	assert.equal(failed.badge, "不可用");
	assert.match(failed.hint, /没有找到 WSL 助手程序.*退回逐个读取/);
	await shot("04-诊断不可用");
	await leaveSettings();
	results.push(
		`助手不可用：全文搜索照常返回（${fallbackSearch.ms} ms，${slow ? `用满搜索时间上限，返回 ${fallbackSearch.value.files.length} 个文件的部分结果` : "结果与经助手相同"}），对拍夹具 5 组结果逐项相同；诊断页「${failed.badge}」：${failed.hint}`,
	);

	step("阶段 5：放回程序，冷却期过后重新启用");
	await rename(`${helperDirectory}.off`, helperDirectory);
	moved = false;
	await setTimeout(61_000);
	await reselect(selected);
	const restored = await timed("searchWorkspace", selected, query);
	assert.deepEqual(restored.value, helperSearch.value);
	const again = await diagnosticsRow("已启用");
	assert.equal(again.badge, "已启用");
	await leaveSettings();
	const warm = await timed("searchWorkspace", selected, query);
	assert(warm.ms <= fast, `重新启用后全文搜索用了 ${warm.ms} ms`);
	results.push(
		`放回程序 61 秒后重新启用：首次搜索 ${restored.ms} ms（含启动），再次 ${warm.ms} ms；诊断页「${again.badge}」`,
	);
	await close();

	step("阶段 6：新资料目录也弹出工作区菜单，WSL 项从主目录打开");
	await launch(join(evidence, "新资料目录"));
	assert.equal((await state()).workspaces.filter(({ direct }) => !direct).length, 0);
	// 发行版在状态首次就绪后读取；读到之前点标签会直接打开对话框（替身返回取消），读到后弹出菜单。
	const items = await until(async () => {
		await by("workspace").click();
		if (!(await by("workspace-menu").isVisible())) return false;
		return evaluate(() =>
			[...document.querySelectorAll("#workspace-menu [role=menuitem]")].map((item) => item.textContent.trim()),
		);
	}, "工作区菜单出现");
	assert.deepEqual(items, ["选择其他文件夹…", "选择 WSL 文件夹…"]);
	await shot("05-无工作区菜单");
	await host((_electron, folder) => {
		globalThis.wslQA.folder = folder;
	}, workspaceArg);
	await by("workspace-menu").getByRole("menuitem", { name: "选择 WSL 文件夹…", exact: true }).click();
	const draft = await until(() => state().then(({ draft: value }) => value), "选回 WSL 目录");
	const start = await host(() => globalThis.wslQA.defaultPath);
	assert.match(start, new RegExp(`^\\\\\\\\wsl\\.localhost\\\\${distro}\\\\`, "i"));
	assert.equal(draft.path.toLowerCase(), workspaceArg.toLowerCase());
	results.push(`没有工作区时弹出菜单（${items.join("、")}）；「选择 WSL 文件夹…」从 ${start} 打开，选回后进入草稿`);

	await writeFile(join(evidence, "WSL 加速验收.json"), `${JSON.stringify({ results, timings }, null, "\t")}\n`);
	for (const line of results) console.log(`✓ ${line}`);
} catch (error) {
	console.error(`失败：${error.stack ?? error}`);
	await writeFile(join(evidence, "WSL 加速验收.json"), `${JSON.stringify({ results, timings }, null, "\t")}\n`);
	process.exitCode = 1;
	if (page && app) await shot("失败现场").catch(() => {});
} finally {
	if (moved) await rename(`${helperDirectory}.off`, helperDirectory).catch(() => {});
	await close();
	globalThis.clearTimeout(watchdog);
}
