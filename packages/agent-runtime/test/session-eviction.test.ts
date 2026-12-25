import {
	type Api,
	type AssistantMessage,
	createAssistantMessageEventStream,
	type Message,
	type Model,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
	createAgentRuntime,
	type RuntimeEvent,
	type RuntimeSubject,
	type SessionCachePolicy,
	type SessionScope,
	type SessionSnapshot,
	type SessionStore,
	SUBAGENT_TOOL_NAME,
	type SubagentPolicy,
} from "@flower-ai/agent-runtime";
import { describe, expect, it } from "vitest";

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

const serviceSubject: RuntimeSubject = { kind: "service", id: "release-agent" };
const otherSubject: RuntimeSubject = { kind: "employee", id: "emp-1" };

type Content = AssistantMessage["content"];
type Turn = {
	scope: SessionScope;
	context: TranscriptContext;
	sessionId?: string;
	signal?: AbortSignal;
};
type Script = (turn: Turn) => Content | Promise<Content>;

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

function plain(message: Message | undefined): string {
	if (!message) return "";
	if (typeof message.content === "string") return message.content;
	return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
}

function storageKey(scope: SessionScope): string {
	return JSON.stringify([scope.host, scope.subject.kind, scope.subject.id, scope.sessionId, scope.parent?.sessionId]);
}

function createHarness(options: {
	sessionCache?: SessionCachePolicy;
	script?: Script;
	subagents?: SubagentPolicy;
	canAuthorize?: (scope: SessionScope) => boolean;
	shouldFailSave?: (scope: SessionScope, snapshot: SessionSnapshot) => boolean;
	emitDelta?: boolean;
	/** 正文输出后、结束前等待：用来停在运行中途，等到正文的定时存盘。 */
	afterDelta?: (signal?: AbortSignal) => Promise<void>;
}) {
	const data = new Map<string, SessionSnapshot>();
	const loadCounts = new Map<string, number>();
	const providerSessions = new Map<string, string[]>();
	const seenMessages = new Map<string, string[][]>();
	const events: RuntimeEvent[] = [];
	const waiters = new Map<string, (event: RuntimeEvent) => void>();

	const store: SessionStore = {
		async load(scope) {
			const key = storageKey(scope);
			loadCounts.set(key, (loadCounts.get(key) ?? 0) + 1);
			const saved = data.get(key);
			return saved ? structuredClone(saved) : undefined;
		},
		async save(scope, snapshot) {
			if (options.shouldFailSave?.(scope, snapshot)) throw new Error("模拟瞬态存储故障");
			data.set(storageKey(scope), structuredClone(snapshot));
		},
	};

	const script: Script = options.script ?? (({ context }) => text(`回复:${plain(body(context).at(-1))}`));

	const runtime = createAgentRuntime({
		host: "eviction-test",
		store,
		sessionCache: options.sessionCache,
		authorize(scope) {
			if (options.canAuthorize && !options.canAuthorize(scope)) return undefined;
			return {
				workspaceId: "ws-prod",
				model,
				systemPrompt: "测试系统提示",
				tools: [],
				subagents: scope.parent ? undefined : options.subagents,
				streamFn(currentModel, context, streamOptions) {
					const stream = createAssistantMessageEventStream();
					const sessionKey = scope.sessionId;
					const sid = streamOptions?.sessionId;
					if (sid) providerSessions.set(sessionKey, [...(providerSessions.get(sessionKey) ?? []), sid]);
					seenMessages.set(sessionKey, [...(seenMessages.get(sessionKey) ?? []), body(context).map(plain)]);
					void (async () => {
						const content = await script({
							scope,
							context,
							sessionId: sid,
							signal: streamOptions?.signal,
						});
						const stopReason = streamOptions?.signal?.aborted
							? "aborted"
							: content.some((part) => part.type === "toolCall")
								? "toolUse"
								: "stop";
						const message: AssistantMessage = {
							role: "assistant",
							api: currentModel.api,
							provider: currentModel.provider,
							model: currentModel.id,
							timestamp: Date.now(),
							stopReason,
							content,
							usage: {
								input: 10,
								output: 5,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 15,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
						};
						stream.push({ type: "start", partial: message });
						if (options.emitDelta && stopReason === "stop") {
							const delta = plain(message);
							stream.push({ type: "text_start", contentIndex: 0, partial: message });
							stream.push({ type: "text_delta", contentIndex: 0, delta, partial: message });
							stream.push({ type: "text_end", contentIndex: 0, content: delta, partial: message });
							await options.afterDelta?.(streamOptions?.signal);
						}
						stream.push({ type: "done", reason: stopReason, message });
						stream.end();
					})();
					return stream;
				},
			};
		},
	});

	const bind = (subject: RuntimeSubject, extra?: (event: RuntimeEvent) => void) =>
		runtime.bindSubject(subject, (event) => {
			events.push(event);
			extra?.(event);
			if (event.type === "terminal" && !event.parent) {
				const done = waiters.get(event.requestId);
				if (done) {
					waiters.delete(event.requestId);
					done(event);
				}
			}
		});

	const client = bind(serviceSubject);

	const runTurn = async (sessionId: string, input: string, target = client): Promise<RuntimeEvent> => {
		const done = deferred<RuntimeEvent>();
		const record = await target.submit(sessionId, input);
		const already = events.find((e) => e.type === "terminal" && !e.parent && e.requestId === record.requestId);
		if (already) return already;
		waiters.set(record.requestId, done.resolve);
		return done.promise;
	};

	const loadsOf = (sessionId: string, subject: RuntimeSubject = serviceSubject, parentSessionId?: string) => {
		const key = JSON.stringify(["eviction-test", subject.kind, subject.id, sessionId, parentSessionId]);
		return loadCounts.get(key) ?? 0;
	};

	return { runtime, client, bind, runTurn, loadsOf, providerSessions, seenMessages, events };
}

describe("空闲会话内存驱逐", () => {
	it("超出 maxIdleSessions 时按 LRU 驱逐最久未用的空闲会话，下次访问无缝从存储恢复并保持 providerSessionId", async () => {
		const harness = createHarness({ sessionCache: { maxIdleSessions: 2 } });

		await harness.runTurn("s1", "第一问");
		await harness.runTurn("s2", "第二问");
		expect(harness.loadsOf("s1")).toBe(1);
		expect(harness.loadsOf("s2")).toBe(1);

		// 访问 s1 刷新其 LRU 位置，s2 变为最久未用
		await harness.client.getSession("s1");
		expect(harness.loadsOf("s1")).toBe(1);

		// s3 跑完后空闲数达到 3，超出上限 2，最久未用的 s2 应被驱逐
		await harness.runTurn("s3", "第三问");

		// s1 和 s3 仍在内存，不触发 store.load
		await harness.client.getSession("s1");
		await harness.client.getSession("s3");
		expect(harness.loadsOf("s1")).toBe(1);
		expect(harness.loadsOf("s3")).toBe(1);

		// s2 已被驱逐，再次提交时从 store.load 恢复历史，并沿用同一 providerSessionId
		const terminal = await harness.runTurn("s2", "续问");
		expect(terminal).toMatchObject({ type: "terminal", status: "succeeded" });
		expect(harness.loadsOf("s2")).toBe(2);
		const s2Turns = harness.seenMessages.get("s2") ?? [];
		expect(s2Turns[1]).toEqual(["第二问", "回复:第二问", "续问"]);
		const s2Ids = harness.providerSessions.get("s2") ?? [];
		expect(s2Ids).toHaveLength(2);
		expect(s2Ids[0]).toBe(s2Ids[1]);
	});

	it("maxIdleSessions 为 0 时空闲后立即释放内存，但绝不驱逐正在运行的活动会话", async () => {
		const hold = deferred<void>();
		const started = deferred<void>();
		const harness = createHarness({
			sessionCache: { maxIdleSessions: 0 },
			script: async ({ scope, context }) => {
				if (scope.sessionId === "active") {
					started.resolve();
					await hold.promise;
				}
				return text(`完成:${plain(body(context).at(-1))}`);
			},
		});

		const activeRun = harness.runTurn("active", "长任务");
		await started.promise;

		// 期间其它会话跑完即驱逐，不应影响正在运行的 active
		await harness.runTurn("short", "短任务");
		await new Promise((done) => setTimeout(done, 0));
		expect(harness.loadsOf("short")).toBe(1);
		await harness.client.getSession("short");
		expect(harness.loadsOf("short")).toBe(2);

		// active 在运行期间不能被驱逐
		expect(await harness.client.evictSession("active")).toBe(false);
		hold.resolve();
		expect(await activeRun).toMatchObject({ type: "terminal", status: "succeeded" });
		await new Promise((done) => setTimeout(done, 0));

		// active 结束后空闲，应立即被 maxIdleSessions=0 驱逐
		await harness.client.getSession("active");
		expect(harness.loadsOf("active")).toBe(2);
	});

	it("超过 idleTtlMs 后自动驱逐空闲会话，期间访问推迟过期且不影响运行中会话", async () => {
		const harness = createHarness({ sessionCache: { maxIdleSessions: 16, idleTtlMs: 45 } });

		await harness.runTurn("ttl-s", "问一次");
		expect(harness.loadsOf("ttl-s")).toBe(1);

		// 20ms 时仍在 TTL 内，命中内存缓存
		await new Promise((done) => setTimeout(done, 20));
		await harness.client.getSession("ttl-s");
		expect(harness.loadsOf("ttl-s")).toBe(1);

		// 再等 70ms 超过 TTL，触发自动驱逐
		await new Promise((done) => setTimeout(done, 70));
		await harness.client.getSession("ttl-s");
		expect(harness.loadsOf("ttl-s")).toBe(2);
	});

	it("evictSession 支持显式释放、terminal 回调内释放、主体隔离，且不依赖仍有效的授权", async () => {
		let allow = true;
		let evictedInCallback: Promise<boolean> | undefined;
		const harness = createHarness({
			canAuthorize: () => allow,
		});
		const clientWithHook = harness.bind(serviceSubject, (event) => {
			if (event.type === "terminal" && !event.parent && event.sessionId === "in-cb") {
				evictedInCallback = clientWithHook.evictSession("in-cb");
			}
		});
		const otherClient = harness.bind(otherSubject);

		// terminal 回调里直接调用 evictSession，应等串行尾步收尾后成功驱逐
		await harness.runTurn("in-cb", "触发回调驱逐", clientWithHook);
		expect(await evictedInCallback).toBe(true);
		expect(await clientWithHook.evictSession("in-cb")).toBe(false);
		await clientWithHook.getSession("in-cb");
		expect(harness.loadsOf("in-cb")).toBe(2);

		// 主体隔离：otherSubject 不能驱逐 serviceSubject 的会话
		await harness.runTurn("owned", "主体的会话");
		expect(await otherClient.evictSession("owned")).toBe(false);
		await harness.client.getSession("owned");
		expect(harness.loadsOf("owned")).toBe(1);

		// 宿主先撤销授权（例如删除会话场景），evictSession 仍可释放内存不报 denied
		allow = false;
		expect(await harness.client.evictSession("owned")).toBe(true);
		expect(await harness.client.evictSession("owned")).toBe(false);
		expect(await harness.client.evictSession("never-existed")).toBe(false);
	});

	it("后台子代理运行期间保护父会话不被驱逐，子代理结束后父子均释放且下次请求正常送达结果", async () => {
		const childGate = deferred<void>();
		const childStarted = deferred<void>();
		let spawned = false;

		const harness = createHarness({
			sessionCache: { maxIdleSessions: 0 },
			subagents: {
				roles: [{ name: "scout", description: "只读调研" }],
				modes: ["foreground", "async", "background"],
			},
			script: async ({ scope, context }) => {
				if (scope.parent) {
					childStarted.resolve();
					await childGate.promise;
					return text("子代理调研结论:ACK 正常");
				}
				const prompt = plain(body(context).at(-1));
				if (!spawned && prompt === "启动调研") {
					spawned = true;
					return toolCall("call-sub-1", SUBAGENT_TOOL_NAME, {
						agent: "scout",
						task: "检查线上 ACK",
						mode: "background",
					});
				}
				return text(`父回复:${body(context).map(plain).join(" | ")}`);
			},
		});

		const first = await harness.runTurn("parent-mr", "启动调研");
		expect(first).toMatchObject({ type: "terminal", status: "succeeded" });
		await childStarted.promise;

		// 后台子代理还在运行：即便 maxIdleSessions=0，父会话也不得被驱逐，显式 evictSession 也应返回 false
		expect(await harness.client.evictSession("parent-mr")).toBe(false);
		const [sub] = await harness.client.listSubagents("parent-mr");
		expect(sub).toBeDefined();
		expect(harness.loadsOf("parent-mr")).toBe(1);

		// 放行后台子代理并等待其写回父快照完成
		childGate.resolve();
		for (let attempt = 0; attempt < 40; attempt += 1) {
			const [latest] = await harness.client.listSubagents("parent-mr");
			if (latest?.status === "succeeded") break;
			await new Promise((done) => setTimeout(done, 10));
		}

		// 子代理结束后，父会话与子会话都可被驱逐；再次发起父请求会从存储恢复并把后台结果注入模型
		const second = await harness.runTurn("parent-mr", "进入部署阶段");
		expect(second).toMatchObject({ type: "terminal", status: "succeeded" });
		expect(harness.loadsOf("parent-mr")).toBeGreaterThanOrEqual(2);
		const parentTurns = harness.seenMessages.get("parent-mr") ?? [];
		expect(parentTurns.at(-1)?.join("\n")).toContain("子代理调研结论:ACK 正常");
	});

	it("显式 evictSession 同时释放父会话与已结束的子会话缓存", async () => {
		let spawned = false;
		const harness = createHarness({
			subagents: {
				roles: [{ name: "scout", description: "只读调研" }],
				modes: ["foreground"],
			},
			script: ({ scope, context }) => {
				if (scope.parent) return text("子代理已完成");
				const prompt = plain(body(context).at(-1));
				if (!spawned && prompt === "派前台子代理") {
					spawned = true;
					return toolCall("call-fg-1", SUBAGENT_TOOL_NAME, {
						agent: "scout",
						task: "查一下",
						mode: "foreground",
					});
				}
				return text("父已完成");
			},
		});

		const done = await harness.runTurn("p-fg", "派前台子代理");
		expect(done).toMatchObject({ type: "terminal", status: "succeeded" });
		const [sub] = await harness.client.listSubagents("p-fg");
		expect(sub?.status).toBe("succeeded");
		const childId = sub?.link.childId as string;

		// 驱逐前父会话和子会话均在内存缓存中
		const parentLoadsBefore = harness.loadsOf("p-fg");
		const childLoadsBefore = harness.loadsOf(childId, serviceSubject, "p-fg");
		await harness.client.getSubagent("p-fg", childId);
		expect(harness.loadsOf("p-fg")).toBe(parentLoadsBefore);
		expect(harness.loadsOf(childId, serviceSubject, "p-fg")).toBe(childLoadsBefore);

		// 调用一次 evictSession("p-fg")，父子内存缓存应一并释放
		expect(await harness.client.evictSession("p-fg")).toBe(true);
		expect(await harness.client.evictSession("p-fg")).toBe(false);

		// 再次读取子代理详情时，父会话和子会话都会从 SessionStore 重新加载
		const childSnap = await harness.client.getSubagent("p-fg", childId);
		expect(childSnap.requests).toHaveLength(1);
		expect(harness.loadsOf("p-fg")).toBe(parentLoadsBefore + 1);
		expect(harness.loadsOf(childId, serviceSubject, "p-fg")).toBe(childLoadsBefore + 1);
	});

	it("流式保存瞬态故障不产生未处理拒绝、不自动驱逐，存储恢复后可借 evictSession 干净重读恢复", async () => {
		let failDeltaSave = true;
		const harness = createHarness({
			sessionCache: { maxIdleSessions: 0 },
			emitDelta: true,
			// 正文合并存盘：模型停在中途，直到定时存盘失败中止运行。
			afterDelta: async (signal) => {
				if (!failDeltaSave || signal?.aborted) return;
				await new Promise<void>((done) => signal?.addEventListener("abort", () => done(), { once: true }));
			},
			shouldFailSave: (_scope, snapshot) => {
				const latest = snapshot.requests.at(-1);
				// 仅在流式正文落盘时模拟瞬态存储故障，入队和启动已成功提交
				return failDeltaSave && latest?.status === "running" && latest.text.length > 0;
			},
		});

		await harness.client.submit("fault-s", "触发流式保存失败");

		// 等待后台故障落定：访问应持续报 storage 错误，不能被 maxIdleSessions=0 自动静默清除
		let faulted = false;
		for (let attempt = 0; attempt < 200; attempt += 1) {
			try {
				await harness.client.getSession("fault-s");
			} catch (error) {
				if ((error as { code?: string }).code === "storage") {
					faulted = true;
					break;
				}
			}
			await new Promise((done) => setTimeout(done, 10));
		}
		expect(faulted).toBe(true);
		await expect(harness.client.getSession("fault-s")).rejects.toMatchObject({ code: "storage" });

		// 模拟存储恢复后，显式 evictSession 清理已停稳的故障缓存
		failDeltaSave = false;
		let evicted = false;
		for (let attempt = 0; attempt < 40; attempt += 1) {
			if (await harness.client.evictSession("fault-s")) {
				evicted = true;
				break;
			}
			await new Promise((done) => setTimeout(done, 10));
		}
		expect(evicted).toBe(true);

		// 再次读取时从 SessionStore 恢复：原运行中请求按崩溃恢复语义标为 interrupted，新请求正常执行
		const recovered = await harness.client.getSession("fault-s");
		expect(recovered.requests[0]?.status).toBe("interrupted");
		const next = await harness.runTurn("fault-s", "存储恢复后的新提问");
		expect(next).toMatchObject({ type: "terminal", status: "succeeded" });
	});

	it("子代理 wait 被父请求取消时立即收敛并清理等待定时器与监听", async () => {
		const childGate = deferred<void>();
		const childStarted = deferred<void>();
		const waiting = deferred<void>();
		let step = 0;
		let childId = "";

		const harness = createHarness({
			subagents: {
				roles: [{ name: "scout", description: "只读调研" }],
				modes: ["background"],
			},
			script: async ({ scope, context }) => {
				if (scope.parent) {
					childStarted.resolve();
					await childGate.promise;
					return text("后台结束");
				}
				step += 1;
				if (step === 1) {
					return toolCall("call-bg", SUBAGENT_TOOL_NAME, {
						agent: "scout",
						task: "长任务",
						mode: "background",
					});
				}
				if (step === 2) {
					const match = /childId=(\S+)/.exec(plain(body(context).at(-1)));
					childId = match?.[1] ?? "";
					waiting.resolve();
					return toolCall("call-wait", SUBAGENT_TOOL_NAME, {
						action: "wait",
						childId,
						waitSeconds: 60,
					});
				}
				return text("结束");
			},
		});

		const run = await harness.client.submit("wait-cancel", "派后台并等待");
		await waiting.promise;
		await childStarted.promise;
		// 稍等让 wait 进入 idle() 阻塞，然后取消父运行，应立即结束而非等 60 秒
		await new Promise((done) => setTimeout(done, 20));
		const current = await harness.client.getSession("wait-cancel");
		const runId = current.requests.find((r) => r.requestId === run.requestId)?.runId as string;
		const start = Date.now();
		await harness.client.cancelRunning("wait-cancel", runId);

		let terminal: RuntimeEvent | undefined;
		for (let attempt = 0; attempt < 50; attempt += 1) {
			terminal = harness.events.find((e) => e.type === "terminal" && !e.parent && e.requestId === run.requestId);
			if (terminal) break;
			await new Promise((done) => setTimeout(done, 10));
		}
		expect(terminal).toMatchObject({ type: "terminal", status: "cancelled" });
		expect(Date.now() - start).toBeLessThan(2000);

		childGate.resolve();
		await harness.client.controlSubagent("wait-cancel", { action: "stop" });
	});
});
