import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createGroupLogs, groupFields, groupLimits } from "../workbench/groups.mjs";

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

async function scratch(t) {
	const directory = await mkdtemp(join(tmpdir(), "flower-groups-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	return directory;
}

test("群字段：群名必填且最多 20 字，成员 2–6 位且都存在，重复的去掉", () => {
	const exists = (id) => id !== uuid(9);
	assert.deepEqual(groupFields({ name: "  登录页   改版 ", members: [uuid(1), uuid(2), uuid(1)] }, exists), {
		name: "登录页 改版",
		members: [uuid(1), uuid(2)],
	});
	assert.throws(() => groupFields({ name: "", members: [uuid(1), uuid(2)] }, exists), /请填写群名（最多 20 个字）。/);
	assert.throws(() => groupFields({ name: "字".repeat(21), members: [uuid(1), uuid(2)] }, exists), /请填写群名/);
	assert.throws(() => groupFields({ name: "a\u0007b", members: [uuid(1), uuid(2)] }, exists), /请填写群名/);
	assert.throws(() => groupFields({ name: "g", members: [uuid(1), uuid(1)] }, exists), /群聊需要 2–6 位伙伴。/);
	assert.throws(
		() => groupFields({ name: "g", members: Array.from({ length: 7 }, (_, index) => uuid(index + 1)) }, exists),
		/群聊需要 2–6 位伙伴。/,
	);
	assert.throws(() => groupFields({ name: "g", members: [uuid(1), uuid(9)] }, exists), /这位伙伴已删除。/);
	assert.equal(groupLimits.groups, 10);
	// 负责人须是成员，不是成员或缺省时不记（即第一位）。
	assert.equal(groupFields({ name: "g", members: [uuid(1), uuid(2)], leader: uuid(2) }, exists).leader, uuid(2));
	assert.equal("leader" in groupFields({ name: "g", members: [uuid(1), uuid(2)], leader: uuid(3) }, exists), false);
	// 自动安排分工：缺省为开、不写字段，只在关掉时返回 false；不是布尔值时报错。
	assert.equal("autoDivide" in groupFields({ name: "g", members: [uuid(1), uuid(2)], autoDivide: true }, exists), false);
	assert.equal(groupFields({ name: "g", members: [uuid(1), uuid(2)], autoDivide: false }, exists).autoDivide, false);
	assert.throws(
		() => groupFields({ name: "g", members: [uuid(1), uuid(2)], autoDivide: "off" }, exists),
		/无效的自动安排分工设置。/,
	);
});

test("群聊记录：追加、修改、清空、删除，重启读回", async (t) => {
	const directory = await scratch(t);
	let clock = 1000;
	const logs = createGroupLogs(directory, { now: () => clock++ });
	const group = uuid(1);
	const user = await logs.append(group, { kind: "user", text: "看下登录页" });
	assert.equal(user.at, 1000);
	const member = await logs.append(group, {
		kind: "member",
		partner: uuid(2),
		name: "代码审查",
		avatar: { preset: "a01" },
		lane: uuid(3),
		requestId: "r1",
		status: "running",
	});
	await logs.update(group, member.id, { status: "spoke", text: "令牌不安全" });
	assert.equal(await logs.update(group, uuid(99), { status: "spoke" }), undefined);
	const reopened = createGroupLogs(directory);
	assert.deepEqual(
		(await reopened.read(group)).map(({ kind, status, text }) => [kind, status, text]),
		[
			["user", undefined, "看下登录页"],
			["member", "spoke", "令牌不安全"],
		],
	);
	await reopened.clear(group);
	assert.deepEqual(await reopened.read(group), []);
	await reopened.remove(group);
	assert.deepEqual(await readdir(join(directory, "groups")), []);
});

test("群聊记录：只留最近 1000 条，上次没说完的改为中断", async (t) => {
	const directory = await scratch(t);
	const logs = createGroupLogs(directory);
	const group = uuid(1);
	await mkdir(join(directory, "groups"), { recursive: true });
	const messages = Array.from({ length: groupLimits.messages }, (_, index) => ({
		id: uuid(index + 10),
		kind: "user",
		text: String(index),
		at: index,
	}));
	messages.push({
		id: uuid(5),
		kind: "member",
		partner: uuid(2),
		name: "测试",
		lane: uuid(3),
		requestId: "r",
		status: "running",
		at: 5000,
	});
	await writeFile(join(directory, "groups", `${group}.json`), JSON.stringify({ version: 1, messages }));
	const read = await logs.read(group);
	assert.equal(read.at(-1).status, "interrupted");
	// 中断状态已写回文件。
	const stored = JSON.parse(await readFile(join(directory, "groups", `${group}.json`), "utf8"));
	assert.equal(stored.messages.at(-1).status, "interrupted");
	await logs.append(group, { kind: "user", text: "新消息" });
	const after = await logs.read(group);
	assert.equal(after.length, groupLimits.messages);
	assert.equal(after.at(-1).text, "新消息");
	assert.equal(after[0].text, "2");
});

test("群聊记录：损坏的改名备份后按空，版本未知的不写盘，不合规条目丢掉", async (t) => {
	const directory = await scratch(t);
	const entries = [];
	const logs = createGroupLogs(directory, { now: () => 7, log: (entry) => entries.push(entry) });
	await mkdir(join(directory, "groups"), { recursive: true });
	await writeFile(join(directory, "groups", `${uuid(1)}.json`), "{broken");
	assert.deepEqual(await logs.read(uuid(1)), []);
	assert.ok((await readdir(join(directory, "groups"))).includes(`${uuid(1)}.json.broken-7`));
	assert.equal(entries[0].category, "group-log-broken");

	await writeFile(join(directory, "groups", `${uuid(2)}.json`), JSON.stringify({ version: 2, messages: [] }));
	await assert.rejects(logs.read(uuid(2)), /群聊记录暂时无法读取/);
	await assert.rejects(logs.append(uuid(2), { kind: "user", text: "x" }), /群聊记录暂时无法读取/);
	assert.deepEqual(JSON.parse(await readFile(join(directory, "groups", `${uuid(2)}.json`), "utf8")), {
		version: 2,
		messages: [],
	});

	await writeFile(
		join(directory, "groups", `${uuid(3)}.json`),
		JSON.stringify({
			version: 1,
			messages: [
				{ id: uuid(20), kind: "user", text: "留下", at: 1 },
				{ id: "bad", kind: "user", text: "丢掉", at: 2 },
				{ id: uuid(21), kind: "round", end: "unknown", at: 3 },
				{ id: uuid(22), kind: "round", end: "limit", at: 4 },
			],
		}),
	);
	assert.deepEqual(
		(await logs.read(uuid(3))).map(({ text, end }) => text ?? end),
		["留下", "limit"],
	);
});

test("分工计划：读回时执行中与暂停的改为已停止、进行中的一步改为中断，按当前内容修改", async (t) => {
	const directory = await scratch(t);
	const logs = createGroupLogs(directory);
	const group = uuid(1);
	const step = (n, status) => ({ partner: uuid(n), name: `伙伴${n}`, task: `第 ${n} 步`, status });
	const base = { kind: "plan", leader: uuid(2), request: "改登录页", summary: "先改再测" };
	const running = await logs.append(group, {
		...base,
		steps: [step(2, "done"), step(3, "running"), step(4, "pending")],
		status: "running",
	});
	const paused = await logs.append(group, {
		...base,
		steps: [step(2, "failed")],
		status: "paused",
		notes: ["别动样式"],
	});
	const draft = await logs.append(group, { ...base, steps: [step(3, "pending")], status: "draft" });
	await logs.append(group, {
		kind: "member",
		partner: uuid(3),
		name: "伙伴3",
		lane: uuid(5),
		requestId: "",
		status: "running",
		step: { plan: running.id, index: 1 },
	});
	const added = await logs.update(group, paused.id, (entry) => ({ notes: [...entry.notes, "再加一条"] }));
	assert.deepEqual(added.notes, ["别动样式", "再加一条"]);
	await assert.rejects(
		logs.update(group, draft.id, () => {
			throw new Error("已经开始");
		}),
		/已经开始/,
	);
	const reopened = createGroupLogs(directory);
	const [first, second, third, member] = await reopened.read(group);
	assert.equal(first.status, "stopped");
	assert.deepEqual(
		first.steps.map(({ status }) => status),
		["done", "interrupted", "pending"],
	);
	assert.deepEqual(first.notes, []);
	assert.deepEqual(
		[second.status, second.steps[0].status, second.notes],
		["stopped", "failed", ["别动样式", "再加一条"]],
	);
	assert.equal(third.status, "draft");
	assert.deepEqual([member.status, member.step], ["interrupted", { plan: running.id, index: 1 }]);
	// 改写已落盘：再开一次不再变化。
	const stored = JSON.parse(await readFile(join(directory, "groups", `${group}.json`), "utf8"));
	assert.equal(stored.messages[0].status, "stopped");
	// 结构不合规的计划丢掉。
	await writeFile(
		join(directory, "groups", `${uuid(7)}.json`),
		JSON.stringify({
			version: 1,
			messages: [
				{ id: uuid(20), at: 1, ...base, steps: [], status: "draft" },
				{ id: uuid(21), at: 2, ...base, steps: [step(2, "pending")], status: "unknown" },
				{ id: uuid(22), at: 3, ...base, steps: [{ ...step(2, "pending"), partner: "x" }], status: "draft" },
				{ id: uuid(23), at: 4, ...base, steps: [step(2, "pending")], status: "draft" },
				{ id: uuid(24), at: 5, kind: "round", end: "plan-done" },
			],
		}),
	);
	assert.deepEqual(
		(await createGroupLogs(directory).read(uuid(7))).map(({ id }) => id),
		[uuid(23), uuid(24)],
	);
});
