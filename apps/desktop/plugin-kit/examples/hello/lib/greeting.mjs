/**
 * 按时段生成问候语。包内的相对 import 与入口模块共用同一个插件地址前缀，可以照常拆文件。
 * @param {Date} [now] 当前时间
 * @returns {string} 问候语
 */
export function greeting(now = new Date()) {
	const hour = now.getHours();
	if (hour < 11) return "早上好，今天先做哪件事？";
	if (hour < 18) return "下午好，接着上午的进度继续。";
	return "晚上好，收个尾就休息吧。";
}
