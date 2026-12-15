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
	return { directory, memory, tick: (ms = 1) => (clock += ms), reopen: () => createMemory(directory, { now }) };
}

const through = (requestId, endedAt) => ({ requestId, endedAt });

test("首次加载缺省开启并落盘起点，重启后起点不变", async () => {
	const { directory, memory, tick, reopen } = await store(5000);
	assert.deepEqual(memory.settings(), { enabled: true, since: 5000, model: undefined, stats: { calls: 0, tokens: 0 } });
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
	assert.deepEqual(broken.settings(), { enabled: true, since: 11, model: undefined, stats: { calls: 0, tokens: 0 } });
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
