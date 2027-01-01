import type { AgentTool, StreamFn } from "@earendil-works/pi-agent-core";
import { type Api, type AssistantMessage, createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
	CONTEXT_FULL_MESSAGE,
	type CompactionPolicy,
	createAgentRuntime,
	type RuntimeEvent,
	type SessionGrant,
	type SessionScope,
	type SessionSnapshot,
	type SessionStore,
} from "@flower-ai/agent-runtime";
import { describe, expect, it, vi } from "vitest";

const model: Model<Api> = {
	id: "controlled",
	provider: "controlled",
	api: "openai-completions",
	name: "controlled",
	baseUrl: "http://127.0.0.1",
	contextWindow: 2048,
	maxTokens: 512,
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const subject = { kind: "service", id: "enterprise" } as const;
const session = "long-session";
const padding = "old_record ".repeat(156);
const fact = "报价 537（报价.pdf 第 2 页），预算 500（预算.xlsx 明细!B7），差额 37。";

function response(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
	errorMessage?: string,
) {
	const result: AssistantMessage = {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		timestamp: Date.now(),
		content,
		stopReason,
		errorMessage,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
	const output = createAssistantMessageEventStream();
	if (stopReason === "error" || stopReason === "aborted")
		output.push({ type: "error", reason: stopReason, error: result });
	else {
		output.push({ type: "start", partial: { ...result, content: [] } });
		output.push({ type: "done", reason: stopReason, message: result });
	}
	output.end(result);
	return output;
}

function memory(): SessionStore {
	const records = new Map<string, SessionSnapshot>();
	const key = ({ host, subject, sessionId }: SessionScope) =>
		JSON.stringify([host, subject.kind, subject.id, sessionId]);
	return {
		async load(scope) {
			return structuredClone(records.get(key(scope)));
		},
		async save(scope, snapshot) {
			records.set(key(scope), structuredClone(snapshot));
		},
	};
}

function fixture(
	store: SessionStore,
	streamFn: StreamFn,
	tools: AgentTool[] = [],
	overrides: Partial<
		Pick<
			Extract<SessionGrant, { model: unknown }>,
			"model" | "readAttachments" | "describeTool" | "describeFailure" | "compaction"
		>
	> = {},
) {
	const events: RuntimeEvent[] = [];
	const terminal = new Map<string, (event: RuntimeEvent) => void>();
	const runtime = createAgentRuntime({
		host: "enterprise-node",
		store,
		authorize: ({ subject: owner }) =>
			owner.id === subject.id
				? {
						workspaceId: "workspace-a",
						model,
						tools,
						streamFn,
						readAttachments: async () => [{ type: "text", text: fact }],
						...overrides,
					}
				: undefined,
	});
	const client = runtime.bindSubject(subject, (event) => {
		events.push(event);
		if (event.type === "terminal") terminal.get(event.requestId)?.(event);
	});
	async function result(id: string) {
		return (
			events.find((event) => event.type === "terminal" && event.requestId === id) ??
			new Promise<RuntimeEvent>((resolve) => terminal.set(id, resolve))
		);
	}
	return {
		client,
		runtime,
		events,
		result,
		async submit(input: string) {
			return result((await client.submit(session, input)).requestId);
		},
	};
}

function summary(messages: readonly { role: string; content: unknown }[]): boolean {
	return messages[0]?.role === "system" && JSON.stringify(messages[0].content).includes("生成 Flower 会话检查点");
}

describe("共享运行时长会话", () => {
	it("检查点跨重启复用，完整历史和已发送附件保留，并按当前主体授权", async () => {
		const store = memory();
		const requests: { aggregate: string; summary: boolean; max?: number }[] = [];
		const stream: StreamFn = (_model, { messages }, options) => {
			const aggregate = JSON.stringify(messages);
			requests.push({ aggregate, summary: summary(messages), max: options?.maxTokens });
			return response([{ type: "text", text: summary(messages) || aggregate.includes("报价 537") ? fact : "记录完成。" }]);
		};
		const host = fixture(store, stream);
		const refs = [
			{ id: "asset:pdf", name: "报价.pdf" },
			{ id: "asset:xlsx", name: "预算.xlsx" },
		];
		const initial = await host.client.submit(session, "按附件核对预算", refs);
		expect(await host.result(initial.requestId)).toMatchObject({ status: "succeeded" });
		for (let i = 0; i < 5; i++) expect(await host.submit(`${i} ${padding}`)).toMatchObject({ status: "succeeded" });
		const saved = await host.client.getSession(session);
		expect(saved.contextCheckpoint?.summary).toContain("明细!B7");
		expect(saved.contextCheckpoint?.trigger).toBe("auto");
		expect(saved.requests[0]?.attachments).toEqual(refs);
		const firstPosition = saved.requests[0]?.userMessageIndex;
		if (firstPosition === undefined) throw new Error("缺少归档消息索引");
		expect(saved.messages[firstPosition]).toMatchObject({ role: "user", flowerRequestId: initial.requestId });
		expect(JSON.stringify(saved.messages)).toContain("按附件核对预算");
		expect(requests.some((row) => row.summary && row.max && row.max < model.maxTokens)).toBe(true);
		const count = requests.length;
		const restarted = fixture(store, stream);
		expect(await restarted.client.getContextUsage(session)).toMatchObject({ limit: 2048, estimated: true });
		expect(await restarted.submit("重启后复核差额和出处")).toMatchObject({ status: "succeeded" });
		const resumed = requests.slice(count).filter((record) => !record.summary);
		expect(resumed).toHaveLength(1);
		expect(resumed[0]?.aggregate).toContain("此前会话的检查点");
		expect(resumed[0]?.aggregate).toContain(fact);
		const outsider = restarted.runtime.bindSubject({ kind: "employee", id: "outsider" }, () => {});
		await expect(outsider.getContextUsage(session)).rejects.toMatchObject({ code: "denied" });
	});

	it("8192 窗口可一次接续 16000 次重复的旧记录，分批覆盖原文并保留最近一轮", async () => {
		const store = memory();
		const long = "useful old context ".repeat(16000);
		const read = await response([{ type: "text", text: "已读旧资料" }]).result();
		const recent = await response([{ type: "text", text: "刚确认预算出处" }]).result();
		const scope = { host: "enterprise-node", subject, sessionId: session };
		await store.save(scope, {
			version: 1,
			workspaceId: "workspace-a",
			lastSequence: 0,
			requests: [],
			artifacts: [],
			operations: [],
			messages: [
				{ role: "user", timestamp: 1, content: long },
				read,
				{ role: "user", timestamp: 2, content: "请先保留这一轮" },
				recent,
			],
		});
		const batches: string[] = [];
		const model8192 = { ...model, contextWindow: 8192, maxTokens: 4096 };
		const outgoing: string[] = [];
		const host = fixture(
			store,
			(_model, { messages }, options) => {
				if (summary(messages)) {
					const text = messages.at(-1)?.content;
					if (typeof text !== "string") throw new Error("摘要没有历史片段");
					const fragment = text.split("有序会话记录片段\n")[1];
					if (fragment === undefined) throw new Error("摘要没有批次内容");
					batches.push(fragment);
					const estimated = messages.reduce((total, message) => total + estimateMessageTokens(message) + 6, 0);
					expect(estimated + (options?.maxTokens ?? 0)).toBeLessThan(8192);
					return response([{ type: "text", text: "旧资料已读，目标是比较报价与预算。" }]);
				}
				outgoing.push(JSON.stringify(messages));
				return response([{ type: "text", text: "继续核对。" }]);
			},
			[],
			{ model: model8192 },
		);
		expect(await host.client.getContextUsage(session)).toMatchObject({ limit: 8192, tokens: expect.any(Number) });
		expect(await host.submit("继续")).toMatchObject({ status: "succeeded" });
		expect(batches.length).toBeGreaterThan(1);
		expect(batches.length).toBeLessThanOrEqual(20);
		expect(batches.join("")).toContain(long);
		expect(batches.join("")).toContain("已读旧资料");
		expect(outgoing).toHaveLength(1);
		expect(outgoing[0]).toContain("请先保留这一轮");
		expect(outgoing[0]).toContain("刚确认预算出处");
		expect(outgoing[0]).toContain("此前会话的检查点");
		const archived = await host.client.getSession(session);
		expect(archived.messages[0]).toMatchObject({ role: "user", content: long });
		expect(archived.contextCheckpoint?.through).toBe(2);
	});

	it("摘要失败和取消都保留原检查点及归档，允许后续重试", async () => {
		const store = memory();
		let mode = "ok";
		let go: (() => void) | undefined;
		let onStarted: (() => void) | undefined;
		const stream: StreamFn = async (_model, { messages }, options) => {
			if (!summary(messages) || mode === "ok") return response([{ type: "text", text: fact }]);
			if (mode === "fail") return response([{ type: "text", text: "摘要只有一半" }], "length");
			await new Promise<void>((resolve) => {
				go = resolve;
				options?.signal?.addEventListener("abort", resolve, { once: true });
				onStarted?.();
			});
			return response([], "aborted");
		};
		const host = fixture(store, stream);
		await host.submit(padding);
		await host.submit(padding);
		const before = await host.client.getSession(session);
		mode = "fail";
		expect(await host.submit(padding)).toMatchObject({
			status: "failed",
			failure: { message: expect.stringContaining("摘要未完成") },
		});
		mode = "wait";
		const started = new Promise<void>((resolve) => {
			onStarted = resolve;
		});
		const pending = await host.client.submit(session, padding);
		await started;
		try {
			const running = (await host.client.getSession(session)).requests.find(
				({ requestId }) => requestId === pending.requestId,
			);
			if (!running?.runId) throw new Error("摘要等待期间缺少运行编号");
			await host.client.cancelRunning(session, running.runId);
			expect(await host.result(pending.requestId)).toMatchObject({ status: "cancelled" });
		} finally {
			go?.();
		}
		const after = await host.client.getSession(session);
		expect(after.messages).toEqual(before.messages);
		expect(after.contextCheckpoint).toEqual(before.contextCheckpoint);
		mode = "ok";
		expect(await host.submit(padding)).toMatchObject({ status: "succeeded" });
		expect((await host.client.getSession(session)).contextCheckpoint?.summary).toBe(fact);
	});

	it("同轮大工具结果归纳时保留当前输入，调用和结果同进退", async () => {
		const store = memory();
		const calls: string[] = [];
		let executed = 0;
		const tools = ["read_first", "read_second"].map((name) => ({
			name,
			label: name,
			description: name,
			parameters: { type: "object", properties: {} },
			async execute() {
				executed++;
				return { content: [{ type: "text", text: `${name} ${padding.repeat(3)}` }], details: {} };
			},
		}));
		const host = fixture(
			store,
			(_model, { messages }) => {
				const aggregate = JSON.stringify(messages);
				calls.push(aggregate);
				if (summary(messages)) return response([{ type: "text", text: fact }]);
				if (!aggregate.includes("此前会话的检查点"))
					return response(
						tools.map(({ name }) => ({ type: "toolCall", id: `call_${name}`, name, arguments: {} })),
						"toolUse",
					);
				return response([{ type: "text", text: fact }]);
			},
			tools,
		);
		expect(await host.submit("本轮核对目标")).toMatchObject({ status: "succeeded" });
		expect(executed).toBe(2);
		const resumed = calls.at(-1);
		expect(resumed).toContain("本轮核对目标");
		expect(resumed).not.toContain('"role":"toolResult"');
		const persisted = await host.client.getSession(session);
		expect(persisted.messages.filter(({ role }) => role === "toolResult")).toHaveLength(2);
		expect(persisted.requests[0]?.toolResults).toHaveLength(2);
	});

	it("切换模型使用新窗口，历史图片仍在，当前纯文本模型收到明确的占位说明", async () => {
		const store = memory();
		const attachment = { id: "asset:image", name: "截图.png" };
		const image = { type: "image", mimeType: "image/png", data: "c3ludGhldGlj" } as const;
		const readAttachments = async () => [image];
		const vision = fixture(
			store,
			(_model, { messages }) => {
				expect(JSON.stringify(messages)).toContain(image.data);
				return response([{ type: "text", text: "图片里的信息已整理。" }]);
			},
			[],
			{ model: { ...model, input: ["text", "image"] }, readAttachments },
		);
		const original = await vision.client.submit(session, "看截图", [attachment]);
		expect(await vision.result(original.requestId)).toMatchObject({ status: "succeeded" });
		let calls = 0;
		const text = fixture(
			store,
			(_model, { messages }) => {
				calls++;
				const wire = JSON.stringify(messages);
				expect(wire).not.toContain(image.data);
				expect(wire).toContain("原图仍可在历史中打开");
				return response([{ type: "text", text: "续接成功。" }]);
			},
			[],
			{ model: { ...model, id: "other", contextWindow: 4096 }, readAttachments },
		);
		expect(await text.client.getContextUsage(session)).toMatchObject({ limit: 4096 });
		expect(await text.submit("改用文字模型继续")).toMatchObject({ status: "succeeded" });
		expect(JSON.stringify((await text.client.getSession(session)).messages)).toContain(image.data);
		const rejected = await text.client.submit(session, "重新读取图片", [attachment]);
		expect(await text.result(rejected.requestId)).toMatchObject({ status: "failed", failure: { code: "invalid-input" } });
		expect(calls).toBe(1);
	});

	it("服务报告溢出时只重试当前模型调用，过大的本轮输入保留并给出提示", async () => {
		const store = memory();
		let providerOverflow = 0;
		let calls = 0;
		const host = fixture(store, (_model, { messages }) => {
			calls++;
			const wire = JSON.stringify(messages);
			if (!summary(messages) && wire.includes("服务实际窗口") && !wire.includes("此前会话的检查点")) {
				providerOverflow++;
				return response([], "error", "Request exceeds the context window");
			}
			return response([{ type: "text", text: fact }]);
		});
		await host.submit(padding);
		await host.submit(padding);
		expect(await host.submit("服务实际窗口较小，继续核对")).toMatchObject({ status: "succeeded" });
		expect(providerOverflow).toBe(1);
		const before = calls;
		const tooLarge = "大".repeat(3000);
		expect(await host.submit(tooLarge)).toMatchObject({
			status: "failed",
			failure: { message: expect.stringContaining("减少附件") },
		});
		expect(calls).toBe(before);
		expect((await host.client.getSession(session)).requests.at(-1)?.input).toBe(tooLarge);
	});

	it("宿主失败说明写入请求记录与终态事件，异常、空串与缺省时为默认说明，上下文错误优先", async () => {
		const failing: StreamFn = () => response([], "error", "503 upstream raw text");
		const seen: (string | undefined)[] = [];
		const cases: [((message: AssistantMessage) => string | undefined) | undefined, string][] = [
			[
				(message) => {
					seen.push(message.errorMessage);
					return "模型服务暂不可用，请稍后重试。（HTTP 503）";
				},
				"模型服务暂不可用，请稍后重试。（HTTP 503）",
			],
			[
				() => {
					throw new Error("宿主异常");
				},
				"模型运行失败",
			],
			[() => "  ", "模型运行失败"],
			[undefined, "模型运行失败"],
			[() => `  ${"长".repeat(250)}`, "长".repeat(200)],
		];
		for (const [describeFailure, expected] of cases) {
			const host = fixture(memory(), failing, [], describeFailure ? { describeFailure } : {});
			expect(await host.submit("触发失败")).toMatchObject({
				status: "failed",
				failure: { code: "agent-error", message: expected },
			});
			expect((await host.client.getSession(session)).requests.at(-1)?.failure?.message).toBe(expected);
		}
		expect(seen).toEqual(["503 upstream raw text"]);

		const described = fixture(memory(), () => response([{ type: "text", text: fact }]), [], {
			describeFailure: () => "宿主说明",
		});
		expect(await described.submit("大".repeat(3000))).toMatchObject({
			status: "failed",
			failure: { message: expect.stringContaining("减少附件") },
		});
	});

	it("自动压缩阈值让压缩提前，未设置或超出范围时沿用输入预算触发", async () => {
		const chunk = "old_record ".repeat(40);
		async function firstSummaryTurn(compaction?: CompactionPolicy) {
			let summaries = 0;
			const host = fixture(
				memory(),
				(_model, { messages }) => {
					if (summary(messages)) summaries++;
					return response([{ type: "text", text: summary(messages) ? fact : "记录完成。" }]);
				},
				[],
				compaction ? { compaction } : {},
			);
			for (let turn = 1; turn <= 30; turn++) {
				expect(await host.submit(`${turn} ${chunk}`)).toMatchObject({ status: "succeeded" });
				if (summaries) return turn;
			}
			return Number.POSITIVE_INFINITY;
		}
		const fallback = await firstSummaryTurn();
		expect(fallback).toBeLessThan(30);
		expect(await firstSummaryTurn({ threshold: 0.5 })).toBeLessThan(fallback);
		expect(await firstSummaryTurn({ threshold: 0.95 })).toBe(fallback);
		expect(await firstSummaryTurn({ auto: true, threshold: 0.9 })).toBe(fallback);
	});

	it("占用估算带自动压缩的实际触发线：比例与输入预算取小，关闭时没有", async () => {
		async function line(compaction?: CompactionPolicy) {
			const host = fixture(
				memory(),
				() => response([{ type: "text", text: "好。" }]),
				[],
				compaction ? { compaction } : {},
			);
			await host.submit("你好");
			return (await host.client.getContextUsage(session))?.compactAt;
		}
		// 2048 的窗口留出输出与余量后，输入预算是 1476。
		expect(await line()).toBe(1476);
		expect(await line({ threshold: 0.5 })).toBe(1024);
		expect(await line({ threshold: 0.9 })).toBe(1476);
		expect(await line({ auto: false, threshold: 0.5 })).toBeUndefined();
	});

	it("运行中的占用包含本轮已有的消息，每多一步工具结果就变大，收尾后与会话记录一致", async () => {
		const usage = async () => (await host.client.getContextUsage(session))?.tokens ?? 0;
		const seen: number[] = [];
		const read: AgentTool = {
			name: "read",
			label: "读取",
			description: "读取",
			parameters: { type: "object", properties: {} } as AgentTool["parameters"],
			execute: async () => {
				seen.push(await usage());
				return { content: [{ type: "text", text: "明细 ".repeat(200) }], details: {} };
			},
		};
		let calls = 0;
		const host = fixture(
			memory(),
			() =>
				++calls === 1
					? response([{ type: "text", text: "你好。" }])
					: calls < 5
						? response([{ type: "toolCall", id: `call-${calls}`, name: "read", arguments: {} }], "toolUse")
						: response([{ type: "text", text: "读完了。" }]),
			[read],
			{ model: { ...model, contextWindow: 32_768 } },
		);
		await host.submit("你好");
		const before = await usage();
		expect(await host.submit("读三次")).toMatchObject({ status: "succeeded" });
		expect(seen).toHaveLength(3);
		// 第一步时已带上本轮的问题；之后每一步都带上前一步的结果。
		expect(seen[0]).toBeGreaterThan(before);
		expect((seen[1] ?? 0) - (seen[0] ?? 0)).toBeGreaterThan(200);
		expect((seen[2] ?? 0) - (seen[1] ?? 0)).toBeGreaterThan(200);
		expect(await usage()).toBeGreaterThan(seen[2] ?? 0);
	});

	it("阈值触发但找不到切点时照常发送本来放得下的请求", async () => {
		let calls = 0;
		let summaries = 0;
		const host = fixture(
			memory(),
			(_model, { messages }) => {
				calls++;
				if (summary(messages)) summaries++;
				return response([{ type: "text", text: "记录完成。" }]);
			},
			[],
			{ compaction: { threshold: 0.5 } },
		);
		// 约 1100 token：超过 50% 触发线（1024），仍在输入预算（1476）之内，但留不出摘要的位置。
		expect(await host.submit("old_record ".repeat(350))).toMatchObject({ status: "succeeded" });
		expect([calls, summaries]).toEqual([1, 0]);
	});

	it("关闭自动压缩：超出输入预算以上下文已满失败且不调用模型，服务报告超长时也不压缩", async () => {
		const chunk = "old_record ".repeat(40);
		let calls = 0;
		let summaries = 0;
		const host = fixture(
			memory(),
			(_model, { messages }) => {
				calls++;
				if (summary(messages)) summaries++;
				return response([{ type: "text", text: "记录完成。" }]);
			},
			[],
			{ compaction: { auto: false } },
		);
		let failed: RuntimeEvent | undefined;
		for (let turn = 1; turn <= 30 && !failed; turn++) {
			const before = calls;
			const result = await host.submit(`${turn} ${chunk}`);
			if (result.type === "terminal" && result.status === "failed") {
				failed = result;
				expect(calls).toBe(before);
			}
		}
		expect(failed).toMatchObject({ failure: { message: CONTEXT_FULL_MESSAGE } });
		expect(summaries).toBe(0);

		let overflowCalls = 0;
		const overflow = fixture(
			memory(),
			() => {
				overflowCalls++;
				return response([], "error", "Request exceeds the context window");
			},
			[],
			{ compaction: { auto: false } },
		);
		expect(await overflow.submit("服务端报告超长")).toMatchObject({
			status: "failed",
			failure: { message: CONTEXT_FULL_MESSAGE },
		});
		expect(overflowCalls).toBe(1);
	});

	it("已完成写入后的摘要失败会保留回执，重启追问不自动重做", async () => {
		const store = memory();
		let writes = 0;
		const artifact = "Flower-分析-测试/核对报告.md";
		const tools: AgentTool[] = [
			{
				name: "write_report",
				label: "写报告",
				description: "记录一次写入",
				parameters: { type: "object", properties: {} },
				async execute() {
					writes++;
					return { content: [{ type: "text", text: `${artifact}\n${padding.repeat(4)}` }], details: {} };
				},
			},
		];
		const first = fixture(
			store,
			(_model, { messages }) =>
				summary(messages)
					? response([], "error", "摘要夹具故障")
					: response([{ type: "toolCall", id: "write_once", name: "write_report", arguments: {} }], "toolUse"),
			tools,
		);
		expect(await first.submit("生成核对报告")).toMatchObject({ status: "failed" });
		expect(writes).toBe(1);
		const saved = await first.client.getSession(session);
		expect(saved.messages.at(-1)).toMatchObject({ role: "flowerToolReceipt", requestId: saved.requests[0]?.requestId });
		const restarted = fixture(
			store,
			(_model, { messages }) => {
				const wire = JSON.stringify(messages);
				expect(wire).toContain(artifact);
				expect(wire).toContain("避免直接重复外部写入");
				return response([{ type: "text", text: artifact }]);
			},
			tools,
		);
		expect(await restarted.submit("核对已经写出的报告")).toMatchObject({ status: "succeeded" });
		expect(writes).toBe(1);
	});
});

describe("工具步骤与起止时间", () => {
	function toolRun() {
		const tools = ["read_a", "read_b"].map((name) => ({
			name,
			label: name,
			description: name,
			parameters: { type: "object", properties: {} },
			async execute() {
				if (name === "read_b") throw new Error("读取失败");
				return { content: [{ type: "text", text: `${name} 完成` }], details: {} };
			},
		}));
		let calls = 0;
		const streamFn: StreamFn = () =>
			calls++ === 0
				? response(
						tools.map(({ name }) => ({ type: "toolCall", id: `call_${name}`, name, arguments: { path: `${name}.xlsx` } })),
						"toolUse",
					)
				: response([{ type: "text", text: fact }]);
		return { tools, streamFn };
	}

	it("宿主描述写入步骤目标，异常与超长描述不影响记录，起止时间随事件落盘", async () => {
		const { tools, streamFn } = toolRun();
		const described: unknown[] = [];
		const host = fixture(memory(), streamFn, tools, {
			describeTool(toolName, args) {
				described.push(args);
				if (toolName === "read_b") throw new Error("描述失败");
				return { target: `  ${"长".repeat(1100)}  `, label: `  ${"说".repeat(130)}  ` };
			},
		});
		expect(await host.submit("读取两个工作簿")).toMatchObject({ status: "succeeded" });
		expect(described).toEqual([{ path: "read_a.xlsx" }, { path: "read_b.xlsx" }]);
		const [record] = (await host.client.getSession(session)).requests;
		expect(record?.steps).toHaveLength(2);
		const [first, second] = record?.steps ?? [];
		expect(first).toMatchObject({
			toolCallId: "call_read_a",
			toolName: "read_a",
			target: "长".repeat(1000),
			label: "说".repeat(120),
			textOffset: 0,
			isError: false,
		});
		expect(second).toMatchObject({ toolCallId: "call_read_b", toolName: "read_b", isError: true });
		expect(second).not.toHaveProperty("target");
		expect(second).not.toHaveProperty("label");
		for (const step of record?.steps ?? []) expect(step.endedAt).toBeGreaterThanOrEqual(step.startedAt);
		expect(record?.startedAt).toEqual(expect.any(Number));
		expect(record?.endedAt).toBeGreaterThanOrEqual(record?.startedAt ?? Number.POSITIVE_INFINITY);
		const started = host.events.filter((event) => event.type === "tool_started");
		expect(started.map((event) => "target" in event && event.target)).toEqual(["长".repeat(1000), false]);
		expect(started.map((event) => "label" in event && event.label)).toEqual(["说".repeat(120), false]);
		expect(host.events.every(({ at }) => typeof at === "number")).toBe(true);
		const started_ = host.events.find((event) => event.type === "started");
		const ended = host.events.find((event) => event.type === "terminal");
		expect([started_?.at, ended?.at]).toEqual([record?.startedAt, record?.endedAt]);
	});

	it("宿主未提供描述时仍记录步骤，只是没有目标", async () => {
		const { tools, streamFn } = toolRun();
		const host = fixture(memory(), streamFn, tools);
		expect(await host.submit("读取两个工作簿")).toMatchObject({ status: "succeeded" });
		const [record] = (await host.client.getSession(session)).requests;
		expect(record?.steps?.map(({ toolName, target }) => [toolName, target])).toEqual([
			["read_a", undefined],
			["read_b", undefined],
		]);
	});
});

describe("流式正文存盘", () => {
	/** 逐片输出正文，每片之间让出事件循环；gate 在中途停住，便于核对定时存盘；call 为正文之后接着调用的工具编号。 */
	function chunked(chunks: string[], gate?: Promise<void>, call?: string): StreamFn {
		return () => {
			const output = createAssistantMessageEventStream();
			const reason = call ? "toolUse" : "stop";
			const message: AssistantMessage = {
				role: "assistant",
				api: model.api,
				provider: model.provider,
				model: model.id,
				timestamp: Date.now(),
				content: [
					...(chunks.length ? [{ type: "text" as const, text: chunks.join("") }] : []),
					...(call ? [{ type: "toolCall" as const, id: call, name: "look", arguments: {} }] : []),
				],
				stopReason: reason,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			};
			void (async () => {
				output.push({ type: "start", partial: { ...message, content: [] } });
				for (const delta of chunks) {
					output.push({ type: "text_delta", contentIndex: 0, delta, partial: message });
					await new Promise((resolve) => setImmediate(resolve));
				}
				await gate;
				output.push({ type: "done", reason, message });
				output.end(message);
			})();
			return output;
		};
	}

	it("几条助手消息的正文之间隔一个空行：没有正文的不隔，已经换行的不再加，空片不算开始", async () => {
		const replies = [
			chunked(["先看", "表。"], undefined, "a"),
			chunked([], undefined, "b"),
			chunked(["", "对上", "了。\n"], undefined, "c"),
			chunked(["结论。"]),
		];
		const look = {
			name: "look",
			label: "look",
			description: "look",
			parameters: { type: "object", properties: {} },
			execute: async () => ({ content: [{ type: "text" as const, text: "看到了" }], details: {} }),
		};
		const host = fixture(memory(), (...args) => (replies.shift() ?? chunked([]))(...args), [look]);
		expect(await host.submit("核对")).toMatchObject({ status: "succeeded" });
		const [record] = (await host.client.getSession(session)).requests;
		expect(record?.text).toBe("先看表。\n\n对上了。\n结论。");
		const said = (record?.steps ?? []).map(({ textOffset }) => record?.text.slice(0, textOffset));
		expect(said).toEqual(["先看表。", "先看表。", "先看表。\n\n对上了。\n"]);
		// 观察者按事件拼出来的正文、步骤位置与存盘的一致，空片不发事件。
		const deltas = host.events.flatMap((event) => (event.type === "text_delta" ? [event.delta] : []));
		expect(deltas.join("")).toBe(record?.text);
		expect(deltas).not.toContain("");
		const offsets = host.events.flatMap((event) => (event.type === "tool_started" ? [event.textOffset] : []));
		expect(offsets).toEqual(record?.steps?.map(({ textOffset }) => textOffset));
	});

	/** 记录每次存盘的正文；delay 模拟慢盘。 */
	function recorded(delay = 0) {
		const store = memory();
		const saves: string[] = [];
		return {
			saves,
			store: {
				load: store.load,
				async save(scope, snapshot) {
					if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
					saves.push(snapshot.requests.at(-1)?.text ?? "");
					await store.save(scope, snapshot);
				},
			} satisfies SessionStore,
		};
	}

	it("不逐片写盘，慢盘也不拖慢正文事件；终态存盘含全文且序号连续", async () => {
		const chunks = Array.from({ length: 200 }, (_, index) => `${index},`);
		const { store, saves } = recorded(20);
		const host = fixture(store, chunked(chunks));
		const end = await host.submit("输出很多字");
		expect(end).toMatchObject({ status: "succeeded" });
		const deltas = host.events.filter((event) => event.type === "text_delta");
		expect(deltas.map((event) => event.type === "text_delta" && event.delta).join("")).toBe(chunks.join(""));
		expect(host.events.map(({ sequence }) => sequence)).toEqual(host.events.map((_, index) => index + 1));
		expect(saves.length).toBeLessThan(10);
		expect(saves.at(-1)).toBe(chunks.join(""));
	});

	it("模型停在中途时，已输出的正文在间隔后落盘", async () => {
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { store, saves } = recorded();
		const host = fixture(store, chunked(["前半", "后半"], gate));
		const done = host.submit("停一下");
		await vi.waitFor(() => expect(saves.at(-1)).toBe("前半后半"), 3000);
		expect(host.events.at(-1)?.type).toBe("text_delta");
		release();
		await done;
	});

	it("取消时提交失败，已显示的正文仍按时落盘", async () => {
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const base = recorded();
		const store: SessionStore = {
			load: base.store.load,
			async save(scope, snapshot) {
				if (snapshot.requests.at(-1)?.status === "cancelling") throw new Error("瞬态故障");
				await base.store.save(scope, snapshot);
			},
		};
		const host = fixture(store, chunked(["已显示"], gate));
		const done = host.submit("取消失败");
		await vi.waitFor(() => expect(host.events.at(-1)?.type).toBe("text_delta"));
		await expect(host.client.cancelRunning(session, host.events.at(-1)?.runId ?? "")).rejects.toThrow();
		expect(base.saves.at(-1)).toBe("");
		await vi.waitFor(() => expect(base.saves.at(-1)).toBe("已显示"), 3000);
		release();
		await done;
	});

	it("定时存盘失败时中止运行，与其它存盘失败一致", async () => {
		const base = memory();
		const host = fixture(
			{
				load: base.load,
				async save(scope, snapshot) {
					if (snapshot.requests.at(-1)?.text) throw new Error("磁盘已满");
					await base.save(scope, snapshot);
				},
			},
			(current, context, options) => {
				const stopped = new Promise<void>((resolve) => options?.signal?.addEventListener("abort", () => resolve()));
				return chunked(["一段"], stopped)(current, context, options);
			},
		);
		await host.client.submit(session, "写不进去");
		await vi.waitFor(async () => {
			await expect(host.client.getSession(session)).rejects.toThrow("会话执行状态未能提交");
		}, 3000);
	});
});

describe("运行中插话", () => {
	/** 逐字输出正文的模型响应，回复记录随 text_delta 增长。 */
	function streamed(text: string, toolCalls: AssistantMessage["content"] = []) {
		const stopReason = toolCalls.length ? "toolUse" : "stop";
		const result: AssistantMessage = {
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			timestamp: Date.now(),
			content: [{ type: "text", text }, ...toolCalls],
			stopReason,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
		const partial = { ...result, content: [{ type: "text" as const, text }] };
		const output = createAssistantMessageEventStream();
		output.push({ type: "start", partial: { ...result, content: [] } });
		output.push({ type: "text_delta", contentIndex: 0, delta: text, partial });
		output.push({ type: "done", reason: stopReason, message: result });
		output.end(result);
		return output;
	}

	/** 第一步调用一个等待放行的工具，期间插话；之后按收到的用户消息作答。 */
	function gatedRun() {
		let release = () => {};
		let entered = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const waiting = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const tools = [
			{
				name: "wait",
				label: "wait",
				description: "wait",
				parameters: { type: "object", properties: {} },
				async execute(_id: string, _args: unknown, signal?: AbortSignal) {
					entered();
					await new Promise<void>((resolve, reject) => {
						void gate.then(resolve);
						signal?.addEventListener("abort", () => reject(new Error("已取消")), { once: true });
					});
					return { content: [{ type: "text" as const, text: "等待结束" }], details: {} };
				},
			},
		];
		const seen: string[] = [];
		let calls = 0;
		const streamFn: StreamFn = (_model, context) => {
			const users = context.messages.filter(({ role }) => role === "user").map((message) => JSON.stringify(message));
			seen.push(users.at(-1) ?? "");
			return calls++ === 0
				? streamed("开始核对。", [{ type: "toolCall", id: "call_wait", name: "wait", arguments: {} }])
				: streamed("已按二月核对。");
		};
		return { tools, streamFn, release, waiting, seen };
	}

	async function started(host: ReturnType<typeof fixture>) {
		while (!host.events.some(({ type }) => type === "started")) await new Promise((resolve) => setTimeout(resolve, 5));
		const event = host.events.find(({ type }) => type === "started");
		return { requestId: event?.requestId ?? "", runId: event?.runId ?? "" };
	}

	it("插话在当前一步结束后送达，记录原文、附件与回复中的位置，并进入后续上下文", async () => {
		const run = gatedRun();
		const host = fixture(memory(), run.streamFn, run.tools);
		const { requestId } = await host.client.submit(session, "核对全年预算");
		const { runId } = await started(host);
		await run.waiting;
		await host.client.steer(session, runId, "steer-1", "改为只看二月", [{ id: "asset:1", name: "二月.xlsx" }]);
		await expect(host.client.steer(session, runId, "steer-1", "重复")).rejects.toThrow("已经提交");
		run.release();
		expect(await host.result(requestId)).toMatchObject({ status: "succeeded" });
		const types = host.events.filter((event) => event.requestId === requestId).map(({ type }) => type);
		expect(types.indexOf("steered")).toBeGreaterThan(types.indexOf("tool_result"));
		expect(types.indexOf("steered")).toBeLessThan(types.indexOf("terminal"));
		expect(host.events.find(({ type }) => type === "steered")).toMatchObject({ steerId: "steer-1", runId });
		// 第二次模型调用看到的最后一条用户消息就是插话，附件内容随之读取。
		expect(run.seen[1]).toContain("改为只看二月");
		expect(run.seen[1]).toContain(fact);
		const snapshot = await host.client.getSession(session);
		const [record] = snapshot.requests;
		expect(record?.steers).toEqual([
			{
				steerId: "steer-1",
				input: "改为只看二月",
				attachments: [{ id: "asset:1", name: "二月.xlsx" }],
				at: expect.any(Number),
				textOffset: "开始核对。".length,
			},
		]);
		expect(record?.text).toBe("开始核对。\n\n已按二月核对。");
		// 步骤记下开始时说到哪，界面据此把话与步骤按先后排开；事件与存盘一致。
		expect(record?.steps?.map(({ textOffset }) => textOffset)).toEqual(["开始核对。".length]);
		expect(host.events.find(({ type }) => type === "tool_started")).toMatchObject({ textOffset: "开始核对。".length });
		const heard = host.events.map((event) => (event.type === "text_delta" ? event.delta : "")).join("");
		expect(heard).toBe(record?.text);
		expect(record?.userMessageIndex).toBe(0);
		expect(snapshot.messages.filter(({ role }) => role === "user")).toHaveLength(2);
		await expect(host.client.steer(session, runId, "steer-2", "已结束")).rejects.toThrow("运行已结束");
	});

	it("运行在送达前取消时不记录插话，也不发出送达事件", async () => {
		const run = gatedRun();
		const host = fixture(memory(), run.streamFn, run.tools);
		const { requestId } = await host.client.submit(session, "核对全年预算");
		const { runId } = await started(host);
		await run.waiting;
		await host.client.steer(session, runId, "steer-1", "改为只看二月");
		await host.client.cancelRunning(session, runId);
		expect(await host.result(requestId)).toMatchObject({ status: "cancelled" });
		expect(host.events.some(({ type }) => type === "steered")).toBe(false);
		const [record] = (await host.client.getSession(session)).requests;
		expect(record).not.toHaveProperty("steers");
		await expect(host.client.steer(session, "missing-run", "steer-2", "无效")).rejects.toThrow("不存在此请求或运行");
	});

	it("宿主执行体不支持插话时拒绝，不影响当前运行", async () => {
		let stop = () => {};
		const done = new Promise<void>((resolve) => {
			stop = resolve;
		});
		const events: RuntimeEvent[] = [];
		const client = createAgentRuntime({
			host: "enterprise-node",
			store: memory(),
			authorize: () => ({
				workspaceId: "workspace-a",
				createExecution: () => ({
					prompt: () => done,
					subscribe: () => () => {},
					abort: stop,
					waitForIdle: async () => {},
					getMessages: () => [],
				}),
			}),
		}).bindSubject(subject, (event) => events.push(event));
		await client.submit(session, "评审");
		while (!events.some(({ type }) => type === "started")) await new Promise((resolve) => setTimeout(resolve, 5));
		const runId = events.find(({ type }) => type === "started")?.runId ?? "";
		await expect(client.steer(session, runId, "steer-1", "补充")).rejects.toThrow("不支持插话");
		await client.cancelRunning(session, runId);
		while (!events.some(({ type }) => type === "terminal")) await new Promise((resolve) => setTimeout(resolve, 5));
		expect(events.find(({ type }) => type === "terminal")).toMatchObject({ status: "cancelled" });
	});
});

describe("手动压缩", () => {
	/** 普通回答直接给出事实；摘要请求按 failSummary 返回失败或结果。 */
	function summarizer(options: { failSummary?: boolean; holdSummary?: Promise<void> } = {}) {
		const calls: { summary: boolean; body: string }[] = [];
		const streamFn: StreamFn = async (_model, context) => {
			const isSummary = summary(context.messages);
			calls.push({ summary: isSummary, body: JSON.stringify(context.messages) });
			if (!isSummary) return response([{ type: "text", text: fact }]);
			await options.holdSummary;
			return options.failSummary
				? response([], "error", "摘要服务不可用")
				: response([{ type: "text", text: `检查点：${fact}` }]);
		};
		return { calls, streamFn };
	}

	it("把迄今的对话整体归纳为检查点，下一轮以摘要续接；没有新对话时不调用模型", async () => {
		const run = summarizer();
		const host = fixture(memory(), run.streamFn);
		expect(await host.submit("第一问")).toMatchObject({ status: "succeeded" });
		expect(await host.submit("第二问")).toMatchObject({ status: "succeeded" });
		expect(await host.client.compact(session)).toBe(true);
		const snapshot = await host.client.getSession(session);
		expect(snapshot.contextCheckpoint).toEqual({
			through: snapshot.messages.length,
			summary: `检查点：${fact}`,
			trigger: "manual",
		});
		const calls = run.calls.length;
		expect(await host.client.compact(session)).toBe(false);
		expect(run.calls).toHaveLength(calls);
		expect(await host.submit("第三问")).toMatchObject({ status: "succeeded" });
		const next = run.calls.at(-1)?.body ?? "";
		expect(next).toContain("此前会话的检查点");
		expect(next).toContain("第三问");
		expect(next).not.toContain("第一问");
	});

	it("摘要失败或取消时检查点不变，之后的请求照常运行", async () => {
		const failing = summarizer({ failSummary: true });
		const host = fixture(memory(), failing.streamFn);
		expect(await host.submit("第一问")).toMatchObject({ status: "succeeded" });
		await expect(host.client.compact(session)).rejects.toMatchObject({ code: "agent-error" });
		expect((await host.client.getSession(session)).contextCheckpoint).toBeUndefined();
		expect(await host.submit("第二问")).toMatchObject({ status: "succeeded" });

		let release = () => {};
		const held = summarizer({ holdSummary: new Promise<void>((resolve) => (release = resolve)) });
		const other = fixture(memory(), held.streamFn);
		expect(await other.submit("第一问")).toMatchObject({ status: "succeeded" });
		const controller = new AbortController();
		const compacting = other.client.compact(session, controller.signal);
		while (!held.calls.some(({ summary: isSummary }) => isSummary))
			await new Promise((resolve) => setTimeout(resolve, 5));
		// 压缩期间提交的请求排队，压缩结束后才开始。
		const queued = await other.client.submit(session, "压缩期间提交");
		expect(queued.status).toBe("queued");
		controller.abort();
		release();
		await expect(compacting).rejects.toThrow("已取消压缩");
		expect(await other.result(queued.requestId)).toMatchObject({ status: "succeeded" });
		expect((await other.client.getSession(session)).contextCheckpoint).toBeUndefined();
	});

	it("运行中或宿主执行体不支持时拒绝", async () => {
		let stop = () => {};
		const done = new Promise<void>((resolve) => {
			stop = resolve;
		});
		const events: RuntimeEvent[] = [];
		const client = createAgentRuntime({
			host: "enterprise-node",
			store: memory(),
			authorize: () => ({
				workspaceId: "workspace-a",
				createExecution: () => ({
					prompt: () => done,
					subscribe: () => () => {},
					abort: stop,
					waitForIdle: async () => {},
					getMessages: () => [],
				}),
			}),
		}).bindSubject(subject, (event) => events.push(event));
		await expect(client.compact(session)).rejects.toThrow("不支持手动压缩");
		const run = summarizer();
		const host = fixture(memory(), async (model, context, options) => {
			await done;
			return run.streamFn(model, context, options);
		});
		const { requestId } = await host.client.submit(session, "长任务");
		await expect(host.client.compact(session)).rejects.toThrow("会话正在运行");
		stop();
		expect(await host.result(requestId)).toMatchObject({ status: "succeeded" });
		expect(events).toEqual([]);
	});
});

describe("补记一轮问答", () => {
	/** 按次数编号作答，摘要请求返回固定检查点；记录每次请求的上下文。 */
	function answering(hold?: Promise<void>) {
		const calls: string[] = [];
		const streamFn: StreamFn = async (_model, context) => {
			calls.push(JSON.stringify(context.messages.filter(({ role }) => role !== "system")));
			if (summary(context.messages)) return response([{ type: "text", text: "检查点：聊过天气" }]);
			await hold;
			return response([{ type: "text", text: `第 ${calls.length} 次回答` }]);
		};
		return { calls, streamFn };
	}
	const spoken = { input: "今天天气怎么样", text: "晴，二十度。", startedAt: 1000, endedAt: 4000 };

	it("空会话也能补记；不调模型、不发事件，之后的请求按先后看得到，重启后仍在", async () => {
		const run = answering();
		const store = memory();
		const host = fixture(store, run.streamFn);
		const record = await host.client.appendTurn(session, spoken);
		expect(record).toMatchObject({ ...spoken, status: "succeeded", userMessageIndex: 0 });
		expect(run.calls).toHaveLength(0);
		expect(host.events).toHaveLength(0);
		await host.submit("那要带伞吗");
		await host.client.appendTurn(session, { ...spoken, input: "再见", text: "再见。" });
		await host.submit("我说了几句");
		const context = JSON.parse(run.calls.at(-1) ?? "[]") as { role: string; content: string | { text: string }[] }[];
		expect(
			context.map(({ role, content }) => [
				role,
				typeof content === "string" ? content : content.map(({ text }) => text).join(""),
			]),
		).toEqual([
			["user", "今天天气怎么样"],
			["assistant", "晴，二十度。"],
			["user", "那要带伞吗"],
			["assistant", "第 1 次回答"],
			["user", "再见"],
			["assistant", "再见。"],
			["user", "我说了几句"],
		]);
		const restarted = fixture(store, run.streamFn);
		const saved = await restarted.client.getSession(session);
		expect(saved.requests.map(({ input, status, userMessageIndex }) => [input, status, userMessageIndex])).toEqual([
			["今天天气怎么样", "succeeded", 0],
			["那要带伞吗", "succeeded", 2],
			["再见", "succeeded", 4],
			["我说了几句", "succeeded", 6],
		]);
	});

	it("补记的一轮可以移除后重新回答，也会归纳进摘要", async () => {
		const run = answering();
		const host = fixture(memory(), run.streamFn);
		await host.submit("第一问");
		const { requestId } = await host.client.appendTurn(session, spoken);
		expect(await host.client.compact(session)).toBe(true);
		expect(run.calls.at(-1)).toContain("今天天气怎么样");
		expect(await host.client.removeLastTurn(session, requestId)).toMatchObject({ input: spoken.input });
		const after = await host.client.getSession(session);
		expect(after.messages).toHaveLength(2);
		expect(after.contextCheckpoint).toBeUndefined();
	});

	it("运行中、文字为空、时刻不对或宿主执行体不支持时拒绝，会话不变", async () => {
		let release = () => {};
		const run = answering(
			new Promise<void>((resolve) => {
				release = resolve;
			}),
		);
		const host = fixture(memory(), run.streamFn);
		const { requestId } = await host.client.submit(session, "长任务");
		await expect(host.client.appendTurn(session, spoken)).rejects.toMatchObject({ code: "invalid-input" });
		release();
		await host.result(requestId);
		for (const wrong of [{ input: "" }, { text: " " }, { endedAt: 999 }, { startedAt: Number.NaN }])
			await expect(host.client.appendTurn(session, { ...spoken, ...wrong })).rejects.toMatchObject({
				code: "invalid-input",
			});
		expect((await host.client.getSession(session)).requests).toHaveLength(1);
		const custom = createAgentRuntime({
			host: "enterprise-node",
			store: memory(),
			authorize: async () => ({
				workspaceId: "workspace-a",
				createExecution: () => {
					throw new Error("不应启动执行体");
				},
			}),
		}).bindSubject(subject, () => {});
		await expect(custom.appendTurn(session, spoken)).rejects.toMatchObject({ code: "invalid-input" });
	});
});

describe("移除最后一轮", () => {
	/** 普通回答按调用次数编号，摘要请求返回固定检查点；「长任务」等到 hold 兑现才回答；记录每次请求的完整上下文。 */
	function numbered(hold?: Promise<void>) {
		const calls: { summary: boolean; body: string }[] = [];
		let answers = 0;
		const streamFn: StreamFn = async (_model, context) => {
			const isSummary = summary(context.messages);
			const body = JSON.stringify(context.messages);
			calls.push({ summary: isSummary, body });
			if (isSummary) return response([{ type: "text", text: "检查点：已讨论报价" }]);
			if (body.includes("失败的提问")) return response([], "error", "服务不可用");
			if (body.includes("长任务")) await hold;
			answers += 1;
			return response([{ type: "text", text: `第 ${answers} 次回答` }]);
		};
		return { calls, streamFn };
	}
	const scope: SessionScope = { host: "enterprise-node", subject, sessionId: session };

	it("移除后会话回到上一轮结束时的状态，不发事件；同一问题重发时上下文不含旧回答", async () => {
		const run = numbered();
		const host = fixture(memory(), run.streamFn);
		await host.submit("第一问");
		const second = await host.client.submit(session, "第二问");
		await host.result(second.requestId);
		const before = await host.client.getSession(session);
		const count = host.events.length;
		const removed = await host.client.removeLastTurn(session, second.requestId);
		expect(removed).toMatchObject({ requestId: second.requestId, input: "第二问", status: "succeeded" });
		expect(host.events).toHaveLength(count);
		const after = await host.client.getSession(session);
		expect(after.lastSequence).toBe(before.lastSequence);
		expect(after.requests).toEqual(before.requests.slice(0, 1));
		expect(after.messages).toEqual(before.messages.slice(0, before.requests[1]?.userMessageIndex));
		expect(await host.submit("第二问")).toMatchObject({ status: "succeeded" });
		const context = run.calls.at(-1)?.body ?? "";
		expect(context).toContain("第 1 次回答");
		expect(context).not.toContain("第 2 次回答");
		expect(context.match(/第二问/g)).toHaveLength(1);
		expect((await host.client.getSession(session)).requests.map(({ input }) => input)).toEqual(["第一问", "第二问"]);
	});

	it("只能移除最后一轮成功的回答，运行中、排队时与宿主执行体不支持时拒绝", async () => {
		let release = () => {};
		const run = numbered();
		const host = fixture(memory(), run.streamFn);
		const first = await host.client.submit(session, "第一问");
		await host.result(first.requestId);
		const failed = await host.client.submit(session, "失败的提问");
		expect(await host.result(failed.requestId)).toMatchObject({ status: "failed" });
		await expect(host.client.removeLastTurn(session, first.requestId)).rejects.toThrow("只能重新回答最后一轮成功的回答");

		const held = numbered(new Promise<void>((resolve) => (release = resolve)));
		const busy = fixture(memory(), held.streamFn);
		const done = await busy.client.submit(session, "第一问");
		await busy.result(done.requestId);
		const running = await busy.client.submit(session, "长任务");
		while (!held.calls.some(({ body }) => body.includes("长任务")))
			await new Promise((resolve) => setTimeout(resolve, 5));
		const waiting = await busy.client.submit(session, "排队中");
		expect(waiting.status).toBe("queued");
		await expect(busy.client.removeLastTurn(session, done.requestId)).rejects.toThrow("会话正在运行");
		release();
		await busy.result(running.requestId);
		await busy.result(waiting.requestId);
		expect((await busy.client.getSession(session)).requests).toHaveLength(3);

		const client = createAgentRuntime({
			host: "enterprise-node",
			store: memory(),
			authorize: () => ({
				workspaceId: "workspace-a",
				createExecution: () => {
					throw new Error("不应执行");
				},
			}),
		}).bindSubject(subject, () => undefined);
		await expect(client.removeLastTurn(session, first.requestId)).rejects.toThrow("当前宿主不支持移除对话");
	});

	it("没做过操作的未完成轮次也能移除，前文与检查点不变；开始过工具或有插话的保留", async () => {
		const store = memory();
		const run = numbered();
		const host = fixture(store, run.streamFn);
		await host.submit("第一问");
		expect(await host.client.compact(session)).toBe(true);
		const before = await host.client.getSession(session);
		const failed = await host.client.submit(session, "失败的提问");
		expect(await host.result(failed.requestId)).toMatchObject({ status: "failed" });
		const events = host.events.length;
		const { version, lastSequence } = await host.client.getSession(session);
		expect(await host.client.removeLastTurn(session, failed.requestId)).toMatchObject({
			requestId: failed.requestId,
			status: "failed",
		});
		expect(host.events).toHaveLength(events);
		expect(await host.client.getSession(session)).toEqual({ ...before, version, lastSequence });
		expect(await host.submit("第二问")).toMatchObject({ status: "succeeded" });
		expect(run.calls.at(-1)?.body).not.toContain("失败的提问");

		const step = { toolName: "write_file", toolCallId: "call-1" };
		for (const [name, change] of [
			["开始过工具", { steps: [step] }],
			["留有工具结果", { toolResults: [{ ...step, text: ["已写入"], isError: false }] }],
			["有插话", { steers: [{ steerId: "s1", input: "换个写法", status: "delivered" }] }],
		] as const) {
			const again = await host.client.submit(session, "失败的提问");
			await host.result(again.requestId);
			const stored = await store.load(scope);
			if (!stored) throw new Error("会话未保存");
			Object.assign(stored.requests.at(-1) ?? {}, change);
			await store.save(scope, stored);
			const restarted = fixture(store, numbered().streamFn);
			await expect(restarted.client.removeLastTurn(session, again.requestId), name).rejects.toThrow(
				"只能重新回答最后一轮成功的回答",
			);
			// 恢复成没做过操作的，下一种情况从同样的会话开始。
			Object.assign(stored.requests.at(-1) ?? {}, { steps: undefined, toolResults: [], steers: undefined });
			await store.save(scope, stored);
		}
	});

	it("检查点已包含这一轮时删除，只覆盖前文时保留", async () => {
		const covering = numbered();
		const host = fixture(memory(), covering.streamFn);
		await host.submit("第一问");
		const second = await host.client.submit(session, "第二问");
		await host.result(second.requestId);
		expect(await host.client.compact(session)).toBe(true);
		await host.client.removeLastTurn(session, second.requestId);
		expect((await host.client.getSession(session)).contextCheckpoint).toBeUndefined();
		await host.submit("第二问");
		expect(covering.calls.at(-1)?.body).not.toContain("此前会话的检查点");

		const earlier = numbered();
		const other = fixture(memory(), earlier.streamFn);
		await other.submit("第一问");
		expect(await other.client.compact(session)).toBe(true);
		const checkpoint = (await other.client.getSession(session)).contextCheckpoint;
		const next = await other.client.submit(session, "第二问");
		await other.result(next.requestId);
		await other.client.removeLastTurn(session, next.requestId);
		expect((await other.client.getSession(session)).contextCheckpoint).toEqual(checkpoint);
		await other.submit("第二问");
		expect(earlier.calls.at(-1)?.body).toContain("此前会话的检查点");
	});

	it("本轮派出的子代理标为已送达，更早轮次的未送达结果不变", async () => {
		const store = memory();
		const host = fixture(store, numbered().streamFn);
		const first = await host.client.submit(session, "第一问");
		await host.result(first.requestId);
		const second = await host.client.submit(session, "第二问");
		await host.result(second.requestId);
		const stored = await store.load(scope);
		if (!stored) throw new Error("会话未保存");
		const link = (childId: string) => ({
			sessionId: session,
			runId: "batch",
			toolCallId: `call-${childId}`,
			childId,
			role: "researcher",
		});
		stored.subagents = [
			{
				link: link("child-earlier"),
				task: "更早的任务",
				mode: "background",
				status: "succeeded",
				requestId: first.requestId,
				delivered: false,
				createdAt: 1,
			},
			{
				link: link("child-current"),
				task: "本轮的任务",
				mode: "background",
				status: "succeeded",
				requestId: second.requestId,
				delivered: false,
				createdAt: 2,
			},
		];
		await store.save(scope, stored);
		const restarted = fixture(store, numbered().streamFn);
		await restarted.client.removeLastTurn(session, second.requestId);
		const records = (await restarted.client.getSession(session)).subagents ?? [];
		expect(records.map(({ link: { childId }, delivered }) => [childId, delivered])).toEqual([
			["child-earlier", false],
			["child-current", true],
		]);
	});
});
