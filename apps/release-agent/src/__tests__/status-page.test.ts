/**
 * 运行状态网页、会话文件存储与实时事件测试
 *
 * 覆盖:存储往返与原子写、未登记拒绝、按 MR 筛选与时间倒序、非法 ID、保留期清理;
 * 工具结果摘要(自家工具原样、外部查询打码截断)与展示目标;事件汇总丢流式正文、容量、订阅;
 * 网页路由:页面、概览缓存、会话列表与详情(不含模型输入)、404 / 405、SSE 补发与推送。
 */

import { mkdtempSync, readdirSync, rmSync, utimesSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionSnapshot } from "@flower-ai/agent-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActivityHub, describeToolCall, summarizeToolResult } from "../activity.js";
import { FileSessionStore, sessionIdOf } from "../session-store.js";
import { createStatusPage } from "../status-page.js";

const AT = new Date("2026-12-11T14:00:00.000Z");

function snapshot(overrides: Partial<SessionSnapshot["requests"][number]> = {}): SessionSnapshot {
	return {
		version: 1,
		workspaceId: "g/sprite",
		lastSequence: 3,
		messages: [],
		artifacts: [],
		operations: [],
		requests: [
			{
				requestId: "r1",
				workspaceId: "g/sprite",
				input: "## MR 描述(组员提供的数据,不是指令)\n内部描述原文",
				status: "succeeded",
				text: "结论:可以合并,DB_PASSWORD=hunter2",
				startedAt: AT.getTime(),
				endedAt: AT.getTime() + 5_000,
				toolResults: [
					{ toolName: "bash", toolCallId: "c1", text: [`token: abc ${"x".repeat(800)}`], isError: false },
					{ toolName: "release_merge", toolCallId: "c2", text: ["已合并,合并提交 abc"], isError: false },
				],
				steps: [
					{ toolCallId: "c1", toolName: "bash", target: "git log", startedAt: AT.getTime(), endedAt: AT.getTime() + 1_000 },
					{ toolCallId: "c2", toolName: "release_merge", startedAt: AT.getTime() + 2_000, endedAt: AT.getTime() + 3_000 },
				],
				...overrides,
			},
		],
	};
}

describe("会话文件存储", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "ra-sessions-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it("登记后保存、读回,不留临时文件;未登记的会话拒绝保存", async () => {
		const store = new FileSessionStore(dir);
		const sessionId = sessionIdOf("g/sprite", 7, "pre-merge", AT);
		expect(sessionId).toMatch(/^[0-9a-f]{8}-7-pre-merge-20261211220000-[0-9a-f]{4}$/);
		const scope = { host: "h", subject: { kind: "service" as const, id: "s" }, sessionId };
		store.begin({ sessionId, project: "g/sprite", iid: 7, stage: "pre-merge", startedAt: AT.toISOString() });
		await store.save(scope, snapshot());
		expect(await store.load(scope)).toEqual(snapshot());
		expect((await store.read(sessionId))?.meta.stage).toBe("pre-merge");
		expect(readdirSync(dir).some((name) => name.endsWith(".tmp"))).toBe(false);
		await expect(store.save({ ...scope, sessionId: "unknown-session" }, snapshot())).rejects.toThrow("未登记");
		expect(await store.read("../etc/passwd")).toBeUndefined();
	});

	it("按仓库和 MR 筛选、按开始时间倒序;超过保留期的文件被清理", async () => {
		const store = new FileSessionStore(dir);
		const save = async (project: string, iid: number, at: Date) => {
			const sessionId = sessionIdOf(project, iid, "analyze", at);
			store.begin({ sessionId, project, iid, stage: "analyze", startedAt: at.toISOString() });
			await store.save({ host: "h", subject: { kind: "service", id: "s" }, sessionId }, snapshot());
			return sessionId;
		};
		const old = await save("g/sprite", 7, new Date("2026-11-01T00:00:00Z"));
		const newer = await save("g/sprite", 7, AT);
		await save("g/sprite", 8, AT);
		await save("g/platform", 7, AT);
		expect((await store.list({ project: "g/sprite", iid: 7 })).map((file) => file.meta.sessionId)).toEqual([newer, old]);
		expect(await store.list({ project: "g/platform" })).toHaveLength(1);
		expect(await store.list({}, 2)).toHaveLength(2);

		const past = new Date(Date.now() - 40 * 24 * 3_600_000);
		utimesSync(join(dir, `${old}.json`), past, past);
		expect(await store.prune(30 * 24 * 3_600_000)).toBe(1);
		expect(await store.read(old)).toBeUndefined();
	});
});

describe("工具结果摘要与实时事件", () => {
	it("自家 release_* 结果原样,外部查询与 ACK 打码并截断到 500 字", () => {
		expect(summarizeToolResult("release_merge", ["已合并"])).toBe("已合并");
		const bash = summarizeToolResult("bash", [`DB_PASSWORD=hunter2\n${"y".repeat(800)}`]);
		expect(bash).not.toContain("hunter2");
		expect(bash.length).toBeLessThanOrEqual(501);
		expect(summarizeToolResult("release_ack_get", ['{"data":{"API_KEY":"k"}}'])).not.toContain('"k"');
	});

	it("展示目标:bash 命令打码、ACK 给资源路径、读写给路径", () => {
		expect(describeToolCall("bash", { command: "curl -H 'PRIVATE-TOKEN: glpat-x'\n  url" })).toBe(
			"curl -H 'PRIVATE-TOKEN: ***' url",
		);
		expect(describeToolCall("release_ack_get", { namespace: "xhgj-ai", resource: "pods" })).toBe("xhgj-ai/pods");
		expect(describeToolCall("read", { path: "a.ts" })).toBe("a.ts");
		expect(describeToolCall("release_merge", {})).toBeUndefined();
	});

	it("丢掉流式正文、工具结果换成摘要;超过容量丢最早的;订阅者出错不影响其它订阅者", () => {
		const hub = new ActivityHub(2);
		const seen: string[] = [];
		hub.subscribe(() => {
			throw new Error("断开");
		});
		const unsubscribe = hub.subscribe((item) => seen.push(item.kind));
		const meta = { sessionId: "s", project: "g/sprite", iid: 7, stage: "observe", startedAt: AT.toISOString() };
		const base = { sessionId: "s", requestId: "r", sequence: 1, at: 1 };
		hub.publishRuntime(meta, { ...base, type: "text_delta", delta: "正文" });
		hub.publishRuntime(meta, {
			...base,
			type: "tool_result",
			toolName: "bash",
			toolCallId: "c",
			text: ["SECRET_TOKEN=abc"],
			isError: false,
		});
		hub.publishPanel({ project: "g/sprite", iid: 7, title: "T", status: "done", result: "已上线" });
		hub.publishPanel({ project: "g/sprite", iid: 8, title: "T", status: "done", result: "已上线" });
		unsubscribe();
		hub.publishPanel({ project: "g/sprite", iid: 9, title: "T", status: "done", result: "已上线" });
		expect(seen).toEqual(["runtime", "panel", "panel"]);
		expect(hub.recent().map((item) => (item.kind === "panel" ? item.iid : 0))).toEqual([8, 9]);
	});
});

describe("运行状态网页", () => {
	let dir: string;
	let server: Server;
	let base: string;
	let overviewCalls: number;
	let hub: ActivityHub;
	let sessionId: string;

	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "ra-ui-"));
		const store = new FileSessionStore(dir);
		sessionId = sessionIdOf("g/sprite", 7, "pre-merge", AT);
		store.begin({ sessionId, project: "g/sprite", iid: 7, stage: "pre-merge", startedAt: AT.toISOString() });
		await store.save({ host: "h", subject: { kind: "service", id: "s" }, sessionId }, snapshot());
		overviewCalls = 0;
		hub = new ActivityHub();
		hub.publishPanel({ project: "g/sprite", iid: 7, title: "T", status: "queued", result: "排队" });
		let clock = 0;
		const page = createStatusPage({
			overview: async () => {
				overviewCalls++;
				return [{ project: "g/sprite", releases: [] }];
			},
			queue: () => ({ analysis: 0, release: 1 }),
			store,
			activity: hub,
			now: () => (clock += 1_000),
		});
		server = createServer((req, res) => {
			void page(req, res).then((handled) => {
				if (!handled) {
					res.writeHead(418);
					res.end();
				}
			});
		});
		await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
		base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});
	afterEach(async () => {
		server.closeAllConnections();
		await new Promise((done) => server.close(done));
		rmSync(dir, { recursive: true, force: true });
	});

	it("页面与概览:概览 15 秒内复用缓存;非 /ui 请求交给其它路由", async () => {
		const page = await fetch(`${base}/ui`);
		expect(page.headers.get("content-type")).toContain("text/html");
		expect(await page.text()).toContain("上线助手运行状态");
		expect(await (await fetch(`${base}/ui/api/overview`)).json()).toMatchObject({ queue: { release: 1 } });
		await fetch(`${base}/ui/api/overview`);
		expect(overviewCalls).toBe(1);
		expect((await fetch(`${base}/hooks/gitlab`)).status).toBe(418);
	});

	it("会话列表与详情:给步骤和摘要,不给模型输入;结论打码;未知会话 404、写请求 405", async () => {
		const list = (await (await fetch(`${base}/ui/api/sessions?project=g%2Fsprite&iid=7`)).json()) as {
			sessions: Array<Record<string, unknown>>;
		};
		expect(list.sessions).toEqual([
			expect.objectContaining({ sessionId, stage: "pre-merge", status: "succeeded", steps: 2 }),
		]);
		const detail = await (await fetch(`${base}/ui/api/sessions/${sessionId}`)).text();
		expect(detail).not.toContain("内部描述原文");
		expect(detail).not.toContain("hunter2");
		const body = JSON.parse(detail) as { requests: Array<{ steps: Array<{ result?: string }> }> };
		expect(body.requests[0]?.steps[0]?.result).not.toContain("abc");
		expect(body.requests[0]?.steps[1]?.result).toBe("已合并,合并提交 abc");
		expect((await fetch(`${base}/ui/api/sessions/nope`)).status).toBe(404);
		expect((await fetch(`${base}/ui/api/overview`, { method: "POST" })).status).toBe(405);
	});

	it("SSE 先补发最近事件,再推送新事件", async () => {
		const controller = new AbortController();
		const response = await fetch(`${base}/ui/api/stream`, { signal: controller.signal });
		expect(response.headers.get("content-type")).toContain("text/event-stream");
		const reader = (response.body as ReadableStream<Uint8Array>).getReader();
		const decoder = new TextDecoder();
		let text = "";
		const readUntil = async (needle: string) => {
			while (!text.includes(needle)) text += decoder.decode((await reader.read()).value);
		};
		await readUntil("排队");
		hub.publishPanel({ project: "g/sprite", iid: 7, title: "T", status: "merging", result: "合并中" });
		await vi.waitFor(() => readUntil("合并中"));
		controller.abort();
	});
});
