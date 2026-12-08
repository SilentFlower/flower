import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { startOAuthMcpServer } from "./fixtures/mcp-oauth-server.mjs";
import { startMockModel } from "./mock-model.mjs";

// Windows 实机集成验收：通用 Agent 父任务的跨子任务验收。同一个工作区里依次走完 stdio 与 HTTP MCP、编辑撤销、
// PowerShell 前台命令、后台服务和请求批准档的始终允许，最后退出应用核对没有残留进程。
const [exeArg, evidenceArg, toolingArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-general-agent-windows.mjs <EXE> <新证据目录> <Playwright>",
);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "profile");
const workspace = join(evidence, "集成验收工作区");
const other = join(evidence, "另一工作区");
const echoServer = fileURLToPath(new URL("./fixtures/mcp-echo-server.mjs", import.meta.url));
const wrapper = join(evidence, "echo-mcp.cmd");
const echoPidFile = join(evidence, "echo.pid");
const dialogLog = join(evidence, "dialogs.log");
const require = createRequire(join(resolve(toolingArg), "package.json"));
const { _electron: electron } = require("playwright");
await mkdir(evidence);
for (const folder of [workspace, other]) {
	await mkdir(folder);
	await writeFile(
		join(folder, "package.json"),
		JSON.stringify({ name: "fixture", private: true, scripts: { test: "node -e \"console.log('测试通过')\"" } }),
	);
}
const original = Buffer.from("标题\r\n旧内容\r\n结尾\r\n");
await writeFile(join(workspace, "notes.txt"), original);
await writeFile(
	join(workspace, "server.mjs"),
	`import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
const server = createServer((_request, response) => response.end("pong"));
server.listen(0, "127.0.0.1", () => {
	writeFileSync(process.argv[2], String(process.pid));
	console.log("PORT=" + server.address().port);
});
`,
);
await writeFile(wrapper, `@echo off\r\nnode "${echoServer}"\r\n`);
// HTTP MCP 服务带本地模拟的 OAuth 授权服务器，正式应用经 Electron 网络栈完成登录与调用。
const remote = await startOAuthMcpServer();

const textOf = (message) =>
	typeof message?.content === "string"
		? message.content
		: (message?.content ?? []).map((part) => part.text ?? "").join("");
const fixture = await startMockModel({
	attachmentReply(messages) {
		const last = messages.at(-1);
		if (last.role === "tool") return { text: `结果：${textOf(last)}` };
		const input = textOf(messages.findLast(({ role }) => role === "user"));
		const call = (name, args) => ({ toolCall: { name, args } });
		if (input.includes("调用 echo")) return call("mcp__echo__echo", { text: "你好" });
		if (input.includes("调用远程")) return call("mcp__remote__whoami", {});
		if (input.includes("编辑说明"))
			return call("edit_file", { path: "notes.txt", edits: [{ oldText: "旧内容", newText: "新内容" }] });
		if (input.includes("运行中文")) return call("run_command", { command: 'Write-Output "中文输出"; cmd /c exit 3' });
		if (input.includes("运行测试")) return call("run_command", { command: "npm test" });
		if (input.includes("启动服务"))
			return call("run_command", { command: "node server.mjs server.pid", background: true });
		const read = /读取输出 ([\da-f]{8})/.exec(input);
		if (read) return call("command_job", { action: "read", id: read[1] });
		return { text: "好的" };
	},
});
const results = [];
const record = (item, detail = "") => {
	results.push({ item, result: "通过", detail });
	console.log(`通过：${item}${detail ? `（${detail}）` : ""}`);
};
let app;
let page;
let session;
const watchdog = setTimeout(() => {
	console.error("验收超过 10 分钟，强制结束");
	app?.process().kill();
	process.exit(2);
}, 10 * 60_000);

const within = (promise, label, ms = 20_000) =>
	Promise.race([promise, delay(ms).then(() => Promise.reject(new Error(`${label} 超时`)))]);
const state = () =>
	within(
		page.evaluate(() => window.flower.state()),
		"读取状态",
	);
const call = (method, ...args) =>
	within(
		page.evaluate(({ method, args }) => window.flower[method](...args), { method, args }),
		`调用 ${method}`,
		60_000,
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
const pidOf = (path) =>
	until(async () => Number(await readFile(path, "utf8").catch(() => "")) || undefined, `进程号 ${path}`);

async function boot() {
	app = await electron.launch({
		executablePath: resolve(exeArg),
		chromiumSandbox: true,
		timeout: 30_000,
		args: [`--user-data-dir=${profile}`],
	});
	page = await app.firstWindow();
	await app.evaluate(({ dialog, shell }, log) => {
		// 撤销已改为卡片内确认；关窗确认选「仍然关闭」，确认框文字记入日志。
		// 系统浏览器由替身代替：打开授权地址后跟随跳转，把授权码送回回环地址。
		const fs = process.getBuiltinModule("node:fs");
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [globalThis.flowerPick] });
		dialog.showMessageBox = async (_window, options) => {
			fs.appendFileSync(log, `${JSON.stringify({ message: options.message, detail: options.detail })}\n`);
			return { response: 0 };
		};
		shell.openExternal = async (url) => {
			const consent = await fetch(url, { redirect: "manual" });
			await fetch(consent.headers.get("location"));
		};
	}, dialogLog);
	await until(async () => (await state()).ready, "工作台就绪");
}

async function shutdown() {
	try {
		await within(app.close(), "关闭应用", 20_000);
	} catch {
		console.error("关闭应用超时，强制结束");
		app.process().kill();
	}
	app = undefined;
}

async function openWorkspace(path) {
	await app.evaluate((_electron, picked) => {
		globalThis.flowerPick = picked;
	}, path);
	return call("chooseWorkspace");
}

async function setMode(mode) {
	await page.locator("#write-mode-open").click();
	const picker = page.locator("#write-mode-picker");
	await picker.waitFor();
	// 切到完全访问要在菜单内再确认一次。
	const confirming = mode === "full" && (await state()).writeMode !== "full";
	await picker.locator(`[data-write-mode="${mode}"]`).press("Enter");
	if (confirming) await picker.locator("#write-mode-confirm-full").click();
	await picker.waitFor({ state: "hidden" });
	assert.equal((await state()).writeMode, mode);
}

/** 发送一条消息，出现审批卡时交给 decide 处理。返回最终记录与见到的审批。 */
async function send(text, decide = async () => page.locator("#write-allow").click()) {
	const before = (await page.evaluate((id) => window.flower.history(id).catch(() => []), session)).length;
	await page.locator("#prompt").fill(text);
	await page.locator("#send").click();
	const seen = [];
	const row = await until(
		async () => {
			const current = await state();
			if (current.approval?.session === session && !seen.some(({ id }) => id === current.approval.id)) {
				seen.push(current.approval);
				await page.locator("#write-approval").waitFor();
				await decide(current.approval);
				await until(async () => (await state()).approval?.id !== seen.at(-1).id, "审批卡收起");
			}
			const rows = await page.evaluate((id) => window.flower.history(id).catch(() => []), session);
			const last = rows.at(-1);
			return rows.length > before && last && !["queued", "running", "cancelling"].includes(last.status) ? last : undefined;
		},
		`回复：${text}`,
		90_000,
	);
	assert.equal(row.status, "succeeded", `${text}：${row.failure ?? ""}`);
	return { row, approvals: seen };
}

async function openTasks() {
	if (!(await page.locator("#workspace-panel").isVisible())) await page.locator("#workspace-panel-toggle").click();
	await page.locator("#panel-more-tools").click();
	await page.locator('#panel-tool-menu [data-panel-mode="tasks"]').click();
	await page.locator("#background-tasks").waitFor();
}

try {
	await boot();
	await call("saveModel", {
		serviceId: "",
		name: "回环夹具",
		baseUrl: fixture.baseUrl,
		modelId: fixture.modelId,
		apiKey: "",
	});
	session = await openWorkspace(workspace);
	await setMode("ask");

	// 接入一个 stdio MCP（经 .cmd 启动）和一个需要 OAuth 的 HTTP MCP。
	const added = await call(
		"addMcpJson",
		JSON.stringify({
			mcpServers: {
				echo: { command: wrapper, env: { MCP_TOKEN: "windows", MCP_PID_FILE: echoPidFile } },
				remote: { type: "http", url: remote.url },
			},
		}),
	);
	assert.deepEqual(added.added.sort(), ["echo", "remote"]);
	const servers = async () =>
		Object.fromEntries((await call("listMcpServers")).servers.map((item) => [item.name, item]));
	await call("mcpSignIn", (await servers()).remote.id);
	await call("refreshMcpServer", (await servers()).echo.id);
	await until(async () => {
		const listed = await servers();
		return listed.echo.status === "connected" && listed.remote.status === "connected" && listed.remote.signedIn;
	}, "两个 MCP 服务连接");
	assert.equal(remote.observed.codes, 1);
	const echoPid = await pidOf(echoPidFile);

	// 请求批准档：两个 MCP 工具调用都弹出审批卡，批准后模型拿到结果。
	let result = await send("调用 echo", async (approval) => {
		assert.deepEqual([approval.category, approval.server, approval.mcpTool], ["mcp", "echo", "echo"]);
		await page.locator("#write-allow").click();
	});
	assert.match(result.row.text, /你好\|windows/);
	result = await send("调用远程", async (approval) => {
		assert.deepEqual([approval.category, approval.server, approval.mcpTool], ["mcp", "remote", "whoami"]);
		await page.locator("#write-allow").click();
	});
	assert.match(result.row.text, /令牌 at-1/);
	record("同一工作区接入 stdio 与 HTTP（OAuth）两个 MCP 服务，模型经审批调用两者的工具", `echo node ${echoPid}`);

	// 编辑已有文件，再从变更卡撤销，恢复原内容。
	result = await send("编辑说明");
	assert.equal(result.approvals[0].operation, "edit");
	assert.equal(await readFile(join(workspace, "notes.txt"), "utf8"), "标题\r\n新内容\r\n结尾\r\n");
	const card = page.locator(".turn-changes").last();
	await card.locator("summary").click();
	const fileRow = card.locator(".turn-changes-file", { hasText: "notes.txt" });
	await fileRow.locator(".turn-changes-undo").click();
	// 卡片内确认：写明还原 1 个修改过的文件。
	await card.locator(".turn-changes-question", { hasText: "还原 1 个修改过的文件" }).waitFor();
	await card.locator(".turn-changes-confirm").getByRole("button", { name: "撤销变更", exact: true }).click();
	await fileRow.locator(".turn-changes-state", { hasText: "已恢复原内容" }).waitFor();
	assert.deepEqual(await readFile(join(workspace, "notes.txt")), original);
	record("编辑已有文件后从变更卡撤销，内容逐字节恢复");

	// PowerShell 前台命令。
	result = await send("运行中文");
	assert.match(result.row.text, /^结果：退出码 3 · 用时 [\d.]+ 秒 · 编号 [\da-f]{8}\n中文输出/);
	record("PowerShell 前台命令输出中文、退出码正确");

	// 后台启动本地 HTTP 服务，读取输出，从右栏停止。
	result = await send("启动服务");
	const [, job] = /编号 ([\da-f]{8})/.exec(result.row.text);
	const [, port] = /PORT=(\d+)/.exec(result.row.text);
	assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), "pong");
	const server = await pidOf(join(workspace, "server.pid"));
	result = await send(`读取输出 ${job}`);
	assert.match(result.row.text, /运行中[\s\S]*PORT=/);
	await openTasks();
	const taskRow = page.locator(`#background-tasks [data-task="${job}"]`);
	await taskRow.waitFor();
	await taskRow.locator("button", { hasText: "停止" }).click();
	await until(() => !alive(server), "停止后服务进程结束", 15_000);
	await taskRow.locator(".background-state", { hasText: "已停止" }).waitFor();
	await page.screenshot({ path: join(evidence, "集成-后台命令.png") });
	await page.locator("#workspace-panel-close").click();
	record("后台启动本地 HTTP 服务，读取输出后从右栏停止", `端口 ${port}`);

	// 请求批准档：对 npm test 选「此工作区始终允许」后不再询问，另一个工作区仍会询问。
	result = await send("运行测试", async (approval) => {
		assert.equal(approval.command, "npm test");
		await page.locator('input[name="approval-scope"][value="always"]').check();
		await page.locator("#write-allow").click();
	});
	assert.equal(result.approvals.length, 1);
	assert.match(result.row.text, /退出码 0[\s\S]*测试通过/);
	result = await send("运行测试", async () => {
		throw new Error("始终允许后不应再询问");
	});
	assert.equal(result.approvals.length, 0);
	const first = session;
	session = await openWorkspace(other);
	await setMode("ask");
	result = await send("运行测试");
	assert.equal(result.approvals.length, 1);
	record("请求批准档对 npm test 始终允许后同一工作区不再询问，另一工作区仍询问");

	// 退出应用：后台命令与 MCP stdio 进程都不残留。
	session = first;
	await call("selectSession", session);
	await send("启动服务");
	const last = await pidOf(join(workspace, "server.pid"));
	assert.notEqual(last, server);
	assert.ok(alive(echoPid));
	await shutdown();
	await until(() => !alive(last) && !alive(echoPid), "退出后进程结束", 15_000);
	const dialogs = (await readFile(dialogLog, "utf8"))
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	assert.deepEqual(dialogs.at(-1), { message: "还有 1 个任务未完成", detail: "关闭后运行中的后台命令会被结束。" });
	record("退出应用后没有残留的后台命令或 MCP stdio 进程", `node ${last}、${echoPid}`);
	await writeFile(join(evidence, "集成验收.json"), JSON.stringify({ results }, null, "\t"));
	console.log("全部通过");
} catch (error) {
	console.error(error);
	process.exitCode = 1;
	await page?.screenshot({ path: join(evidence, "失败现场.png") }).catch(() => {});
	await writeFile(
		join(evidence, "集成验收.json"),
		JSON.stringify({ results, failure: String(error?.stack ?? error) }, null, "\t"),
	).catch(() => {});
} finally {
	if (app) await shutdown();
	await within(fixture.close(), "关闭回环模型", 5000).catch(() => {});
	await within(remote.close(), "关闭 MCP 服务", 5000).catch(() => {});
	clearTimeout(watchdog);
	// Playwright 连接与回环连接可能让进程停留，结果已写出后直接退出。
	process.exit();
}
