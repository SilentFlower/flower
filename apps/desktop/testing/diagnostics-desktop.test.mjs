import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openDiagnostics } from "../scripts/open-diagnostics.mjs";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

const safeStorage = {
	isEncryptionAvailable: () => true,
	getSelectedStorageBackend: () => "dpapi",
	encryptString: (text) => Buffer.from(text, "utf8").map((byte) => byte ^ 0x5a),
	decryptString: (buffer) => Buffer.from(buffer.map((byte) => byte ^ 0x5a)).toString("utf8"),
};
const apiKey = "test-key-do-not-leak-7f3c";

async function setup(t) {
	const root = await mkdtemp(join(tmpdir(), "flower-diagnostics-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	const answers = [];
	const fixture = await startMockModel({ apiKey, attachmentReply: () => ({ text: answers.shift() ?? "好了。" }) });
	const desktop = await launchDesktop(root, { safeStorage });
	t.after(async () => {
		await desktop.close();
		await fixture.close();
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	});
	const { api } = desktop;
	await desktop.state((state) => state.ready);
	await api.saveModel({
		serviceId: "",
		name: "回环夹具",
		baseUrl: fixture.baseUrl,
		modelId: "local-test",
		apiKey,
		capability: { mode: "none", contextWindow: "65536", levels: [] },
	});
	desktop.choose(workspace);
	const id = await api.chooseWorkspace();
	const ask = async (text) => {
		const { requestId } = await api.submit(id, text);
		const { status } = await desktop.event((event) => event.requestId === requestId && event.type === "terminal", 30000);
		return { requestId, status };
	};
	return { root, fixture, desktop, api, id, ask, answers };
}

test("选一条对话导出：包里能看出哪一轮说完就停、哪一轮模型报错，日志对得到对话与轮次；密钥与没勾选的附件不在包里", {
	timeout: 90_000,
}, async (t) => {
	const { root, fixture, desktop, api, id, ask, answers } = await setup(t);
	await api.saveMcpServer({
		name: "remote-search",
		transport: "http",
		url: "https://mcp.example.com/mcp",
		headers: { "x-team": "team-header-do-not-leak" },
	});
	await api.pasteText(id, "附件正文-哨兵");
	answers.push(`我去查一下日志。顺便说一句，Key 是 ${apiKey}，头是 team-header-do-not-leak。\n稍等，我这就去看日志。`);
	const first = await ask("帮我看看为什么启动不了");
	assert.equal(first.status, "succeeded");
	fixture.faults.push({ status: 401 });
	const second = await ask("继续");
	assert.equal(second.status, "failed");

	const sessions = await api.diagnosticSessions();
	assert.equal(sessions[0].id, id);
	assert.equal(sessions[0].failed, true);
	const contents = await api.diagnosticContents([id]);
	assert.equal(contents.turns, 2);
	assert.equal(contents.attachments.length, 1);

	const pack = await api.prepareDiagnosticPack({ sessions: [id], note: "说到一半停了" });
	assert.deepEqual(pack.omitted, []);
	await api.openDiagnosticPack(pack.id);
	const folder = desktop.openedPaths.at(-1);
	const target = join(root, "诊断.zip");
	desktop.save(target);
	assert.equal(await api.saveDiagnosticPack(pack.id), target);
	const { findings, manifest } = await openDiagnostics(target, join(root, "展开"));
	assert.equal(manifest.note, "说到一半停了");
	assert.match(findings[0], /第 1 轮：模型说完接下来要做的事就停了/);
	assert(findings.some((line) => /第 2 轮：失败/.test(line)));

	const read = (name) => readFile(join(root, "展开", name), "utf8");
	const timeline = await read("时间线.md");
	assert.match(
		timeline,
		/当时的配置：版本 test，回环夹具 \/ local-test（openai-completions），思考 off，权限 自动编辑，工具 [1-9]\d* 个/,
	);
	assert.match(timeline, /回复请求失败（[^）]*HTTP 401/);
	const lines = (await read("日志/所选对话.log"))
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	const failed = lines.find(({ c }) => c === "model-failed");
	assert.deepEqual([failed.session, failed.request], [id, second.requestId]);
	assert.equal(lines.find(({ c, request }) => c === "model-attempt" && request === first.requestId).stop, "stop");
	for (const name of manifest.sessions
		.flatMap(({ file, calls }) => [file, calls])
		.concat("说明.md", "日志/flower-desktop.log", "诊断信息.txt"))
		assert.doesNotMatch(await read(name), /do-not-leak|附件正文-哨兵/, name);
	assert.deepEqual((await readdir(join(root, "展开"))).includes("附件"), false);

	// 关掉弹窗后准备好的文件夹就清掉，不留对话内容。
	await api.discardDiagnosticPack();
	await assert.rejects(readdir(folder), { code: "ENOENT" });
	await assert.rejects(api.saveDiagnosticPack(pack.id), /重新准备/);
	await assert.rejects(
		api.prepareDiagnosticPack({ sessions: [id, "11111111-1111-4111-8111-111111111111"] }),
		/已经不在了/,
	);
	await assert.rejects(api.prepareDiagnosticPack({ sessions: Array(21).fill(id) }), /最多带 20 条/);
	// 两条一起：编号按选的次序，同一条选两遍只带一份。
	const other = await api.newSession(id);
	const { requestId } = await api.submit(other, "另一件事");
	await desktop.event((event) => event.requestId === requestId && event.type === "terminal", 30000);
	assert.equal((await api.diagnosticContents([id, other])).turns, 3);
	const both = await api.prepareDiagnosticPack({ sessions: [other, id, other] });
	assert.deepEqual(
		both.files.flatMap(({ name }) => /^对话\/(\d\d-[^.]+)\.json$/.exec(name)?.[1] ?? []),
		["01-对话", "02-对话"],
	);
	await api.manageSidebar("session", other, "delete");
	// 不带对话：只有日志与配置。
	const bare = await api.prepareDiagnosticPack({});
	assert(!bare.files.some(({ name }) => name.startsWith("对话/")));

	// 删除对话时调用记录一起删。
	const traces = join(root, "profile", "local-workbench", "sessions", "trace");
	assert.deepEqual(await readdir(traces), [`${id}.jsonl`]);
	await api.manageSidebar("session", id, "delete");
	assert.deepEqual(await readdir(traces), []);
});

test("检查结果：模型能连上、列表里没有所选模型、连不上各给出原因；没启用的写明没启用，一项出错不影响其他", {
	timeout: 60_000,
}, async (t) => {
	const { fixture, api } = await setup(t);
	const byId = async () => Object.fromEntries((await api.diagnosticChecks()).map((entry) => [entry.id, entry]));
	const first = await byId();
	assert.equal(first.model.state, "ok", first.model.detail);
	assert.deepEqual([first.mcp.state, first.official.state], ["off", "off"]);
	assert.match(first.mcp.detail, /没有启用/);
	await fixture.close();
	const second = await byId();
	assert.equal(second.model.state, "error");
	assert.match(second.model.detail, /回环夹具：无法连接/);
	assert.equal(second.mcp.state, "off");
});

test("对话很多时从旧对话打开：列表最多 200 条，但一定包含它", { timeout: 60_000 }, async (t) => {
	const { root, desktop, id, ask } = await setup(t);
	assert.equal((await ask("旧问题")).status, "succeeded");
	await desktop.close();
	// 另拷一份资料再启动：原来那份关掉后可能还有迟到的写入，会盖掉这里改的。
	const many = join(root, "很多对话");
	await cp(join(root, "profile"), join(many, "profile"), { recursive: true });
	const path = join(many, "profile", "local-workbench", "workbench.json");
	const saved = JSON.parse(await readFile(path, "utf8"));
	const old = saved.sessions.find((entry) => entry.id === id);
	const later = Date.now() + 60_000;
	for (let index = 0; index < 205; index++)
		saved.sessions.push({
			...old,
			id: randomUUID(),
			title: `后来的 ${index}`,
			createdAt: later + index,
			activeAt: later + index,
		});
	await writeFile(path, JSON.stringify(saved));
	const reopened = await launchDesktop(many, { safeStorage });
	t.after(() => reopened.close());
	await reopened.state((state) => state.ready);
	const { api } = reopened;
	const listed = await api.diagnosticSessions();
	assert.deepEqual([listed.length, listed.some((entry) => entry.id === id)], [200, false]);
	const wanted = await api.diagnosticSessions(id);
	assert.deepEqual([wanted.length, wanted.at(-1).id], [201, id]);
});
