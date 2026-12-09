import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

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

test("每天的计划：当前时刻之前、之后与恰好等于", () => {
	const { nextRun } = load();
	const plan = { frequency: "daily", weekday: 0, time: "09:00" };
	assert.equal(nextRun(plan, at(12, 9, 8, 59)), at(12, 9, 9));
	assert.equal(nextRun(plan, at(12, 9, 9, 30)), at(12, 10, 9));
	// 恰好等于的钟点已经到期，与 Main 的 latestScheduleSlot 一致，下一次顺延一天。
	assert.equal(nextRun(plan, at(12, 9, 9)), at(12, 10, 9));
	assert.equal(nextRun(plan, at(12, 31, 23, 59)), new Date(2027, 0, 1, 9).getTime());
});

test("每周的计划：本周之内、跨周与跨月", () => {
	const { nextRun } = load();
	const friday = { frequency: "weekly", weekday: 5, time: "17:30" };
	assert.equal(nextRun(friday, at(12, 9, 10)), at(12, 11, 17, 30));
	assert.equal(nextRun(friday, at(12, 11, 18)), at(12, 18, 17, 30));
	const monday = { frequency: "weekly", weekday: 1, time: "09:05" };
	assert.equal(nextRun(monday, at(11, 30, 10)), at(12, 7, 9, 5));
	const sunday = { frequency: "weekly", weekday: 0, time: "08:00" };
	assert.equal(nextRun(sunday, at(12, 26, 9)), at(12, 27, 8));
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
