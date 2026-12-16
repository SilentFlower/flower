import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";
import { clickSend } from "./workspace-chip.mjs";

// Windows 实机验收：工作区编辑与命令工具。用隔离资料目录、回环模型和合成工作区，在私有桌面运行。
const [exeArg, evidenceArg, toolingArg, wslArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && wslArg,
	"用法：verify-edit-command-windows.mjs <EXE> <新证据目录> <Playwright> <WSL 测试目录 UNC>",
);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "profile");
const workspace = join(evidence, "编辑命令验收工作区");
const wslWorkspace = wslArg;
const require = createRequire(join(resolve(toolingArg), "package.json"));
const { _electron: electron } = require("playwright");
await mkdir(evidence);
await mkdir(workspace);
const original = Buffer.from("﻿标题\r\n旧内容\r\n结尾\r\n");
await writeFile(join(workspace, "notes.txt"), original);
// 自动编辑下改工作区外的文件要批准：用它核对编辑审批卡上的改动摘要。
const outsideNotes = join(evidence, "外部说明.txt");
await writeFile(outsideNotes, "标题\n旧内容\n");
await writeFile(
	join(workspace, "package.json"),
	JSON.stringify({ name: "fixture", private: true, scripts: { test: "node -e \"console.log('测试通过')\"" } }),
);
// 写出自身进程号后一直等待，用来核对超时、取消与停止是否结束了整个进程树。
await writeFile(
	join(workspace, "hold.mjs"),
	'import { writeFileSync } from "node:fs";\nwriteFileSync(process.argv[2], String(process.pid));\nsetInterval(() => {}, 60000);\n',
);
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
await writeFile(join(wslWorkspace, "notes.txt"), "旧内容\n");
// 让嵌套量词的正则大量回溯，核对搜索守住时间上限、不拖住工作进程。
await writeFile(join(workspace, "long.txt"), `${"a".repeat(34)}b\n`);
const dialogLog = join(evidence, "dialogs.log");

const textOf = (message) =>
	typeof message?.content === "string"
		? message.content
		: (message?.content ?? []).map((part) => part.text ?? "").join("");
const childMarker = "你是主会话派出的子代理";
const fixture = await startMockModel({
	attachmentReply(messages) {
		const last = messages.at(-1);
		const system = textOf(messages.find(({ role }) => role === "system"));
		const input = textOf(messages.findLast(({ role }) => role === "user"));
		if (system.includes(childMarker)) {
			// 执行子代理先编辑再跑测试；调研子代理只回复。
			if (!system.includes("你的角色是执行")) return { text: "调研完成。" };
			const done = messages.filter(({ role }) => role === "tool").length;
			if (done === 0)
				return {
					toolCall: { name: "edit_file", args: { path: "notes.txt", edits: [{ oldText: "结尾", newText: "子代理改过" }] } },
				};
			// npm test 已有始终允许规则，换一条命令以核对审批显示在父会话。
			if (done === 1) return { toolCall: { name: "run_command", args: { command: "node --version" } } };
			return { text: `子代理完成：${textOf(last)}` };
		}
		if (last.role === "tool") return { text: `结果：${textOf(last)}` };
		const call = (name, args) => ({ toolCall: { name, args } });
		if (input.includes("编辑外部说明"))
			return call("edit_file", { path: outsideNotes, edits: [{ oldText: "旧内容", newText: "新内容\n追加一行" }] });
		if (input.includes("编辑说明"))
			return call("edit_file", { path: "notes.txt", edits: [{ oldText: "旧内容", newText: "新内容\n追加一行" }] });
		if (input.includes("运行测试")) return call("run_command", { command: "npm test" });
		if (input.includes("搜索内容")) return call("search_files", { pattern: "追加一行" });
		if (input.includes("复杂搜索")) return call("search_files", { pattern: "(a+)+$" });
		if (input.includes("运行中文")) return call("run_command", { command: 'Write-Output "中文输出"; cmd /c exit 3' });
		if (input.includes("超时命令")) return call("run_command", { command: "node hold.mjs hold.pid", timeout: 3 });
		if (input.includes("取消命令")) return call("run_command", { command: "node hold.mjs cancel.pid" });
		if (input.includes("启动服务"))
			return call("run_command", { command: "node server.mjs server.pid", background: true });
		const read = /读取输出 ([\da-f]{8})/.exec(input);
		if (read) return call("command_job", { action: "read", id: read[1] });
		if (input.includes("派执行子代理"))
			return call("subagent", { agent: "worker", task: "编辑并跑测试", title: "编辑并跑测试" });
		if (input.includes("派调研子代理")) return call("subagent", { agent: "scout", task: "看看说明", title: "看看说明" });
		if (input.includes("WSL 命令")) return call("run_command", { command: "uname -s; echo 中文; exit 4" });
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
	console.error("验收超过 12 分钟，强制结束");
	app?.process().kill();
	process.exit(2);
}, 12 * 60_000);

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
const pidOf = async (name, root = workspace) =>
	until(async () => Number(await readFile(join(root, name), "utf8").catch(() => "")) || undefined, `进程号 ${name}`);

async function boot() {
	app = await electron.launch({
		executablePath: resolve(exeArg),
		chromiumSandbox: true,
		timeout: 30_000,
		args: [`--user-data-dir=${profile}`],
	});
	page = await app.firstWindow();
	await app.evaluate(({ dialog }, log) => {
		// 撤销已改为卡片内确认；有未完成任务时关窗一律按「仍然关闭」处理。确认框的文字记入日志，退出后核对。
		const fs = process.getBuiltinModule("node:fs");
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [globalThis.flowerPick] });
		dialog.showMessageBox = async (_window, options) => {
			fs.appendFileSync(log, `${JSON.stringify({ message: options.message, detail: options.detail })}\n`);
			return { response: 0 };
		};
	}, dialogLog);
	await until(async () => (await state()).ready, "工作台就绪");
}

async function shutdown() {
	try {
		await within(app.close(), "关闭应用", 20_000);
	} catch {
		// 强制结束时不会执行应用的退出收尾，后台命令可能残留，记入日志便于区分。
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
	await clickSend(page);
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
	return { row, approvals: seen };
}

async function openTasks() {
	if (!(await page.locator("#workspace-panel").isVisible())) await page.locator("#workspace-panel-toggle").click();
	await page.locator("#panel-tasks").click();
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

	// 自动编辑：工作区外的编辑出审批卡并带改动摘要，批准后修改。
	await setMode("auto");
	let result = await send("编辑外部说明", async (approval) => {
		assert.equal(await page.locator("#write-approval-title").innerText(), "允许编辑文件？");
		assert.match(
			await page.locator("#write-details").innerText(),
			/外部说明\.txt[\s\S]*\+2 −1 行[\s\S]*- 旧内容[\s\S]*\+ 新内容/,
		);
		assert.equal(approval.operation, "edit");
		await page.screenshot({ path: join(evidence, "编辑审批-浅色.png") });
		await page.locator("#write-allow").click();
	});
	assert.equal(result.approvals.length, 1);
	assert.equal(await readFile(outsideNotes, "utf8"), "标题\n新内容\n追加一行\n");
	// 工作区内的编辑直接放行；变更卡逐个撤销后逐字节一致。
	result = await send("编辑说明");
	assert.equal(result.approvals.length, 0);
	assert.equal(await readFile(join(workspace, "notes.txt"), "utf8"), "﻿标题\r\n新内容\r\n追加一行\r\n结尾\r\n");
	const card = page.locator(".turn-changes").last();
	await card.locator("summary").click();
	const fileRow = card.locator(".turn-changes-file", { hasText: "notes.txt" });
	await fileRow.locator(".turn-changes-state", { hasText: "已修改 · 可撤销" }).waitFor();
	await page.screenshot({ path: join(evidence, "变更卡-浅色.png") });
	await fileRow.locator(".turn-changes-undo").click();
	// 卡片内确认：写明还原 1 个修改过的文件。
	await card.locator(".turn-changes-question", { hasText: "还原 1 个修改过的文件" }).waitFor();
	await card.locator(".turn-changes-confirm").getByRole("button", { name: "撤销变更", exact: true }).click();
	await fileRow.locator(".turn-changes-state", { hasText: "已恢复原内容" }).waitFor();
	assert.deepEqual(await readFile(join(workspace, "notes.txt")), original);
	record("自动编辑：工作区外编辑的审批卡显示改动摘要；工作区内编辑直接放行，变更卡撤销后逐字节一致");

	// 再编辑一次后手动修改，撤销时保留手动修改。
	result = await send("编辑说明");
	await writeFile(join(workspace, "notes.txt"), "用户手动改过");
	const second = page.locator(".turn-changes").last();
	await second.locator("summary").click();
	await second.locator(".turn-changes-state", { hasText: "已变化 · 已保留" }).waitFor();
	assert.equal(await readFile(join(workspace, "notes.txt"), "utf8"), "用户手动改过");
	await writeFile(join(workspace, "notes.txt"), original);
	record("编辑后手动修改的文件不可撤销，手动修改保留");

	// 自动编辑档：编辑不询问，命令询问；对 npm test 选始终允许后同前缀不再询问。
	await setMode("auto");
	result = await send("编辑说明");
	assert.equal(result.approvals.length, 0);
	result = await send("运行测试", async (approval) => {
		assert.equal(approval.category, "command");
		assert.equal(await page.locator("#write-approval-title").innerText(), "允许运行命令？");
		assert.match(await page.locator("#write-approval-limit").innerText(), /不受 Flower 限制/);
		await page.locator('input[name="approval-scope"][value="always"]').check();
		await page.screenshot({ path: join(evidence, "命令审批-浅色.png") });
		await page.locator("#write-allow").click();
	});
	assert.equal(result.approvals.length, 1);
	assert.match(result.row.text, /退出码 0[\s\S]*测试通过/);
	result = await send("运行测试", async () => {
		throw new Error("始终允许后不应再询问");
	});
	assert.equal(result.approvals.length, 0);
	record("自动编辑档：编辑不询问；命令询问，始终允许 npm test 后不再询问");

	// PowerShell 5.1：中文输出与退出码，步骤显示退出码。
	result = await send("运行中文");
	assert.match(result.row.text, /^结果：退出码 3 · 用时 [\d.]+ 秒 · 编号 [\da-f]{8}\n中文输出/);
	// 结束后执行过程默认收起，按文字核对步骤说明。
	await until(
		async () =>
			(await page.locator(".step-list .step-state").allTextContents()).some((text) => text.includes("退出码 3")),
		"步骤显示退出码",
	);
	record("PowerShell 前台命令输出中文、退出码正确，步骤显示退出码");

	// 搜索在打包后的工作进程里经独立线程匹配：普通搜索返回结果，病态正则在时间上限内结束。
	result = await send("搜索内容");
	assert.match(result.row.text, /^结果：共 1 处匹配，位于 1 个文件：\nnotes\.txt:3: 追加一行/);
	const searchStarted = Date.now();
	result = await send("复杂搜索");
	assert.match(result.row.text, /搜索超时/);
	assert.ok(Date.now() - searchStarted < 40_000);
	record("搜索可用；病态正则在时间上限内结束，不拖住工作进程", `${Math.round((Date.now() - searchStarted) / 1000)} 秒`);

	// 超时与取消结束整个进程树（powershell.exe 之下的 node）。
	await setMode("full");
	result = await send("超时命令");
	assert.match(result.row.text, /已超时，已结束进程/);
	const held = await pidOf("hold.pid");
	await until(() => !alive(held), "超时后进程结束", 15_000);
	await page.locator("#prompt").fill("取消命令");
	await clickSend(page);
	const cancelled = await pidOf("cancel.pid");
	await page.locator(".cancel-task").last().click();
	await until(() => !alive(cancelled), "取消后进程结束", 15_000);
	await until(
		async () => (await state()).sessions.find(({ id }) => id === session)?.indicator !== "running",
		"取消结束",
	);
	record("超时与取消结束整个进程树", `node ${held}、${cancelled}`);

	// 后台命令：启动本地 HTTP 服务，模型读取输出，访问服务，从右栏停止。
	result = await send("启动服务");
	const [, job] = /编号 ([\da-f]{8})/.exec(result.row.text);
	const [, port] = /PORT=(\d+)/.exec(result.row.text);
	assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), "pong");
	const server = await pidOf("server.pid");
	result = await send(`读取输出 ${job}`);
	assert.match(result.row.text, /运行中[\s\S]*PORT=/);
	await openTasks();
	const taskRow = page.locator(`#background-tasks [data-task="${job}"]`);
	await taskRow.waitFor();
	assert.match(await taskRow.innerText(), /命令 · node server\.mjs server\.pid[\s\S]*PORT=\d+/);
	assert.equal(await taskRow.locator(".background-indicator").getAttribute("data-indicator"), "running");
	await page.screenshot({ path: join(evidence, "后台命令-浅色.png") });
	await taskRow.getByRole("button", { name: /^停止命令/ }).click();
	await until(() => !alive(server), "停止后服务进程结束", 15_000);
	await taskRow.locator(".background-state", { hasText: "已停止" }).waitFor();
	record("后台启动本地服务后模型能读取输出并访问，右栏可见并停止", `端口 ${port}`);

	// 关闭到托盘时后台命令继续运行。
	result = await send("启动服务");
	const kept = await pidOf("server.pid");
	assert.notEqual(kept, server);
	const owner = session;
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
	await delay(2000);
	assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()), false);
	assert.equal(alive(kept), true);
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].show());
	record("关闭到托盘后后台命令继续运行", `node ${kept}`);

	// 「回到此处」：回到编辑之前的一轮，其后被编辑的文件恢复原内容。
	await writeFile(join(workspace, "notes.txt"), original);
	const anchor = (await call("history", session)).at(-1);
	await send("编辑说明");
	const preview = await call("sessionRevisionPreview", session, anchor.requestId, "rewind");
	assert.deepEqual(
		preview.files.map(({ path, status }) => [path, status]),
		[["notes.txt", "ready"]],
	);
	const rewound = await call("applySessionRevision", session, anchor.requestId, "rewind", preview.revision, "", [
		"notes.txt",
	]);
	assert.equal(rewound.undone, 1);
	assert.deepEqual(await readFile(join(workspace, "notes.txt")), original);
	session = rewound.id;
	record("回到此处恢复其后被编辑的文件");

	// 子代理：执行角色编辑并跑测试，编辑直接放行、命令的审批显示在父会话；调研角色没有编辑与命令工具。
	await setMode("auto");
	result = await send("派执行子代理", async (approval) => {
		assert.equal(approval.subagent?.role, "worker");
		await page.locator("#write-allow").click();
	});
	assert.deepEqual(
		result.approvals.map(({ category }) => category),
		["command"],
	);
	assert.match(await readFile(join(workspace, "notes.txt"), "utf8"), /子代理改过/);
	const calls = fixture.observations.tools.length;
	await send("派调研子代理");
	const scoutTools = fixture.observations.tools.slice(calls).find((names) => !names.includes("subagent"));
	assert.ok(scoutTools.includes("search_files"));
	for (const name of ["edit_file", "write_file", "run_command"]) assert.ok(!scoutTools.includes(name), name);
	record("执行子代理编辑直接放行、跑命令的审批在父会话；调研子代理没有编辑与命令工具");

	// 660 像素深色。
	await page.evaluate(() => localStorage.setItem("flower.desktop.appearance.v1", JSON.stringify({ mode: "dark" })));
	await app.evaluate(({ BrowserWindow }) => {
		const [window] = BrowserWindow.getAllWindows();
		window.unmaximize();
		window.setSize(660, 900);
	});
	await page.reload();
	await until(async () => (await state()).ready, "重新加载后就绪");
	assert.equal(await page.evaluate(() => document.documentElement.dataset.scheme), "dark");
	// 自动编辑下改工作区外的文件出审批卡。
	await writeFile(outsideNotes, "标题\n旧内容\n");
	await page.locator("#prompt").fill("编辑外部说明");
	await clickSend(page);
	const pending = await until(async () => (await state()).approval, "深色审批卡");
	await page.locator("#write-approval").waitFor();
	await page.screenshot({ path: join(evidence, "编辑审批-660-深色.png") });
	await call("decideApproval", pending.id, "once");
	await until(async () => {
		const rows = await call("history", session);
		return rows.at(-1)?.status === "succeeded";
	}, "深色编辑完成");
	await openTasks();
	await page.screenshot({ path: join(evidence, "后台命令-660-深色.png") });
	record("660 像素深色截图已保存");

	// WSL 工作区：命令在 Linux 侧执行，编辑与撤销生效。窄窗口下右栏覆盖会话区，先收起。
	await page.locator("#workspace-panel-close").click();
	await page.locator("#workspace-panel").waitFor({ state: "hidden" });
	session = await openWorkspace(wslWorkspace);
	await setMode("full");
	result = await send("WSL 命令");
	assert.match(result.row.text, /^结果：退出码 4 · 用时 [\d.]+ 秒 · 编号 [\da-f]{8}\nLinux\n中文/);
	result = await send("编辑说明");
	assert.equal(await readFile(join(wslWorkspace, "notes.txt"), "utf8"), "新内容\n追加一行\n");
	const undone = await call("undoTurnChanges", session, result.row.requestId);
	assert.equal(undone.undone, 1);
	assert.equal(await readFile(join(wslWorkspace, "notes.txt"), "utf8"), "旧内容\n");
	record("WSL 工作区命令在 Linux 侧执行，编辑与撤销生效");

	// 删除会话结束其后台命令（关闭到托盘时启动的服务属于回退前的原会话）；退出应用结束其余后台命令。
	assert.ok(alive(kept));
	await call("manageSidebar", "session", owner, "delete");
	await until(() => !alive(kept), "删除会话后服务进程结束", 15_000);
	session = rewound.id;
	await call("selectSession", session);
	await send("启动服务");
	const last = await pidOf("server.pid");
	assert.notEqual(last, kept);
	await shutdown();
	await until(() => !alive(last), "退出后服务进程结束", 15_000);
	// 退出时只有后台命令未完成，确认框写明后台命令会被结束。
	const dialogs = (await readFile(dialogLog, "utf8"))
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	assert.deepEqual(dialogs.at(-1), { message: "还有 1 个任务未完成", detail: "关闭后运行中的后台命令会被结束。" });
	record("删除会话与退出应用后没有残留的后台命令", `node ${kept}、${last}`);
	await writeFile(join(evidence, "编辑命令验收.json"), JSON.stringify({ results }, null, "\t"));
	console.log("全部通过");
} catch (error) {
	console.error(error);
	process.exitCode = 1;
	await page?.screenshot({ path: join(evidence, "失败现场.png") }).catch(() => {});
	await writeFile(
		join(evidence, "编辑命令验收.json"),
		JSON.stringify({ results, failure: String(error?.stack ?? error) }, null, "\t"),
	).catch(() => {});
} finally {
	if (app) await shutdown();
	await within(fixture.close(), "关闭回环模型", 5000).catch(() => {});
	clearTimeout(watchdog);
	// Playwright 连接与回环连接可能让进程停留，结果已写出后直接退出。
	process.exit();
}
