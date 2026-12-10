import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:net";

/** 取一个本机空闲端口。@returns {Promise<number>} 端口号 */
export function freePort() {
	return new Promise((resolve) => {
		const server = createServer();
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address();
			server.close(() => resolve(port));
		});
	});
}

/**
 * 在目录下起 git daemon（允许推送），测试结束时停止。远程仓库地址为「前缀/相对目录」，不需要真实账号。
 * @param t node:test 的测试上下文 @param base 仓库所在目录，须含裸仓库 remote.git
 * @returns {Promise<string>} 形如 git://127.0.0.1:端口 的地址前缀
 */
export async function startGitDaemon(t, base) {
	const port = await freePort();
	const child = spawn(
		"git",
		[
			"daemon",
			"--reuseaddr",
			"--export-all",
			"--enable=receive-pack",
			`--base-path=${base}`,
			"--listen=127.0.0.1",
			`--port=${port}`,
			base,
		],
		{ stdio: "ignore" },
	);
	t.after(() => child.kill());
	const prefix = `git://127.0.0.1:${port}`;
	for (let attempt = 0; attempt < 100; attempt++) {
		try {
			execFileSync("git", ["ls-remote", `${prefix}/remote.git`], { stdio: "ignore" });
			return prefix;
		} catch {
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
	}
	throw new Error("git daemon 没有启动");
}

/**
 * 只接受连接、从不回应的 TCP 服务。作为远程时获取会一直等待，用来测试取消与互斥。
 * @param t node:test 的测试上下文 @returns {Promise<string>} 指向它的 git:// 仓库地址
 */
export async function startSilentRemote(t) {
	const sockets = [];
	const server = createServer((socket) => sockets.push(socket));
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		for (const socket of sockets) socket.destroy();
		server.close();
	});
	return `git://127.0.0.1:${server.address().port}/remote.git`;
}
