import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";

// WSL 工作区点开会话的耗时对照：点开会话要读历史，读历史与子代理列表都会经 worker 授权，
// 授权现在还要读子代理角色目录（含经 WSL 助手列 .claude/agents）。在新旧候选包上各跑一次，比较中位数。
// 只用新旧版本都有的 window.flower.history / subagents，结果写进证据目录的 JSON。
// 运行前在 WSL 内准备工作区：mkdir -p /tmp/sc-wsl-ws/.claude && cp -r <仓库>/.claude/agents <仓库>/.claude/skills /tmp/sc-wsl-ws/.claude/
const [productArg, evidenceArg, toolingArg, workspaceArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && workspaceArg,
	"用法：verify-wsl-session-open-windows.mjs <正式 EXE> <新证据目录> <Playwright> <\\\\wsl.localhost\\…\\WSL 工作区>",
);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "local-profile");
const { _electron: electron } = createRequire(join(resolve(toolingArg), "package.json"))("playwright");
await mkdir(evidence, { recursive: true });

let calls = 0;
const fixture = await startMockModel({
	attachmentReply() {
		calls += 1;
		return { text: "收到。" };
	},
});
let app;
const limit = (promise, label) =>
	Promise.race([
		promise,
		new Promise((_, reject) => globalThis.setTimeout(() => reject(new Error(`${label} 超时`)), 60_000)),
	]);
async function until(check, label) {
	for (let i = 0; i < 600; i++) {
		if (await check()) return;
		await setTimeout(100);
	}
	assert.fail(`等待「${label}」超时`);
}
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

try {
	app = await electron.launch({
		executablePath: resolve(productArg),
		chromiumSandbox: true,
		timeout: 30000,
		args: [`--user-data-dir=${profile}`, "--force-device-scale-factor=1"],
	});
	const page = await app.firstWindow();
	await app.evaluate(({ dialog }, folder) => {
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
		dialog.showMessageBox = async () => ({ response: 0 });
	}, workspaceArg);
	await page.waitForFunction(() => window.flower && document.querySelector("#prompt"));
	await page.locator("#new-session:not(:disabled)").waitFor();
	const evaluate = (fn, arg) => limit(page.evaluate(fn, arg), "页面调用");
	await evaluate(
		(baseUrl) => window.flower.saveModel({ serviceId: "", name: "本机回环", baseUrl, modelId: "local-test", apiKey: "" }),
		fixture.baseUrl,
	);
	const session = await evaluate(() => window.flower.chooseWorkspace());
	await evaluate((id) => window.flower.submit(id, "看看", true), session);
	await until(() => calls > 0, "模型收到请求");
	await until(
		async () =>
			(await evaluate(() => window.flower.state())).sessions.some(
				({ id, busy, indicator }) => id === session && !busy && indicator !== "running",
			),
		"会话结束",
	);
	// 每项先预热一次（首次授权会冷启动 WSL 助手），再连续测 10 次，取中位数与最大值。
	const timings = await evaluate(async (id) => {
		const measure = async (call) => {
			await call();
			const values = [];
			for (let i = 0; i < 10; i++) {
				const started = performance.now();
				await call();
				values.push(Math.round(performance.now() - started));
			}
			return values;
		};
		return {
			history: await measure(() => window.flower.history(id)),
			subagents: await measure(() => window.flower.subagents(id)),
		};
	}, session);
	const summary = Object.fromEntries(
		Object.entries(timings).map(([name, values]) => [name, { median: median(values), max: Math.max(...values), values }]),
	);
	await writeFile(join(evidence, "点开会话耗时.json"), `${JSON.stringify(summary, null, "\t")}\n`);
	console.log(
		JSON.stringify(
			Object.fromEntries(Object.entries(summary).map(([name, { median: m, max }]) => [name, { median: m, max }])),
		),
	);
	console.log("完成");
} catch (error) {
	console.error(error);
	process.exitCode = 1;
} finally {
	if (app) await limit(app.close(), "关闭应用").catch(() => app.process().kill());
	await fixture.close();
}
