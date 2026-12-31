import { basename } from "node:path";
import { brand } from "./brand.mjs";
import { redact } from "./run-log.mjs";
import { modelApiNames } from "./ui/model-apis.mjs";

// 诊断信息的文字与导出文件。只含版本、平台、代理与配置摘要，不含会话、密钥、请求头、环境变量值与命令参数。

const proxyModes = { system: "跟随系统", direct: "不使用代理", manual: "手动" };
const mcpStates = {
	idle: "未连接",
	connecting: "连接中",
	connected: "已连接",
	failed: "连接失败",
	"needs-login": "需要登录",
	disabled: "已停用",
};

const officialStates = {
	absent: "没有下载",
	downloading: "下载中",
	installing: "安装中",
	ready: "已装好",
	failed: "下载失败",
};

/**
 * 生成可复制、可导出的诊断信息，整体经运行日志的脱敏规则处理。
 * @param {object} info 诊断数据
 * @param {string} info.generatedAt 生成时间
 * @param {string} info.version 包里的版本 @param {string} info.label 给人看的版本 @param {string} [info.base] 企业包所用的开源产品与版本
 * @param {string} info.channel 产品线：stable、qa 或 enterprise
 * @param {{track?: string, beta?: boolean}} [info.update] 更新状态：选的更新渠道、当前版本是不是测试版
 * @param {string} info.platform 平台
 * @param {string} info.arch 架构
 * @param {string} [info.system] 系统版本
 * @param {string} info.electron Electron 版本
 * @param {string} info.chrome Chromium 版本
 * @param {string} info.node Node 版本
 * @param {string} info.pi pi 版本
 * @param {string} info.logDirectory 日志目录
 * @param {{mode: string, url?: string}} info.proxy 代理设置
 * @param {{enabled: boolean, active: boolean, auto: boolean}} [info.graphics] 显卡加速，只有 Windows 有
 * @param {{auto: boolean, threshold: number}} [info.compaction] 自动压缩设置
 * @param {object[]} [info.services] 模型服务（publicService 的结果，active 标记当前服务）；工作台没初始化时没有
 * @param {object[]} [info.mcp] MCP 服务（管理器 list 的结果）；工作台没初始化时没有
 * @param {Record<string, object>} [info.official] 官方插件（createOfficialPlugins 的 state 结果）；工作台没初始化时没有
 * @param {string} [info.startup] 工作台没初始化时停在哪一步（企业阻断页、登录关卡）
 * @param {string} [home] 用户主目录，替换为 ~
 * @returns {string} 多行诊断信息
 */
export function diagnosticText(info, home) {
	const proxy =
		info.proxy?.mode === "manual" ? `手动（${info.proxy.url}）` : (proxyModes[info.proxy?.mode] ?? "跟随系统");
	const lines = [
		`${brand.product} 诊断信息`,
		`生成时间：${info.generatedAt}`,
		`应用版本：${info.label}${info.update?.beta ? " 测试版" : ""}（${[
			info.channel,
			info.label !== info.version && `包 ${info.version}`,
			info.base && `基于 ${info.base}`,
			`更新渠道：${info.update?.track === "beta" ? "测试版" : "稳定版"}`,
		]
			.filter(Boolean)
			.join("，")}）`,
		`平台：${info.platform} ${info.arch}${info.system ? `，系统版本 ${info.system}` : ""}`,
		`运行环境：${[
			["Electron", info.electron],
			["Chromium", info.chrome],
			["Node", info.node],
			["pi", info.pi],
		]
			.filter(([, version]) => version)
			.map(([name, version]) => `${name} ${version}`)
			.join("，")}`,
		`日志目录：${info.logDirectory}`,
		`网络代理：${proxy}`,
		...(info.graphics
			? [
					`显卡加速：${info.graphics.enabled ? "开启" : info.graphics.auto ? "关闭（画不出画面时自动关的）" : "关闭"}${
						info.graphics.active === info.graphics.enabled ? "" : `，这次运行${info.graphics.active ? "用着" : "没用"}`
					}`,
				]
			: []),
	];
	for (const [id, { enabled, status, versions, skills, error }] of Object.entries(info.official ?? {}))
		lines.push(
			`官方插件 ${id}：${enabled ? "已启用" : "未启用"}，${officialStates[status] ?? status}${error ? `（${error}）` : ""}，组件 ${Object.entries(
				versions,
			)
				.map(([name, version]) => `${name} ${version}`)
				.join("、")}${skills ? `，技能 ${skills.version}${skills.error ? `（${skills.error}）` : ""}` : ""}`,
		);
	if (info.compaction)
		lines.push(`自动压缩：${info.compaction.auto ? `开启，上下文达到 ${info.compaction.threshold}% 时触发` : "关闭"}`);
	if (info.startup) {
		lines.push(`工作台尚未初始化：${info.startup}`, "（模型服务与 MCP 服务尚未读取）");
		return redact(lines.join("\n"), home);
	}
	lines.push("", "模型服务：");
	if (!info.services.length) lines.push("- 未配置");
	for (const service of info.services) {
		const host = URL.parse(service.baseUrl ?? "")?.host ?? "地址无效";
		const window = service.context?.limit;
		const output = service.models?.find((entry) => entry.id === service.modelId)?.output?.limit;
		const key = service.keyUnavailable ? "已保存但无法解密" : service.hasKey ? "已设置" : "未设置";
		lines.push(
			`- ${service.name}${service.active ? "（当前）" : ""}：主机 ${host}，模型 ${service.modelId || "未选择"}，` +
				`接口 ${modelApiNames[service.api] ?? modelApiNames["openai-completions"]}，` +
				`上下文窗口 ${window ?? "按预设"}，输出上限 ${output ?? "按预设"}，API Key ${key}`,
		);
	}
	lines.push("", "MCP 服务：");
	if (!info.mcp.length) lines.push("- 未添加");
	for (const server of info.mcp) {
		const target =
			server.transport === "http"
				? `HTTP ${URL.parse(server.url ?? "")?.host ?? "地址无效"}`
				: `本机命令 ${basename(server.command ?? "")}`;
		lines.push(
			`- ${server.name}：${target}，${mcpStates[server.status] ?? server.status}${server.signedIn ? "，已登录" : ""}`,
		);
	}
	return redact(lines.join("\n"), home);
}

/**
 * 拼出导出的诊断文件：诊断信息在前，随后按时间先后附上各日志文件原文（日志写入时已脱敏）。
 * @param {string} text 诊断信息
 * @param {{name: string, content: string}[]} logs 日志文件名与内容
 * @returns {string} 文件内容
 */
export function diagnosticBundle(text, logs) {
	const sections = logs.map(({ name, content }) => `===== 运行日志 ${name} =====\n${content.trimEnd()}`);
	return `${[text, ...(sections.length ? sections : ["===== 运行日志 =====\n（暂无）"])].join("\n\n")}\n`;
}
