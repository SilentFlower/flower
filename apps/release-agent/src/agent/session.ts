/**
 * 运行一次阶段会话
 *
 * 会话交给共享运行时 @flower-ai/agent-runtime 的原生授权执行:运行时装配 pi Agent、调度、取消,
 * 并把每次提交的会话快照(工具步骤、结果、结论)写进文件存储,运行状态网页直接读它。
 * 工具是沙箱里的 bash / read / write / edit(经沙箱 exec 服务执行,主容器凭据不进沙箱)
 * 加上本阶段的 release_* 工具。系统提示只有 SYSTEM_PROMPT,不加载扩展、技能或上下文文件。
 */

import type { AgentTool } from "@earendil-works/pi-agent-core";
import { type Api, hasApi, type Model, type ThinkingLevel } from "@earendil-works/pi-ai";
import { streamSimple as streamAnthropic } from "@earendil-works/pi-ai/api/anthropic-messages";
import { streamSimple as streamGemini } from "@earendil-works/pi-ai/api/google-generative-ai";
import { streamSimple as streamCompletions } from "@earendil-works/pi-ai/api/openai-completions";
import { streamSimple as streamResponses } from "@earendil-works/pi-ai/api/openai-responses";
import { createBashTool, createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-coding-agent";
import { createAgentRuntime, type RuntimeEvent, type RuntimeModelStream } from "@flower-ai/agent-runtime";
import {
	buildHavefunModel,
	getDefaultModel,
	getDefaultReasoningEffort,
	type ModelThinkingLevel,
	type ProviderName,
} from "@flower-ai/flower-providers";
import { type ActivityHub, describeToolCall } from "../activity.js";
import { requireEnv } from "../config.js";
import type { Sandbox } from "../sandbox/client.js";
import { type FileSessionStore, type SessionMeta, sessionIdOf } from "../session-store.js";
import { SYSTEM_PROMPT } from "./prompts.js";
import { tool } from "./tools.js";

/** 一次阶段会话的输入 */
export interface StageRun {
	prompt: string;
	tools: AgentTool[];
	/** 超时后取消会话 */
	timeoutMs: number;
	/** 会话归属,写进会话文件供运行状态网页归组 */
	session: { project: string; iid: number; stage: string };
	/** 会话登记后回传会话 ID,编排层据此记录拦截、失败等的依据 */
	onBegin?: (sessionId: string) => void;
}

/** 阶段会话执行器;编排层依赖这个接口,测试时可以替换成假实现 */
export type StageRunner = (run: StageRun) => Promise<void>;

/** 解析后的模型配置 */
export interface ModelConfig {
	provider: ProviderName;
	modelId: string;
	thinkingLevel: ModelThinkingLevel;
}

/** 运行时的宿主名与主体:release-agent 是单一服务主体 */
const HOST = "flower-release-agent";
const SUBJECT = { kind: "service", id: "release-agent" } as const;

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
 * 创建基于共享运行时的阶段会话执行器
 *
 * 每次阶段运行创建一个运行时实例和一个新会话(各阶段之间不共享上下文,与改造前一致);
 * 实例随本次运行结束释放,常驻服务不会在内存里越积越多会话,快照留在文件存储里。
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
	const { model, streamFn } = options.llm ?? defaultLlm();
	const { operations } = options.sandbox;
	// pi 的内置工具实现,执行后端换成沙箱;没有 pi 会话,工具 cwd 就是沙箱工作区
	const sandboxTools: AgentTool[] = [
		tool(createBashTool(options.workspaceDir, { operations: operations.bash, exposeSessionEnvironment: false })),
		tool(createReadTool(options.workspaceDir, { operations: operations.read })),
		tool(createWriteTool(options.workspaceDir, { operations: operations.write })),
		tool(createEditTool(options.workspaceDir, { operations: operations.edit })),
	];
	const now = options.now ?? (() => new Date());

	return async (run) => {
		const startedAt = now();
		const meta: SessionMeta = {
			sessionId: sessionIdOf(run.session.project, run.session.iid, run.session.stage, startedAt),
			...run.session,
			startedAt: startedAt.toISOString(),
		};
		options.store.begin(meta);
		run.onBegin?.(meta.sessionId);

		type Terminal = Extract<RuntimeEvent, { type: "terminal" }>;
		let resolveTerminal!: (event: Terminal) => void;
		let rejectTerminal!: (error: unknown) => void;
		const terminal = new Promise<Terminal>((resolve, reject) => {
			resolveTerminal = resolve;
			rejectTerminal = reject;
		});
		let runId: string | undefined;
		const runtime = createAgentRuntime({
			host: HOST,
			store: options.store,
			authorize: () => ({
				workspaceId: run.session.project,
				model,
				streamFn,
				tools: [...sandboxTools, ...run.tools],
				systemPrompt: SYSTEM_PROMPT,
				describeTool: describeToolCall,
				// 阶段会话很短,超出窗口说明输出异常,直接失败比自动压缩后继续更容易发现问题
				compaction: { auto: false },
			}),
		});
		const client = runtime.bindSubject(SUBJECT, (event) => {
			options.activity?.publishRuntime(meta, event);
			if (event.type === "started") runId = event.runId;
			if (event.type === "terminal") resolveTerminal(event);
		});

		const request = await client.submit(meta.sessionId, run.prompt);
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			const cancel = (async () => {
				if (runId) return client.cancelRunning(meta.sessionId, runId);
				const current = await client.cancelQueued(meta.sessionId, request.requestId);
				// 超时撞在刚进入 running 的瞬间时补调 cancelRunning,避免取消落空
				if (current.status === "running" && current.runId) {
					return client.cancelRunning(meta.sessionId, current.runId);
				}
				return current;
			})();
			void cancel.catch((error: unknown) => {
				console.warn("[release-agent] 取消超时会话失败:", error instanceof Error ? error.message : error);
				// 运行时已故障(如磁盘满写快照失败)时不会再发 terminal,拒绝等待避免永久锁死队列
				rejectTerminal(error);
			});
		}, run.timeoutMs);
		timer.unref?.();
		try {
			const result = await terminal;
			if (timedOut) throw new Error(`阶段会话超过 ${Math.round(run.timeoutMs / 1000)} 秒,已取消`);
			if (result.status !== "succeeded") {
				throw new Error(`阶段会话结束,状态 ${result.status}${result.failure ? `:${result.failure.message}` : ""}`);
			}
		} finally {
			clearTimeout(timer);
		}
	};
}
