import type { AgentTool, StreamFn } from "@earendil-works/pi-agent-core";
import {
	type Api,
	type AssistantMessage,
	createAssistantMessageEventStream,
	getCurrentTools,
	type Message,
	type Model,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
	createAgentRuntime,
	type RuntimeEvent,
	type RuntimeExecution,
	type SessionGrant,
	type SessionScope,
	type SessionSnapshot,
	type SessionStore,
	SUBAGENT_REPORT_TOOL_NAME,
	SUBAGENT_TOOL_NAME,
	type SubagentPolicy,
} from "@flower-ai/agent-runtime";
import { describe, expect, it, vi } from "vitest";

const model: Model<Api> = {
	id: "controlled",
	provider: "controlled",
	api: "openai-completions",
	name: "controlled",
	baseUrl: "http://127.0.0.1",
	contextWindow: 65536,
	maxTokens: 512,
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const strong: Model<Api> = { ...model, id: "strong", name: "strong" };
const subject = { kind: "service", id: "enterprise" } as const;
const session = "parent-session";
const roles = [
	{ name: "scout", description: "只读调查" },
	{ name: "worker", description: "可以写入" },
];

type Content = AssistantMessage["content"];
type Turn = { scope: SessionScope; context: TranscriptContext; model: Model<Api>; signal?: AbortSignal };
type Reply = Content | { content: Content; stopReason: "length" };
type Script = (turn: Turn) => Reply | Promise<Reply>;
type Call = { sessionId: string; parent?: SessionScope["parent"]; model: string; context: TranscriptContext };

function deferred<T = void>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function text(value: string): Content {
	return [{ type: "text", text: value }];
}

function toolCall(id: string, name: string, args: Record<string, unknown>): Content {
	return [{ type: "toolCall", id, name, arguments: args as never }];
}

function body(context: TranscriptContext): Message[] {
	return context.messages.filter((message) => message.role !== "system");
}

function last(context: TranscriptContext): Message | undefined {
	return body(context).at(-1);
}

function plain(message: Message | undefined): string {
	if (!message) return "";
	if (typeof message.content === "string") return message.content;
	return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
}

function allText(context: TranscriptContext): string {
	return body(context).map(plain).join("\n");
}

function toolResultText(context: TranscriptContext): string {
	const result = last(context);
	return result?.role === "toolResult" ? plain(result) : "";
}

/** 按脚本回复的受控模型，记录每次调用的会话与上下文。 */
function scripted(scope: SessionScope, script: Script, calls: Call[]): StreamFn {
	return (current, context, options) => {
		calls.push({ sessionId: scope.sessionId, parent: scope.parent, model: current.id, context });
		const output = createAssistantMessageEventStream();
		const message = (content: Content, stopReason: AssistantMessage["stopReason"]): AssistantMessage => ({
			role: "assistant",
			api: current.api,
			provider: current.provider,
			model: current.id,
			timestamp: Date.now(),
			content,
			stopReason,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		});
		void (async () => {
			try {
				const reply = await script({ scope, context, model: current, signal: options?.signal });
				options?.signal?.throwIfAborted();
				const content = Array.isArray(reply) ? reply : reply.content;
				const stopReason = Array.isArray(reply)
					? content.some(({ type }) => type === "toolCall")
						? "toolUse"
						: "stop"
					: reply.stopReason;
				const result = message(content, stopReason);
				output.push({ type: "start", partial: { ...result, content: [] } });
				output.push({ type: "done", reason: stopReason, message: result });
				output.end(result);
			} catch {
				const result = message([], "aborted");
				output.push({ type: "error", reason: "aborted", error: result });
				output.end(result);
			}
		})();
		return output;
	};
}

function memory(): SessionStore & { records: Map<string, SessionSnapshot> } {
	const records = new Map<string, SessionSnapshot>();
	const key = ({ host, subject: owner, sessionId }: SessionScope) =>
		JSON.stringify([host, owner.kind, owner.id, sessionId]);
	return {
		records,
		async load(scope) {
			return structuredClone(records.get(key(scope)));
		},
		async save(scope, snapshot) {
			records.set(key(scope), structuredClone(snapshot));
		},
	};
}

/** 等待被外部信号放行的脚本步骤；取消时抛出，模拟模型请求被中止。 */
function blocked(gate: Promise<void>, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(new Error("aborted"));
		signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
		void gate.then(resolve);
	});
}

function fixture(options: {
	parent: Script;
	child: Script;
	policy?: SubagentPolicy;
	store?: ReturnType<typeof memory>;
	tools?: (scope: SessionScope) => AgentTool[];
	execution?: (scope: SessionScope) => SessionGrant | undefined;
}) {
	const store = options.store ?? memory();
	const calls: Call[] = [];
	const scopes: SessionScope[] = [];
	const events: RuntimeEvent[] = [];
	const waiters: ((event: RuntimeEvent) => void)[] = [];
	const runtime = createAgentRuntime({
		host: "subagent-test",
		store,
		authorize: (scope) => {
			scopes.push(scope);
			if (scope.subject.id !== subject.id) return undefined;
			const custom = options.execution?.(scope);
			if (custom) return custom;
			return {
				workspaceId: "workspace-a",
				model: scope.parent?.model === "strong" ? strong : model,
				tools: options.tools?.(scope) ?? [],
				streamFn: scripted(scope, scope.parent ? options.child : options.parent, calls),
				...(options.policy && { subagents: options.policy }),
			};
		},
	});
	const client = runtime.bindSubject(subject, (event) => {
		events.push(event);
		for (const waiter of [...waiters]) waiter(event);
	});
	const until = (match: (event: RuntimeEvent) => boolean) =>
		new Promise<RuntimeEvent>((resolve) => {
			const found = events.find(match);
			if (found) return resolve(found);
			const waiter = (event: RuntimeEvent) => {
				if (!match(event)) return;
				waiters.splice(waiters.indexOf(waiter), 1);
				resolve(event);
			};
			waiters.push(waiter);
		});
	return {
		store,
		calls,
		scopes,
		events,
		client,
		until,
		async submit(input: string) {
			const { requestId } = await client.submit(session, input);
			return until((event) => event.type === "terminal" && event.requestId === requestId);
		},
		childCalls: () => calls.filter(({ parent }) => parent),
		parentCalls: () => calls.filter(({ parent }) => !parent),
		async settledRecords(count: number) {
			for (let attempt = 0; attempt < 200; attempt += 1) {
				const records = await client.listSubagents(session);
				if (records.length >= count && records.every(({ status }) => status !== "queued" && status !== "running"))
					return records;
				await new Promise((resolve) => setTimeout(resolve, 5));
			}
			throw new Error("子代理未在预期时间内结束");
		},
	};
}

const childEcho: Script = ({ context }) => text(`完成：${plain(body(context).find(({ role }) => role === "user"))}`);

describe("运行时子代理", () => {
	it("前台并行派发，父会话收到全部结果后结束，并发受上限约束", async () => {
		let active = 0;
		let peak = 0;
		const host = fixture({
			policy: { roles, limits: { maxConcurrent: 2 } },
			parent: ({ context }) =>
				last(context)?.role === "toolResult"
					? text("已汇总")
					: toolCall("call-1", SUBAGENT_TOOL_NAME, {
							tasks: [
								{ agent: "scout", task: "查 A", title: "甲" },
								{ agent: "scout", task: "查 B" },
								{ agent: "worker", task: "查 C" },
							],
						}),
			child: async ({ context }) => {
				active += 1;
				peak = Math.max(peak, active);
				await new Promise((resolve) => setTimeout(resolve, 20));
				active -= 1;
				return childEcho({ context } as Turn);
			},
		});
		const done = await host.submit("请并行调查");
		expect(done).toMatchObject({ type: "terminal", status: "succeeded" });
		expect(peak).toBe(2);
		const summary = host.parentCalls().at(-1);
		const result = summary ? toolResultText(summary.context) : "";
		for (const task of ["查 A", "查 B", "查 C"]) expect(result).toContain(`完成：${task}`);
		const records = await host.client.listSubagents(session);
		expect(records).toHaveLength(3);
		expect(
			records.every(({ status, delivered, mode }) => status === "succeeded" && delivered && mode === "foreground"),
		).toBe(true);
		expect(records[0]).toMatchObject({ title: "甲", link: { sessionId: session, role: "scout", toolCallId: "call-1" } });
		// 子会话事件带关联，父会话的事件序列不受影响。
		const childEvents = host.events.filter(({ parent }) => parent);
		expect(childEvents.length).toBeGreaterThan(0);
		expect(childEvents.every(({ parent }) => parent?.sessionId === session)).toBe(true);
		expect(host.events.filter(({ sessionId }) => sessionId === session).map(({ type }) => type)).toEqual([
			"queued",
			"started",
			"tool_started",
			"tool_result",
			"terminal",
		]);
		// 子会话授权收到父子关联，子会话看不到子代理工具。
		expect(host.scopes.some(({ parent }) => parent?.role === "worker")).toBe(true);
		for (const call of host.childCalls()) {
			expect(getCurrentTools(call.context.messages).map(({ name }) => name)).not.toContain(SUBAGENT_TOOL_NAME);
		}
	});

	it("超出上限、未知角色、未开放的方式与快照在创建子会话前被拒绝", async () => {
		const attempts: Record<string, unknown>[] = [
			{ tasks: [1, 2, 3].map((index) => ({ agent: "scout", task: `任务 ${index}` })) },
			{ agent: "admin", task: "越权" },
			{ agent: "scout", task: "后台", mode: "background" },
			{ agent: "scout", task: "快照", context: "fork" },
		];
		const host = fixture({
			policy: { roles, limits: { maxTasks: 2 } },
			parent: ({ context }) => {
				const index = body(context).filter(({ role }) => role === "toolResult").length;
				const args = attempts[index];
				return args ? toolCall(`call-${index}`, SUBAGENT_TOOL_NAME, args) : text("结束");
			},
			child: childEcho,
		});
		expect(await host.submit("尝试越界")).toMatchObject({ status: "succeeded" });
		const results = body(host.parentCalls().at(-1)?.context as TranscriptContext).filter(
			(message) => message.role === "toolResult",
		);
		expect(results).toHaveLength(4);
		expect(results.every((message) => message.role === "toolResult" && message.isError)).toBe(true);
		expect(host.childCalls()).toHaveLength(0);
		expect(await host.client.listSubagents(session)).toEqual([]);
	});

	it("请求内异步：父会话继续工作，请求结束前收回结果并续一轮", async () => {
		const release = deferred();
		let probes = 0;
		const probe: AgentTool = {
			name: "probe",
			label: "probe",
			description: "其他工作",
			parameters: { type: "object", properties: {}, additionalProperties: false },
			execute: async () => {
				probes += 1;
				release.resolve();
				return { content: [{ type: "text", text: "其他工作完成" }], details: undefined };
			},
		};
		const host = fixture({
			policy: { roles },
			tools: (scope) => (scope.parent ? [] : [probe]),
			parent: ({ context }) => {
				const previous = last(context);
				if (previous?.role === "user" && plain(previous).includes("此前派出的子代理已有结果"))
					return text("异步结果已汇总");
				if (toolResultText(context).includes("已派出")) return toolCall("call-probe", "probe", {});
				if (previous?.role === "toolResult") return text("先做到这里");
				return toolCall("call-async", SUBAGENT_TOOL_NAME, { agent: "scout", task: "后台调查", mode: "async" });
			},
			child: async (turn) => {
				await release.promise;
				return childEcho(turn);
			},
		});
		const done = await host.submit("边派边做");
		expect(done).toMatchObject({ status: "succeeded" });
		expect(probes).toBe(1);
		const snapshot = await host.client.getSession(session);
		const tail = snapshot.messages.at(-1);
		expect(tail?.role === "assistant" && tail.content).toEqual(text("异步结果已汇总"));
		expect(snapshot.messages.some(({ role }) => role === "flowerSubagentResult")).toBe(true);
		expect(await host.client.listSubagents(session)).toMatchObject([
			{ mode: "async", status: "succeeded", delivered: true, result: "完成：后台调查" },
		]);
	});

	it("子会话已成功落盘、终态通知前触发超时，父会话仍收到完整结论", async () => {
		vi.useFakeTimers();
		try {
			const store = memory();
			const save = store.save;
			store.save = async (scope, snapshot) => {
				await save(scope, snapshot);
				// 终态落盘后才通知协调器，在这段窗口内让超时定时器到期。
				if (scope.parent && snapshot.requests.at(-1)?.status === "succeeded") vi.advanceTimersByTime(60_000);
			};
			const host = fixture({
				store,
				policy: { roles, limits: { timeoutSeconds: 60 } },
				parent: ({ context }) =>
					last(context)?.role === "toolResult"
						? text("已汇总")
						: toolCall("call-race", SUBAGENT_TOOL_NAME, { agent: "scout", task: "核查代码" }),
				child: childEcho,
			});
			await host.submit("查代码");
			expect(await host.client.listSubagents(session)).toMatchObject([{ status: "succeeded", result: "完成：核查代码" }]);
			expect(toolResultText(host.parentCalls().at(-1)?.context as TranscriptContext)).toContain("完成：核查代码");
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([
		{ status: "cancelled", delivered: true, turns: 2 },
		{ status: "timed_out", delivered: false, turns: 3 },
	])("请求内异步子代理 $status 时，只有超时回执触发跟进", async ({ status, delivered, turns }) => {
		vi.useFakeTimers();
		try {
			const started = deferred();
			const host = fixture({
				policy: { roles, limits: { timeoutSeconds: 60 } },
				parent: ({ context }) =>
					body(context).length === 1
						? toolCall("call-async", SUBAGENT_TOOL_NAME, { agent: "scout", task: "查日志", mode: "async" })
						: text("结束"),
				child: async ({ signal }) => {
					started.resolve();
					await blocked(new Promise(() => undefined), signal);
					return text("不会到达");
				},
			});
			const saves = vi.spyOn(host.store, "save");
			const done = host.submit("派出异步调查");
			await started.promise;
			if (status === "cancelled") await host.client.controlSubagent(session, { action: "stop" });
			else vi.advanceTimersByTime(60_000);
			expect(await done).toMatchObject({ status: "succeeded" });
			// 检查首次写回终态的快照，父请求成功后正常回送的超时结果也会被标记为已送达。
			const first = saves.mock.calls.map(([, snapshot]) => snapshot.subagents?.[0]).find((r) => r?.status === status);
			expect(first).toMatchObject({ delivered });
			expect(host.parentCalls()).toHaveLength(turns);
			const snapshot = await host.client.getSession(session);
			expect(snapshot.messages.some(({ role }) => role === "flowerSubagentResult")).toBe(!delivered);
		} finally {
			vi.useRealTimers();
		}
	});

	it("父会话最后一轮因输出上限截断时仍收回请求内异步结果", async () => {
		const release = deferred();
		const host = fixture({
			policy: { roles },
			parent: ({ context }) => {
				const previous = last(context);
				if (previous?.role === "user" && plain(previous).includes("此前派出的子代理已有结果")) return text("收到异步结果");
				if (previous?.role === "toolResult") {
					release.resolve();
					return { content: text("回复被截断"), stopReason: "length" };
				}
				return toolCall("call-length", SUBAGENT_TOOL_NAME, { agent: "scout", task: "异步调查", mode: "async" });
			},
			child: async (turn) => {
				await release.promise;
				return childEcho(turn);
			},
		});
		expect(await host.submit("截断场景")).toMatchObject({ status: "succeeded" });
		const snapshot = await host.client.getSession(session);
		const tail = snapshot.messages.at(-1);
		expect(tail?.role === "assistant" && tail.content).toEqual(text("收到异步结果"));
		expect(await host.client.listSubagents(session)).toMatchObject([
			{ status: "succeeded", delivered: true, result: "完成：异步调查" },
		]);
	});

	it("没有子代理的会话执行不带目标的 stop 返回空数组，其它控制仍为 not-found", async () => {
		const host = fixture({ policy: { roles }, parent: () => text("普通回复"), child: childEcho });
		expect(await host.submit("普通会话")).toMatchObject({ status: "succeeded" });
		expect(await host.client.controlSubagent(session, { action: "stop" })).toEqual([]);
		expect(await host.client.controlSubagent("never-used", { action: "stop" })).toEqual([]);
		await expect(host.client.controlSubagent(session, { action: "stop", childId: "missing" })).rejects.toMatchObject({
			code: "not-found",
		});
		await expect(
			host.client.controlSubagent(session, { action: "resume", childId: "missing", message: "继续" }),
		).rejects.toMatchObject({ code: "not-found" });
		await expect(host.client.getSubagent(session, "missing")).rejects.toMatchObject({ code: "not-found" });
	});

	it("后台：父请求结束后子会话继续运行，结果在下次请求时带入", async () => {
		const release = deferred();
		const host = fixture({
			policy: { roles, modes: ["foreground", "background"] },
			parent: ({ context }) => {
				if (plain(body(context).find(({ role }) => role === "user")) === "继续") return text("收到");
				if (last(context)?.role === "user" && allText(context).includes("此前派出的子代理已有结果"))
					return text("看到后台结果");
				return last(context)?.role === "toolResult"
					? text("已派出后台任务")
					: toolCall("call-bg", SUBAGENT_TOOL_NAME, { agent: "scout", task: "长任务", mode: "background" });
			},
			child: async (turn) => {
				await release.promise;
				return childEcho(turn);
			},
		});
		expect(await host.submit("派个后台")).toMatchObject({ status: "succeeded" });
		expect(await host.client.listSubagents(session)).toMatchObject([{ status: "running", delivered: false }]);
		release.resolve();
		expect(await host.settledRecords(1)).toMatchObject([{ status: "succeeded", delivered: false }]);
		expect(await host.submit("下一句")).toMatchObject({ status: "succeeded" });
		const next = host.parentCalls().at(-1)?.context as TranscriptContext;
		const messages = body(next);
		const delivery = messages.findIndex((message) => plain(message).includes("此前派出的子代理已有结果"));
		expect(delivery).toBeGreaterThan(-1);
		expect(plain(messages[delivery + 1])).toBe("下一句");
		expect(plain(messages[delivery])).toContain("完成：长任务");
		expect(await host.client.listSubagents(session)).toMatchObject([{ delivered: true }]);
		// 用户消息归属仍按本次请求定位。
		const snapshot = await host.client.getSession(session);
		const record = snapshot.requests.at(-1);
		expect(record?.userMessageIndex !== undefined && plain(snapshot.messages[record.userMessageIndex] as Message)).toBe(
			"下一句",
		);
	});

	it("插话、追加、停止与续跑在宿主端口生效，续跑保留原上下文", async () => {
		const toolGate = deferred();
		const holds = new Map<string, ReturnType<typeof deferred>>();
		const wait: AgentTool = {
			name: "wait_tool",
			label: "wait",
			description: "等待外部放行",
			parameters: { type: "object", properties: {}, additionalProperties: false },
			execute: async () => {
				await toolGate.promise;
				return { content: [{ type: "text", text: "放行" }], details: undefined };
			},
		};
		const host = fixture({
			policy: { roles, modes: ["foreground", "background"] },
			tools: (scope) => (scope.parent ? [wait] : []),
			parent: ({ context }) =>
				last(context)?.role === "toolResult"
					? text("派出")
					: toolCall("call-ctl", SUBAGENT_TOOL_NAME, {
							tasks: [
								{ agent: "scout", task: "可插话", title: "steer" },
								{ agent: "scout", task: "会被停止", title: "stop" },
							],
							mode: "background",
						}),
			child: async ({ context, signal, scope }) => {
				const task = plain(body(context).find(({ role }) => role === "user"));
				if (task === "可插话") {
					const previous = last(context);
					if (previous?.role === "user" && plain(previous) !== task && plain(previous) !== "改查第二章")
						return text(`回复：${plain(previous)}`);
					if (previous?.role === "user" && body(context).length === 1) return toolCall("c-wait", "wait_tool", {});
					return text(`收尾：${allText(context).includes("改查第二章") ? "已按插话调整" : "未见插话"}`);
				}
				if (task === "会被停止") {
					const hold = deferred();
					holds.set(scope.sessionId, hold);
					await blocked(hold.promise, signal);
				}
				return text(`回复：${plain(last(context))}`);
			},
		});
		expect(await host.submit("开始")).toMatchObject({ status: "succeeded" });
		const [steerable, stoppable] = await host.client.listSubagents(session);
		if (!steerable || !stoppable) throw new Error("缺少子代理记录");
		await host.until((event) => event.type === "tool_started" && event.sessionId === steerable.link.childId);
		await host.client.controlSubagent(session, {
			action: "steer",
			childId: steerable.link.childId,
			steerId: "steer-1",
			message: "改查第二章",
		});
		await host.client.controlSubagent(session, {
			action: "follow_up",
			childId: steerable.link.childId,
			message: "再补一句",
		});
		toolGate.resolve();
		await host.until((event) => event.type === "started" && event.sessionId === stoppable.link.childId);
		await host.client.controlSubagent(session, { action: "stop", childId: stoppable.link.childId });
		const settled = await host.settledRecords(2);
		const steered = settled.find(({ link }) => link.childId === steerable.link.childId);
		const stopped = settled.find(({ link }) => link.childId === stoppable.link.childId);
		// 追加的任务在第一轮之后执行，记录以最后一轮为准。
		expect(steered).toMatchObject({ status: "succeeded", result: "回复：再补一句" });
		const steeredSession = await host.client.getSubagent(session, steerable.link.childId);
		const replies = steeredSession.messages.flatMap((message) =>
			message.role === "assistant" && message.stopReason === "stop" ? [plain(message as Message)] : [],
		);
		expect(replies).toEqual(["收尾：已按插话调整", "回复：再补一句"]);
		expect(stopped).toMatchObject({ status: "cancelled" });
		const stoppedCalls = host.childCalls().filter(({ sessionId }) => sessionId === stoppable.link.childId).length;
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(host.childCalls().filter(({ sessionId }) => sessionId === stoppable.link.childId)).toHaveLength(stoppedCalls);
		// 续跑沿用原会话历史，结果在父会话下次请求时带入。
		await host.client.controlSubagent(session, { action: "resume", childId: steerable.link.childId, message: "第三问" });
		const resumed = (await host.settledRecords(2)).find(({ link }) => link.childId === steerable.link.childId);
		expect(resumed).toMatchObject({ status: "succeeded", mode: "background", delivered: false, result: "回复：第三问" });
		const history = host
			.childCalls()
			.filter(({ sessionId }) => sessionId === steerable.link.childId)
			.at(-1);
		expect(allText(history?.context as TranscriptContext)).toContain("可插话");
		await expect(
			host.client.controlSubagent(session, { action: "follow_up", childId: steerable.link.childId, message: "已结束" }),
		).rejects.toMatchObject({ code: "invalid-input" });
	});

	it("模型可以列出、读取与续跑子代理，与宿主端口共用实现", async () => {
		const host = fixture({
			policy: { roles },
			parent: ({ context }) => {
				const results = body(context).filter(({ role }) => role === "toolResult").length;
				if (results === 0) return toolCall("m-1", SUBAGENT_TOOL_NAME, { agent: "scout", task: "第一问" });
				const childId = /childId=([0-9a-f-]+)/.exec(allText(context))?.[1];
				if (results === 1) return toolCall("m-2", SUBAGENT_TOOL_NAME, { action: "list" });
				if (results === 2) return toolCall("m-3", SUBAGENT_TOOL_NAME, { action: "resume", childId, message: "第二问" });
				return text("完毕");
			},
			child: ({ context }) => text(`回复：${plain(last(context))}`),
		});
		expect(await host.submit("模型控制")).toMatchObject({ status: "succeeded" });
		const finalContext = host.parentCalls().at(-1)?.context as TranscriptContext;
		const results = body(finalContext)
			.filter((message) => message.role === "toolResult")
			.map(plain);
		expect(results[1]).toContain("状态=已完成");
		expect(results[2]).toContain("回复：第二问");
		const [record] = await host.client.listSubagents(session);
		const child = await host.client.getSubagent(session, record?.link.childId ?? "");
		expect(child.requests.map(({ input }) => input)).toEqual(["第一问", "第二问"]);
	});

	it("取消父请求时停止前台子会话；不带目标的 stop 停止全部后台子会话", async () => {
		const started = deferred();
		const host = fixture({
			policy: { roles, modes: ["foreground", "background"] },
			parent: ({ context }) => {
				if (last(context)?.role === "toolResult") return text("结束");
				const input = plain(last(context));
				return toolCall("c-x", SUBAGENT_TOOL_NAME, {
					agent: "scout",
					task: input,
					mode: input === "后台" ? "background" : "foreground",
				});
			},
			child: async ({ signal }) => {
				started.resolve();
				await blocked(new Promise(() => undefined), signal);
				return text("不会到达");
			},
		});
		const { requestId } = await host.client.submit(session, "前台");
		await started.promise;
		const running = (await host.until(
			(event) => event.type === "started" && event.requestId === requestId,
		)) as RuntimeEvent;
		await host.client.cancelRunning(session, running.runId as string);
		await host.until((event) => event.type === "terminal" && event.requestId === requestId);
		expect(await host.settledRecords(1)).toMatchObject([{ status: "cancelled" }]);
		expect(await host.submit("后台")).toMatchObject({ status: "succeeded" });
		await host.client.controlSubagent(session, { action: "stop" });
		const records = await host.client.listSubagents(session);
		expect(records.map(({ status }) => status)).toEqual(["cancelled", "cancelled"]);
	});

	it("重启后未结束的子代理标为中断，可续跑且不重放工具", async () => {
		const store = memory();
		let writes = 0;
		const write: AgentTool = {
			name: "external_write",
			label: "write",
			description: "外部写入",
			parameters: { type: "object", properties: {}, additionalProperties: false },
			execute: async () => {
				writes += 1;
				return { content: [{ type: "text", text: "已写入" }], details: undefined };
			},
		};
		const parent: Script = ({ context }) =>
			last(context)?.role === "toolResult"
				? text("派出")
				: toolCall("c-r", SUBAGENT_TOOL_NAME, { agent: "worker", task: "写入后等待", mode: "background" });
		const first = fixture({
			store,
			policy: { roles, modes: ["foreground", "background"] },
			tools: (scope) => (scope.parent ? [write] : []),
			parent,
			child: async ({ context, signal }) => {
				if (body(context).length === 1) return toolCall("w-1", "external_write", {});
				await blocked(new Promise(() => undefined), signal);
				return text("不会到达");
			},
		});
		expect(await first.submit("开始")).toMatchObject({ status: "succeeded" });
		await first.until((event) => event.type === "tool_result" && Boolean(event.parent));
		// 新运行时实例共享同一存储，模拟进程重启。
		const restarted = fixture({
			store,
			policy: { roles, modes: ["foreground", "background"] },
			tools: (scope) => (scope.parent ? [write] : []),
			parent,
			child: ({ context }) => text(`续跑：${plain(last(context)).split("续跑说明：\n").at(-1)}`),
		});
		const [record] = await restarted.client.listSubagents(session);
		expect(record).toMatchObject({ status: "interrupted" });
		const childId = record?.link.childId ?? "";
		const child = await restarted.client.getSubagent(session, childId);
		expect(child.requests.map(({ status }) => status)).toEqual(["interrupted"]);
		await restarted.client.controlSubagent(session, { action: "resume", childId, message: "继续" });
		expect(await restarted.settledRecords(1)).toMatchObject([{ status: "succeeded", result: "续跑：继续" }]);
		expect(writes).toBe(1);
		const resumed = restarted.childCalls().at(-1)?.context as TranscriptContext;
		expect(allText(resumed)).toContain("写入后等待");
	});

	it("子会话按角色授权，越权工具不可用", async () => {
		let writes = 0;
		const read: AgentTool = {
			name: "read_doc",
			label: "read",
			description: "读取",
			parameters: { type: "object", properties: {}, additionalProperties: false },
			execute: async () => ({ content: [{ type: "text", text: "正文" }], details: undefined }),
		};
		const write: AgentTool = {
			...read,
			name: "write_doc",
			execute: async () => {
				writes += 1;
				return { content: [{ type: "text", text: "已写" }], details: undefined };
			},
		};
		const host = fixture({
			policy: { roles },
			tools: (scope) => (scope.parent?.role === "scout" ? [read] : [read, write]),
			parent: ({ context }) =>
				last(context)?.role === "toolResult"
					? text("结束")
					: toolCall("c-auth", SUBAGENT_TOOL_NAME, { agent: "scout", task: "尝试写入" }),
			child: ({ context }) =>
				last(context)?.role === "toolResult" ? text(`工具回执：${plain(last(context))}`) : toolCall("w", "write_doc", {}),
		});
		expect(await host.submit("授权")).toMatchObject({ status: "succeeded" });
		expect(writes).toBe(0);
		const call = host.childCalls()[0];
		expect(getCurrentTools((call?.context as TranscriptContext).messages).map(({ name }) => name)).toEqual(["read_doc"]);
		const [record] = await host.client.listSubagents(session);
		expect(record?.result).toContain("工具回执");
	});

	it("fork 快照包含最新用户要求且不超过上限", async () => {
		const host = fixture({
			policy: { roles, fork: true, limits: { forkChars: 600 } },
			parent: ({ context }) =>
				last(context)?.role === "toolResult"
					? text("结束")
					: toolCall("c-fork", SUBAGENT_TOOL_NAME, { agent: "scout", task: "照最新要求做", context: "fork" }),
			child: childEcho,
		});
		await host.submit(`早先的讨论${"旧".repeat(800)}`);
		await host.submit("最新要求：只看第三章");
		const input = plain(body(host.childCalls().at(-1)?.context as TranscriptContext)[0]);
		expect(input).toContain("最新要求：只看第三章");
		expect(input).toContain("任务：\n照最新要求做");
		const snapshot = input.slice(0, input.indexOf("\n\n任务："));
		expect(snapshot.length).toBeLessThanOrEqual(600 + 80);
	});

	it("未指定模型沿用父模型；允许的模型按指定运行；不允许的模型整批拒绝", async () => {
		const host = fixture({
			policy: { roles, models: ["strong"] },
			parent: ({ context }) => {
				const results = body(context).filter(({ role }) => role === "toolResult").length;
				if (results === 0)
					return toolCall("c-m1", SUBAGENT_TOOL_NAME, {
						tasks: [
							{ agent: "scout", task: "默认模型" },
							{ agent: "scout", task: "强模型", model: "strong" },
						],
					});
				if (results === 1) return toolCall("c-m2", SUBAGENT_TOOL_NAME, { agent: "scout", task: "其他", model: "other" });
				return text("结束");
			},
			child: childEcho,
		});
		expect(await host.submit("选模型")).toMatchObject({ status: "succeeded" });
		const byTask = Object.fromEntries(host.childCalls().map(({ context, model: id }) => [plain(body(context)[0]), id]));
		expect(byTask).toEqual({ 默认模型: "controlled", 强模型: "strong" });
		const records = await host.client.listSubagents(session);
		expect(records).toHaveLength(2);
		expect(records.map(({ link }) => link.model)).toEqual([undefined, "strong"]);
		const rejected = body(host.parentCalls().at(-1)?.context as TranscriptContext).at(-1);
		expect(rejected?.role === "toolResult" && rejected.isError && plain(rejected)).toContain("不允许为子代理指定模型");
	});

	it("推理档位：宿主声明了档位才提供参数，按任务记在关联上交给宿主授权；名单外的经参数校验整批拒绝", async () => {
		const host = fixture({
			policy: { roles, thinking: ["low", "high"] },
			parent: ({ context }) => {
				const results = body(context).filter(({ role }) => role === "toolResult").length;
				if (results === 0)
					return toolCall("c-t1", SUBAGENT_TOOL_NAME, {
						tasks: [
							{ agent: "scout", task: "默认档位" },
							{ agent: "scout", task: "高档", thinking: "high" },
						],
					});
				if (results === 1) return toolCall("c-t2", SUBAGENT_TOOL_NAME, { agent: "scout", task: "超出", thinking: "max" });
				return text("结束");
			},
			child: childEcho,
		});
		expect(await host.submit("选档位")).toMatchObject({ status: "succeeded" });
		const parameters = (context: TranscriptContext) =>
			(
				getCurrentTools(context.messages).find(({ name }) => name === SUBAGENT_TOOL_NAME)?.parameters as {
					properties: Record<string, unknown>;
				}
			).properties;
		expect(parameters(host.parentCalls()[0]?.context as TranscriptContext).thinking).toMatchObject({
			enum: ["low", "high"],
		});
		const byTask = Object.fromEntries(
			host.childCalls().map(({ context, parent }) => [plain(body(context)[0]), parent?.thinking]),
		);
		expect(byTask).toEqual({ 默认档位: undefined, 高档: "high" });
		const records = await host.client.listSubagents(session);
		expect(records.map(({ link }) => link.thinking).sort()).toEqual(["high", undefined]);
		// 名单外的档位：一个也不派出。
		expect(host.childCalls()).toHaveLength(2);
		const rejected = body(host.parentCalls().at(-1)?.context as TranscriptContext).at(-1);
		expect(rejected?.role === "toolResult" && rejected.isError).toBe(true);

		const plainHost = fixture({ policy: { roles }, parent: () => text("结束"), child: childEcho });
		await plainHost.submit("没声明档位");
		expect(parameters(plainHost.parentCalls()[0]?.context as TranscriptContext).thinking).toBeUndefined();
	});

	it("宿主执行器经 context.tools 取得子代理工具；未声明时不提供", async () => {
		const seen: (readonly AgentTool[] | undefined)[] = [];
		const execution = (scope: SessionScope): SessionGrant => ({
			workspaceId: "workspace-a",
			...(scope.sessionId === session && { subagents: { roles } }),
			createExecution(context): RuntimeExecution {
				seen.push(context.tools);
				const messages = [...context.messages];
				return {
					async prompt(input) {
						messages.push({ role: "user", content: input, timestamp: Date.now() });
					},
					subscribe: () => () => undefined,
					abort: () => undefined,
					waitForIdle: async () => undefined,
					getMessages: () => messages,
				};
			},
		});
		const host = fixture({ parent: () => text(""), child: () => text(""), execution });
		await host.submit("宿主执行器");
		const { requestId } = await host.client.submit("plain-session", "未声明");
		await host.until((event) => event.type === "terminal" && event.requestId === requestId);
		expect(seen[0]?.map(({ name }) => name)).toEqual([SUBAGENT_TOOL_NAME]);
		expect(seen[1]).toBeUndefined();
	});

	it("中途汇报：父会话运行中排入当前运行，父模型下一步看到；子会话有汇报工具", async () => {
		const reported = deferred();
		const probe: AgentTool = {
			name: "probe",
			label: "probe",
			description: "其他工作",
			parameters: { type: "object", properties: {}, additionalProperties: false },
			execute: async () => {
				await reported.promise;
				return { content: [{ type: "text", text: "其他工作完成" }], details: undefined };
			},
		};
		const host = fixture({
			policy: { roles, report: true },
			tools: (scope) => (scope.parent ? [] : [probe]),
			parent: ({ context }) => {
				const all = allText(context);
				if (all.includes("此前派出的子代理已有结果")) return text("结果已汇总");
				if (all.includes("发现 A 表缺列")) return text("看到提问");
				if (toolResultText(context).includes("已派出")) return toolCall("call-probe", "probe", {});
				return toolCall("call-async", SUBAGENT_TOOL_NAME, { agent: "scout", task: "调研", mode: "async" });
			},
			child: ({ context }) => {
				if (last(context)?.role === "toolResult") {
					reported.resolve();
					return text(`完成：${toolResultText(context)}`);
				}
				return toolCall("r-1", SUBAGENT_REPORT_TOOL_NAME, { message: "发现 A 表缺列", kind: "question" });
			},
		});
		expect(await host.submit("边派边做")).toMatchObject({ status: "succeeded" });
		const seen = host.parentCalls().find(({ context }) => allText(context).includes("发现 A 表缺列"));
		expect(seen && allText(seen.context)).toContain("提问");
		expect(getCurrentTools(host.childCalls()[0]?.context.messages ?? []).map(({ name }) => name)).toContain(
			SUBAGENT_REPORT_TOOL_NAME,
		);
		const [record] = await host.client.listSubagents(session);
		expect(record).toMatchObject({
			status: "succeeded",
			result: "完成：已发给主代理，继续你的任务；最终结果仍写在最后的回复里。",
			reports: [{ kind: "question", text: "发现 A 表缺列", delivered: true }],
		});
		// 汇报已进上下文，下次请求不再重复带入。
		expect(await host.submit("再问")).toMatchObject({ status: "succeeded" });
		const next = host.parentCalls().at(-1)?.context as TranscriptContext;
		expect(body(next).filter((message) => plain(message).includes("发现 A 表缺列"))).toHaveLength(1);
	});

	it("中途汇报：父会话空闲时记下，下次请求开头带入；未声明时子会话没有汇报工具", async () => {
		const idle = deferred();
		const host = fixture({
			policy: { roles, modes: ["foreground", "background"], report: true },
			parent: ({ context }) => {
				if (last(context)?.role === "user" && allText(context).includes("子代理的中途汇报")) return text("看到汇报");
				return last(context)?.role === "toolResult"
					? text("已派出")
					: toolCall("call-bg", SUBAGENT_TOOL_NAME, { agent: "scout", task: "长任务", mode: "background" });
			},
			child: async ({ context }) => {
				if (last(context)?.role === "toolResult") return text("完成");
				// 父请求结束后才汇报，父会话没有运行可排入。
				await idle.promise;
				return toolCall("r-1", SUBAGENT_REPORT_TOOL_NAME, { message: "进度过半" });
			},
		});
		expect(await host.submit("派个后台")).toMatchObject({ status: "succeeded" });
		idle.resolve();
		const [record] = await host.settledRecords(1);
		expect(record).toMatchObject({
			result: "完成",
			reports: [{ kind: "progress", text: "进度过半", delivered: false }],
		});
		expect(await host.submit("下一句")).toMatchObject({ status: "succeeded" });
		const messages = body(host.parentCalls().at(-1)?.context as TranscriptContext);
		const delivery = messages.findIndex((message) => plain(message).includes("子代理的中途汇报"));
		expect(plain(messages[delivery])).toContain("进度过半");
		expect(plain(messages[delivery])).toContain("此前派出的子代理已有结果");
		expect(plain(messages[delivery + 1])).toBe("下一句");
		expect(await host.client.listSubagents(session)).toMatchObject([{ delivered: true, reports: [{ delivered: true }] }]);

		const plainHost = fixture({
			policy: { roles },
			parent: ({ context }) =>
				last(context)?.role === "toolResult"
					? text("好")
					: toolCall("c", SUBAGENT_TOOL_NAME, { agent: "scout", task: "看" }),
			child: childEcho,
		});
		expect(await plainHost.submit("不开汇报")).toMatchObject({ status: "succeeded" });
		const tools = getCurrentTools(plainHost.childCalls()[0]?.context.messages ?? []).map(({ name }) => name);
		expect(tools).not.toContain(SUBAGENT_REPORT_TOOL_NAME);
	});

	it("工作流：前置成功后才开始并带上其结果，无依赖的并行，记录按启动顺序保存", async () => {
		const started: string[] = [];
		const finished: string[] = [];
		const host = fixture({
			policy: { roles, workflow: true },
			parent: ({ context }) =>
				last(context)?.role === "toolResult"
					? text("已汇总")
					: toolCall("call-wf", SUBAGENT_TOOL_NAME, {
							tasks: [
								{ id: "review", agent: "scout", task: "审查", after: ["build"] },
								{ id: "build", agent: "worker", task: "实现", title: "实现", after: ["scan"] },
								{ id: "scan", agent: "scout", task: "调研", title: "调研" },
								{ agent: "scout", task: "旁支" },
							],
						}),
			child: async ({ context }) => {
				const task = plain(body(context).find(({ role }) => role === "user")).split("\n")[0] ?? "";
				started.push(task);
				await new Promise((resolve) => setTimeout(resolve, 10));
				finished.push(task);
				return text(`产出：${task}`);
			},
		});
		expect(await host.submit("按步骤做")).toMatchObject({ status: "succeeded" });
		// 调研与旁支同时开始；实现在调研结束后，审查在实现结束后。
		expect(started.slice(0, 2).sort()).toEqual(["旁支", "调研"]);
		expect(started.indexOf("实现")).toBeGreaterThan(-1);
		expect(finished.indexOf("调研")).toBeLessThan(started.indexOf("实现"));
		expect(finished.indexOf("实现")).toBeLessThan(started.indexOf("审查"));
		const build = host.childCalls().find(({ context }) => plain(body(context)[0]).startsWith("实现"));
		const input = plain(body(build?.context as TranscriptContext)[0]);
		expect(input).toContain("【前置步骤结果】");
		expect(input).toContain("产出：调研");
		const records = await host.client.listSubagents(session);
		expect(records.map(({ task }) => task)).toEqual(["调研", "旁支", "实现", "审查"]);
		const scan = records[0]?.link.childId;
		expect(records[2]).toMatchObject({ stepId: "build", after: [scan], status: "succeeded" });
		expect(records.every(({ status }) => status === "succeeded")).toBe(true);
	});

	it("工作流：前置未成功的步骤不运行；重复编号、未知引用、循环与未开放时整批拒绝", async () => {
		const attempts: Record<string, unknown>[] = [
			{
				tasks: [
					{ id: "a", agent: "scout", task: "会失败", title: "第一步" },
					{ id: "b", agent: "scout", task: "依赖失败", after: ["a"] },
				],
			},
			{
				tasks: [
					{ id: "a", agent: "scout", task: "一" },
					{ id: "a", agent: "scout", task: "二" },
				],
			},
			{ tasks: [{ id: "a", agent: "scout", task: "一", after: ["x"] }] },
			{
				tasks: [
					{ id: "a", agent: "scout", task: "一", after: ["b"] },
					{ id: "b", agent: "scout", task: "二", after: ["a"] },
				],
			},
			{ agent: "scout", task: "单个", after: ["a"] },
		];
		const host = fixture({
			policy: { roles, workflow: true },
			parent: ({ context }) => {
				const index = body(context).filter(({ role }) => role === "toolResult").length;
				const args = attempts[index];
				return args ? toolCall(`call-${index}`, SUBAGENT_TOOL_NAME, args) : text("结束");
			},
			child: ({ context }) => {
				if (plain(body(context)[0]) === "会失败") throw new Error("模型失败");
				return childEcho({ context } as Turn);
			},
		});
		expect(await host.submit("试工作流")).toMatchObject({ status: "succeeded" });
		const results = body(host.parentCalls().at(-1)?.context as TranscriptContext).filter(
			(message) => message.role === "toolResult",
		);
		expect(results).toHaveLength(5);
		expect(plain(results[0])).toContain("前置步骤「第一步」未完成，未运行");
		expect(results.slice(1).every((message) => message.role === "toolResult" && message.isError)).toBe(true);
		expect(plain(results[1])).toContain("步骤 id 重复");
		expect(plain(results[2])).toContain("不存在的步骤");
		expect(plain(results[3])).toContain("循环依赖");
		expect(host.childCalls().map(({ context }) => plain(body(context)[0]))).toEqual(["会失败"]);
		const records = await host.client.listSubagents(session);
		expect(records).toHaveLength(2);
		expect(records[1]).toMatchObject({ status: "failed", failure: { message: "前置步骤「第一步」未完成，未运行" } });

		const closed = fixture({
			policy: { roles },
			parent: ({ context }) =>
				last(context)?.role === "toolResult"
					? text("结束")
					: toolCall("c", SUBAGENT_TOOL_NAME, { tasks: [{ id: "a", agent: "scout", task: "一" }] }),
			child: childEcho,
		});
		expect(await closed.submit("未开放")).toMatchObject({ status: "succeeded" });
		const rejected = body(closed.parentCalls().at(-1)?.context as TranscriptContext).at(-1);
		expect(rejected?.role === "toolResult" && rejected.isError).toBe(true);
		expect(closed.childCalls()).toHaveLength(0);
	});
});
