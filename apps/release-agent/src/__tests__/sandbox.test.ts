/**
 * 沙箱服务与客户端测试
 *
 * 覆盖:令牌校验、命令执行与超时(pi 约定的 timeout 错误)、工作区外路径拒绝、文件读写往返、pi 内置工具以工作区为 cwd 经沙箱执行。
 */

import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBashTool, createReadTool, createWriteTool } from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSandbox, type Sandbox } from "../sandbox/client.js";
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

	it("pi 的 bash / write / read 工具以沙箱工作区为 cwd,经沙箱执行命令和读写文件", async () => {
		const text = (result: { content: Array<{ type: string; text?: string }> }) =>
			result.content.map((item) => item.text ?? "").join("");
		const bash = createBashTool(workspace, { operations: sandbox.operations.bash, exposeSessionEnvironment: false });
		expect(text(await bash.execute("call-1", { command: "pwd" }))).toContain(workspace);
		const write = createWriteTool(workspace, { operations: sandbox.operations.write });
		await write.execute("call-2", { path: "mapped.txt", content: "工作区" });
		expect((await sandbox.operations.read.readFile(join(workspace, "mapped.txt"))).toString("utf8")).toBe("工作区");
		const read = createReadTool(workspace, { operations: sandbox.operations.read });
		expect(text(await read.execute("call-3", { path: "mapped.txt" }))).toContain("工作区");
	});

	it("工作区外的文件路径被拒绝", async () => {
		await expect(sandbox.operations.read.readFile("/etc/hostname")).rejects.toThrow("HTTP 403");
	});
});
