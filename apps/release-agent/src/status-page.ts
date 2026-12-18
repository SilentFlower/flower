/**
 * 运行状态网页(A19 / A25 / A26)
 *
 * 只读页面与接口,经内网域名访问、不加登录(本人决定;域名只解析到内网地址):
 * - `GET /` 值班台(设计稿 G1,源码在 `ui/`),`GET /assets/*` 为页面的脚本、样式、图标与字体;
 *   `/ui` 及其子路径、`/timeline` 等旧地址跳转到 `/`;
 * - `GET /api/state`:页面启动与刷新时取的全量数据(上线单与 30 天会话摘要,5 秒缓存);
 * - `GET /api/overview`:各仓库上线概览(15 秒缓存,避免每次刷新都打 GitLab);
 * - `GET /api/sessions?project=&iid=&stage=&offset=&limit=`:会话列表;`GET /api/sessions/<id>`:会话详情与 TUI 式完整对话;
 * - `GET /api/specs`:`specs/` 上线经验目录与体检汇总(30 秒缓存,支持 `?refresh=1` 强制同步);`GET /api/specs/file?path=`:单篇 spec 只读全文(含 `specs/archive/`);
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
import { type ActivityHub, formatSecretRef } from "./activity.js";
import { redactMrDescriptions, SUBAGENT_PROMPTS, type SubagentRoleName, SYSTEM_PROMPT } from "./agent/prompts.js";
import type { ReleaseOverview } from "./orchestrator.js";
import type { FileReleaseArchive } from "./release-archive.js";
import type { FileSessionStore, SessionMeta } from "./session-store.js";
import { isValidSpecPath, type SpecCatalog, type SpecFileContent } from "./specs.js";

/** 运行状态网页的数据来源 */
export interface StatusSources {
	overview(): Promise<Array<{ project: string; releases: ReleaseOverview[] }>>;
	queue(): Record<string, number>;
	store: Pick<FileSessionStore, "list" | "read" | "ids"> & Partial<Pick<FileSessionStore, "readSubagent" | "stat">>;
	/** 上线单 30 天快照;缺省时历史里只有概览里的单 */
	archive?: Pick<FileReleaseArchive, "list">;
	/** `specs/` 上线经验只读数据源;缺省时 `/api/specs*` 返回 404 */
	specs?: {
		catalog(options?: { refresh?: boolean }): Promise<SpecCatalog>;
		file(specPath: string): Promise<SpecFileContent | undefined>;
	};
	activity: Pick<ActivityHub, "recent" | "subscribe">;
	/** 页面源码目录;缺省为应用目录下的 `ui/` */
	uiDir?: string;
	now?: () => number;
}

/** 会话中单次请求(阶段或人类对话)的切片摘要 */
export interface SessionRequestSummary {
	requestId: string;
	stage: string;
	trigger?: string | undefined;
	actor?: string | undefined;
	role?: string | undefined;
	status: string;
	startedAt?: string | undefined;
	endedAt?: string | undefined;
	failure?: string | undefined;
	/** 覆盖的模型轮次下标区间 [startTurn, endTurn) */
	startTurn: number;
	endTurn: number;
	/** 覆盖的工具调用下标区间 [startCall, endCall) */
	startCall: number;
	endCall: number;
	/** 本轮送达的运行中插话条数 */
	steerCount: number;
}

/** 挂在父会话下的只读子代理摘要 */
export interface SubagentSummary {
	childId: string;
	runId: string;
	toolCallId: string;
	role: string;
	title?: string | undefined;
	status: string;
	requestId: string;
	createdAt: number;
	endedAt?: number | undefined;
	failure?: string | undefined;
}

/** `/api/state` 里的一次会话摘要 */
export interface SessionSummary {
	sessionId: string;
	project: string;
	iid: number;
	stage: string;
	/** 持久主会话最近一次请求的阶段 */
	latestStage?: string | undefined;
	/** 合批 ID(独立多 MR 合批会话) */
	batchId?: string | undefined;
	/** 合批成员 MR 编号(独立多 MR 合批会话) */
	batchIids?: number[] | undefined;
	/** 持久主会话经历过的阶段列表(去重保序) */
	stages?: string[] | undefined;
	/** 本会话累计请求轮数(阶段 + 对话) */
	requestCount?: number | undefined;
	/** 每次阶段/对话请求的切片信息 */
	requests?: SessionRequestSummary[] | undefined;
	/** 本会话派出的子代理摘要列表 */
	subagents?: SubagentSummary[] | undefined;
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
/** 首页路由 */
const PAGES: Record<string, string> = { "/": "index.html" };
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
/** spec 目录缓存时长(避免高频访问反复触发 git fetch) */
const SPECS_TTL_MS = 30_000;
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
	let specsCache: { at: number; value: Promise<SpecCatalog> } | undefined;
	// 已结束会话摘要按文件 mtime 缓存;持久主会话追加新阶段或收到运行事件时立即失效重算
	const finished = new Map<string, { mtimeMs?: number; summary: SessionSummary }>();
	const assets = new Map<string, { body: Buffer; etag: string }>();
	sources.activity.subscribe((item) => {
		if (item.kind === "runtime") {
			finished.delete(item.session.sessionId);
			state = undefined;
			if (
				item.event.type === "tool_result" &&
				(item.event.toolName === "release_update_spec" || item.event.toolName === "release_archive_spec")
			) {
				specsCache = undefined;
			}
		} else if (item.kind === "panel") {
			// 状态页也复用概览，只有面板变化才需要提前重新查询 GitLab。
			cached = undefined;
			state = undefined;
		}
	});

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
			const cachedEntry = finished.get(id);
			const mtimeMs = sources.store.stat ? await sources.store.stat(id).catch(() => undefined) : undefined;
			let summary =
				cachedEntry && (mtimeMs === undefined ? cachedEntry.mtimeMs === undefined : cachedEntry.mtimeMs === mtimeMs)
					? cachedEntry.summary
					: undefined;
			if (!summary) {
				const file = await sources.store.read(id).catch(() => undefined);
				if (!file) continue;
				summary = summarizeSession(file.meta, file.snapshot);
				if (summary.status !== "running") finished.set(id, { mtimeMs, summary });
			}
			// 会话 ID 按开始时间倒序,遇到最早活跃时刻也超期的即可停
			const activeAt = Date.parse(summary.endedAt ?? summary.startedAt);
			if (at - activeAt > RETENTION_MS) break;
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
		const isLegacy = path === "/ui" || path.startsWith("/ui/") || path === "/timeline";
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
		if (path === "/api/specs") {
			if (!sources.specs) {
				json(res, 404, { error: "not_configured" });
				return true;
			}
			const refresh = url.searchParams.get("refresh") === "1";
			const at = now();
			if (refresh || !specsCache || at - specsCache.at > SPECS_TTL_MS) {
				const value = sources.specs.catalog({ refresh: true }).then(sanitizeSpecCatalog);
				specsCache = { at, value };
				// 出错时不缓存失败,下一次请求重新尝试
				value.catch(() => {
					if (specsCache?.value === value) specsCache = undefined;
				});
			}
			const pending = specsCache.value;
			json(res, 200, await pending);
			return true;
		}
		if (path === "/api/specs/file") {
			if (!sources.specs) {
				json(res, 404, { error: "not_configured" });
				return true;
			}
			const specPath = (url.searchParams.get("path") ?? "").trim();
			if (!isValidSpecPath(specPath)) {
				json(res, 400, { error: "invalid_path" });
				return true;
			}
			const file = await sources.specs.file(specPath);
			if (!file) {
				json(res, 404, { error: "not_found" });
				return true;
			}
			json(res, 200, sanitizeSpecFile(file));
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
		const subDetail = /^\/api\/sessions\/([^/]+)\/subagents\/([^/]+)$/.exec(path);
		if (subDetail) {
			const parentId = decodeURIComponent(subDetail[1] as string);
			const childId = decodeURIComponent(subDetail[2] as string);
			const file = await sources.store.readSubagent?.(parentId, childId);
			if (!file) {
				json(res, 404, { error: "not_found" });
				return true;
			}
			const parentFile = await sources.store.read(parentId).catch(() => undefined);
			const parentRecord = parentFile?.snapshot.subagents?.find((entry) => entry.link.childId === childId);
			const durations = collectDurations(file.snapshot);
			const syntheticMeta: SessionMeta = {
				sessionId: file.meta.sessionId,
				project: file.meta.project,
				iid: file.meta.iid,
				stage: file.meta.role,
				startedAt: file.meta.startedAt,
			};
			json(res, 200, {
				meta: file.meta,
				record: parentRecord
					? {
							childId: parentRecord.link.childId,
							runId: parentRecord.link.runId,
							toolCallId: parentRecord.link.toolCallId,
							role: parentRecord.link.role,
							title: parentRecord.title,
							task: clean(parentRecord.task, 2000).text,
							mode: parentRecord.mode,
							status: parentRecord.status,
							createdAt: parentRecord.createdAt,
							endedAt: parentRecord.endedAt,
							failure: parentRecord.failure ? clean(parentRecord.failure.message, 2000).text : undefined,
						}
					: undefined,
				summary: summarizeSession(syntheticMeta, file.snapshot),
				systemPrompt: SUBAGENT_PROMPTS[file.meta.role as SubagentRoleName] ?? "",
				requests: file.snapshot.requests.map((request) => ({
					requestId: request.requestId,
					status: request.status,
					startedAt: request.startedAt,
					endedAt: request.endedAt,
					failure: request.failure ? clean(request.failure.message, 2000).text : undefined,
				})),
				transcript: buildTranscript(file.snapshot.messages),
				toolDurations: Object.fromEntries(durations),
				turns: turnTimes(file.snapshot),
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
			const durations = collectDurations(file.snapshot);
			const summary = summarizeSession(file.meta, file.snapshot);
			const reqMeta = file.meta.requests ?? {};
			json(res, 200, {
				meta: file.meta,
				summary,
				systemPrompt: SYSTEM_PROMPT,
				requests: file.snapshot.requests.map((request) => {
					const info = reqMeta[request.requestId];
					return {
						requestId: request.requestId,
						stage: info?.stage ?? file.meta.stage,
						trigger: info?.trigger,
						actor: info?.actor,
						role: info?.role,
						status: request.status,
						startedAt: request.startedAt,
						endedAt: request.endedAt,
						failure: request.failure ? clean(request.failure.message, 2000).text : undefined,
						steers: (request.steers ?? []).map((steer) => ({
							steerId: steer.steerId,
							input: clean(steer.input, 2000).text,
							at: steer.at,
						})),
					};
				}),
				subagents: (file.snapshot.subagents ?? []).map((entry) => ({
					childId: entry.link.childId,
					runId: entry.link.runId,
					toolCallId: entry.link.toolCallId,
					role: entry.link.role,
					title: entry.title,
					task: clean(entry.task, 500).text,
					mode: entry.mode,
					status: entry.status,
					requestId: entry.requestId,
					createdAt: entry.createdAt,
					endedAt: entry.endedAt,
					result: entry.result ? clean(entry.result, TOOL_RESULT_CHARS).text : undefined,
					failure: entry.failure ? clean(entry.failure.message, 2000).text : undefined,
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
 * 会话摘要:状态、模型、轮数、多请求阶段切片、子代理列表与每次工具调用摘要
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
	/** 每条消息在 messages 中的位置对应的累计 assistant 轮数与 toolCall 数,用于按请求切片 */
	const turnOffsetAtMsg: number[] = [];
	const callOffsetAtMsg: number[] = [];
	for (const message of snapshot.messages) {
		turnOffsetAtMsg.push(turn + 1);
		callOffsetAtMsg.push(calls.length);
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
				hint: hintOf(part.arguments, String(part.name ?? "")),
			});
		}
	}
	const totalTurns = turn + 1;
	const totalCalls = calls.length;

	// 计算每条 RequestRecord 在 messages 中对应的起始下标,支持多阶段/多轮对话切片展示
	const reqStarts = resolveRequestMessageIndices(snapshot);
	const reqMeta = meta.requests ?? {};
	const requestSummaries: SessionRequestSummary[] = snapshot.requests.map((request, index) => {
		const info = reqMeta[request.requestId];
		const startMsg = reqStarts[index];
		let endMsg = snapshot.messages.length;
		for (let next = index + 1; next < reqStarts.length; next++) {
			const candidate = reqStarts[next];
			if (candidate !== undefined && (startMsg === undefined || candidate >= startMsg)) {
				endMsg = candidate;
				break;
			}
		}
		const startTurn = startMsg !== undefined ? (turnOffsetAtMsg[startMsg] ?? totalTurns) : totalTurns;
		const endTurn = startMsg !== undefined ? (turnOffsetAtMsg[endMsg] ?? totalTurns) : totalTurns;
		const startCall = startMsg !== undefined ? (callOffsetAtMsg[startMsg] ?? totalCalls) : totalCalls;
		const endCall = startMsg !== undefined ? (callOffsetAtMsg[endMsg] ?? totalCalls) : totalCalls;
		return {
			requestId: request.requestId,
			stage: info?.stage ?? meta.stage,
			...(info?.trigger ? { trigger: info.trigger } : {}),
			...(info?.actor ? { actor: info.actor } : {}),
			...(info?.role ? { role: info.role } : {}),
			status: request.status,
			...(request.startedAt !== undefined ? { startedAt: new Date(request.startedAt).toISOString() } : {}),
			...(request.endedAt !== undefined ? { endedAt: new Date(request.endedAt).toISOString() } : {}),
			...(request.failure ? { failure: clean(request.failure.message, 2000).text } : {}),
			startTurn,
			endTurn,
			startCall,
			endCall,
			steerCount: request.steers?.length ?? 0,
		};
	});

	const stageList: string[] = [];
	for (const req of requestSummaries) {
		if (!stageList.includes(req.stage)) stageList.push(req.stage);
	}
	if (stageList.length === 0) stageList.push(meta.latestStage ?? meta.stage);
	const latestStage = requestSummaries.at(-1)?.stage ?? meta.latestStage ?? meta.stage;

	const subagents: SubagentSummary[] | undefined = snapshot.subagents?.length
		? snapshot.subagents.map((entry) => ({
				childId: entry.link.childId,
				runId: entry.link.runId,
				toolCallId: entry.link.toolCallId,
				role: entry.link.role,
				...(entry.title ? { title: entry.title } : {}),
				status: entry.status,
				requestId: entry.requestId,
				createdAt: entry.createdAt,
				...(entry.endedAt !== undefined ? { endedAt: entry.endedAt } : {}),
				...(entry.failure ? { failure: clean(entry.failure.message, 2000).text } : {}),
			}))
		: undefined;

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
		...(latestStage !== meta.stage ? { latestStage } : {}),
		...(meta.batchId ? { batchId: meta.batchId } : {}),
		...(meta.batchIids && meta.batchIids.length > 0 ? { batchIids: meta.batchIids } : {}),
		...(stageList.length > 0 ? { stages: stageList } : {}),
		...(requestSummaries.length > 0 ? { requestCount: requestSummaries.length, requests: requestSummaries } : {}),
		...(subagents ? { subagents } : {}),
		startedAt: meta.startedAt,
		endedAt: last?.endedAt === undefined ? undefined : new Date(last.endedAt).toISOString(),
		status,
		failure: last?.failure ? clean(last.failure.message, 2000).text : undefined,
		model,
		turnCount: totalTurns,
		steps: totalCalls,
		calls,
	};
}

/** 收集会话中所有已完成工具步骤的耗时(毫秒) */
function collectDurations(snapshot: StoredSessionSnapshot): Map<string, number> {
	const durations = new Map<string, number>();
	for (const request of snapshot.requests) {
		for (const step of request.steps ?? []) {
			if (step.endedAt !== undefined) durations.set(step.toolCallId, step.endedAt - step.startedAt);
		}
	}
	return durations;
}

/** 匹配每条 RequestRecord 在 snapshot.messages 中对应的 user 消息起点 */
function resolveRequestMessageIndices(snapshot: StoredSessionSnapshot): Array<number | undefined> {
	const messages = snapshot.messages.map((message) => message as unknown as Record<string, unknown>);
	const used = new Set<number>();
	const result: Array<number | undefined> = [];
	for (const request of snapshot.requests) {
		let idx = request.userMessageIndex;
		if (idx === undefined || idx < 0 || idx >= messages.length || messages[idx]?.role !== "user") {
			idx = messages.findIndex(
				(msg, i) => !used.has(i) && msg.role === "user" && msg.flowerRequestId === request.requestId,
			);
			if (idx < 0) {
				idx = messages.findIndex((msg, i) => !used.has(i) && msg.role === "user");
			}
		}
		if (idx >= 0) {
			used.add(idx);
			result.push(idx);
		} else {
			result.push(undefined);
		}
	}
	return result;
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
function hintOf(args: unknown, toolName = ""): string {
	if (!args || typeof args !== "object") return "";
	const value = args as Record<string, unknown>;
	if (toolName === "subagent") {
		const action = typeof value.action === "string" ? value.action : "run";
		if (action !== "run") {
			const id = typeof value.childId === "string" ? value.childId : typeof value.taskId === "string" ? value.taskId : "";
			return clean(id ? `${action} ${id}` : action, HINT_CHARS).text;
		}
		if (Array.isArray(value.tasks) && value.tasks.length > 0) {
			const roles = value.tasks
				.map((item) =>
					typeof item === "object" && item !== null && typeof (item as Record<string, unknown>).agent === "string"
						? ((item as Record<string, unknown>).agent as string)
						: "",
				)
				.filter(Boolean);
			return clean(
				roles.length > 0
					? `派出 ${value.tasks.length} 个子代理(${roles.join("、")})`
					: `派出 ${value.tasks.length} 个子代理`,
				HINT_CHARS,
			).text;
		}
		const label = [value.agent, value.title].filter((item) => typeof item === "string" && item.trim()).join(": ");
		if (label) return clean(label, HINT_CHARS).text;
	}
	if (toolName === "release_wait_mr" || toolName === "release_set_deps") {
		const deps = Array.isArray(value.deps)
			? value.deps
					.map((item) => {
						if (typeof item !== "object" || item === null) return "";
						const rec = item as Record<string, unknown>;
						const project = typeof rec.project === "string" ? rec.project.split("/").pop() || rec.project : "";
						const iid = typeof rec.iid === "number" ? rec.iid : undefined;
						return project && iid ? `${project}!${iid}` : "";
					})
					.filter(Boolean)
			: [];
		const reason = typeof value.reason === "string" ? value.reason : "";
		const summary = deps.length > 0 ? (reason ? `${deps.join("、")} · ${reason}` : deps.join("、")) : reason;
		if (summary) return clean(summary, HINT_CHARS).text;
	}
	if (toolName === "release_secret_check") {
		const left = formatSecretRef(value.left);
		const right = formatSecretRef(value.right);
		const label = left && right ? `${left} vs ${right}` : (left ?? right ?? "");
		if (label) return clean(label, HINT_CHARS).text;
	}
	if (toolName === "release_find_spec") {
		const query = typeof value.query === "string" ? value.query.trim() : "";
		const jobs = Array.isArray(value.jobs) ? value.jobs.filter((item): item is string => typeof item === "string") : [];
		const stage = typeof value.stage === "string" ? value.stage.trim() : "";
		const summary = [query, jobs.length > 0 ? jobs.join("、") : "", stage].filter(Boolean).join(" · ");
		if (summary) return clean(summary, HINT_CHARS).text;
	}
	if (toolName === "release_lint_specs") {
		const path = typeof value.path === "string" ? value.path.trim() : "";
		return clean(path || "全仓体检", HINT_CHARS).text;
	}
	const keys = [
		"path",
		"query",
		"command",
		"resource",
		"name",
		"reason",
		"message",
		"summary",
		"at",
		"jobs",
		"namespace",
	];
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
			case "flowerSubagentResult":
			case "flowerToolReceipt":
				return {
					kind: "other",
					at,
					role: String(value.role),
					text: clean(textOf(value.content), TOOL_RESULT_CHARS).text,
				};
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

/** 仅对字符串字段执行敏感赋值打码,保持 spec 结构字段不变 */
function maskTextField(text: string): string {
	return String(maskSensitive(text));
}

function maskStringArray(items: readonly string[]): string[] {
	return items.map(maskTextField);
}

function sanitizeSpecCatalog(catalog: SpecCatalog): SpecCatalog {
	return {
		...catalog,
		...(catalog.syncError ? { syncError: maskTextField(catalog.syncError) } : {}),
		items: catalog.items.map((item) => ({
			...item,
			title: maskTextField(item.title),
			...(item.kind ? { kind: maskTextField(item.kind) } : {}),
			...(item.priority ? { priority: maskTextField(item.priority) } : {}),
			...(item.load ? { load: maskTextField(item.load) } : {}),
			stages: maskStringArray(item.stages),
			projects: maskStringArray(item.projects),
			jobs: maskStringArray(item.jobs),
			paths: maskStringArray(item.paths),
			keywords: maskStringArray(item.keywords),
			triggers: maskStringArray(item.triggers),
			...(item.parseError ? { parseError: maskTextField(item.parseError) } : {}),
		})),
		archived: catalog.archived.map((item) => ({
			...item,
			title: maskTextField(item.title),
		})),
		findings: catalog.findings.map((finding) => ({
			...finding,
			file: isValidSpecPath(finding.file) ? finding.file : maskTextField(finding.file),
			message: maskTextField(finding.message),
		})),
	};
}

function sanitizeSpecFile(file: SpecFileContent): SpecFileContent {
	return {
		...file,
		title: maskTextField(file.title),
		raw: maskTextField(file.raw),
		body: maskTextField(file.body),
		...(file.frontmatter
			? {
					frontmatter: {
						...(file.frontmatter.kind ? { kind: maskTextField(file.frontmatter.kind) } : {}),
						...(file.frontmatter.priority ? { priority: maskTextField(file.frontmatter.priority) } : {}),
						...(file.frontmatter.load ? { load: maskTextField(file.frontmatter.load) } : {}),
						stages: maskStringArray(file.frontmatter.stages),
						projects: maskStringArray(file.frontmatter.projects),
						jobs: maskStringArray(file.frontmatter.jobs),
						paths: maskStringArray(file.frontmatter.paths),
						keywords: maskStringArray(file.frontmatter.keywords),
						triggers: maskStringArray(file.frontmatter.triggers),
					},
				}
			: {}),
		...(file.parseError ? { parseError: maskTextField(file.parseError) } : {}),
	};
}

/** 非负整数查询参数;不是时返回 undefined */
function integer(value: string | null): number | undefined {
	return value && /^\d+$/.test(value) ? Number(value) : undefined;
}

function json(res: ServerResponse, status: number, body: unknown): void {
	res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
	res.end(JSON.stringify(body));
}
