/**
 * 沙箱 exec 服务(运行在沙箱容器)
 *
 * agent 的 bash / read / write / edit 全部经这里执行。沙箱容器只持有只读凭据,
 * 与持有写凭据的主容器不共享 /proc,agent 因此拿不到合并令牌(PRD R13)。
 * 文件操作和命令工作目录都限制在工作区内,这是卫生约束,真正的隔离边界是容器本身。
 */

import { spawn } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { constants as osConstants } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";

/** 沙箱服务参数 */
export interface SandboxServerOptions {
	token: string;
	/** 工作区根目录 */
	workspace: string;
	port: number;
	host?: string;
	/** 单条命令输出保留的最大字节数(保留末尾) */
	maxOutputBytes?: number;
	/** 调用方未给超时时的上限,防止命令无限挂起 */
	defaultTimeoutSeconds?: number;
}

/** 单条命令的执行结果 */
export interface ExecResult {
	exitCode: number;
	/** stdout 与 stderr 按到达顺序合并 */
	output: Buffer;
	timedOut: boolean;
}

/**
 * 启动沙箱服务
 *
 * @param options 服务参数
 * @returns 已开始监听的 HTTP 服务
 */
export async function startSandboxServer(options: SandboxServerOptions): Promise<Server> {
	const workspace = resolve(options.workspace);
	const maxOutput = options.maxOutputBytes ?? 1024 * 1024;
	const defaultTimeout = options.defaultTimeoutSeconds ?? 600;
	const expectedAuth = Buffer.from(`Bearer ${options.token}`);

	const server = createServer(async (req, res) => {
		try {
			const auth = Buffer.from(req.headers.authorization ?? "");
			if (auth.length !== expectedAuth.length || !timingSafeEqual(auth, expectedAuth)) {
				return reply(res, 401, { error: "unauthorized" });
			}
			if (req.method === "GET" && req.url === "/healthz") return reply(res, 200, { ok: true });
			if (req.method !== "POST") return reply(res, 404, { error: "not_found" });
			const body = await readJson(req);
			if (!body) return reply(res, 400, { error: "bad_json" });

			switch (req.url) {
				case "/exec": {
					const command = typeof body.command === "string" ? body.command : "";
					const cwd = inWorkspace(workspace, body.cwd);
					if (!command || !cwd) return reply(res, 400, { error: "bad_request" });
					const seconds =
						typeof body.timeoutSeconds === "number" && body.timeoutSeconds > 0 ? body.timeoutSeconds : defaultTimeout;
					const result = await runCommand(command, cwd, seconds, maxOutput);
					return reply(res, 200, {
						exitCode: result.exitCode,
						timedOut: result.timedOut,
						output: result.output.toString("base64"),
					});
				}
				case "/fs/read":
				case "/fs/write":
				case "/fs/mkdir":
				case "/fs/access": {
					const path = inWorkspace(workspace, body.path);
					if (!path) return reply(res, 403, { error: "path_outside_workspace" });
					return await handleFs(req.url, path, body, res);
				}
				default:
					return reply(res, 404, { error: "not_found" });
			}
		} catch (error) {
			console.error("[release-agent:sandbox] 处理请求出错:", error instanceof Error ? error.message : error);
			if (!res.headersSent) reply(res, 500, { error: "internal_error" });
		}
	});

	await new Promise<void>((done) => server.listen(options.port, options.host ?? "127.0.0.1", done));
	return server;
}

/**
 * 在沙箱里执行命令
 *
 * 用独立进程组运行,超时后整组杀掉,避免 git / python 子进程残留。
 *
 * @param command shell 命令
 * @param cwd 工作目录
 * @param timeoutSeconds 超时秒数
 * @param maxOutputBytes 输出保留上限
 * @returns 执行结果
 */
export function runCommand(
	command: string,
	cwd: string,
	timeoutSeconds: number,
	maxOutputBytes: number,
): Promise<ExecResult> {
	return new Promise((done) => {
		const child = spawn("bash", ["-c", command], { cwd, env: process.env, detached: true });
		const chunks: Buffer[] = [];
		let size = 0;
		let timedOut = false;
		const collect = (chunk: Buffer) => {
			chunks.push(chunk);
			size += chunk.length;
			// 只保留末尾:命令失败时最有用的信息通常在最后
			while (size > maxOutputBytes && chunks.length > 1) size -= chunks.shift()?.length ?? 0;
		};
		child.stdout.on("data", collect);
		child.stderr.on("data", collect);
		const timer = setTimeout(() => {
			timedOut = true;
			if (child.pid) {
				try {
					process.kill(-child.pid, "SIGKILL");
				} catch {
					// 进程组已退出
				}
			}
		}, timeoutSeconds * 1000);
		child.on("error", (error) => {
			clearTimeout(timer);
			done({ exitCode: 127, output: Buffer.from(String(error.message)), timedOut });
		});
		child.on("close", (code, signal) => {
			clearTimeout(timer);
			const exitCode = code ?? (signal ? 128 + (osConstants.signals[signal] ?? 0) : 1);
			done({ exitCode, output: Buffer.concat(chunks), timedOut });
		});
	});
}

async function handleFs(url: string, path: string, body: Record<string, unknown>, res: ServerResponse): Promise<void> {
	try {
		if (url === "/fs/read") return reply(res, 200, { data: (await readFile(path)).toString("base64") });
		if (url === "/fs/write") {
			const data = typeof body.data === "string" ? Buffer.from(body.data, "base64") : undefined;
			if (!data) return reply(res, 400, { error: "bad_request" });
			await writeFile(path, data);
			return reply(res, 200, { ok: true });
		}
		if (url === "/fs/mkdir") {
			await mkdir(path, { recursive: true });
			return reply(res, 200, { ok: true });
		}
		await access(path, body.write === true ? 6 : 4);
		return reply(res, 200, { ok: true });
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "EACCES" || code === "EISDIR")
			return reply(res, 404, { error: code.toLowerCase() });
		throw error;
	}
}

/**
 * 校验路径在工作区内
 *
 * @returns 绝对路径;不在工作区内或不是字符串时返回 undefined
 */
function inWorkspace(workspace: string, value: unknown): string | undefined {
	if (typeof value !== "string" || value === "") return undefined;
	const absolute = resolve(workspace, value);
	const rel = relative(workspace, absolute);
	if (rel.startsWith("..") || isAbsolute(rel)) return undefined;
	return absolute;
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
	const chunks: Buffer[] = [];
	for await (const chunk of req) chunks.push(chunk as Buffer);
	try {
		const value = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
		return typeof value === "object" && value !== null && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

function reply(res: ServerResponse, status: number, body: unknown): void {
	res.writeHead(status, { "Content-Type": "application/json" });
	res.end(JSON.stringify(body));
}
