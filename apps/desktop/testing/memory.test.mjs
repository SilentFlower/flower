import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createMemory, looksSensitive, redact } from "../workbench/memory.mjs";

const workspace = "a".repeat(64);
const other = "b".repeat(64);

async function store(start = 1000) {
	const directory = await mkdtemp(join(tmpdir(), "flower-memory-"));
	test.after(() => rm(directory, { recursive: true, force: true }));
	let clock = start;
	const now = () => clock;
	const memory = createMemory(directory, { now });
	await memory.load();
	return {
		directory,
		memory,
		tick: (ms = 1) => (clock += ms),
		reopen: (options) => createMemory(directory, { now, ...options }),
	};
}

const through = (requestId, endedAt) => ({ requestId, endedAt });

test("首次加载缺省开启并落盘起点，重启后起点不变", async () => {
	const { directory, memory, tick, reopen } = await store(5000);
	assert.deepEqual(memory.settings(), {
		enabled: true,
		since: 5000,
		model: undefined,
		autoLearn: true,
		clearedAt: 0,
		stats: { calls: 0, tokens: 0 },
	});
	const saved = JSON.parse(await readFile(join(directory, "memory.json"), "utf8"));
	assert.equal(saved.since, 5000);
	tick(100);
	const again = reopen();
	await again.load();
	assert.equal(again.settings().since, 5000);
});

test("关掉后视图只有开关，重新打开把起点改为现在", async () => {
	const { memory, tick } = await store();
	await memory.savePreference({ scope: "global", text: "结论写在开头" });
	await memory.setEnabled(false);
	assert.deepEqual(memory.view(), { enabled: false });
	assert.equal(memory.applied(workspace), undefined);
	tick(50);
	await memory.setEnabled(true);
	assert.equal(memory.settings().since, 1050);
	assert.deepEqual(memory.view().global, [{ entry: "g1", text: "结论写在开头" }]);
});

test("偏好分范围编号，重复不新增，编号删除后不复用", async () => {
	const { memory, reopen } = await store();
	const first = await memory.savePreference({ scope: "workspace", workspaceId: workspace, text: "金额用万元" });
	assert.deepEqual(first, { entry: "w1", scope: "workspace", text: "金额用万元", left: 1195 });
	const again = await memory.savePreference({ scope: "workspace", workspaceId: workspace, text: " 金额用万元 " });
	assert.equal(again.existing, true);
	assert.equal(again.entry, "w1");
	await memory.savePreference({ scope: "global", text: "回答用中文" });
	await memory.deletePreference({ scope: "workspace", workspaceId: workspace, entry: "w1" });
	const next = await memory.savePreference({ scope: "workspace", workspaceId: workspace, text: "日期写全" });
	assert.equal(next.entry, "w2");
	const reloaded = reopen();
	await reloaded.load();
	assert.deepEqual(reloaded.view(), {
		enabled: true,
		profile: { name: "", role: "", about: "" },
		global: [{ entry: "g1", text: "回答用中文" }],
		workspaces: { [workspace]: [{ entry: "w2", text: "日期写全" }] },
	});
	assert.deepEqual(reloaded.applied(workspace), { profile: false, preferences: 2 });
	assert.deepEqual(reloaded.applied(other), { profile: false, preferences: 1 });
});

test("编辑偏好：改成同范围已有内容报错，条目不存在报错", async () => {
	const { memory } = await store();
	await memory.savePreference({ scope: "global", text: "甲" });
	await memory.savePreference({ scope: "global", text: "乙" });
	await assert.rejects(memory.savePreference({ scope: "global", entry: "g2", text: "甲" }), /已有相同的偏好/);
	await assert.rejects(memory.savePreference({ scope: "global", entry: "g9", text: "丙" }), /已不存在/);
	const edited = await memory.savePreference({ scope: "global", entry: "g2", text: "丙" });
	assert.equal(edited.entry, "g2");
	assert.deepEqual(
		memory.view().global.map(({ text }) => text),
		["甲", "丙"],
	);
});

test("每条 200 字、每个范围合计 1200 字、像凭据的内容都被拒", async () => {
	const { memory } = await store();
	await assert.rejects(memory.savePreference({ scope: "global", text: "  " }), /偏好不能为空/);
	await assert.rejects(memory.savePreference({ scope: "global", text: "字".repeat(201) }), /每条偏好最多 200 字/);
	for (let index = 0; index < 6; index++)
		await memory.savePreference({ scope: "global", text: `${index}${"字".repeat(199)}` });
	await assert.rejects(memory.savePreference({ scope: "global", text: "再多一条" }), /全局偏好合计最多 1200 字/);
	// 全局满了不影响工作区。
	await memory.savePreference({ scope: "workspace", workspaceId: workspace, text: "再多一条" });
	await assert.rejects(memory.savePreference({ scope: "global", text: "密码：hunter2" }), /像是密码、密钥或令牌/);
	await assert.rejects(
		memory.savePreference({ scope: "workspace", workspaceId: workspace, text: "用 sk-abcdefghijklmnop 调接口" }),
		/像是密码、密钥或令牌/,
	);
	await assert.rejects(memory.savePreference({ scope: "workspace", workspaceId: "x", text: "甲" }), /已授权的工作区/);
});

test("个人资料按字段限长，带入视图与上下文标记", async () => {
	const { memory } = await store();
	await assert.rejects(memory.saveProfile({ name: "名".repeat(21) }), /称呼最多 20 字/);
	await assert.rejects(memory.saveProfile({ role: "岗".repeat(41) }), /岗位最多 40 字/);
	await assert.rejects(memory.saveProfile({ about: "补".repeat(501) }), /补充说明最多 500 字/);
	assert.deepEqual(await memory.saveProfile({ name: " 小王 ", role: "财务" }), {
		name: "小王",
		role: "财务",
		about: "",
	});
	assert.deepEqual(memory.view().profile, { name: "小王", role: "财务", about: "" });
	assert.deepEqual(memory.applied(workspace), { profile: true, preferences: 0 });
});

test("整理模型可选可清，无效引用被拒", async () => {
	const { memory } = await store();
	await memory.setModel({ serviceId: "svc", modelId: "m1" });
	assert.deepEqual(memory.settings().model, { serviceId: "svc", modelId: "m1" });
	await memory.setModel(null);
	assert.equal(memory.settings().model, undefined);
	await assert.rejects(memory.setModel({ serviceId: "" }), /请选择模型库里的模型/);
});

test("摘要写回：关闭、清空、删除或更新晚于开始时间时丢弃", async () => {
	const { memory, tick } = await store();
	const record = { title: "整理报表", content: "做了报表", through: through("r1", 1000) };
	assert.equal(await memory.putSummary(workspace, "s1", record, 1000), true);
	tick(10);
	// 用户在生成期间删除了摘要：墓碑更新时间晚于开始时间。
	const started = 1005;
	assert.equal(await memory.deleteSummary(workspace, "s1"), true);
	assert.equal(await memory.putSummary(workspace, "s1", record, started), false);
	assert.deepEqual(await memory.summaries(workspace), []);
	const tomb = await memory.summary(workspace, "s1");
	assert.equal(tomb.content, "");
	assert.deepEqual(tomb.through, through("r1", 1000));
	tick(10);
	await memory.clear({ workspaceId: workspace });
	assert.equal(await memory.putSummary(workspace, "s2", record, 1015), false);
	assert.equal(memory.clearedAt(workspace), 1020);
	tick(10);
	assert.equal(await memory.putSummary(workspace, "s2", record, 1030), true);
	await memory.setEnabled(false);
	assert.equal(await memory.putSummary(workspace, "s3", record, 1030), false);
});

test("摘要打码、截到 2000 字；每个工作区超过 200 条时最旧的转成墓碑", async () => {
	const { memory, tick } = await store();
	await memory.putSummary(
		workspace,
		"secret",
		{ title: "t", content: `连接用 token=abc123 ${"长".repeat(2100)}`, through: through("r", 1) },
		1000,
	);
	const saved = await memory.summary(workspace, "secret");
	assert.match(saved.content, /^连接用 \[已打码\]/);
	assert.equal([...saved.content].length, 2000);
	for (let index = 0; index < 200; index++) {
		tick();
		await memory.putSummary(workspace, `s${index}`, { title: "t", content: "c", through: through("r", 1) }, 2000);
	}
	const live = await memory.summaries(workspace);
	assert.equal(live.length, 200);
	assert.equal(
		live.some(({ session }) => session === "secret"),
		false,
	);
	assert.equal((await memory.summary(workspace, "secret")).content, "");
});

test("全部清空删资料、偏好与摘要并把起点改为现在；删除会话连墓碑一起删", async () => {
	const { directory, memory, tick } = await store();
	await memory.saveProfile({ name: "小王" });
	await memory.savePreference({ scope: "global", text: "甲" });
	await memory.savePreference({ scope: "workspace", workspaceId: other, text: "乙" });
	await memory.putSummary(other, "s1", { title: "t", content: "c", through: through("r", 1) }, 1000);
	await memory.putSummary(workspace, "s2", { title: "t", content: "c", through: through("r", 1) }, 1000);
	await memory.deleteSummary(workspace, "s2");
	await memory.removeSessions(["s2"]);
	assert.equal(await memory.summary(workspace, "s2"), undefined);
	tick(500);
	await memory.clear({ all: true });
	const state = await memory.state();
	assert.equal(state.since, 1500);
	// 全部清空的时间本版起单独记下，整理旧会话时不早于它。
	assert.equal(state.clearedAt, 1500);
	assert.deepEqual(state.profile, { name: "", role: "", about: "" });
	assert.deepEqual([state.global, state.workspaces, state.summaries], [[], {}, {}]);
	// 编号不复用。
	assert.equal((await memory.savePreference({ scope: "global", text: "丙" })).entry, "g2");
	await assert.rejects(readFile(join(directory, "memory-summaries", `${other}.json`)), { code: "ENOENT" });
});

test("内容损坏的文件改名备份后按空记忆开始，坏条目逐条丢弃", async () => {
	const directory = await mkdtemp(join(tmpdir(), "flower-memory-"));
	test.after(() => rm(directory, { recursive: true, force: true }));
	await writeFile(
		join(directory, "memory.json"),
		JSON.stringify({
			schemaVersion: 1,
			enabled: false,
			since: 7,
			global: { next: 2, entries: [{ entry: "g1", text: "好" }, { entry: "w1", text: "范围不对" }, { entry: "g3" }] },
			workspaces: { bad: { entries: [] }, [workspace]: { entries: [{ entry: "w4", text: "乙" }] } },
			stats: { calls: 2, tokens: 30 },
		}),
	);
	const memory = createMemory(directory, { now: () => 9 });
	await memory.load();
	assert.equal(memory.settings().enabled, false);
	await memory.setEnabled(true);
	assert.deepEqual(memory.view().global, [{ entry: "g1", text: "好" }]);
	assert.deepEqual(memory.view().workspaces, { [workspace]: [{ entry: "w4", text: "乙" }] });
	assert.equal((await memory.savePreference({ scope: "workspace", workspaceId: workspace, text: "丙" })).entry, "w5");
	await writeFile(join(directory, "memory.json"), "{oops");
	const logs = [];
	const broken = createMemory(directory, { now: () => 11, log: (entry) => logs.push(entry.category) });
	await broken.load();
	assert.deepEqual(broken.settings(), {
		enabled: true,
		since: 11,
		model: undefined,
		autoLearn: true,
		clearedAt: 0,
		stats: { calls: 0, tokens: 0 },
	});
	assert.deepEqual(logs, ["memory-file-broken"]);
	assert.equal(await readFile(join(directory, "memory.json.broken-11"), "utf8"), "{oops");
	assert.equal(JSON.parse(await readFile(join(directory, "memory.json"), "utf8")).since, 11);
});

test("读不出或格式未知时本次按关闭处理且不写盘，不能修改", async () => {
	const directory = await mkdtemp(join(tmpdir(), "flower-memory-"));
	test.after(() => rm(directory, { recursive: true, force: true }));
	// 同名目录让读取抛 EISDIR，模拟 Windows 上文件被短暂占用等读取错误。
	await mkdir(join(directory, "memory.json"));
	const locked = createMemory(directory, { now: () => 5, log: () => {} });
	await locked.load();
	assert.equal(locked.settings().enabled, false);
	assert.deepEqual(locked.view(), { enabled: false });
	assert.match((await locked.state()).unavailable, /暂时无法读取/);
	await assert.rejects(locked.savePreference({ scope: "global", text: "甲" }), /暂时无法读取/);
	await assert.rejects(locked.setEnabled(true), /暂时无法读取/);
	assert.equal(
		await locked.putSummary(workspace, "s1", { title: "t", content: "c", through: through("r", 1) }, 10),
		false,
	);
	assert.deepEqual(await readdir(join(directory, "memory.json")), []);
	await rm(join(directory, "memory.json"), { recursive: true });
	// 更新版本写的未知格式原样保留。
	const future = JSON.stringify({ schemaVersion: 2, profile: { name: "小王" } });
	await writeFile(join(directory, "memory.json"), future);
	const newer = createMemory(directory, { now: () => 6, log: () => {} });
	await newer.load();
	assert.equal(newer.settings().enabled, false);
	await assert.rejects(newer.saveProfile({ name: "老王" }), /暂时无法读取/);
	assert.equal(await readFile(join(directory, "memory.json"), "utf8"), future);
});

test("工作区偏好删光后重启、全部清空后，用过的编号都不复用", async () => {
	const { memory, reopen } = await store();
	await memory.savePreference({ scope: "workspace", workspaceId: workspace, text: "甲" });
	await memory.deletePreference({ scope: "workspace", workspaceId: workspace, entry: "w1" });
	const again = reopen();
	await again.load();
	assert.equal((await again.savePreference({ scope: "workspace", workspaceId: workspace, text: "乙" })).entry, "w2");
	await again.clear({ all: true });
	const cleared = reopen();
	await cleared.load();
	assert.equal((await cleared.savePreference({ scope: "workspace", workspaceId: workspace, text: "丙" })).entry, "w3");
});

test("某个工作区的摘要文件读不出时，记忆页跳过它、删除会话照常，写回报错而不覆盖", async () => {
	const { directory, memory } = await store();
	await memory.putSummary(other, "s1", { title: "t", content: "c", through: through("r", 1) }, 1000);
	await mkdir(join(directory, "memory-summaries", `${workspace}.json`), { recursive: true });
	const state = await memory.state();
	assert.deepEqual(Object.keys(state.summaries), [other]);
	await memory.removeSessions(["s1"]);
	assert.deepEqual((await memory.state()).summaries, {});
	await assert.rejects(
		memory.putSummary(workspace, "s2", { title: "t", content: "c", through: through("r", 1) }, 1000),
		/暂时无法读取/,
	);
	assert.deepEqual(await readdir(join(directory, "memory-summaries", `${workspace}.json`)), []);
});

test("累计整理次数与 tokens；凭据检测与打码", async () => {
	const { memory } = await store();
	await memory.recordCall(120);
	await memory.recordCall(Number.NaN);
	assert.deepEqual(memory.settings().stats, { calls: 2, tokens: 120 });
	assert.equal(looksSensitive("Authorization: Bearer abcdefghijkl"), true);
	assert.equal(looksSensitive("报表按月汇总"), false);
	assert.equal(redact("api_key=xyz 继续"), "[已打码] 继续");
});

const partner = "0f3a6b1e-2c4d-4e5f-8a9b-0c1d2e3f4a5b";
const another = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";

test("伙伴笔记：p 编号、重复不新增、每条 200 字与合计 2000 字、凭据被拒，另存一份文件", async () => {
	const { directory, memory, reopen } = await store();
	assert.deepEqual(await memory.saveNote({ partner, text: "提交前先跑 npm test" }), {
		entry: "p1",
		text: "提交前先跑 npm test",
		left: 2000 - 14,
	});
	assert.equal((await memory.saveNote({ partner, text: " 提交前先跑  NPM test " })).existing, true);
	await memory.saveNote({ partner, text: "用户要中文注释" });
	await assert.rejects(memory.saveNote({ partner, text: "" }), /笔记不能为空/);
	await assert.rejects(memory.saveNote({ partner, text: "长".repeat(201) }), /每条笔记最多 200 字/);
	await assert.rejects(memory.saveNote({ partner, text: "token: sk-abcdefghijklmn" }), /像是密码、密钥或令牌/);
	await assert.rejects(memory.saveNote({ partner: "x", text: "坏" }), /这位伙伴已删除/);
	await assert.rejects(memory.saveNote({ partner, entry: "p1", text: "用户要中文注释" }), /已有相同的笔记/);
	await assert.rejects(memory.saveNote({ partner, entry: "p9", text: "新" }), /这条笔记已不存在/);
	for (let index = 0; index < 10; index++)
		await memory.saveNote({ partner: another, text: `${index}${"满".repeat(199)}` });
	await assert.rejects(memory.saveNote({ partner: another, text: "再多一条超过两千字" }), /合计最多 2000 字/);

	// 视图只带有笔记的伙伴；偏好与笔记互不影响；memory.json 里没有笔记。
	const view = memory.view();
	assert.deepEqual(view.partners[partner], [
		{ entry: "p1", text: "提交前先跑 npm test" },
		{ entry: "p2", text: "用户要中文注释" },
	]);
	assert.equal(JSON.parse(await readFile(join(directory, "memory.json"), "utf8")).partners, undefined);
	const reopened = reopen();
	await reopened.load();
	assert.deepEqual(reopened.notes(partner).entries, memory.notes(partner).entries);

	// 删除后编号不复用；清空保留计数；删伙伴整条删掉。
	await memory.deleteNote({ partner, entry: "p2" });
	assert.equal((await memory.saveNote({ partner, text: "新的笔记" })).entry, "p3");
	await memory.clearNotes(partner);
	assert.deepEqual(memory.notes(partner).entries, []);
	assert.equal((await memory.saveNote({ partner, text: "清空后" })).entry, "p4");
	await memory.removePartner(another);
	assert.equal(memory.view().partners[another], undefined);
	// 关掉后视图没有笔记；全部清空连笔记一起清。
	await memory.setEnabled(false);
	assert.deepEqual(memory.view(), { enabled: false });
	await memory.setEnabled(true);
	await memory.clear({ all: true });
	assert.equal(memory.view().partners, undefined);
	assert.equal((await memory.saveNote({ partner, text: "全部清空后" })).entry, "p5");
});

test("整理写回：只合并与删去，原文不变的保留编号；被改过、变多、重复或不合规时丢弃，都记下整理时间", async () => {
	const { memory, tick } = await store();
	for (const text of ["先跑测试", "提交前先跑测试", "用中文注释", "旧约定：用 2 空格缩进"]) {
		await memory.saveNote({ partner, text });
		tick();
	}
	const startedAt = tick();
	tick();
	assert.deepEqual(await memory.replaceNotes(partner, ["提交前先跑测试", "用中文注释", "缩进用 tab"], startedAt), {
		replaced: true,
	});
	assert.deepEqual(
		memory.notes(partner).entries.map(({ entry, text }) => [entry, text]),
		[
			["p2", "提交前先跑测试"],
			["p3", "用中文注释"],
			["p5", "缩进用 tab"],
		],
	);
	assert.equal(memory.notes(partner).tidiedAt, startedAt + 1);

	const before = memory.notes(partner).entries;
	const discard = async (texts, reason) => {
		const at = tick();
		tick();
		assert.deepEqual(await memory.replaceNotes(partner, texts, at), { replaced: false, reason });
		assert.deepEqual(memory.notes(partner).entries, before);
		assert.equal(memory.notes(partner).tidiedAt, at + 1);
	};
	await discard(["一", "二", "三", "四"], "grew");
	await discard(["提交前先跑测试，用中文注释，缩进用 tab，再加一句很长的话"], "grew");
	await discard(["一", "一"], "duplicate");
	await discard(["", "二"], "invalid");
	await discard("不是数组", "invalid");
	await discard(["password: hunter2hunter2"], "invalid");
	// 整理期间用户改过笔记：结果丢弃，保留用户的改动。
	const at = tick();
	await memory.saveNote({ partner, entry: "p5", text: "缩进用两个 tab" });
	assert.deepEqual(await memory.replaceNotes(partner, ["提交前先跑测试"], at), { replaced: false, reason: "changed" });
	assert.equal(memory.notes(partner).entries.at(-1).text, "缩进用两个 tab");
});

test("伙伴笔记文件读不出时只停用笔记：视图没有笔记、写入报错，偏好照常", async () => {
	const { directory, memory, reopen } = await store();
	await memory.saveNote({ partner, text: "保留的笔记" });
	const location = join(directory, "memory-partners.json");
	const future = JSON.stringify({ schemaVersion: 2, partners: {} });
	await writeFile(location, future);
	const reopened = reopen();
	await reopened.load();
	assert.equal(reopened.view().partners, undefined);
	assert.match(reopened.notes(partner).unavailable, /伙伴笔记暂时无法读取/);
	await assert.rejects(reopened.saveNote({ partner, text: "新" }), /伙伴笔记暂时无法读取/);
	assert.equal((await reopened.savePreference({ scope: "global", text: "偏好照常" })).entry, "g1");
	assert.equal(await readFile(location, "utf8"), future);
});

test("笔记版本：编辑、删除、清空与恢复前各留一版，新增、没有笔记与内容相同时不留，最多 20 个", async () => {
	const { directory, memory, tick, reopen } = await store();
	const reasons = () =>
		memory.noteVersions(partner).versions.map(({ reason, entry, entries }) => [reason, entry, entries.length]);
	// 没有笔记时清空不留版本；新增不留；编辑成原样不留。
	await memory.clearNotes(partner);
	for (const text of ["先跑测试", "用中文注释", "旧约定"]) await memory.saveNote({ partner, text });
	await memory.saveNote({ partner, entry: "p2", text: "用中文注释" });
	assert.deepEqual(memory.noteVersions(partner), { versions: [] });
	tick();
	await memory.saveNote({ partner, entry: "p1", text: "提交前先跑测试" });
	tick();
	await memory.deleteNote({ partner, entry: "p3" });
	assert.deepEqual(reasons(), [
		["delete", "p3", 3],
		["edit", "p1", 3],
	]);
	const edited = memory.noteVersions(partner).versions[1];
	assert.deepEqual(edited.entries, [
		{ entry: "p1", text: "先跑测试" },
		{ entry: "p2", text: "用中文注释" },
		{ entry: "p3", text: "旧约定" },
	]);
	assert.equal(edited.at, 1001);

	// 恢复到「修改 p1 前」：编号沿用当时的，恢复前留一版；之后新增的编号不复用。
	tick();
	await memory.restoreNotes({ partner, version: edited.id });
	assert.deepEqual(
		memory.notes(partner).entries.map(({ entry, text }) => [entry, text]),
		[
			["p1", "先跑测试"],
			["p2", "用中文注释"],
			["p3", "旧约定"],
		],
	);
	assert.deepEqual(reasons()[0], ["restore", undefined, 2]);
	assert.equal((await memory.saveNote({ partner, text: "新的" })).entry, "p4");
	await assert.rejects(
		memory.restoreNotes({ partner, version: "00000000-0000-4000-8000-000000000000" }),
		/这个版本已不存在/,
	);
	// 清空前留一版，可以恢复回来。
	await memory.clearNotes(partner);
	assert.deepEqual(reasons()[0], ["clear", undefined, 4]);
	await memory.restoreNotes({ partner, version: memory.noteVersions(partner).versions[0].id });
	assert.equal(memory.notes(partner).entries.length, 4);

	// 版本另存一份，笔记文件只有原来的字段；重启后读回。
	const saved = JSON.parse(await readFile(join(directory, "memory-partners.json"), "utf8"));
	assert.deepEqual(Object.keys(saved.partners[partner]).sort(), ["changedAt", "clearedAt", "entries", "next"]);
	const reopened = reopen();
	await reopened.load();
	assert.deepEqual(reopened.noteVersions(partner), memory.noteVersions(partner));

	// 最多留 20 个，丢最早的。
	for (let index = 0; index < 25; index++) await memory.saveNote({ partner, entry: "p4", text: `新的 ${index}` });
	const versions = memory.noteVersions(partner).versions;
	assert.equal(versions.length, 20);
	assert.equal(versions[0].entries.at(-1).text, "新的 23");

	// 删除伙伴连旧版本一起删；全部清空删掉所有伙伴的旧版本。
	await memory.saveNote({ partner: another, text: "一" });
	await memory.saveNote({ partner: another, entry: "p1", text: "二" });
	await memory.removePartner(partner);
	assert.deepEqual(memory.noteVersions(partner), { versions: [] });
	assert.equal(memory.noteVersions(another).versions.length, 1);
	await memory.clear({ all: true });
	assert.deepEqual(memory.noteVersions(another), { versions: [] });
	assert.deepEqual(JSON.parse(await readFile(join(directory, "memory-partner-history.json"), "utf8")), {
		schemaVersion: 1,
		partners: {},
	});
});

test("撤销整理：整理前留一版，整理后没再改过时可撤销；改过后不再提示，结果没变时不留版本", async () => {
	const { memory, tick } = await store();
	for (const text of ["先跑测试", "提交前先跑测试", "用中文注释"]) {
		await memory.saveNote({ partner, text });
		tick();
	}
	let startedAt = tick();
	tick();
	await memory.replaceNotes(partner, ["提交前先跑测试", "用中文注释"], startedAt);
	const { tidy } = memory.notes(partner);
	assert.deepEqual([tidy.before, tidy.after], [3, 2]);
	assert.equal(tidy.version, memory.noteVersions(partner).versions[0].id);
	// 撤销整理就是恢复整理前那一版：编号不变，顶上多一版「恢复前」，不再提示撤销。
	await memory.restoreNotes({ partner, version: tidy.version });
	assert.deepEqual(
		memory.notes(partner).entries.map(({ entry }) => entry),
		["p1", "p2", "p3"],
	);
	assert.equal(memory.notes(partner).tidy, undefined);
	assert.deepEqual(
		memory.noteVersions(partner).versions.map(({ reason, entries }) => [reason, entries.length]),
		[
			["restore", 2],
			["tidy", 3],
		],
	);

	// 再整理后伙伴记了新笔记：不再提示撤销，版本历史里仍有整理前。
	startedAt = tick();
	tick();
	await memory.replaceNotes(partner, ["提交前先跑测试", "用中文注释"], startedAt);
	assert.ok(memory.notes(partner).tidy);
	tick();
	await memory.saveNote({ partner, text: "新记的" });
	assert.equal(memory.notes(partner).tidy, undefined);
	assert.equal(memory.noteVersions(partner).versions[0].reason, "tidy");

	// 整理结果与原来相同：照常写回，不留版本。
	const count = memory.noteVersions(partner).versions.length;
	startedAt = tick();
	tick();
	const texts = memory.notes(partner).entries.map(({ text }) => text);
	assert.deepEqual(await memory.replaceNotes(partner, texts, startedAt), { replaced: true });
	assert.equal(memory.noteVersions(partner).versions.length, count);
});

test("版本历史文件损坏时备份后按空；读不出时会丢内容的改动与整理都暂停，新增照常、不覆盖历史文件", async () => {
	const { directory, memory, tick, reopen } = await store();
	await memory.saveNote({ partner, text: "一" });
	await memory.saveNote({ partner, text: "二" });
	await memory.saveNote({ partner, entry: "p1", text: "改过的一" });
	assert.equal(memory.noteVersions(partner).versions.length, 1);
	const location = join(directory, "memory-partner-history.json");
	await writeFile(location, "{坏");
	let reopened = reopen();
	await reopened.load();
	assert.deepEqual(reopened.noteVersions(partner), { versions: [] });
	assert.ok((await readdir(directory)).some((name) => name.startsWith("memory-partner-history.json.broken-")));

	const future = JSON.stringify({ schemaVersion: 2, partners: {} });
	await writeFile(location, future);
	reopened = reopen();
	await reopened.load();
	assert.match(reopened.noteVersions(partner).unavailable, /笔记的版本历史暂时无法读取/);
	for (const change of [
		() => reopened.saveNote({ partner, entry: "p1", text: "再改" }),
		() => reopened.deleteNote({ partner, entry: "p2" }),
		() => reopened.clearNotes(partner),
		() => reopened.restoreNotes({ partner, version: "00000000-0000-4000-8000-000000000000" }),
	])
		await assert.rejects(change(), /为免改动后找不回/);
	assert.equal((await reopened.saveNote({ partner, text: "新增照常" })).entry, "p3");
	const startedAt = tick();
	tick();
	assert.deepEqual(await reopened.replaceNotes(partner, ["改过的一"], startedAt), {
		replaced: false,
		reason: "history",
	});
	// 放弃的整理也记下时间，当天不再重试。
	assert.equal(reopened.notes(partner).tidiedAt, startedAt + 1);
	assert.equal(reopened.notes(partner).entries.length, 3);
	await reopened.removePartner(partner);
	assert.equal(await readFile(location, "utf8"), future);
});

test("历史文件读不出时删伙伴与全部清空只记日志；读回时补删已删伙伴与全部清空之前的版本", async () => {
	const { directory, memory, tick, reopen } = await store();
	for (const id of [partner, another]) {
		await memory.saveNote({ partner: id, text: "一" });
		await memory.saveNote({ partner: id, entry: "p1", text: "二" });
	}
	const location = join(directory, "memory-partner-history.json");
	const future = JSON.stringify({ schemaVersion: 2, partners: {} });
	const logs = [];
	const skipped = () => logs.filter(({ category }) => category === "memory-history-skipped");
	const unreadable = async () => {
		const saved = await readFile(location, "utf8");
		await writeFile(location, future);
		const opened = reopen({ log: (entry) => logs.push(entry) });
		await opened.load();
		return { opened, saved };
	};

	// 删伙伴时历史读不出：只记日志；历史恢复可读后，读回时丢掉它的版本并写回，另一位照常。
	let { opened, saved } = await unreadable();
	await opened.removePartner(partner);
	assert.deepEqual(skipped(), [{ category: "memory-history-skipped", reason: "remove-partner" }]);
	await writeFile(location, saved);
	opened = reopen();
	await opened.load();
	assert.deepEqual(opened.noteVersions(partner), { versions: [] });
	assert.equal(opened.noteVersions(another).versions.length, 1);
	assert.deepEqual(Object.keys(JSON.parse(await readFile(location, "utf8")).partners), [another]);

	// 笔记文件损坏时不按笔记记录筛：历史可能是找回笔记的唯一来源。
	const notesLocation = join(directory, "memory-partners.json");
	const notes = await readFile(notesLocation, "utf8");
	await writeFile(notesLocation, "{坏");
	opened = reopen();
	await opened.load();
	assert.equal(opened.noteVersions(another).versions.length, 1);
	await writeFile(notesLocation, notes);

	// 全部清空时历史读不出：只记日志；读回时丢掉全部清空之前的版本并写回。
	logs.length = 0;
	({ opened, saved } = await unreadable());
	tick();
	await opened.clear({ all: true });
	assert.deepEqual(skipped(), [{ category: "memory-history-skipped", reason: "clear-all" }]);
	await writeFile(location, saved);
	opened = reopen();
	await opened.load();
	assert.deepEqual(opened.noteVersions(another), { versions: [] });
	assert.deepEqual(JSON.parse(await readFile(location, "utf8")), { schemaVersion: 1, partners: {} });
});

const session = "11111111-2222-4333-8444-555555555555";
const said = ["以后金额都用万元，保留两位小数。另外这次先列表格。"];
const learned = (text, quote, replaces) => ({ text, quote, ...(replaces && { replaces }) });

test("自动归纳：引文出自原话才存，带来源、排在手动之后，不占手动额度", async () => {
	const { memory, tick, reopen } = await store();
	await memory.savePreference({ scope: "workspace", workspaceId: workspace, text: "结论写在开头" });
	tick(10);
	const result = await memory.learn({
		workspaceId: workspace,
		session,
		inputs: said,
		items: [
			learned("金额用万元，保留两位小数", "以后金额都用万元，保留两位小数"),
			learned("别用表格", "以后都别用表格"),
			learned("调用时带上 Bearer abcdefghijkl", "保留两位小数"),
			learned("每次都先列表格", "另外这次先列表格"),
			learned("结论写在开头", "以后金额都用万元"),
			learned("  ", "以后金额都用万元"),
		],
		startedAt: 1005,
	});
	assert.deepEqual(
		result.added.map(({ entry, text, auto }) => ({ entry, text, auto })),
		[
			{
				entry: "w2",
				text: "金额用万元，保留两位小数",
				auto: { quote: "以后金额都用万元，保留两位小数", session, at: 1010 },
			},
			{ entry: "w3", text: "每次都先列表格", auto: { quote: "另外这次先列表格", session, at: 1010 } },
		],
	);
	assert.deepEqual(
		result.dropped.map(({ reason }) => reason),
		["quote", "invalid", "duplicate", "invalid"],
	);
	assert.deepEqual(memory.view().workspaces[workspace], [
		{ entry: "w1", text: "结论写在开头" },
		{ entry: "w2", text: "金额用万元，保留两位小数", auto: true },
		{ entry: "w3", text: "每次都先列表格", auto: true },
	]);
	// 手动额度只算手动条目。
	const manual = await memory.savePreference({ scope: "workspace", workspaceId: workspace, text: "日期写全" });
	assert.equal(manual.left, 1200 - 6 - 4);
	const reloaded = reopen();
	await reloaded.load();
	const state = await reloaded.state();
	assert.equal(state.autoLearn, true);
	assert.deepEqual(state.workspaces[workspace][1].auto, { quote: "以后金额都用万元，保留两位小数", session, at: 1010 });
});

test("自动归纳：已满 5 条替换最早的，replaces 原位替换且只能指自动归纳", async () => {
	const { memory, tick } = await store();
	const words = ["一", "二", "三", "四", "五", "六"].map((n) => `规矩${n}`);
	for (const word of words.slice(0, 5)) {
		tick(1);
		await memory.learn({ workspaceId: workspace, session, inputs: words, items: [learned(word, word)], startedAt: 1000 });
	}
	await memory.savePreference({ scope: "workspace", workspaceId: workspace, text: "手动的一条" });
	tick(1);
	const sixth = await memory.learn({
		workspaceId: workspace,
		session,
		inputs: words,
		items: [learned("规矩六", "规矩六")],
		startedAt: 1000,
	});
	assert.equal(sixth.added[0].entry, "w7");
	const texts = () => memory.view().workspaces[workspace].map(({ entry, text }) => `${entry} ${text}`);
	assert.deepEqual(texts(), ["w2 规矩二", "w3 规矩三", "w4 规矩四", "w5 规矩五", "w6 手动的一条", "w7 规矩六"]);
	const replaced = await memory.learn({
		workspaceId: workspace,
		session,
		inputs: ["规矩三改一改"],
		items: [learned("规矩三（新）", "规矩三改一改", "w3"), learned("规矩七", "规矩三改一改", "w6")],
		startedAt: 1000,
	});
	assert.deepEqual(
		replaced.replaced.map(({ entry, text }) => `${entry} ${text}`),
		["w3 规矩三（新）"],
	);
	assert.deepEqual(
		replaced.dropped.map(({ reason }) => reason),
		["replaces"],
	);
	assert.equal(texts()[1], "w3 规矩三（新）");
});

test("自动归纳：删掉后不再归纳回来；关闭开关、清空或关闭记忆后整批丢弃", async () => {
	const { memory, tick, reopen } = await store();
	const inputs = ["以后金额都用万元"];
	const item = learned("金额用万元", "以后金额都用万元");
	await memory.learn({ workspaceId: workspace, session, inputs, items: [item], startedAt: 1000 });
	await memory.deletePreference({ scope: "workspace", workspaceId: workspace, entry: "w1" });
	const again = await memory.learn({ workspaceId: workspace, session, inputs, items: [item], startedAt: 1000 });
	assert.deepEqual(
		again.dropped.map(({ reason }) => reason),
		["dismissed"],
	);
	// 换个说法、同一句引文也算删过的。
	const reworded = await memory.learn({
		workspaceId: workspace,
		session,
		inputs,
		items: [learned("金额统一万元", "以后金额都用万元")],
		startedAt: 1000,
	});
	assert.deepEqual(
		reworded.dropped.map(({ reason }) => reason),
		["dismissed"],
	);
	const reloaded = reopen();
	await reloaded.load();
	assert.equal(
		(await reloaded.learn({ workspaceId: workspace, session, inputs, items: [item], startedAt: 1000 })).dropped[0].reason,
		"dismissed",
	);
	const other = learned("日期写全", "以后金额都用万元");
	await memory.setAutoLearn(false);
	assert.equal(memory.settings().autoLearn, false);
	assert.equal(
		(await memory.learn({ workspaceId: workspace, session, inputs, items: [other], startedAt: 1000 })).skipped,
		"changed",
	);
	await memory.setAutoLearn(true);
	tick(10);
	await memory.clear({ workspaceId: workspace });
	assert.equal(
		(await memory.learn({ workspaceId: workspace, session, inputs, items: [other], startedAt: 1005 })).skipped,
		"changed",
	);
	tick(10);
	await memory.clear({ all: true });
	assert.equal(
		(await memory.learn({ workspaceId: workspace, session, inputs, items: [other], startedAt: 1015 })).skipped,
		"changed",
	);
	await memory.setEnabled(false);
	assert.equal(
		(await memory.learn({ workspaceId: workspace, session, inputs, items: [other], startedAt: 2000 })).skipped,
		"changed",
	);
});

test("改一条自动归纳或转为手动后，它变成手动偏好并占手动额度", async () => {
	const { memory } = await store();
	for (let index = 0; index < 6; index++)
		await memory.savePreference({ scope: "workspace", workspaceId: workspace, text: `${index}${"字".repeat(199)}` });
	const inputs = ["以后金额都用万元", "以后日期写全"];
	await memory.learn({
		workspaceId: workspace,
		session,
		inputs,
		items: [learned("金额用万元", "以后金额都用万元"), learned("日期写全", "以后日期写全")],
		startedAt: 1000,
	});
	// 6 条手动已满 1200 字，再转一条就超额。
	await assert.rejects(memory.keepPreference({ workspaceId: workspace, entry: "w7" }), /本工作区偏好合计最多 1200 字/);
	await assert.rejects(
		memory.savePreference({ scope: "workspace", workspaceId: workspace, entry: "w8", text: "日期写全了" }),
		/本工作区偏好合计最多 1200 字/,
	);
	await memory.deletePreference({ scope: "workspace", workspaceId: workspace, entry: "w1" });
	const kept = await memory.keepPreference({ workspaceId: workspace, entry: "w7" });
	assert.deepEqual(kept, { entry: "w7", text: "金额用万元" });
	const edited = await memory.savePreference({
		scope: "workspace",
		workspaceId: workspace,
		entry: "w8",
		text: "日期写全了",
	});
	assert.equal(edited.left, 1200 - 200 * 5 - 5 - 5);
	assert.deepEqual(
		memory.view().workspaces[workspace].filter(({ auto }) => auto),
		[],
	);
	await assert.rejects(memory.keepPreference({ workspaceId: workspace, entry: "w99" }), /已不存在/);
});
