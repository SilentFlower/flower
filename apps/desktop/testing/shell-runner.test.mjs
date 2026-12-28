import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createShellRunner, programCommand, shellLaunch } from "../workbench/shell-runner.mjs";

const posix = process.platform !== "win32";
const alive = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

async function fixture(t, options = {}) {
	const root = await mkdtemp(join(tmpdir(), "flower-shell-"));
	const changes = [];
	const shells = createShellRunner({
		directory: join(root, "profile"),
		onChange: (job) => changes.push([job.id, job.status]),
		environment: { env: { ...process.env, SHELL: "/bin/sh" } },
		...options,
	});
	t.after(async () => {
		shells.closeAll();
		await rm(root, { recursive: true, force: true });
	});
	const session = randomUUID();
	const spec = (command, extra = {}) => ({
		session,
		workspace: { id: "w".repeat(64) },
		root,
		command,
		timeout: 10,
		background: false,
		...extra,
	});
	return { root, shells, session, spec, changes };
}

test("启动方式：PowerShell 统一 UTF-8 并按最后一条语句给退出码，WSL 在 Linux 路径执行", () => {
	const windows = shellLaunch("C:\\Users\\a\\proj", 'echo "你好"', {
		platform: "win32",
		env: { SystemRoot: "C:\\Windows" },
	});
	assert.equal(windows.file, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
	assert.deepEqual(windows.args.slice(0, 4), ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"]);
	assert.match(windows.args[4], /^\[Console\]::OutputEncoding = \[System\.Text\.UTF8Encoding\]::new\(\$false\)$/m);
	assert.match(windows.args[4], /\necho "你好"\n\$Host\.SetShouldExit\(\$\(if \(\$\?\) \{ 0 \}/);
	// 当场 exit 会丢掉 Select-Object 这类按表格显示的输出。
	assert.doesNotMatch(windows.args[4], /\bexit\b/);
	assert.equal(windows.cwd, "C:\\Users\\a\\proj");
	const wsl = shellLaunch("\\\\wsl.localhost\\Ubuntu\\home\\a\\proj", "npm test", { platform: "win32", env: {} });
	assert.equal(wsl.file, "C:\\Windows\\System32\\wsl.exe");
	assert.deepEqual(wsl.args.slice(0, 6), ["--distribution", "Ubuntu", "--cd", "/home/a/proj", "--exec", "sh"]);
	assert.equal(wsl.args.at(-1), "npm test");
	assert.deepEqual(shellLaunch("/w", "ls", { platform: "darwin", env: { SHELL: "/bin/zsh" } }), {
		file: "/bin/zsh",
		args: ["-lc", "ls"],
		cwd: "/w",
	});
	assert.equal(shellLaunch("/w", "ls", { platform: "linux", env: { SHELL: "/usr/bin/fish" } }).file, "/bin/sh");
});

test("前台命令：输出、退出码、首尾截断与按字节位置读取完整输出", { skip: !posix }, async (t) => {
	const { shells, session, spec } = await fixture(t);
	const ok = await shells.run(spec("printf '一\\n二\\n'; echo 错误 >&2; exit 3"));
	assert.equal(ok.isError, true);
	assert.match(ok.text, /^退出码 3 · 用时 [\d.]+ 秒 · 编号 [\da-f]{8}\n一\n二\n错误$/);
	const long = await shells.run(spec("i=0; while [ $i -lt 4000 ]; do echo 第$i行内容; i=$((i+1)); done"));
	assert.equal(long.isError, false);
	assert.match(long.text, /第0行内容[\s\S]*…（中间 \d+ KiB 已省略）…[\s\S]*第3999行内容/);
	const id = /编号 ([\da-f]{8})/.exec(long.text)[1];
	assert.match(long.text, new RegExp(`可用 command_job 按 offset 读取编号 ${id}`));
	const page = await shells.control(session, { action: "read", id, offset: 1000 });
	assert.match(page, /输出第 1000–31720 字节，共 \d+ 字节/);
	assert.match(page, /继续读取请设置 offset 为 \d+/);
	await assert.rejects(shells.control(randomUUID(), { action: "read", id }), /本会话没有这个编号/);
});

test("超时与取消结束整个进程树，子进程不残留", { skip: !posix }, async (t) => {
	const { root, shells, spec } = await fixture(t);
	const pidFile = join(root, "child.pid");
	const timed = await shells.run(spec(`sleep 30 & echo $! > ${pidFile}; wait`, { timeout: 1 }));
	assert.match(timed.text, /^已超时，已结束进程/);
	assert.equal(timed.isError, true);
	const child = Number(await readFile(pidFile, "utf8"));
	for (let index = 0; index < 40 && alive(child); index++) await delay(100);
	assert.equal(alive(child), false);
	const controller = new AbortController();
	const running = shells.run(spec(`sleep 30 & echo $! > ${pidFile}; wait`), controller.signal);
	await delay(300);
	controller.abort();
	assert.match((await running).text, /^已停止/);
	const second = Number(await readFile(pidFile, "utf8"));
	for (let index = 0; index < 40 && alive(second); index++) await delay(100);
	assert.equal(alive(second), false);
});

test("后台命令：启动后返回编号，增量读取，按会话隔离与上限，停止与删除会话收尾", { skip: !posix }, async (t) => {
	const { root, shells, session, spec, changes } = await fixture(t);
	const outputs = [];
	const started = await shells.run(
		spec("echo 已启动; sleep 0.5; echo 第二段; exec sleep 30", {
			background: true,
			follow: true,
			onOutput: (tail) => outputs.push(tail),
		}),
	);
	assert.match(
		started.text,
		/^已在后台运行 · 编号 ([\da-f]{8})\n已启动\n第二段\n用 command_job 等它结束（wait）、读取后续输出（offset=\d+）或停止。没有别的事要做时可以直接结束这一轮，跑完会自动把结果交给你接着做。$/,
	);
	assert.ok(outputs.some((tail) => tail.includes("已启动")));
	const id = /编号 ([\da-f]{8})/.exec(started.text)[1];
	assert.equal(shells.running(), 1);
	assert.deepEqual(
		shells.rows().map(({ id: row, kind, status, input, result }) => [row, kind, status, input, result]),
		[[id, "shell", "running", "echo 已启动; sleep 0.5; echo 第二段; exec sleep 30", "第二段"]],
	);
	assert.match(await shells.control(session, { action: "read", id, offset: 10 }), /第二段/);
	assert.match(await shells.control(session, { action: "list" }), new RegExp(`${id} · 后台 · 运行中`));
	assert.equal(await shells.control(randomUUID(), { action: "list" }), "本会话没有命令记录。");
	assert.equal(await shells.control(session, { action: "stop", id }), `已停止编号 ${id}。`);
	assert.equal(shells.rows()[0].status, "stopped");
	assert.deepEqual(changes.at(-1), [id, "stopped"]);
	// 每个会话最多 8 条运行中的后台命令。
	await Promise.all(Array.from({ length: 8 }, () => shells.run(spec("exec sleep 30", { background: true }))));
	await assert.rejects(shells.run(spec("exec sleep 30", { background: true })), /最多同时运行 8 条后台命令/);
	const other = randomUUID();
	await shells.run({ ...spec("exec sleep 30", { background: true }), session: other });
	assert.equal(shells.running(), 9);
	await shells.stopSession(session);
	assert.equal(shells.running(), 1);
	await assert.rejects(readFile(join(root, "profile", "command-output", session, `${id}.log`)), { code: "ENOENT" });
	shells.closeAll();
	for (let index = 0; index < 40 && shells.running(); index++) await delay(100);
	assert.equal(shells.running(), 0);
});

test("用户插话：正在等的前台命令转到后台继续跑，原超时仍然有效；子代理的命令不受影响", { skip: !posix }, async (t) => {
	const tails = [];
	const { shells, session, spec, changes } = await fixture(t, { onTail: (job, tail) => tails.push([job.id, tail]) });
	const began = Date.now();
	const main = shells.run(spec("echo 开始; sleep 1; echo 第二段; exec sleep 30", { runId: "run-1", timeout: 3 }));
	const child = shells.run(spec("sleep 2; echo 子代理完成"));
	await delay(500);
	assert.deepEqual(shells.rows(session), [], "前台命令不列进后台命令行");
	shells.yield("run-1");
	const { text, isError } = await main;
	assert.ok(Date.now() - began < 1500, "插话后立即交回");
	assert.equal(isError, false);
	assert.match(text, /^用户插话，命令已转到后台继续运行，没有中断 · 编号 ([\da-f]{8}) · 最多再运行 \d+ 秒\n开始\n/);
	const id = /编号 ([\da-f]{8})/.exec(text)[1];
	assert.deepEqual(
		shells.rows(session).map((row) => [row.id, row.status]),
		[[id, "running"]],
	);
	assert.match((await child).text, /^退出码 0[\s\S]*子代理完成$/, "子代理的命令照常等到结束");
	// 超时跟着进程走：转到后台后到点照样结束。
	const ended = await shells.control(session, { action: "wait", id, timeout: 10 });
	assert.match(ended, /^已超时[\s\S]*第二段/);
	assert.ok(Date.now() - began < 5000);
	assert.deepEqual(
		changes.filter(([job]) => job === id).map(([, status]) => status),
		["running", "timed-out"],
	);
	assert.equal(shells.rows().find((row) => row.id === id).status, "timed_out", "右栏按这个名字显示「已超时」");
	assert.ok(
		tails.some(([job, tail]) => job === id && tail.includes("第二段")),
		"转到后台后有新输出就通知",
	);
});

test("插话已经排入后才开始的等待也很快交回；命令恰好结束时按结束返回", { skip: !posix }, async (t) => {
	const { shells, session, spec } = await fixture(t, { urgent: (runId) => runId === "run-1" });
	const began = Date.now();
	const [late, done, other] = await Promise.all([
		shells.run(spec("exec sleep 30", { runId: "run-1" })),
		shells.run(spec("sleep 0.3; echo 完", { runId: "run-1" })),
		shells.run(spec("sleep 4; echo 别的运行", { runId: "run-2" })),
	]);
	assert.match(late.text, /^用户插话，命令已转到后台/);
	assert.match(done.text, /^退出码 0[\s\S]*完$/);
	assert.match(other.text, /^退出码 0[\s\S]*别的运行$/, "别的运行不受影响");
	assert.ok(Date.now() - began < 6000);
	const id = /编号 ([\da-f]{8})/.exec(late.text)[1];
	const waited = Date.now();
	assert.match(
		await shells.control(session, { action: "wait", id, timeout: 60, runId: "run-1" }),
		/^用户插话，先不等了，命令还在运行/,
	);
	assert.ok(Date.now() - waited < 4500);
});

test("等待后台命令：到时、取消只结束等待；跑完而模型没看到的结果交出去之前一直留着", { skip: !posix }, async (t) => {
	const { root, shells, session, spec } = await fixture(t);
	// 命令等到文件出现才结束，不靠时间错开。
	const until = (name) => `while [ ! -e ${name} ]; do sleep 0.05; done`;
	const start = async (command, extra) => {
		const { text } = await shells.run(spec(command, { background: true, runId: "run-1", ...extra }));
		assert.doesNotMatch(text, /自动/, "不会自动接着做的会话不能让模型提前结束");
		return /编号 ([\da-f]{8})/.exec(text)[1];
	};
	const [seen, unseen, stopped, foreign] = await Promise.all([
		start(`${until("go")}; echo 看到了`),
		start(`${until("go")}; echo 没看到; exit 3`),
		start("exec sleep 30"),
		start(until("go"), { runId: undefined }),
	]);
	assert.match(
		await shells.control(session, { action: "wait", id: stopped, timeout: 1 }),
		/^等了 1 秒还没结束，命令还在运行/,
	);
	const controller = new AbortController();
	const cancelled = shells.control(session, { action: "wait", id: stopped, timeout: 60 }, controller.signal);
	controller.abort();
	await assert.rejects(cancelled, { name: "AbortError" });
	assert.equal(shells.running(), 4, "取消等待不停止命令");
	assert.equal(shells.hasNews(session), false);
	await writeFile(join(root, "go"), "");
	assert.match(await shells.control(session, { action: "wait", id: seen, timeout: 10 }), /^退出码 0[\s\S]*看到了/);
	await shells.control(session, { action: "wait", id: foreign, timeout: 10 });
	await shells.stop(session, stopped);
	for (let index = 0; index < 30 && !shells.hasNews(session); index++) await delay(100);
	const news = shells.news(session);
	assert.deepEqual(
		news.map(({ id }) => id),
		[unseen],
		"看到过的、用户停止的、子代理的都不算",
	);
	assert.match(news[0].text, /^退出码 3[\s\S]*没看到$/);
	assert.equal(shells.hasNews(session), true, "提交失败时下次还能带上");
	shells.tell([unseen]);
	assert.equal(shells.hasNews(session), false);
	assert.deepEqual(shells.news(session), []);
	// 带着结果的那一轮没成功：下一条消息再带上，但不为它自动开一轮。
	shells.recall([unseen]);
	assert.equal(shells.hasNews(session), false);
	assert.equal(shells.news(session).length, 1);
	// 之后又跑了很多条：没交出去的结果不随旧记录清掉。
	for (let index = 0; index < 8; index++) await Promise.all(Array.from({ length: 5 }, () => shells.run(spec("true"))));
	assert.equal(shells.news(session).length, 1);
	assert.equal(shells.rows().length <= 32, true, "旧记录照常清理");
});

test("命令留下后台进程时前台在主进程退出后返回", { skip: !posix }, async (t) => {
	const { shells, spec } = await fixture(t);
	const started = Date.now();
	const result = await shells.run(spec("sleep 30 & echo 主进程结束"));
	assert.match(result.text, /^退出码 0/);
	assert.ok(Date.now() - started < 5000);
});

test("退出应用时同步结束后台命令，忽略 SIGTERM 的进程也会结束", { skip: !posix }, async (t) => {
	const { root, shells, spec } = await fixture(t);
	const pidFile = join(root, "trap.pid");
	await shells.run(spec(`sh -c 'trap "" TERM; echo $$ > ${pidFile}; while :; do sleep 1; done'`, { background: true }));
	const pid = Number(await readFile(pidFile, "utf8"));
	const started = Date.now();
	shells.closeAll();
	// closeAll 返回前已发出 SIGKILL，不依赖之后的定时器。
	assert.ok(Date.now() - started < 1000);
	for (let index = 0; index < 10 && alive(pid); index++) await delay(100);
	assert.equal(alive(pid), false);
});

test("启动时清理上次运行留下的命令日志，新命令照常记录", { skip: !posix }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-shell-stale-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const stale = join(root, "profile", "command-output", randomUUID());
	await mkdir(stale, { recursive: true });
	await writeFile(join(stale, "0a0b0c0d.log"), "上次运行的输出");
	const shells = createShellRunner({
		directory: join(root, "profile"),
		environment: { env: { ...process.env, SHELL: "/bin/sh" } },
	});
	const session = randomUUID();
	const result = await shells.run({
		session,
		workspace: { id: "w" },
		root,
		command: "echo 新输出",
		timeout: 10,
		background: false,
	});
	assert.match(result.text, /^退出码 0[\s\S]*新输出$/);
	await assert.rejects(readdir(stale), { code: "ENOENT" });
	const id = /编号 ([\da-f]{8})/.exec(result.text)[1];
	assert.match(await readFile(join(root, "profile", "command-output", session, `${id}.log`), "utf8"), /新输出/);
});

test("程序的命令写法：PowerShell 用 & 调用，WSL 换成 Linux 路径，单引号不会断开", () => {
	const windows = "C:\\Users\\O'Neil $x\\python.exe";
	assert.equal(programCommand("D:\\资料", windows, "win32"), "& 'C:\\Users\\O''Neil $x\\python.exe'");
	assert.equal(
		programCommand("\\\\wsl.localhost\\ubuntu\\home", windows, "win32"),
		"'/mnt/c/Users/O'\\''Neil $x/python.exe'",
	);
	assert.equal(programCommand("\\\\wsl.localhost\\ubuntu\\home", "\\\\server\\share\\python.exe", "win32"), undefined);
	assert.equal(
		programCommand("/Users/我", "/Users/我/Library/bin/python3", "darwin"),
		"'/Users/我/Library/bin/python3'",
	);
});
