import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

// 可用的加密替身，测试才能保存 API Key。
const safeStorage = {
	isEncryptionAvailable: () => true,
	getSelectedStorageBackend: () => "dpapi",
	encryptString: (text) => Buffer.from(text, "utf8").map((byte) => byte ^ 0x5a),
	decryptString: (buffer) => Buffer.from(buffer.map((byte) => byte ^ 0x5a)).toString("utf8"),
};

async function setup(t, { apiKey } = {}) {
	const root = await mkdtemp(join(tmpdir(), "flower-reliability-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	const fixture = await startMockModel({ apiKey, attachmentReply: () => ({ text: "重试后的回复。" }) });
	const desktop = await launchDesktop(root, { safeStorage });
	t.after(async () => {
		await desktop.close();
		await fixture.close();
		await rm(root, { recursive: true, force: true });
	});
	const { api } = desktop;
	await desktop.state((state) => state.ready);
	await api.saveModel({
		serviceId: "",
		name: "回环夹具",
		baseUrl: fixture.baseUrl,
		modelId: "local-test",
		apiKey: apiKey ?? "",
		capability: { mode: "none", contextWindow: "65536", levels: [] },
	});
	desktop.choose(workspace);
	const id = await api.chooseWorkspace();
	return { root, fixture, desktop, api, id };
}

/** 读取运行日志的全部行。 */
async function logLines(root) {
	const text = await readFile(join(root, "profile", "logs", "flower-desktop.log"), "utf8");
	return {
		text,
		lines: text
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line)),
	};
}

test("正文输出前的 503、429、连接重置自动重试并通知界面，最终成功，运行日志只记元数据", {
	timeout: 60000,
}, async (t) => {
	const apiKey = "test-key-do-not-leak-7f3c";
	const { root, fixture, desktop, api, id } = await setup(t, { apiKey });
	fixture.faults.push({ status: 503 }, { status: 429, headers: { "retry-after": "2" } }, { reset: true });
	const { requestId } = await api.submit(id, "重试序列的特征原文");
	const terminal = await desktop.event((event) => event.requestId === requestId && event.type === "terminal", 30000);
	assert.equal(terminal.status, "succeeded", terminal.failure?.message);
	const retries = desktop.updates.filter((message) => message.kind === "model-retry");
	assert.deepEqual(
		retries.map(({ sessionId, requestId: owner, attempt, reason, status }) => [
			sessionId,
			owner,
			attempt,
			reason,
			status,
		]),
		[
			[id, requestId, 1, "unavailable", 503],
			[id, requestId, 2, "rate", 429],
			[id, requestId, 3, "network", undefined],
		],
	);
	assert.equal(retries[1].delayMs, 2000);
	assert.equal(fixture.observations.arrivals.length, 4);
	assert.equal((await api.history(id)).at(-1).text, "重试后的回复。");

	const host = new URL(fixture.baseUrl).host;
	const deadline = Date.now() + 5000;
	let log = await logLines(root);
	while (!log.lines.some(({ c, purpose }) => c === "model-attempt" && purpose === "chat")) {
		assert(Date.now() < deadline, "运行日志缺少成功记录");
		await delay(50);
		log = await logLines(root);
	}
	assert.equal(log.lines[0].c, "app-start");
	assert.equal(log.lines[0].mode, "system");
	const chat = log.lines.filter(({ purpose }) => purpose === "chat");
	assert.deepEqual(
		chat.map(({ c, attempt, status, kind }) => [c, attempt, status, kind]),
		[
			["model-retry", 1, 503, "unavailable"],
			["model-retry", 2, 429, "rate"],
			["model-retry", 3, undefined, "network"],
			["model-attempt", 4, 200, undefined],
		],
	);
	assert.equal(chat.at(-1).retries, 3);
	assert(chat.every((line) => line.host === host && line.p === "main" && Number.isFinite(line.durationMs)));
	assert.doesNotMatch(log.text, /重试序列的特征原文|重试后的回复|test-key-do-not-leak|\/compatible\/v1/);
});

test("认证失败不重试，分类说明写入终态与会话记录，重启后仍按分类显示", { timeout: 60000 }, async (t) => {
	const { fixture, desktop, api, id } = await setup(t);
	fixture.faults.push({ status: 401 });
	const { requestId } = await api.submit(id, "认证失败用例");
	const terminal = await desktop.event((event) => event.requestId === requestId && event.type === "terminal");
	const expected = "认证失败，请在模型设置中检查 API Key。（HTTP 401）";
	assert.equal(terminal.status, "failed");
	assert.equal(terminal.failure.message, expected);
	assert.equal(fixture.observations.arrivals.length, 1);
	assert.equal(desktop.updates.filter((message) => message.kind === "model-retry").length, 0);
	await desktop.restart();
	await desktop.state((state) => state.ready);
	assert.equal((await api.history(id)).at(-1).failure, expected);
});

test("重试等待期间停止：本轮以取消结束，不再发起新的模型请求", { timeout: 60000 }, async (t) => {
	const { fixture, desktop, api, id } = await setup(t);
	fixture.faults.push({ status: 503, headers: { "retry-after": "5" } });
	const { requestId } = await api.submit(id, "等待中停止");
	const deadline = Date.now() + 15000;
	while (!desktop.updates.some((message) => message.kind === "model-retry" && message.requestId === requestId)) {
		assert(Date.now() < deadline, "没有收到重试通知");
		await delay(20);
	}
	const { runId } = await desktop.event((event) => event.requestId === requestId && event.type === "started");
	await api.cancel(id, requestId, runId);
	const terminal = await desktop.event((event) => event.requestId === requestId && event.type === "terminal");
	assert.equal(terminal.status, "cancelled");
	await delay(5500);
	assert.equal(fixture.observations.arrivals.length, 1);
});

test("保存网络代理：校验后写入 network.json 并立即生效，重启时在创建窗口前按文件生效", {
	timeout: 60000,
}, async (t) => {
	const { root, desktop, api } = await setup(t);
	// 启动时按缺省（跟随系统）设置一次。
	assert.deepEqual(desktop.proxies, [{ mode: "system" }]);
	await assert.rejects(api.saveProxy("manual", "https://proxy.example:443"), /只支持 HTTP 代理地址/);
	await assert.rejects(api.saveProxy("socks", ""), /无效的代理设置/);
	assert.deepEqual(await api.saveProxy("manual", "http://127.0.0.1:7890/"), {
		mode: "manual",
		url: "http://127.0.0.1:7890",
	});
	assert.deepEqual(desktop.proxies.at(-1), { mode: "fixed_servers", proxyRules: "http://127.0.0.1:7890" });
	const path = join(root, "profile", "local-workbench", "network.json");
	assert.deepEqual(JSON.parse(await readFile(path, "utf8")), {
		proxy: { mode: "manual", url: "http://127.0.0.1:7890" },
	});
	// 切到不使用代理时保留手动地址，再选回手动不必重填。
	assert.deepEqual(await api.saveProxy("direct", "http://127.0.0.1:7890"), {
		mode: "direct",
		url: "http://127.0.0.1:7890",
	});
	assert.deepEqual(desktop.proxies.at(-1), { mode: "direct" });
	const before = desktop.proxies.length;
	await desktop.restart();
	await desktop.state((state) => state.ready);
	assert.equal(desktop.proxies.length, before + 1);
	assert.deepEqual(desktop.proxies.at(-1), { mode: "direct" });
});

test("诊断信息与导出文件只含版本、平台、代理与配置摘要和日志，不含会话正文与密钥", { timeout: 60000 }, async (t) => {
	const apiKey = "test-key-do-not-leak-7f3c";
	const { root, fixture, desktop, api, id } = await setup(t, { apiKey });
	await api.saveMcpServer({
		name: "remote-search",
		transport: "http",
		url: "https://mcp.example.com/secret/path?token=mcp-token-do-not-leak",
		headers: { authorization: "Bearer header-secret-do-not-leak" },
	});
	await api.saveProxy("manual", "http://127.0.0.1:7890");
	const { requestId } = await api.submit(id, "诊断用例的特征原文");
	await desktop.event((event) => event.requestId === requestId && event.type === "terminal");

	const info = await api.diagnostics();
	// 测试在 Node 中运行，没有 Electron 与 Chromium 版本；正式应用的这两项由 Windows 验收核对。
	for (const key of ["version", "channel", "platform", "arch", "node", "pi", "logDirectory", "text"])
		assert.equal(typeof info[key], "string", key);
	assert.equal(info.logDirectory, join(root, "profile", "logs"));
	assert.deepEqual(info.proxy, { mode: "manual", url: "http://127.0.0.1:7890" });
	assert.match(info.text, /网络代理：手动（http:\/\/127\.0\.0\.1:7890）/);
	assert.match(info.text, new RegExp(`回环夹具（当前）：主机 ${new URL(fixture.baseUrl).host}，模型 local-test`));
	assert.match(info.text, /API Key 已设置/);
	assert.match(info.text, /remote-search：HTTP mcp\.example\.com/);
	const secrets = /test-key-do-not-leak|mcp-token-do-not-leak|header-secret-do-not-leak|\/compatible\/v1|\/secret\/path/;
	assert.doesNotMatch(info.text, secrets);

	await api.openLogFolder();
	assert.deepEqual(desktop.openedPaths, [info.logDirectory]);

	const target = join(root, "诊断.txt");
	desktop.save(target);
	assert.equal(await api.exportDiagnostics(), target);
	const exported = await readFile(target, "utf8");
	assert.match(exported, /^Flower Desktop 诊断信息/);
	assert.match(exported, /===== 运行日志 flower-desktop\.log =====\n\{"t":/);
	assert.match(exported, /"c":"model-attempt"/);
	assert.doesNotMatch(exported, secrets);
	assert.doesNotMatch(exported, /诊断用例的特征原文|重试后的回复/);
	await assert.rejects(api.exportDiagnostics(), /目标文件已存在/);
	desktop.save(undefined);
	assert.equal(await api.exportDiagnostics(), false);
});

test("自动压缩设置：关闭时上下文已满不压缩并标记，开启 50% 阈值后重试即压缩，设置重启后保留", {
	timeout: 120000,
}, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-reliability-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	let summaries = 0;
	const fixture = await startMockModel({
		attachmentReply(messages) {
			const system = messages.find(({ role }) => role === "system")?.content;
			if (typeof system === "string" && system.includes("生成 Flower 会话检查点")) {
				summaries++;
				return { text: "检查点：前面各轮都是填充记录。" };
			}
			return { text: "已记录。" };
		},
	});
	const desktop = await launchDesktop(root);
	t.after(async () => {
		await desktop.close();
		await fixture.close();
		await rm(root, { recursive: true, force: true });
	});
	const { api } = desktop;
	await desktop.state((state) => state.ready);
	assert.deepEqual((await api.state()).compaction, { auto: true, threshold: 80 });
	await api.saveModel({
		serviceId: "",
		name: "回环夹具",
		baseUrl: fixture.baseUrl,
		modelId: "local-test",
		apiKey: "",
		capability: { mode: "none", contextWindow: "16384", levels: [] },
	});
	desktop.choose(workspace);
	const id = await api.chooseWorkspace();
	await assert.rejects(api.saveCompaction(true, 45), /50%～90%/);
	await assert.rejects(api.saveCompaction(true, 72.5), /50%～90%/);
	await assert.rejects(api.saveCompaction("off", 80), /无效的自动压缩设置/);
	// 先发一轮让草稿会话落盘，重启后仍可在同一会话继续。
	const first = await api.submit(id, "开始记录");
	assert.equal(
		(await desktop.event((event) => event.requestId === first.requestId && event.type === "terminal")).status,
		"succeeded",
	);
	await api.saveCompaction(false, 80);
	// 重启后由初始化帧下发设置；之后开启时由运行中的设置帧下发，两条路径都覆盖。
	await desktop.restart();
	await desktop.state((state) => state.ready);
	assert.deepEqual((await api.state()).compaction, { auto: false, threshold: 80 });

	let failed;
	for (let turn = 1; turn <= 20 && !failed; turn++) {
		const { requestId } = await api.submit(id, `${turn} ${"old_record ".repeat(250)}`);
		const terminal = await desktop.event((event) => event.requestId === requestId && event.type === "terminal");
		if (terminal.status === "failed") failed = terminal;
		else assert.equal(terminal.status, "succeeded", terminal.failure?.message);
	}
	assert(failed, "关闭自动压缩后应在上下文满时失败");
	assert.equal(failed.failure.message, "上下文已满。自动压缩已关闭，请先压缩上下文后再重试。");
	assert.equal(failed.contextFull, true);
	assert.equal(summaries, 0);
	const row = (await api.history(id)).find(({ requestId }) => requestId === failed.requestId);
	assert.equal(row.contextFull, true);

	await api.saveCompaction(true, 50);
	assert.deepEqual((await api.state()).compaction, { auto: true, threshold: 50 });
	const { record: retried } = await api.retryRequest(id, failed.requestId);
	const terminal = await desktop.event((event) => event.requestId === retried.requestId && event.type === "terminal");
	assert.equal(terminal.status, "succeeded", terminal.failure?.message);
	assert(summaries > 0, "开启后应先压缩再发送");

	await desktop.restart();
	await desktop.state((state) => state.ready);
	assert.deepEqual((await api.state()).compaction, { auto: true, threshold: 50 });
	const stored = JSON.parse(await readFile(join(root, "profile", "local-workbench", "workbench.json"), "utf8"));
	assert.deepEqual(stored.compaction, { auto: true, threshold: 50 });
});

test("白屏能从运行日志查原因：显卡进程崩溃、页面打不开、预加载出错与卡死各记一行", { timeout: 60000 }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-blank-"));
	const desktop = await launchDesktop(root, { safeStorage });
	t.after(async () => {
		await desktop.close();
		await rm(root, { recursive: true, force: true });
	});
	const { app, window } = desktop;
	const gone = (details) => app.emit("child-process-gone", {}, details);
	gone({ type: "GPU", name: "GPU", reason: "crashed", exitCode: -1073741819 });
	gone({ type: "GPU", name: "GPU", reason: "launch-failed", exitCode: 18, systemErrorCode: 5 });
	// 正常退出与 Flower 自己派生的进程不记。
	gone({ type: "Utility", name: "Audio Service", reason: "clean-exit", exitCode: 0 });
	gone({ type: "Utility", serviceName: "node.mojom.NodeService", reason: "killed", exitCode: 1 });
	const { webContents } = window;
	const url = "file:///C:/secret-folder/index.html";
	webContents.emit("did-fail-load", {}, -6, "ERR_FILE_NOT_FOUND", url, true);
	// 被新的加载取代与子框架的失败不记。
	webContents.emit("did-fail-load", {}, -3, "ERR_ABORTED", url, true);
	webContents.emit("did-fail-load", {}, -6, "ERR_FILE_NOT_FOUND", url, false);
	webContents.emit("preload-error", {}, "C:/secret-folder/preload.cjs", new Error("flower is not defined"));
	// 没有卡住过时的 responsive 不记。
	webContents.emit("responsive");
	webContents.emit("unresponsive");
	webContents.emit("responsive");

	const categories = ["process-gone", "page-failed", "preload-failed", "page-unresponsive", "page-responsive"];
	const deadline = Date.now() + 5000;
	let log = await logLines(root);
	while (!log.lines.some(({ c }) => c === "page-responsive")) {
		assert(Date.now() < deadline, "运行日志缺少页面恢复记录");
		await delay(20);
		log = await logLines(root);
	}
	const lines = log.lines.filter(({ c }) => categories.includes(c));
	assert(Number.isFinite(lines.at(-1).durationMs));
	assert.deepEqual(
		lines.map(({ t: _time, p: _process, durationMs: _duration, where: _where, ...line }) => line),
		[
			{ c: "process-gone", kind: "GPU", message: "GPU", reason: "crashed", exitCode: -1073741819 },
			{ c: "process-gone", kind: "GPU", message: "GPU", reason: "launch-failed", exitCode: 18, code: 5 },
			{ c: "page-failed", window: "main", code: -6, message: "ERR_FILE_NOT_FOUND" },
			{ c: "preload-failed", window: "main", message: "flower is not defined" },
			{ c: "page-unresponsive", window: "main" },
			{ c: "page-responsive", window: "main" },
		],
	);
	assert.doesNotMatch(log.text, /secret-folder/);
});
