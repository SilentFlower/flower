import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRunLog, redact } from "../workbench/run-log.mjs";

async function temporary(t) {
	const root = await mkdtemp(join(tmpdir(), "flower-run-log-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	return root;
}

const lines = async (path) =>
	(await readFile(path, "utf8"))
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));

test("每行一个 JSON：时间、进程与类别在前，只保留白名单字段，字符串脱敏并截断", async (t) => {
	const root = await temporary(t);
	const directory = join(root, "logs");
	const log = createRunLog({ directory, now: () => Date.parse("2026-12-07T08:00:00.000Z"), home: "/home/flower" });
	log.write({
		category: "model-retry",
		purpose: "chat",
		host: "api.example.com",
		status: 503,
		attempt: 1,
		delayMs: 1000,
		durationMs: Number.POSITIVE_INFINITY,
		prompt: "对话正文不应记录",
		apiKey: "sk-should-not-appear",
	});
	log.write({ process: "worker", category: "worker-error", message: `${"长".repeat(400)}` });
	await log.flush();
	const [first, second] = await lines(join(directory, "flower-desktop.log"));
	assert.deepEqual(first, {
		t: "2026-12-07T08:00:00.000Z",
		p: "main",
		c: "model-retry",
		purpose: "chat",
		host: "api.example.com",
		status: 503,
		attempt: 1,
		delayMs: 1000,
	});
	assert.equal(second.p, "worker");
	assert.equal(second.message, "长".repeat(300));
	assert.deepEqual(await log.files(), [join(directory, "flower-desktop.log")]);
});

test("脱敏：网址只留主机，令牌、密钥、口令与长串替换，用户主目录换成 ~", () => {
	assert.equal(
		redact("请求 https://api.example.com:8443/v1/chat?key=abc#x 失败", "/home/flower"),
		"请求 https://api.example.com:8443 失败",
	);
	assert.equal(redact("ws://10.0.0.2/socket/path"), "ws://10.0.0.2");
	assert.equal(redact("手动（http://127.0.0.1:7890）。下一句"), "手动（http://127.0.0.1:7890）。下一句");
	assert.equal(redact("地址 https://a.example/路径/文件，失败"), "地址 https://a.example，失败");
	assert.equal(redact("Authorization: Bearer abc.def-123"), "Authorization: Bearer [redacted]");
	assert.equal(redact("key sk-proj-ABCDEFGH1234 used"), "key [redacted] used");
	assert.equal(redact("eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl"), "[redacted]");
	assert.equal(redact('{"api_key":"plain-value","password=hunter2"}'), '{"api_key":"[redacted]","password=[redacted]"}');
	assert.equal(redact("access_token=abc&refresh_token: def"), "access_token=[redacted]&refresh_token: [redacted]");
	assert.equal(redact(`hash ${"a1".repeat(20)} end`), "hash [redacted] end");
	assert.equal(redact("打开 /home/flower/项目/a.txt 失败", "/home/flower"), "打开 ~/项目/a.txt 失败");
	assert.equal(redact("C:/Users/花/x 与 C:\\Users\\花\\y", "C:\\Users\\花"), "~/x 与 ~\\y");
	assert.equal(redact("net::ERR_CONNECTION_RESET"), "net::ERR_CONNECTION_RESET");
});

test("当前文件超过上限时按时间改名归档，单个文件不超过上限", async (t) => {
	const root = await temporary(t);
	let time = Date.parse("2026-12-07T08:00:00.000Z");
	const log = createRunLog({ directory: root, maxBytes: 300, now: () => time++ });
	for (let index = 0; index < 12; index++) log.write({ category: "model-attempt", attempt: index, host: "a.example" });
	await log.flush();
	const files = await log.files();
	assert(files.length >= 3, files.join());
	assert.equal(files.at(-1), join(root, "flower-desktop.log"));
	assert.match(files[0], /flower-desktop-20261207-080000-\d{3}\.log$/);
	for (const file of files) assert((await stat(file)).size <= 300, file);
	const attempts = [];
	for (const file of files) for (const line of await lines(file)) attempts.push(line.attempt);
	assert.deepEqual(attempts, [...Array(12).keys()]);
});

test("启动时清理 7 天前的日志文件，其他文件不动", async (t) => {
	const root = await temporary(t);
	const now = Date.parse("2026-12-07T08:00:00.000Z");
	const day = 24 * 60 * 60 * 1000;
	const old = join(root, "flower-desktop-20261129-080000-000.log");
	const recent = join(root, "flower-desktop-20261205-080000-000.log");
	const other = join(root, "notes.log");
	for (const file of [old, recent, other]) await writeFile(file, "{}\n");
	await utimes(old, new Date(now - 8 * day), new Date(now - 8 * day));
	await utimes(recent, new Date(now - 2 * day), new Date(now - 2 * day));
	await utimes(other, new Date(now - 30 * day), new Date(now - 30 * day));
	const log = createRunLog({ directory: root, now: () => now });
	log.write({ category: "app-start", version: "0.1.11" });
	await log.flush();
	assert.deepEqual((await readdir(root)).sort(), [
		"flower-desktop-20261205-080000-000.log",
		"flower-desktop.log",
		"notes.log",
	]);
});

test("日志目录不可写时写入静默失败，不抛错", async (t) => {
	const root = await temporary(t);
	await writeFile(join(root, "file"), "");
	const log = createRunLog({ directory: join(root, "file", "logs") });
	log.write({ category: "app-start" });
	await log.flush();
	assert.deepEqual(await log.files(), []);
});
