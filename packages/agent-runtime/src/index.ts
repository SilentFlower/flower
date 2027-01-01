import { createHash, randomUUID } from "node:crypto";
import {
	Agent,
	type AgentEvent,
	type AgentMessage,
	type AgentTool,
	type StreamFn,
} from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ImageContent, TextContent } from "@earendil-works/pi-ai";
import {
	checkpointWithin,
	compactHistory,
	createContextWindow,
	estimateRuntimeUsage,
	modelMessages,
} from "./context-window.js";
import { RuntimeError } from "./errors.js";
import {
	deliveredReports,
	deliveryMessage,
	describeSubagentCall,
	isSettled,
	resolveLimits,
	SUBAGENT_TOOL_NAME,
	SubagentCoordinator,
	validRoles,
} from "./subagents.js";
import type {
	AgentRuntime,
	ContextCheckpoint,
	RecordedTurn,
	RequestRecord,
	RuntimeAttachment,
	RuntimeContextUsage,
	RuntimeEvent,
	RuntimeExecution,
	RuntimeExecutionContext,
	RuntimeOptions,
	RuntimeSubject,
	SessionCachePolicy,
	SessionGrant,
	SessionScope,
	SessionSnapshot,
	SteerRecord,
	StoredSessionSnapshot,
	SubagentControl,
	SubagentLink,
	SubagentPolicy,
	SubagentRecord,
	TerminalStatus,
	ToolDescription,
	ToolStep,
} from "./types.js";

export { CONTEXT_FULL_MESSAGE } from "./context-window.js";
export { RuntimeError } from "./errors.js";
export { SUBAGENT_REPORT_TOOL_NAME, SUBAGENT_TOOL_NAME } from "./subagents.js";
export type {
	AgentRuntime,
	CompactionPolicy,
	ContextCheckpoint,
	ExternalOperation,
	FailureCode,
	RecordedTurn,
	RequestRecord,
	RequestStatus,
	RuntimeAttachment,
	RuntimeContextUsage,
	RuntimeEvent,
	RuntimeExecution,
	RuntimeExecutionContext,
	RuntimeFailure,
	RuntimeModelStream,
	RuntimeOptions,
	RuntimeSubject,
	SessionCachePolicy,
	SessionGrant,
	SessionScope,
	SessionSnapshot,
	SessionStore,
	SteerRecord,
	StoredSessionSnapshot,
	SubagentControl,
	SubagentLimits,
	SubagentLink,
	SubagentMode,
	SubagentPolicy,
	SubagentRecord,
	SubagentReport,
	SubagentRole,
	SubagentStatus,
	SubjectRuntime,
	TerminalStatus,
	ToolDescription,
	ToolResult,
	ToolStep,
} from "./types.js";

type EventBody<T extends RuntimeEvent = RuntimeEvent> = T extends RuntimeEvent
	? Omit<T, "sessionId" | "requestId" | "runId" | "sequence" | "at">
	: never;
type Notification = readonly [RequestRecord, EventBody];
type Observer = (event: RuntimeEvent) => void;
type PendingSteer = Pick<SteerRecord, "steerId" | "input" | "attachments">;
/** 当前运行的取消、执行体与待送达插话。 */
interface ActiveRun {
	runId: string;
	controller: AbortController;
	execution?: RuntimeExecution;
	/** 本轮正在使用的压缩检查点，运行中自动压缩后随之变化；宿主自带执行体时没有。 */
	checkpoint?: () => ContextCheckpoint | undefined;
	/** 已排入执行体、尚未送达的插话，顺序与执行体队列一致。 */
	steering: PendingSteer[];
	/** 插话按提交顺序逐条排入执行体，附件读取较慢的插话不会被后来者越过。 */
	steerTail: Promise<void>;
	/** 本轮请求自身的用户消息是否已开始。 */
	prompted: boolean;
	/** 新一条助手消息已开始、还没收到它的正文：第一片正文前要与前面的正文隔开。 */
	fresh?: boolean;
}

const DEFAULT_MAX_IDLE_SESSIONS = 256;
/** Node.js setTimeout 的 32 位有符号毫秒上限，超限会溢出回绕成 1ms。 */
const MAX_TIMER_MS = 2_147_483_647;

interface ResolvedCachePolicy {
	readonly maxIdleSessions: number;
	readonly idleTtlMs?: number;
}

/**
 * 规范化空闲会话驱逐策略：缺省最多保留 256 个空闲会话；非法数值按缺省处理。
 * @param policy 宿主传入的驱逐策略
 * @returns 生效的上限与超时
 */
function resolveCachePolicy(policy: SessionCachePolicy | undefined): ResolvedCachePolicy {
	const max = policy?.maxIdleSessions;
	const ttl = policy?.idleTtlMs;
	return {
		maxIdleSessions: Number.isSafeInteger(max) && (max as number) >= 0 ? (max as number) : DEFAULT_MAX_IDLE_SESSIONS,
		...(Number.isSafeInteger(ttl) && (ttl as number) > 0 ? { idleTtlMs: ttl as number } : {}),
	};
}

/**
 * 创建一个由宿主管理授权和存储的运行时。
 * @param options 宿主分区、授权入口与持久化能力
 * @returns 可绑定宿主已核验主体的运行时
 */
export function createAgentRuntime(options: RuntimeOptions): AgentRuntime {
	assertPresent(options.host);
	const host = options.host;
	const cache = resolveCachePolicy(options.sessionCache);
	const sessions = new Map<string, SessionRunner>();
	let sweepTimer: ReturnType<typeof setTimeout> | undefined;

	const touch = (key: string, runner: SessionRunner): void => {
		// 刷新 LRU 位置：Map 保持插入顺序，最近活跃的移至末尾，最久未用的留在头部。
		if (sessions.get(key) === runner) {
			sessions.delete(key);
			sessions.set(key, runner);
		}
	};

	const scheduleSweep = (): void => {
		if (sweepTimer) {
			clearTimeout(sweepTimer);
			sweepTimer = undefined;
		}
		if (cache.idleTtlMs === undefined) return;
		let earliest: number | undefined;
		for (const runner of sessions.values()) {
			const since = runner.idleAt();
			if (since !== undefined && (earliest === undefined || since < earliest)) earliest = since;
		}
		if (earliest === undefined) return;
		const delay = Math.min(MAX_TIMER_MS, Math.max(1, earliest + cache.idleTtlMs - Date.now()));
		sweepTimer = setTimeout(() => {
			sweepTimer = undefined;
			sweepIdle();
		}, delay);
		// 不阻止进程自然退出（CLI / 单测 / 一次性评审无需额外 close）。
		sweepTimer.unref?.();
	};

	const sweepIdle = (): void => {
		const now = Date.now();
		let idleCount = 0;
		// 先驱逐已过 TTL 的空闲会话，并统计剩余空闲数量。
		for (const [key, runner] of [...sessions.entries()]) {
			const since = runner.idleAt();
			if (since === undefined) continue;
			if (cache.idleTtlMs !== undefined && now - since >= cache.idleTtlMs) {
				sessions.delete(key);
				continue;
			}
			idleCount += 1;
		}
		// 超出 maxIdleSessions 时从 Map 头部（最久未活跃）依次驱逐空闲会话，活动会话永不驱逐。
		if (idleCount > cache.maxIdleSessions) {
			let excess = idleCount - cache.maxIdleSessions;
			for (const [key, runner] of [...sessions.entries()]) {
				if (excess <= 0) break;
				if (runner.idleAt() === undefined) continue;
				sessions.delete(key);
				excess -= 1;
			}
		}
		scheduleSweep();
	};

	const resolve = (scope: SessionScope, parentWorkspace?: string): SessionRunner => {
		// 顶层会话沿用原分区键，提供方会话标识保持不变；子会话另带父会话，避免与直接访问同 ID 的会话共用执行器。
		const parts = [host, scope.subject.kind, scope.subject.id, scope.sessionId];
		const key = JSON.stringify(scope.parent ? [...parts, scope.parent.sessionId] : parts);
		let runner = sessions.get(key);
		if (runner) {
			touch(key, runner);
			return runner;
		}
		runner = new SessionRunner(
			Object.freeze(scope),
			createHash("sha256").update(key).digest("hex"),
			options,
			resolve,
			parentWorkspace,
			() => {
				touch(key, runner as SessionRunner);
				sweepIdle();
			},
			() => {
				touch(key, runner as SessionRunner);
				if (cache.idleTtlMs !== undefined) scheduleSweep();
			},
		);
		sessions.set(key, runner);
		return runner;
	};

	const evict = async (subject: RuntimeSubject, sessionId: string): Promise<boolean> => {
		assertPresent(sessionId);
		const targets: Array<[string, SessionRunner]> = [];
		for (const [key, runner] of sessions.entries()) {
			if (runner.belongsTo(subject, sessionId)) targets.push([key, runner]);
		}
		if (!targets.length) return false;
		// 先尝试驱逐子会话，再驱逐父会话；只等待串行区里的微步骤收尾，不阻塞于活动模型运行。
		targets.sort(([, a], [, b]) => Number(b.isChild) - Number(a.isChild));
		let evicted = false;
		for (const [key, runner] of targets) {
			await runner.drainSerialized();
			if (sessions.get(key) === runner && runner.canEvictExplicitly()) {
				sessions.delete(key);
				evicted = true;
			}
		}
		if (evicted) scheduleSweep();
		return evicted;
	};

	return {
		bindSubject(subject, onEvent) {
			assertPresent(subject.id);
			if (subject.kind !== "service" && subject.kind !== "employee") {
				throw new RuntimeError("invalid-input", "主体类型无效");
			}
			const identity = Object.freeze({ id: subject.id, kind: subject.kind });
			const getRunner = (sessionId: string) => {
				assertPresent(sessionId);
				return resolve({ host, subject: identity, sessionId });
			};
			return {
				submit: (sessionId, input, attachments) => getRunner(sessionId).submit(input, onEvent, attachments),
				cancelQueued: (sessionId, requestId) => getRunner(sessionId).cancelQueued(requestId),
				cancelRunning: (sessionId, runId) => getRunner(sessionId).cancelRunning(runId),
				getSession: (sessionId) => getRunner(sessionId).getSession(),
				getContextUsage: (sessionId) => getRunner(sessionId).getContextUsage(),
				steer: (sessionId, runId, steerId, input, attachments) =>
					getRunner(sessionId).steer(runId, steerId, input, attachments),
				compact: (sessionId, signal) => getRunner(sessionId).compact(signal),
				appendTurn: (sessionId, turn) => getRunner(sessionId).appendTurn(turn),
				removeLastTurn: (sessionId, requestId) => getRunner(sessionId).removeLastTurn(requestId),
				listSubagents: (sessionId) => getRunner(sessionId).listSubagents(),
				getSubagent: (sessionId, childId) => getRunner(sessionId).getSubagent(childId),
				controlSubagent: (sessionId, control) => getRunner(sessionId).controlSubagent(control, onEvent),
				evictSession: (sessionId) => evict(identity, sessionId),
			};
		},
	};
}

/** 流式正文两次存盘的最短间隔，毫秒。 */
const textSaveInterval = 500;

/** 一个分区内串行提交快照，独立分区可以并行运行。 */
class SessionRunner {
	private tail = Promise.resolve();
	private snapshot?: SessionSnapshot;
	private fault?: RuntimeError;
	private readonly observers = new Map<string, Observer>();
	private active?: ActiveRun;
	private coordinator?: SubagentCoordinator;
	/** 正在执行中的公共入口计数（覆盖跨多次 serialize 的复合操作，防止中途被驱逐）。 */
	private leases = 0;
	/** 已排入或正在执行的 serialize 操作计数。 */
	private pending = 0;
	/** 最近一次进入完全空闲状态的时刻（毫秒时间戳）。 */
	private idleSince?: number;
	/** 正文已发给观察者、还没落盘时的存盘计时；任何一次提交都会带上最新正文并取消它。 */
	private textTimer?: ReturnType<typeof setTimeout>;
	/** 子会话本轮由父会话协调器提供的工具（如汇报），父会话每次取得子会话时设置。 */
	parentTools?: () => readonly AgentTool[];

	/**
	 * @param scope 会话分区；子会话带父子关联
	 * @param providerSessionId 交给模型提供方的稳定会话标识
	 * @param options 宿主配置
	 * @param resolve 取得其他会话（子会话）的执行器
	 * @param parentWorkspace 子会话必须沿用的父会话工作区
	 * @param onIdle 进入完全空闲态时的通知回调
	 * @param onBusy 从空闲重新进入活跃态时的通知回调
	 */
	constructor(
		private readonly scope: SessionScope,
		private readonly providerSessionId: string,
		private readonly options: RuntimeOptions,
		private readonly resolve: (scope: SessionScope, parentWorkspace?: string) => SessionRunner,
		private readonly parentWorkspace: string | undefined,
		private readonly onIdle: () => void,
		private readonly onBusy: () => void,
	) {}

	/** 是否为子会话。 */
	get isChild(): boolean {
		return Boolean(this.scope.parent);
	}

	/**
	 * 判断该执行器是否归属指定主体与父会话（包含顶层会话本身及其子会话）。
	 * @param subject 已核验主体
	 * @param sessionId 顶层会话 ID
	 * @returns 归属一致时为 true
	 */
	belongsTo(subject: RuntimeSubject, sessionId: string): boolean {
		if (this.scope.subject.kind !== subject.kind || this.scope.subject.id !== subject.id) return false;
		return this.scope.parent ? this.scope.parent.sessionId === sessionId : this.scope.sessionId === sessionId;
	}

	/**
	 * 是否处于可安全从内存自动驱逐的完全空闲状态。
	 * @returns 无在途操作、无活动运行、无排队请求、无活跃子代理且无存储故障时为 true
	 */
	isIdle(): boolean {
		return (
			this.leases === 0 &&
			this.pending === 0 &&
			!this.active &&
			!this.fault &&
			this.observers.size === 0 &&
			(!this.snapshot || queued(this.snapshot.requests).length === 0) &&
			!this.coordinator?.hasLive()
		);
	}

	/**
	 * 是否允许宿主通过 evictSession 显式释放内存缓存。
	 * 在 isIdle 基础上，额外允许清理已完全停稳（无在途操作、无活动运行、无活跃子代理）的存储故障会话，
	 * 以便宿主在存储恢复后重读 SessionStore，而不必重启整个服务进程。
	 * @returns 允许显式驱逐时为 true
	 */
	canEvictExplicitly(): boolean {
		if (this.isIdle()) return true;
		return Boolean(this.fault) && this.leases === 0 && this.pending === 0 && !this.active && !this.coordinator?.hasLive();
	}

	/**
	 * 返回空闲开始时刻；当前不空闲时为空。
	 * @returns 毫秒时间戳或 undefined
	 */
	idleAt(): number | undefined {
		return this.isIdle() ? this.idleSince : undefined;
	}

	/** 等待当前串行链里已在途的提交/调度微步骤收尾（不等待模型运行本身）。 */
	async drainSerialized(): Promise<void> {
		while (this.pending > 0) await this.tail;
	}

	submit(input: string, observer: Observer, attachments?: readonly RuntimeAttachment[]): Promise<RequestRecord> {
		return this.withLease(async () => {
			const refs = attachments?.map(({ id, name }) => {
				assertPresent(id);
				assertPresent(name);
				return { id, name };
			});
			return this.withAccess(async (snapshot) => {
				assertPresent(input);
				const position = queued(snapshot.requests).length + 1;
				const request: RequestRecord = {
					requestId: randomUUID(),
					workspaceId: snapshot.workspaceId,
					input,
					...(refs?.length ? { attachments: refs } : {}),
					status: "queued",
					text: "",
					toolResults: [],
				};
				snapshot.requests.push(request);
				this.observers.set(request.requestId, observer);
				try {
					await this.commit(snapshot, [[request, { type: "queued", position }]]);
				} catch (error) {
					this.observers.delete(request.requestId);
					throw error;
				}
				this.schedule();
				return structuredClone(request);
			});
		});
	}

	cancelQueued(requestId: string): Promise<RequestRecord> {
		return this.withLease(async () => {
			assertPresent(requestId);
			return this.withAccess(async (snapshot) => {
				const request = requireRequest(snapshot.requests.find((entry) => entry.requestId === requestId));
				if (request.status !== "queued") return request;
				const index = queued(snapshot.requests).indexOf(request);
				request.status = "cancelled";
				await this.commit(snapshot, [[request, { type: "terminal", status: "cancelled" }], ...positions(snapshot, index)]);
				this.observers.delete(requestId);
				return structuredClone(request);
			});
		});
	}

	cancelRunning(runId: string): Promise<RequestRecord> {
		return this.withLease(async () => {
			assertPresent(runId);
			return this.withAccess(async (snapshot) => {
				const request = requireRequest(snapshot.requests.find((entry) => entry.runId === runId));
				if (request.status !== "running") return request;
				request.status = "cancelling";
				await this.commit(snapshot, [[request, { type: "cancelling" }]]);
				this.active?.controller.abort();
				return structuredClone(request);
			});
		});
	}

	steer(runId: string, steerId: string, input: string, attachments?: readonly RuntimeAttachment[]): Promise<void> {
		return this.withLease(async () => {
			assertPresent(runId);
			assertPresent(steerId);
			const refs = attachments?.map(({ id, name }) => {
				assertPresent(id);
				assertPresent(name);
				return { id, name };
			});
			const { active, pending, queued } = await this.withAccess((snapshot) => {
				assertPresent(input);
				const request = requireRequest(snapshot.requests.find((entry) => entry.runId === runId));
				const active = this.active;
				if (request.status !== "running" || active?.runId !== runId) {
					throw new RuntimeError("invalid-input", "当前运行已结束，无法插话");
				}
				const execution = active.execution;
				if (!execution?.steer) throw new RuntimeError("invalid-input", "当前运行不支持插话");
				if (
					active.steering.some((entry) => entry.steerId === steerId) ||
					request.steers?.some((entry) => entry.steerId === steerId)
				) {
					throw new RuntimeError("invalid-input", "这条插话已经提交");
				}
				const pending: PendingSteer = { steerId, input, ...(refs?.length ? { attachments: refs } : {}) };
				active.steering.push(pending);
				// 附件读取可能较慢，放在串行区外，避免阻塞运行进度的提交。
				const queued = active.steerTail.then(() => execution.steer?.(input, pending.attachments));
				active.steerTail = queued.catch(() => undefined);
				return { active, pending, queued };
			}, false);
			try {
				await queued;
			} catch (error) {
				const index = active.steering.indexOf(pending);
				if (index >= 0) active.steering.splice(index, 1);
				throw error instanceof RuntimeError ? error : new RuntimeError("invalid-input", "插话未能送入当前运行");
			}
		});
	}

	compact(signal?: AbortSignal): Promise<boolean> {
		return this.withLease(async () => {
			const { grant, runId, controller, messages, checkpoint } = await this.withAccess((snapshot, grant) => {
				if (!("model" in grant)) throw new RuntimeError("invalid-input", "当前宿主不支持手动压缩");
				if (this.active || queued(snapshot.requests).length) {
					throw new RuntimeError("invalid-input", "会话正在运行，结束后再压缩");
				}
				// 占用活动位：压缩期间新请求只入队，不会与摘要并行改写检查点。
				const runId = `compact:${randomUUID()}`;
				const controller = new AbortController();
				this.active = { runId, controller, steering: [], steerTail: Promise.resolve(), prompted: true };
				return {
					grant,
					runId,
					controller,
					messages: structuredClone(snapshot.messages),
					checkpoint: snapshot.contextCheckpoint,
				};
			}, false);
			const abort = () => controller.abort();
			signal?.addEventListener("abort", abort, { once: true });
			if (signal?.aborted) abort();
			let next: ContextCheckpoint | undefined;
			let failure: unknown;
			try {
				next = await compactHistory(grant.model, grant.streamFn, messages, checkpoint, controller.signal);
			} catch (error) {
				failure = error;
			} finally {
				signal?.removeEventListener("abort", abort);
			}
			const changed = !failure && next !== undefined && next !== checkpoint;
			try {
				await this.serialize(async () => {
					if (this.active?.runId !== runId) return;
					try {
						if (changed && this.snapshot) {
							const snapshot = structuredClone(this.snapshot);
							snapshot.contextCheckpoint = next;
							await this.commit(snapshot, []);
						}
					} finally {
						this.active = undefined;
						if (this.snapshot && queued(this.snapshot.requests).length) this.schedule();
					}
				});
			} finally {
				if (this.active?.runId === runId) this.active = undefined;
			}
			if (failure) {
				if (controller.signal.aborted) throw new RuntimeError("invalid-input", "已取消压缩，原上下文保留");
				throw new RuntimeError("agent-error", failure instanceof Error ? failure.message : "会话摘要未完成");
			}
			return changed;
		});
	}

	appendTurn({ input, text, startedAt, endedAt }: RecordedTurn): Promise<RequestRecord> {
		return this.withLease(async () => {
			assertPresent(input);
			assertPresent(text);
			if (!Number.isSafeInteger(startedAt) || !Number.isSafeInteger(endedAt) || startedAt < 0 || endedAt < startedAt) {
				throw new RuntimeError("invalid-input", "起止时刻无效");
			}
			return this.withAccess(async (snapshot, grant) => {
				// 宿主自带执行体的消息格式由它自己定，补进去的不一定认得。
				if (!("model" in grant)) throw new RuntimeError("invalid-input", "当前宿主不支持补记对话");
				if (this.active || queued(snapshot.requests).length) {
					throw new RuntimeError("invalid-input", "会话正在运行，结束后再补记");
				}
				const requestId = randomUUID();
				const record: RequestRecord = {
					requestId,
					workspaceId: snapshot.workspaceId,
					input,
					status: "succeeded",
					text,
					toolResults: [],
					// 与真正跑过的一轮一样记下位置：移除这一轮、分叉与压缩分隔都按它定位。
					userMessageIndex: snapshot.messages.length,
					startedAt,
					endedAt,
				};
				const { api, provider, id: model } = grant.model;
				const none = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
				const question = {
					role: "user" as const,
					content: [{ type: "text" as const, text: input }],
					timestamp: startedAt,
					flowerRequestId: requestId,
				};
				snapshot.requests.push(record);
				snapshot.messages.push(question, {
					role: "assistant",
					content: [{ type: "text", text }],
					api,
					provider,
					model,
					usage: { ...none, totalTokens: 0, cost: { ...none, total: 0 } },
					stopReason: "stop",
					timestamp: endedAt,
				});
				await this.commit(snapshot, []);
				return structuredClone(record);
			});
		});
	}

	removeLastTurn(requestId: string): Promise<RequestRecord> {
		return this.withLease(async () => {
			assertPresent(requestId);
			return this.withAccess(async (snapshot, grant) => {
				// 只有原生执行体会给本轮提问标注请求位置，宿主自带执行体的消息无法按轮次截断。
				if (!("model" in grant)) throw new RuntimeError("invalid-input", "当前宿主不支持移除对话");
				if (this.active || queued(snapshot.requests).length) {
					throw new RuntimeError("invalid-input", "会话正在运行，结束后再重新回答");
				}
				if (snapshot.subagents?.some(({ status }) => !isSettled(status))) {
					throw new RuntimeError("invalid-input", "子代理尚未结束，结束后再重新回答");
				}
				const record = snapshot.requests.at(-1);
				if (record?.requestId !== requestId || !(record.status === "succeeded" || untouched(record))) {
					throw new RuntimeError("invalid-input", "只能重新回答最后一轮成功的回答");
				}
				if (record.status !== "succeeded") {
					// 未完成的一轮没有进入模型消息，也没留下工具回执：去掉请求记录就回到了提问之前。
					snapshot.requests.pop();
					await this.commit(snapshot, []);
					return structuredClone(record);
				}
				const index = userMessageIndex(snapshot.messages, record);
				if (index < 0) throw new RuntimeError("invalid-input", "这一轮的上下文位置无法核对，请改用「编辑重发」");
				snapshot.requests.pop();
				// 从本轮提问起截断；本轮开头送入的子代理结果在提问之前，属于更早派出的子代理，随前文保留。
				snapshot.messages = snapshot.messages.slice(0, index);
				const checkpoint = checkpointWithin(snapshot.messages, snapshot.contextCheckpoint);
				if (checkpoint) snapshot.contextCheckpoint = checkpoint;
				else delete snapshot.contextCheckpoint;
				// 本轮派出或续跑的子代理已随本轮移出上下文，结果不再作为未送达结果带入之后的请求；记录保留供宿主回收子会话。
				for (const entry of snapshot.subagents ?? []) {
					if (entry.requestId !== requestId) continue;
					entry.delivered = true;
					for (const report of entry.reports ?? []) report.delivered = true;
				}
				await this.commit(snapshot, []);
				return structuredClone(record);
			});
		});
	}

	getSession(): Promise<SessionSnapshot> {
		return this.withLease(() => this.withAccess((snapshot) => snapshot, true, "records"));
	}

	listSubagents(): Promise<SubagentRecord[]> {
		return this.withLease(() => this.withAccess((snapshot) => snapshot.subagents ?? [], true, "records"));
	}

	getSubagent(childId: string): Promise<SessionSnapshot> {
		return this.withLease(async () => {
			assertPresent(childId);
			const record = await this.withAccess(
				(snapshot) => snapshot.subagents?.find((entry) => entry.link.childId === childId),
				true,
				"records",
			);
			if (!record) throw new RuntimeError("not-found", "当前会话没有这个子代理");
			return this.child(record.link).getSession();
		});
	}

	controlSubagent(control: SubagentControl, observer: Observer): Promise<SubagentRecord[]> {
		return this.withLease(async () => {
			if (control.runId !== undefined) assertPresent(control.runId);
			if (control.childId !== undefined) assertPresent(control.childId);
			if (control.action === "steer") assertPresent(control.steerId);
			if (control.action !== "stop") assertPresent(control.message);
			// 先以父会话身份授权并加载记录，协调器之后只在已加载的快照上工作。
			const access = await this.withAccess((snapshot, grant) => {
				if (snapshot.subagents?.length) return { policy: grant.subagents };
				// 宿主删除任意会话前都会调用不带目标的 stop，没有子代理时按幂等返回。
				if (control.action === "stop" && !control.runId && !control.childId) return undefined;
				throw new RuntimeError("not-found", "当前会话没有子代理");
			}, false);
			if (!access) return [];
			return this.subagents().control(control, access.policy, observer);
		});
	}

	getContextUsage(): Promise<RuntimeContextUsage | undefined> {
		return this.withLease(() =>
			this.withAccess((snapshot, grant) => {
				if (!("model" in grant)) return undefined;
				// 本轮的消息到收尾才写进会话记录；运行中按执行体手上的算，否则占用会停在上一轮结束时。
				const { execution, checkpoint } = this.active ?? {};
				return estimateRuntimeUsage(
					grant.model,
					execution?.getMessages().filter((message) => message.role !== "system") ?? snapshot.messages,
					execution ? checkpoint?.() : snapshot.contextCheckpoint,
					grant.systemPrompt,
					grant.tools,
					grant.compaction,
				);
			}, false),
		);
	}

	/** 父会话的子代理协调器，首次使用时创建。 */
	private subagents(): SubagentCoordinator {
		this.coordinator ??= new SubagentCoordinator({
			sessionId: this.scope.sessionId,
			read: () =>
				this.serialize(() => {
					if (!this.snapshot) throw new RuntimeError("not-found", "当前会话没有子代理");
					return structuredClone(this.snapshot);
				}),
			record: (change) =>
				this.serialize(async () => {
					if (!this.snapshot) throw new RuntimeError("not-found", "当前会话没有子代理");
					const snapshot = structuredClone(this.snapshot);
					const result = change(snapshot);
					await this.commit(snapshot, []);
					return result;
				}),
			child: (link) => this.child(link),
			settled: () => this.checkIdle(),
			inject: (message) => {
				const active = this.active;
				if (!active?.execution?.inject || active.controller.signal.aborted) return false;
				active.execution.inject(message);
				return true;
			},
		});
		return this.coordinator;
	}

	private child(link: SubagentLink): SessionRunner {
		const workspace = this.snapshot?.workspaceId;
		if (!workspace) throw new RuntimeError("not-found", "当前会话没有子代理");
		const runner = this.resolve(
			{ host: this.scope.host, subject: this.scope.subject, sessionId: link.childId, parent: link },
			workspace,
		);
		// 子会话执行器可能被驱逐后重建，每次取得时重新挂上，汇报工具按子代理本轮的设定给出。
		runner.parentTools = () => this.coordinator?.childTools(link.childId) ?? [];
		return runner;
	}

	private async withLease<T>(operation: () => Promise<T>): Promise<T> {
		this.leases += 1;
		this.idleSince = undefined;
		this.onBusy();
		try {
			return await operation();
		} finally {
			this.leases -= 1;
			this.checkIdle();
		}
	}

	private checkIdle(): void {
		if (!this.isIdle()) {
			this.idleSince = undefined;
			return;
		}
		this.idleSince ??= Date.now();
		this.onIdle();
	}

	private serialize<T>(operation: () => Promise<T> | T): Promise<T> {
		this.pending += 1;
		this.idleSince = undefined;
		const next = this.tail.then(() => {
			if (this.fault) throw this.fault;
			return operation();
		});
		const finish = () => {
			this.pending -= 1;
			this.checkIdle();
		};
		this.tail = next.then(finish, finish);
		return next;
	}

	private withAccess<T>(
		operation: (snapshot: SessionSnapshot, grant: SessionGrant) => Promise<T> | T,
		copy = true,
		access?: "records",
	): Promise<T> {
		return this.serialize(async () => {
			const grant = await this.getGrant(access);
			if (!grant) throw new RuntimeError("denied", "无会话或工作区权限");
			const { workspaceId } = grant;
			this.snapshot ??= await this.restore(workspaceId);
			if (this.snapshot) {
				assertWorkspace(this.snapshot.workspaceId, workspaceId);
				return operation(copy ? structuredClone(this.snapshot) : this.snapshot, grant);
			}
			// 空会话只在首条请求保存成功后绑定，查询本身不占用会话标识。
			return operation(
				{
					version: 1,
					workspaceId,
					lastSequence: 0,
					requests: [],
					messages: [],
					artifacts: [],
					operations: [],
				},
				grant,
			);
		});
	}

	private async getGrant(access?: "records"): Promise<SessionGrant | undefined> {
		let grant: SessionGrant | undefined;
		try {
			grant = await this.options.authorize(this.scope, access);
		} catch {
			return undefined;
		}
		if (!grant?.workspaceId) return undefined;
		const parent = this.scope.parent;
		if (!parent) return grant;
		// 子会话只能在父会话的工作区内，显式指定的模型必须由宿主按原样授权。
		if (grant.workspaceId !== this.parentWorkspace) return undefined;
		if (parent.model && "model" in grant && grant.model.id !== parent.model) return undefined;
		return grant;
	}

	private async restore(workspaceId: string): Promise<SessionSnapshot | undefined> {
		let stored: StoredSessionSnapshot | undefined;
		try {
			stored = await this.options.store.load(this.scope);
		} catch {
			throw new RuntimeError("storage", "无法读取会话记录");
		}
		if (!stored) return undefined;
		if (stored.version !== 1) throw new RuntimeError("storage", "会话记录版本不受支持");
		const boundWorkspace = stored.workspaceId ?? stored.requests[0]?.workspaceId;
		// 历史可能包含多个工作区的消息，只有全量请求归属一致时才允许恢复。
		if (!boundWorkspace || stored.requests.some((request) => request.workspaceId !== boundWorkspace)) {
			throw new RuntimeError("storage", "会话记录缺少一致的工作区绑定");
		}
		assertWorkspace(boundWorkspace, workspaceId);
		const snapshot = { ...stored, workspaceId: boundWorkspace };
		const pending = snapshot.requests.filter(
			({ status }) => status === "queued" || status === "running" || status === "cancelling",
		);
		for (const request of pending) {
			request.status = "interrupted";
			rememberToolReceipts(snapshot, request);
		}
		// 进程重启后子代理的内存状态已不在，未结束的记录与子会话请求一样标为中断，可续跑。
		const unsettled = snapshot.subagents?.filter(({ status }) => !isSettled(status)) ?? [];
		for (const record of unsettled) record.status = "interrupted";
		if (pending.length || unsettled.length || stored.workspaceId === undefined) await this.commit(snapshot, []);
		return snapshot;
	}

	/**
	 * 接收一片正文：先改内存并通知观察者，存盘合并到至多每 textSaveInterval 一次。
	 * 逐片整份写盘时，输出速度会被磁盘与会话长度限制，界面看到的字越积越晚；代价是进程异常退出时最多丢这段间隔内的正文。
	 * 只在串行区内调用，所以可以原地修改快照：对外交出的快照都是拷贝。
	 * @param snapshot 当前快照
	 * @param record 当前快照里的请求记录
	 * @param delta 本片正文
	 */
	private appendText(snapshot: SessionSnapshot, record: RequestRecord, delta: string): void {
		record.text += delta;
		const parent = this.scope.parent;
		const event: RuntimeEvent = {
			type: "text_delta",
			delta,
			sessionId: this.scope.sessionId,
			requestId: record.requestId,
			runId: record.runId,
			sequence: ++snapshot.lastSequence,
			at: Date.now(),
			...(parent && { parent }),
		};
		this.textTimer ??= setTimeout(() => {
			this.background(
				this.serialize(async () => {
					// 排队期间已有提交带走了正文（计时已清）时不再重复写。
					if (this.textTimer && this.snapshot) await this.commit(this.snapshot, []);
				}),
			);
		}, textSaveInterval);
		try {
			this.observers.get(record.requestId)?.(structuredClone(event));
		} catch {
			// 与 commit 相同：事件接收端故障不影响运行。
		}
	}

	private async commit(snapshot: SessionSnapshot, notifications: readonly Notification[]): Promise<void> {
		const at = Date.now();
		for (const [request, body] of notifications) {
			// 起止时刻与对应事件同批落盘，宿主重启后仍可计算耗时，不额外增加写入。
			if (body.type === "started") request.startedAt = at;
			if (body.type === "terminal") request.endedAt = at;
		}
		const parent = this.scope.parent;
		if (parent && !snapshot.parent) snapshot.parent = parent;
		const events: RuntimeEvent[] = notifications.map(([request, body]) => ({
			...body,
			sessionId: this.scope.sessionId,
			requestId: request.requestId,
			runId: request.runId,
			sequence: ++snapshot.lastSequence,
			at,
			...(parent && { parent }),
		}));
		try {
			await this.options.store.save(this.scope, structuredClone(snapshot));
		} catch {
			throw new RuntimeError("storage", "无法提交会话记录");
		}
		// 写成后才取消待执行的正文存盘：如取消运行时提交失败，运行还在继续，已显示的正文仍要按时落盘。
		clearTimeout(this.textTimer);
		this.textTimer = undefined;
		this.snapshot = snapshot;
		for (const event of events) {
			try {
				this.observers.get(event.requestId)?.(structuredClone(event));
			} catch {
				// 事件接收端故障时以已提交的会话记录为准。
			}
		}
	}

	private schedule(): void {
		this.background(
			this.serialize(async () => {
				if (this.active || !this.snapshot || !queued(this.snapshot.requests).length) return;
				const snapshot = structuredClone(this.snapshot);
				const request = queued(snapshot.requests)[0];
				if (!request) return;
				const grant = await this.getGrant();
				if (grant?.workspaceId !== snapshot.workspaceId) {
					request.status = "denied";
					request.failure = { code: "denied", message: "启动前会话或工作区授权已失效" };
					await this.commit(snapshot, [
						[request, { type: "terminal", status: "denied", failure: request.failure }],
						...positions(snapshot),
					]);
					this.observers.delete(request.requestId);
					if (queued(snapshot.requests).length) this.schedule();
					return;
				}
				const runId = randomUUID();
				request.runId = runId;
				request.status = "running";
				await this.commit(snapshot, [[request, { type: "started" }], ...positions(snapshot)]);
				const controller = new AbortController();
				this.active = { controller, runId, steering: [], steerTail: Promise.resolve(), prompted: false };
				// 已结束、尚未交给模型的子代理结果与中途汇报放在本次输入之前；请求成功提交后才算送达，失败时下次重送。
				const pending = (snapshot.subagents ?? []).filter(({ status, delivered }) => isSettled(status) && !delivered);
				const reports = (snapshot.subagents ?? []).flatMap((record) =>
					(record.reports ?? []).filter(({ delivered }) => !delivered).map((report) => ({ record, report })),
				);
				const messages =
					pending.length || reports.length
						? [...snapshot.messages, deliveryMessage(pending, resolveLimits(grant.subagents), reports)]
						: snapshot.messages;
				this.background(
					this.run(
						grant,
						request,
						runId,
						{
							messages,
							attachments: request.attachments,
							providerSessionId: this.providerSessionId,
							signal: controller.signal,
						},
						snapshot.contextCheckpoint,
						pending.map(({ link }) => link.childId),
						messages !== snapshot.messages,
					),
				);
			}),
		);
	}

	private async run(
		grant: SessionGrant,
		request: RequestRecord,
		runId: string,
		context: RuntimeExecutionContext,
		checkpoint: ContextCheckpoint | undefined,
		preDelivered: readonly string[],
		prepended: boolean,
	): Promise<void> {
		let execution: RuntimeExecution | undefined;
		let unsubscribe: (() => void) | undefined;
		let aborting: Promise<void> | undefined;
		let messages: readonly AgentMessage[] = [];
		let status: TerminalStatus = "succeeded";
		let failure: RuntimeError | undefined;
		let projection: ReturnType<typeof createContextWindow> | undefined;
		const delivered = new Set(preDelivered);
		// 子会话不提供子代理工具，子代理不能再派子代理。
		const policy = this.scope.parent ? undefined : grant.subagents;
		const subagents = policy && validRoles(policy).length ? this.subagents() : undefined;
		const observer = this.observers.get(request.requestId) ?? (() => undefined);
		const tools: AgentTool[] =
			subagents && policy
				? [
						subagents.tool({
							policy,
							requestId: request.requestId,
							observer,
							parentModel: "model" in grant ? grant.model.id : undefined,
							canFollowUp: () => Boolean(execution?.followUp),
							forkSource: () => ({
								messages: execution?.getMessages() ?? context.messages,
								checkpoint: projection?.checkpoint() ?? checkpoint,
							}),
						}),
					]
				: [...(this.parentTools?.() ?? [])];
		const describe = (toolName: string, args: unknown) =>
			grant.describeTool?.(toolName, args) ?? (toolName === SUBAGENT_TOOL_NAME ? describeSubagentCall(args) : undefined);
		const abort = () => {
			aborting = Promise.resolve()
				.then(() => execution?.abort())
				.catch(() => {
					status = "failed";
				});
		};
		try {
			if ("createExecution" in grant)
				execution = await grant.createExecution(tools.length ? { ...context, tools } : context);
			else {
				projection = createContextWindow(grant.streamFn, checkpoint, grant.compaction);
				execution = createNativeExecution(grant, context, projection.streamFn, tools);
			}
			if (this.active?.runId === runId) {
				this.active.execution = execution;
				this.active.checkpoint = projection?.checkpoint;
			}
			if (context.signal.aborted) {
				status = "cancelled";
			} else {
				context.signal.addEventListener("abort", abort, { once: true });
				// 流式进度落盘失败走统一后台故障通道，避免成为未处理拒绝并及时中止运行。
				unsubscribe = execution.subscribe((event) => this.background(this.recordProgress(runId, event, describe)));
				await execution.prompt(request.input);
				// agent_end 的监听器与 SDK 重试可能尚未结束。
				await execution.waitForIdle();
				if (subagents && policy)
					await collectAsync(subagents, execution, request.requestId, delivered, policy, context.signal);
				messages = execution.getMessages();
				const last = messages.at(-1);
				if (last?.role === "assistant") {
					if (last.stopReason === "error") status = "failed";
					if (last.stopReason === "aborted") status = "cancelled";
				}
				const contextError = projection?.failure();
				if (status === "failed" && contextError) failure = new RuntimeError("agent-error", contextError);
				else if (
					status === "failed" &&
					last?.role === "assistant" &&
					last.stopReason === "error" &&
					"describeFailure" in grant
				)
					failure = failureNote(grant.describeFailure, last);
			}
		} catch (error) {
			status = "failed";
			if (error instanceof RuntimeError) failure = error;
		} finally {
			context.signal.removeEventListener("abort", abort);
			// 父请求结束时，未收回的前台与请求内异步子代理一并停止；后台子代理不受影响。
			subagents?.stopRequest(request.requestId);
			try {
				await aborting;
				if (status === "failed") await execution?.waitForIdle();
			} catch {
				status = "failed";
			} finally {
				unsubscribe?.();
				try {
					await execution?.dispose?.();
				} catch {
					status = "failed";
				}
			}
		}

		try {
			await this.serialize(async () => {
				if (!this.snapshot || this.active?.runId !== runId) return;
				const snapshot = structuredClone(this.snapshot);
				const record = requireRequest(snapshot.requests.find((entry) => entry.runId === runId));
				record.status = record.status === "cancelling" ? "cancelled" : status;
				if (record.status === "failed")
					record.failure = { code: failure?.code ?? "agent-error", message: failure?.message ?? "模型运行失败" };
				if (record.status === "succeeded") {
					// 重新注入当前授权的系统提示与工具，避免从旧轮次恢复其工具定义。
					// 开头送入的子代理结果与汇报位于本次用户消息之前。
					const firstNew = snapshot.messages.length + (prepended ? 1 : 0);
					// 运行中排入的汇报可能在收尾时没进上下文，只按收敛后的消息标记，没进的下次请求再送。
					const reported = deliveredReports(messages);
					for (const entry of snapshot.subagents ?? []) {
						if (delivered.has(entry.link.childId)) entry.delivered = true;
						for (const report of entry.reports ?? []) if (reported.has(report.id)) report.delivered = true;
					}
					snapshot.messages = structuredClone(messages.filter((message) => message.role !== "system"));
					if (projection) {
						const message = snapshot.messages[firstNew];
						if (message?.role === "user") {
							const owned = { ...message, flowerRequestId: record.requestId };
							snapshot.messages[firstNew] = owned;
							record.userMessageIndex = firstNew;
						}
						snapshot.contextCheckpoint = projection.checkpoint();
					} else delete snapshot.contextCheckpoint;
				} else rememberToolReceipts(snapshot, record);
				await this.commit(snapshot, [[record, { type: "terminal", status: record.status, failure: record.failure }]]);
				this.observers.delete(record.requestId);
				this.active = undefined;
				if (queued(snapshot.requests).length) this.schedule();
			});
		} finally {
			// 持久化故障跳过最终 serialize 时也要释放活动位，避免已停稳的故障会话永久卡住无法显式驱逐。
			if (this.active?.runId === runId) {
				this.observers.delete(request.requestId);
				this.active = undefined;
			}
		}
	}

	private async recordProgress(
		runId: string,
		event: AgentEvent,
		describe: (toolName: string, args: unknown) => string | ToolDescription | undefined,
	): Promise<void> {
		let body: EventBody;
		let steer: PendingSteer | undefined;
		let lead = false;
		if (event.type === "message_start" && event.message.role === "assistant") {
			if (this.active?.runId === runId) this.active.fresh = true;
			return;
		}
		if (event.type === "message_start" && event.message.role === "user") {
			const active = this.active;
			if (active?.runId !== runId) return;
			// 每轮第一条用户消息是请求本身，其后的用户消息按排入顺序对应插话。
			if (!active.prompted) {
				active.prompted = true;
				return;
			}
			// 取消后 pi 仍可能在工具失败后注入排队的插话，但这一轮不会进入上下文，不算送达。
			if (active.controller.signal.aborted) return;
			steer = active.steering.shift();
			if (!steer) return;
			body = { type: "steered", steerId: steer.steerId };
		} else if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
			// 空片不算开始：分隔要跟着真正的第一片正文走。
			if (!event.assistantMessageEvent.delta) return;
			if (this.active?.runId === runId) {
				lead = this.active.fresh === true;
				this.active.fresh = false;
			}
			body = { type: "text_delta", delta: event.assistantMessageEvent.delta };
		} else if (event.type === "tool_execution_start") {
			body = {
				type: "tool_started",
				toolName: event.toolName,
				toolCallId: event.toolCallId,
				...toolDescription(describe, event.toolName, event.args),
				// 排队落盘前的正文都会先写进记录，长度在串行区内才准，这里先占位。
				textOffset: 0,
			};
		} else if (event.type === "tool_execution_end") {
			body = {
				type: "tool_result",
				toolName: event.toolName,
				toolCallId: event.toolCallId,
				text: getToolText(event.result),
				isError: event.isError,
			};
		} else {
			return;
		}

		await this.serialize(async () => {
			if (!this.snapshot || this.active?.runId !== runId) return;
			if (body.type === "text_delta") {
				const current = requireRequest(this.snapshot.requests.find((entry) => entry.runId === runId));
				// 几条助手消息的正文首尾相接，不隔开时前一句会和后一句连成一段。隔开的空行写进事件，观察者拼出来的与存盘一致。
				const apart = lead && current.text && !current.text.endsWith("\n") ? "\n\n" : "";
				this.appendText(this.snapshot, current, `${apart}${body.delta}`);
				return;
			}
			const snapshot = structuredClone(this.snapshot);
			const record = requireRequest(snapshot.requests.find((entry) => entry.runId === runId));
			if (steer) {
				const delivered: SteerRecord = { ...steer, at: Date.now(), textOffset: record.text.length };
				record.steers = [...(record.steers ?? []), delivered];
			}
			if (body.type === "tool_started") {
				body.textOffset = record.text.length;
				const { type: _type, ...described } = body;
				const step: ToolStep = { ...described, startedAt: Date.now() };
				record.steps = [...(record.steps ?? []), step];
			}
			if (body.type === "tool_result") {
				record.toolResults.push({
					toolName: body.toolName,
					toolCallId: body.toolCallId,
					text: body.text,
					isError: body.isError,
				});
				const step = record.steps?.find(({ toolCallId, endedAt }) => toolCallId === body.toolCallId && !endedAt);
				if (step) {
					step.endedAt = Date.now();
					step.isError = body.isError;
				}
			}
			await this.commit(snapshot, [[record, body]]);
		});
	}

	private background(operation: Promise<void>): void {
		void operation.catch(() => {
			// 持久化失败后停在上一个已提交状态，避免调度下一条。
			this.fault = new RuntimeError("storage", "会话执行状态未能提交");
			this.active?.controller.abort();
		});
	}
}

/**
 * 在父请求结束前收回请求内异步子代理的结果：等待本次请求派出的子代理结束，把结果追加给执行体继续一轮，直到没有待收结果。
 * @param subagents 父会话的协调器
 * @param execution 父请求的执行体
 * @param requestId 父请求
 * @param delivered 本次请求已送入模型的子代理，随送入追加
 * @param policy 当前授权的子代理声明
 * @param signal 父请求的取消信号
 */
async function collectAsync(
	subagents: SubagentCoordinator,
	execution: RuntimeExecution,
	requestId: string,
	delivered: Set<string>,
	policy: SubagentPolicy,
	signal: AbortSignal,
): Promise<void> {
	if (!execution.followUp) return;
	const limits = resolveLimits(policy);
	for (;;) {
		const last = execution.getMessages().at(-1);
		// 与 run() 的成功判定一致：只在模型出错或已取消时不再续跑，未收回的子代理随父请求结束而停止。
		if (signal.aborted || (last?.role === "assistant" && (last.stopReason === "error" || last.stopReason === "aborted")))
			return;
		await subagents.waitAsync(requestId, signal);
		if (signal.aborted) return;
		const ready = await subagents.asyncResults(requestId, delivered);
		if (!ready.length) return;
		for (const record of ready) delivered.add(record.link.childId);
		await execution.followUp(deliveryMessage(ready, limits));
		await execution.waitForIdle();
	}
}

function createNativeExecution(
	grant: Extract<SessionGrant, { model: unknown }>,
	context: RuntimeExecutionContext,
	streamFn: StreamFn,
	extraTools: readonly AgentTool[] = [],
): RuntimeExecution {
	const agent = new Agent({
		initialState: {
			model: grant.model,
			systemPrompt: grant.systemPrompt,
			messages: [...context.messages],
			tools: [...grant.tools, ...extraTools],
		},
		streamFn,
		convertToLlm: modelMessages,
		sessionId: context.providerSessionId,
		// 连发的插话一起送达。默认一步只送一条，后面几条要各等模型走完一步。
		steeringMode: "all",
	});
	return {
		async prompt(input) {
			if (!context.attachments?.length) return agent.prompt(input);
			if (!grant.readAttachments) throw new RuntimeError("invalid-input", "当前宿主未配置附件读取。");
			const evidence = await grant.readAttachments(context.attachments, context.signal);
			context.signal.throwIfAborted();
			if (!grant.model.input.includes("image") && evidence.some(({ type }) => type === "image")) {
				throw new RuntimeError("invalid-input", "当前模型不支持图片附件，请使用支持图片的模型。");
			}
			await agent.prompt({ role: "user", content: [{ type: "text", text: input }, ...evidence], timestamp: Date.now() });
		},
		async steer(input, attachments) {
			const content: (TextContent | ImageContent)[] = [{ type: "text", text: input }];
			if (attachments?.length) {
				if (!grant.readAttachments) throw new RuntimeError("invalid-input", "当前宿主未配置附件读取。");
				const evidence = await grant.readAttachments(attachments, context.signal);
				context.signal.throwIfAborted();
				if (!grant.model.input.includes("image") && evidence.some(({ type }) => type === "image")) {
					throw new RuntimeError("invalid-input", "当前模型不支持图片附件，请使用支持图片的模型。");
				}
				content.push(...evidence);
			}
			agent.steer({ role: "user", content, timestamp: Date.now() });
		},
		followUp: (message) => agent.prompt(message),
		inject: (message) => agent.steer(message),
		subscribe: (listener) => agent.subscribe(listener),
		abort: () => agent.abort(),
		waitForIdle: () => agent.waitForIdle(),
		getMessages: () => agent.state.messages,
	};
}

/**
 * 找到请求本轮提问所在的模型消息：优先用记录的位置，早期记录按消息上的请求标识找回。
 * @param messages 会话归档消息
 * @param record 成功的请求记录
 * @returns 消息下标；位置缺失或与请求不符时为 -1
 */
function userMessageIndex(messages: readonly AgentMessage[], record: RequestRecord): number {
	const owns = (message: AgentMessage | undefined) =>
		message?.role === "user" && "flowerRequestId" in message && message.flowerRequestId === record.requestId;
	const index = record.userMessageIndex ?? messages.findIndex(owns);
	return owns(messages[index]) ? index : -1;
}

/**
 * 判断未完成的一轮是否什么都没做过：没有开始过工具，也没有插话。做过操作的要留着记录，插话是用户说过的话，都不能去掉。
 * @param record 请求记录
 * @returns 可以整轮去掉时为真
 */
function untouched(record: RequestRecord): boolean {
	return (
		["failed", "cancelled", "interrupted", "denied"].includes(record.status) &&
		!record.toolResults.length &&
		!record.steps?.length &&
		!record.steers?.length
	);
}

function queued(requests: RequestRecord[]): RequestRecord[] {
	return requests.filter(({ status }) => status === "queued");
}

/**
 * 取得宿主对一次工具调用的描述，去掉首尾空白并限长。
 * @param describe 宿主提供的描述函数
 * @param toolName 工具名
 * @param args 工具参数
 * @returns 展示目标与一句说明，没有的缺省
 */
function toolDescription(
	describe: (toolName: string, args: unknown) => string | ToolDescription | undefined,
	toolName: string,
	args: unknown,
): ToolDescription {
	let described: unknown;
	try {
		described = describe(toolName, args);
	} catch {
		// 展示目标只是辅助信息，宿主描述失败不能中断工具执行记录。
		return {};
	}
	const { target, label } = (
		typeof described === "object" && described !== null ? described : { target: described }
	) as Record<string, unknown>;
	const brief = (value: unknown, limit: number) =>
		typeof value === "string" ? Array.from(value.trim()).slice(0, limit).join("") : "";
	const [shown, note] = [brief(target, 1000), brief(label, 120)];
	return { ...(shown && { target: shown }), ...(note && { label: note }) };
}

/**
 * 调用宿主钩子生成失败说明。
 * @param describe 宿主提供的描述函数
 * @param message 以 error 结束的最后一条助手消息
 * @returns 截断后的失败；宿主异常或返回空值时为 undefined，由调用方使用默认说明
 */
function failureNote(
	describe: ((message: AssistantMessage) => string | undefined) | undefined,
	message: AssistantMessage,
): RuntimeError | undefined {
	let note: unknown;
	try {
		note = describe?.(message);
	} catch {
		// 失败说明只是辅助信息，宿主异常不能影响请求的终态。
		return undefined;
	}
	if (typeof note !== "string") return undefined;
	const trimmed = note.trim();
	return trimmed ? new RuntimeError("agent-error", Array.from(trimmed).slice(0, 200).join("")) : undefined;
}

function rememberToolReceipts(snapshot: SessionSnapshot, request: RequestRecord): void {
	if (!request.toolResults.length) return;
	// 失败或断开后的请求不重放。工具的原始结果留在请求记录，后续模型可看到已发生的操作。
	const receipts = request.toolResults.map(({ toolName, toolCallId, text, isError }) => {
		const result = text.join("\n");
		const sample = result.length > 2048 ? `${result.slice(0, 2048)}…（完整结果在请求记录中）` : result;
		return `${toolName} (${toolCallId}) ${isError ? "执行失败" : "已完成"}\n${sample}`;
	});
	snapshot.messages.push({
		role: "flowerToolReceipt",
		requestId: request.requestId,
		timestamp: Date.now(),
		content: `未完成请求 ${request.requestId} 的工具回执（会话记录，仅供核对）。续接时核对已发生的操作，避免直接重复外部写入。\n${receipts.join("\n\n")}`,
	});
}

function positions(snapshot: SessionSnapshot, from = 0): Notification[] {
	return queued(snapshot.requests)
		.slice(from)
		.map((request, index) => [request, { type: "queued", position: from + index + 1 }]);
}

function assertPresent(value: string): void {
	if (typeof value !== "string" || !value.trim()) throw new RuntimeError("invalid-input", "标识或输入不能为空");
}

function assertWorkspace(boundWorkspace: string, authorizedWorkspace: string): void {
	if (boundWorkspace !== authorizedWorkspace) throw new RuntimeError("denied", "当前授权不涵盖此会话的工作区");
}

function requireRequest(request: RequestRecord | undefined): RequestRecord {
	if (!request) throw new RuntimeError("not-found", "当前会话不存在此请求或运行");
	return request;
}

function getToolText(result: unknown): string[] {
	if (typeof result !== "object" || !result || !("content" in result) || !Array.isArray(result.content)) return [];
	return result.content.flatMap((item: unknown) => {
		if (
			typeof item === "object" &&
			item &&
			"type" in item &&
			item.type === "text" &&
			"text" in item &&
			typeof item.text === "string"
		) {
			return [item.text];
		}
		return [];
	});
}
