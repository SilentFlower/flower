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
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { RuntimeModelStream } from "@flower-ai/agent-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActivityHub } from "../activity.js";
import { createRuntimeStageRunner } from "../agent/session.js";
import { createReleaseTools, type ResultReport } from "../agent/tools.js";
import type { Sandbox } from "../sandbox/client.js";
import { FileSessionStore } from "../session-store.js";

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

/** 按已有工具结果数决定这一轮:0 → bash;1 → release_report_result;2 → 结论正文 */
function scriptedStream(options: { fail?: boolean; hang?: boolean } = {}): RuntimeModelStream {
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
			if (options.hang) {
				// 不结束,直到被取消
				streamOptions?.signal?.addEventListener("abort", () => {
					stream.push({ type: "error", reason: "aborted", error: { ...base, stopReason: "aborted" } });
					stream.end();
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
			if (results === 0) call("bash", { command: 'curl -H "PRIVATE-TOKEN: glpat-literal" $GITLAB_URL/api/v4/version' });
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
});
