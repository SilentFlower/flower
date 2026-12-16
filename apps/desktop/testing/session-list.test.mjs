import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

// 组件只在使用时调用 DOM 工具，加载时提供同名替身即可测试纯逻辑。
function load() {
	const window = { flowerUI: { element() {}, icon() {}, button() {}, mark() {} } };
	runInNewContext(readFileSync(new URL("../workbench/ui/agent.js", import.meta.url), "utf8"), { window });
	return window.agentUI;
}

// 本机时间的某一时刻；测试进程的时区即本机时区。
const at = (year, month, day, hour = 12, minute = 0) => new Date(year, month - 1, day, hour, minute).getTime();
const now = at(2026, 12, 8, 15);
const arranged = (items, sort, moment = now) =>
	load()
		.arrangeSessions(items, sort, moment)
		.map(({ item, section }) => [item.id, section]);

test("按最近活动分为今天、昨天、近 7 天、更早，组内从新到旧，置顶单独在最前", () => {
	const items = [
		{ id: "早", createdAt: at(2026, 11, 1), activeAt: at(2026, 11, 8) },
		{ id: "今天早", createdAt: at(2026, 12, 1), activeAt: at(2026, 12, 8, 8) },
		{ id: "昨天", createdAt: at(2026, 12, 7, 9), activeAt: at(2026, 12, 7, 23, 59) },
		{ id: "五天前", createdAt: at(2026, 12, 3), activeAt: at(2026, 12, 3) },
		{ id: "今天晚", createdAt: at(2026, 12, 8, 1), activeAt: at(2026, 12, 8, 14) },
		{ id: "置顶", pinned: true, createdAt: at(2026, 10, 1), activeAt: at(2026, 10, 2) },
		{ id: "七天前", createdAt: at(2026, 12, 1), activeAt: at(2026, 12, 1, 23) },
	];
	assert.deepEqual(arranged(items, "activity"), [
		["置顶", "置顶"],
		["今天晚", "今天"],
		["今天早", "今天"],
		["昨天", "昨天"],
		["五天前", "近 7 天"],
		["七天前", "更早"],
		["早", "更早"],
	]);
	// 按创建时间排序时，分组也按创建日期，组内顺序随之变化。
	assert.deepEqual(arranged(items, "created"), [
		["置顶", "置顶"],
		["今天晚", "今天"],
		["昨天", "昨天"],
		["五天前", "近 7 天"],
		["今天早", "更早"],
		["七天前", "更早"],
		["早", "更早"],
	]);
});

test("没有时间的会话排在最后并保持原顺序，未来时刻归入今天，零点前后分属两天", () => {
	const items = [
		{ id: "旧甲" },
		{ id: "新", createdAt: at(2026, 12, 8, 9), activeAt: at(2026, 12, 8, 9) },
		{ id: "旧乙" },
		{ id: "未来", createdAt: at(2026, 12, 9, 9), activeAt: at(2026, 12, 9, 9) },
		// 只有创建时间时最近活动取创建时间。
		{ id: "只有创建", createdAt: at(2026, 12, 8, 10) },
	];
	assert.deepEqual(arranged(items, "activity"), [
		["未来", "今天"],
		["只有创建", "今天"],
		["新", "今天"],
		["旧甲", "更早"],
		["旧乙", "更早"],
	]);
	const midnight = at(2026, 12, 8, 0, 0);
	const edge = [
		{ id: "零点前", activeAt: midnight - 1000 },
		{ id: "零点后", activeAt: midnight + 1000 },
	];
	assert.deepEqual(arranged(edge, "activity", midnight + 2000), [
		["零点后", "今天"],
		["零点前", "昨天"],
	]);
});

test("工作区组头只给同名工作区补区分路径，逐级补到能区分为止", () => {
	const { workspaceLocation } = load();
	const windows = [
		{ workspace: "订单分析", path: "D:\\工作\\订单分析" },
		{ workspace: "资料", path: "D:\\项目甲\\阶段\\资料" },
		{ workspace: "资料", path: "D:\\项目乙\\阶段\\资料" },
	];
	// 名字唯一时不显示位置，完整路径只在悬停提示里。
	assert.equal(workspaceLocation(windows[0], windows), "");
	// 上一级同名（阶段）时再补一级，前面省略为「…」。
	assert.equal(workspaceLocation(windows[1], windows), "…\\项目甲\\阶段");
	assert.equal(workspaceLocation(windows[2], windows), "…\\项目乙\\阶段");
	const posix = [
		{ workspace: "notes", path: "/home/a/notes" },
		{ workspace: "notes", path: "/srv/notes" },
	];
	assert.equal(workspaceLocation(posix[0], posix), "…/a");
	assert.equal(workspaceLocation(posix[1], posix), "…/srv");
});

test("会话行尾的相对时间：now、分钟、小时、30 天内按天，再按月、年；排序结果带出所按的时间", () => {
	const { relativeTime, arrangeSessions } = load();
	const minute = 60000;
	const day = 24 * 60 * minute;
	const cases = [
		[0, "now", "刚刚"],
		[59 * 1000, "now", "刚刚"],
		[-5 * minute, "now", "刚刚"],
		[minute, "1m", "1 分钟前"],
		[6 * minute, "6m", "6 分钟前"],
		[59 * minute, "59m", "59 分钟前"],
		[60 * minute, "1h", "1 小时前"],
		[23 * 60 * minute + 59 * minute, "23h", "23 小时前"],
		[day, "1d", "1 天前"],
		[7 * day, "7d", "7 天前"],
		[29 * day, "29d", "29 天前"],
		[30 * day, "1mo", "1 个月前"],
		[364 * day, "12mo", "12 个月前"],
		[365 * day, "1y", "1 年前"],
		[800 * day, "2y", "2 年前"],
	];
	for (const [ago, short, spoken] of cases)
		assert.deepEqual({ ...relativeTime(now - ago, now) }, { short, spoken }, `${ago} 毫秒前`);
	// 行尾时间与分组用同一个时间：按最近活动时取 activeAt（缺失回落 createdAt），按创建时间时取 createdAt。
	const items = [
		{ id: "活动", createdAt: at(2026, 12, 1), activeAt: at(2026, 12, 8, 14) },
		{ id: "只有创建", createdAt: at(2026, 12, 2) },
		{ id: "无时间" },
	];
	const times = (sort) => arrangeSessions(items, sort, now).map(({ item, at: moment }) => [item.id, moment]);
	assert.deepEqual(times("activity"), [
		["活动", at(2026, 12, 8, 14)],
		["只有创建", at(2026, 12, 2)],
		["无时间", 0],
	]);
	assert.deepEqual(times("created"), [
		["只有创建", at(2026, 12, 2)],
		["活动", at(2026, 12, 1)],
		["无时间", 0],
	]);
});
