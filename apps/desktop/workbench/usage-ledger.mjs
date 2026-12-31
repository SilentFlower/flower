import { rm } from "node:fs/promises";
import { join } from "node:path";
import { readJson, writeJson } from "./storage.mjs";

const ranges = new Set(["today", "7d", "30d", "all"]);
const fields = ["input", "cacheRead", "cacheWrite", "output", "reasoning"];
const sessionPattern = /^[\w-]{1,80}$/;

/** 本机日期键。@param {number} ms 毫秒时间戳 @returns {string} 形如 2026-12-10 */
export function dateKey(ms) {
	const date = new Date(ms);
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** 把日期键前后移动若干天，按本机日历计算，跨夏令时也不会错日。 */
function shiftKey(key, days) {
	const [year, month, day] = key.split("-").map(Number);
	return dateKey(new Date(year, month - 1, day + days).getTime());
}

function count(value) {
	return Number.isFinite(value) && value > 0 ? value : 0;
}

function emptyTotals() {
	return Object.fromEntries(fields.map((field) => [field, 0]));
}

/**
 * 把一次请求的自带联网搜索并入本轮：次数累加，搜索词与来源去重后各保留前 10、20 条。
 * @param {object} turn 本轮累计用量
 * @param {{count: number, queries: string[], sources: {title: string, url: string}[]} | undefined} search 本次搜索
 * @returns {void}
 */
function mergeSearch(turn, search) {
	if (!search || !(count(search.count) > 0)) return;
	turn.search ??= { count: 0, queries: [], sources: [] };
	turn.search.count += count(search.count);
	for (const query of Array.isArray(search.queries) ? search.queries : [])
		if (typeof query === "string" && !turn.search.queries.includes(query) && turn.search.queries.length < 10)
			turn.search.queries.push(query);
	for (const source of Array.isArray(search.sources) ? search.sources : [])
		if (
			typeof source?.url === "string" &&
			!turn.search.sources.some(({ url }) => url === source.url) &&
			turn.search.sources.length < 20
		)
			turn.search.sources.push({ title: String(source.title ?? source.url), url: source.url });
}

/**
 * 模型用量账本：按天汇总的统计与按会话保存的每轮用量。
 * 统计写在 `<资料目录>/usage.json`，删除会话不影响；每轮用量写在 `sessions/usage/<会话>.json`，随会话删除。
 * 每次记账后立即写盘，同一文件串行写入；文件损坏时按空账本处理并调用 onError。
 * @param {{directory: string, sessionsDirectory: string, now?: () => number, onError?: (path: string) => void, adopt?: (data: object) => object}} options
 * 资料目录、会话目录、可替换的时钟、读写失败回调，以及读入统计后先整理一遍的函数（企业改名时合并旧名字）
 * @returns 记账、读取每轮用量与统计、删除会话及等待写盘的入口
 */
export function createUsageLedger({ directory, sessionsDirectory, now = Date.now, onError, adopt = (data) => data }) {
	const statsPath = join(directory, "usage.json");
	const sessionPath = (id) => join(sessionsDirectory, "usage", `${id}.json`);
	let statsData;
	const sessions = new Map();
	const removed = new Set();
	const writes = new Map();

	async function load(path, valid, empty) {
		try {
			const stored = await readJson(path);
			if (stored === undefined) return empty();
			if (valid(stored)) return stored;
		} catch {
			// 损坏的文件按空账本处理，下一次记账时覆盖。
		}
		onError?.(path);
		return empty();
	}

	function stats() {
		statsData ??= load(
			statsPath,
			(stored) => stored?.version === 1 && stored.days && typeof stored.days === "object",
			() => ({ version: 1, days: {} }),
		).then(adopt);
		return statsData;
	}

	function session(id) {
		if (!sessions.has(id)) {
			sessions.set(
				id,
				load(
					sessionPath(id),
					(stored) => stored?.version === 1 && stored.requests && typeof stored.requests === "object",
					() => ({ version: 1, requests: {} }),
				),
			);
		}
		return sessions.get(id);
	}

	// 写入时才序列化，排在后面的写入总是落最新状态。
	function save(path, value) {
		const next = (writes.get(path) ?? Promise.resolve()).then(() => writeJson(path, value)).catch(() => onError?.(path));
		writes.set(path, next);
	}

	return {
		/**
		 * 记一次模型调用。
		 * @param {{owner?: {session: string, requestId: string}, subagent?: boolean, service: string, model: string,
		 * currency?: string, usage: object, outputMs?: number, search?: object}} entry 归属轮次、是否来自子代理、服务名称、模型、
		 * 单价币种（没有单价时缺省）、pi 用量、输出用时与服务商自带搜索（次数、搜索词与来源）
		 * @returns {Promise<object|undefined>} 归属轮次累计后的用量，没有归属时为空
		 */
		async add({ owner, subagent, service, model, currency, usage, outputMs, search }) {
			const amounts = Object.fromEntries(fields.map((field) => [field, count(usage?.[field])]));
			// 没有单价时 pi 算出的费用为 0，不归入任何币种。
			const cost = currency ? count(usage?.cost?.total) : 0;
			const data = await stats();
			data.since ??= now();
			const date = dateKey(now());
			data.days[date] ??= {};
			const key = [service, model, currency ?? ""].join("\u0000");
			data.days[date][key] ??= { calls: 0, ...emptyTotals(), cost: 0 };
			const total = data.days[date][key];
			total.calls++;
			for (const field of fields) total[field] += amounts[field];
			total.cost += cost;
			save(statsPath, data);
			if (!owner || !sessionPattern.test(owner.session) || removed.has(owner.session)) return undefined;
			const record = await session(owner.session);
			if (removed.has(owner.session)) return undefined;
			record.requests[owner.requestId] ??= {
				calls: 0,
				subagentCalls: 0,
				...emptyTotals(),
				outputMs: 0,
				models: [],
				costs: {},
			};
			const turn = record.requests[owner.requestId];
			turn.calls++;
			if (subagent) turn.subagentCalls++;
			for (const field of fields) turn[field] += amounts[field];
			turn.outputMs += count(outputMs);
			if (model && !turn.models.includes(model)) turn.models.push(model);
			if (currency) turn.costs[currency] = (turn.costs[currency] ?? 0) + cost;
			mergeSearch(turn, search);
			save(sessionPath(owner.session), record);
			return structuredClone(turn);
		},

		/** 读取会话的每轮用量。@param {string} id 会话 ID @returns {Promise<object>} requestId → 累计用量 */
		async requests(id) {
			if (!sessionPattern.test(id) || removed.has(id)) return {};
			return structuredClone((await session(id)).requests);
		},

		/**
		 * 按时间段汇总统计。
		 * @param {"today"|"7d"|"30d"|"all"} range 时间段，按本机日期划分
		 * @returns {Promise<object>} 起始时间、总 tokens、按币种的费用、柱状图序列（今天没有）与按模型的明细
		 */
		async stats(range) {
			if (!ranges.has(range)) throw new Error("无效的统计时间段。");
			const data = await stats();
			const today = dateKey(now());
			const days = Object.keys(data.days).sort();
			const from =
				range === "today"
					? today
					: range === "7d"
						? shiftKey(today, -6)
						: range === "30d"
							? shiftKey(today, -29)
							: (days[0] ?? today);
			const tokensOf = (entry) => entry.input + entry.cacheRead + entry.cacheWrite + entry.output;
			const costs = {};
			const models = new Map();
			const byDay = new Map();
			let tokens = 0;
			for (const key of days) {
				if (key < from || key > today) continue;
				for (const [name, entry] of Object.entries(data.days[key])) {
					const [service, model, currency] = name.split("\u0000");
					const used = tokensOf(entry);
					tokens += used;
					byDay.set(key, (byDay.get(key) ?? 0) + used);
					if (currency) costs[currency] = (costs[currency] ?? 0) + entry.cost;
					const id = `${service}\u0000${model}`;
					const row = models.get(id) ?? { service, model, calls: 0, ...emptyTotals(), costs: {} };
					row.calls += entry.calls;
					for (const field of fields) row[field] += entry[field];
					if (currency) row.costs[currency] = (row.costs[currency] ?? 0) + entry.cost;
					models.set(id, row);
				}
			}
			let series;
			if (range !== "today") {
				series = [];
				for (let key = from; key <= today; key = shiftKey(key, 1)) {
					series.push({ label: key.slice(5), tokens: byDay.get(key) ?? 0 });
				}
				// 「全部」跨度超过 60 天时按月汇总，柱条仍能看清。
				if (range === "all" && series.length > 60) {
					const months = new Map();
					for (let key = from; key <= today; key = shiftKey(key, 1)) {
						const month = key.slice(0, 7);
						months.set(month, (months.get(month) ?? 0) + (byDay.get(key) ?? 0));
					}
					series = [...months].map(([label, value]) => ({ label, tokens: value }));
				}
			}
			return {
				since: data.since,
				tokens,
				costs: Object.entries(costs).map(([currency, amount]) => ({ currency, amount })),
				series,
				models: [...models.values()].sort((a, b) => tokensOf(b) - tokensOf(a)),
			};
		},

		/**
		 * 分叉会话时把保留轮次的每轮用量复制到新会话，统计不变（这些调用已计过一次）。
		 * @param {string} source 原会话 ID
		 * @param {string} target 新会话 ID
		 * @param {string[]} requestIds 新会话保留的请求
		 * @returns {Promise<void>} 新会话的用量文件写盘后兑现
		 */
		async copy(source, target, requestIds) {
			if (![source, target].every((id) => sessionPattern.test(id)) || removed.has(source) || removed.has(target)) return;
			const from = (await session(source)).requests;
			const kept = requestIds.filter((requestId) => from[requestId]);
			if (!kept.length) return;
			const record = await session(target);
			for (const requestId of kept) record.requests[requestId] = structuredClone(from[requestId]);
			const path = sessionPath(target);
			save(path, record);
			await writes.get(path);
		},

		/** 删除会话的每轮用量，统计不变。之后到达的同一会话用量只计入统计。@param {string[]} ids 会话 ID @returns {Promise<void>} */
		async remove(ids) {
			for (const id of ids) {
				if (!sessionPattern.test(id)) continue;
				removed.add(id);
				sessions.delete(id);
				const path = sessionPath(id);
				await writes.get(path);
				writes.delete(path);
				await rm(path, { force: true });
			}
		},

		/** 等待已排队的写盘完成。@returns {Promise<void>} */
		async flush() {
			await Promise.all(writes.values());
		},
	};
}
