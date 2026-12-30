import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { before } from "node:test";
import { fileURLToPath } from "node:url";
import { createWslHelpers, WslUnavailable, wslEntries, wslLocation } from "../workbench/wsl-helper.mjs";

const source = fileURLToPath(new URL("../wsl-helper/", import.meta.url));
let scratch;
let binary;
let goMissing;

// 在本机编译一个助手程序，代替 wsl.exe 启动的 Linux 程序；没有 Go 时跳过。
before(async () => {
	scratch = await mkdtemp(join(tmpdir(), "flower-wsl-helper-"));
	binary = join(scratch, "flower-wsl");
	try {
		execFileSync("go", ["build", "-o", binary, "."], { cwd: source, stdio: "ignore" });
	} catch {
		goMissing = "需要 Go 编译 WSL 助手";
	}
	return async () => rm(scratch, { recursive: true, force: true });
});

/** 记录启动次数的本机启动方式：直接运行助手，或运行给定的命令模拟失败。 */
function launcher(command) {
	const launched = [];
	return {
		launched,
		spawn(distro) {
			launched.push(distro);
			const [file, ...args] = command ?? [binary];
			return spawn(file, args, { stdio: "pipe" });
		},
	};
}

const binaries = () => ({ amd64: binary, arm64: binary });
const identity = (path) => ({ distro: "Test", linux: path });

test("握手后并发请求，status 带版本与架构", async (t) => {
	if (goMissing) return t.skip(goMissing);
	const root = await mkdtemp(join(scratch, "list-"));
	await writeFile(join(root, "a.txt"), "a");
	await mkdir(join(root, "sub"));
	const launch = launcher();
	const helpers = createWslHelpers({ binaries: binaries(), spawn: launch.spawn, location: identity });
	t.after(() => helpers.close());
	assert.deepEqual(helpers.status(), []);
	const hello = await helpers.request("Test", "hello", {});
	assert.equal(hello.version, "dev");
	const results = await Promise.all(
		Array.from({ length: 20 }, () => helpers.batch("list", [root, join(root, "missing")])),
	);
	for (const [listing, missing] of results) {
		assert.deepEqual(
			wslEntries(listing)
				.map((item) => [item.name, item.isFile(), item.isDirectory(), item.isSymbolicLink()])
				.sort(),
			[
				["a.txt", true, false, false],
				["sub", false, true, false],
			],
		);
		assert.equal(missing.error, "ENOENT");
	}
	const [ready] = helpers.status();
	assert.deepEqual([ready.distro, ready.state, ready.version, ready.arch], ["Test", "ready", "dev", hello.arch]);
	assert.equal(launch.launched.length, 1);
});

test("空闲退出或被结束后，下一次请求自动重新启动", async (t) => {
	if (goMissing) return t.skip(goMissing);
	const children = [];
	const helpers = createWslHelpers({
		binaries: binaries(),
		spawn() {
			const child = spawn(binary, ["-idle", "150ms"], { stdio: "pipe" });
			children.push(child);
			return child;
		},
		location: identity,
	});
	t.after(() => helpers.close());
	await helpers.request("Test", "hello", {});
	await new Promise((resolve) => children[0].once("exit", resolve));
	assert.equal(helpers.status()[0].state, "idle");
	assert.equal(helpers.status()[0].version, "dev");
	await helpers.request("Test", "hello", {});
	assert.equal(children.length, 2);
	children[1].kill();
	await new Promise((resolve) => children[1].once("exit", resolve));
	assert.deepEqual(await helpers.batch("list", ["/"]).then((result) => Array.isArray(result)), true);
	assert.equal(children.length, 3);
});

test("启动失败按退出码给出原因，60 秒内不再启动；没有程序时不启动", async (t) => {
	if (goMissing) return t.skip(goMissing);
	const launch = launcher(["/bin/sh", "-c", "exit 91"]);
	const helpers = createWslHelpers({ binaries: binaries(), spawn: launch.spawn, location: identity });
	t.after(() => helpers.close());
	await assert.rejects(helpers.request("Test", "hello", {}), (error) => {
		assert.ok(error instanceof WslUnavailable);
		assert.match(error.message, /自动挂载/);
		return true;
	});
	const [failed] = helpers.status();
	assert.deepEqual([failed.distro, failed.state, failed.version], ["Test", "failed", undefined]);
	assert.match(failed.reason, /wsl\.conf/);
	// 冷却期内直接视为不可用，批量操作返回空，调用方逐个访问。
	assert.equal(await helpers.batch("list", ["/"]), undefined);
	assert.equal(launch.launched.length, 1);

	// 输出可能在进程退出以后才读到：故意晚 50 毫秒，原因也不能丢。
	const noisy = launcher(["/bin/sh", "-c", "(sleep 0.05; echo 不存在具有所提供名称的分发。) & exit 1"]);
	const other = createWslHelpers({ binaries: binaries(), spawn: noisy.spawn, location: identity });
	t.after(() => other.close());
	await assert.rejects(other.request("Test", "hello", {}), /发行版无法启动 WSL 助手：不存在具有所提供名称的分发。/);

	const missing = launcher();
	const absent = createWslHelpers({
		binaries: { amd64: join(scratch, "无"), arm64: join(scratch, "无") },
		spawn: missing.spawn,
		location: identity,
	});
	t.after(() => absent.close());
	await assert.rejects(absent.request("Test", "hello", {}), /没有找到 WSL 助手程序/);
	assert.equal(missing.launched.length, 0);
});

test("握手超时结束进程；取消的请求抛出取消原因，不当作不可用", async (t) => {
	if (goMissing) return t.skip(goMissing);
	const children = [];
	const helpers = createWslHelpers({
		binaries: binaries(),
		spawn() {
			const child = spawn("/bin/sh", ["-c", "sleep 30"], { stdio: "pipe" });
			children.push(child);
			return child;
		},
		start: 200,
		location: identity,
	});
	t.after(() => helpers.close());
	await assert.rejects(helpers.request("Test", "hello", {}), /WSL 助手 1 秒内没有响应/);
	assert.notEqual(children[0].exitCode ?? children[0].signalCode, null);

	const working = createWslHelpers({ binaries: binaries(), spawn: launcher().spawn, location: identity });
	t.after(() => working.close());
	const controller = new AbortController();
	controller.abort(new Error("会话已切换"));
	await assert.rejects(working.batch("list", ["/"], {}, controller.signal), /会话已切换/);
});

test("批量操作只接受同一个发行版里的路径", async (t) => {
	if (goMissing) return t.skip(goMissing);
	const helpers = createWslHelpers({
		binaries: binaries(),
		spawn: launcher().spawn,
		location: (path) =>
			path.startsWith("/a")
				? { distro: "A", linux: path }
				: path.startsWith("/b")
					? { distro: "a", linux: path }
					: undefined,
	});
	t.after(() => helpers.close());
	assert.equal(await helpers.batch("list", ["/a", "/c"]), undefined);
	assert.equal((await helpers.batch("resolve", ["/a", "/b"])).length, 2);
});

test("wslLocation 只认 Windows 上的 WSL 共享路径", (t) => {
	assert.equal(
		wslLocation("\\\\wsl.localhost\\Ubuntu\\home"),
		process.platform === "win32" ? wslLocation("\\\\wsl.localhost\\Ubuntu\\home") : undefined,
	);
	const platform = Object.getOwnPropertyDescriptor(process, "platform");
	Object.defineProperty(process, "platform", { value: "win32" });
	t.after(() => Object.defineProperty(process, "platform", platform));
	assert.deepEqual(wslLocation("\\\\wsl.localhost\\Ubuntu\\home\\me\\repo"), {
		distro: "Ubuntu",
		linux: "/home/me/repo",
	});
	assert.deepEqual(wslLocation("\\\\wsl$\\Debian"), { distro: "Debian", linux: "/" });
	assert.deepEqual(wslLocation("\\\\WSL.LOCALHOST\\Ubuntu\\"), { distro: "Ubuntu", linux: "/" });
	assert.equal(wslLocation("C:\\Users\\me"), undefined);
	assert.equal(wslLocation("\\\\server\\share\\x"), undefined);
});
