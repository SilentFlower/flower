/**
 * 登录关卡：企业策略 login.extension 指定的登录扩展经 api.login.provide 提供登录、刷新与退出，关卡决定工作台是否开放。
 * 状态 checking（静默登录中）→ open（有身份）或 locked（要交互登录）；身份只在内存，持久凭证由扩展经 api.secrets 自存。
 * 状态切换用代次作废迟到的结果：静默登录还没回来时交互登录已完成、退出登录时刷新还在进行，旧结果都不再生效。
 * 设计见任务 12-23-desktop-enterprise-ext 的 design.md 3.2。
 */
import { within } from "./extension-host.mjs";

const callLimit = 10_000;
// 有到期时间时提前 5 分钟刷新；刷新失败 1 分钟后重试一次，到期时再试最后一次；新身份也快到期时至少隔 1 分钟（到期那次除外），不会连着刷。
const refreshLead = 5 * 60_000;
const retryDelay = 60_000;
// setTimeout 的上限约 24.8 天，更远的到期时间分段等。
const timerLimit = 2 ** 31 - 1;

/** 普通对象（不是数组、不是 null）。@param {unknown} value 值 @returns {boolean} 是否 */
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/**
 * 校验扩展交来的身份。
 * @param {unknown} value 身份 @returns {Readonly<{user: {id: string, name: string, avatar?: string}, token?: string, expiresAt?: number}>} 冻结的副本
 */
export function identityOf(value) {
	if (!isObject(value) || !isObject(value.user)) throw new Error("身份要有 user");
	const { id, name, avatar } = value.user;
	if (typeof id !== "string" || !id || id.length > 200) throw new Error("user.id 要是 1～200 个字符");
	if (typeof name !== "string" || !name.trim() || name.length > 100) throw new Error("user.name 要是 1～100 个字符");
	if (
		avatar !== undefined &&
		(typeof avatar !== "string" || avatar.length > 65536 || !/^(https:|data:image\/)/.test(avatar))
	)
		throw new Error("user.avatar 要是 https 或 data:image 地址");
	if (value.token !== undefined && typeof value.token !== "string") throw new Error("token 要是文字");
	const { expiresAt } = value;
	if (expiresAt !== undefined && (!Number.isFinite(expiresAt) || expiresAt <= Date.now()))
		throw new Error("expiresAt 要是将来的时间（毫秒时间戳）");
	return Object.freeze({
		user: Object.freeze({ id, name, ...(avatar && { avatar }) }),
		...(value.token !== undefined && { token: value.token }),
		...(expiresAt !== undefined && { expiresAt }),
	});
}

/** 没有登录要求时的关卡（开源版、策略没有 login）：一直开放，没有身份。 */
export const openGate = Object.freeze({
	isOpen: () => true,
	view: () => ({ state: "open" }),
	current: () => undefined,
	subscribe: () => () => {},
	start: async () => {},
	signOut: async () => {},
	close() {},
});

/**
 * 创建登录关卡。
 * @param {object} options
 * @param {(fields: object) => void} options.log 运行日志
 * @param {(view: {state: string, user?: object}) => void} options.onChange 状态或身份变了
 * @param {number} [options.limit] signIn、refresh、signOut 各自的限时（毫秒），测试可调短
 * @returns {object} 关卡
 */
export function createLoginGate({ log, onChange, limit = callLimit }) {
	let state = "checking";
	let identity;
	let provider;
	let generation = 0;
	let starting;
	// 正在进行的刷新与它的代次：提前刷新、重试与到期可能同时到点，共用这一次。
	let refreshing;
	const timers = new Set();
	const listeners = new Set();

	/** 在限时内调用登录扩展；超时时中止交给它的信号。@param {(signal: AbortSignal) => unknown} run 调用 @returns {Promise<unknown>} 结果 */
	function call(run) {
		const controller = new AbortController();
		return within(
			Promise.resolve().then(() => run(controller.signal)),
			limit,
			`登录扩展超过 ${limit / 1000} 秒没有回应`,
		).finally(() => controller.abort());
	}

	/** 到了某个时刻调用（超过 setTimeout 上限的分段等）。@param {number} time 毫秒时间戳 @param {() => void} run 调用 */
	function at(time, run) {
		const wait = () => {
			const delay = time - Date.now();
			if (delay <= 0) return run();
			const timer = setTimeout(
				() => {
					timers.delete(timer);
					wait();
				},
				Math.min(delay, timerLimit),
			);
			timer.unref?.();
			timers.add(timer);
		};
		wait();
	}

	function clearTimers() {
		for (const timer of timers) clearTimeout(timer);
		timers.clear();
	}

	/**
	 * 切换状态：旧代次的进行中调用与计时作废，开放且有到期时间时排好刷新与到期。
	 * @param {"locked" | "open"} next 新状态 @param {object} [value] 身份
	 * @param {"silent" | "interactive" | "sign-out" | "refresh"} [reason] 怎么来的，记进日志；刷新成功不写，到期另有记录
	 */
	function set(next, value, reason) {
		if (reason) log({ category: "login", outcome: next, reason });
		generation++;
		clearTimers();
		const before = identity;
		state = next;
		identity = next === "open" ? value : undefined;
		if (identity?.expiresAt) {
			const turn = generation;
			at(Math.max(identity.expiresAt - refreshLead, Date.now() + retryDelay), async () => {
				await refresh(turn);
				if (turn === generation) at(Date.now() + retryDelay, () => void refresh(turn));
			});
			at(identity.expiresAt, async () => {
				// 电脑睡过了到期时刻，醒来时刷新与到期同时到点：先等刷新出结果，续上了就不用重新登录。
				await refresh(turn);
				if (turn !== generation) return;
				log({ category: "login-expired" });
				set("locked");
			});
		}
		onChange(view());
		if (before !== identity)
			for (const listener of listeners) {
				try {
					listener(identity);
				} catch (error) {
					log({ category: "identity-listener-failed", message: String(error?.message ?? error) });
				}
			}
	}

	/**
	 * 刷新身份。扩展返回 undefined 表示登录已经没有了（如账号停用），马上回到关卡；出错算暂时没成功，身份不变。
	 * @param {number} turn 代次 @returns {Promise<void>} 有结果时完成，成没成看代次变没变
	 */
	function refresh(turn) {
		if (turn !== generation || !provider?.refresh) return Promise.resolve();
		if (refreshing?.turn === turn) return refreshing.done;
		const done = (async () => {
			try {
				const result = await call((signal) => provider.refresh(identity, signal));
				if (turn !== generation) return;
				if (result === undefined) set("locked", undefined, "refresh");
				else set("open", identityOf(result));
			} catch (error) {
				if (turn === generation) log({ category: "login-refresh-failed", message: String(error?.message ?? error) });
			} finally {
				if (refreshing?.turn === turn) refreshing = undefined;
			}
		})();
		refreshing = { turn, done };
		return done;
	}

	function view() {
		return { state, ...(identity && { user: identity.user }) };
	}

	return Object.freeze({
		/** 是否开放（有身份）。@returns {boolean} 是否 */
		isOpen: () => state === "open",

		/** 页面看到的状态，只带 user。@returns {{state: "checking" | "locked" | "open", user?: object}} 状态 */
		view,

		/** 开放时的完整身份（含令牌），其余时候 undefined。@returns {object | undefined} 身份 */
		current: () => identity,

		/**
		 * 身份变化（登录、刷新、退出、到期）时通知。
		 * @param {(identity: object | undefined) => void} listener 监听 @returns {() => void} 取消
		 */
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},

		/**
		 * 登录扩展登记登录方式；同时只能有一个。
		 * @param {{signIn: Function, refresh?: Function, signOut?: Function}} value 登录方式 @returns {() => void} 注销
		 */
		provide(value) {
			if (!isObject(value) || typeof value.signIn !== "function") throw new Error("登录方式要有 signIn 函数");
			for (const key of ["refresh", "signOut"])
				if (value[key] !== undefined && typeof value[key] !== "function") throw new Error(`${key} 要是函数`);
			if (provider) throw new Error("已经登记过登录方式");
			const own = Object.freeze({ signIn: value.signIn, refresh: value.refresh, signOut: value.signOut });
			provider = own;
			return () => {
				if (provider === own) provider = undefined;
			};
		},

		/**
		 * 启动时静默登录（登录扩展的主进程部分激活后调用；重复调用共用同一次）。拿到身份即开放，否则要交互登录。
		 * @returns {Promise<void>}
		 */
		start() {
			if (state !== "checking") return Promise.resolve();
			starting ??= (async () => {
				const turn = generation;
				if (!provider) {
					log({ category: "login-unavailable", message: "登录扩展没有登记登录方式" });
					set("locked");
					return;
				}
				try {
					const result = await call((signal) => provider.signIn({ silent: true, signal }));
					if (turn !== generation) return;
					if (result === undefined) set("locked", undefined, "silent");
					else set("open", identityOf(result), "silent");
				} catch (error) {
					if (turn !== generation) return;
					log({ category: "login-silent-failed", message: String(error?.message ?? error) });
					set("locked");
				}
			})().finally(() => {
				starting = undefined;
			});
			return starting;
		},

		/**
		 * 交互登录完成（登录扩展的页面经 gate 页面调用驱动，拿到身份后调用）。只在未开放时生效。
		 * @param {unknown} value 身份 @returns {boolean} 是否生效
		 */
		complete(value) {
			const next = identityOf(value);
			if (state === "open") return false;
			set("open", next, "interactive");
			return true;
		},

		/**
		 * 退出登录：先回到关卡（新的运行马上被拦），再请登录扩展清理凭证。
		 * @returns {Promise<void>}
		 */
		async signOut() {
			if (state !== "open") return;
			const previous = identity;
			set("locked", undefined, "sign-out");
			if (!provider?.signOut) return;
			try {
				await call(() => provider.signOut(previous));
			} catch (error) {
				log({ category: "login-sign-out-failed", message: String(error?.message ?? error) });
			}
		},

		/** 退出时停掉刷新与到期计时。 */
		close() {
			generation++;
			clearTimers();
		},
	});
}
