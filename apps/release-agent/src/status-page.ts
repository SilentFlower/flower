/**
 * 运行状态网页(A19 / A25 / A26)
 *
 * 只读页面与接口,经内网域名访问、不加登录(本人决定;域名只解析到内网地址):
 * - `GET /` 值班台、`GET /timeline` 时间线(设计稿 G,源码在 `ui/`),`GET /assets/*` 为两页的脚本、样式、图标与字体;
 *   `/ui` 及其子路径跳转到 `/`(早期地址);
 * - `GET /api/state`:两页启动与刷新时取的全量数据(上线单与 30 天会话摘要,5 秒缓存);
 * - `GET /api/overview`:各仓库上线概览(15 秒缓存,避免每次刷新都打 GitLab);
 * - `GET /api/sessions?project=&iid=&stage=&offset=&limit=`:会话列表;`GET /api/sessions/<id>`:会话详情与 TUI 式完整对话;
 * - `GET /api/stream`:SSE 实时事件(先补发最近的,再推新的)。
 * 展示边界(本人 2026-12-12 选定):阶段提示去掉 MR 描述原文;模型正文、工具参数全量;工具结果打码后最多 4000 字;
 * 一律经 maskSensitive 打码像密码、令牌的值。不展示令牌和 Webhook 正文。
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { StoredSessionSnapshot } from "@flower-ai/agent-runtime";
import { maskSensitive } from "./ack.js";
import type { ActivityHub } from "./activity.js";
import { redactMrDescriptions, SYSTEM_PROMPT } from "./agent/prompts.js";
import type { ReleaseOverview } from "./orchestrator.js";
import type { FileReleaseArchive } from "./release-archive.js";
import type { FileSessionStore, SessionMeta } from "./session-store.js";

/** 运行状态网页的数据来源 */
export interface StatusSources {
	overview(): Promise<Array<{ project: string; releases: ReleaseOverview[] }>>;
	queue(): Record<string, number>;
	store: Pick<FileSessionStore, "list" | "read" | "ids">;
	/** 上线单 30 天快照;缺省时历史里只有概览里的单 */
	archive?: Pick<FileReleaseArchive, "list">;
	activity: Pick<ActivityHub, "recent" | "subscribe">;
	/** 页面源码目录;缺省为应用目录下的 `ui/` */
	uiDir?: string;
	now?: () => number;
}

/** `/api/state` 里的一次会话摘要 */
export interface SessionSummary {
	sessionId: string;
	project: string;
	iid: number;
	stage: string;
	startedAt: string;
	endedAt?: string | undefined;
	/** running:排队或运行中;done:成功;failed:失败、取消或中断 */
	status: "running" | "done" | "failed";
	failure?: string | undefined;
	model: string;
	turnCount: number;
	steps: number;
	/** 工具调用,按模型发起顺序 */
	calls: Array<{
		id: string;
		name: string;
		/** 所在轮次(从 0 起) */
		turn: number;
		index: number;
		isError: boolean;
		/** 已有结果 */
		done: boolean;
		ms?: number | undefined;
		/** 参数里最能说明目标的一项(打码、截断) */
		hint: string;
	}>;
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

/** 会话与上线单快照的保留期,与清理周期一致 */
const RETENTION_MS = 30 * 24 * 3_600_000;
/** `/api/state` 缓存时长 */
const STATE_TTL_MS = 5_000;
/** 工具参数摘要的展示上限 */
const HINT_CHARS = 120;
/** 页面源码目录:编译后在 dist/,源码在 src/,上一级都是应用目录 */
const DEFAULT_UI_DIR = fileURLToPath(new URL("../ui/", import.meta.url));
/** 两张页面 */
const PAGES: Record<string, string> = { "/": "index.html", "/timeline": "timeline.html" };
/** 允许下发的资源类型 */
const ASSET_TYPES: Record<string, string> = {
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".svg": "image/svg+xml",
	".woff2": "font/woff2",
	".txt": "text/plain; charset=utf-8",
};
/** 资源路径每一段只能是这些字符,拒绝 `..` 与编码绕过 */
const ASSET_SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;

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
 * @returns 处理函数;不是页面、资源或 `/api` 下的请求返回 false,交给其它路由(Webhook、健康检查)
 */
export function createStatusPage(
	sources: StatusSources,
): (req: IncomingMessage, res: ServerResponse) => Promise<boolean> {
	const now = sources.now ?? Date.now;
	const uiDir = sources.uiDir ?? DEFAULT_UI_DIR;
	let cached: { at: number; value: unknown } | undefined;
	let state: { at: number; value: Promise<unknown> } | undefined;
	// 结束了的会话不会再变,摘要按会话 ID 记住,避免每次刷新都重读全部会话文件
	const finished = new Map<string, SessionSummary>();
	const assets = new Map<string, { body: Buffer; etag: string }>();

	const overview = async () => {
		if (!cached || now() - cached.at > OVERVIEW_TTL_MS) {
			cached = { at: now(), value: { projects: await sources.overview(), queue: sources.queue(), at: now() } };
		}
		return cached.value as {
			projects: Array<{ project: string; releases: ReleaseOverview[] }>;
			queue: Record<string, number>;
		};
	};

	const summaries = async (at: number): Promise<SessionSummary[]> => {
		const list: SessionSummary[] = [];
		const ids = await sources.store.ids();
		const live = new Set(ids);
		for (const id of [...finished.keys()]) if (!live.has(id)) finished.delete(id);
		for (const id of ids) {
			let summary = finished.get(id);
			if (!summary) {
				const file = await sources.store.read(id).catch(() => undefined);
				if (!file) continue;
				summary = summarizeSession(file.meta, file.snapshot);
				if (summary.status !== "running") finished.set(id, summary);
			}
			// 会话 ID 按开始时间倒序,遇到第一个过期的就可以停
			if (at - Date.parse(summary.startedAt) > RETENTION_MS) break;
			list.push(summary);
		}
		return list;
	};

	const buildState = async (at: number) => {
		const { projects, queue } = await overview();
		const archived = (await sources.archive?.list(RETENTION_MS, at)) ?? [];
		const keyOf = (project: string, iid: number) => `${project}#${iid}`;
		const releases: Array<ReleaseOverview & { project: string; current: boolean }> = [];
		const seen = new Set<string>();
		for (const group of projects) {
			for (const release of group.releases) {
				seen.add(keyOf(group.project, release.iid));
				releases.push({ ...release, project: group.project, current: true });
			}
		}
		for (const item of archived) {
			if (seen.has(keyOf(item.project, item.release.iid))) continue;
			seen.add(keyOf(item.project, item.release.iid));
			releases.push({ ...item.release, project: item.project, current: false });
		}
		return {
			now: at,
			projects: projects.map((group) => group.project),
			queue,
			releases,
			sessions: await summaries(at),
		};
	};

	const asset = async (name: string) => {
		const hit = assets.get(name);
		if (hit) return hit;
		const body = await readFile(join(uiDir, name));
		const entry = { body, etag: `"${createHash("sha1").update(body).digest("hex").slice(0, 16)}"` };
		assets.set(name, entry);
		return entry;
	};

	const sendFile = async (req: IncomingMessage, res: ServerResponse, name: string, type: string) => {
		let file: { body: Buffer; etag: string };
		try {
			file = await asset(name);
		} catch {
			json(res, 404, { error: "not_found" });
			return;
		}
		// 页面不缓存;资源每次按 ETag 复核,字体等大文件不变时只回 304
		const headers = {
			"Content-Type": type,
			"Cache-Control": type.startsWith("text/html") ? "no-store" : "no-cache",
			ETag: file.etag,
			"X-Content-Type-Options": "nosniff",
		};
		if (req.headers["if-none-match"] === file.etag) {
			res.writeHead(304, headers);
			res.end();
			return;
		}
		res.writeHead(200, headers);
		res.end(file.body);
	};

	return async (req, res) => {
		const url = new URL(req.url ?? "/", "http://localhost");
		const path = url.pathname;
		const page = PAGES[path];
		const isLegacy = path === "/ui" || path.startsWith("/ui/");
		const isAsset = path.startsWith("/assets/");
		const isApi = path.startsWith("/api/");
		if (!page && !isLegacy && !isAsset && !isApi) return false;
		if (req.method !== "GET") {
			json(res, 405, { error: "method_not_allowed" });
			return true;
		}
		if (isLegacy) {
			res.writeHead(302, { Location: "/" });
			res.end();
			return true;
		}
		if (page) {
			await sendFile(req, res, page, "text/html; charset=utf-8");
			return true;
		}
		if (isAsset) {
			const segments = path.slice(1).split("/");
			const type = ASSET_TYPES[extname(path)];
			if (!type || !segments.every((segment) => ASSET_SEGMENT.test(segment))) {
				json(res, 404, { error: "not_found" });
				return true;
			}
			await sendFile(req, res, segments.join("/"), type);
			return true;
		}
		if (path === "/api/state") {
			const at = now();
			if (!state || at - state.at > STATE_TTL_MS) {
				const value = buildState(at);
				state = { at, value };
				// 出错时下一次请求重新取,不缓存失败
				value.catch(() => {
					if (state?.value === value) state = undefined;
				});
			}
			json(res, 200, await state.value);
			return true;
		}
		if (path === "/api/overview") {
			json(res, 200, await overview());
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
				summary: summarizeSession(file.meta, file.snapshot),
				systemPrompt: SYSTEM_PROMPT,
				requests: file.snapshot.requests.map((request) => ({
					status: request.status,
					startedAt: request.startedAt,
					endedAt: request.endedAt,
					failure: request.failure?.message,
				})),
				transcript: buildTranscript(file.snapshot.messages),
				toolDurations: Object.fromEntries(durations),
				turns: turnTimes(file.snapshot),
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
 * 会话摘要:状态、模型、轮数和每次工具调用的名字、轮次、结果状态、耗时与目标
 *
 * @param meta 会话信息
 * @param snapshot 运行时快照
 * @returns 摘要
 */
export function summarizeSession(meta: SessionMeta, snapshot: StoredSessionSnapshot): SessionSummary {
	const steps = new Map<string, { startedAt: number; endedAt?: number | undefined }>();
	for (const request of snapshot.requests) for (const step of request.steps ?? []) steps.set(step.toolCallId, step);
	const results = new Map<string, boolean>();
	for (const message of snapshot.messages) {
		const value = message as unknown as Record<string, unknown>;
		if (value.role === "toolResult") results.set(String(value.toolCallId ?? ""), value.isError === true);
	}
	let model = "";
	let turn = -1;
	const calls: SessionSummary["calls"] = [];
	for (const message of snapshot.messages) {
		const value = message as unknown as Record<string, unknown>;
		if (value.role !== "assistant") continue;
		turn++;
		model ||= String(value.model ?? "");
		const parts = Array.isArray(value.content) ? (value.content as Array<Record<string, unknown>>) : [];
		for (const part of parts) {
			if (part.type !== "toolCall") continue;
			const id = String(part.id ?? "");
			const step = steps.get(id);
			calls.push({
				id,
				name: String(part.name ?? ""),
				turn,
				index: calls.length,
				isError: results.get(id) === true,
				done: results.has(id),
				ms: step?.endedAt === undefined ? undefined : step.endedAt - step.startedAt,
				hint: hintOf(part.arguments),
			});
		}
	}
	const last = snapshot.requests.at(-1);
	const status =
		!last || ["queued", "running", "cancelling"].includes(last.status)
			? "running"
			: last.status === "succeeded"
				? "done"
				: "failed";
	return {
		sessionId: meta.sessionId,
		project: meta.project,
		iid: meta.iid,
		stage: meta.stage,
		startedAt: meta.startedAt,
		endedAt: last?.endedAt === undefined ? undefined : new Date(last.endedAt).toISOString(),
		status,
		failure: last?.failure ? clean(last.failure.message, 2000).text : undefined,
		model,
		turnCount: turn + 1,
		steps: calls.length,
		calls,
	};
}

/**
 * 每轮模型请求的起止时间
 *
 * 开始取该轮模型消息的时间戳;结束取该轮最早开始的工具,没有工具时取下一条消息或请求结束时间。
 * 运行时不单独记模型请求的结束时刻,这样推算误差只有工具启动前的几毫秒。
 *
 * @param snapshot 运行时快照
 * @returns 与模型消息一一对应的起止时间(毫秒)
 */
export function turnTimes(snapshot: StoredSessionSnapshot): Array<{ startedAt: number; endedAt: number }> {
	const starts = new Map<string, number>();
	for (const request of snapshot.requests)
		for (const step of request.steps ?? []) starts.set(step.toolCallId, step.startedAt);
	const ended = snapshot.requests.at(-1)?.endedAt;
	const messages = snapshot.messages.map((message) => message as unknown as Record<string, unknown>);
	const turns: Array<{ startedAt: number; endedAt: number }> = [];
	messages.forEach((value, index) => {
		if (value.role !== "assistant") return;
		const startedAt = typeof value.timestamp === "number" ? value.timestamp : 0;
		const parts = Array.isArray(value.content) ? (value.content as Array<Record<string, unknown>>) : [];
		const toolStarts = parts
			.filter((part) => part.type === "toolCall")
			.map((part) => starts.get(String(part.id ?? "")))
			.filter((at): at is number => at !== undefined);
		const following = messages[index + 1]?.timestamp;
		const endedAt =
			toolStarts.length > 0 ? Math.min(...toolStarts) : typeof following === "number" ? following : (ended ?? startedAt);
		turns.push({ startedAt, endedAt: Math.max(startedAt, endedAt) });
	});
	return turns;
}

/** 工具参数里最能说明目标的一项,打码后截断 */
function hintOf(args: unknown): string {
	if (!args || typeof args !== "object") return "";
	const value = args as Record<string, unknown>;
	const keys = ["path", "command", "resource", "name", "reason", "summary", "at", "jobs", "namespace"];
	for (const key of keys) {
		const item = value[key];
		if (item === undefined || item === null || item === "") continue;
		const text = Array.isArray(item) ? item.join("、") : typeof item === "string" ? item : JSON.stringify(item);
		if (key === "resource" && typeof value.namespace === "string")
			return clean(`${value.namespace}/${text}${value.name ? `/${value.name}` : ""}`, HINT_CHARS).text;
		return clean(text, HINT_CHARS).text;
	}
	return clean(JSON.stringify(value), HINT_CHARS).text;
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
