import { readFileSync } from "node:fs";

// 网络代理设置的校验、读取与 Electron 代理配置映射。设置保存在 network.json，需在创建窗口前同步读取。

const modes = new Set(["system", "direct", "manual"]);
const addressHint = "请输入形如 http://主机:端口 的 HTTP 代理地址。";

/**
 * 校验并规范化代理设置。切换到跟随系统或不使用代理时保留上次的手动地址，再选回手动不必重填。
 * @param {{mode?: unknown, url?: unknown}} input 界面提交的模式与地址
 * @returns {{mode: "system" | "direct" | "manual", url?: string}} 规范化后的设置
 * @throws {Error} 模式无效或手动地址不合规时
 */
export function normalizeProxy({ mode, url } = {}) {
	if (!modes.has(mode)) throw new Error("无效的代理设置。");
	const text = typeof url === "string" ? url.trim() : "";
	if (mode !== "manual") {
		const kept = text && proxyAddress(text, false);
		return kept ? { mode, url: kept } : { mode };
	}
	return { mode, url: proxyAddress(text, true) };
}

/**
 * 把手动代理地址规范化为 http://主机:端口。
 * @param {string} text 用户输入的地址
 * @param {boolean} strict 为 true 时不合规即报错，否则返回 undefined
 * @returns {string | undefined} 规范化后的地址
 */
function proxyAddress(text, strict) {
	const fail = (message = addressHint) => {
		if (strict) throw new Error(message);
		return undefined;
	};
	if (!text || text.length > 2048) return fail();
	const parsed = URL.parse(text);
	if (!parsed) return fail();
	if (parsed.protocol !== "http:") return fail("只支持 HTTP 代理地址。");
	if (parsed.username || parsed.password) return fail("暂不支持需要用户名密码的代理。");
	if (!parsed.hostname || (parsed.pathname !== "/" && parsed.pathname !== "") || parsed.search || parsed.hash)
		return fail();
	// host 已含端口；IPv6 主机名带方括号。缺省端口按 80。
	return `http://${parsed.host}`;
}

/**
 * 映射为 Electron session.setProxy 的配置。手动代理用单个 HTTP 代理承载所有协议（HTTPS 经 CONNECT）；
 * Chromium 默认不代理 localhost 与回环地址，本机模型服务仍直连。
 * @param {{mode: string, url?: string}} setting 规范化后的设置
 * @returns {{mode: string, proxyRules?: string}} Electron 代理配置
 */
export function proxyConfig(setting) {
	if (setting?.mode === "direct") return { mode: "direct" };
	if (setting?.mode === "manual" && setting.url) return { mode: "fixed_servers", proxyRules: setting.url };
	return { mode: "system" };
}

/**
 * 同步读取保存的代理设置；文件缺失、损坏或内容不合规时跟随系统。
 * @param {string} path network.json 路径
 * @returns {{mode: "system" | "direct" | "manual", url?: string}} 代理设置
 */
export function readProxySetting(path) {
	try {
		return normalizeProxy(JSON.parse(readFileSync(path, "utf8"))?.proxy);
	} catch {
		return { mode: "system" };
	}
}
