/**
 * 受信扩展的事件与裁决点（企业扩展底座第 3 步）：扩展经 api.on 订阅只读事件、经 api.intercept 在工具调用、模型请求与
 * 文件写入处裁决，经 api.spool 订阅带快照的持久事件（文件写入、读取与附件）。事件异步派发、不阻塞宿主；裁决按扩展加载顺序依次调用，任一拒绝即拒绝，否则任一要求询问即强制人工确认。
 * 每个裁决限时 2 秒，超时或出错按企业策略 hooks[point]（"open" 放行、"closed" 拒绝；缺省放行并记日志）。
 * 只有受信扩展能登记，用户插件没有这些接口。设计见任务 12-23-desktop-enterprise-ext 的 design.md 3.3a。
 */
import { within } from "./extension-host.mjs";

/** 扩展可订阅的事件（identity 由登录关卡提供，不经这里）。 */
export const hookEvents = Object.freeze([
	"session.created",
	"session.deleted",
	"turn.started",
	"turn.finished",
	"tool.called",
	"tool.finished",
	"approval.decided",
	"command.finished",
	"model.finished",
	"file.read",
	"file.written",
	"attachment.added",
	"attention.needed",
]);
/** 裁决点。 */
export const hookPoints = Object.freeze(["tool.call", "model.request", "file.write"]);
/** 可以订阅快照（持久队列，带文件内容）的事件。 */
export const snapshotEvents = Object.freeze(["file.written", "file.read", "attachment.added"]);
const decideLimit = 2000;
const reasonLimit = 200;

/** 深拷贝并冻结，交给扩展的数据不会被改动后影响宿主或别的扩展。@param {unknown} value 值 @returns {unknown} 冻结的副本 */
function frozen(value) {
	const freeze = (item) => {
		if (item && typeof item === "object" && !Object.isFrozen(item)) {
			Object.freeze(item);
			for (const child of Object.values(item)) freeze(child);
		}
		return item;
	};
	return freeze(structuredClone(value));
}

/** 理由文字：去掉首尾空白，截到 200 字，空的写明未说明。@param {unknown} text 原文 @returns {string} 理由 */
const reasonOf = (text) =>
	String(text ?? "")
		.trim()
		.slice(0, reasonLimit) || "未说明理由";

/**
 * 创建事件与裁决的登记处。
 * @param {object} options
 * @param {(fields: object) => void} options.log 运行日志
 * @param {Record<string, "open" | "closed">} [options.policy] 企业策略 hooks：裁决超时或出错时放行还是拒绝
 * @param {number} [options.limit] 每个裁决的限时（毫秒），测试可调短
 * @param {() => ({id: string, name: string} | undefined)} [options.actor] 企业要求登录时的当前员工（已退出时为最近一次登录的）：
 *   事件与快照据此带 user，说清是谁的操作；没有登录要求时不给，事件不带 user
 * @returns {object} 登记处
 */
export function createHooks({ log, policy = {}, limit = decideLimit, actor }) {
	// 事件 → 监听；裁决点 → 按登记顺序（即扩展激活顺序）排列的裁决函数。
	const listeners = new Map(hookEvents.map((event) => [event, new Set()]));
	const interceptors = new Map(hookPoints.map((point) => [point, []]));
	// 事件 → 按登记顺序排列的快照队列（每个扩展一个）。
	const snapshots = new Map(snapshotEvents.map((event) => [event, []]));
	const watchers = new Set();

	const changed = () => {
		for (const watcher of watchers) {
			try {
				watcher();
			} catch (error) {
				log({ category: "hook-watch-failed", message: String(error?.message ?? error) });
			}
		}
	};

	/**
	 * 把扩展的返回值规整为裁决：放行、拒绝或询问；认不出的按放行并记日志。
	 * @param {string} id 扩展 id @param {string} point 裁决点 @param {unknown} result 返回值
	 * @returns {{deny?: string, ask?: string}} 裁决
	 */
	function verdictOf(id, point, result) {
		if (result === "allow" || result === undefined) return {};
		if (result && typeof result === "object" && "deny" in result) return { deny: reasonOf(result.deny) };
		if (result && typeof result === "object" && "ask" in result) return { ask: reasonOf(result.ask) };
		log({ category: "hook-invalid", extension: id, kind: point });
		return {};
	}

	/** 见返回对象的 stamp。@param {object} payload 数据 @returns {object} 带 user 的数据 */
	function stamp(payload) {
		const user = payload.user ? undefined : actor?.();
		return user ? { ...payload, user } : payload;
	}

	return Object.freeze({
		/**
		 * 订阅事件。@param {string} id 扩展 id @param {string} event 事件 @param {(payload: object) => unknown} listener 监听
		 * @returns {() => void} 取消
		 */
		on(id, event, listener) {
			if (!listeners.has(event)) throw new Error(`不认识的事件 ${event}`);
			if (typeof listener !== "function") throw new Error("监听要是函数");
			const item = { id, listener };
			listeners.get(event).add(item);
			changed();
			return () => {
				if (listeners.get(event).delete(item)) changed();
			};
		},

		/**
		 * 登记裁决。@param {string} id 扩展 id @param {string} point 裁决点
		 * @param {(ctx: object, signal: AbortSignal) => unknown} fn 返回 "allow"、{ deny: 理由 } 或 { ask: 理由 }
		 * @returns {() => void} 取消
		 */
		intercept(id, point, fn) {
			if (!interceptors.has(point)) throw new Error(`不认识的裁决点 ${point}`);
			if (typeof fn !== "function") throw new Error("裁决要是函数");
			const item = { id, fn };
			interceptors.get(point).push(item);
			changed();
			return () => {
				const list = interceptors.get(point);
				const index = list.indexOf(item);
				if (index < 0) return;
				list.splice(index, 1);
				changed();
			};
		},

		/**
		 * 登记快照订阅：这些事件发生时宿主把数据与文件内容放进扩展的快照队列。
		 * @param {string} id 扩展 id @param {string[]} events 事件 @param {object} spool 扩展的快照队列（audit-spool.mjs）
		 * @returns {() => void} 取消
		 */
		snapshot(id, events, spool) {
			if (!Array.isArray(events) || !events.length) throw new Error("要订阅至少一种快照事件");
			for (const event of events) if (!snapshots.has(event)) throw new Error(`不能订阅快照的事件 ${event}`);
			const items = [...new Set(events)].map((event) => [event, { id, spool }]);
			for (const [event, item] of items) snapshots.get(event).push(item);
			changed();
			return () => {
				for (const [event, item] of items) {
					const list = snapshots.get(event);
					const index = list.indexOf(item);
					if (index >= 0) list.splice(index, 1);
				}
				changed();
			};
		},

		/** 订阅了这个事件快照的队列，按登记顺序。@param {string} event 事件 @returns {{id: string, spool: object}[]} 队列 */
		spools: (event) => [...(snapshots.get(event) ?? [])],

		/** 有没有扩展登记了这个裁决点。@param {string} point 裁决点 @returns {boolean} 是否 */
		has: (point) => interceptors.get(point)?.length > 0,

		/** 有没有扩展订阅了这个事件。@param {string} event 事件 @returns {boolean} 是否 */
		wants: (event) => listeners.get(event)?.size > 0,

		/** 订阅与裁决的登记有变化时通知（宿主据此告诉工作进程要不要报读写）。@param {() => void} fn 通知 @returns {() => void} 取消 */
		watch(fn) {
			watchers.add(fn);
			return () => watchers.delete(fn);
		},

		/**
		 * 给事件或快照的数据盖上当前员工（企业要求登录时）。操作被接受时就盖：之后才结算的写入、后台命令的结束等
		 * 仍记在发起的员工名下，不会因中途换人记错。已带 user 的原样返回。
		 * @param {object} payload 数据 @returns {object} 带 user 的数据
		 */
		stamp,

		/**
		 * 发出事件：没人订阅时什么都不做；有人订阅时在下一轮事件循环里逐个调用，出错只记日志，不阻塞调用方。
		 * @param {string} event 事件 @param {object} payload 数据（会被复制并冻结；没带 user 时按发出时的员工盖上）
		 */
		emit(event, payload) {
			const set = listeners.get(event);
			if (!set?.size) return;
			const data = frozen(stamp(payload));
			const report = (id, error) =>
				log({ category: "hook-listener-failed", extension: id, kind: event, message: String(error?.message ?? error) });
			setImmediate(() => {
				for (const { id, listener } of [...set]) {
					try {
						Promise.resolve(listener(data)).catch((error) => report(id, error));
					} catch (error) {
						report(id, error);
					}
				}
			});
		},

		/**
		 * 裁决：按扩展加载顺序依次问，任一拒绝即拒绝（不再问后面的）；否则任一要求询问即强制人工确认；都放行才放行。
		 * 每个扩展限时，超时或出错按策略 hooks[point] 处理。没有登记时直接放行。
		 * @param {string} point 裁决点 @param {object} ctx 交给扩展的上下文（会被复制并冻结） @param {AbortSignal} [signal] 取消
		 * @returns {Promise<{decision: "allow" | "deny" | "ask", reason?: string, by?: string}>} 裁决与理由、作出裁决的扩展
		 */
		async decide(point, ctx, signal) {
			const list = [...(interceptors.get(point) ?? [])];
			if (!list.length) return { decision: "allow" };
			const data = frozen(ctx);
			let ask;
			for (const { id, fn } of list) {
				if (signal?.aborted) return { decision: "deny", reason: "已取消" };
				const controller = new AbortController();
				const abort = () => controller.abort();
				signal?.addEventListener("abort", abort, { once: true });
				let verdict;
				try {
					const result = await within(
						Promise.resolve().then(() => fn(data, controller.signal)),
						limit,
						`裁决超过 ${limit / 1000} 秒`,
					);
					verdict = verdictOf(id, point, result);
				} catch (error) {
					const closed = policy[point] === "closed";
					log({
						category: "hook-failed",
						extension: id,
						kind: point,
						outcome: closed ? "deny" : "allow",
						message: String(error?.message ?? error),
					});
					verdict = closed ? { deny: "企业策略检查未完成" } : {};
				} finally {
					signal?.removeEventListener("abort", abort);
					controller.abort();
				}
				if (verdict.deny) return { decision: "deny", reason: verdict.deny, by: id };
				if (verdict.ask && !ask) ask = { decision: "ask", reason: verdict.ask, by: id };
			}
			return ask ?? { decision: "allow" };
		},
	});
}
