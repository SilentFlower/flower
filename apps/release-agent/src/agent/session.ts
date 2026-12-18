/**
 * 常驻单例主协调与只读子代理会话运行时
 *
 * 进程内维护单一 @flower-ai/agent-runtime 实例(配 sessionCache 自动驱逐空闲会话缓存、自动 compaction):
 * - 主会话按阶段/人类对话动态授权:沙箱仅开放只读 bash / read(收掉 write / edit),叠加本轮已授权的
 *   release_* 工具,并开放 3 个只读子代理角色(code_inspector / ops_inspector / log_analyst,沿用主模型);
 * - 子会话(scope.parent 存在)按角色授予最小只读权限(严禁授予任何状态写工具,且不能再派子代理);
 * - 同一张 MR 可跨阶段、跨人类对话续跑同一持久化主会话,运行中支持 steer 插话,停机时支持优雅等待收尾。
 */

import { randomUUID } from "node:crypto";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { type Api, hasApi, type Model, type ThinkingLevel } from "@earendil-works/pi-ai";
import { streamSimple as streamAnthropic } from "@earendil-works/pi-ai/api/anthropic-messages";
import { streamSimple as streamGemini } from "@earendil-works/pi-ai/api/google-generative-ai";
import { streamSimple as streamCompletions } from "@earendil-works/pi-ai/api/openai-completions";
import { streamSimple as streamResponses } from "@earendil-works/pi-ai/api/openai-responses";
import { createBashTool, createReadTool } from "@earendil-works/pi-coding-agent";
import {
	createAgentRuntime,
	type RuntimeEvent,
	type RuntimeModelStream,
	type SessionGrant,
	type SessionScope,
	type SubagentPolicy,
} from "@flower-ai/agent-runtime";
import {
	buildHavefunModel,
	getDefaultModel,
	getDefaultReasoningEffort,
	type ModelThinkingLevel,
	type ProviderName,
} from "@flower-ai/flower-providers";
import type { SecretCheckQuery } from "../ack.js";
import { type ActivityHub, describeToolCall } from "../activity.js";
import { requireEnv } from "../config.js";
import type { Sandbox } from "../sandbox/client.js";
import { type FileSessionStore, type RequestMeta, type SessionMeta, sessionIdOf } from "../session-store.js";
import { SUBAGENT_PROMPTS, SUBAGENT_ROLES, type SubagentRoleName, SYSTEM_PROMPT } from "./prompts.js";
import { createReleaseTools, tool } from "./tools.js";

/** 一次主会话轮次的输入 */
export interface StageRun {
	prompt: string;
	tools: AgentTool[];
	/** 超时后取消本轮请求 */
	timeoutMs: number;
	/** 会话归属,写进会话文件供运行状态网页归组与按阶段切片 */
	session: {
		project: string;
		iid: number;
		/** 本轮请求阶段:analyze / pre-merge / pre-deploy / observe / retro / chat */
		stage: string;
		/** 已有主会话 ID;给出时续跑同一持久主会话,否则新建会话 */
		sessionId?: string;
		/** 新建持久会话时的文件名阶段(如 release);缺省同 stage */
		sessionStage?: string;
		/** 本轮触发来源 */
		trigger?: RequestMeta["trigger"];
		/** 经核验的发言人姓名(人类对话轮次) */
		actor?: string;
		/** 经核验的发言人角色 */
		role?: RequestMeta["role"];
		/** 合批 ID(独立多 MR 合批会话时传入) */
		batchId?: string;
		/** 合批成员 MR 编号 */
		batchIids?: number[];
	};
	/** 生产 ACK 只读查询;用于给 ops_inspector / log_analyst 子代理装配 release_ack_get */
	ackGet?: (query: { namespace: string; resource: string; name?: string | undefined }) => Promise<string>;
	/** 生产 Secret 零明文校验;用于给 ops_inspector / log_analyst 子代理装配 release_secret_check */
	ackSecretCheck?: (query: SecretCheckQuery) => Promise<string>;
	/** 是否允许派发只读子代理;默认 true */
	enableSubagents?: boolean;
	/** 会话登记后回传会话 ID,编排层据此记录拦截、失败等的依据 */
	onBegin?: (sessionId: string) => void;
}

/** 一轮主会话执行结果 */
export interface StageRunResult {
	sessionId: string;
	requestId: string;
	/** 本轮最后一条助手回复正文(用于人类对话未显式调 release_reply 时的兜底答复) */
	text: string;
}

/** 阶段会话执行器;编排层依赖这个接口,测试时可以替换成假实现 */
export type StageRunner = (
	run: StageRun,
) => Promise<StageRunResult> | Promise<void> | Promise<StageRunResult | undefined>;

/** 常驻主协调运行时端口 */
export interface ReleaseRuntime {
	/** 执行一轮主会话(新建或续跑已有主会话) */
	run: StageRunner;
	/**
	 * 向运行中的主会话插话;不在运行中或刚好结束时返回 false
	 *
	 * @param sessionId 主会话 ID
	 * @param input 插话内容
	 * @returns 是否成功排入当前运行
	 */
	steer(sessionId: string, input: string): Promise<boolean>;
	/**
	 * 判断某主会话当前是否有在途轮次
	 *
	 * @param sessionId 主会话 ID
	 * @returns 是否正在运行
	 */
	isActive(sessionId: string): boolean;
	/**
	 * 优雅停机:等待在途主会话和子代理收尾,超时则停止子代理并取消在途运行
	 *
	 * @param graceMs 最长等待毫秒数,默认 25 秒
	 */
	shutdown(graceMs?: number): Promise<void>;
}

/** 解析后的模型配置 */
export interface ModelConfig {
	provider: ProviderName;
	modelId: string;
	thinkingLevel: ModelThinkingLevel;
}

/** 运行时的宿主名与主体:release-agent 是单一服务主体 */
const HOST = "flower-release-agent";
const SUBJECT = { kind: "service", id: "release-agent" } as const;

/** 主会话空闲缓存驱逐策略(驱逐只释放内存,快照完整保留在磁盘) */
const SESSION_CACHE_POLICY = {
	maxIdleSessions: 64,
	idleTtlMs: 30 * 60_000,
} as const;

/** 主会话子代理策略:仅开放 3 个只读角色,沿用主模型,不开放 background 与 fork */
export const SUBAGENT_POLICY: SubagentPolicy = {
	roles: SUBAGENT_ROLES,
	modes: ["foreground", "async"],
	fork: false,
	limits: {
		maxTasks: 4,
		maxConcurrent: 3,
		maxResultChars: 8000,
		maxTotalResultChars: 16000,
		timeoutSeconds: 180,
	},
};

/** 自动阶段成功执行这些工具后，主会话已有结论，可以停止剩余的只读调查。 */
const STAGE_CONCLUSION_TOOLS = new Set([
	"release_report_analysis",
	"release_report_result",
	"release_merge",
	"release_play_jobs",
	"release_block",
	"release_fail",
	"release_defer",
	"release_defer_until",
	"release_wait_until",
	"release_wait_mr",
]);

type TerminalEvent = Extract<RuntimeEvent, { type: "terminal" }>;

/** 单轮在途主会话上下文 */
interface ActiveTurn {
	meta: SessionMeta;
	project: string;
	tools: AgentTool[];
	ackGet?: StageRun["ackGet"];
	ackSecretCheck?: StageRun["ackSecretCheck"];
	enableSubagents: boolean;
	requestMeta: RequestMeta;
	batchId?: string;
	batchIids?: number[];
	requestId?: string;
	runId?: string;
	currentSegment: string;
	lastSegment: string;
	resolveTerminal: (event: TerminalEvent) => void;
	rejectTerminal: (error: unknown) => void;
	done: Promise<void>;
}

/**
 * 读取并校验模型配置
 *
 * 启动时调用一次做 fail-fast:漏配 LLM_* 时进程直接退出,而不是到每个阶段才失败、
 * 被当作"agent 未给出结论"掩盖。推理强度按项目约定显式取 LLM_REASONING_EFFORT(或模型默认值)。
 *
 * @returns provider、模型 id 与推理强度
 * @throws LLM_PROVIDER / LLM_MODEL / LLM_BASE_URL / LLM_API_KEY 缺失或不匹配时抛错
 */
export function resolveModelConfig(): ModelConfig {
	const { provider, modelId } = getDefaultModel();
	// buildHavefunModel 会顺带校验 LLM_BASE_URL 与模型协议
	buildHavefunModel(provider, modelId);
	requireEnv(process.env, "LLM_API_KEY");
	return { provider, modelId, thinkingLevel: getDefaultReasoningEffort(modelId) };
}

/**
 * 按模型协议调用 pi-ai 的流式接口
 *
 * 直接用各协议入口并显式传凭据(与 ops-bot 相同),不依赖 pi 的 provider 注册表;
 * `X-App-Source` 标记请求来自上线助手,用于审计与计费。
 *
 * @param reasoning 推理强度;关闭时不传
 * @returns 运行时使用的模型流
 */
export function createModelStream(reasoning: ThinkingLevel | undefined): RuntimeModelStream {
	return (model, context, options) => {
		const request = {
			...options,
			apiKey: process.env.LLM_API_KEY,
			headers: { ...options?.headers, "X-App-Source": "release-agent" },
			reasoning,
		};
		if (hasApi(model, "openai-responses")) return streamResponses(model, context, request);
		if (hasApi(model, "openai-completions")) return streamCompletions(model, context, request);
		if (hasApi(model, "anthropic-messages")) return streamAnthropic(model, context, request);
		if (hasApi(model, "google-generative-ai")) {
			return streamGemini(model, context, { ...request, reasoning: reasoning === "xhigh" ? "high" : reasoning });
		}
		throw new Error(`不支持的模型协议:${model.api}`);
	};
}

/** 按 LLM_* 环境变量构建模型与模型流 */
function defaultLlm(): { model: Model<Api>; streamFn: RuntimeModelStream } {
	const config = resolveModelConfig();
	return {
		model: buildHavefunModel(config.provider, config.modelId),
		streamFn: createModelStream(config.thinkingLevel === "off" ? undefined : config.thinkingLevel),
	};
}

/**
 * 创建常驻单例主协调运行时
 *
 * 整个进程共享一个 AgentRuntime 实例:
 * - 主会话与子会话通过 authorize(scope) 动态分配最小权限工具集;
 * - 同一 sessionId 的连续调用在运行时入口处按序串行,防止并发改写同会话动态授权;
 * - 沙箱只暴露只读 bash / read,彻底收掉 write / edit。
 *
 * @param options 沙箱、工作区、会话存储与实时事件;llm 缺省时按 LLM_* 环境变量构建(测试可注入脚本化模型)
 * @returns 常驻运行时端口(run / steer / isActive / shutdown)
 */
export function createReleaseRuntime(options: {
	sandbox: Sandbox;
	workspaceDir: string;
	store: FileSessionStore;
	activity?: ActivityHub;
	llm?: { model: Model<Api>; streamFn: RuntimeModelStream };
	now?: () => Date;
}): ReleaseRuntime {
	const { model, streamFn } = options.llm ?? defaultLlm();
	const { operations } = options.sandbox;
	// 主会话与子代理都只拿只读沙箱工具(收掉 write / edit),写能力全部留在主容器受守卫代码里
	const sandboxTools: AgentTool[] = [
		tool(createBashTool(options.workspaceDir, { operations: operations.bash, exposeSessionEnvironment: false })),
		tool(createReadTool(options.workspaceDir, { operations: operations.read })),
	];
	const now = options.now ?? (() => new Date());

	/** sessionId → 当前在途轮次(同一 sessionId 由 sessionLocks 保证同时最多一轮) */
	const activeBySession = new Map<string, ActiveTurn>();
	/** sessionId → 最近一次已知的 SessionMeta(供子代理事件转发与空闲读取) */
	const metaBySession = new Map<string, SessionMeta>();
	/** sessionId → 串行锁尾 */
	const sessionLocks = new Map<string, Promise<void>>();
	let shuttingDown = false;

	const authorize = async (scope: SessionScope): Promise<SessionGrant | undefined> => {
		if (scope.parent) {
			const role = scope.parent.role as SubagentRoleName;
			if (!(role in SUBAGENT_PROMPTS)) return undefined;
			const parentTurn = activeBySession.get(scope.parent.sessionId);
			const workspaceId =
				parentTurn?.project ??
				metaBySession.get(scope.parent.sessionId)?.project ??
				(await options.store.read(scope.parent.sessionId))?.meta.project;
			if (!workspaceId) return undefined;
			// 只有 ops_inspector 与 log_analyst 需要查询生产 ACK;任何子代理都不给状态写工具
			const extraTools =
				(role === "ops_inspector" || role === "log_analyst") && (parentTurn?.ackGet || parentTurn?.ackSecretCheck)
					? createReleaseTools({
							...(parentTurn.ackGet ? { ackGet: parentTurn.ackGet } : {}),
							...(parentTurn.ackSecretCheck ? { ackSecretCheck: parentTurn.ackSecretCheck } : {}),
						})
					: [];
			return {
				workspaceId,
				model,
				streamFn,
				tools: [...sandboxTools, ...extraTools],
				systemPrompt: SUBAGENT_PROMPTS[role],
				describeTool: describeToolCall,
				compaction: { auto: true, threshold: 0.5 },
			};
		}

		const turn = activeBySession.get(scope.sessionId);
		if (turn) {
			return {
				workspaceId: turn.project,
				model,
				streamFn,
				tools: [...sandboxTools, ...turn.tools],
				systemPrompt: SYSTEM_PROMPT,
				describeTool: describeToolCall,
				compaction: { auto: true, threshold: 0.5 },
				...(turn.enableSubagents ? { subagents: SUBAGENT_POLICY } : {}),
			};
		}

		// 空闲期读快照或控制子代理时的兜底只读授权
		const stored = metaBySession.get(scope.sessionId) ?? (await options.store.read(scope.sessionId))?.meta;
		if (!stored) return undefined;
		metaBySession.set(scope.sessionId, stored);
		return {
			workspaceId: stored.project,
			model,
			streamFn,
			tools: [...sandboxTools],
			systemPrompt: SYSTEM_PROMPT,
			describeTool: describeToolCall,
			compaction: { auto: true, threshold: 0.5 },
		};
	};

	const runtime = createAgentRuntime({
		host: HOST,
		store: options.store,
		sessionCache: SESSION_CACHE_POLICY,
		authorize,
	});

	const client = runtime.bindSubject(SUBJECT, (event) => {
		if (event.parent) {
			// 子代理事件挂到父会话元信息上推送给值班台,不触发父请求的终态判定
			const parentMeta = activeBySession.get(event.parent.sessionId)?.meta ?? metaBySession.get(event.parent.sessionId);
			if (parentMeta) options.activity?.publishRuntime(parentMeta, event);
			return;
		}
		const turn = activeBySession.get(event.sessionId);
		const meta = turn?.meta ?? metaBySession.get(event.sessionId);
		if (meta) options.activity?.publishRuntime(meta, event);
		if (!turn) return;
		if (event.type === "queued" && !turn.requestId) {
			turn.requestId = event.requestId;
			// queued 刚提交时立刻登记本轮请求元信息,紧接着 started 落盘时即写入磁盘
			options.store.recordRequest(turn.meta.sessionId, event.requestId, turn.requestMeta, {
				batchId: turn.batchId,
				batchIids: turn.batchIids,
			});
			return;
		}
		if (turn.requestId && event.requestId !== turn.requestId) return;
		if (event.type === "started") {
			turn.requestId ??= event.requestId;
			turn.runId = event.runId;
		} else if (event.type === "text_delta") {
			turn.currentSegment += event.delta;
		} else if (event.type === "tool_started") {
			if (turn.currentSegment.trim()) turn.lastSegment = turn.currentSegment;
			turn.currentSegment = "";
		} else if (
			event.type === "tool_result" &&
			!event.isError &&
			turn.enableSubagents &&
			turn.requestMeta.stage !== "chat" &&
			turn.requestMeta.stage !== "retro" &&
			STAGE_CONCLUSION_TOOLS.has(event.toolName)
		) {
			// 持久会话跨阶段复用，按本轮阶段判断。异步发出停止请求，避免在事件回调里等待子会话收尾。
			void client.controlSubagent(event.sessionId, { action: "stop" }).catch(() => {});
		} else if (event.type === "terminal") {
			turn.resolveTerminal(event);
		}
	});

	const executeTurn = async (run: StageRun, sessionId: string, meta: SessionMeta): Promise<StageRunResult> => {
		const startedAt = now();
		let resolveTerminal!: (event: TerminalEvent) => void;
		let rejectTerminal!: (error: unknown) => void;
		const terminal = new Promise<TerminalEvent>((resolve, reject) => {
			resolveTerminal = resolve;
			rejectTerminal = reject;
		});
		let finishDone!: () => void;
		const done = new Promise<void>((resolve) => {
			finishDone = resolve;
		});

		const requestMeta: RequestMeta = {
			stage: run.session.stage,
			...(run.session.trigger ? { trigger: run.session.trigger } : {}),
			...(run.session.actor ? { actor: run.session.actor } : {}),
			...(run.session.role ? { role: run.session.role } : {}),
			startedAt: startedAt.toISOString(),
		};

		const turn: ActiveTurn = {
			meta,
			project: run.session.project,
			tools: run.tools,
			ackGet: run.ackGet,
			ackSecretCheck: run.ackSecretCheck,
			enableSubagents: run.enableSubagents ?? true,
			requestMeta,
			batchId: run.session.batchId,
			batchIids: run.session.batchIids,
			currentSegment: "",
			lastSegment: "",
			resolveTerminal,
			rejectTerminal,
			done,
		};

		activeBySession.set(sessionId, turn);
		metaBySession.set(sessionId, meta);
		run.onBegin?.(sessionId);

		let timer: ReturnType<typeof setTimeout> | undefined;
		let timedOut = false;
		let storageFault = false;
		try {
			const request = await client.submit(sessionId, run.prompt);
			if (!turn.requestId) {
				turn.requestId = request.requestId;
				options.store.recordRequest(sessionId, request.requestId, requestMeta, {
					batchId: run.session.batchId,
					batchIids: run.session.batchIids,
				});
			}
			timer = setTimeout(() => {
				timedOut = true;
				const cancel = (async () => {
					if (turn.runId) return client.cancelRunning(sessionId, turn.runId);
					const current = await client.cancelQueued(sessionId, request.requestId);
					// 超时撞在刚进入 running 的瞬间时补调 cancelRunning,避免取消落空
					if (current.status === "running" && current.runId) {
						return client.cancelRunning(sessionId, current.runId);
					}
					return current;
				})();
				void cancel.catch((error: unknown) => {
					storageFault = true;
					console.warn("[release-agent] 取消超时会话失败:", error instanceof Error ? error.message : error);
					// 运行时已故障(如磁盘满写快照失败)时不会再发 terminal,拒绝等待避免永久锁死队列
					rejectTerminal(error);
				});
			}, run.timeoutMs);
			timer.unref?.();

			const result = await terminal;
			if (timedOut) throw new Error(`阶段会话超过 ${Math.round(run.timeoutMs / 1000)} 秒,已取消`);
			if (result.status !== "succeeded") {
				throw new Error(`阶段会话结束,状态 ${result.status}${result.failure ? `:${result.failure.message}` : ""}`);
			}
			return {
				sessionId,
				requestId: request.requestId,
				text: turn.currentSegment.trim() || turn.lastSegment.trim(),
			};
		} catch (error) {
			if (error instanceof Error && error.message.includes("未能提交")) storageFault = true;
			throw error;
		} finally {
			if (timer) clearTimeout(timer);
			activeBySession.delete(sessionId);
			finishDone();
			if (storageFault) {
				// 持久化故障后主动驱逐故障会话缓存,待磁盘恢复时从存储重读而不必重启进程
				void client.evictSession(sessionId).catch(() => {});
			}
		}
	};

	const run: StageRunner = async (input) => {
		if (shuttingDown) throw new Error("服务正在停机,不再启动新的阶段会话");
		const startedAt = now();
		const sessionId =
			input.session.sessionId ??
			sessionIdOf(input.session.project, input.session.iid, input.session.sessionStage ?? input.session.stage, startedAt);

		// 同一主会话按顺序串行执行,避免两个阶段或对话轮次互相覆盖动态授权工具集
		const previous = sessionLocks.get(sessionId) ?? Promise.resolve();
		let release!: () => void;
		const current = new Promise<void>((resolve) => {
			release = resolve;
		});
		const tail = previous.then(() => current);
		sessionLocks.set(sessionId, tail);
		await previous;

		try {
			const existing = await options.store.read(sessionId);
			const meta: SessionMeta = existing?.meta ?? {
				sessionId,
				project: input.session.project,
				iid: input.session.iid,
				stage: input.session.sessionStage ?? input.session.stage,
				...(input.session.batchId ? { batchId: input.session.batchId } : {}),
				...(input.session.batchIids && input.session.batchIids.length > 0
					? { batchIids: [...input.session.batchIids] }
					: {}),
				startedAt: startedAt.toISOString(),
			};
			if (!existing) options.store.begin(meta);
			return await executeTurn(input, sessionId, meta);
		} finally {
			release();
			if (sessionLocks.get(sessionId) === tail) sessionLocks.delete(sessionId);
		}
	};

	return {
		run,
		async steer(sessionId, input) {
			const turn = activeBySession.get(sessionId);
			if (!turn?.runId) return false;
			try {
				await client.steer(sessionId, turn.runId, randomUUID(), input);
				return true;
			} catch {
				return false;
			}
		},
		isActive(sessionId) {
			return activeBySession.has(sessionId);
		},
		async shutdown(graceMs = 25_000) {
			shuttingDown = true;
			const pending = [...activeBySession.entries()];
			if (pending.length === 0) return;
			const allDone = Promise.allSettled(pending.map(([, turn]) => turn.done));
			const timedOut = await Promise.race([
				allDone.then(() => false),
				new Promise<boolean>((resolve) => {
					const t = setTimeout(() => resolve(true), graceMs);
					t.unref?.();
				}),
			]);
			if (!timedOut) return;
			// 宽限期满后主动停止活跃子代理与在途运行,确保已执行记录落盘后再退出
			await Promise.allSettled(
				[...activeBySession.entries()].map(async ([sessionId, turn]) => {
					await client.controlSubagent(sessionId, { action: "stop" }).catch(() => {});
					if (turn.runId) {
						await client.cancelRunning(sessionId, turn.runId).catch(() => {});
					} else if (turn.requestId) {
						const cur = await client.cancelQueued(sessionId, turn.requestId).catch(() => undefined);
						if (cur?.status === "running" && cur.runId) {
							await client.cancelRunning(sessionId, cur.runId).catch(() => {});
						}
					}
				}),
			);
			await Promise.race([
				Promise.allSettled([...activeBySession.values()].map((turn) => turn.done)),
				new Promise<void>((resolve) => {
					const t = setTimeout(resolve, 5_000);
					t.unref?.();
				}),
			]);
		},
	};
}

/**
 * 创建基于共享运行时的阶段会话执行器(兼容旧签名,底层委托给常驻单例 createReleaseRuntime)
 *
 * @param options 沙箱、工作区、会话存储与实时事件;llm 缺省时按 LLM_* 环境变量构建(测试可注入脚本化模型)
 * @returns 执行器
 */
export function createRuntimeStageRunner(options: {
	sandbox: Sandbox;
	workspaceDir: string;
	store: FileSessionStore;
	activity?: ActivityHub;
	llm?: { model: Model<Api>; streamFn: RuntimeModelStream };
	now?: () => Date;
}): StageRunner {
	return createReleaseRuntime(options).run;
}
