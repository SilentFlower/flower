import { randomUUID } from "node:crypto";
import { checkedFinish, checkedTodos, todoStatuses } from "./goal-tools.mjs";

/** 自动续出的一轮在对话里的原话。 */
export const goalInput = "继续目标";
/** 开关打开时的缺省上限：不限 tokens。轮数不设上限，与 Codex 相同。 */
export const defaultGoalLimit = Object.freeze({});

const statuses = ["active", "paused", "complete", "blocked", "limited"];
// 计划卡转来的目标带计划全文（正文最多 20000 字符）。
const objectiveLimit = 24000;
const tokenRange = [10_000, 100_000_000];
const todoMarks = { pending: "[ ]", active: "[~]", done: "[x]" };

function count(value) {
	return Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * 校验上限：只有 tokens 预算，可缺省（不限）或 1 万–1 亿。
 * @param {unknown} value { tokens? }
 * @returns {{tokens?: number}} 上限
 */
export function goalLimit(value) {
	const plain = value && typeof value === "object" && !Array.isArray(value);
	const tokens = plain ? value.tokens : undefined;
	if (
		!plain ||
		Object.keys(value).some((key) => key !== "tokens") ||
		(tokens !== undefined && (!Number.isInteger(tokens) || tokens < tokenRange[0] || tokens > tokenRange[1]))
	)
		throw new Error("无效的目标上限。");
	return tokens === undefined ? {} : { tokens };
}

function storedLimit(value) {
	// 0.1.14 之前的上限以轮数为主：读盘时去掉轮数，tokens 预算保留。
	const plain = value && typeof value === "object" && !Array.isArray(value);
	const { rounds: _rounds, ...rest } = plain ? value : {};
	try {
		return goalLimit(plain ? rest : value);
	} catch {
		return undefined;
	}
}

/** 读取开关打开时待发的上限，不合法时按开关关闭。@param {unknown} value 会话记录的 goalDraft @returns {object | undefined} 上限 */
export function storedGoalDraft(value) {
	return storedLimit(value);
}

/**
 * 读取会话记录中的目标，不合法时按没有目标处理。上次运行已结束，进行中的目标不会自己接着做，转为已暂停。
 * @param {unknown} value 会话记录的 goal
 * @returns {object | undefined} 目标
 */
export function restoredGoal(value) {
	if (!value || typeof value !== "object") return undefined;
	const limit = storedLimit(value.limit);
	const base = storedLimit(value.base);
	if (
		typeof value.id !== "string" ||
		!value.id ||
		typeof value.objective !== "string" ||
		!value.objective.trim() ||
		value.objective.length > objectiveLimit ||
		!statuses.includes(value.status) ||
		!limit ||
		!base
	)
		return undefined;
	const todos = Array.isArray(value.todos)
		? value.todos.filter((item) => typeof item?.text === "string" && todoStatuses.includes(item.status))
		: [];
	const requests = Object.fromEntries(
		Object.entries(value.requests && typeof value.requests === "object" ? value.requests : {}).map(([key, tokens]) => [
			key,
			count(tokens),
		]),
	);
	const goal = {
		id: value.id,
		objective: value.objective,
		status: value.status,
		limit,
		base,
		rounds: Math.floor(count(value.rounds)),
		todos: todos.map(({ text, status }) => ({ text, status })),
		requests,
		activeMs: count(value.activeMs),
		createdAt: count(value.createdAt),
		...(value.planned === true && { planned: true }),
		...(typeof value.summary === "string" && { summary: value.summary }),
		...(typeof value.reason === "string" && { reason: value.reason }),
		...(value.waiting === true && { waiting: true }),
	};
	if (goal.status !== "active") return goal;
	return { ...goal, status: "paused", reason: "应用重启后已暂停" };
}

/**
 * 一轮用量的总 tokens，与用量统计同口径：输入（含缓存读写）加输出。
 * @param {object} usage 本轮累计用量
 * @returns {number} 总数
 */
export function turnTokens(usage) {
	return count(usage?.input) + count(usage?.cacheRead) + count(usage?.cacheWrite) + count(usage?.output);
}

/** 目标已用的 tokens：各轮之和（含子代理）。@param {object} goal 目标 @returns {number} 总数 */
export function goalTokens(goal) {
	return Object.values(goal.requests).reduce((sum, tokens) => sum + count(tokens), 0);
}

/**
 * 目标轮附在消息后、只交给模型的进度说明：第几轮、用量、预算与当前清单；收尾轮另附收尾要求。
 * @param {object} goal 目标
 * @param {{round: number, tokens: number, wrapUp: boolean, continued: boolean}} turn 本轮
 * @returns {string} 说明
 */
export function goalNote(goal, { round, tokens, wrapUp, continued }) {
	const cap = goal.limit.tokens === undefined ? "" : `（预算 ${goal.limit.tokens}）`;
	const lines = [...(continued ? ["继续推进目标。"] : []), `目标进度：第 ${round} 轮，已用 ${tokens} tokens${cap}。`];
	if (goal.todos.length)
		lines.push("当前清单：", ...goal.todos.map(({ text, status }) => `- ${todoMarks[status]} ${text}`));
	if (wrapUp) lines.push("tokens 预算已用完，这是最后一轮：不要开始新的工作，总结已完成的、还差的和建议的下一步。");
	return lines.join("\n");
}

function firstSentence(text) {
	return (text ?? "")
		.split(/(?<=[。！？\n])/)[0]
		.trim()
		.slice(0, 120);
}

/**
 * 目标模式的驱动：保存在会话记录上的目标，由 Main 在提交、运行事件与会话空闲时调用。
 * 每一轮都是一条普通请求，续轮就是会话空闲时提交的一条「继续目标」。
 * @param {object} host 宿主能力
 * @param {(id: string) => object | undefined} host.find 按 ID 取会话或草稿
 * @param {() => object[]} host.list 全部会话记录
 * @param {() => Promise<void>} host.persist 保存全部会话记录
 * @param {(id: string, item: {input: string, continued: true}) => Promise<object>} host.submit 提交续轮
 * @param {(id: string) => boolean} host.idle 会话能否开始新的一轮：无运行、压缩、子代理与排队消息
 * @param {(id: string, status: "succeeded" | "failed", text: string) => void} host.notify 目标停下时标未读并提醒
 * @param {() => void} host.announce 推送界面状态
 * @param {() => number} [host.now] 当前时间
 * @param {() => boolean} [host.open] 能否派发（企业登录关卡开放）；续轮提交途中关上时不暂停目标，重新开放后宿主再 settle
 * @returns {object} 驱动接口
 */
export function createGoalDriver({
	find,
	list,
	persist,
	submit,
	idle,
	notify,
	announce,
	now = Date.now,
	open = () => true,
}) {
	// 目标的各轮：请求 ID → { session, goal, wrapUp, tools, startedAt, finished }。只在本次运行期间有效，
	// 工作进程退出或重启后这些轮次已中断，目标随之暂停。
	const rounds = new Map();
	// 运行时先开始运行、再回执提交，开始与工具调用事件可能早于登记到达：有目标的会话先记在这里，登记时并入。
	// 已暂停目标下的消息不登记，只保留最近 50 条。
	const early = new Map();
	// 正在提交续轮的会话，多个调用点同时满足条件时只提交一次。
	const submitting = new Set();

	function save() {
		// 保存失败时内存状态照常生效，下次保存再写盘；不因写盘失败打断运行中的目标。
		void persist().catch(() => {});
		announce();
	}

	function live(goal) {
		return goal && (goal.status === "active" || goal.status === "paused") ? goal : undefined;
	}

	function pause(goal, reason, waiting = false) {
		goal.status = "paused";
		goal.reason = reason;
		if (waiting) goal.waiting = true;
		else delete goal.waiting;
	}

	/**
	 * 一轮进入终态时决定目标去向：标了完成或卡住的不再续，收尾轮为预算用完，没调用工具的暂停等回复，
	 * 停止、失败与中断暂停并写明原因，其余仍进行中、等会话空闲续轮。
	 * @param {object} entry 登记的一轮
	 * @param {object} event 终态事件
	 * @returns {{quiet: true} | {status: "succeeded" | "failed", text: string} | undefined} 提醒方式
	 */
	function judge(entry, event) {
		const goal = find(entry.session)?.goal;
		// 目标已结束或换成新目标时，这一轮按普通消息提醒。
		if (!goal || goal.id !== entry.goal) return undefined;
		if (entry.startedAt !== undefined) goal.activeMs += Math.max(0, now() - entry.startedAt);
		let outcome;
		if (entry.finished && goal.status === "complete") outcome = { status: "succeeded", text: "目标已完成" };
		else if (entry.finished && goal.status === "blocked")
			outcome = { status: "failed", text: `目标卡住：${firstSentence(goal.summary)}` };
		else if (goal.status !== "active") outcome = undefined;
		else if (event.status === "succeeded" && entry.wrapUp) {
			goal.status = "limited";
			outcome = { status: "succeeded", text: "目标预算已用完" };
		} else if (event.status === "succeeded" && !entry.tools) {
			pause(goal, "这一轮没有调用工具，可能在等你回复", true);
			outcome = { status: "succeeded", text: "目标已暂停：等你回复" };
		} else if (event.status === "succeeded") outcome = { quiet: true };
		else if (event.status === "cancelled") pause(goal, "你停止了这一轮");
		else {
			const reason =
				event.status === "interrupted" ? "这一轮被中断" : `这一轮失败：${firstSentence(event.failure?.message)}`;
			pause(goal, reason);
			outcome = { status: "failed", text: `目标已暂停：${reason}` };
		}
		save();
		return outcome;
	}

	return {
		/**
		 * 打开或关闭目标开关（待发上限）。与计划开关互斥；已有进行中或已暂停的目标时不能打开。
		 * @param {object} owner 会话或草稿
		 * @param {boolean} on 是否打开
		 * @param {unknown} [limit] 待发上限，缺省沿用已有或缺省值
		 * @returns {void}
		 */
		draft(owner, on, limit) {
			if (!on) {
				delete owner.goalDraft;
				return;
			}
			if (live(owner.goal)) throw new Error("请先结束当前目标。");
			owner.goalDraft = limit === undefined ? { ...(owner.goalDraft ?? defaultGoalLimit) } : goalLimit(limit);
			delete owner.planMode;
		},

		/**
		 * 以一条消息或一份计划开始目标，替换已结束的旧目标。调用方随后提交第一轮。
		 * @param {object} owner 会话或草稿
		 * @param {string} objective 目标原文
		 * @param {{limit?: object, planned?: boolean}} [options] 上限（缺省为待发上限）与是否来自计划卡
		 * @returns {object} 新目标
		 */
		start(owner, objective, { limit = owner.goalDraft ?? defaultGoalLimit, planned = false } = {}) {
			if (live(owner.goal)) throw new Error("请先结束当前目标。");
			const checked = goalLimit(limit);
			owner.goal = {
				id: randomUUID(),
				objective,
				status: "active",
				limit: checked,
				base: checked,
				rounds: 0,
				todos: [],
				requests: {},
				activeMs: 0,
				createdAt: now(),
				...(planned && { planned: true }),
			};
			delete owner.goalDraft;
			delete owner.planMode;
			return owner.goal;
		},

		/**
		 * 提交前取本轮的目标标记。进行中的目标计一轮并附进度说明；已暂停的只给目标说明与工具、不计轮。
		 * 因等待回复而暂停的目标，用户发消息即恢复。
		 * @param {object} owner 会话
		 * @param {boolean} [continued] 是否为自动续出的一轮
		 * @returns {{frame: object, note?: string, commit?: (requestId: string) => void} | undefined} 交给 worker 的标记、说明与提交后的登记
		 */
		marker(owner, continued = false) {
			const goal = live(owner?.goal);
			if (!goal) return undefined;
			if (goal.status === "paused" && goal.waiting && !continued) {
				goal.status = "active";
				delete goal.reason;
				delete goal.waiting;
			}
			const frame = { objective: goal.objective, ...(goal.planned && { planned: true }) };
			if (goal.status !== "active") return { frame };
			const round = goal.rounds + 1;
			const tokens = goalTokens(goal);
			// 只有 tokens 已到预算时这一轮只收尾。预算是软上限：一轮之内不打断。
			const wrapUp = goal.limit.tokens !== undefined && tokens >= goal.limit.tokens;
			return {
				frame: {
					...frame,
					round,
					...(wrapUp && { wrapUp: true }),
					...(continued && { continued: true }),
				},
				note: goalNote(goal, { round, tokens, wrapUp, continued }),
				commit(requestId) {
					goal.rounds = round;
					goal.requests[requestId] = 0;
					const seen = early.get(requestId);
					early.delete(requestId);
					const entry = {
						session: owner.id,
						goal: goal.id,
						wrapUp,
						tools: seen?.tools ?? 0,
						...(seen?.startedAt !== undefined && { startedAt: seen.startedAt }),
						...(seen?.finished && { finished: true }),
					};
					// 终态也早于回执时当场判定；终态提醒已按普通消息发出，这里不再提醒。
					if (seen?.terminal) judge(entry, seen.terminal);
					else {
						rounds.set(requestId, entry);
						save();
					}
				},
			};
		},

		/**
		 * 用户操作目标：暂停只停止续轮（当前轮做完为止）；继续从下一轮接着做，预算用完时再加一份原预算；
		 * 结束清除目标；改上限即时生效。调用方随后调用 settle。
		 * @param {object} owner 会话
		 * @param {"pause" | "resume" | "end" | "limit"} action 操作
		 * @param {unknown} [value] 改上限时的新上限
		 * @returns {void}
		 */
		control(owner, action, value) {
			const goal = owner.goal;
			if (!goal) throw new Error("当前没有目标。");
			if (action === "end") {
				delete owner.goal;
			} else if (action === "pause") {
				if (goal.status !== "active") throw new Error("目标不在进行中。");
				// 主进程替员工暂停时（如换人登录）带上原因，界面照原因显示。
				pause(goal, typeof value === "string" && value ? value.slice(0, 200) : "你暂停了目标");
			} else if (action === "resume") {
				if (goal.status !== "paused" && goal.status !== "limited") throw new Error("目标已结束，不能继续。");
				// 升级前按轮数用完的目标没有原预算，继续后不再设限。
				if (goal.status === "limited")
					goal.limit =
						goal.base.tokens === undefined
							? {}
							: { tokens: Math.min(tokenRange[1], (goal.limit.tokens ?? 0) + goal.base.tokens) };
				goal.status = "active";
				delete goal.reason;
				delete goal.waiting;
			} else if (action === "limit") {
				const limit = goalLimit(value);
				goal.limit = limit;
				goal.base = limit;
			} else throw new Error("无效的目标操作。");
			save();
		},

		/**
		 * 目标工具的调用：整份替换清单，或标完成、卡住。只接受目标进行中或已暂停时的调用。
		 * @param {object} owner 会话
		 * @param {string} requestId 发起调用的请求
		 * @param {"todos" | "finish"} op 操作
		 * @param {object} args 工具参数
		 * @returns {void}
		 */
		tool(owner, requestId, op, args) {
			const goal = live(owner?.goal);
			if (!goal) throw new Error("当前没有进行中的目标。");
			if (op === "todos") goal.todos = checkedTodos(args);
			else if (op === "finish") {
				const { status, summary } = checkedFinish(args);
				goal.status = status;
				goal.summary = summary;
				delete goal.reason;
				delete goal.waiting;
				const entry = rounds.get(requestId) ?? early.get(requestId);
				if (entry) entry.finished = true;
			} else throw new Error("无效的目标操作。");
			save();
		},

		/**
		 * 记入一轮的最新累计用量。只更新内存与界面，本轮结束时随目标一起写盘。
		 * @param {string} session 会话
		 * @param {string} requestId 请求
		 * @param {object} totals 本轮累计用量
		 * @returns {void}
		 */
		usage(session, requestId, totals) {
			const goal = find(session)?.goal;
			if (!goal || !Object.hasOwn(goal.requests, requestId)) return;
			goal.requests[requestId] = turnTokens(totals);
			announce();
		},

		/**
		 * 处理主会话的运行事件：记开始时间与工具调用，终态时按结果决定目标去向。
		 * @param {object} event 运行时事件
		 * @returns {{quiet: true} | {status: "succeeded" | "failed", text: string} | undefined} 终态提醒：
		 * 目标仍在进行时不提醒，目标停下时用目标的说法，其余沿用默认提醒
		 */
		event(event) {
			let entry = rounds.get(event.requestId);
			if (!entry) {
				if (!live(find(event.sessionId)?.goal)) return undefined;
				entry = early.get(event.requestId) ?? { tools: 0 };
				early.set(event.requestId, entry);
				if (early.size > 50) early.delete(early.keys().next().value);
			}
			if (event.type === "started") entry.startedAt = event.at ?? now();
			if (event.type === "tool_started") entry.tools++;
			if (event.type !== "terminal") return undefined;
			if (!rounds.delete(event.requestId)) {
				entry.terminal = event;
				return undefined;
			}
			return judge(entry, event);
		},

		/**
		 * 会话可能空闲时调用：目标进行中、会话空闲且没有排队消息时提交下一轮。提交失败时暂停目标并提醒，不反复重试。
		 * @param {string} id 会话 ID
		 * @returns {Promise<void>} 提交完成
		 */
		async settle(id) {
			const owner = find(id);
			const goal = owner?.goal;
			if (goal?.status !== "active" || submitting.has(id) || !idle(id)) return;
			submitting.add(id);
			try {
				await submit(id, { input: goalInput, continued: true });
			} catch (error) {
				// 提交途中关卡关上了：只是暂缓，目标保持进行中。
				if (!open()) return;
				if (owner.goal === goal && goal.status === "active") {
					pause(goal, `续轮未能发出：${firstSentence(error?.message) || "请稍后重试"}`);
					save();
					notify(id, "failed", `目标已暂停：${goal.reason}`);
				}
			} finally {
				submitting.delete(id);
			}
		},

		/**
		 * 工作进程退出：进行中的轮次不会再有终态，进行中的目标都转为已暂停并提醒。
		 * @param {string} reason 暂停原因
		 * @returns {void}
		 */
		pauseAll(reason) {
			rounds.clear();
			early.clear();
			const paused = list().filter(({ goal }) => goal?.status === "active");
			for (const { goal } of paused) pause(goal, reason);
			if (!paused.length) return;
			save();
			for (const { id } of paused) notify(id, "failed", `目标已暂停：${reason}`);
		},

		/**
		 * 界面状态：待发上限（开关打开时），或目标（含已做轮数、已用 tokens 与进行中一轮的开始时间）。
		 * @param {object | undefined} owner 当前会话或草稿
		 * @returns {{draft?: object, goal?: object} | undefined} 目标状态
		 */
		view(owner) {
			// 开关打开时只可能剩已结束的旧目标，发出消息即替换它：先显示待发上限，开关与目标条才对得上。
			if (owner?.goalDraft) return { draft: owner.goalDraft };
			const goal = owner?.goal;
			if (goal) {
				const running = [...rounds.values()].find((entry) => entry.goal === goal.id && entry.startedAt !== undefined);
				return {
					goal: {
						objective: goal.objective,
						status: goal.status,
						rounds: goal.rounds,
						limit: goal.limit,
						base: goal.base,
						tokens: goalTokens(goal),
						activeMs: goal.activeMs,
						todos: goal.todos,
						...(running && { runningSince: running.startedAt }),
						...(goal.planned && { planned: true }),
						...(goal.summary && { summary: goal.summary }),
						...(goal.reason && { reason: goal.reason }),
						...(goal.waiting && { waiting: true }),
					},
				};
			}
			return undefined;
		},

		/** 会话有进行中或已暂停的目标。@param {object | undefined} owner 会话 @returns {boolean} 是否 */
		live: (owner) => Boolean(live(owner?.goal)),
	};
}
