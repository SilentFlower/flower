import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { startMockModel } from "./mock-model.mjs";
import { clickSend } from "./workspace-chip.mjs";

// Windows 实机验收：MCP 接入与工具权限规则。用隔离资料目录、回环模型和本地 stdio MCP 服务，在私有桌面运行。
const [exeArg, evidenceArg, toolingArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-mcp-permissions-windows.mjs <EXE> <新证据目录> <Playwright>",
);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "profile");
const store = join(profile, "local-workbench");
const workspace = join(evidence, "MCP 验收工作区");
const server = fileURLToPath(new URL("./fixtures/mcp-echo-server.mjs", import.meta.url));
const wrapper = join(evidence, "echo-mcp.cmd");
const pidFile = join(evidence, "global-echo.pid");
const workspacePidFile = join(evidence, "workspace-echo.pid");
const require = createRequire(join(resolve(toolingArg), "package.json"));
const { _electron: electron } = require("playwright");
await mkdir(evidence);
await mkdir(workspace);
await mkdir(store, { recursive: true });
// 经 .cmd 包装启动：覆盖 Windows 上 .cmd 的解析，以及 cmd.exe 之下 node 子进程随进程树结束。
await writeFile(wrapper, `@echo off\r\nnode "${server}"\r\n`);
// 工作区自带的 MCP 配置在打开工作区前就存在，信任前不得启动。
await writeFile(
	join(workspace, ".mcp.json"),
	JSON.stringify({
		mcpServers: { echo: { command: wrapper, env: { MCP_PID_FILE: workspacePidFile, MCP_TOKEN: "workspace" } } },
	}),
);
const textOf = (message) =>
	typeof message?.content === "string"
		? message.content
		: (message?.content ?? []).map((part) => part.text ?? "").join("");
const fixture = await startMockModel({
	attachmentReply(messages) {
		const last = messages.at(-1);
		if (last.role === "tool") return { text: `结果：${textOf(last)}` };
		const input = textOf(messages.findLast(({ role }) => role === "user"));
		if (input.includes("工作区服务")) return { toolCall: { name: "mcp__ws_echo__echo", args: { text: "工作区" } } };
		if (input.includes("调用 echo")) return { toolCall: { name: "mcp__echo__echo", args: { text: "你好" } } };
		return { text: "好的" };
	},
});
await writeFile(join(store, "model.json"), JSON.stringify({ baseUrl: fixture.baseUrl, modelId: fixture.modelId }));
const results = [];
const record = (item, detail = "") => {
	results.push({ item, result: "通过", detail });
	console.log(`通过：${item}${detail ? `（${detail}）` : ""}`);
};
let app;
let page;
let session;
const watchdog = setTimeout(() => {
	console.error("验收超过 8 分钟，强制结束");
	app?.process().kill();
	process.exit(2);
}, 8 * 60_000);

const within = (promise, label, ms = 20_000) =>
	Promise.race([promise, delay(ms).then(() => Promise.reject(new Error(`${label} 超时`)))]);
const state = () =>
	within(
		page.evaluate(() => window.flower.state()),
		"读取状态",
	);
async function until(check, label, ms = 30_000) {
	const deadline = Date.now() + ms;
	for (;;) {
		const value = await check();
		if (value) return value;
		if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
		await delay(100);
	}
}
const alive = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

async function boot() {
	app = await electron.launch({
		executablePath: resolve(exeArg),
		chromiumSandbox: true,
		timeout: 30_000,
		args: [`--user-data-dir=${profile}`],
	});
	page = await app.firstWindow();
	await app.evaluate(
		({ app: electronApp, dialog }, expected) => {
			if (electronApp.getPath("userData").toLowerCase() !== expected.profile.toLowerCase())
				throw new Error("测试资料目录不匹配");
			dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [expected.workspace] });
			// 有未完成任务时关窗先确认；本脚本一律按「仍然关闭」处理。
			dialog.showMessageBox = async () => ({ response: 0 });
		},
		{ profile, workspace },
	);
	await until(async () => (await state()).ready, "工作台就绪");
}

async function shutdown() {
	try {
		await within(app.close(), "关闭应用", 20_000);
	} catch {
		app.process().kill();
	}
	app = undefined;
}

async function openSettings(tab) {
	if (!(await page.locator("#management-page").isVisible())) await page.locator("#theme-open").click();
	await page.locator(`#settings-${tab}`).click();
	await page.locator(tab === "mcp" ? "#mcp-title" : "#permission-title").waitFor();
}

async function backToWorkbench() {
	await page.locator("#settings-close-dialog").click();
	await page.locator("#management-page").waitFor({ state: "hidden" });
}

/** 发送一条消息；出现 MCP 审批卡时按 choose 处理。返回最终回复与是否询问过。 */
async function send(text, choose) {
	// 第一条消息发出前会话还是草稿，没有历史。
	const before = (await page.evaluate((id) => window.flower.history(id).catch(() => []), session)).length;
	await page.locator("#prompt").fill(text);
	await clickSend(page);
	let asked = false;
	const finished = await until(
		async () => {
			const current = await state();
			if (current.approval?.session === session && !asked) {
				asked = true;
				assert.equal(current.approval.category, "mcp");
				await page.locator("#write-approval").waitFor();
				assert.equal(await page.locator("#write-approval-title").innerText(), "允许调用 MCP 工具？");
				await choose();
			}
			const rows = await page.evaluate((id) => window.flower.history(id), session);
			const last = rows.at(-1);
			return rows.length > before && last && !["queued", "running", "cancelling"].includes(last.status) ? last : undefined;
		},
		`回复：${text}`,
		60_000,
	);
	return { asked, text: finished.text ?? "" };
}

try {
	await boot();
	session = await page.evaluate(() => window.flower.chooseWorkspace());

	// 工作区 .mcp.json：信任前在会话中提示，且不启动任何进程。
	await page.locator("#workspace-mcp-notice").waitFor();
	assert.match(await page.locator("#workspace-mcp-notice-text").innerText(), /确认信任前不会启动/);
	await delay(1500);
	await assert.rejects(readFile(workspacePidFile), /ENOENT/);
	record("工作区 .mcp.json 信任前只提示、不启动进程");

	// 四档权限：只读 / 请求批准 / 自动编辑 / 完全访问。
	await page.locator("#write-mode-open").click();
	const picker = page.locator("#write-mode-picker");
	await picker.waitFor();
	assert.deepEqual(await picker.locator(".mode-label").allInnerTexts(), ["只读", "请求批准", "自动编辑", "完全访问"]);
	await picker.locator('[data-write-mode="auto"]').press("Enter");
	await picker.waitFor({ state: "hidden" });
	assert.equal((await state()).writeMode, "auto");
	record("权限选择器显示四档并可用键盘选择");

	// 设置 → MCP：用表单添加经 .cmd 启动的 stdio 服务，环境变量加密保存。
	await openSettings("mcp");
	await page.locator("#mcp-add").click();
	// 添加方式是分段控件，点文字选中（C3）。
	await page.locator('#mcp-modes label:has(input[value="stdio"])').click();
	assert(await page.locator('input[name="mcp-mode"][value="stdio"]').isChecked());
	await page.locator("#mcp-name").fill("echo");
	await page.locator("#mcp-command").fill(wrapper);
	await page.locator("#mcp-env").fill(`MCP_TOKEN=secret-windows\nMCP_PID_FILE=${pidFile}`);
	await page.locator('#mcp-form button[type="submit"]').click();
	await until(async () => /已保存：echo/.test(await page.locator("#mcp-status").innerText()), "保存 MCP 服务");
	const saved = await readFile(join(store, "mcp-servers.json"), "utf8");
	assert.doesNotMatch(saved, /secret-windows/);
	record("表单添加 stdio 服务，资料目录中没有密钥明文");

	await page.locator("[data-mcp-server]").first().click();
	await page.locator("#mcp-detail-actions button", { hasText: "连接" }).click();
	await until(
		// 状态标签在标题旁（C2）。
		async () => /^已连接/.test(await page.locator("#mcp-title .management-badge").innerText()),
		"连接 MCP 服务",
		60_000,
	);
	assert.deepEqual(await page.locator("#mcp-detail-tools strong").allInnerTexts(), ["echo", "write_note"]);
	const globalPid = Number(await readFile(pidFile, "utf8"));
	assert.ok(alive(globalPid));
	await page.screenshot({ path: join(evidence, "mcp-详情-浅色.png") });
	record("经 .cmd 启动的服务已连接并列出工具", `node 子进程 ${globalPid}`);
	await backToWorkbench();

	// 自动编辑档对 MCP 仍然询问：用键盘选「此工作区始终允许」并批准。
	let reply = await send("调用 echo", async () => {
		await page.locator('input[name="approval-scope"][value="once"]').focus();
		await page.keyboard.press("ArrowRight");
		await page.keyboard.press("ArrowRight");
		assert.equal(await page.locator('input[name="approval-scope"]:checked').getAttribute("value"), "always");
		await page.screenshot({ path: join(evidence, "mcp-审批卡-浅色.png") });
		await page.locator("#write-allow").focus();
		await page.keyboard.press("Enter");
	});
	assert.equal(reply.asked, true);
	assert.match(reply.text, /你好\|secret-windows/);
	record("自动编辑档下 MCP 调用弹出审批卡，键盘选择始终允许后调用成功");
	reply = await send("再次调用 echo", async () => {
		throw new Error("始终允许后不应再询问");
	});
	assert.equal(reply.asked, false);
	assert.match(reply.text, /你好\|secret-windows/);
	record("始终允许后同一工作区不再询问");

	// 规则页：看到这条允许规则并删除。
	await openSettings("permissions");
	const rule = page.locator("#permission-list li", { hasText: "echo · echo" });
	await rule.waitFor();
	await rule.locator("button", { hasText: "删除" }).click();
	// 删除规则前先确认（R1）。
	await page.locator("#confirm-apply").click();
	await rule.waitFor({ state: "detached" });
	record("规则页列出始终允许规则并可删除");

	// 信任工作区 .mcp.json 后，工作区服务可用。
	await openSettings("mcp");
	await page.locator("#mcp-trust").click();
	await page.locator("#confirm-dialog").waitFor();
	await page.locator("#confirm-apply").click();
	await until(async () => /已信任/.test(await page.locator("#mcp-status").innerText()), "信任工作区配置");
	// 信任后服务立即在后台启动，等它写出进程号再发消息。
	await until(() => readFile(workspacePidFile, "utf8").then(Boolean, () => false), "工作区服务启动", 30_000);
	await delay(1000);
	await backToWorkbench();
	await page.locator("#workspace-mcp-notice").waitFor({ state: "hidden" });
	// 规则已删除，工作区服务首次调用按自动编辑档询问。
	reply = await send("调用工作区服务", async () => {
		await page.locator("#write-allow").click();
	});
	assert.equal(reply.asked, true);
	assert.match(reply.text, /工作区\|workspace/);
	const workspacePid = Number(await readFile(workspacePidFile, "utf8"));
	assert.ok(alive(workspacePid));
	record("信任 .mcp.json 后工作区服务可调用", `node 子进程 ${workspacePid}`);

	// 660 像素深色下的 MCP 页与规则页。
	// 外观由工作台自己的设置决定，写入深色后重新加载页面。
	await page.evaluate(() => localStorage.setItem("flower.desktop.appearance.v1", JSON.stringify({ mode: "dark" })));
	await app.evaluate(({ BrowserWindow }) => {
		const [window] = BrowserWindow.getAllWindows();
		window.unmaximize();
		window.setSize(660, 900);
	});
	await page.reload();
	await until(async () => (await state()).ready, "重新加载后就绪");
	assert.equal(await page.evaluate(() => document.documentElement.dataset.scheme), "dark");
	await openSettings("mcp");
	await page.screenshot({ path: join(evidence, "mcp-660-深色.png") });
	await openSettings("permissions");
	await page.screenshot({ path: join(evidence, "规则-660-深色.png") });
	record("660 像素深色截图已保存");

	// 退出应用后，两个 MCP 服务的 node 子进程都结束。
	await shutdown();
	await until(() => !alive(globalPid) && !alive(workspacePid), "MCP 进程退出", 15_000);
	record("退出应用后没有残留的 MCP 进程");
	await writeFile(join(evidence, "MCP权限验收.json"), JSON.stringify({ results }, null, "\t"));
	console.log("全部通过");
} catch (error) {
	console.error(error);
	process.exitCode = 1;
	await page?.screenshot({ path: join(evidence, "失败现场.png") }).catch(() => {});
	await writeFile(
		join(evidence, "MCP权限验收.json"),
		JSON.stringify({ results, failure: String(error?.stack ?? error) }, null, "\t"),
	).catch(() => {});
} finally {
	if (app) await shutdown();
	await fixture.close();
	clearTimeout(watchdog);
}
