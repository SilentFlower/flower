#!/usr/bin/env node
/**
 * flower-release-agent 命令行入口
 *
 * - `serve`:主容器,接收 Webhook、编排上线,持有写凭据;
 * - `sandbox`:沙箱容器,执行 agent 的命令,只持有只读凭据。
 */

import { join } from "node:path";
import { createAckReader } from "./ack.js";
import { ActivityHub } from "./activity.js";
import { createReleaseRuntime, resolveModelConfig } from "./agent/session.js";
import { ConfigStore, readServeSecrets, requireEnv } from "./config.js";
import { createAppNotifier, createCardApi, startCardStream } from "./dingtalk-app.js";
import { createReleaseGitlab } from "./gitlab.js";
import { selectNotifier } from "./notify.js";
import { Orchestrator } from "./orchestrator.js";
import { FileReleaseArchive } from "./release-archive.js";
import { createSandbox } from "./sandbox/client.js";
import { startSandboxServer } from "./sandbox/server.js";
import { createReleaseServer } from "./server.js";
import { FileSessionStore } from "./session-store.js";
import { SpecRepo } from "./specs.js";
import { createStatusPage } from "./status-page.js";

const RECONCILE_INTERVAL_MS = 5 * 60_000;
/** agent 会话文件与上线单快照保留 30 天,每天清理一次 */
const SESSION_RETENTION_MS = 30 * 24 * 3_600_000;
const PRUNE_INTERVAL_MS = 24 * 3_600_000;

async function serve(): Promise<void> {
	const secrets = readServeSecrets(process.env);
	// 模型配置在启动期校验,漏配时直接退出,避免服务看似健康却每单都"agent 未给出结论"
	const model = resolveModelConfig();
	console.log(`[release-agent] 模型 ${model.provider}/${model.modelId},推理强度 ${model.thinkingLevel}`);
	const store = new ConfigStore(secrets.configPath);
	const initial = store.current();
	const sandbox = createSandbox(secrets.sandboxUrl, secrets.sandboxToken);
	const cards = secrets.dingtalkApp ? createCardApi(secrets.dingtalkApp) : undefined;
	const sessions = new FileSessionStore(join(secrets.stateDir, "sessions"));
	const archive = new FileReleaseArchive(join(secrets.stateDir, "releases"));
	const activity = new ActivityHub();
	const runtime = createReleaseRuntime({ sandbox, workspaceDir: secrets.workspaceDir, store: sessions, activity });
	const orchestrator = new Orchestrator({
		config: () => store.current(),
		gitlab: createReleaseGitlab(initial.gitlab.url, secrets.gitlabToken),
		sandbox,
		notifier: selectNotifier(cards && createAppNotifier(cards, () => store.current()), secrets.robot),
		cards,
		ack: createAckReader(() => store.current().ack),
		specs: new SpecRepo(
			join(secrets.stateDir, "specs"),
			`${initial.gitlab.url}/${initial.specRepo.project}.git`,
			initial.specRepo.branch,
			secrets.gitlabToken,
		),
		runStage: runtime.run,
		runtime,
		activity,
		archive,
		sessions,
		stateKey: secrets.stateKey,
		workspaceDir: secrets.workspaceDir,
	});

	await orchestrator
		.ensureLabels()
		.catch((error: unknown) =>
			console.warn("[release-agent] 补齐标签失败:", error instanceof Error ? error.message : error),
		);
	const statusPage = createStatusPage({
		overview: () => orchestrator.overview(),
		queue: () => orchestrator.status(),
		store: sessions,
		archive,
		specs: {
			catalog: (options) => orchestrator.specCatalog(options),
			file: (specPath) => orchestrator.specFile(specPath),
		},
		activity,
	});
	const server = createReleaseServer({ webhookSecret: secrets.webhookSecret, target: orchestrator, statusPage });
	server.listen(secrets.port, () => console.log(`[release-agent] 监听 :${secrets.port}`));

	const reconcile = () =>
		orchestrator
			.reconcile()
			.catch((error: unknown) =>
				console.error("[release-agent] 对账失败:", error instanceof Error ? error.message : error),
			);
	void reconcile();
	const timer = setInterval(reconcile, RECONCILE_INTERVAL_MS);
	const prune = () =>
		Promise.all([sessions.prune(SESSION_RETENTION_MS), archive.prune(SESSION_RETENTION_MS)]).catch((error: unknown) =>
			console.warn("[release-agent] 清理会话文件与上线单快照失败:", error instanceof Error ? error.message : error),
		);
	void prune();
	const pruneTimer = setInterval(prune, PRUNE_INTERVAL_MS);
	// 卡片按钮点击与 @上线助手 群消息共用同一条 Stream 长连接;同一个 Client ID 只能有一个连接,与单副本部署一致
	const stream = secrets.dingtalkApp
		? startCardStream(secrets.dingtalkApp, (action) => orchestrator.onCardAction(action), {
				onMessage: (message) => orchestrator.onBotMessage(message),
			})
		: undefined;

	let shuttingDown = false;
	for (const signal of ["SIGINT", "SIGTERM"] as const) {
		process.on(signal, () => {
			if (shuttingDown) return;
			shuttingDown = true;
			console.log(`[release-agent] 收到 ${signal},开始优雅关闭并等待在途会话收尾`);
			clearInterval(timer);
			clearInterval(pruneTimer);
			stream?.stop();
			server.close();
			void orchestrator
				.shutdown(25_000)
				.catch((error: unknown) =>
					console.warn("[release-agent] 优雅关闭出错:", error instanceof Error ? error.message : error),
				)
				.finally(() => process.exit(0));
		});
	}
}

async function sandbox(): Promise<void> {
	const port = Number.parseInt(process.env.SANDBOX_PORT ?? "4820", 10);
	await startSandboxServer({
		token: requireEnv(process.env, "SANDBOX_EXEC_TOKEN"),
		workspace: process.env.SANDBOX_WORKSPACE ?? "/workspace",
		port,
		host: process.env.SANDBOX_HOST ?? "127.0.0.1",
	});
	console.log(`[release-agent:sandbox] 监听 :${port}`);
}

const command = process.argv[2];
const main = command === "serve" ? serve : command === "sandbox" ? sandbox : undefined;
if (!main) {
	console.error("用法:flower-release-agent <serve|sandbox>");
	process.exit(1);
}
main().catch((error: unknown) => {
	console.error("[release-agent] 启动失败:", error instanceof Error ? error.message : error);
	process.exit(1);
});
