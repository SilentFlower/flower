/**
 * 自动化计划的触发时刻：每天、每周、固定间隔与五段 Cron，全部按本机钟点计算。
 * Main 的到期判断与计划表单的预览共用这里的结果，两边不会算出不同的时刻。
 */

/** 可选的间隔（分钟），都能整除一天，从本机零点起对齐。 */
export const intervals = [5, 10, 15, 20, 30, 45, 60, 120, 180, 240, 360, 480, 720];

const clockPattern = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
// 向前、向后查找触发日的范围：5 年，含闰日。
const horizon = 5 * 366;
const monthNames = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const dayNames = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
const cronFields = [
	{ label: "分钟", min: 0, max: 59 },
	{ label: "小时", min: 0, max: 23 },
	{ label: "日", min: 1, max: 31 },
	{ label: "月", min: 1, max: 12, names: monthNames, base: 1 },
	{ label: "星期", min: 0, max: 7, names: dayNames, base: 0 },
];

/** 一段 Cron 中的单个值：数字，或月份、星期的英文缩写。@returns {number | undefined} 无效时为 undefined */
function cronValue(text, field) {
	const named = field.names?.indexOf(text.toUpperCase());
	if (named !== undefined && named >= 0) return named + field.base;
	if (!/^\d{1,2}$/.test(text)) return undefined;
	const value = Number(text);
	return value >= field.min && value <= field.max ? value : undefined;
}

/** 解析一段 Cron：逗号分隔的 `*`、`n`、`a-b`，每项可带 `/步长`。@returns {Set<number>} 取值集合 */
function cronField(text, field) {
	const values = new Set();
	const invalid = () => new Error(`Cron 的「${field.label}」段无效：${text}。`);
	for (const item of text.split(",")) {
		const [range, step, extra] = item.split("/");
		if (extra !== undefined || (step !== undefined && !/^\d{1,2}$/.test(step))) throw invalid();
		const every = step === undefined ? 1 : Number(step);
		if (every < 1) throw invalid();
		let from = field.min;
		let to = field.max;
		if (range !== "*") {
			const [start, end, more] = range.split("-");
			if (more !== undefined) throw invalid();
			from = cronValue(start, field);
			// 「a/n」等同「a-最大值/n」。
			to = end === undefined ? (step === undefined ? from : field.max) : cronValue(end, field);
			if (from === undefined || to === undefined || from > to) throw invalid();
		}
		for (let value = from; value <= to; value += every) values.add(value);
	}
	// 星期 7 与 0 都是周日。
	if (field.label === "星期" && values.delete(7)) values.add(0);
	return values;
}

/**
 * 解析五段 Cron（分 时 日 月 星期）并检查两次触发至少相隔 5 分钟。
 * @param {string} text 已去除首尾空白、空白压成单个空格的表达式
 * @returns {{minutes: Set<number>, hours: Set<number>, days: Set<number>, months: Set<number>, weekdays: Set<number>, anyDay: boolean, anyWeekday: boolean}} 各段取值
 */
export function parseCron(text) {
	if (text.length > 100) throw new Error("Cron 表达式太长。");
	const parts = text ? text.split(" ") : [];
	if (parts.length !== 5) throw new Error("Cron 需要 5 段：分 时 日 月 星期。");
	const [minutes, hours, days, months, weekdays] = parts.map((part, index) => cronField(part, cronFields[index]));
	const sorted = [...minutes].sort((a, b) => a - b);
	const close = sorted.some((value, index) => index > 0 && value - sorted[index - 1] < 5);
	// 相邻两个小时都触发时，上一小时的最后一次与下一小时的第一次也要相隔 5 分钟；23 点与 0 点视为相邻。
	const adjacent = [...hours].some((hour) => hours.has((hour + 1) % 24));
	if (close || (adjacent && sorted[0] + 60 - sorted.at(-1) < 5)) throw new Error("两次执行至少间隔 5 分钟。");
	// 与常见 Cron 相同：日、星期两段都有限定时任一满足即可；以 * 开头的段视为不限定，这时两段都要满足。
	return {
		minutes,
		hours,
		days,
		months,
		weekdays,
		anyDay: parts[2].startsWith("*"),
		anyWeekday: parts[4].startsWith("*"),
	};
}

/** 间隔与 Cron 的触发规则：一天中的钟点（分钟数，升序）与某一天是否触发。 */
function clockRule(plan) {
	if (plan.frequency === "interval")
		return { times: Array.from({ length: 1440 / plan.every }, (_, index) => index * plan.every), day: () => true };
	const cron = parseCron(plan.cron);
	const ascending = (values) => [...values].sort((a, b) => a - b);
	const minutes = ascending(cron.minutes);
	return {
		times: ascending(cron.hours).flatMap((hour) => minutes.map((minute) => hour * 60 + minute)),
		day(date) {
			if (!cron.months.has(date.getMonth() + 1)) return false;
			const day = cron.days.has(date.getDate());
			const weekday = cron.weekdays.has(date.getDay());
			return cron.anyDay || cron.anyWeekday ? day && weekday : day || weekday;
		},
	};
}

/** 某天的本机钟点；夏令时跳过的钟点不存在（Date 会顺延一小时），这样的时刻不触发。@returns {number | undefined} 毫秒时间戳 */
function clockAt(date, minutes) {
	const at = new Date(date.getFullYear(), date.getMonth(), date.getDate(), Math.floor(minutes / 60), minutes % 60);
	return at.getHours() * 60 + at.getMinutes() === minutes ? at.getTime() : undefined;
}

/** 间隔与 Cron 在 now 之后的第一个时刻，5 年内没有时为 undefined。 */
function ruleAfter({ times, day }, now) {
	const start = new Date(now);
	for (let offset = 0; offset <= horizon; offset++) {
		const date = new Date(start.getFullYear(), start.getMonth(), start.getDate() + offset);
		if (!day(date)) continue;
		for (const minutes of times) {
			const at = clockAt(date, minutes);
			if (at !== undefined && at > now) return at;
		}
	}
}

/** 每天、每周计划在 now 之后的下一次：恰好等于 now 的钟点已到期，顺延一个周期。 */
function clockAfter({ frequency, weekday, time }, now) {
	const date = new Date(now);
	const [hour, minute] = time.split(":").map(Number);
	const offset = frequency === "weekly" ? (weekday - date.getDay() + 7) % 7 : 0;
	date.setDate(date.getDate() + offset);
	date.setHours(hour, minute, 0, 0);
	if (date.getTime() <= now) {
		date.setDate(date.getDate() + (frequency === "weekly" ? 7 : 1));
		date.setHours(hour, minute, 0, 0);
	}
	return date.getTime();
}

/**
 * 求给定本地时刻最近一次到期的计划时刻。
 * @param plan 计划的时间字段
 * @param now 当前毫秒时间戳
 * @returns 最近的到期时间和是否为有效本地钟点；Cron 5 年内没有到期时为 `{ at: 0, valid: false }`
 */
export function latestScheduleSlot(plan, now) {
	if (plan.frequency === "interval" || plan.frequency === "cron") {
		const { times, day } = clockRule(plan);
		const start = new Date(now);
		for (let offset = 0; offset <= horizon; offset++) {
			const date = new Date(start.getFullYear(), start.getMonth(), start.getDate() - offset);
			if (!day(date)) continue;
			for (let index = times.length - 1; index >= 0; index--) {
				const at = clockAt(date, times[index]);
				if (at !== undefined && at <= now) return { at, valid: true };
			}
		}
		return { at: 0, valid: false };
	}
	const date = new Date(now);
	const [hour, minute] = plan.time.split(":").map(Number);
	const offset = plan.frequency === "weekly" ? (date.getDay() + 7 - plan.weekday) % 7 : 0;
	date.setDate(date.getDate() - offset);
	date.setHours(hour, minute, 0, 0);
	if (date.getTime() > now) {
		date.setDate(date.getDate() - (plan.frequency === "weekly" ? 7 : 1));
		date.setHours(hour, minute, 0, 0);
	}
	return { at: date.getTime(), valid: date.getHours() === hour && date.getMinutes() === minute };
}

/**
 * 计划在 now 之后的若干次执行时刻（本机时间），严格晚于 now。
 * @param plan 计划的时间字段
 * @param {number} now 当前毫秒时间戳
 * @param {number} [count] 个数
 * @returns {number[]} 毫秒时间戳；Cron 5 年内不再触发时可能少于 count 个
 */
export function nextRuns(plan, now, count = 1) {
	const rule = plan.frequency === "interval" || plan.frequency === "cron" ? clockRule(plan) : undefined;
	const runs = [];
	let at = now;
	while (runs.length < count) {
		at = rule ? ruleAfter(rule, at) : clockAfter(plan, at);
		if (at === undefined) break;
		runs.push(at);
	}
	return runs;
}

/**
 * 校验并规范化计划的时间字段。
 * @param input 表单提交的 frequency、time、weekday、every、cron
 * @param {number} now 当前毫秒时间戳，用于检查 Cron 5 年内是否会执行
 * @returns 只含对应频率字段的对象；每天的计划 weekday 记为 0，与旧版本保存的格式相同
 */
export function scheduleFields(input, now) {
	const { frequency, time, weekday, every, cron } = input ?? {};
	if (frequency === "daily" || frequency === "weekly") {
		if (
			typeof time !== "string" ||
			!clockPattern.test(time) ||
			(frequency === "weekly" && (!Number.isInteger(weekday) || weekday < 0 || weekday > 6))
		)
			throw new Error("请填写有效的标题、工作区、任务和执行时刻。");
		return { frequency, time, weekday: frequency === "weekly" ? weekday : 0 };
	}
	if (frequency === "interval") {
		if (!intervals.includes(every)) throw new Error("请选择有效的间隔。");
		return { frequency, every };
	}
	if (frequency === "cron") {
		if (typeof cron !== "string") throw new Error("Cron 需要 5 段：分 时 日 月 星期。");
		const plan = { frequency, cron: cron.trim().replace(/\s+/g, " ") };
		if (!nextRuns(plan, now).length) throw new Error("这个 Cron 在 5 年内不会执行。");
		return plan;
	}
	throw new Error("请选择执行频率。");
}
