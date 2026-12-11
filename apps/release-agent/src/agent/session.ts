/**
 * 运行一次阶段会话
 *
 * 用 pi 会话 SDK 创建短会话:内置 bash / read / write / edit 换成转发到沙箱的版本,
 * 再加上本阶段的 release_* 工具。会话的资源发现目录是主容器里的空目录,
 * 不会从沙箱工作区加载扩展、技能或上下文文件。
 */

import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
	createAgentSessionFromServices,
	createAgentSessionServices,
	createBashToolDefinition,
	createEditToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	defineTool,
	resolveCliModel,
	SessionManager,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
	buildHavefunModel,
	getDefaultModel,
	getDefaultReasoningEffort,
	type ModelThinkingLevel,
	registerHavefunProviders,
} from "@flower-ai/flower-providers";
import { requireEnv } from "../config.js";
import { bindToWorkspace, type Sandbox } from "../sandbox/client.js";
import { SYSTEM_PROMPT } from "./prompts.js";

/** 一次阶段会话的输入 */
export interface StageRun {
	prompt: string;
	tools: ToolDefinition[];
	/** 超时后中止会话 */
	timeoutMs: number;
}

/** 阶段会话执行器;编排层依赖这个接口,测试时可以替换成假实现 */
export type StageRunner = (run: StageRun) => Promise<void>;

/** 解析后的模型配置 */
export interface ModelConfig {
	provider: string;
	modelId: string;
	thinkingLevel: ModelThinkingLevel;
}

/**
 * 读取并校验模型配置
 *
 * 启动时调用一次做 fail-fast:漏配 LLM_* 时进程直接退出,而不是到每个阶段才失败、
 * 被当作"agent 未给出结论"掩盖。推理强度按项目约定显式取 LLM_REASONING_EFFORT(或模型默认值),
 * 不落到 pi 内置默认。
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
 * 创建基于 pi 的阶段会话执行器
 *
 * @param options 沙箱、工作区和主容器状态目录
 * @returns 执行器
 */
export function createPiStageRunner(options: {
	sandbox: Sandbox;
	workspaceDir: string;
	stateDir: string;
}): StageRunner {
	return async (run) => {
		const cwd = join(options.stateDir, "pi-cwd");
		const agentDir = join(options.stateDir, "pi-agent");
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });

		const services = await createAgentSessionServices({
			cwd,
			agentDir,
			resourceLoaderOptions: {
				extensionFactories: [
					{ name: "flower-release-agent", factory: (pi) => registerHavefunProviders(pi, { appSource: "release-agent" }) },
				],
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
				appendSystemPrompt: [SYSTEM_PROMPT],
			},
		});
		for (const diagnostic of services.diagnostics) {
			if (diagnostic.type !== "info") console.warn(`[release-agent] ${diagnostic.message}`);
		}
		const model = resolveModelConfig();
		const selected = resolveCliModel({
			cliProvider: model.provider,
			cliModel: model.modelId,
			cliThinking: model.thinkingLevel,
			modelRuntime: services.modelRuntime,
		});
		if (!selected.model) throw new Error(selected.error ?? "上线 agent 的模型不可用");

		// pi 工具按会话 cwd 定位命令和相对路径,会话 cwd 只存在于主容器,转发前映射到沙箱工作区
		const operations = bindToWorkspace(options.sandbox.operations, cwd, options.workspaceDir);
		// defineTool 只做类型收敛(返回值带 AnyToolDefinition),便于与 release_* 工具放进同一数组
		const tools: ToolDefinition[] = [
			defineTool(
				createBashToolDefinition(options.workspaceDir, { operations: operations.bash, exposeSessionEnvironment: false }),
			),
			defineTool(createReadToolDefinition(options.workspaceDir, { operations: operations.read })),
			defineTool(createWriteToolDefinition(options.workspaceDir, { operations: operations.write })),
			defineTool(createEditToolDefinition(options.workspaceDir, { operations: operations.edit })),
			...run.tools,
		];
		const { session } = await createAgentSessionFromServices({
			services,
			sessionManager: SessionManager.inMemory(cwd),
			model: selected.model,
			thinkingLevel: selected.thinkingLevel ?? model.thinkingLevel,
			// 同名自定义工具会覆盖内置实现;显式白名单保证不会启用其它内置工具
			customTools: tools,
			tools: tools.map((tool) => tool.name),
		});
		const timer = setTimeout(() => void session.abort(), run.timeoutMs);
		try {
			await session.bindExtensions({
				mode: "print",
				onError: (error) => console.error(`[release-agent] 扩展错误 ${error.extensionPath} ${error.error}`),
			});
			await session.prompt(run.prompt);
			await session.waitForIdle();
		} finally {
			clearTimeout(timer);
			session.dispose();
		}
	};
}
