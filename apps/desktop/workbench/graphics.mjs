/**
 * 显卡加速：有的电脑一用显卡就卡住，窗口一直空白，页面其实在跑（2026-12-31 员工电脑，Intel 核显加远程软件的虚拟显示器）。
 * 打开后画不出第一帧时，记下这台电脑不用显卡加速，重新打开一次，画面改由 CPU 绘制。只有 Windows 用。
 * 设置记在资料目录的 graphics.json：要在 Electron 就绪之前读到，所以同步读写。
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * 读出保存的设置；没有、损坏或内容不对时按开着显卡加速。
 * @param {string} path graphics.json 路径
 * @returns {{disabled: boolean, by?: "auto" | "user", told?: boolean, failed?: string}} by 为谁关的，told 为已经告诉过用户，
 *   failed 为关掉也没用的那个版本
 */
function readRecord(path) {
	try {
		const { disabled, by, told, failed } = JSON.parse(readFileSync(path, "utf8"));
		return {
			disabled: disabled === true,
			...((by === "auto" || by === "user") && { by }),
			...(told === true && { told }),
			...(typeof failed === "string" && { failed }),
		};
	} catch {
		return { disabled: false };
	}
}

/**
 * 启动日志里怎么写这次用没用显卡加速。
 * @param {{enabled: boolean, active: boolean, auto: boolean}} state createGraphics 的状态
 * @returns {"on" | "off-auto" | "off-user" | "off-switch"} 开着；画不出画面时自动关的；用户在设置里关的；启动参数里带着 --disable-gpu
 */
export function graphicsLabel({ enabled, active, auto }) {
	if (active) return "on";
	return enabled ? "off-switch" : auto ? "off-auto" : "off-user";
}

/**
 * 读出设置并在需要时关掉显卡加速。要在 Electron 就绪之前调用，之后再加启动参数就不起作用了。
 * @param {object} options 选项
 * @param {string} options.path graphics.json 路径 @param {string} options.version 应用版本
 * @param {{hasSwitch: (name: string) => boolean, appendSwitch: (name: string) => void}} options.switches Electron 的启动参数
 * @param {(entry: object) => void} options.log 写运行日志
 * @returns {{state: () => {enabled: boolean, active: boolean, auto: boolean}, save: (enabled: boolean) => object, painted: () => boolean, blank: (reason: string) => boolean}}
 *   state 的 enabled 为保存的设置，active 为这次运行实际用没用，auto 为自动关掉的
 */
export function createGraphics({ path, version, switches, log }) {
	let record = readRecord(path);
	// 用户自己在快捷方式上加了参数的，也算关着。
	const off = record.disabled || switches.hasSwitch("disable-gpu");
	if (record.disabled) switches.appendSwitch("disable-gpu");
	// 第一帧出来了，或已经判定画不出来：一次运行只判一次。
	let settled = false;
	const write = (next) => {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `${JSON.stringify(next)}\n`);
		record = next;
	};
	const state = () => ({ enabled: !record.disabled, active: !off, auto: record.disabled && record.by === "auto" });
	return {
		state,
		/** 用户在设置里开关，下次打开生效。@param {boolean} enabled 用不用显卡加速 @returns {object} 新的状态 */
		save(enabled) {
			write({ disabled: !enabled, by: "user" });
			log({ category: "graphics-changed", mode: enabled ? "on" : "off" });
			return state();
		},
		/** 第一帧画出来了。@returns {boolean} 要不要告诉用户：自动关掉以后第一次正常打开时为真 */
		painted() {
			if (settled) return false;
			settled = true;
			if (!record.disabled || record.by !== "auto" || record.told) return false;
			try {
				write({ ...record, told: true });
			} catch {
				// 记不下来就下次再说一遍，不影响使用。
			}
			return true;
		},
		/**
		 * 一直画不出第一帧。
		 * @param {string} reason 怎么看出来的，记日志用
		 * @returns {boolean} 要不要重新打开：已经记下不用显卡加速时为真。每个版本最多自动试一次，不会反复重启
		 */
		blank(reason) {
			if (settled) return false;
			settled = true;
			if (off || record.failed === version) {
				log({ category: "graphics-blank", reason, mode: off ? "off" : "on" });
				// 自动关掉以后还是没有画面，说明不是显卡的事：改回来，这个版本不再试。
				if (record.by === "auto" && !record.told)
					try {
						write({ disabled: false, failed: version });
					} catch {}
				return false;
			}
			try {
				write({ disabled: true, by: "auto" });
			} catch (error) {
				// 记不下来就不能重新打开，否则每次都会再来一遍。
				log({ category: "graphics-blank", reason, message: String(error?.message ?? error) });
				return false;
			}
			log({ category: "graphics-fallback", reason });
			return true;
		},
	};
}

/** 看得见却一帧没动，或者页面一句不回，要持续几秒才算卡住。很慢的电脑加载也会停几秒，宁可晚一点。 */
const STUCK_SECONDS = 20;

/**
 * 打开后盯着第一批画面。显卡卡住有两种样子：页面照常在跑，只是一帧都画不出来；或者页面在等显卡，整个停住，一句话都不回。
 * 数的是页面报来的次数和主进程自己的计时，电脑慢、睡眠过都不会误判；最小化、锁屏或被完全挡住时本来就不画，不算。
 * @param {object} options 选项
 * @param {() => boolean} options.shown 窗口是不是开着且没有最小化
 * @param {(reason: "no-frame" | "no-answer") => void} options.blank 判定画不出来，最多调用一次
 * @returns {{heard: (state: string) => void, stop: () => void}} heard 收页面报来的状态（loading 还在加载、drawing 有新的一帧、visible 看得见但没有新的一帧、hidden），stop 为不用再盯
 */
export function watchFirstFrame({ shown, blank }) {
	let visible = 0;
	let silent = 0;
	let hidden = false;
	let done = false;
	const stop = () => {
		done = true;
		clearInterval(timer);
	};
	const finish = (reason) => {
		if (done) return;
		stop();
		blank(reason);
	};
	const timer = setInterval(() => {
		// 看不见的页面定时器会被放慢，隔很久才报一次，不能当成停住。
		silent = hidden || !shown() ? 0 : silent + 1;
		if (silent >= STUCK_SECONDS) finish("no-answer");
	}, 1000);
	timer.unref();
	return {
		heard(state) {
			silent = 0;
			hidden = state === "hidden";
			visible = state === "visible" ? visible + 1 : 0;
			if (visible >= STUCK_SECONDS) finish("no-frame");
		},
		stop,
	};
}
