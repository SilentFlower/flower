/**
 * 插件包清单（flower-plugin.json）与包内路径的校验：安装、开发加载与作者工具共用。纯函数，不读写文件。
 * 包格式与限额见任务 12-22-desktop-plugin-install 的 design.md 第 3.1 节。
 */

/** 宿主提供的插件接口版本：新增扩展点升次版本，改名或删除升主版本。 */
export const pluginApiVersion = "1.0";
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
	"renderer",
	"styles",
	"themes",
]);
const themeFields = new Set(["id", "name", "tokens", "css", "icons"]);
// 以后版本才支持的字段：明确告诉作者要更新 Flower，而不是静默忽略。
const futureFields = new Set(["process", "contributes", "permissions"]);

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
		return `插件需要插件接口 ${wanted}，当前 Flower 是 ${host}，请先更新 Flower`;
	if (major < hostMajor) return `插件按旧版插件接口 ${wanted} 编写，当前 Flower 是 ${host}，需要插件作者更新`;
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
 * 解析并校验清单，返回规范化后的冻结对象；不通过时抛出写明原因的错误。
 * @param {string} text 清单原文
 * @param {object} options 校验所需的包信息
 * @param {(path: string) => boolean} options.has 包里是否有这个普通文件
 * @param {Iterable<string>} [options.builtins] 内置插件与随安装包提供的扩展的 id，外部插件不能重名
 * @param {boolean} [options.trusted] 是否随安装包提供（受信扩展）：只有受信扩展可以用主进程入口 main
 * @returns {{id: string, name: string, version: string, description?: string, publisher?: string, flower: string, main?: string, renderer?: string, styles: string[], themes: object[]}} 清单
 */
export function parseManifest(text, { has, builtins = [], trusted = false }) {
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
		if (futureFields.has(key)) throw new Error(`当前 Flower 还不支持清单字段 ${key}，请更新 Flower`);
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
	if (!main && !renderer && !styles.length && !themes.length)
		throw new Error("插件至少要有入口模块、样式表或皮肤中的一样");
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
		...(renderer && { renderer }),
		styles: Object.freeze(styles),
		themes: Object.freeze(themes),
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
