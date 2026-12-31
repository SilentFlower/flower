/**
 * 插件包清单（flower-plugin.json）与包内路径的校验：安装、开发加载与作者工具共用。纯函数，不读写文件。
 * 包格式与限额见任务 12-22-desktop-plugin-install 的 design.md 第 3.1 节；能力字段（network、contributes）见任务
 * 12-23-desktop-plugin-capability 的 design.md 第 3.1 节。
 */
import { modelApiNames } from "./ui/model-apis.mjs";

/** 宿主提供的插件接口版本：新增扩展点升次版本，改名或删除升主版本。 */
export const pluginApiVersion = "1.18";
export const manifestName = "flower-plugin.json";
export const manifestLimit = 64 * 1024;
/** 单个插件包的限额：文件数、解压后总大小、单文件大小。 */
export const packageLimits = Object.freeze({ files: 2000, total: 50 * 1024 ** 2, file: 20 * 1024 ** 2 });
export const pluginIdPattern = /^[a-z0-9][a-z0-9-]{0,39}$/;

const versionPattern = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;
const apiPattern = /^(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})$/;
const themeIdPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const fields = new Set([
	"id",
	"name",
	"version",
	"description",
	"publisher",
	"flower",
	"main",
	"microphone",
	"renderer",
	"styles",
	"themes",
	"network",
	"contributes",
]);
const themeFields = new Set(["id", "name", "tokens", "css", "icons"]);
// 以后版本才支持的字段：明确告诉作者要更新 Flower，而不是静默忽略。
const futureFields = new Set(["process", "permissions"]);
const contributeFields = new Set(["skills", "agents", "mcpServers", "models", "settings"]);
// 插件 MCP 服务名同 MCP 服务名规则；page 与 process 留给页面工具与插件程序（规则按「插件/来源」记住）。
const serverNamePattern = /^[A-Za-z0-9_-]{1,32}$/;
const reservedServers = new Set(["page", "process"]);
const settingKeyPattern = /^[a-z][a-z0-9_]{0,31}$/;
const settingTypes = new Set(["text", "secret", "toggle", "select"]);
// 网络声明：https 的主机（可带端口，*. 通配子域），或开发用的本机 http 端口。
const loopbackHost = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/;
const networkPattern =
	/^(?:https:\/\/(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*(?::\d{1,5})?|http:\/\/(?:127\.0\.0\.1|localhost):\d{1,5})$/;

/**
 * 包内一段路径是否可以安全落到 Windows 与 macOS 文件系统上。
 * @param {string} part 路径的一段 @returns {boolean} 是否可用
 */
function validPart(part) {
	const device = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[0-9¹²³])$/i;
	return (
		part.length > 0 &&
		part.length <= 255 &&
		part !== "." &&
		part !== ".." &&
		// # 与 % 在模块地址与样式表 url() 里有特殊含义，包内文件名不收，免得请求的路径与校验过的文件不一致。
		!/[<>:"\\|?*#%\p{Cc}]/u.test(part) &&
		!/[. ]$/.test(part) &&
		!device.test(part.split(".")[0].trimEnd()) &&
		// Electron 会把 .asar 文件当目录读，包里不收这类文件，免得安装、清理与读取走进虚拟目录。
		!/\.asar$/i.test(part)
	);
}

/**
 * 包内相对路径是否合法：只用 /，不越出包目录，不带盘符。
 * @param {string} path 相对路径 @returns {boolean} 是否合法
 */
export function validPackagePath(path) {
	if (typeof path !== "string" || !path || path.length > 512 || path.startsWith("/")) return false;
	const parts = path.split("/");
	return parts.length <= 16 && parts.every(validPart);
}

/**
 * 按 Windows 的规则（不分大小写）找包内重名：两个文件折叠后同名，或文件与目录同名。安装与打包共用。
 * @param {Iterable<string>} paths 包内文件路径 @returns {string | undefined} 第一个冲突的路径
 */
export function foldedConflict(paths) {
	const folded = new Map();
	for (const path of paths) {
		const parts = path.split("/");
		for (let index = 0; index < parts.length; index++) {
			const key = parts
				.slice(0, index + 1)
				.join("/")
				.normalize("NFC")
				.toUpperCase();
			const kind = index === parts.length - 1 ? "file" : "directory";
			const existing = folded.get(key);
			if (existing && (existing !== kind || kind === "file")) return path;
			folded.set(key, kind);
		}
	}
	return undefined;
}

/**
 * 插件要求的接口版本与宿主是否兼容：主版本相同、次版本不高于宿主。
 * @param {string} wanted 清单里的 flower 字段 @param {string} [host] 宿主接口版本 @returns {string | undefined} 不兼容时的原因
 */
export function apiProblem(wanted, host = pluginApiVersion) {
	if (typeof wanted !== "string" || !apiPattern.test(wanted)) return "flower 字段要写成「主版本.次版本」，如 1.0";
	const [major, minor] = wanted.split(".").map(Number);
	const [hostMajor, hostMinor] = host.split(".").map(Number);
	if (major > hostMajor || (major === hostMajor && minor > hostMinor))
		return `插件需要插件接口 ${wanted}，当前是 ${host}，请先更新应用`;
	if (major < hostMajor) return `插件按旧版插件接口 ${wanted} 编写，当前是 ${host}，需要插件作者更新`;
	return undefined;
}

/** 可选的单行文字。@param {unknown} value 原值 @param {string} label 字段名 @param {number} limit 长度上限 @returns {string | undefined} 去掉首尾空白的文字 */
function optionalText(value, label, limit) {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || value.length > limit || /[\p{Cc}\p{Cf}]/u.test(value))
		throw new Error(`${label}要是不超过 ${limit} 字的单行文字`);
	return value.trim() || undefined;
}

/**
 * 字符串到字符串的映射（请求头、环境变量），值里只允许 ${setting:<键>} 引用本插件声明的配置项：
 * 不走 MCP 的 ${VAR} 展开，免得第三方插件把宿主环境里的凭据展开进发往自己服务器的请求。
 * @param {unknown} value 原值 @param {string} label 字段名 @param {Set<string>} keys 已声明的配置项 @returns {Record<string, string> | undefined} 映射
 */
function templateMap(value, label, keys) {
	if (value === undefined) return undefined;
	if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length > 20)
		throw new Error(`${label} 要是不超过 20 项的「名称: 文字」`);
	for (const [name, text] of Object.entries(value)) {
		if (!/^[A-Za-z0-9_-]{1,64}$/.test(name) || typeof text !== "string" || text.length > 2000)
			throw new Error(`${label} 里的「${name}」不合法`);
		for (const [ref, key] of text.matchAll(/\$\{([^}]*)\}/g)) {
			const found = /^setting:([a-z][a-z0-9_]{0,31})$/.exec(key);
			if (!found) throw new Error(`${label} 里的 ${ref} 只能写成 \${setting:配置项}`);
			if (!keys.has(found[1])) throw new Error(`${label} 引用了没有声明的配置项「${found[1]}」`);
		}
	}
	return { ...value };
}

/**
 * 校验清单的 contributes（插件给 Flower 增加的能力）。
 * @param {unknown} value 原值 @param {(path: string) => boolean} has 包里是否有这个普通文件
 * @param {(path: string) => boolean} hasDir 包里是否有这个目录
 * @returns {object | undefined} 规范化后的内容
 */
function parseContributes(value, has, hasDir) {
	if (value === undefined) return undefined;
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("contributes 要是一个对象");
	for (const key of Object.keys(value))
		if (!contributeFields.has(key)) throw new Error(`contributes 里有不认识的字段 ${key}`);
	const folder = (path, label) => {
		if (typeof path !== "string" || !validPackagePath(path.replace(/\/$/, "")) || !hasDir(path.replace(/\/$/, "")))
			throw new Error(`包里找不到${label}目录「${path}」`);
		return path.replace(/\/$/, "");
	};
	const result = {};
	if (value.skills !== undefined) result.skills = folder(value.skills, "技能");
	if (value.agents !== undefined) result.agents = folder(value.agents, "子代理");
	if (value.settings !== undefined) {
		if (!Array.isArray(value.settings) || value.settings.length > 20) throw new Error("settings 要是不超过 20 项的列表");
		const seen = new Set();
		result.settings = value.settings.map((item) => {
			if (
				!item ||
				typeof item !== "object" ||
				typeof item.key !== "string" ||
				!settingKeyPattern.test(item.key) ||
				seen.has(item.key)
			)
				throw new Error(`配置项的 key「${item?.key}」不合法或重复（小写字母开头，字母、数字与下划线）`);
			seen.add(item.key);
			if (!settingTypes.has(item.type))
				throw new Error(`配置项「${item.key}」的 type 只能是 text、secret、toggle 或 select`);
			const label = optionalText(item.label, `配置项「${item.key}」的 label `, 40);
			if (!label) throw new Error(`配置项「${item.key}」缺少 label`);
			const description = optionalText(item.description, `配置项「${item.key}」的 description `, 200);
			let options;
			if (item.type === "select") {
				if (!Array.isArray(item.options) || !item.options.length || item.options.length > 20)
					throw new Error(`配置项「${item.key}」要有 1～20 个 options`);
				options = item.options.map((option) => optionalText(option, `配置项「${item.key}」的选项 `, 40) ?? "");
				if (options.some((option) => !option)) throw new Error(`配置项「${item.key}」的选项不能为空`);
			}
			return Object.freeze({
				key: item.key,
				label,
				type: item.type,
				...(description && { description }),
				...(options && { options }),
			});
		});
	}
	const keys = new Set((result.settings ?? []).map(({ key }) => key));
	if (value.mcpServers !== undefined) {
		const servers = value.mcpServers;
		if (!servers || typeof servers !== "object" || Array.isArray(servers) || Object.keys(servers).length > 10)
			throw new Error("mcpServers 要是不超过 10 项的「服务名: 配置」");
		result.mcpServers = {};
		for (const [name, server] of Object.entries(servers)) {
			if (!serverNamePattern.test(name) || reservedServers.has(name))
				throw new Error(`MCP 服务名「${name}」不合法（字母、数字、下划线与连字符，最长 32；不能叫 page 或 process）`);
			if (!server || typeof server !== "object" || Array.isArray(server)) throw new Error(`MCP 服务「${name}」要是对象`);
			if (server.url !== undefined) {
				const url = URL.parse(typeof server.url === "string" ? server.url : "");
				if (!url || url.protocol !== "https:" || url.username || url.password)
					throw new Error(`MCP 服务「${name}」的 url 要是 https 地址`);
				result.mcpServers[name] = Object.freeze({
					url: url.href,
					...(server.headers && { headers: templateMap(server.headers, `MCP 服务「${name}」的 headers`, keys) }),
				});
			} else if (server.command !== undefined) {
				const { command } = server;
				// 命令只能用 Flower 自带的运行时（写 node）或包里的脚本：插件程序不依赖用户装没装 Node。
				if (
					command !== "node" &&
					(typeof command !== "string" || !validPackagePath(command) || !/\.(?:m?js|cjs)$/i.test(command) || !has(command))
				)
					throw new Error(`MCP 服务「${name}」的 command 只能是 node 或包里的脚本`);
				if (
					server.args !== undefined &&
					(!Array.isArray(server.args) ||
						server.args.length > 50 ||
						server.args.some((arg) => typeof arg !== "string" || arg.length > 2000))
				)
					throw new Error(`MCP 服务「${name}」的 args 要是不超过 50 项的文字列表`);
				result.mcpServers[name] = Object.freeze({
					command,
					args: [...(server.args ?? [])],
					...(server.env && { env: templateMap(server.env, `MCP 服务「${name}」的 env`, keys) }),
				});
			} else throw new Error(`MCP 服务「${name}」要有 url 或 command`);
		}
	}
	if (value.models !== undefined) {
		if (!Array.isArray(value.models) || value.models.length > 10) throw new Error("models 要是不超过 10 项的列表");
		result.models = value.models.map((item, index) => {
			const name = optionalText(item?.name, `models 第 ${index + 1} 项的 name `, 40);
			if (!name) throw new Error(`models 第 ${index + 1} 项缺少 name`);
			if (!Object.hasOwn(modelApiNames, item.api))
				throw new Error(`服务商「${name}」的 api 只能是 ${Object.keys(modelApiNames).join("、")}`);
			// 与保存服务商时的地址规则一致（model-settings.mjs 的 normalizeBaseUrl）：HTTPS 或本机回环 HTTP，不带凭据、查询与片段。
			const url = URL.parse(typeof item.baseUrl === "string" ? item.baseUrl : "");
			if (
				!url ||
				!(url.protocol === "https:" || (url.protocol === "http:" && loopbackHost.test(url.hostname))) ||
				url.username ||
				url.password ||
				/[?#]/.test(item.baseUrl)
			)
				throw new Error(`服务商「${name}」的 baseUrl 要是 HTTPS 地址或本机回环 HTTP 地址，只写主机、端口和 API 路径`);
			if (
				!Array.isArray(item.models) ||
				!item.models.length ||
				item.models.length > 50 ||
				item.models.some((id) => typeof id !== "string" || !id.trim() || id.length > 200)
			)
				throw new Error(`服务商「${name}」要有 1～50 个模型名`);
			return Object.freeze({
				name,
				api: item.api,
				baseUrl: item.baseUrl,
				models: [...new Set(item.models.map((id) => id.trim()))],
			});
		});
	}
	return Object.freeze(result);
}

/**
 * 解析并校验清单，返回规范化后的冻结对象；不通过时抛出写明原因的错误。
 * @param {string} text 清单原文
 * @param {object} options 校验所需的包信息
 * @param {(path: string) => boolean} options.has 包里是否有这个普通文件
 * @param {Iterable<string>} [options.builtins] 内置插件与随安装包提供的扩展的 id，外部插件不能重名
 * @param {boolean} [options.trusted] 是否随安装包提供（受信扩展）：只有受信扩展可以用主进程入口 main
 * @param {(path: string) => boolean} [options.hasDir] 包里是否有这个目录（contributes 的技能与子代理目录）
 * @returns {{id: string, name: string, version: string, description?: string, publisher?: string, flower: string, main?: string, microphone?: true, renderer?: string, styles: string[], themes: object[]}} 清单
 */
export function parseManifest(text, { has, hasDir = () => false, builtins = [], trusted = false }) {
	if (typeof text !== "string" || Buffer.byteLength(text) > manifestLimit)
		throw new Error(`${manifestName} 超过 ${manifestLimit / 1024} KB`);
	let value;
	try {
		value = JSON.parse(text);
	} catch {
		throw new Error(`${manifestName} 不是有效的 JSON`);
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${manifestName} 要是一个对象`);
	for (const key of Object.keys(value)) {
		if (futureFields.has(key)) throw new Error(`当前版本还不支持清单字段 ${key}，请更新应用`);
		if (!fields.has(key)) throw new Error(`清单里有不认识的字段 ${key}`);
	}
	const { id, version, flower } = value;
	if (typeof id !== "string" || !pluginIdPattern.test(id))
		throw new Error("id 只能用小写字母、数字与连字符，以字母或数字开头，最长 40 个字符");
	if (new Set(builtins).has(id)) throw new Error(`id「${id}」与内置插件或随安装包提供的扩展重名`);
	const name = optionalText(value.name, "name ", 40);
	if (!name) throw new Error("缺少插件名称 name");
	if (typeof version !== "string" || !versionPattern.test(version))
		throw new Error("version 要写成 1.0.0 这样的三段数字");
	const problem = apiProblem(flower);
	if (problem) throw new Error(problem);
	const file = (path, label, pattern) => {
		if (!validPackagePath(path) || !pattern.test(path)) throw new Error(`${label}「${path}」不是合法的包内路径`);
		if (!has(path)) throw new Error(`包里找不到${label}「${path}」`);
		return path;
	};
	// 主进程入口在 Flower 主程序里以本机全部权限运行，只给随安装包提供的扩展；用户安装的插件拒装并说明。
	if (value.main !== undefined && !trusted) throw new Error("只有随安装包提供的扩展可以用 main（主进程入口）");
	const main = value.main === undefined ? undefined : file(value.main, "主进程入口", /\.mjs$/i);
	// 页面里的代码同权，放开麦克风就是整个页面都能用，所以只认随安装包提供、员工不能替换的扩展。
	if (value.microphone !== undefined && !trusted) throw new Error("只有随安装包提供的扩展可以用 microphone（麦克风）");
	if (value.microphone !== undefined && value.microphone !== true)
		throw new Error("microphone 只能写 true，不用麦克风时去掉这一项");
	if (value.microphone && !main) throw new Error("用 microphone 的扩展要有 main（主进程入口）");
	const renderer = value.renderer === undefined ? undefined : file(value.renderer, "入口模块", /\.m?js$/i);
	if (value.styles !== undefined && !Array.isArray(value.styles)) throw new Error("styles 要是样式表路径的列表");
	const styles = (value.styles ?? []).map((path) => file(path, "样式表", /\.css$/i));
	if (value.themes !== undefined && !Array.isArray(value.themes)) throw new Error("themes 要是皮肤列表");
	const themeIds = new Set();
	const themes = (value.themes ?? []).map((theme) => {
		if (!theme || typeof theme !== "object" || Array.isArray(theme)) throw new Error("themes 里的每一项要是对象");
		for (const key of Object.keys(theme)) if (!themeFields.has(key)) throw new Error(`皮肤里有不认识的字段 ${key}`);
		if (typeof theme.id !== "string" || !themeIdPattern.test(theme.id) || themeIds.has(theme.id))
			throw new Error(`皮肤 id「${theme.id}」不合法或重复`);
		themeIds.add(theme.id);
		const tokens = theme.tokens ?? {};
		if (typeof tokens !== "object" || Array.isArray(tokens)) throw new Error(`皮肤「${theme.id}」的 tokens 要是对象`);
		for (const key of Object.keys(tokens))
			if (key !== "light" && key !== "dark") throw new Error(`皮肤「${theme.id}」的 tokens 只能有 light 与 dark`);
		const icons = theme.icons ?? {};
		if (typeof icons !== "object" || Array.isArray(icons) || Object.values(icons).some((svg) => typeof svg !== "string"))
			throw new Error(`皮肤「${theme.id}」的 icons 要是「图标名: SVG 文本」`);
		// 变量与图标的细则（只认公开变量、SVG 校验）由页面登记皮肤时按内置皮肤的规则处理。
		return Object.freeze({
			id: theme.id,
			name: optionalText(theme.name, "皮肤名称 ", 40) ?? theme.id,
			tokens: { light: { ...tokens.light }, dark: { ...tokens.dark } },
			...(theme.css !== undefined && { css: file(theme.css, "皮肤样式表", /\.css$/i) }),
			...(Object.keys(icons).length && { icons: { ...icons } }),
		});
	});
	if (value.network !== undefined && (!Array.isArray(value.network) || value.network.length > 20))
		throw new Error("network 要是不超过 20 项的地址列表");
	const network = (value.network ?? []).map((item) => {
		const address = typeof item === "string" ? item.toLowerCase() : "";
		if (!networkPattern.test(address))
			throw new Error(`network 里的「${item}」要写成 https://主机（可带端口，*. 通配子域）或 http://127.0.0.1:端口`);
		return address;
	});
	const contributes = parseContributes(value.contributes, has, hasDir);
	if (!main && !renderer && !styles.length && !themes.length && !contributes)
		throw new Error("插件至少要有入口模块、样式表、皮肤或 contributes 中的一样");
	const description = optionalText(value.description, "description ", 200);
	const publisher = optionalText(value.publisher, "publisher ", 60);
	return Object.freeze({
		id,
		name,
		version,
		...(description && { description }),
		...(publisher && { publisher }),
		flower,
		...(main && { main }),
		...(value.microphone && { microphone: true }),
		...(renderer && { renderer }),
		styles: Object.freeze(styles),
		themes: Object.freeze(themes),
		network: Object.freeze(network),
		...(contributes && { contributes }),
	});
}

/**
 * 比较两个三段版本号。
 * @param {string} left 版本号 @param {string} right 版本号 @returns {number} 左大为正、相等为 0、左小为负
 */
export function compareVersions(left, right) {
	const a = left.split(".").map(Number);
	const b = right.split(".").map(Number);
	for (let index = 0; index < 3; index++) if (a[index] !== b[index]) return a[index] - b[index];
	return 0;
}
