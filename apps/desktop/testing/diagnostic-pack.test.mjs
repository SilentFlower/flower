import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import JSZip from "jszip";
import { openDiagnostics } from "../scripts/open-diagnostics.mjs";
import { importAttachmentText } from "../workbench/attachment-assets.mjs";
import { cleanSnapshot, createCleaner, packContents, preparePack, zipPack } from "../workbench/diagnostic-pack.mjs";
import { createDiagnosticPacks } from "../workbench/diagnostic-packs.mjs";
import { sessionTimeline } from "../workbench/diagnostic-timeline.mjs";

const main = "11111111-1111-4111-8111-111111111111";
const child = "22222222-2222-4222-8222-222222222222";
const at = Date.parse("2026-12-28T10:00:00Z");
const png = Buffer.alloc(3000, 7).toString("base64");

/** 一条带附件、图片、记忆与子代理的对话，处处埋了要去掉的内容。 */
async function fixture(t) {
	const root = await mkdtemp(join(tmpdir(), "flower-pack-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const directory = join(root, "sessions");
	await mkdir(join(directory, "trace"), { recursive: true });
	const ref = await importAttachmentText(directory, main, "合同原文-哨兵一", "合同.txt");
	const user = (requestId, ...content) => ({ role: "user", content, flowerRequestId: requestId, timestamp: at });
	const text = (value) => ({ type: "text", text: value });
	const snapshot = {
		version: 1,
		requests: [
			{
				requestId: "r1",
				status: "succeeded",
				input: "看看这份合同",
				text: "",
				toolResults: [],
				attachments: [ref, { id: "file:报表/数据.csv", name: "数据.csv" }],
				userMessageIndex: 0,
				startedAt: at,
				endedAt: at + 9000,
				steps: [{ toolCallId: "t1", toolName: "run_command", startedAt: at, endedAt: at + 10 }],
				steers: [{ steerId: "s", input: "还有这份", attachments: [ref], at, textOffset: 0 }],
			},
		],
		messages: [
			user(
				"r1",
				text("看看这份合同"),
				text(`对话附件：合同.txt；文件工具使用引用 ${ref.id.replace("asset:", "attachment:")}。`),
				text("合同原文-哨兵一"),
			),
			{
				role: "assistant",
				model: "local",
				stopReason: "toolUse",
				content: [
					{ type: "thinking", thinking: "想一想", thinkingSignature: "abcdEFGH".repeat(20) },
					{
						type: "toolCall",
						id: "t1",
						name: "run_command",
						arguments: {
							command: "curl -H 'X-Team: team-secret-value' https://u:p@api.example.com/v1/items?key=abc123456",
							password: "hunter2",
							key: "Enter",
						},
					},
				],
			},
			{
				role: "toolResult",
				toolCallId: "t1",
				toolName: "run_command",
				isError: false,
				content: [
					text(
						"C:\\Users\\张三\\notes 与 C:/Users/张三/x 与 /mnt/c/Users/张三/y 与 /home/lisi/z，Key 是 model-key-do-not-leak，--token abcdef",
					),
					{ type: "image", data: png, mimeType: "image/png" },
				],
			},
			{ role: "user", content: [text("还有这份"), text("合同原文-哨兵二")] },
			{ role: "assistant", model: "local", stopReason: "stop", content: [text("我去查一下日志。")] },
		],
		desktopMessages: {
			r1: {
				input: "看看这份合同",
				memoryUsed: {
					entries: [{ entry: "g1", text: "记忆原文-哨兵三" }],
					conversations: [{ conversation: "x", title: "别的对话-哨兵四" }],
				},
			},
		},
	};
	await writeFile(join(directory, `${main}.json`), JSON.stringify(snapshot));
	await writeFile(
		join(directory, `${child}.json`),
		JSON.stringify({
			requests: [
				{ requestId: "c1", status: "failed", input: "子任务", text: "", toolResults: [], failure: { message: "模型出错" } },
			],
			messages: [],
		}),
	);
	await writeFile(
		join(directory, "trace", `${main}.jsonl`),
		`${JSON.stringify({ t: "2026-12-28T10:00:00Z", c: "model-attempt", request: "r1", purpose: "chat", stop: "stop" })}\n`,
	);
	const log = join(root, "flower-desktop.log");
	await writeFile(log, `{"c":"app-start"}\n{"c":"model-failed","session":"${main}","request":"r1"}\n`);
	const job = {
		directory,
		sessions: [
			{ id: main, relation: "对话", title: "合同核对" },
			{ id: child, relation: "子代理", title: "调研" },
		],
		text: "Flower Desktop 诊断信息",
		logs: [log],
		note: "说到一半停了，Key 是 model-key-do-not-leak",
		secrets: ["model-key-do-not-leak", "team-secret-value", "abc"],
		home: "C:\\Users\\张三",
		product: "Flower Desktop",
		version: "0.1.31",
	};
	return { root, job, snapshot, ref };
}
/** 文件夹里全部文件的文字。@returns {Promise<Record<string, string>>} 路径 → 内容 */
async function contents(folder, prefix = "") {
	const found = {};
	for (const entry of await readdir(join(folder, prefix), { withFileTypes: true })) {
		const name = prefix ? `${prefix}/${entry.name}` : entry.name;
		if (entry.isDirectory()) Object.assign(found, await contents(folder, name));
		else found[name] = await readFile(join(folder, name), "utf8");
	}
	return found;
}
const leaks = /do-not-leak|team-secret-value|hunter2|张三|lisi|u:p@|abc123456|--token abcdef|abcdEFGHabcd|哨兵/;

test("默认的诊断包：密钥、主目录、附件正文、记忆与图片都不在里面，对话仍是可读的 JSON，可疑处写在说明最前面", async (t) => {
	const { root, job, ref } = await fixture(t);
	const folder = join(root, "包");
	const { files, omitted } = await preparePack({ ...job, folder });
	const all = await contents(folder);
	assert.deepEqual(Object.keys(all).sort(), files.map(({ name }) => name).sort());
	assert.deepEqual(
		Object.keys(all).sort(),
		[
			"对话/01-对话.json",
			"对话/01-对话.调用.jsonl",
			"对话/02-子代理.json",
			"日志/flower-desktop.log",
			"日志/所选对话.log",
			"清单.json",
			"诊断信息.txt",
			"说明.md",
		].sort(),
	);
	for (const [name, text] of Object.entries(all)) assert.doesNotMatch(text, leaks, name);
	assert.deepEqual(omitted, []);
	const saved = JSON.parse(all["对话/01-对话.json"]);
	const [question, reply, result, steer] = saved.messages;
	assert.deepEqual(question.content[0].text, "看看这份合同");
	assert.match(question.content[1].text, new RegExp(ref.id.slice(6)), "附件编号留着，对得上是哪份");
	assert.equal(question.content[2].text, "〔附件内容 8 字，没有带上〕");
	assert.equal(steer.content[1].text, "〔附件内容 8 字，没有带上〕");
	assert.match(reply.content[1].arguments.command, /https:\/\/api\.example\.com\/v1\/items\?…/, "看得出读的是哪个网址");
	assert.deepEqual([reply.content[1].arguments.password, reply.content[1].arguments.key], ["[redacted]", "Enter"]);
	assert.match(result.content[0].text, /^~\\notes 与 ~\/x 与 ~\/y 与 ~\/z/);
	assert.match(result.content[1].text, /^〔图片，image\/png，3 KB，没有带上〕$/);
	assert.deepEqual(saved.desktopMessages.r1.memoryUsed, { entries: [{ entry: "g1" }], conversations: 1 });
	assert.match(
		all["说明.md"],
		/## 可疑处\n\n- 第 1 轮：模型说完接下来要做的事就停了[\s\S]*- 02-子代理 第 1 轮：失败：模型出错/,
	);
	assert.match(all["说明.md"], /合同\.txt（1 KB）：没有勾选，没有带上[\s\S]*数据\.csv：工作区里的文件，没有带上/);
	assert.equal(all["日志/所选对话.log"].trim().split("\n").length, 1);
	const { attachments, turns } = await packContents(job);
	assert.equal(turns, 1);
	assert.deepEqual(
		attachments.map(({ name, size }) => [name, size !== undefined]),
		[
			["合同.txt", true],
			["数据.csv", false],
		],
	);
});

test("勾选附件：副本与图片另存成文件；压缩后能展开，删掉的文件不会出现，开发者看到同样的可疑处", async (t) => {
	const { root, job } = await fixture(t);
	const folder = join(root, "包");
	const { files } = await preparePack({ ...job, folder, attachments: true });
	const names = files.map(({ name }) => name).filter((name) => name.startsWith("附件/"));
	assert.equal(names.length, 2);
	const [copy, picture] = [names.find((name) => name.endsWith("合同.txt")), names.find((name) => name.endsWith(".png"))];
	assert.equal(await readFile(join(folder, copy), "utf8"), "合同原文-哨兵一");
	assert.equal((await readFile(join(folder, picture))).length, 3000);
	await rm(join(folder, copy));
	const target = join(root, "诊断.zip");
	assert.equal((await zipPack({ folder, target, temporary: `${target}.tmp` })).size > 0, true);
	assert.deepEqual(
		(await readdir(root)).filter((name) => name.endsWith(".tmp")),
		[],
	);
	const opened = join(root, "展开");
	const { manifest, findings } = await openDiagnostics(target, opened);
	assert.equal(manifest.note, "说到一半停了，Key 是 [redacted]");
	assert.match(findings[0], /01-对话\.json 第 1 轮：模型说完接下来要做的事就停了/);
	assert.match(await readFile(join(opened, "时间线.md"), "utf8"), /→ 工具 run_command[\s\S]*← run_command 的结果/);
	await assert.rejects(readFile(join(opened, copy)), { code: "ENOENT" });
	await assert.rejects(openDiagnostics(target, opened), { code: "EEXIST" });

	const bad = new JSZip();
	bad.file("清单.json", "{}");
	bad.file("数据:流.txt", "x");
	await writeFile(join(root, "坏.zip"), await bad.generateAsync({ type: "nodebuffer" }));
	await assert.rejects(openDiagnostics(join(root, "坏.zip"), join(root, "坏")), /越出目录/);
});

test("超过上限时先缩短段落、再去掉旧消息与旧日志，并写明；读不出的对话不影响其余；不带对话时只有日志与配置", async (t) => {
	const { root, job, snapshot } = await fixture(t);
	snapshot.messages[2].content[0].text = "长".repeat(50_000);
	await writeFile(join(job.directory, `${main}.json`), JSON.stringify(snapshot));
	await writeFile(join(job.directory, `${child}.json`), "{坏了");
	const old = join(root, "flower-desktop-20261220-000000-000.log");
	await writeFile(old, "旧".repeat(500));
	const limits = { textSteps: [200_000, 1000], session: 20_000, logs: 400 };
	const { omitted } = await preparePack({ ...job, logs: [old, ...job.logs], folder: join(root, "包"), limits });
	assert.deepEqual(omitted, [
		"01-对话 的记录很大，超过 1000 字的段落只留了头尾",
		"子代理「调研」的记录读不出来（内容损坏）",
		"日志 flower-desktop-20261220-000000-000.log",
	]);
	const all = await contents(join(root, "包"));
	assert.match(JSON.parse(all["对话/01-对话.json"]).messages[2].content[0].text, /〔省略 49000 字〕/);
	assert.match(all["说明.md"], /## 省略了什么\n\n- 01-对话 的记录很大/);
	const bare = await preparePack({ ...job, sessions: [], folder: join(root, "空") });
	assert.deepEqual(
		bare.files.map(({ name }) => name).sort(),
		["日志/flower-desktop.log", "清单.json", "诊断信息.txt", "说明.md"].sort(),
	);
});

test("一次导出多条：选中的排在前面，附属记录写明属于哪条；可疑处都带编号；装不下时先省略附属的", async (t) => {
	const { root, job } = await fixture(t);
	const second = "33333333-3333-4333-8333-333333333333";
	await writeFile(
		join(job.directory, `${second}.json`),
		JSON.stringify({
			requests: [
				{ requestId: "s1", status: "failed", input: "第二件事", text: "", toolResults: [], failure: { message: "超时" } },
			],
			messages: [],
		}),
	);
	const [first, helper] = job.sessions;
	const sessions = [first, { id: second, relation: "对话", title: "另一件事" }, { ...helper, owner: 0 }];
	assert.equal((await packContents({ ...job, sessions })).turns, 2, "两条选中的对话的轮数加在一起");
	const folder = join(root, "包");
	await preparePack({ ...job, sessions, folder });
	const all = await contents(folder);
	assert.deepEqual(
		JSON.parse(all["清单.json"]).sessions.map(({ file, owner }) => [file, owner]),
		[
			["对话/01-对话.json", undefined],
			["对话/02-对话.json", undefined],
			["对话/03-子代理.json", "01-对话"],
		],
	);
	const readme = all["说明.md"];
	assert.match(readme, /- 01-对话 第 1 轮：[\s\S]*- 02-对话 第 1 轮：失败：超时[\s\S]*- 03-子代理 第 1 轮：失败/);
	assert.match(readme, /## 时间线：02-对话「另一件事」[\s\S]*## 时间线：子代理「调研」（属于 01-对话）/);
	const target = join(root, "诊断.zip");
	await zipPack({ folder, target, temporary: `${target}.tmp` });
	const opened = join(root, "展开");
	await openDiagnostics(target, opened);
	assert.match(await readFile(join(opened, "时间线.md"), "utf8"), /## 子代理「调研」（03-子代理\.json，属于 01-对话）/);

	const size = (name) => Buffer.byteLength(all[name]);
	const limits = { sessions: size("对话/01-对话.json") + size("对话/02-对话.json") };
	const { omitted } = await preparePack({ ...job, sessions, folder: join(root, "小包"), limits });
	assert.deepEqual(omitted.length, 1);
	assert.match(omitted[0], /^03-子代理「调研」：全部对话超过/);
});

test("脱敏：太短的密钥不替换，网址里编码过的密钥也认得", () => {
	const clean = createCleaner({ secrets: ["a b/c=123", "abc"], home: "/root" });
	assert.equal(
		clean("abc 在 /root/x，https://h.example/a%20b%2Fc%3D123/z"),
		"abc 在 ~/x，https://h.example/[redacted]/z",
	);
});

test("请求头、Cookie 与带空格的口令：问题描述、对话、日志与调用记录里都去掉，方式名留着、JSON 不坏", async (t) => {
	const { root, job, snapshot } = await fixture(t);
	const samples = [
		"Authorization: Basic dXNlcjpwYXNz",
		"Authorization: Bearer abc.def-ghi",
		"Cookie: sid=cookie-one; theme=cookie-two",
		'Cookie: theme="dark"; sessionid=cookie-three',
		"curl -H 'Cookie: theme=\"dark\"; sid=cookie-four' https://a.example/x",
		JSON.stringify({
			body: JSON.stringify({ cookie: 'a="b"; sid=cookie-five', "set-cookie": ["x=cookie-six", "y=cookie-seven"] }),
		}),
		'Authorization: Digest username="digest-user", nonce="digest-nonce"',
		'deploy --password "two words" --user admin:pa55',
		'run --token \\"three words\\" -u "admin:pa55 more"',
		'DB_PASSWORD="four words" password: \'five "six" words\' token=token-demo-123 secret=',
		'{"authorization":"Basic dXNlcjpwYXNz"}',
		"改用 Basic 方式鉴权",
	].join("\n");
	snapshot.messages[2].content[0].text = samples;
	await writeFile(join(job.directory, `${main}.json`), JSON.stringify(snapshot));
	const row = `${JSON.stringify({ t: "2026-12-28T10:00:00Z", c: "model-failed", request: "r1", session: main, message: samples })}\n`;
	await writeFile(join(job.directory, "trace", `${main}.jsonl`), row);
	await writeFile(job.logs[0], row);
	const folder = join(root, "包");
	// 「Bearer 令牌」拆出来的方式名会混在密钥里：不能拿它替换，否则令牌反而认不出来。
	await preparePack({ ...job, note: samples, secrets: ["Bearer", "Basic", ...job.secrets], folder });
	const all = await contents(folder);
	for (const [name, text] of Object.entries(all))
		assert.doesNotMatch(
			text,
			/dXNlcjpwYXNz|abc\.def|cookie-(?:one|two|three|four|five|six|seven)|digest-|words|pa55|token-demo/,
			name,
		);
	for (const name of ["对话/01-对话.调用.jsonl", "日志/flower-desktop.log"])
		assert.match(JSON.parse(all[name].trim()).message, /Basic \[redacted\][\s\S]*改用 Basic 方式鉴权/);
	assert.match(JSON.parse(all["对话/01-对话.json"]).messages[2].content[0].text, /改用 Basic 方式鉴权$/);
});

test("记忆工具的结果不带上：成功的消息、没完成的请求与留给模型的回执三处都换成说明，操作类型留着", () => {
	const secret = "别的对话里的原话-哨兵";
	const cleaned = cleanSnapshot(
		{
			requests: [
				{ requestId: "r1", status: "succeeded", input: "问", userMessageIndex: 0, toolResults: [] },
				{
					requestId: "r2",
					status: "failed",
					input: "再问",
					text: "",
					toolResults: [
						{ toolCallId: "m2", toolName: "memory", isError: false, text: [secret] },
						{ toolCallId: "t2", toolName: "read_file", isError: false, text: ["文件内容"] },
					],
				},
			],
			messages: [
				{ role: "user", content: "问", flowerRequestId: "r1" },
				{
					role: "assistant",
					stopReason: "toolUse",
					content: [{ type: "toolCall", id: "m1", name: "memory", arguments: { action: "read_conversation", id: "x" } }],
				},
				{
					role: "toolResult",
					toolCallId: "m1",
					toolName: "memory",
					content: [{ type: "text", text: secret }],
					details: { conversation: { title: secret } },
				},
				{
					role: "flowerToolReceipt",
					requestId: "r2",
					content: `memory (m2) 已完成\n${secret}\n\nread_file (t2) 已完成\n文件内容`,
				},
			],
		},
		{ clean: createCleaner({}), limit: 1000, attachments: false, image: () => "" },
	);
	const saved = JSON.stringify(cleaned);
	assert.doesNotMatch(saved, /哨兵/);
	assert.match(saved, /read_conversation/);
	assert.equal(saved.match(/记忆工具的结果，\d+ 字，没有带上/g).length, 2);
	assert.equal(cleaned.requests[1].toolResults[1].text[0], "文件内容");
});

test("对话太大去掉旧消息时按轮次断开：留下的回答仍配原来的提问，去掉的写明；只剩一轮时留下提问与后半段", async (t) => {
	const { root, job } = await fixture(t);
	const size = 3000;
	const rounds = 6;
	const reply = (id, stopReason) => ({
		role: "assistant",
		stopReason,
		content: [{ type: "text", text: `${id}的回答${"长".repeat(size)}` }],
	});
	const write = (snapshot) => writeFile(join(job.directory, `${main}.json`), JSON.stringify(snapshot));
	await write({
		requests: Array.from({ length: rounds }, (_, index) => ({
			requestId: `r${index}`,
			status: "succeeded",
			input: `提问${index}`,
			text: "",
			userMessageIndex: index * 3,
		})),
		messages: Array.from({ length: rounds }, (_, index) => [
			{ role: "user", content: `提问${index}`, flowerRequestId: `r${index}` },
			reply(`第${index}轮`, "toolUse"),
			reply(`第${index}轮`, "stop"),
		]).flat(),
	});
	const limits = { textSteps: [200_000], session: 40_000 };
	const only = { ...job, sessions: job.sessions.slice(0, 1), limits };
	const { omitted } = await preparePack({ ...only, folder: join(root, "多轮") });
	assert.deepEqual(omitted, [
		"01-对话 的记录仍然太大，去掉了最早的 9 条消息",
		"01-对话 的记录仍然太大，去掉了最早的 6 条消息",
	]);
	const saved = JSON.parse(await readFile(join(root, "多轮", "对话", "01-对话.json"), "utf8"));
	const lines = sessionTimeline({ snapshot: saved }).lines.join("\n").split("### ").slice(1);
	assert.equal(lines.length, rounds);
	for (const [index, section] of lines.entries())
		if (index < 5) assert.match(section, /因为记录太大没有带上/);
		else assert.match(section, /提问5[\s\S]*第5轮的回答/);

	await write({
		requests: [{ requestId: "r0", status: "succeeded", input: "提问", text: "", userMessageIndex: 0 }],
		messages: [
			{ role: "user", content: "提问", flowerRequestId: "r0" },
			...Array.from({ length: 8 }, (_, index) => reply(`第${index}步`, index === 7 ? "stop" : "toolUse")),
		],
	});
	await preparePack({ ...only, folder: join(root, "一轮") });
	const single = JSON.parse(await readFile(join(root, "一轮", "对话", "01-对话.json"), "utf8"));
	const text = sessionTimeline({ snapshot: single }).lines.join("\n");
	assert.match(text, /提问[\s\S]*前面的消息因为记录太大没有带上[\s\S]*第7步的回答/);
	assert.doesNotMatch(text, /第0步/);
});

test("取消、重来与退出：收集途中作废的不再往下走，写了一半的等子进程退出后清掉，压缩的临时文件不留", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-packs-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const directory = join(root, "diagnostics");
	const children = [];
	/** 子进程替身：收到活先写一个文件；被结束时再写一次才退出，模拟还没停稳。 */
	const fork = () => {
		const child = new EventEmitter();
		child.started = new Promise((resolve) => child.once("started", resolve));
		let task;
		child.postMessage = async ({ method, args }) => {
			task = { method, args };
			if (method === "prepare") await mkdir(args.folder, { recursive: true });
			await writeFile(method === "prepare" ? join(args.folder, "说明.md") : args.temporary, "对话内容");
			child.emit("started");
		};
		child.kill = () =>
			setTimeout(async () => {
				if (task.method === "zip") await writeFile(task.args.temporary, "又写了一段").catch(() => {});
				child.emit("exit");
			}, 20);
		child.finish = (result = {}) => child.emit("message", { result });
		children.push(child);
		return child;
	};
	const packs = createDiagnosticPacks({ directory, fork });
	const next = async (count) => {
		while (children.length < count) await new Promise((resolve) => setTimeout(resolve, 5));
		const child = children[count - 1];
		await child.started;
		return child;
	};
	const gone = (path) => assert.rejects(access(path), { code: "ENOENT" });

	// 还在收集数据就关了弹窗：不再开子进程。
	let release;
	const early = packs.prepare(() => new Promise((resolve) => (release = resolve)));
	early.catch(() => {});
	while (!release) await new Promise((resolve) => setTimeout(resolve, 5));
	await packs.discard();
	release({});
	await assert.rejects(early, /已停止/);
	assert.equal(children.length, 0);

	// 整理途中取消：等子进程退出后清掉写了一半的。
	const half = packs.prepare(async () => ({}));
	half.catch(() => {});
	await next(1);
	await packs.discard();
	await assert.rejects(half, /已停止/);
	await gone(directory);

	// 准备好之后压缩途中取消：临时文件与文件夹都不留。
	const ready = packs.prepare(async () => ({}));
	(await next(2)).finish({ files: [], omitted: [] });
	const { id } = await ready;
	const target = join(root, "诊断.zip");
	const saving = packs.save(id, target);
	saving.catch(() => {});
	await next(3);
	// 应用退出只等 close()，不等保存那边报错：这时就该都清掉了。
	await packs.close();
	assert.deepEqual(await readdir(root), []);
	await assert.rejects(saving, /已停止/);
	while (packs.close()) await new Promise((resolve) => setTimeout(resolve, 5));

	// 刚取消就退出：取消的清理还没做完，退出时也等它。
	const again = packs.prepare(async () => ({}));
	again.catch(() => {});
	await next(4);
	void packs.discard();
	await packs.close();
	assert.deepEqual(await readdir(root), []);
	await assert.rejects(again, /已停止/);
	assert.equal(packs.close(), undefined, "没有要收尾的不拖住退出");
});
