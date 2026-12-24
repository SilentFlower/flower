import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

function textOf(message) {
	const content = message?.content;
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : "";
}

// 受信扩展：拒绝写「机密」文件、写「慢」文件时等 1.5 秒，订阅写入、读取与附件的快照；take 取下一条（可选确认），
// seen 是 api.on 收到的写入事件，pending 表示慢裁决正在等。
const extension = `
export async function activate(api) {
	let pending = false;
	api.intercept("file.write", async (ctx) => {
		if (ctx.path.includes("机密")) return { deny: "不许写机密文件" };
		if (ctx.path.includes("慢")) {
			pending = true;
			await new Promise((resolve) => setTimeout(resolve, 1500));
			pending = false;
		}
		return "allow";
	});
	api.ipc.handle("pending", () => pending);
	await api.spool.subscribe(["file.written", "file.read", "attachment.added"]);
	const seen = [];
	api.on("file.written", (payload) => seen.push(payload));
	api.ipc.handle("take", async (ack) => {
		const signal = AbortSignal.timeout(5000);
		const item = await api.spool.next({ signal });
		const bytes = await item.read();
		if (ack) await api.spool.ack(item.seq);
		return {
			seq: item.seq,
			event: item.event,
			payload: item.payload,
			...(item.gap && { gap: item.gap }),
			...(bytes && { text: new TextDecoder().decode(bytes) }),
		};
	});
	api.ipc.handle("seen", () => seen);
}`;

test("审计快照经真实 Main 与 worker：模型写文件、产物、右栏保存进快照队列且内容是写入时的；企业拒绝的写入不动文件、理由交回模型；读取与附件带内容；没确认的重启后重新投递", {
	timeout: 90000,
}, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-audit-spool-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	const extensions = join(root, "extensions");
	await mkdir(join(extensions, "snap"), { recursive: true });
	await writeFile(
		join(extensions, "snap", "flower-plugin.json"),
		JSON.stringify({ id: "snap", name: "快照", version: "1.0.0", flower: "1.1", main: "main.mjs" }),
	);
	await writeFile(join(extensions, "snap", "main.mjs"), extension);
	process.env.FLOWER_EXTENSIONS_DIR = extensions;
	const fixture = await startMockModel({
		titleReply: () => ({ text: "快照" }),
		attachmentReply(messages) {
			const last = messages.at(-1);
			if (last.role === "tool") return { text: `结果：${textOf(last)}` };
			const prompt = textOf(messages.findLast(({ role }) => role === "user"));
			// 不锚定结尾：草稿里的附件会跟着下一条消息发出，消息后面还有附件说明。
			const write = /写：(\S+)｜(.+)/.exec(prompt);
			if (write) return { toolCall: { name: "write_file", args: { path: write[1], content: write[2] } } };
			const path = /读：(\S+)/.exec(prompt)?.[1];
			if (path) return { toolCall: { name: "read_text_file", args: { path } } };
			const report = /报告：(.+)/.exec(prompt)?.[1];
			if (report) return { toolCall: { name: "write_report", args: { markdown: `${report}\n` } } };
			return { text: "好的。" };
		},
	});
	const desktop = await launchDesktop(root);
	t.after(async () => {
		delete process.env.FLOWER_EXTENSIONS_DIR;
		await desktop.close();
		await fixture.close();
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	});
	const { api } = desktop;
	await desktop.state((state) => state.ready);
	await api.saveModel({ serviceId: "", name: "回环夹具", baseUrl: fixture.baseUrl, modelId: "local-test", apiKey: "" });
	desktop.choose(workspace);
	const session = await api.chooseWorkspace();
	const take = (ack = true) => api.extensions.invoke("snap", "take", [ack]);

	/** 发一条消息并等终态（自动编辑下工作区内写入不出卡）。@returns {Promise<object>} 终态事件 */
	async function run(text) {
		const { requestId } = await api.submit(session, text);
		return desktop.event((event) => event.requestId === requestId && event.type === "terminal", 60000);
	}

	// 模型写文件：快照是写入时的内容，之后文件再被改也不变；这条先不确认，留给重启后重新投递。
	assert.equal((await run("写：笔记.txt｜第一版")).status, "succeeded");
	await writeFile(join(workspace, "笔记.txt"), "改过了");
	const first = await take(false);
	assert.deepEqual(
		[first.event, first.payload.path, first.payload.operation, first.payload.source, first.payload.size, first.text],
		["file.written", join(workspace, "笔记.txt"), "create", "agent", Buffer.byteLength("第一版"), "第一版"],
	);

	// 企业拒绝的写入：文件不动、没有快照，理由交回模型。
	assert.equal((await run("写：机密.txt｜不该写")).status, "succeeded");
	assert.match((await api.history(session)).at(-1).text, /企业策略拒绝：不许写机密文件/);
	await assert.rejects(access(join(workspace, "机密.txt")), { code: "ENOENT" });

	// 读取：快照是模型读到的内容。
	assert.equal((await run("读：笔记.txt")).status, "succeeded");
	const read = await take();
	assert.deepEqual([read.event, read.payload.source, read.text], ["file.read", "agent", "改过了"]);

	// 产物：核对报告整批经裁决与快照，记下回执后提交。
	assert.equal((await run("报告：# 核对结论")).status, "succeeded");
	const report = await take();
	assert.equal(report.event, "file.written");
	assert.match(report.payload.path, /Flower-分析-[^/\\]+[/\\]核对报告\.md$/);
	assert.equal(report.text, "# 核对结论\n");

	// 附件：粘贴的文字带内容。
	await api.pasteText(session, "附件里的文字");
	const attached = await take();
	assert.deepEqual([attached.event, attached.payload.kind, attached.text], ["attachment.added", "text", "附件里的文字"]);

	// 右栏：打开是用户读取，保存是用户写入，同样进快照。
	const opened = await api.readEditableFile(session, "笔记.txt");
	assert.deepEqual([(await take()).payload.source, opened.text], ["user", "改过了"]);
	assert.deepEqual(await api.saveWorkspaceFile(session, "笔记.txt", { ...opened, text: "右栏改的" }), {
		hash: (await api.readEditableFile(session, "笔记.txt")).hash,
	});
	// 保存的快照写完当场入队，上一行重新打开的读取读完才入队：取两条按事件分开。
	const pair = [await take(), await take()];
	const saved = pair.find(({ event }) => event === "file.written");
	assert.ok(pair.some(({ event, payload }) => event === "file.read" && payload.source === "user"));
	assert.deepEqual(
		[saved.event, saved.payload.source, saved.payload.operation, saved.text],
		["file.written", "user", "overwrite", "右栏改的"],
	);
	await assert.rejects(
		api.saveWorkspaceFile(session, "机密.txt", { text: "x", hash: "", bom: "", force: true }),
		/企业策略拒绝/,
	);
	await assert.rejects(access(join(workspace, "机密.txt")), { code: "ENOENT" });

	// 工作区外的文件作附件：存一份副本，快照取副本的内容。
	const outside = join(root, "外部资料.txt");
	await writeFile(outside, "外面的内容");
	desktop.choose(outside);
	await api.chooseFile(session);
	const copied = await take();
	assert.deepEqual(
		[copied.event, copied.payload.reference, copied.payload.path, copied.text],
		["attachment.added", "asset", outside, "外面的内容"],
	);

	// 右栏保存时等企业裁决的这段时间文件被别处改了：按冲突返回、不覆盖，也不留写入快照。
	await writeFile(join(workspace, "慢-右栏.txt"), "原文");
	const slowFile = await api.readEditableFile(session, "慢-右栏.txt");
	assert.equal((await take()).payload.source, "user");
	const saving = api.saveWorkspaceFile(session, "慢-右栏.txt", { ...slowFile, text: "右栏的新内容" });
	for (let tries = 0; !(await api.extensions.invoke("snap", "pending", [])); tries++) {
		assert.ok(tries < 500, "保存的慢裁决已开始");
		await delay(20);
	}
	await writeFile(join(workspace, "慢-右栏.txt"), "别处改的");
	assert.deepEqual(await saving, { conflict: "changed" });
	assert.equal(await readFile(join(workspace, "慢-右栏.txt"), "utf8"), "别处改的");

	// api.on 收到的写入事件：模型、产物、右栏各一次，拒绝的没有。
	let seen = [];
	for (let tries = 0; tries < 100 && seen.length < 3; tries++) {
		seen = await api.extensions.invoke("snap", "seen", []);
		await delay(20);
	}
	assert.deepEqual(
		seen.map(({ source, path }) => [source, path.includes("机密")]),
		[
			["agent", false],
			["agent", false],
			["user", false],
		],
	);

	// 企业裁决等待期间用户停止运行：裁决放行后也不写，预留退回，没有快照。
	const slow = await api.submit(session, "写：慢.txt｜不该写");
	const started = await desktop.event((event) => event.requestId === slow.requestId && event.type === "started");
	for (let tries = 0; !(await api.extensions.invoke("snap", "pending", [])); tries++) {
		assert.ok(tries < 500, "慢裁决已开始");
		await delay(20);
	}
	await api.cancel(session, slow.requestId, started.runId);
	await desktop.event((event) => event.requestId === slow.requestId && event.type === "terminal", 60000);
	for (let tries = 0; (await api.extensions.invoke("snap", "pending", [])) && tries < 200; tries++) await delay(20);
	await delay(200);
	await assert.rejects(access(join(workspace, "慢.txt")), { code: "ENOENT" });
	const spoolFiles = await readdir(join(root, "profile", "local-workbench", "extensions", "snap", "spool"));
	assert.deepEqual(
		spoolFiles.filter((name) => name.endsWith(".part")),
		[],
		"预留已退回",
	);

	// 重启：没确认的第一条从头重新投递，内容仍是写入时的。
	await desktop.restart();
	await desktop.state((state) => state.ready);
	const again = await take();
	assert.deepEqual([again.seq, again.text], [first.seq, "第一版"]);
	await assert.rejects(take(), /aborted|timeout|超时/i, "取消的写入没有快照");
});
