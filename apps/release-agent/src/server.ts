/**
 * HTTP 入口:GitLab Webhook、健康检查与运行状态网页
 *
 * 只用 Node 内置 http,路由手写。Webhook 先校验 Secret token 并立即应答,
 * 处理交给编排器在后台完成,避免 GitLab 因超时重投。
 */

import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

/** 服务依赖的编排能力 */
export interface WebhookTarget {
	onMergeRequestEvent(payload: unknown, uuid: string): Promise<void>;
	/** 接收 MR 评论事件(Note Hook);可选,未实现时忽略 */
	onNoteEvent?(payload: unknown, uuid: string): Promise<void>;
	status(): Record<string, number>;
}

const MAX_BODY_BYTES = 5 * 1024 * 1024;

/**
 * 创建 HTTP 服务(未监听)
 *
 * @param options Webhook 密钥、编排器与运行状态网页
 * @returns HTTP 服务
 */
export function createReleaseServer(options: {
	webhookSecret: string;
	target: WebhookTarget;
	/** 运行状态网页(值班台 `/`、`/assets` 与 `/api` 只读接口);返回 false 表示不是它的请求 */
	statusPage?: (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;
}): Server {
	const expected = Buffer.from(options.webhookSecret);
	return createServer(async (req, res) => {
		try {
			if (req.method === "GET" && req.url === "/healthz") {
				return reply(res, 200, { ok: true, ...options.target.status() });
			}
			if (options.statusPage && (await options.statusPage(req, res))) return;
			if (req.method !== "POST" || req.url !== "/hooks/gitlab") return reply(res, 404, { error: "not_found" });
			const token = Buffer.from(header(req, "x-gitlab-token"));
			if (token.length !== expected.length || !timingSafeEqual(token, expected)) {
				return reply(res, 401, { error: "invalid_token" });
			}
			const payload = await readJson(req);
			if (payload === undefined) return reply(res, 400, { error: "bad_json" });
			const event = header(req, "x-gitlab-event");
			const uuid = header(req, "x-gitlab-event-uuid");
			if (event === "Merge Request Hook") {
				reply(res, 200, { ok: true });
				void options.target
					.onMergeRequestEvent(payload, uuid)
					.catch((error: unknown) =>
						console.error("[release-agent] 处理 MR 事件失败:", error instanceof Error ? error.message : error),
					);
				return;
			}
			if (event === "Note Hook" && options.target.onNoteEvent) {
				reply(res, 200, { ok: true });
				void options.target
					.onNoteEvent(payload, uuid)
					.catch((error: unknown) =>
						console.error("[release-agent] 处理 MR 评论事件失败:", error instanceof Error ? error.message : error),
					);
				return;
			}
			return reply(res, 202, { ignored: true });
		} catch (error) {
			console.error("[release-agent] 处理请求出错:", error instanceof Error ? error.message : error);
			if (!res.headersSent) reply(res, 500, { error: "internal_error" });
		}
	});
}

function header(req: IncomingMessage, name: string): string {
	const value = req.headers[name];
	return Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
}

async function readJson(req: IncomingMessage): Promise<unknown> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of req) {
		size += (chunk as Buffer).length;
		if (size > MAX_BODY_BYTES) return undefined;
		chunks.push(chunk as Buffer);
	}
	try {
		return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
	} catch {
		return undefined;
	}
}

function reply(res: ServerResponse, status: number, body: unknown): void {
	res.writeHead(status, { "Content-Type": "application/json" });
	res.end(JSON.stringify(body));
}
