import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { startMockModel } from "./mock-model.mjs";
import { chooseFolder, clickSend } from "./workspace-chip.mjs";

const [binary, evidence, tooling, unc] = process.argv.slice(2);
assert(process.platform === "win32" && unc, "用法：<EXE> <新验证目录> <Playwright> <WSL测试目录UNC>");
const require = createRequire(join(resolve(tooling), "package.json"));
const { _electron: electron } = require("playwright");
await mkdir(evidence);
const profile = join(evidence, "profile");
const launch = () =>
	electron.launch({ executablePath: binary, args: [`--user-data-dir=${profile}`], chromiumSandbox: true });
const fixture = await startMockModel({ attachmentReply: () => ({ text: "工作区已验证。" }) });
// page.waitForFunction 不等待返回 Promise 的判断函数（Promise 本身为真），异步条件自行轮询。
async function until(test, message) {
	for (let attempt = 0; attempt < 300; attempt++) {
		const value = await test();
		if (value) return value;
		await new Promise((done) => setTimeout(done, 100));
	}
	assert.fail(message);
}
let app = await launch();
// 当前窗口，失败时截图。
let current;
try {
	const page = await app.firstWindow();
	current = page;
	await page.locator("#new-session:not(:disabled)").waitFor();
	// 用 WSL 共享路径模拟原生目录选择结果，第二次打开时取消以检查起始目录。
	await app.evaluate(({ dialog }, path) => {
		// 推送确认框直接选「推送」。
		dialog.showMessageBox = async () => ({ response: 0 });
		dialog.showOpenDialog = async (_win, options) => {
			globalThis.pickerRoot = options.defaultPath;
			const filePaths = globalThis.pickerPath ? [globalThis.pickerPath] : [];
			globalThis.pickerPath = undefined;
			return { canceled: !filePaths.length, filePaths };
		};
		globalThis.pickerPath = path;
	}, unc);
	await chooseFolder(page);
	const state = await until(
		() => page.evaluate(() => window.flower.state().then((value) => value.draft && value)),
		"选择 WSL 工作区后没有草稿",
	);
	const selected = state.selected;
	assert.equal(state.sessions.length, 0);
	assert.equal(state.draft.path.toLowerCase(), unc.toLowerCase());
	const report = await page.evaluate((id) => window.flower.previewWorkspaceFile(id, "项目说明.md"), selected);
	assert.equal(report.text, "# WSL 工作区\n");
	// 工作区是带上游的 Git 仓库时（WSL 内 git daemon 提供远程，本地领先 1 个提交），经 wsl.exe 拉取与推送。
	const sync = await page.evaluate((id) => window.flower.gitSync(id).catch(() => null), selected);
	const git = Boolean(sync?.upstream);
	if (git) {
		assert.deepEqual([sync.branch, sync.ahead, sync.blocked.pull, sync.blocked.push], ["main", 1, "", ""]);
		assert.deepEqual(await page.evaluate((id) => window.flower.gitPull(id), selected), {
			ok: true,
			status: "current",
			commits: 0,
			files: 0,
		});
		const pushed = await page.evaluate((id) => window.flower.gitPush(id), selected);
		assert.equal(pushed.ok, true, pushed.message);
		assert.equal((await page.evaluate((id) => window.flower.gitSync(id), selected)).ahead, 0);
	}
	await chooseFolder(page);
	await page.waitForFunction(() => document.getElementById("workspace-label").textContent.length > 0);
	assert.equal((await app.evaluate(() => globalThis.pickerRoot)).toLowerCase(), unc.toLowerCase());
	await page.evaluate(
		(baseUrl) => window.flower.saveModel({ serviceId: "", baseUrl, modelId: "local-test", apiKey: "" }),
		fixture.baseUrl,
	);
	await page.locator("#prompt").fill("继续使用 WSL 工作区");
	await clickSend(page);
	await page.locator('.task[data-status="succeeded"]').waitFor();
	assert.equal((await page.evaluate(() => window.flower.state())).selected, selected);
	assert.equal((await page.evaluate((id) => window.flower.history(id), selected)).length, 1);
	await app.close();
	app = await launch();
	const restored = await app.firstWindow();
	current = restored;
	await restored.locator("#new-session:not(:disabled)").waitFor();
	assert.equal((await restored.evaluate(() => window.flower.state())).selected, selected);
	await restored.locator("#workspace-panel-toggle").click();
	// 文件页缺省为树形，文件行是 treeitem，按路径定位。
	await restored.locator('#panel-content .panel-file-row[data-path="项目说明.md"]').click();
	await restored.locator("#panel-content h1").getByText("WSL 工作区").waitFor();
	await restored.screenshot({ path: join(evidence, "WSL工作区.png"), scale: "css" });
	await writeFile(
		join(evidence, "result.json"),
		JSON.stringify({
			wslShare: true,
			pickerRoot: true,
			restored: true,
			git,
		}),
	);
} catch (error) {
	await current?.screenshot({ path: join(evidence, "失败.png") }).catch(() => {});
	throw error;
} finally {
	await app.close();
	await fixture.close();
}
