/**
 * 运行状态网页(A19)
 *
 * 只读页面与接口,挂在主服务的 `/ui` 下,经内网域名访问、不加登录(本人决定;域名只解析到内网地址):
 * - `GET /ui`:单页,原生 JS,所有文本用 textContent 渲染;
 * - `GET /ui/api/overview`:各仓库上线概览(15 秒缓存,避免每次刷新都打 GitLab);
 * - `GET /ui/api/sessions?project=&iid=`:会话列表;`GET /ui/api/sessions/<id>`:会话详情;
 * - `GET /ui/api/stream`:SSE 实时事件(先补发最近的,再推新的)。
 * 不展示 MR 描述原文、令牌和 Webhook 正文;会话详情不给模型输入,工具结果按 summarizeToolResult 只给摘要。
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { maskSensitive } from "./ack.js";
import { type ActivityHub, summarizeToolResult } from "./activity.js";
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

/** 概览缓存时长 */
const OVERVIEW_TTL_MS = 15_000;
/** SSE 心跳间隔:nginx 默认 60 秒没有数据就断开代理连接 */
const HEARTBEAT_MS = 25_000;
/** agent 结论正文的展示上限 */
const CONCLUSION_CHARS = 4000;

/**
 * 创建运行状态网页的请求处理
 *
 * @param sources 数据来源
 * @returns 处理函数;不是 `/ui` 下的请求返回 false,交给其它路由
 */
export function createStatusPage(
	sources: StatusSources,
): (req: IncomingMessage, res: ServerResponse) => Promise<boolean> {
	const now = sources.now ?? Date.now;
	let cached: { at: number; value: unknown } | undefined;

	return async (req, res) => {
		const url = new URL(req.url ?? "/", "http://localhost");
		if (url.pathname !== "/ui" && !url.pathname.startsWith("/ui/")) return false;
		if (req.method !== "GET") {
			json(res, 405, { error: "method_not_allowed" });
			return true;
		}
		if (url.pathname === "/ui" || url.pathname === "/ui/") {
			res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
			res.end(STATUS_PAGE_HTML);
			return true;
		}
		if (url.pathname === "/ui/api/overview") {
			if (!cached || now() - cached.at > OVERVIEW_TTL_MS) {
				cached = { at: now(), value: { projects: await sources.overview(), queue: sources.queue(), at: now() } };
			}
			json(res, 200, cached.value);
			return true;
		}
		if (url.pathname === "/ui/api/sessions") {
			const project = url.searchParams.get("project") ?? undefined;
			const iidText = url.searchParams.get("iid");
			const iid = iidText && /^\d+$/.test(iidText) ? Number(iidText) : undefined;
			const files = await sources.store.list({ project, iid }, iid === undefined ? 50 : 200);
			json(res, 200, {
				sessions: files.map(({ meta, snapshot }) => {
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
		const detail = /^\/ui\/api\/sessions\/([^/]+)$/.exec(url.pathname);
		if (detail) {
			const file = await sources.store.read(decodeURIComponent(detail[1] as string));
			if (!file) {
				json(res, 404, { error: "not_found" });
				return true;
			}
			json(res, 200, {
				meta: file.meta,
				requests: file.snapshot.requests.map((request) => ({
					status: request.status,
					startedAt: request.startedAt,
					endedAt: request.endedAt,
					failure: request.failure?.message,
					conclusion: truncate(String(maskSensitive(request.text)), CONCLUSION_CHARS),
					steps: (request.steps ?? []).map((step) => {
						const result = request.toolResults.find((item) => item.toolCallId === step.toolCallId);
						return {
							toolName: step.toolName,
							target: step.target,
							startedAt: step.startedAt,
							endedAt: step.endedAt,
							isError: step.isError ?? result?.isError ?? false,
							result: result ? summarizeToolResult(result.toolName, result.text) : undefined,
						};
					}),
				})),
			});
			return true;
		}
		if (url.pathname === "/ui/api/stream") {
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

function json(res: ServerResponse, status: number, body: unknown): void {
	res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
	res.end(JSON.stringify(body));
}

function truncate(text: string, limit: number): string {
	return text.length > limit ? `${text.slice(0, limit)}…` : text;
}
