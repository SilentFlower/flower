/**
 * 沙箱客户端(运行在主容器)
 *
 * 把 pi 内置 bash / read / write / edit 工具的执行后端替换成沙箱 exec 服务,
 * 主容器自己从不按 agent 给的路径读写文件,也不在本容器执行 agent 的命令。
 */

import type { BashOperations, EditOperations, ReadOperations, WriteOperations } from "@earendil-works/pi-coding-agent";

/** 命令执行结果 */
export interface SandboxExecResult {
	exitCode: number;
	output: string;
	timedOut: boolean;
}

/** 沙箱能力 */
export interface Sandbox {
	/** 主进程自己要跑的确定性命令(git 检查等) */
	exec(command: string, cwd: string, timeoutSeconds?: number): Promise<SandboxExecResult>;
	/** 供 pi 工具使用的执行后端 */
	operations: {
		bash: BashOperations;
		read: ReadOperations;
		write: WriteOperations;
		edit: EditOperations;
	};
}

type FetchLike = typeof fetch;

/**
 * 创建沙箱客户端
 *
 * @param baseUrl 沙箱服务地址,如 `http://127.0.0.1:4820`
 * @param token 共享令牌
 * @param fetchImpl 可注入的 fetch,测试用
 * @returns 沙箱能力
 */
export function createSandbox(baseUrl: string, token: string, fetchImpl: FetchLike = fetch): Sandbox {
	async function call(
		path: string,
		body: unknown,
		signal?: AbortSignal,
	): Promise<{ status: number; data: Record<string, unknown> }> {
		const response = await fetchImpl(`${baseUrl}${path}`, {
			method: "POST",
			headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
			body: JSON.stringify(body),
			...(signal ? { signal } : {}),
		});
		const data = (await response.json()) as Record<string, unknown>;
		return { status: response.status, data };
	}

	async function fsCall(path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
		const { status, data } = await call(path, body);
		if (status === 404) {
			// pi 的文件工具按 Node 错误码判断"文件不存在",这里还原成同样的形状
			const error = new Error(`ENOENT: ${String(body.path)}`) as NodeJS.ErrnoException;
			error.code = "ENOENT";
			throw error;
		}
		if (status !== 200) throw new Error(`沙箱 ${path} 失败:HTTP ${status} ${String(data.error ?? "")}`);
		return data;
	}

	async function exec(
		command: string,
		cwd: string,
		timeoutSeconds?: number,
		signal?: AbortSignal,
	): Promise<SandboxExecResult> {
		const { status, data } = await call("/exec", { command, cwd, timeoutSeconds }, signal);
		if (status !== 200) throw new Error(`沙箱执行失败:HTTP ${status} ${String(data.error ?? "")}`);
		return {
			exitCode: typeof data.exitCode === "number" ? data.exitCode : 1,
			output: Buffer.from(String(data.output ?? ""), "base64").toString("utf8"),
			timedOut: data.timedOut === true,
		};
	}

	const readFile = async (path: string) =>
		Buffer.from(String((await fsCall("/fs/read", { path })).data ?? ""), "base64");
	const writeFile = async (path: string, content: string) => {
		await fsCall("/fs/write", { path, data: Buffer.from(content, "utf8").toString("base64") });
	};

	return {
		exec: (command, cwd, timeoutSeconds) => exec(command, cwd, timeoutSeconds),
		operations: {
			bash: {
				async exec(command, cwd, options) {
					let result: SandboxExecResult;
					try {
						result = await exec(command, cwd, options.timeout, options.signal);
					} catch (error) {
						// pi 约定中止时抛 "aborted",这样工具结果能正确显示为已中止
						if (options.signal?.aborted) throw new Error("aborted");
						throw error;
					}
					if (result.output) options.onData(Buffer.from(result.output, "utf8"));
					if (result.timedOut) throw new Error(`timeout:${options.timeout ?? ""}`);
					return { exitCode: result.exitCode };
				},
			},
			read: {
				readFile,
				access: async (path) => {
					await fsCall("/fs/access", { path });
				},
			},
			write: {
				writeFile,
				mkdir: async (dir) => {
					await fsCall("/fs/mkdir", { path: dir });
				},
			},
			edit: {
				readFile,
				writeFile,
				access: async (path) => {
					await fsCall("/fs/access", { path, write: true });
				},
			},
		},
	};
}
