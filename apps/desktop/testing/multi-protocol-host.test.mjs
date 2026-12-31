import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";
import { startMockProtocols } from "./mock-protocols.mjs";

const safeStorage = {
	isEncryptionAvailable: () => true,
	encryptString: (value) => Buffer.from(`测试保护:${value}`),
	decryptString: (value) => value.toString().slice("测试保护:".length),
};

test("真实 Main：旧服务仍为 Chat Completions；Anthropic 读取列表、工具回合与标题，换到 Gemini 继续并压缩，重启后接口不变", {
	timeout: 60_000,
}, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-multi-protocol-host-"));
	const dir = join(root, "工作区");
	const profile = join(root, "profile", "local-workbench");
	const modelFile = join(profile, "model.json");
	await mkdir(dir);
	await mkdir(profile, { recursive: true });
	await writeFile(join(dir, "a.txt"), "你好，多协议。\n");
	const legacy = await startMockModel();
	t.after(() => legacy.close());
	const mock = await startMockProtocols({
		apiKey: "k-1",
		models: { anthropic: ["claude-sonnet-5-5", "claude-haiku-5"], gemini: ["gemini-2.5-pro"], openai: ["gpt-5.2"] },
		reply: ({ api, round }) =>
			api === "anthropic" && round === 0
				? { thinking: "先读文件。", text: "我来读取。", toolCall: { name: "read_text_file", arguments: { path: "a.txt" } } }
				: { text: api === "anthropic" ? "文件里写着你好。" : "继续完成。" },
	});
	t.after(() => mock.close());
	// 0.1.11 写下的服务没有 api 字段。
	await writeFile(
		modelFile,
		JSON.stringify({
			version: 2,
			activeId: "legacy",
			services: [
				{
					id: "legacy",
					name: "旧服务",
					baseUrl: legacy.baseUrl,
					modelId: legacy.modelId,
					models: [{ id: legacy.modelId, mode: "auto", effort: "default" }],
				},
			],
		}),
	);
	const desktop = await launchDesktop(root, { safeStorage });
	t.after(async () => {
		await desktop.close();
		// 收尾时会话摘要可能还在写入目录，删除遇到 ENOTEMPTY 时重试。
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	});
	const { api } = desktop;
	const terminal = (requestId) => desktop.event((event) => event.requestId === requestId && event.type === "terminal");
	let state = await desktop.state(({ ready }) => ready);
	assert.equal(state.modelSettings.api, "openai-completions");
	desktop.choose(dir);
	const first = await api.chooseWorkspace();
	const old = await api.submit(first, "旧服务还能用吗", true);
	assert.equal((await terminal(old.requestId)).status, "succeeded");
	assert.ok(legacy.observations.model.length >= 1, "旧服务按 Chat Completions 应答");

	// 新建 Anthropic 服务商并读取模型列表。
	await api.saveModel({
		serviceId: "",
		name: "Claude 网关",
		api: "anthropic-messages",
		baseUrl: mock.baseUrls.anthropic,
		modelId: "claude-sonnet-5-5",
		apiKey: "k-1",
	});
	state = await api.state();
	const claude = state.modelSettings;
	assert.deepEqual([claude.name, claude.api], ["Claude 网关", "anthropic-messages"]);
	assert.deepEqual(await api.listModels(claude.id, state.modelRevision), ["claude-sonnet-5-5", "claude-haiku-5"]);
	const saved = JSON.parse(await readFile(modelFile, "utf8"));
	assert.deepEqual(
		saved.services.map(({ name, api }) => [name, api]),
		[
			["旧服务", undefined],
			["Claude 网关", "anthropic-messages"],
		],
	);

	// 新会话：工具回合经 worker 读文件，自动标题也走 Anthropic。
	desktop.choose(dir);
	const session = await api.chooseWorkspace();
	const turn = await api.submit(session, "读一下 a.txt", true);
	assert.equal((await terminal(turn.requestId)).status, "succeeded");
	let history = await api.history(session);
	assert.equal(history.at(-1).text, "我来读取。\n\n文件里写着你好。");
	const [call, answer] = mock.observations.requests.filter((request) => request.api === "anthropic");
	assert.equal(call.body.max_tokens, 128000);
	assert.match(JSON.stringify(answer.body), /你好，多协议。/);
	await desktop.state(() => mock.observations.titles.some((title) => title.api === "anthropic"));
	assert.equal(mock.observations.titles[0].headers["x-api-key"], "k-1");

	// 换到 Gemini 服务商继续同一会话：带上工具结果，不回放 Anthropic 的签名。
	await api.saveModel({
		serviceId: "",
		name: "Gemini",
		api: "google-generative-ai",
		baseUrl: mock.baseUrls.gemini,
		modelId: "gemini-2.5-pro",
		apiKey: "k-1",
	});
	const next = await api.submit(session, "继续");
	assert.equal((await terminal(next.requestId)).status, "succeeded");
	const gemini = mock.observations.requests.filter((request) => request.api === "gemini");
	const body = JSON.stringify(gemini.at(-1).body);
	assert.match(body, /你好，多协议。/);
	assert.doesNotMatch(body, /sig-anthropic-mock/);

	// 手动压缩的摘要请求不带档位：gemini-2.5-pro 不能关闭思考，用最低档。
	assert.equal(await api.compactContext(session), true);
	const summary = mock.observations.requests.filter((request) => request.api === "gemini").at(-1);
	assert.equal(summary.body.generationConfig.thinkingConfig.thinkingBudget, 128);
	history = await api.history(session);
	assert.equal(history.at(-1).compactedAfter, true);

	await desktop.restart();
	state = await desktop.state(({ ready }) => ready);
	assert.deepEqual(
		state.modelServices.map(({ name, api }) => [name, api]),
		[
			["旧服务", "openai-completions"],
			["Claude 网关", "anthropic-messages"],
			["Gemini", "google-generative-ai"],
		],
	);
	assert.equal(state.modelSettings.name, "Gemini");
});
