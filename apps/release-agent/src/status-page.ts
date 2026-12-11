/**
 * 运行状态网页(A19 / A25)
 *
 * 只读页面与接口,经内网域名访问、不加登录(本人决定;域名只解析到内网地址):
 * - `GET /`:单页,原生 JS,所有文本用 textContent 渲染;`/ui` 及其子路径跳转到 `/`(早期地址);
 * - `GET /api/overview`:各仓库上线概览(15 秒缓存,避免每次刷新都打 GitLab);
 * - `GET /api/sessions?project=&iid=&stage=&offset=&limit=`:会话列表(按天翻看 30 天内的历史);`GET /api/sessions/<id>`:会话详情与 TUI 式完整对话;
 * - `GET /api/stream`:SSE 实时事件(先补发最近的,再推新的)。
 * 展示边界(本人 2026-12-12 选定):阶段提示去掉 MR 描述原文;模型正文、工具参数全量;工具结果打码后最多 4000 字;
 * 一律经 maskSensitive 打码像密码、令牌的值。不展示令牌和 Webhook 正文。
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { maskSensitive } from "./ack.js";
import type { ActivityHub } from "./activity.js";
import { redactMrDescriptions, SYSTEM_PROMPT } from "./agent/prompts.js";
import type { ReleaseOverview } from "./orchestrator.js";
import type { FileSessionStore } from "./session-store.js";
import { STATUS_PAGE_HTML } from "./status-page-html.js";

/** 运行状态网页的数据来源 */
export interface StatusSources {
	overview(): Promise<Array<{ project: string; releases: ReleaseOverview[] }>>;
	queue(): Record<string, number>;
	store: Pick<FileSessionStore, "list" | "read">;
	activity: Pick<ActivityHub, "recent" | "subscribe">;
	now?: () => number;
}

/** 会话详情里的一条对话 */
export type TranscriptEntry =
	| { kind: "prompt"; at: number; text: string }
	| {
			kind: "assistant";
			at: number;
			model: string;
			stopReason: string;
			error?: string;
			usage: { input: number; output: number; cacheRead: number };
			text: string;
			thinking?: string;
			toolCalls: Array<{ id: string; name: string; args: unknown }>;
	  }
	| {
			kind: "tool";
			at: number;
			toolCallId: string;
			toolName: string;
			isError: boolean;
			result: string;
			truncated: boolean;
	  }
	| { kind: "other"; at: number; role: string; text: string };

/** 会话列表每页条数与上限 */
const PAGE_SIZE = 50;
const PAGE_MAX = 200;
/** 概览缓存时长 */
const OVERVIEW_TTL_MS = 15_000;
/** SSE 心跳间隔:nginx 默认 60 秒没有数据就断开代理连接 */
const HEARTBEAT_MS = 25_000;
/** 工具结果在会话详情里的展示上限 */
const TOOL_RESULT_CHARS = 4000;
/** 模型正文与其它消息的展示上限(防止异常输出撑爆页面) */
const TEXT_CHARS = 20_000;

/**
 * 创建运行状态网页的请求处理
 *
 * @param sources 数据来源
 * @returns 处理函数;不是页面或 `/api` 下的请求返回 false,交给其它路由(Webhook、健康检查)
 */
export function createStatusPage(
	sources: StatusSources,
): (req: IncomingMessage, res: ServerResponse) => Promise<boolean> {
	const now = sources.now ?? Date.now;
	let cached: { at: number; value: unknown } | undefined;

	return async (req, res) => {
		const url = new URL(req.url ?? "/", "http://localhost");
		const path = url.pathname;
		const isPage = path === "/";
		const isLegacy = path === "/ui" || path.startsWith("/ui/");
		const isApi = path.startsWith("/api/");
		if (!isPage && !isLegacy && !isApi) return false;
		if (req.method !== "GET") {
			json(res, 405, { error: "method_not_allowed" });
			return true;
		}
		if (isLegacy) {
			res.writeHead(302, { Location: "/" });
			res.end();
			return true;
		}
		if (isPage) {
			res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
			res.end(STATUS_PAGE_HTML);
			return true;
		}
		if (path === "/api/overview") {
			if (!cached || now() - cached.at > OVERVIEW_TTL_MS) {
				cached = { at: now(), value: { projects: await sources.overview(), queue: sources.queue(), at: now() } };
			}
			json(res, 200, cached.value);
			return true;
		}
		if (path === "/api/sessions") {
			const project = url.searchParams.get("project") || undefined;
			const iid = integer(url.searchParams.get("iid"));
			const stage = url.searchParams.get("stage") || undefined;
			const offset = integer(url.searchParams.get("offset")) ?? 0;
			const limit = Math.min(PAGE_MAX, integer(url.searchParams.get("limit")) ?? PAGE_SIZE);
			// 多取一条判断还有没有下一页
			const files = await sources.store.list({ project, iid, stage }, limit + 1, offset);
			json(res, 200, {
				hasMore: files.length > limit,
				sessions: files.slice(0, limit).map(({ meta, snapshot }) => {
					const last = snapshot.requests.at(-1);
					return {
						...meta,
						status: last?.status ?? "queued",
						endedAt: last?.endedAt,
						steps: snapshot.requests.reduce((sum, request) => sum + (request.steps?.length ?? 0), 0),
						failure: last?.failure?.message,
					};
				}),
			});
			return true;
		}
		const detail = /^\/api\/sessions\/([^/]+)$/.exec(path);
		if (detail) {
			const file = await sources.store.read(decodeURIComponent(detail[1] as string));
			if (!file) {
				json(res, 404, { error: "not_found" });
				return true;
			}
			const durations = new Map<string, number>();
			for (const request of file.snapshot.requests) {
				for (const step of request.steps ?? []) {
					if (step.endedAt !== undefined) durations.set(step.toolCallId, step.endedAt - step.startedAt);
				}
			}
			json(res, 200, {
				meta: file.meta,
				systemPrompt: SYSTEM_PROMPT,
				requests: file.snapshot.requests.map((request) => ({
					status: request.status,
					startedAt: request.startedAt,
					endedAt: request.endedAt,
					failure: request.failure?.message,
				})),
				transcript: buildTranscript(file.snapshot.messages),
				toolDurations: Object.fromEntries(durations),
			});
			return true;
		}
		if (path === "/api/stream") {
			res.writeHead(200, {
				"Content-Type": "text/event-stream; charset=utf-8",
				"Cache-Control": "no-store",
				Connection: "keep-alive",
				// nginx 默认缓冲代理响应,SSE 要关掉缓冲才能实时到达
				"X-Accel-Buffering": "no",
			});
			for (const item of sources.activity.recent()) res.write(`data: ${JSON.stringify(item)}\n\n`);
			const unsubscribe = sources.activity.subscribe((item) => res.write(`data: ${JSON.stringify(item)}\n\n`));
			const heartbeat = setInterval(() => res.write(": ping\n\n"), HEARTBEAT_MS);
			heartbeat.unref?.();
			req.on("close", () => {
				clearInterval(heartbeat);
				unsubscribe();
			});
			return true;
		}
		json(res, 404, { error: "not_found" });
		return true;
	};
}

/**
 * 把会话消息转成 TUI 式对话
 *
 * 阶段提示去掉 MR 描述原文;所有文本、工具参数经 maskSensitive 打码;工具结果最多 4000 字。
 *
 * @param messages 会话快照里的模型消息
 * @returns 按时间顺序的对话条目
 */
export function buildTranscript(messages: readonly AgentMessage[]): TranscriptEntry[] {
	return messages.map((message): TranscriptEntry => {
		const value = message as unknown as Record<string, unknown>;
		const at = typeof value.timestamp === "number" ? value.timestamp : 0;
		switch (value.role) {
			case "user":
				return { kind: "prompt", at, text: clean(redactMrDescriptions(textOf(value.content)), TEXT_CHARS).text };
			case "assistant": {
				const parts = Array.isArray(value.content) ? (value.content as Array<Record<string, unknown>>) : [];
				const usage = (value.usage ?? {}) as Record<string, unknown>;
				const thinking = parts
					.filter((part) => part.type === "thinking" && typeof part.thinking === "string")
					.map((part) => part.thinking as string)
					.join("\n")
					.trim();
				return {
					kind: "assistant",
					at,
					model: String(value.model ?? ""),
					stopReason: String(value.stopReason ?? ""),
					...(typeof value.errorMessage === "string" ? { error: clean(value.errorMessage, 2000).text } : {}),
					usage: {
						input: Number(usage.input) || 0,
						output: Number(usage.output) || 0,
						cacheRead: Number(usage.cacheRead) || 0,
					},
					text: clean(
						parts
							.filter((part) => part.type === "text")
							.map((part) => String(part.text ?? ""))
							.join("\n"),
						TEXT_CHARS,
					).text,
					...(thinking ? { thinking: clean(thinking, TEXT_CHARS).text } : {}),
					toolCalls: parts
						.filter((part) => part.type === "toolCall")
						.map((part) => ({
							id: String(part.id ?? ""),
							name: String(part.name ?? ""),
							args: maskSensitive(part.arguments),
						})),
				};
			}
			case "toolResult": {
				const result = clean(textOf(value.content), TOOL_RESULT_CHARS);
				return {
					kind: "tool",
					at,
					toolCallId: String(value.toolCallId ?? ""),
					toolName: String(value.toolName ?? ""),
					isError: value.isError === true,
					result: result.text,
					truncated: result.truncated,
				};
			}
			default:
				return { kind: "other", at, role: String(value.role ?? ""), text: clean(textOf(value.content), TEXT_CHARS).text };
		}
	});
}

/** 消息内容:字符串,或文本 / 图片片段数组 */
function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return (content as Array<Record<string, unknown>>)
		.map((part) => (part.type === "text" ? String(part.text ?? "") : part.type === "image" ? "[图片]" : ""))
		.join("\n");
}

/** 打码后截断 */
function clean(text: string, limit: number): { text: string; truncated: boolean } {
	const masked = String(maskSensitive(text));
	return masked.length > limit
		? { text: `${masked.slice(0, limit)}…`, truncated: true }
		: { text: masked, truncated: false };
}

/** 非负整数查询参数;不是时返回 undefined */
function integer(value: string | null): number | undefined {
	return value && /^\d+$/.test(value) ? Number(value) : undefined;
}

function json(res: ServerResponse, status: number, body: unknown): void {
	res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
	res.end(JSON.stringify(body));
}
