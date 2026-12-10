import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { latestScheduleSlot, nextRuns, parseCron, scheduleFields } from "../workbench/automation-schedule.mjs";

function load() {
	const window = {};
	runInNewContext(readFileSync(new URL("../workbench/ui/workbench-automation.js", import.meta.url), "utf8"), {
		window,
		Intl,
	});
	return window.flowerSchedule;
}

// 2026-12-09 是周三；用本机时间构造，和计划按本机时间执行一致。
const at = (month, day, hour, minute = 0) => new Date(2026, month - 1, day, hour, minute).getTime();
const next = (plan, now) => nextRuns(plan, now)[0];
const cron = (text) => ({ frequency: "cron", cron: text });

test("每天的计划：当前时刻之前、之后与恰好等于", () => {
	const plan = { frequency: "daily", weekday: 0, time: "09:00" };
	assert.equal(next(plan, at(12, 9, 8, 59)), at(12, 9, 9));
	assert.equal(next(plan, at(12, 9, 9, 30)), at(12, 10, 9));
	// 恰好等于的钟点已经到期，与 latestScheduleSlot 一致，下一次顺延一天。
	assert.equal(next(plan, at(12, 9, 9)), at(12, 10, 9));
	assert.equal(next(plan, at(12, 31, 23, 59)), new Date(2027, 0, 1, 9).getTime());
	assert.deepEqual(latestScheduleSlot(plan, at(12, 9, 9)), { at: at(12, 9, 9), valid: true });
	assert.deepEqual(latestScheduleSlot(plan, at(12, 9, 8, 59)), { at: at(12, 8, 9), valid: true });
	assert.deepEqual(nextRuns(plan, at(12, 9, 10), 3), [at(12, 10, 9), at(12, 11, 9), at(12, 12, 9)]);
});

test("每周的计划：本周之内、跨周与跨月", () => {
	const friday = { frequency: "weekly", weekday: 5, time: "17:30" };
	assert.equal(next(friday, at(12, 9, 10)), at(12, 11, 17, 30));
	assert.equal(next(friday, at(12, 11, 18)), at(12, 18, 17, 30));
	const monday = { frequency: "weekly", weekday: 1, time: "09:05" };
	assert.equal(next(monday, at(11, 30, 10)), at(12, 7, 9, 5));
	const sunday = { frequency: "weekly", weekday: 0, time: "08:00" };
	assert.equal(next(sunday, at(12, 26, 9)), at(12, 27, 8));
	assert.equal(latestScheduleSlot(friday, at(12, 9, 10)).at, at(12, 4, 17, 30));
});

test("间隔：从本机零点起对齐，跨日接次日零点", () => {
	const plan = { frequency: "interval", every: 45 };
	assert.deepEqual(nextRuns(plan, at(12, 9, 0, 0), 3), [at(12, 9, 0, 45), at(12, 9, 1, 30), at(12, 9, 2, 15)]);
	// 一天最后一个时刻是 23:15，之后是次日零点。
	assert.deepEqual(nextRuns(plan, at(12, 9, 23, 10), 2), [at(12, 9, 23, 15), at(12, 10, 0, 0)]);
	assert.deepEqual(latestScheduleSlot(plan, at(12, 9, 1, 29)), { at: at(12, 9, 0, 45), valid: true });
	assert.deepEqual(latestScheduleSlot(plan, at(12, 9, 1, 30)), { at: at(12, 9, 1, 30), valid: true });
	assert.equal(latestScheduleSlot(plan, at(12, 10, 0, 10)).at, at(12, 10, 0, 0));
	const twice = { frequency: "interval", every: 720 };
	assert.deepEqual(nextRuns(twice, at(12, 9, 13), 3), [at(12, 10, 0), at(12, 10, 12), at(12, 11, 0)]);
	assert.equal(latestScheduleSlot(twice, at(12, 9, 11, 59)).at, at(12, 9, 0));
});

test("Cron：列表、范围、步长、英文缩写与星期 7", () => {
	const parsed = parseCron("0,15 9-11/2 1 JAN-mar mon,WED,7");
	assert.deepEqual([...parsed.minutes], [0, 15]);
	assert.deepEqual([...parsed.hours], [9, 11]);
	assert.deepEqual([...parsed.months], [1, 2, 3]);
	assert.deepEqual([...parsed.weekdays].sort(), [0, 1, 3]);
	assert.deepEqual([...parseCron("5/20 * * * *").minutes], [5, 25, 45]);
	assert.deepEqual([...parseCron("0 0 * * 5-7").weekdays].sort(), [0, 5, 6]);
	// 工作日 9:00–18:30 每半小时。
	const workday = cron("*/30 9-18 * * 1-5");
	assert.deepEqual(nextRuns(workday, at(12, 9, 18, 10), 3), [at(12, 9, 18, 30), at(12, 10, 9), at(12, 10, 9, 30)]);
	// 12 月 11 日周五 18:30 之后是下周一 9:00。
	assert.equal(next(workday, at(12, 11, 18, 30)), at(12, 14, 9));
	assert.deepEqual(latestScheduleSlot(workday, at(12, 13, 12)), { at: at(12, 11, 18, 30), valid: true });
	// 跨月向前查找。
	assert.equal(latestScheduleSlot(cron("0 8 28 * *"), at(12, 9, 10)).at, at(11, 28, 8));
});

test("Cron：日与星期两段都有限定时任一满足，以 * 开头视为不限定", () => {
	// 每月 1 日或每周一。
	const either = cron("0 9 1 * 1");
	assert.deepEqual(nextRuns(either, at(11, 29, 10), 3), [at(11, 30, 9), at(12, 1, 9), at(12, 7, 9)]);
	// */2 开头视为不限定：单数日且是周一才触发。
	const both = cron("0 9 */2 * 1");
	assert.equal(next(both, at(12, 1, 10)), at(12, 7, 9));
	assert.equal(next(both, at(12, 7, 10)), at(12, 21, 9));
});

test("Cron：间隔少于 5 分钟、不会执行、格式错误时说明原因", () => {
	const reject = (text, message) => assert.throws(() => scheduleFields(cron(text), at(12, 9, 10)), message, text);
	reject("* * * * *", /两次执行至少间隔 5 分钟/);
	reject("*/2 * * * *", /两次执行至少间隔 5 分钟/);
	reject("0,3 * * * *", /两次执行至少间隔 5 分钟/);
	// 9:58 与 10:00 只差 2 分钟。
	reject("0,58 9,10 * * *", /两次执行至少间隔 5 分钟/);
	reject("58,0 23,0 * * *", /两次执行至少间隔 5 分钟/);
	assert.equal(scheduleFields(cron("0,58 9 * * *"), at(12, 9, 10)).cron, "0,58 9 * * *");
	assert.equal(scheduleFields(cron("*/5 * * * *"), at(12, 9, 10)).cron, "*/5 * * * *");
	reject("0 0 31 2 *", /这个 Cron 在 5 年内不会执行。/);
	reject("1 2 3", /Cron 需要 5 段：分 时 日 月 星期。/);
	reject("", /Cron 需要 5 段/);
	reject("60 * * * *", /Cron 的「分钟」段无效：60。/);
	reject("0 24 * * *", /Cron 的「小时」段无效：24。/);
	reject("0 0 0 * *", /Cron 的「日」段无效：0。/);
	reject("0 0 * 13 *", /Cron 的「月」段无效：13。/);
	reject("0 0 * * 8", /Cron 的「星期」段无效：8。/);
	reject("0 0 * * MON-", /Cron 的「星期」段无效：MON-。/);
	reject("0 5-1 * * *", /Cron 的「小时」段无效：5-1。/);
	reject("*/0 * * * *", /Cron 的「分钟」段无效：\*\/0。/);
	reject("0 0 1,,2 * *", /Cron 的「日」段无效：1,,2。/);
	reject(`0 0 ${"1,".repeat(50)}1 * *`, /Cron 表达式太长。/);
	// 多余空白压成一个。
	assert.equal(scheduleFields(cron("  0   9 * *  1-5 "), at(12, 9, 10)).cron, "0 9 * * 1-5");
});

test("时间字段：四种频率的规范化与错误", () => {
	const now = at(12, 9, 10);
	assert.deepEqual(scheduleFields({ frequency: "daily", time: "09:00", weekday: 3, every: 5 }, now), {
		frequency: "daily",
		time: "09:00",
		weekday: 0,
	});
	assert.deepEqual(scheduleFields({ frequency: "interval", every: 30, time: "09:00" }, now), {
		frequency: "interval",
		every: 30,
	});
	assert.throws(() => scheduleFields({ frequency: "interval", every: 7 }, now), /请选择有效的间隔。/);
	assert.throws(() => scheduleFields({ frequency: "hourly" }, now), /请选择执行频率。/);
	assert.throws(() => scheduleFields({ frequency: "weekly", time: "09:00", weekday: 7 }, now), /执行时刻/);
	assert.throws(() => scheduleFields({ frequency: "daily", time: "9:00" }, now), /执行时刻/);
});

test("夏令时：跳过的钟点不触发，间隔照常按本机钟点对齐", { skip: process.platform === "win32" }, () => {
	// 在纽约时区的子进程中计算：2027-03-14 02:00 拨到 03:00。
	const module = fileURLToPath(new URL("../workbench/automation-schedule.mjs", import.meta.url));
	const script = `
		const { nextRuns, latestScheduleSlot } = await import(${JSON.stringify(module)});
		const local = (d, h, m = 0) => new Date(2027, 2, d, h, m).getTime();
		const clock = (value) => { const date = new Date(value); return date.getDate() + " " + date.getHours() + ":" + date.getMinutes(); };
		console.log(JSON.stringify({
			cron: nextRuns({ frequency: "cron", cron: "30 2 * * *" }, local(13, 12), 2).map(clock),
			interval: nextRuns({ frequency: "interval", every: 60 }, local(14, 0, 30), 3).map(clock),
			latest: clock(latestScheduleSlot({ frequency: "interval", every: 60 }, local(14, 3, 10)).at),
		}));`;
	const output = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
		env: { ...process.env, TZ: "America/New_York" },
		encoding: "utf8",
	});
	assert.deepEqual(JSON.parse(output), {
		// 14 日的 2:30 不存在，跳过。
		cron: ["15 2:30", "16 2:30"],
		interval: ["14 1:0", "14 3:0", "14 4:0"],
		latest: "14 3:0",
	});
});

test("下次与上次执行的写法：今天、明天、昨天、7 天内写星期，更远写日期", () => {
	const { whenText, dayLabel } = load();
	const now = at(12, 9, 16, 40);
	assert.equal(whenText(at(12, 9, 17, 30), now), "今天 17:30");
	assert.equal(whenText(at(12, 10, 9), now), "明天 09:00");
	assert.equal(whenText(at(12, 8, 15, 10), now), "昨天 15:10");
	assert.equal(whenText(at(12, 11, 17, 30), now), "周五 17:30");
	assert.equal(whenText(at(12, 16, 9), now), "12 月 16 日 09:00");
	assert.equal(whenText(at(12, 2, 9), now), "12 月 2 日 09:00");
	assert.equal(dayLabel(at(12, 9, 1), now), "今天");
	assert.equal(dayLabel(at(12, 8, 23), now), "昨天");
	assert.equal(dayLabel(at(12, 5, 12), now), "12 月 5 日 周六");
});
