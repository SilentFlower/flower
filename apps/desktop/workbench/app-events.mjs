/**
 * 应用自身的运行记录：意外报错、窗口打不开或卡住、退出、睡眠与卡顿，出问题时看日志就能分清是哪一种。
 * 都在入口登记一次，以后新增的窗口和页面调用自动记到，不用各处再写。只记元数据：不记网址路径、文件路径与文件名。
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, posix } from "node:path";

/** 开始打开后多久还没有内容算打不开，毫秒。正常 1～7 秒。 */
const SLOW_PAGE = 15_000;

/**
 * 去掉报错说明里的文件路径与文件名：里面可能有客户、项目的名字。扩展名留着，看得出是哪类文件。
 * @param {unknown} value 说明 @returns {string} 去掉后的文字
 */
export function hideFiles(value) {
	return (
		String(value)
			// 盘符开头、网络共享与常见根目录开头的路径，到引号、换行或全角标点为止（路径里可以有空格）。网址交给 redact。
			.replace(
				/(?<![A-Za-z])(?:[A-Za-z]:[\\/]|\\\\)[^"'`<>|\r\n\u3000-\u303f\uff00-\uffef]*|(?<![\w:/.])\/(?:home|Users|mnt|tmp|root|var|opt|private|Volumes|Applications)\/[^"'`<>\r\n\u3000-\u303f\uff00-\uffef]*/g,
				"[path]",
			)
			.replace(/「[^「」]*(\.[A-Za-z0-9]{1,8})」/g, "「*$1」")
	);
}

/**
 * 一个错误要记的内容：说明、错误码与抛出的位置（只有源码文件名和行号）。
 * @param {unknown} error 错误 @returns {{message: string, code?: string | number, where?: string}} 日志字段
 */
export function errorFields(error) {
	const code = error?.code;
	const where = /^\s+at .*?([\w.-]+\.[cm]?js)(?:\?[^:\s]*)?:(\d+):\d+\)?$/m.exec(String(error?.stack ?? ""));
	return {
		message: hideFiles(error?.message ?? error),
		...((typeof code === "string" || typeof code === "number") && { code }),
		...(where && { where: `${where[1]}:${where[2]}` }),
	};
}

/**
 * 同一条记录一分钟内反复出现时只写第一条，过后补一条带次数的，免得把有用的日志挤掉。
 * @param {(entry: object) => void} write 写一条日志 @param {{wait?: number}} [options] wait 为合并多久，毫秒
 * @returns {{log: (entry: object) => void, close: () => void}} 写日志，以及退出前把还没写的次数写掉
 */
export function createRepeats(write, { wait = 60_000 } = {}) {
	const held = new Map();
	const settle = (key) => {
		const { entry, count, timer } = held.get(key);
		held.delete(key);
		clearTimeout(timer);
		if (count) write({ ...entry, count });
	};
	return {
		log(entry) {
			const key = JSON.stringify({ ...entry, durationMs: undefined });
			const same = held.get(key);
			if (same) {
				same.count += 1;
				return;
			}
			// 一分钟里冒出这么多种不同的报错，后面的多半是连带的。
			if (held.size >= 200) return;
			const timer = setTimeout(settle, wait, key);
			timer.unref?.();
			held.set(key, { entry, count: 0, timer });
			write(entry);
		},
		close() {
			for (const key of [...held.keys()]) settle(key);
		},
	};
}

/**
 * 记下主进程没有接住的报错。只旁观，不改变原来的处理（弹框或继续运行）。
 * @param {NodeJS.Process} target 进程 @param {{log: (entry: object) => void, last: (entry: object) => void}} options log 为平常写日志，last 为马上写完：应用可能就此退出
 * @returns {() => void} 停止记录
 */
export function watchErrors(target, { log, last }) {
	const crashed = (error, kind) => last({ category: "main-error", kind, ...errorFields(error) });
	const rejected = (error) => log({ category: "main-error", kind: "unhandledRejection", ...errorFields(error) });
	target.on("uncaughtExceptionMonitor", crashed);
	target.on("unhandledRejection", rejected);
	return () => {
		target.off("uncaughtExceptionMonitor", crashed);
		target.off("unhandledRejection", rejected);
	};
}

/** 网址的主机。@param {string} url 网址 @returns {string} 主机，没有时为空 */
const hostOf = (url) => URL.parse(url)?.hostname ?? "";
const loopback = (host) => host === "localhost" || host === "[::1]" || host.startsWith("127.");

/**
 * 数一个弹窗还在等哪些网站，并记下没成功的请求：弹窗空白时据此分清是网络不通还是画不出来。
 * @param {object} requests 弹窗所在分区的 webRequest。只用开始、完成与失败三种监听，不占用别处拦截用的 onBeforeRequest
 * @param {(entry: object) => void} failed 有请求失败
 * @returns {() => string} 还在等的网站，如 a.example×2；没有时为空
 */
function trackRequests(requests, failed) {
	const waiting = new Map();
	requests.onSendHeaders(({ id, url }) => waiting.set(id, hostOf(url)));
	requests.onCompleted(({ id }) => waiting.delete(id));
	requests.onErrorOccurred(({ id, url, error }) => {
		waiting.delete(id);
		const host = hostOf(url);
		// 自己取消的不算；连本机端口失败是登录页在找本机的钉钉，也不算。
		if (error !== "net::ERR_ABORTED" && error !== "net::ERR_CACHE_MISS" && !loopback(host))
			failed({ host, message: error });
	});
	return () => {
		const counts = new Map();
		for (const host of waiting.values()) if (!loopback(host)) counts.set(host, (counts.get(host) ?? 0) + 1);
		return [...counts].map(([host, count]) => `${host}×${count}`).join(" ");
	};
}

/**
 * 记下每个窗口与网页的加载结果：打开了多久、打不开、一直空白、卡住、进程没了，以及主窗口与弹窗页面自己的报错。
 * @param {import("electron").App} app Electron 的 app
 * @param {object} options 选项
 * @param {(entry: object) => void} options.log 写日志
 * @param {(contents: object) => "main" | "web" | "popup"} options.describe 是哪种：主窗口；用户看的或 AI 读的网页（不记是哪个网站）；扩展开的弹窗
 * @param {() => boolean} options.leaving 正在退出：这时页面进程结束是正常的 @param {() => number} [options.now] 当前时间
 * @returns {void}
 */
export function watchContents(app, { log, describe, leaving, now = Date.now }) {
	app.on("web-contents-created", (_event, contents) => {
		let kind;
		let loading;
		let stalledAt;
		let waiting;
		const kindOf = () => {
			kind ??= describe(contents);
			return kind;
		};
		const note = (category, fields) => log({ category, window: kindOf(), ...fields });
		/** 主框架的一次加载有了结果。@returns {{durationMs: number} & object | undefined} 用了多久等，没有进行中的加载时没有 */
		const settle = () => {
			if (!loading) return undefined;
			const { started, host, timer } = loading;
			clearTimeout(timer);
			loading = undefined;
			return { ...(kind === "popup" && host && { host }), durationMs: now() - started };
		};
		/**
		 * 还没有内容时卡在哪：opened 为有没有拿到网页，另写还在等哪些网站。拿到了网页、又没在等网站，多半是画不出来。
		 * @returns {object} 日志字段
		 */
		const stuckAt = () => {
			const pending = waiting?.();
			return {
				...(kind === "popup" && loading.host && { host: loading.host }),
				outcome: loading.opened ? "opened" : "not-opened",
				...(pending && { message: `还在等 ${pending}` }),
				durationMs: now() - loading.started,
			};
		};
		contents.on("did-start-navigation", ({ url = "", isMainFrame, isSameDocument }) => {
			if (!isMainFrame || isSameDocument || url.startsWith("devtools:")) return;
			settle();
			if (kindOf() === "popup")
				waiting ??= trackRequests(contents.session.webRequest, (entry) => note("page-request-failed", entry));
			const timer = setTimeout(() => {
				note("page-slow", stuckAt());
				loading.slow = true;
			}, SLOW_PAGE);
			timer.unref?.();
			loading = { started: now(), host: hostOf(url), opened: false, timer };
		});
		contents.on("did-navigate", () => {
			if (loading) loading.opened = true;
		});
		contents.on("dom-ready", () => {
			const slow = loading?.slow;
			const result = settle();
			// 网页打得开就不记，打开慢到记过 page-slow 的补一条结果。
			if (result && (kind !== "web" || slow)) note("page-loaded", result);
		});
		contents.on("did-fail-load", (_failure, code, description, _url, mainFrame) => {
			// -3 是被新的加载取代（如重新加载），不算失败。
			if (mainFrame && code !== -3) note("page-failed", { ...settle(), code, message: description });
		});
		contents.on("destroyed", () => {
			// 弹窗还没有内容就被关掉：看得出等了多久、那时卡在哪。
			if (loading && kind === "popup") log({ category: "page-closed", window: kind, ...stuckAt() });
			settle();
		});
		contents.on("preload-error", (_failure, _path, error) => note("preload-failed", errorFields(error)));
		contents.on("render-process-gone", (_gone, details) => {
			if (!leaving()) note("renderer-gone", { reason: details?.reason, exitCode: details?.exitCode });
		});
		contents.on("unresponsive", () => {
			stalledAt = now();
			note("page-unresponsive");
		});
		// 恢复时记下卡了多久；只有 page-unresponsive 没有这一行，说明一直没恢复。
		contents.on("responsive", () => {
			if (stalledAt === undefined) return;
			note("page-responsive", { durationMs: now() - stalledAt });
			stalledAt = undefined;
		});
		// 页面脚本没接住的报错都会出现在控制台。弹窗也记：脚本出错时页面算加载完了，却是空白的。用户看的网页不记。
		contents.on("console-message", ({ level, message, sourceId = "", lineNumber }) => {
			if (level !== "error" || kindOf() === "web") return;
			const file = posix.basename(URL.parse(sourceId)?.pathname ?? "");
			note("page-error", {
				message: hideFiles(message),
				...(/^[\w.-]+\.(?:[cm]?js|html)$/.test(file) && { where: `${file}:${lineNumber}` }),
			});
		});
	});
}

/**
 * 上次是不是正常退出的，以及从哪一版更新来的。崩溃、被强行结束、断电时来不及写退出记录，下次打开从这里看得出来。
 * @param {string} path 记录文件 @param {string} version 应用版本
 * @returns {{fields: {previous: "first" | "clean" | "unclean", from?: string}, close: () => void}} 写进启动日志的字段，以及正常退出时调用
 */
export function openRunRecord(path, version) {
	let last;
	try {
		last = JSON.parse(readFileSync(path, "utf8"));
	} catch {}
	const save = (open) => {
		try {
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, `${JSON.stringify({ version, open })}\n`);
		} catch {
			// 写不下只是下次看不出来，不影响使用。
		}
	};
	save(true);
	return {
		fields: {
			previous: !last ? "first" : last.open === false ? "clean" : "unclean",
			...(typeof last?.version === "string" && last.version !== version && { from: last.version }),
		},
		close: () => save(false),
	};
}

/**
 * 主进程卡住 5 秒以上时记下卡了多久：这时整个窗口点什么都没反应。电脑睡眠也会让计时停住，不算。
 * @param {(entry: object) => void} log 写日志 @param {() => number} [now] 当前时间
 * @returns {{resumed: () => void, stop: () => void}} 电脑刚唤醒时调用，以及停止
 */
export function watchStalls(log, now = Date.now) {
	const every = 2000;
	let last = now();
	let held;
	const timer = setInterval(() => {
		const durationMs = now() - last - every;
		last = now();
		if (durationMs < 5000) return;
		// 唤醒的通知可能晚一点才到，等一下再记。
		clearTimeout(held);
		held = setTimeout(() => log({ category: "main-stalled", durationMs }), 3000);
		held.unref?.();
	}, every);
	timer.unref?.();
	return {
		resumed() {
			clearTimeout(held);
			last = now();
		},
		stop() {
			clearInterval(timer);
			clearTimeout(held);
		},
	};
}
