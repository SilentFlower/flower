import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isContextOverflow } from "@earendil-works/pi-ai";
import { isFailureText } from "./model-failure.mjs";
import { reasoningLevels } from "./model-library.mjs";

const protocol = 1;

/** 管理本机工作台的专用运行时子进程和模型调用 IPC。
 * @param options Electron 启动器、分区、模型代理、助手名字 assistant（系统提示里的自称，企业版按策略换）、模型库描述 models（[{ serviceId, modelId, model }]，子代理角色按所选模型取用）、个人全局指令、随安装包提供的扩展追加的系统提示 extensionInstructions、插件提供的技能与子代理目录 pluginSources（{ skills, agents, documents }，documents 为能不能用官方插件「Office 文档」）、自动压缩设置 compaction（{ auto, threshold 百分比 }）、WSL 助手程序 wsl（{ amd64, arm64 }，仅 Windows）和事件回调；onRetry 接收带会话与请求归属的自动重试通知，
 * onUsage 接收每次模型调用的用量（带会话、请求与所属轮次 owner，子代理的 owner 是派出它的父轮次），
 * onLog 接收工作进程退出、失去响应与异常的运行日志条目；audit 为受信扩展要不要 worker 报读写、带不带内容
 * （{ reads, readBytes, writes, writeBytes }，随初始化下发，之后经 audit 帧更新），onAudit 接收 worker 报来的审计单向帧
 * （audit-event 读取、audit-commit / audit-release 写入的提交与放弃；调用被取消时也以 audit-release 告知），
 * auditWrite 处理写文件前的企业裁决与快照预留（宿主调用 audit-write）；webCall 处理读网页与联网搜索（帧的 op 区分操作）；
 * goalCall 处理目标模式的清单与结束标记；memory 为记忆视图（开关、个人资料与偏好），memoryCall 处理 memory 工具的写入、搜索与读取；
 * delegateCall 处理「交给伙伴」：建立或续用往来记录、提交并等对方做完；
 * powershell 为电脑上 PowerShell 7 的版本（仅 Windows，没有时为空），写进系统提示，晚找到时经 powershell 帧补发
 * @returns 启动、请求与关闭操作
 */
export function createRuntimeHost({
	fork,
	directory,
	model,
	assistant = "Flower",
	models = [],
	instructions = "",
	extensionInstructions = "",
	pluginSources = { skills: [], agents: [] },
	memory = { enabled: false },
	compaction,
	wsl,
	audit = { reads: false, readBytes: false, writes: false, writeBytes: false },
	powershell,
	onAudit,
	auditWrite,
	onEvent,
	onReasoning,
	onRetry,
	onUsage,
	onLog,
	onExit,
	gateway,
	authorizeTool,
	requestQuestion,
	mcpTools,
	callMcp,
	webCall,
	goalCall,
	memoryCall,
	delegateCall,
	runShell,
	shellJob,
}) {
	const env = Object.fromEntries(
		Object.entries(process.env).filter(([key]) => /^(systemroot|windir|temp|tmp)$/i.test(key)),
	);
	const child = fork(fileURLToPath(new URL("./worker.mjs", import.meta.url)), [], {
		serviceName: "Flower Desktop Runtime",
		env,
		stdio: "ignore",
	});
	const pending = new Map();
	const streams = new Map();
	const approvals = new Map();
	const questions = new Map();
	// worker 发起、由 Main 完成的 MCP 与命令请求，按帧 ID 保存取消控制。
	const hostCalls = new Map();
	let closed = false;

	function send(frame) {
		if (closed) return;
		try {
			child.postMessage({ protocol, ...frame });
		} catch {
			close();
		}
	}

	function close(kill = true) {
		if (closed) return;
		closed = true;
		for (const controller of streams.values()) controller.abort();
		streams.clear();
		for (const controller of approvals.values()) controller.abort();
		approvals.clear();
		for (const controller of questions.values()) controller.abort();
		questions.clear();
		for (const controller of hostCalls.values()) controller.abort();
		hostCalls.clear();
		for (const { reject, timeout } of pending.values()) {
			clearTimeout(timeout);
			reject(new Error("当前工作进程已关闭"));
		}
		pending.clear();
		if (kill) child.kill();
		else onExit();
	}

	async function approvalRequest(frame) {
		if (approvals.has(frame.id)) return;
		const controller = new AbortController();
		approvals.set(frame.id, controller);
		let decision = "deny";
		let reason;
		try {
			// Main 交回 { decision, reason? }：企业扩展拒绝时带理由，worker 把它交给模型。
			const verdict = await authorizeTool?.(frame, controller.signal);
			decision = (typeof verdict === "string" ? verdict : verdict?.decision) ?? "deny";
			if (typeof verdict?.reason === "string") reason = verdict.reason;
		} catch {
			// Host 无法核验授权时，工具按拒绝处理。
		} finally {
			approvals.delete(frame.id);
		}
		if (!controller.signal.aborted)
			send({ type: "approval-decision", id: frame.id, decision, ...(reason && { reason }) });
	}

	/**
	 * 把 worker 的请求交给 Main 处理，结果或错误信息回帧。worker 取消后不再回复。
	 * @param {object} frame worker 请求帧
	 * @param {string} reply 回帧类型
	 * @param {Function} [handler] Main 的处理函数
	 */
	async function hostRequest(frame, reply, handler) {
		if (hostCalls.has(frame.id)) return;
		const controller = new AbortController();
		hostCalls.set(frame.id, controller);
		let message;
		try {
			if (!handler) throw new Error("当前应用不支持该操作。");
			message = { result: await handler(frame, controller.signal) };
		} catch (error) {
			message = { error: error instanceof Error ? error.message : String(error) };
		} finally {
			hostCalls.delete(frame.id);
		}
		if (!controller.signal.aborted) send({ type: reply, id: frame.id, ...message });
	}

	async function questionRequest(frame) {
		if (questions.has(frame.id)) return;
		const controller = new AbortController();
		questions.set(frame.id, controller);
		let selection;
		try {
			selection = await requestQuestion?.(frame, controller.signal);
		} catch {
			// 无法核验的提问视为已失效，工具不会收到虚构的用户选择。
		} finally {
			questions.delete(frame.id);
		}
		if (!controller.signal.aborted) send({ type: "question-decision", id: frame.id, selection });
	}

	/**
	 * 向工作进程发送命令并等待响应；超时视为进程失去响应并关闭。
	 * @param {string} type 命令
	 * @param {object} [fields] 命令字段
	 * @param {number} [timeoutMs] 超时，手动压缩等模型调用需要更长时间
	 * @returns {Promise<unknown>} 响应值
	 */
	function call(type, fields = {}, timeoutMs = 20000) {
		if (closed) return Promise.reject(new Error("当前工作进程已关闭"));
		const id = randomUUID();
		return new Promise((resolve, reject) => {
			const timeout = setTimeout(() => {
				pending.delete(id);
				onLog?.({ process: "host", category: "worker-timeout", reason: type });
				reject(new Error("工作进程响应超时"));
				close();
				onExit();
			}, timeoutMs);
			pending.set(id, { resolve, reject, timeout });
			send({ id, type, ...fields });
		});
	}

	async function modelRequest(frame) {
		const { id, context, maxTokens, reasoningOff, session, requestId, owner, modelRef, offline, thinking } = frame;
		if (streams.has(id)) return;
		const controller = new AbortController();
		streams.set(id, controller);
		const owned = typeof session === "string" && typeof requestId === "string";
		// 手动压缩等不属于请求的调用没有 owner，只计入统计。
		const turn =
			typeof owner?.session === "string" && typeof owner.requestId === "string"
				? { session: owner.session, requestId: owner.requestId }
				: undefined;
		try {
			// 子代理角色选了别的模型时带上服务商与模型，Main 按它另开模型流；关掉联网的角色不带自带搜索。
			const ref =
				typeof modelRef?.serviceId === "string" && typeof modelRef.modelId === "string"
					? { serviceId: modelRef.serviceId, modelId: modelRef.modelId }
					: undefined;
			const events = await gateway({
				context,
				maxTokens,
				reasoningOff,
				...(ref && { modelRef: ref }),
				...(offline === true && { offline: true }),
				// 主代理给子代理指定的推理档位，只认档位名，Main 按所用模型就近取档。
				...(reasoningLevels.includes(thinking) && { thinking }),
				signal: controller.signal,
				purpose: reasoningOff ? "summary" : "chat",
				// 发起这次调用的会话（受信扩展的模型裁决与 model.finished 用）与请求（换人登录后拒绝上一位的运行再发请求）。
				...(typeof session === "string" && { session }),
				...(owned && { requestId }),
				onRetry: owned ? (info) => onRetry?.({ sessionId: session, requestId, ...info }) : undefined,
				onUsage: (info) =>
					onUsage?.({ sessionId: typeof session === "string" ? session : undefined, owner: turn, ...info }),
			});
			for await (const event of events) {
				if (closed || controller.signal.aborted) break;
				// SDK 的原始错误可能含网关返回体：只放行上下文超长标记与 gateway 生成的分类说明，其余换成固定提示。
				const message = event.error?.errorMessage;
				const safe =
					event.type === "error"
						? {
								...event,
								error: {
									...event.error,
									errorMessage: isContextOverflow(event.error)
										? "exceeds the context window"
										: isFailureText(message)
											? message
											: "模型请求未完成",
								},
							}
						: event;
				send({ type: "model-event", id, event: safe });
			}
		} catch (error) {
			send({ type: "model-failed", id, overflow: error?.code === "context-limit" });
		} finally {
			streams.delete(id);
			send({ type: "model-end", id });
		}
	}

	child.on("message", (frame) => {
		if (closed || !frame || frame.protocol !== protocol) return;
		switch (frame.kind) {
			case "response": {
				const record = pending.get(frame.id);
				if (!record) return;
				pending.delete(frame.id);
				clearTimeout(record.timeout);
				if (frame.error) record.reject(new Error(frame.error));
				else record.resolve(frame.value);
				break;
			}
			case "event":
				onEvent(frame.event);
				break;
			case "audit-event":
			case "audit-commit":
			case "audit-release":
				onAudit?.(frame);
				break;
			case "reasoning":
				if (typeof frame.sessionId === "string" && typeof frame.requestId === "string" && typeof frame.text === "string")
					onReasoning?.({
						sessionId: frame.sessionId,
						requestId: frame.requestId,
						text: frame.text.slice(0, 120),
						// 展开时显示的这一段推理原文，worker 已限制为末尾 2 KiB。
						detail: typeof frame.detail === "string" ? frame.detail.slice(-2048) : "",
					});
				break;
			case "model":
				if (typeof frame.id === "string") void modelRequest(frame);
				break;
			case "log":
				// 只接收约定的异常类别与字符串字段，其余丢弃；脱敏由运行日志负责。
				if (frame.category === "worker-error")
					onLog?.({
						process: "worker",
						category: "worker-error",
						...(typeof frame.code === "string" && { code: frame.code }),
						...(typeof frame.message === "string" && { message: frame.message }),
					});
				break;
			case "cancel-model":
				streams.get(frame.id)?.abort();
				break;
			case "approval":
				if (typeof frame.id === "string") void approvalRequest(frame);
				break;
			case "cancel-approval":
				approvals.get(frame.id)?.abort();
				break;
			case "question":
				if (typeof frame.id === "string") void questionRequest(frame);
				break;
			case "cancel-question":
				questions.get(frame.id)?.abort();
				break;
			case "mcp-tools":
				if (typeof frame.id === "string") void hostRequest(frame, "mcp-tools-result", mcpTools);
				break;
			case "mcp-call":
				if (typeof frame.id === "string") void hostRequest(frame, "mcp-call-result", callMcp);
				break;
			case "web":
				if (typeof frame.id === "string") void hostRequest(frame, "web-result", webCall);
				break;
			case "goal":
				if (typeof frame.id === "string") void hostRequest(frame, "goal-result", goalCall);
				break;
			case "memory":
				if (typeof frame.id === "string") void hostRequest(frame, "memory-result", memoryCall);
				break;
			case "delegate":
				if (typeof frame.id === "string") void hostRequest(frame, "delegate-result", delegateCall);
				break;
			case "shell":
				if (typeof frame.id === "string") void hostRequest(frame, "shell-result", runShell);
				break;
			case "shell-job":
				if (typeof frame.id === "string") void hostRequest(frame, "shell-job-result", shellJob);
				break;
			case "audit-write":
				if (typeof frame.id === "string") void hostRequest(frame, "audit-write-result", auditWrite);
				break;
			case "cancel-host-call":
				hostCalls.get(frame.id)?.abort();
				// 写入放行后才取消的：票据还在 Main，按放弃结算。
				if (typeof frame.id === "string") onAudit?.({ kind: "audit-release", ticket: frame.id });
				break;
		}
	});
	child.once("exit", (code) => {
		// 主动关闭（退出、更新、重启工作进程）时已先标记 closed。
		onLog?.({
			process: "host",
			category: "worker-exit",
			...(Number.isInteger(code) && { exitCode: code }),
			reason: closed ? "expected" : "unexpected",
		});
		close(false);
	});
	return {
		call,
		close,
		ready: call("init", {
			directory: join(directory, "sessions"),
			model,
			assistant,
			models,
			instructions,
			extensionInstructions,
			pluginSources,
			memory,
			compaction,
			wsl,
			audit,
			powershell,
		}),
	};
}
