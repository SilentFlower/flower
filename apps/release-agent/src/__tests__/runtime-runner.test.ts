/**
 * 基于共享运行时的阶段会话执行器测试
 *
 * 用脚本化模型流跑完整一轮:模型先调 bash(经沙箱执行,工作区为 cwd),再调 release_* 工具,最后给结论。
 * 覆盖:工具真实执行、会话快照带工具步骤写进文件存储、实时事件(不含流式正文、命令打码)、
 * 模型失败与超时取消时抛错。
 */

import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, AssistantMessage, JsonObject, Model } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream, getCurrentTools } from "@earendil-works/pi-ai";
import type { RuntimeModelStream } from "@flower-ai/agent-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActivityHub } from "../activity.js";
import { createReleaseRuntime, createRuntimeStageRunner } from "../agent/session.js";
import { createReleaseTools, type ResultReport } from "../agent/tools.js";
import type { Sandbox } from "../sandbox/client.js";
import { FileSessionStore, sessionIdOf } from "../session-store.js";

const MODEL: Model<Api> = {
	id: "fake-model",
	name: "fake",
	api: "openai-responses",
	provider: "fake",
	baseUrl: "http://fake",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 8_000,
} as Model<Api>;

/**
 * 主会话先执行 bash 或派出异步子代理，再调用指定工具并给出结论。
 * @param options 模型失败、挂起或异步派发脚本
 * @returns 供运行时调用的模型流
 */
function scriptedStream(
	options: {
		fail?: boolean;
		hang?: boolean;
		asyncTask?: { tool: string; args: JsonObject; result: Promise<void> };
	} = {},
): RuntimeModelStream {
	return (model, context, streamOptions) => {
		const stream = createAssistantMessageEventStream();
		const base = {
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			timestamp: Date.now(),
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			content: [],
			stopReason: "stop",
		} as unknown as AssistantMessage;
		const finish = (message: AssistantMessage) => {
			stream.push({ type: "start", partial: base });
			// 运行时按流式正文累计请求记录的 text,真实模型也是逐段推送
			message.content.forEach((part, contentIndex) => {
				if (part.type !== "text") return;
				stream.push({ type: "text_start", contentIndex, partial: base });
				stream.push({ type: "text_delta", contentIndex, delta: part.text, partial: message });
				stream.push({ type: "text_end", contentIndex, content: part.text, partial: message });
			});
			stream.push({ type: "done", reason: message.stopReason as "stop", message });
			stream.end();
		};
		queueMicrotask(() => {
			const task = options.asyncTask;
			// 子代理没有派发工具，等测试放行后才交回日志结论，期间可以被主会话取消。
			if (options.hang || (task && !getCurrentTools(context.messages).some((tool) => tool.name === "subagent"))) {
				streamOptions?.signal?.addEventListener("abort", () => {
					stream.push({ type: "error", reason: "aborted", error: { ...base, stopReason: "aborted" } });
					stream.end();
				});
				void task?.result.then(() => {
					if (!streamOptions?.signal?.aborted) finish({ ...base, content: [{ type: "text", text: "日志正常" }] });
				});
				return;
			}
			if (options.fail) {
				stream.push({ type: "error", reason: "error", error: { ...base, stopReason: "error", errorMessage: "模型 500" } });
				stream.end();
				return;
			}
			const results = context.messages.filter((message) => message.role === "toolResult").length;
			const call = (name: string, args: JsonObject) =>
				finish({
					...base,
					content: [{ type: "toolCall", id: `call-${results}`, name, arguments: args }],
					stopReason: "toolUse",
				});
			if (task && results === 0) call("subagent", { agent: "log_analyst", task: "检查日志", mode: "async" });
			else if (task && results === 1) call(task.tool, task.args);
			else if (results === 0)
				call("bash", { command: 'curl -H "PRIVATE-TOKEN: glpat-literal" $GITLAB_URL/api/v4/version' });
			else if (results === 1) call("release_report_result", { ok: true, summary: "Pod 全部 Ready" });
			else finish({ ...base, content: [{ type: "text", text: "已上报:上线成功" }] });
		});
		return stream;
	};
}

describe("共享运行时阶段会话", () => {
	let dir: string;
	let commands: Array<{ command: string; cwd: string }>;
	let store: FileSessionStore;
	let activity: ActivityHub;
	const sandbox = {
		exec: async () => ({ exitCode: 0, output: "", timedOut: false }),
		operations: {
			bash: {
				async exec(command: string, cwd: string, options: { onData: (data: Buffer) => void }) {
					commands.push({ command, cwd });
					options.onData(Buffer.from('{"version":"18.10.1"}\n'));
					return { exitCode: 0 };
				},
			},
			read: {} as never,
			write: {} as never,
			edit: {} as never,
		},
	} as unknown as Sandbox;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "ra-runtime-"));
		commands = [];
		store = new FileSessionStore(dir);
		activity = new ActivityHub();
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	const session = { project: "g/sprite", iid: 7, stage: "observe" };

	it("工具经沙箱执行、release_* 处理函数被调用,快照带工具步骤落盘,实时事件不含正文且命令打码", async () => {
		let reported: ResultReport | undefined;
		const runner = createRuntimeStageRunner({
			sandbox,
			workspaceDir: "/workspace",
			store,
			activity,
			llm: { model: MODEL, streamFn: scriptedStream() },
		});
		const tools = createReleaseTools({
			reportResult: async (report) => {
				reported = report;
				return "已记录上线结果";
			},
		});
		await runner({ prompt: "判断这次上线是否成功", tools, timeoutMs: 10_000, session });

		expect(commands).toEqual([
			{ command: 'curl -H "PRIVATE-TOKEN: glpat-literal" $GITLAB_URL/api/v4/version', cwd: "/workspace" },
		]);
		expect(reported).toEqual({ ok: true, summary: "Pod 全部 Ready" });

		const [file] = await store.list({ project: "g/sprite", iid: 7 });
		expect(file?.meta).toMatchObject({ project: "g/sprite", iid: 7, stage: "observe" });
		const request = file?.snapshot.requests[0];
		expect(request?.status).toBe("succeeded");
		expect(request?.text).toBe("已上报:上线成功");
		expect(request?.steps?.map((step) => step.toolName)).toEqual(["bash", "release_report_result"]);
		expect(request?.steps?.[0]?.target).toContain("PRIVATE-TOKEN: ***");
		expect(request?.steps?.[0]?.target).not.toContain("glpat-literal");
		expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);

		const events = activity.recent().flatMap((item) => (item.kind === "runtime" ? [item.event] : []));
		expect(events.map((event) => event.type)).toEqual(
			expect.arrayContaining(["started", "tool_started", "tool_result", "terminal"]),
		);
		expect(events.some((event) => (event.type as string) === "text_delta")).toBe(false);
		const started = events.find((event) => event.type === "tool_started" && event.toolName === "bash");
		expect(started && "target" in started ? started.target : "").not.toContain("glpat-literal");
	});

	const report = { tool: "release_report_result", args: { ok: true, summary: "Pod 全部 Ready" } };
	it.each<{ stage: string; tool: string; args: JsonObject; isError: boolean; stop?: boolean }>([
		{ stage: "observe", ...report, isError: false, stop: true },
		{ stage: "observe", ...report, isError: true },
		{ stage: "chat", tool: "release_defer", args: { minutes: 5, reason: "稍后执行" }, isError: false },
		{ stage: "retro", ...report, isError: false },
		{ stage: "observe", tool: "release_ack_get", args: { namespace: "xhgj-ai", resource: "pods" }, isError: false },
		{ stage: "observe", tool: "release_reply", args: { message: "还在检查" }, isError: false },
	])("仅成功的自动阶段结论停止异步子代理（$stage，$tool，isError=$isError）", async ({
		stage,
		tool,
		args,
		isError,
		stop = false,
	}) => {
		let finishChild!: () => void;
		const result = new Promise<void>((resolve) => {
			finishChild = resolve;
		});
		const runner = createRuntimeStageRunner({
			sandbox,
			workspaceDir: "/workspace",
			store,
			activity,
			llm: { model: MODEL, streamFn: scriptedStream({ asyncTask: { tool, args, result } }) },
		});
		const tools = createReleaseTools({
			reportResult: async () => {
				if (isError) throw new Error("上报失败");
				return "结果已记录";
			},
			defer: async () => "已推迟",
			ackGet: async () => "Pod 全部 Ready",
			reply: async () => "已回复",
		});
		const running = runner({
			prompt: "核查上线结果",
			tools,
			timeoutMs: 2_000,
			session: { ...session, stage, sessionStage: "release" },
		});
		if (!stop) {
			// 让子代理跨过主会话工具回执，验证这些场景仍能正常收回结论。
			await vi.waitFor(() => {
				expect(activity.recent()).toContainEqual(
					expect.objectContaining({ event: expect.objectContaining({ type: "tool_result", toolName: tool, isError }) }),
				);
			});
			finishChild();
		}
		await running;
		const [file] = await store.list();
		const snapshot = file?.snapshot;
		expect(snapshot?.requests[0]?.toolResults.at(-1)).toMatchObject({ toolName: tool, isError });
		expect(snapshot?.subagents).toMatchObject([
			{ mode: "async", status: stop ? "cancelled" : "succeeded", delivered: true },
		]);
		expect(snapshot?.messages.filter(({ role }) => role === "flowerSubagentResult")).toHaveLength(stop ? 0 : 1);
		expect(snapshot?.messages.filter(({ role }) => role === "assistant")).toHaveLength(stop ? 3 : 4);
	});

	it("模型失败时抛出带状态的错误,快照记失败", async () => {
		const runner = createRuntimeStageRunner({
			sandbox,
			workspaceDir: "/workspace",
			store,
			llm: { model: MODEL, streamFn: scriptedStream({ fail: true }) },
		});
		await expect(runner({ prompt: "分析", tools: [], timeoutMs: 10_000, session })).rejects.toThrow(
			"阶段会话结束,状态 failed",
		);
		const [file] = await store.list();
		expect(file?.snapshot.requests[0]?.status).toBe("failed");
	});

	it("超时取消运行并抛错", async () => {
		const runner = createRuntimeStageRunner({
			sandbox,
			workspaceDir: "/workspace",
			store,
			llm: { model: MODEL, streamFn: scriptedStream({ hang: true }) },
		});
		await expect(runner({ prompt: "分析", tools: [], timeoutMs: 50, session })).rejects.toThrow("已取消");
		const [file] = await store.list();
		expect(file?.snapshot.requests[0]?.status).toBe("cancelled");
	});

	it("运行期落盘故障不再发 terminal 时,超时取消抛错并释放等待而不永久挂死", async () => {
		const origSave = store.save.bind(store);
		let saves = 0;
		vi.spyOn(store, "save").mockImplementation(async (scope, snapshot) => {
			saves += 1;
			if (saves >= 2) throw new Error("ENOSPC: disk full");
			return origSave(scope, snapshot);
		});
		const runner = createRuntimeStageRunner({
			sandbox,
			workspaceDir: "/workspace",
			store,
			llm: { model: MODEL, streamFn: scriptedStream({ hang: true }) },
		});
		await expect(runner({ prompt: "分析", tools: [], timeoutMs: 50, session })).rejects.toThrow("会话执行状态未能提交");
	});

	it("常驻单例运行时:收掉 write/edit、支持跨阶段续跑同一 sessionId、派发只读子代理(沿用主模型且无写工具)并支持运行中 steer", async () => {
		const seenByRole: Array<{ systemPrompt: string; toolNames: string[]; modelId: string }> = [];
		const ackQueries: unknown[] = [];
		let steerGate!: () => void;
		let hitSteerTurn!: () => void;
		const readyForSteer = new Promise<void>((resolve) => {
			hitSteerTurn = resolve;
		});
		const releaseSteerTurn = new Promise<void>((resolve) => {
			steerGate = resolve;
		});

		const streamFn: RuntimeModelStream = (model, context, streamOptions) => {
			const stream = createAssistantMessageEventStream();
			const sysMessages = context.messages.filter((m) => m.role === "system");
			const systemPrompt = sysMessages
				.map((m) => (typeof m.content === "string" ? m.content : m.content.map((p) => p.text).join("")))
				.join("\n");
			const toolNames = sysMessages.flatMap((m) => (m.toolsAdded ?? []).map((t) => t.name));
			seenByRole.push({ systemPrompt, toolNames, modelId: model.id });

			const base = {
				role: "assistant",
				api: model.api,
				provider: model.provider,
				model: model.id,
				timestamp: Date.now(),
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				content: [],
				stopReason: "stop",
			} as unknown as AssistantMessage;
			const finish = (message: AssistantMessage) => {
				stream.push({ type: "start", partial: base });
				message.content.forEach((part, contentIndex) => {
					if (part.type !== "text") return;
					stream.push({ type: "text_start", contentIndex, partial: base });
					stream.push({ type: "text_delta", contentIndex, delta: part.text, partial: message });
					stream.push({ type: "text_end", contentIndex, content: part.text, partial: message });
				});
				stream.push({ type: "done", reason: message.stopReason as "stop", message });
				stream.end();
			};

			queueMicrotask(async () => {
				if (streamOptions?.signal?.aborted) {
					stream.push({ type: "error", reason: "aborted", error: { ...base, stopReason: "aborted" } });
					stream.end();
					return;
				}
				// 子代理轮次
				if (systemPrompt.startsWith("你是上线助手的只读线上前置核验子代理")) {
					const results = context.messages.filter((m) => m.role === "toolResult").length;
					if (results === 0) {
						finish({
							...base,
							content: [
								{
									type: "toolCall",
									id: "sub-ack-1",
									name: "release_ack_get",
									arguments: { namespace: "xhgj-ai", resource: "pods" },
								},
							],
							stopReason: "toolUse",
						});
					} else {
						finish({ ...base, content: [{ type: "text", text: "ACK 核验通过:Pod 全量 Ready" }] });
					}
					return;
				}
				if (systemPrompt.startsWith("你是上线助手的只读代码核查子代理")) {
					finish({ ...base, content: [{ type: "text", text: "代码核查通过:仅改 docs/a.md" }] });
					return;
				}

				// 主协调会话
				const userTexts = context.messages
					.filter((m) => m.role === "user")
					.map((m) =>
						typeof m.content === "string" ? m.content : m.content.map((p) => (p.type === "text" ? p.text : "")).join(""),
					);
				const lastUser = userTexts.at(-1) ?? "";
				const toolResultCount = context.messages.filter((m) => m.role === "toolResult").length;

				if (lastUser.includes("第一阶段分析")) {
					if (toolResultCount === 0) {
						finish({
							...base,
							content: [
								{
									type: "toolCall",
									id: "call-sub",
									name: "subagent",
									arguments: {
										tasks: [
											{ agent: "code_inspector", title: "查改动", task: "核查 MR diff" },
											{ agent: "ops_inspector", title: "查 ACK", task: "核查生产 Pod 状态" },
										],
									},
								},
							],
							stopReason: "toolUse",
						});
					} else {
						finish({ ...base, content: [{ type: "text", text: "第一阶段汇总完成" }] });
					}
					return;
				}

				if (userTexts.some((t) => t.includes("第二阶段续跑"))) {
					// 先跑一个工具步骤,期间等待外部 steer 插话
					if (toolResultCount === 1) {
						finish({
							...base,
							content: [{ type: "toolCall", id: "call-bash-2", name: "bash", arguments: { command: "echo ok" } }],
							stopReason: "toolUse",
						});
						hitSteerTurn();
						await releaseSteerTurn;
					} else {
						const sawSteer = userTexts.some((t) => t.includes("审批人插话补充"));
						finish({
							...base,
							content: [{ type: "text", text: sawSteer ? "已收到插话并完成第二阶段" : "未收到插话" }],
						});
					}
					return;
				}
				finish({ ...base, content: [{ type: "text", text: "收到" }] });
			});
			return stream;
		};

		const runtime = createReleaseRuntime({
			sandbox,
			workspaceDir: "/workspace",
			store,
			activity,
			llm: { model: MODEL, streamFn },
		});
		const sid = sessionIdOf("g/sprite", 9, "release", new Date("2026-12-12T08:00:00Z"));
		const ackGet = async (query: { namespace: string; resource: string; name?: string }) => {
			ackQueries.push(query);
			return '{"pods":[{"name":"web-1","phase":"Running"}]}';
		};
		const ackSecretCheck = async () => '{"left":{"secretExists":true,"keyExists":true,"status":"ok","nonEmpty":true}}';
		const mergeTool = createReleaseTools({ merge: async () => "merged" });

		// 1. 第一阶段:主会话派出 2 个并行只读子代理
		const r1 = await runtime.run({
			prompt: "第一阶段分析",
			tools: mergeTool,
			timeoutMs: 10_000,
			ackGet,
			ackSecretCheck,
			session: {
				project: "g/sprite",
				iid: 9,
				stage: "analyze",
				sessionId: sid,
				sessionStage: "release",
				trigger: "stage",
			},
		});
		expect(r1?.sessionId).toBe(sid);
		expect(r1?.text).toBe("第一阶段汇总完成");
		expect(ackQueries).toEqual([{ namespace: "xhgj-ai", resource: "pods" }]);

		// 校验工具边界:主会话无 write/edit,有 subagent;code_inspector 仅 bash/read;ops_inspector 仅 bash/read/release_ack_get/release_secret_check,绝无 merge/subagent;模型均沿用主模型
		const mainSeen = seenByRole.find((item) => item.systemPrompt.startsWith("你是团队的上线助手 agent(主协调)"));
		const codeSeen = seenByRole.find((item) => item.systemPrompt.startsWith("你是上线助手的只读代码核查子代理"));
		const opsSeen = seenByRole.find((item) => item.systemPrompt.startsWith("你是上线助手的只读线上前置核验子代理"));
		expect(mainSeen?.toolNames).toContain("bash");
		expect(mainSeen?.toolNames).toContain("read");
		expect(mainSeen?.toolNames).toContain("subagent");
		expect(mainSeen?.toolNames).not.toContain("write");
		expect(mainSeen?.toolNames).not.toContain("edit");
		expect(codeSeen?.toolNames.sort()).toEqual(["bash", "read"]);
		expect(opsSeen?.toolNames.sort()).toEqual(["bash", "read", "release_ack_get", "release_secret_check"]);
		expect(codeSeen?.modelId).toBe(MODEL.id);
		expect(opsSeen?.modelId).toBe(MODEL.id);

		// 校验子代理落盘与父子归属
		const parentFile = await store.read(sid);
		expect(parentFile?.snapshot.subagents).toHaveLength(2);
		const childId = parentFile?.snapshot.subagents?.[0]?.link.childId as string;
		const childFile = await store.readSubagent(sid, childId);
		expect(childFile?.meta.parent.sessionId).toBe(sid);
		expect(await store.readSubagent("other-parent", childId)).toBeUndefined();
		// 实时事件包含带 parent 的子代理事件
		const childEvents = activity.recent().filter((item) => item.kind === "runtime" && item.event.parent);
		expect(childEvents.length).toBeGreaterThan(0);

		// 2. 第二阶段续跑同一 sessionId,并在运行中 steer 插话
		const turn2Promise = runtime.run({
			prompt: "第二阶段续跑",
			tools: [],
			timeoutMs: 10_000,
			session: {
				project: "g/sprite",
				iid: 9,
				stage: "pre-merge",
				sessionId: sid,
				sessionStage: "release",
				trigger: "stage",
			},
		});
		await readyForSteer;
		expect(runtime.isActive(sid)).toBe(true);
		const steered = await runtime.steer(sid, "审批人插话补充:DDL 已执行");
		expect(steered).toBe(true);
		steerGate();
		const r2 = await turn2Promise;
		expect(r2?.text).toBe("已收到插话并完成第二阶段");
		expect(runtime.isActive(sid)).toBe(false);
		expect(await runtime.steer(sid, "空闲时插话")).toBe(false);

		const updated = await store.read(sid);
		expect(updated?.snapshot.requests).toHaveLength(2);
		expect(updated?.meta.latestStage).toBe("pre-merge");
		expect(Object.values(updated?.meta.requests ?? {}).map((item) => item.stage)).toEqual(["analyze", "pre-merge"]);
		expect(updated?.snapshot.requests[1]?.steers?.[0]?.input).toContain("审批人插话补充");
	});

	it("优雅停机在宽限期后主动取消在途运行并正常收敛", async () => {
		const runtime = createReleaseRuntime({
			sandbox,
			workspaceDir: "/workspace",
			store,
			llm: { model: MODEL, streamFn: scriptedStream({ hang: true }) },
		});
		const running = runtime.run({ prompt: "长任务", tools: [], timeoutMs: 30_000, session });
		// 等一轮 microtask 让请求进入 running
		await new Promise((r) => setTimeout(r, 20));
		await runtime.shutdown(20);
		await expect(running).rejects.toThrow(/cancelled|已取消|failed/);
		await expect(runtime.run({ prompt: "停机后新请求", tools: [], timeoutMs: 1000, session })).rejects.toThrow("停机");
	});
});
