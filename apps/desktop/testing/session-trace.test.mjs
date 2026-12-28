import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseTrace } from "../workbench/diagnostic-timeline.mjs";
import { redact } from "../workbench/run-log.mjs";
import { createSessionTrace } from "../workbench/session-trace.mjs";

const first = "11111111-1111-4111-8111-111111111111";
const second = "22222222-2222-4222-8222-222222222222";

test("调用记录：配置没变不重复写，按请求归到当时的配置；字段走白名单；分叉只带保留的轮次；删除后不再写", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "flower-trace-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const trace = createSessionTrace({ directory, home: "/home/me" });
	const setup = { version: "1", model: "a", mode: "auto", tools: ["x"], skills: [] };
	trace.setup(first, setup);
	trace.setup(first, { ...setup });
	trace.add(first, {
		category: "model-attempt",
		request: "r1",
		stop: "stop",
		input: "不该记的原文",
		message: "/home/me/x 出错",
	});
	trace.setup(first, { ...setup, mode: "read" });
	trace.add(first, { category: "model-failed", request: "r2", kind: "auth" });
	await trace.flush();
	const path = (id) => join(directory, "trace", `${id}.jsonl`);
	const text = await readFile(path(first), "utf8");
	assert.equal(text.trim().split("\n").length, 4);
	assert.doesNotMatch(text, /不该记的原文|\/home\/me/);
	const found = parseTrace(text);
	assert.deepEqual([found.get("r1").setup.mode, found.get("r2").setup.mode], ["auto", "read"]);
	assert.equal(found.get("r1").calls[0].stop, "stop");

	await trace.copy(first, second, ["r1"]);
	assert.deepEqual([...parseTrace(await readFile(path(second), "utf8")).keys()], ["r1"]);
	await trace.copy("33333333-3333-4333-8333-333333333333", "44444444-4444-4444-8444-444444444444", ["r1"]);

	trace.add(first, { category: "model-attempt", request: "r3" });
	await trace.remove([first]);
	trace.add(first, { category: "model-attempt", request: "r4" });
	trace.setup(first, setup);
	trace.add("../越界", { category: "model-attempt" });
	await trace.flush();
	assert.deepEqual(await readdir(join(directory, "trace")), [`${second}.jsonl`]);
});

test("对话用的脱敏：网址留路径、去掉账号与参数，附件编号留着；日志仍只留主机", () => {
	const asset = `asset:${"a1".repeat(32)}`;
	const text = `https://u:p@h.example/docs/a.md?key=1#x 与 ${asset} 与 ${"f".repeat(40)}`;
	assert.equal(redact(text, undefined, { links: true }), `https://h.example/docs/a.md?… 与 ${asset} 与 [redacted]`);
	assert.equal(redact(text), "https://h.example 与 asset:[redacted] 与 [redacted]");
	assert.equal(redact(`{"session":"${first}"}`), `{"session":"${first}"}`, "对话编号不当成密钥");
});
