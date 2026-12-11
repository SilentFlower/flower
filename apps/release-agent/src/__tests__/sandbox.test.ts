/**
 * 沙箱服务与客户端测试
 *
 * 覆盖:令牌校验、命令执行与超时(pi 约定的 timeout 错误)、工作区外路径拒绝、文件读写往返。
 */

import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bindToWorkspace, createSandbox, type Sandbox } from "../sandbox/client.js";
import { startSandboxServer } from "../sandbox/server.js";

describe("沙箱", () => {
	let workspace: string;
	let server: Server;
	let baseUrl: string;
	let sandbox: Sandbox;

	beforeAll(async () => {
		workspace = mkdtempSync(join(tmpdir(), "release-agent-sandbox-"));
		server = await startSandboxServer({ token: "secret", workspace, port: 0 });
		baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		sandbox = createSandbox(baseUrl, "secret");
	});

	afterAll(() => {
		server.close();
		rmSync(workspace, { recursive: true, force: true });
	});

	it("令牌不对时拒绝", async () => {
		await expect(createSandbox(baseUrl, "wrong").exec("echo hi", workspace)).rejects.toThrow("HTTP 401");
	});

	it("执行命令并返回输出和退出码", async () => {
		const result = await sandbox.exec("echo hello; exit 3", workspace);
		expect(result.output.trim()).toBe("hello");
		expect(result.exitCode).toBe(3);
	});

	it("bash 后端超时时按 pi 约定抛 timeout", async () => {
		const chunks: Buffer[] = [];
		await expect(
			sandbox.operations.bash.exec("echo start; sleep 5", workspace, {
				onData: (data) => chunks.push(data),
				timeout: 1,
			}),
		).rejects.toThrow("timeout:1");
		expect(Buffer.concat(chunks).toString()).toContain("start");
	});

	it("工作区外的工作目录被拒绝", async () => {
		await expect(sandbox.exec("pwd", "/")).rejects.toThrow("HTTP 400");
	});

	it("文件写入、读取、访问检查往返", async () => {
		const path = join(workspace, "a", "b.txt");
		await sandbox.operations.write.mkdir(join(workspace, "a"));
		await sandbox.operations.write.writeFile(path, "内容");
		expect((await sandbox.operations.read.readFile(path)).toString("utf8")).toBe("内容");
		await expect(sandbox.operations.read.access(path)).resolves.toBeUndefined();
		await expect(sandbox.operations.read.access(join(workspace, "missing"))).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("pi 传入会话 cwd 时,映射后在沙箱工作区执行命令和读写文件", async () => {
		const hostCwd = "/var/lib/release-agent/pi-cwd";
		const chunks: Buffer[] = [];
		// 未映射时沙箱拒绝工作区外的 cwd(真实部署里出现过的 HTTP 400)
		await expect(sandbox.operations.bash.exec("pwd", hostCwd, { onData: (data) => chunks.push(data) })).rejects.toThrow(
			"HTTP 400",
		);
		const bound = bindToWorkspace(sandbox.operations, hostCwd, workspace);
		const result = await bound.bash.exec("pwd", hostCwd, { onData: (data) => chunks.push(data) });
		expect(result.exitCode).toBe(0);
		expect(Buffer.concat(chunks).toString().trim()).toBe(workspace);
		await bound.write.writeFile(`${hostCwd}/mapped.txt`, "映射");
		expect((await sandbox.operations.read.readFile(join(workspace, "mapped.txt"))).toString("utf8")).toBe("映射");
		expect((await bound.read.readFile(`${hostCwd}/mapped.txt`)).toString("utf8")).toBe("映射");
	});

	it("工作区外的文件路径被拒绝", async () => {
		await expect(sandbox.operations.read.readFile("/etc/hostname")).rejects.toThrow("HTTP 403");
	});
});
