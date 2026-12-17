import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createAutomation, latestScheduleSlot } from "../workbench/automation.mjs";
import {
	mergeBackground,
	mergeSubagents,
	recentBackground,
	summarizeBackground,
	summarizeSubagents,
} from "../workbench/background-tasks.mjs";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

async function until(check) {
	for (let i = 0; i < 200; i++) {
		const result = await check();
		if (result) return result;
		await delay(30);
	}
	throw new Error("等待操作收尾超时。");
}

const plan = {
	title: "汇总资料",
	workspaceId: "a",
	prompt: "检查工作区",
	frequency: "daily",
	time: "12:01",
	weekday: 0,
	writeMode: "read",
};

test("定时任务按本地日周时刻启动，在窗口内并发扫描也只派发一次", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "flower-automation-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	let now = +new Date(2026, 5, 3, 12, 0, 50);
	let ready = true;
	const launched = [];
	const options = {
		path: join(directory, "automation.json"),
		clock: () => now,
		workspace(id) {
			assert.equal(id, "a");
		},
		available: () => ready,
		async launch(run) {
			launched.push(run);
			return { requestId: "request" };
		},
		async abort() {},
		async recover() {},
		changed() {},
	};
	const first = createAutomation(options);
	const id = await first.savePlan(undefined, plan);
	assert.equal(
		latestScheduleSlot({ ...plan, frequency: "weekly", weekday: 3 }, +new Date(2026, 5, 4, 12)).at,
		+new Date(2026, 5, 3, 12, 1),
	);
	await first.tick();
	assert.deepEqual(launched, []);
	now += 15_000;
	await Promise.all([first.tick(), first.tick()]);
	assert.equal((await first.view()).runs[0]?.status, "running");
	assert.equal(launched.length, 1);
	const original = (await first.view()).runs[0];
	await first.finish(original.id, "succeeded", "检查通过", "request");
	first.close();
	now += 2 * 86400000;
	const second = createAutomation(options);
	await second.load();
	assert.deepEqual(
		(await second.view()).runs.map(({ status }) => status),
		["missed", "succeeded"],
	);
	await second.tick();
	assert.equal(launched.length, 1);
	ready = false;
	const waiting = await second.runNow(id);
	assert.equal((await second.view()).runs[0].status, "queued");
	await assert.rejects(second.runNow(id), /尚?在运行|仍在运行/);
	await second.cancel(waiting);
	assert.equal((await second.view()).runs[0].status, "cancelled");
	await second.enable(id, false);
	await second.remove(id);
	assert.deepEqual((await second.view()).plans, []);
	assert.equal((await second.view()).runs.length, 3);
	second.close();
});

test("空转收尾时同时扫描和手动入队，无须下一轮定时器即可派发", { timeout: 20000 }, async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "flower-automation-wake-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	let now = +new Date(2026, 5, 3, 12, 0, 50);
	const starts = [];
	const firstStart = Promise.withResolvers();
	const releaseFirst = Promise.withResolvers();
	const automation = createAutomation({
		path: join(directory, "automation.json"),
		clock: () => now,
		workspace() {},
		available: () => true,
		async launch(run) {
			starts.push(run);
			if (starts.length === 1) {
				firstStart.resolve();
				await releaseFirst.promise;
			}
			return { requestId: run.id };
		},
		async abort() {},
		async recover() {},
		changed() {},
	});
	const scheduled = await automation.savePlan(undefined, plan);
	const manual = await automation.savePlan(undefined, { ...plan, title: "另一项计划", time: "14:30" });
	const empty = automation.drain();
	now += 15_000;
	const tick = automation.tick();
	await firstStart.promise;
	const added = await automation.runNow(manual);
	try {
		assert.equal((await automation.view()).runs.find(({ id }) => id === added)?.status, "queued");
	} finally {
		releaseFirst.resolve();
	}
	await Promise.all([empty, tick]);
	assert.deepEqual(
		starts.map(({ plan }) => plan),
		[scheduled, manual],
	);
	assert.deepEqual(
		(await automation.view()).runs.map(({ status }) => status),
		["running", "running"],
	);
	automation.close();
});

/** 注入时钟的账本；launch 记录派发，失败时抛出 launchError。 */
function ledger(directory, extra = {}) {
	const state = { now: +new Date(2026, 11, 9, 9, 0, 10), launched: [], settled: [], launchError: undefined };
	const automation = createAutomation({
		path: join(directory, "automation.json"),
		clock: () => state.now,
		workspace() {},
		available: () => true,
		async launch(run) {
			if (state.launchError) throw new Error(state.launchError);
			state.launched.push(run);
			return { requestId: `request-${state.launched.length}` };
		},
		async abort() {},
		async recover() {},
		changed() {},
		settled: (run) => state.settled.push(run),
		...extra,
	});
	return { automation, state };
}

test("间隔与 Cron 计划按对齐时刻派发，视图带下次执行时刻，预览与保存用同一套校验", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "flower-automation-clock-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const { automation, state } = ledger(directory);
	const every = await automation.savePlan(undefined, { ...plan, frequency: "interval", every: 45, time: undefined });
	const weekdays = await automation.savePlan(undefined, {
		...plan,
		title: "工作日半点",
		frequency: "cron",
		cron: " */30  9-18 * * 1-5 ",
	});
	const view = await automation.view();
	const saved = view.plans.find(({ id }) => id === weekdays);
	assert.equal(saved.cron, "*/30 9-18 * * 1-5");
	assert.equal(saved.time, undefined);
	// 12 月 9 日周三 9:00:10，下一次是 9:30；间隔 45 分钟的下一次是 9:45。
	assert.equal(saved.next, +new Date(2026, 11, 9, 9, 30));
	assert.equal(view.plans.find(({ id }) => id === every).next, +new Date(2026, 11, 9, 9, 45));
	// 保存时刻的最近到期已记为游标，不会立即补跑 9:00。
	await automation.tick();
	assert.equal(state.launched.length, 0);
	state.now = +new Date(2026, 11, 9, 9, 30, 20);
	await automation.tick();
	assert.deepEqual(
		state.launched.map(({ plan }) => plan),
		[weekdays],
	);
	state.now = +new Date(2026, 11, 9, 9, 45, 5);
	await automation.tick();
	assert.deepEqual(
		state.launched.map(({ plan }) => plan),
		[weekdays, every],
	);
	await automation.enable(weekdays, false);
	assert.equal((await automation.view()).plans.find(({ id }) => id === weekdays).next, null);
	assert.deepEqual(automation.preview({ frequency: "interval", every: 720 }), [
		+new Date(2026, 11, 9, 12),
		+new Date(2026, 11, 10, 0),
		+new Date(2026, 11, 10, 12),
	]);
	assert.throws(() => automation.preview({ frequency: "cron", cron: "* * * * *" }), /两次执行至少间隔 5 分钟/);
	await assert.rejects(
		automation.savePlan(undefined, { ...plan, frequency: "cron", cron: "0 0 31 2 *" }),
		/5 年内不会执行/,
	);
	await assert.rejects(
		automation.savePlan(undefined, { ...plan, notify: { channel: "c", when: "sometimes" } }),
		/请选择有效的推送方式/,
	);
	automation.close();
});

test("执行记录按计划各保留 50 条已结束的，未结束的保留，旧格式计划照常派发", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "flower-automation-keep-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const path = join(directory, "automation.json");
	const run = (id, owner, status) => ({
		id,
		plan: owner,
		workspaceId: "a",
		title: owner,
		prompt: "x",
		writeMode: "read",
		at: 1,
		trigger: "manual",
		status,
	});
	const runs = [];
	for (let index = 0; index < 60; index++) runs.push(run(`busy-${index}`, "busy", "succeeded"));
	for (let index = 0; index < 60; index++) runs.push(run(`calm-${index}`, "calm", "failed"));
	// 启动时在途的记录补记为已中断，按已结束计数。
	runs.splice(3, 0, run("pending", "busy", "queued"));
	// 旧版本保存的每天计划：没有 next、notify 等新字段。
	const old = { ...plan, id: "calm", enabled: true, cursor: +new Date(2026, 11, 8, 12, 1) };
	await writeFile(path, JSON.stringify({ plans: [old], runs }));
	const { automation, state } = ledger(directory, { available: () => false });
	// 先在到期前加载，启动补算不会把 12:01 记为已错过。
	state.now = +new Date(2026, 11, 9, 12, 0, 50);
	await automation.load();
	state.now += 30_000;
	await automation.tick();
	const saved = JSON.parse(await readFile(path, "utf8")).runs;
	const kept = (owner) => saved.filter((entry) => entry.plan === owner && entry.status !== "queued").map(({ id }) => id);
	assert.deepEqual(
		kept("busy"),
		Array.from({ length: 50 }, (_, index) => `busy-${index + 10}`),
	);
	assert.equal(kept("calm").length, 50);
	assert.equal(kept("calm")[0], "calm-10");
	assert.equal(
		saved.some(({ id }) => id === "pending"),
		false,
	);
	// 旧计划 12:01 到期排进队列；未结束的记录不计入 50 条，calm 仍保留 50 条已结束的。
	assert.equal(saved.at(-1).plan, "calm");
	assert.equal(saved.at(-1).status, "queued");
	assert.equal(saved.filter(({ plan: owner }) => owner === "calm").length, 51);
	assert.equal(state.settled.length, 0);
	automation.close();
});

test("运行结束、启动失败与取消排队各回调一次，启动补记不回调；推送结果与运行中判断", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "flower-automation-settled-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const notify = { channel: "team", when: "failure" };
	let ready = true;
	const { automation, state } = ledger(directory, { available: () => ready });
	const id = await automation.savePlan(undefined, { ...plan, notify });
	assert.deepEqual((await automation.view()).plans[0].notify, notify);
	const first = await automation.runNow(id);
	await until(async () => (await automation.view()).runs[0].status === "running");
	assert.equal(automation.running(first), true);
	assert.equal(automation.running("missing"), false);
	await automation.finish(first, "succeeded", "完成", "request-1");
	await automation.finish(first, "failed", "重复", "request-1");
	assert.equal(automation.running(first), false);
	assert.deepEqual(
		state.settled.map(({ id: key, status, notify: setting }) => [key, status, setting]),
		[[first, "succeeded", notify]],
	);
	await automation.notePush(first, { ok: false, message: "推送渠道已删除。", at: 5 });
	const noted = (await automation.view()).runs.find(({ id: key }) => key === first);
	assert.deepEqual([noted.status, noted.push], ["succeeded", { ok: false, message: "推送渠道已删除。", at: 5 }]);
	assert.equal(state.settled.length, 1);

	state.launchError = "工作区已移除";
	const broken = await automation.runNow(id);
	await until(async () => (await automation.view()).runs[0].status === "failed");
	assert.deepEqual(state.settled.at(-1).id, broken);
	assert.equal(state.settled.at(-1).result, "工作区已移除");

	ready = false;
	const waiting = await automation.runNow(id);
	await automation.cancel(waiting);
	assert.deepEqual(
		state.settled.map(({ status }) => status),
		["succeeded", "failed", "cancelled"],
	);

	// 留一条运行中的记录，重启时补记为已中断，不回调。
	ready = true;
	state.launchError = undefined;
	const hanging = await automation.runNow(id);
	await until(async () => (await automation.view()).runs[0].status === "running");
	automation.close();
	const reopened = ledger(directory);
	await reopened.automation.load();
	assert.equal((await reopened.automation.view()).runs.find(({ id: key }) => key === hanging).status, "interrupted");
	assert.deepEqual(reopened.state.settled, []);
	reopened.automation.close();
});

test("执行者：计划与执行记录带伙伴，保存、立即执行与启用前核对，删伙伴只暂停它的计划", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "flower-automation-partner-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const partner = "11111111-2222-4333-8444-555555555555";
	const other = "66666666-7777-4888-9999-aaaaaaaaaaaa";
	const gone = new Set();
	const checked = [];
	const { automation, state } = ledger(directory, {
		executor(id) {
			checked.push(id);
			if (gone.has(id)) throw new Error("执行这项自动化的伙伴已删除，请重新选择。");
		},
	});
	for (const value of ["小审", 7, "", "11111111-2222-4333-8444-55555555555z"])
		await assert.rejects(automation.savePlan(undefined, { ...plan, partner: value }), /请选择有效的执行者。/);
	assert.deepEqual(checked, []);

	// 没有执行者的计划与执行记录不带这个键，与之前逐字相同。
	const flower = await automation.savePlan(undefined, plan);
	const own = await automation.savePlan(undefined, { ...plan, title: "伙伴巡检", partner });
	const another = await automation.savePlan(undefined, { ...plan, title: "另一位", partner: other });
	assert.deepEqual(checked, [partner, other]);
	const saved = JSON.parse(await readFile(join(directory, "automation.json"), "utf8"));
	assert.equal(
		Object.hasOwn(
			saved.plans.find(({ id }) => id === flower),
			"partner",
		),
		false,
	);
	assert.equal(saved.plans.find(({ id }) => id === own).partner, partner);

	const ordinary = await automation.runNow(flower);
	const run = await automation.runNow(own);
	await until(async () => (await automation.view()).runs.every(({ status }) => status === "running"));
	assert.equal(
		Object.hasOwn(
			state.launched.find(({ id }) => id === ordinary),
			"partner",
		),
		false,
	);
	assert.equal(state.launched.find(({ id }) => id === run).partner, partner);
	assert.deepEqual(checked, [partner, other, partner]);
	await automation.finish(run, "succeeded", "完成", "request-2");

	// 删伙伴：只暂停它执行且启用着的计划，执行者保留；之后启用与立即执行被拒，暂停照常。
	gone.add(partner);
	assert.equal(await automation.removePartner(partner), 1);
	assert.equal(await automation.removePartner(partner), 0);
	const plans = new Map((await automation.view()).plans.map((entry) => [entry.id, entry]));
	assert.deepEqual(
		[
			plans.get(own).enabled,
			plans.get(own).partner,
			plans.get(own).next,
			plans.get(another).enabled,
			plans.get(flower).enabled,
		],
		[false, partner, null, true, true],
	);
	await assert.rejects(automation.enable(own, true), /伙伴已删除/);
	await assert.rejects(automation.runNow(own), /伙伴已删除/);
	await automation.enable(own, false);
	assert.equal((await automation.view()).plans.find(({ id }) => id === own).enabled, false);
	await assert.rejects(automation.savePlan(own, { ...plan, title: "伙伴巡检", partner }), /伙伴已删除/);

	// 改选 Flower 保存后可以启用，执行者去掉。
	await automation.savePlan(own, { ...plan, title: "伙伴巡检" });
	await automation.enable(own, true);
	const revived = (await automation.view()).plans.find(({ id }) => id === own);
	assert.deepEqual([revived.enabled, Object.hasOwn(revived, "partner")], [true, false]);
	automation.close();
});

test("任务摘要只显示同一授权工作区，未恢复的在途状态有明确结果", () => {
	const snapshot = {
		requests: [
			{ requestId: "a", workspaceId: "w", status: "running", input: "任务", steps: [{ target: "读取文件" }] },
			{ requestId: "b", workspaceId: "other", status: "succeeded", text: "另一个工作区" },
			{ requestId: "c", workspaceId: "w", status: "running", input: "断线任务" },
		],
	};
	const rows = mergeBackground(summarizeBackground(snapshot), [{ id: "d", input: "待发送", createdAt: 30 }], {
		workspaceId: "w",
		active: new Set(["a"]),
		approvals: new Set(["a"]),
		questions: false,
		paused: true,
	});
	assert.deepEqual(
		recentBackground(rows).map(({ id, status }) => [id, status]),
		[
			["d", "paused"],
			["a", "waiting-approval"],
			["c", "interrupted"],
		],
	);
	assert.equal(rows.find(({ id }) => id === "a").progress, "读取文件");
});

test("后台任务只列后台子代理，按本次运行的子会话校正中断与待批准", () => {
	const link = (childId, role = "scout") => ({ sessionId: "p", runId: "r", toolCallId: "t", childId, role });
	const rows = summarizeSubagents({
		subagents: [
			{ link: link("a"), task: "前台任务", mode: "foreground", status: "running", createdAt: 1 },
			{ link: link("b"), title: " 汇总 ", task: "汇总资料", mode: "background", status: "running", createdAt: 2 },
			{ link: link("c", "worker"), task: "生成报告", mode: "background", status: "queued", createdAt: 3 },
			{ link: link("d"), task: "核对", mode: "background", status: "running", createdAt: 4 },
			{
				link: link("e"),
				task: "已结束",
				mode: "background",
				status: "failed",
				failure: { message: "模型请求未完成" },
				createdAt: 5,
				endedAt: 9,
			},
		],
	});
	assert.deepEqual(
		rows.map(({ id, kind, role, input, result, status, at }) => [id, kind, role, input, result, status, at]),
		[
			["b", "subagent", "scout", "汇总", "", "running", 2],
			["c", "subagent", "worker", "生成报告", "", "queued", 3],
			["d", "subagent", "scout", "核对", "", "running", 4],
			["e", "subagent", "scout", "已结束", "模型请求未完成", "failed", 9],
		],
	);
	assert.deepEqual(summarizeSubagents({}), []);
	assert.deepEqual(
		mergeSubagents(rows, { active: new Set(["b", "c"]), approvals: new Set(["c"]) }).map(({ id, status }) => [
			id,
			status,
		]),
		[
			["b", "running"],
			["c", "waiting-approval"],
			["d", "interrupted"],
			["e", "failed"],
		],
	);
});

test("自动化通过真实宿主与 pi 执行，后台记录关联会话，重启后保留结果", { timeout: 30000 }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-automation-ipc-"));
	const workspace = join(root, "验收工作区");
	await mkdir(workspace);
	const fixture = await startMockModel({ attachmentReply: () => ({ text: "合成自动化已运行。" }) });
	let desktop = await launchDesktop(root);
	t.after(async () => {
		await desktop.close();
		await fixture.close();
		await rm(root, { recursive: true, force: true });
	});
	await desktop.state((state) => state.ready);
	await desktop.api.saveModel({
		serviceId: "",
		name: "本机回环",
		baseUrl: fixture.baseUrl,
		modelId: fixture.modelId,
		apiKey: "",
	});
	desktop.choose(workspace);
	const selected = await desktop.api.chooseWorkspace();
	const initial = await desktop.api.state();
	const workspaceId = initial.draft.workspaceId;
	const planId = await desktop.api.saveAutomation(undefined, { ...plan, workspaceId, title: "系统检查" });
	const run = await desktop.api.runAutomation(planId);
	await desktop.event((event) => event.type === "terminal" && event.sessionId === run);
	// 成功的运行自动归档，右栏不列已归档会话；取消归档后在右栏可见。
	await until(async () => (await desktop.api.state()).sessions.find(({ id }) => id === run)?.archived);
	assert.equal(
		(await desktop.api.backgroundTasks()).some(({ id }) => id === run),
		false,
	);
	await desktop.api.manageSidebar("session", run, "archive", false);
	const task = await until(async () =>
		(await desktop.api.backgroundTasks()).find(({ id, status }) => id === run && status === "succeeded"),
	);
	assert.equal(task.session, run);
	assert.equal(task.workspace, "验收工作区");
	assert.match(task.result, /合成自动化/);
	assert.equal((await desktop.api.state()).selected, selected);
	await desktop.api.selectSession(run);
	assert.equal((await desktop.api.history(run))[0].text, "合成自动化已运行。");
	await desktop.close();
	desktop = await launchDesktop(root);
	await desktop.state((state) => state.ready);
	const result = (await desktop.api.backgroundTasks()).find(({ id }) => id === run);
	assert.equal(result.status, "succeeded");
	assert.equal((await desktop.api.automationState()).plans[0].id, planId);
	assert.equal((await desktop.api.automationState()).runs.length, 1);
});
