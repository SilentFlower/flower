/**
 * 企业策略 enterprise.json：企业安装包的产品身份、随包扩展清单、登录扩展、更新地址、插件限制、模型服务限制、花费的显示币种、
 * 可用的搜索服务、默认皮肤、强制停用与默认开启的内置功能，以及 Windows 安装界面的左侧图、欢迎语与发布者。
 * 打包时（scripts/package-enterprise.mjs）与启动时（main.mjs launchWorkbench）用同一份校验；没有这个文件就是开源版。
 * 企业包靠不同的产品名、应用标识、资料目录与安装目录与开源版并存；可执行文件名与便携安装标记不随企业变（程序间认的名字）。
 * 设计见任务 12-23-desktop-enterprise-ext 的 design.md 3.2。
 */
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { spoolDefaultBytes } from "./audit-spool.mjs";
import { searchProviders } from "./web-search.mjs";

export const policyFile = "enterprise.json";
const fields = new Set([
	"product",
	"extensions",
	"login",
	"update",
	"components",
	"plugins",
	"models",
	"usage",
	"web",
	"appearance",
	"builtins",
	"hooks",
	"audit",
	"installer",
]);
/**
 * 后来新增的策略字段（用点隔开层级）与它要求的插件接口版本：旧载荷的程序不认识这些字段，会在启动时按「策略无效」退出，
 * 打包时先拦下。
 */
export const policyFieldApi = Object.freeze({
	usage: "1.4",
	web: "1.4",
	"builtins.enabled": "1.8",
	installer: "1.10",
	components: "1.11",
	"update.betaManifestUrl": "1.11",
	"usage.points": "1.12",
	"product.formerNames": "1.15",
	"product.formerUserDataNames": "1.17",
});
/** 后来新增的内置功能与它要求的插件接口版本：旧载荷里没有这个功能，策略写了它的 id 同样按无效退出。 */
export const policyBuiltinApi = Object.freeze({ "flower-office": "1.11" });
// 开源版默认关闭、要用户自己打开的内置功能：只有它们用得着由企业改成默认开启。
const offByDefault = new Set(["computer", "flower-office"]);
// 能限定的搜索服务：内置的各家，加上「让别的模型代搜」（model）。
const searchIds = new Set([...searchProviders.map(({ id }) => id), "model"]);
// 裁决点（与 extension-hooks.mjs 的 hookPoints 一致）：扩展裁决超时或出错时放行（open）还是拒绝（closed）。
const hookPoints = new Set(["tool.call", "model.request", "file.write"]);
// 审计快照队列的容量下限：太小时几次写入就满，不是有意义的设置。
const auditMinimum = 16 * 1024 * 1024;
const productFields = new Set([
	"name",
	"formerNames",
	"appId",
	"userDataName",
	"formerUserDataNames",
	"icon",
	"macIcon",
	"shortName",
	"avatar",
]);
// 助手的名字（界面称呼、回复署名、AI 的自我介绍）：1～12 字，不含控制字符。
const shortNamePattern = /^[^\p{Cc}]{1,12}$/u;
// 助手头像：企业目录里的 SVG 或 PNG，页面经 blob 地址显示（CSP 的 img-src 放行 blob:，SVG 当图片不执行脚本）。
const avatarTypes = new Map([
	[".svg", "image/svg+xml"],
	[".png", "image/png"],
]);
const avatarLimit = 64 * 1024;
/** 安装界面左侧图在安装包 resources 里的固定文件名：installer/build-windows.ps1 从便携包里按它取图。 */
export const installerCoverFile = "installer-cover.png";
const coverLimit = 1024 * 1024;
// 安装界面左侧区域的宽高（Inno Setup 在 100% 缩放下的尺寸）：图按这个比例铺满，差得多会变形。
const coverRatio = 164 / 314;
// 安装界面的文字要经命令行交给 Inno Setup：引号与反斜杠会截断参数，花括号与百分号是它的常量与占位写法。
const installerUnsafe = /[\p{Cc}"\\{}%]/u;
// 皮肤 id 的写法与页面登记皮肤时相同（theme-preload.js 的 normalizeSkin）。
const skinId = /^[a-z0-9][a-z0-9._-]{0,63}$/;
// 产品名与资料目录名用作 Windows 目录名与快捷方式名：不含路径分隔符、保留字符与控制字符。
const displayName = /^[^\\/:*?"<>|\p{Cc}]{1,40}$/u;
const appIdPattern = /^[a-z0-9]+(\.[a-z0-9-]+)+$/;
// 开源版的应用标识（AppUserModelId、安装器 AppId）与同名前缀：企业包用了会与开源版互相顶替。
const openIds = ["flower.desktop.open", "com.silentflower.flower-desktop"];
const extensionId = /^[a-z0-9][a-z0-9-]{0,39}$/;
const updateName = "flower-desktop-update.json";

/** 普通对象（不是数组、不是 null）。@param {unknown} value 值 @returns {boolean} 是否 */
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/**
 * 只允许出现这些字段。
 * @param {object} value 对象 @param {Set<string>} allowed 字段 @param {string} label 位置 @returns {void}
 */
function only(value, allowed, label) {
	for (const key of Object.keys(value)) if (!allowed.has(key)) throw new Error(`${label}里有不认识的字段 ${key}`);
}

/**
 * 产品名或资料目录名：1～40 字，不含 \ / : * ? " < > | 与控制字符，首尾不留空白、不以点结尾（Windows 目录名）。
 * @param {unknown} value 原值 @param {string} label 字段 @returns {string} 名字
 */
function nameOf(value, label) {
	if (typeof value !== "string" || value !== value.trim() || !displayName.test(value) || value.endsWith("."))
		throw new Error(`${label} 要是 1～40 字，不含 \\ / : * ? " < > | 等字符`);
	return value;
}

/**
 * 安装界面里的一行文字（可以不写）：首尾不留空白，不含控制字符与会弄坏安装器参数的字符。
 * @param {unknown} value 原值 @param {string} label 字段 @param {number} limit 字数上限 @returns {string | undefined} 文字
 */
function installerText(value, label, limit) {
	if (value === undefined) return undefined;
	if (
		typeof value !== "string" ||
		!value ||
		value !== value.trim() ||
		value.length > limit ||
		installerUnsafe.test(value)
	)
		throw new Error(`${label} 要是 1～${limit} 字的单行文字，不含 " \\ { } %`);
	return value;
}

/**
 * 以前用过的名字，改名后过渡用。目录名不分大小写，只差大小写的也算同一个。
 * @param {object} product 策略的 product @param {string} key 字段 @param {string} current 现在的名字 @param {string} label 提示里的叫法
 * @returns {readonly string[] | undefined} 以前的名字，没写时没有
 */
function formerList(product, key, current, label) {
	const names = product[key];
	if (names === undefined) return undefined;
	if (!Array.isArray(names) || !names.length || names.length > 8)
		throw new Error(`product.${key} 要是 1～8 个以前的${label}`);
	for (const [index, former] of names.entries())
		if (nameOf(former, `product.${key} 第 ${index + 1} 项`).toLowerCase() === current.toLowerCase())
			throw new Error(`product.${key} 不能有现在的${label}`);
	return Object.freeze([...names]);
}

/**
 * 校验企业策略。
 * @param {string} text enterprise.json 的内容
 * @param {{extensions: string[], builtins: Map<string, boolean>, hasFile?: (name: string) => boolean, ignoreExtra?: boolean}} context
 *   随包扩展目录名（顺序不论）、内置插件 id → 是否基础插件；打包时另给企业目录里的文件（图标、头像）是否存在；ignoreExtra 为真时（启动）
 *   不追究策略没列的目录（同版本覆盖安装留下的旧扩展，启动时不加载它们）
 * @returns {Readonly<object>} 规范化后的策略（缺省值已补上）
 */
export function parsePolicy(text, { extensions, builtins, hasFile, ignoreExtra = false }) {
	let value;
	try {
		value = JSON.parse(text);
	} catch {
		throw new Error("不是有效的 JSON");
	}
	if (!isObject(value)) throw new Error("要是一个对象");
	only(value, fields, "策略");

	if (!isObject(value.product)) throw new Error("缺少 product");
	only(value.product, productFields, "product ");
	const name = nameOf(value.product.name, "product.name");
	// 以前的产品名：改名前装的员工，快捷方式还叫旧名字，应用据此认出来改掉。
	const formerNames = formerList(value.product, "formerNames", name, "产品名");
	const userDataName = nameOf(value.product.userDataName, "product.userDataName");
	// 以前的资料目录名：应用启动时把旧目录改成现在的名字，登录与对话都接过来。
	const formerUserDataNames = formerList(value.product, "formerUserDataNames", userDataName, "资料目录名");
	const appId = value.product.appId;
	if (typeof appId !== "string" || !appIdPattern.test(appId) || appId.length > 64)
		throw new Error("product.appId 要像 example.office：小写字母、数字，用点分段，最长 64 个字符");
	if (openIds.some((open) => appId === open || appId.startsWith(`${open}.`)) || appId.startsWith("flower."))
		throw new Error("product.appId 不能用开源版的应用标识");
	const icon = value.product.icon;
	if (icon !== undefined) {
		if (typeof icon !== "string" || !/^[\w.-]{1,64}\.ico$/i.test(icon) || icon.startsWith("."))
			throw new Error("product.icon 要是企业目录里的 .ico 文件名");
		if (hasFile && !hasFile(icon)) throw new Error(`企业目录里没有图标 ${icon}`);
	}
	// Mac 应用图标（Mac 企业打包换掉开源图标）：启动时不用，只核对写法。
	const macIcon = value.product.macIcon;
	if (macIcon !== undefined) {
		if (typeof macIcon !== "string" || !/^[\w.-]{1,64}\.icns$/i.test(macIcon) || macIcon.startsWith("."))
			throw new Error("product.macIcon 要是企业目录里的 .icns 文件名");
		if (hasFile && !hasFile(macIcon)) throw new Error(`企业目录里没有 Mac 图标 ${macIcon}`);
	}
	const shortName = value.product.shortName;
	if (
		shortName !== undefined &&
		(typeof shortName !== "string" || shortName !== shortName.trim() || !shortNamePattern.test(shortName))
	)
		throw new Error("product.shortName 要是 1～12 字，首尾不留空白，不含控制字符");
	const avatar = value.product.avatar;
	if (avatar !== undefined) {
		if (
			typeof avatar !== "string" ||
			!/^[\w.-]{1,64}$/.test(avatar) ||
			avatar.startsWith(".") ||
			!avatarTypes.has(extname(avatar).toLowerCase())
		)
			throw new Error("product.avatar 要是企业目录里的 .svg 或 .png 文件名");
		if (hasFile && !hasFile(avatar)) throw new Error(`企业目录里没有头像 ${avatar}`);
	}

	const listed = value.extensions ?? [];
	if (!Array.isArray(listed) || listed.length > 32) throw new Error("extensions 要是列表，最多 32 项");
	const ids = new Set();
	const entries = listed.map((entry, index) => {
		if (!isObject(entry)) throw new Error(`extensions 第 ${index + 1} 项要是对象`);
		only(entry, new Set(["id", "required"]), `extensions 第 ${index + 1} 项`);
		if (typeof entry.id !== "string" || !extensionId.test(entry.id))
			throw new Error(`extensions 第 ${index + 1} 项的 id 无效`);
		if (ids.has(entry.id)) throw new Error(`extensions 里 ${entry.id} 重复`);
		if (entry.required !== undefined && typeof entry.required !== "boolean")
			throw new Error(`extensions 里 ${entry.id} 的 required 要是 true 或 false`);
		ids.add(entry.id);
		return Object.freeze({ id: entry.id, required: entry.required === true });
	});
	// 与 resources/extensions 下的目录一一对应：多装或漏装都说明打包与策略不一致。启动时只追究漏装：
	// 安装器同版本覆盖时不删旧文件（删了没法在取消或失败时恢复），留下的旧扩展目录不加载即可。
	const present = new Set(extensions);
	const missing = [...ids].filter((id) => !present.has(id));
	const extra = [...present].filter((id) => !ids.has(id));
	if (missing.length) throw new Error(`策略里的扩展 ${missing.join("、")} 不在安装包里`);
	if (extra.length && !ignoreExtra) throw new Error(`安装包里的扩展 ${extra.join("、")} 没有写进策略`);

	let login;
	if (value.login !== undefined) {
		if (!isObject(value.login)) throw new Error("login 要是对象");
		only(value.login, new Set(["extension"]), "login ");
		// 登录扩展必须是必装扩展：它加载失败时停在阻断页，而不是让员工停在一个永远登不上的关卡前。
		if (!entries.some(({ id, required }) => id === value.login.extension && required))
			throw new Error("login.extension 要是 extensions 里标了 required 的扩展");
		login = Object.freeze({ extension: value.login.extension });
	}

	let update;
	if (value.update !== undefined) {
		if (!isObject(value.update)) throw new Error("update 要是对象");
		only(value.update, new Set(["manifestUrl", "betaManifestUrl"]), "update ");
		const manifest = (field) => {
			const url = URL.parse(value.update[field] ?? "");
			if (
				url?.protocol !== "https:" ||
				url.username ||
				url.password ||
				url.search ||
				url.hash ||
				!url.pathname.endsWith(`/${updateName}`)
			)
				throw new Error(`update.${field} 要是 https 地址，不带账号、查询与片段，文件名为 ${updateName}`);
			return url.href;
		};
		const manifestUrl = manifest("manifestUrl");
		// 测试版清单可选；没写时应用里没有渠道选择。
		const betaManifestUrl = value.update.betaManifestUrl === undefined ? undefined : manifest("betaManifestUrl");
		if (betaManifestUrl === manifestUrl) throw new Error("update.betaManifestUrl 不能与 manifestUrl 相同");
		update = Object.freeze({ manifestUrl, ...(betaManifestUrl && { betaManifestUrl }) });
	}

	// 官方插件要下载的组件放在企业自己的地址上：文件由应用内置的 SHA-256 锁定，换地址换不了内容。
	let components;
	if (value.components !== undefined) {
		if (!isObject(value.components)) throw new Error("components 要是对象");
		only(value.components, new Set(["baseUrl"]), "components ");
		const url = URL.parse(value.components.baseUrl ?? "");
		if (
			url?.protocol !== "https:" ||
			url.username ||
			url.password ||
			url.search ||
			url.hash ||
			!url.pathname.endsWith("/")
		)
			throw new Error("components.baseUrl 要是 https 目录地址，以 / 结尾，不带账号、查询与片段");
		components = Object.freeze({ baseUrl: url.href });
	}

	const plugins = value.plugins ?? {};
	if (!isObject(plugins)) throw new Error("plugins 要是对象");
	only(plugins, new Set(["allowInstall", "allowPageCode"]), "plugins ");
	for (const key of ["allowInstall", "allowPageCode"])
		if (plugins[key] !== undefined && typeof plugins[key] !== "boolean")
			throw new Error(`plugins.${key} 要是 true 或 false`);

	const models = value.models ?? {};
	if (!isObject(models)) throw new Error("models 要是对象");
	only(models, new Set(["allowCustom"]), "models ");
	if (models.allowCustom !== undefined && typeof models.allowCustom !== "boolean")
		throw new Error("models.allowCustom 要是 true 或 false");

	let usage;
	if (value.usage !== undefined) {
		if (!isObject(value.usage)) throw new Error("usage 要是对象");
		only(value.usage, new Set(["currency", "rate", "points"]), "usage ");
		const { currency, rate, points } = value.usage;
		if (currency !== "USD" && currency !== "CNY") throw new Error('usage.currency 要是 "USD" 或 "CNY"');
		if (typeof rate !== "number" || !(rate >= 0.01 && rate <= 1000))
			throw new Error("usage.rate 要是 1 美元折合的人民币，0.01 到 1000 之间的数字");
		if (points !== undefined) {
			if (!isObject(points)) throw new Error("usage.points 要是对象");
			only(points, new Set(["name", "per"]), "usage.points ");
			if (typeof points.name !== "string" || !/^[^\p{Cc}\s]{1,6}$/u.test(points.name))
				throw new Error("usage.points.name 要是 1～6 个字，如「积分」");
			if (typeof points.per !== "number" || !(points.per >= 0.01 && points.per <= 100_000))
				throw new Error("usage.points.per 要是 1 个 currency 折合多少，0.01 到 100000 之间的数字");
		}
		usage = Object.freeze({
			currency,
			rate,
			...(points && { points: Object.freeze({ name: points.name, per: points.per }) }),
		});
	}

	const web = value.web ?? {};
	if (!isObject(web)) throw new Error("web 要是对象");
	only(web, new Set(["providers"]), "web ");
	if (web.providers !== undefined) {
		if (!Array.isArray(web.providers) || !web.providers.length)
			throw new Error("web.providers 要是搜索服务的列表，至少一个");
		for (const id of web.providers)
			if (!searchIds.has(id))
				throw new Error(`web.providers 里的 ${id} 不是搜索服务，可以用 ${[...searchIds].join("、")}`);
	}

	const appearance = value.appearance ?? {};
	if (!isObject(appearance)) throw new Error("appearance 要是对象");
	only(appearance, new Set(["skin"]), "appearance ");
	if (appearance.skin !== undefined && (typeof appearance.skin !== "string" || !skinId.test(appearance.skin)))
		throw new Error("appearance.skin 要是皮肤 id：小写字母、数字、点、下划线与连字符，最长 64 个字符");

	const hooks = value.hooks ?? {};
	if (!isObject(hooks)) throw new Error("hooks 要是对象");
	only(hooks, hookPoints, "hooks ");
	for (const [point, mode] of Object.entries(hooks))
		if (mode !== "open" && mode !== "closed") throw new Error(`hooks.${point} 要是 "open" 或 "closed"`);

	const audit = value.audit ?? {};
	if (!isObject(audit)) throw new Error("audit 要是对象");
	only(audit, new Set(["bytes", "full"]), "audit ");
	if (audit.bytes !== undefined && !(Number.isSafeInteger(audit.bytes) && audit.bytes >= auditMinimum))
		throw new Error(`audit.bytes 要是不小于 ${auditMinimum} 的整数（字节）`);
	if (audit.full !== undefined && audit.full !== "gap" && audit.full !== "block")
		throw new Error('audit.full 要是 "gap" 或 "block"');

	let installer;
	if (value.installer !== undefined) {
		if (!isObject(value.installer)) throw new Error("installer 要是对象");
		only(value.installer, new Set(["cover", "coverColor", "welcome", "publisher", "publisherUrl"]), "installer ");
		const { cover, coverColor, publisherUrl } = value.installer;
		// 底色在图没铺满时露出来，要与图一起换，否则边上会露出开源版的颜色。
		if ((cover === undefined) !== (coverColor === undefined))
			throw new Error("installer.cover 与 installer.coverColor 要一起写");
		if (cover !== undefined) {
			if (typeof cover !== "string" || !/^[\w.-]{1,64}\.png$/i.test(cover) || cover.startsWith("."))
				throw new Error("installer.cover 要是企业目录里的 .png 文件名");
			if (hasFile && !hasFile(cover)) throw new Error(`企业目录里没有安装界面图片 ${cover}`);
			if (typeof coverColor !== "string" || !/^#[0-9a-f]{6}$/i.test(coverColor))
				throw new Error("installer.coverColor 要写成 #RRGGBB");
		}
		const welcome = installerText(value.installer.welcome, "installer.welcome", 80);
		const publisher = installerText(value.installer.publisher, "installer.publisher", 40);
		if (publisherUrl !== undefined) {
			const url = typeof publisherUrl === "string" ? URL.parse(publisherUrl) : null;
			if (url?.protocol !== "https:" || url.username || url.password || installerUnsafe.test(publisherUrl))
				throw new Error('installer.publisherUrl 要是 https 地址，不带账号，不含 " \\ { } %');
			if (!publisher) throw new Error("写了 installer.publisherUrl 就要写 installer.publisher");
		}
		installer = Object.freeze({
			...(cover && { cover, coverColor }),
			...(welcome && { welcome }),
			...(publisher && { publisher }),
			...(publisherUrl && { publisherUrl }),
		});
	}

	const builtin = value.builtins ?? {};
	if (!isObject(builtin)) throw new Error("builtins 要是对象");
	only(builtin, new Set(["disabled", "enabled"]), "builtins ");
	const { disabled = [], enabled = [] } = builtin;
	if (!Array.isArray(disabled)) throw new Error("builtins.disabled 要是列表");
	if (!Array.isArray(enabled)) throw new Error("builtins.enabled 要是列表");
	for (const id of disabled) {
		if (!builtins.has(id)) throw new Error(`builtins.disabled 里的 ${id} 不是内置功能`);
		if (builtins.get(id)) throw new Error(`内置功能 ${id} 是基础功能，不能停用`);
	}
	for (const id of enabled) {
		if (!offByDefault.has(id))
			throw new Error(`builtins.enabled 里的 ${id} 不是默认关闭的内置功能，可以写 ${[...offByDefault].join("、")}`);
		if (disabled.includes(id)) throw new Error(`内置功能 ${id} 不能既停用又默认开启`);
	}

	return Object.freeze({
		product: Object.freeze({
			name,
			...(formerNames && { formerNames }),
			appId,
			userDataName,
			...(formerUserDataNames && { formerUserDataNames }),
			...(icon && { icon }),
			...(macIcon && { macIcon }),
			...(shortName && { shortName }),
			...(avatar && { avatar }),
		}),
		extensions: Object.freeze(entries),
		...(login && { login }),
		...(update && { update }),
		...(components && { components }),
		// 企业版缺省不加载用户插件的页面代码：页面里只剩随包扩展与内置代码，扩展的页面调用才不会被第三方代码冒用。
		plugins: Object.freeze({
			allowInstall: plugins.allowInstall !== false,
			allowPageCode: plugins.allowPageCode === true,
		}),
		// allowCustom 为 false 时只用随包扩展提供的托管模型服务：员工不能新建、修改自建服务，已有的自建服务不显示也不能用。
		models: Object.freeze({ allowCustom: models.allowCustom !== false }),
		// 花费统一折算成这一种币种显示（rate 为 1 美元折合的人民币），记账不变；没有时美元、人民币分开显示。
		// 有 points 时再换成企业自己的积分显示（per 为 1 个 currency 折合多少）。
		...(usage && { usage }),
		// 只列出、只允许使用这些搜索服务；没有时全部可用。
		web: Object.freeze({ ...(web.providers && { providers: Object.freeze([...new Set(web.providers)]) }) }),
		// 员工没选过皮肤时用的皮肤（随包扩展登记的皮肤 id）；员工在外观页主动选过的以员工为准。
		appearance: Object.freeze({ ...(appearance.skin && { skin: appearance.skin }) }),
		// enabled 只是没选过时的缺省值，员工关掉后以员工为准；disabled 才是强制的。
		builtins: Object.freeze({
			disabled: Object.freeze([...new Set(disabled)]),
			enabled: Object.freeze([...new Set(enabled)]),
		}),
		hooks: Object.freeze({ ...hooks }),
		// 每个扩展的快照队列容量与写满时的处理：gap 只留缺口记录照常写，block 拒绝写入。
		audit: Object.freeze({ bytes: audit.bytes ?? spoolDefaultBytes, full: audit.full ?? "gap" }),
		// 只在出安装器时用（installer/build-windows.ps1），程序运行时不看；没写的项沿用开源版的。
		...(installer && { installer }),
	});
}

/**
 * 内置插件 id 与是否基础插件（插件源码里写着 basic: true，不能停用）。
 * @param {string} directory ui/plugins 目录 @returns {Map<string, boolean>} id → 是否基础插件
 */
export function builtinPlugins(directory) {
	return new Map(
		readdirSync(directory, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map(({ name }) => [name, /\bbasic:\s*true\b/.test(readFileSync(join(directory, name, "plugin.js"), "utf8"))]),
	);
}

/**
 * 启动时读取企业策略。没有 enterprise.json 是开源版，返回 undefined；有但不合格时抛错，调用方提示后退出
 * （企业包不能在策略失效时以开源版身份运行）。
 * @param {string | undefined} directory 放 enterprise.json 的目录（安装包的 resources）
 * @param {{extensions: string | undefined, builtins: string}} paths 随包扩展目录与内置插件目录
 * @returns {Readonly<object> | undefined} 策略
 */
export function readPolicy(directory, paths) {
	if (!directory) return undefined;
	const path = join(directory, policyFile);
	let text;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if (error.code === "ENOENT") return undefined;
		throw new Error(`${path} 无法读取：${error.message}`);
	}
	let extensions = [];
	try {
		if (paths.extensions)
			extensions = readdirSync(paths.extensions, { withFileTypes: true })
				.filter((entry) => entry.isDirectory())
				.map(({ name }) => name);
	} catch (error) {
		if (error.code !== "ENOENT") throw new Error(`${paths.extensions} 无法读取：${error.message}`);
	}
	try {
		return parsePolicy(text, { extensions, builtins: builtinPlugins(paths.builtins), ignoreExtra: true });
	} catch (error) {
		throw new Error(`${path} 无效：${error.message}`);
	}
}

/**
 * 读出策略里的助手头像：企业目录里的普通文件（不跟随链接）、类型由扩展名定、不超过 64 KB。启动与打包同一套检查，
 * 读不到或不合格时抛错（启动时提示后退出，与策略无效相同）。
 * @param {string} directory 企业目录（安装包的 resources）@param {string} name 策略里的 product.avatar
 * @returns {{type: string, bytes: Uint8Array}} 类型与内容
 */
export function readAvatar(directory, name) {
	const path = join(directory, name);
	const info = lstatSync(path, { throwIfNoEntry: false });
	if (!info?.isFile()) throw new Error(`企业目录里没有头像 ${name}`);
	if (info.size > avatarLimit) throw new Error(`头像 ${name} 超过 64 KB`);
	return { type: avatarTypes.get(extname(name).toLowerCase()), bytes: new Uint8Array(readFileSync(path)) };
}

/**
 * 检查安装界面左侧图：企业目录里的普通文件（不跟随链接）、真是 PNG、不超过 1 MB、宽高比与安装界面左侧区域相差不到 2%。
 * 只在打包时用；不合格时抛错。
 * @param {string} directory 企业目录 @param {string} name 策略里的 installer.cover @returns {void}
 */
export function checkInstallerCover(directory, name) {
	const path = join(directory, name);
	const info = lstatSync(path, { throwIfNoEntry: false });
	if (!info?.isFile()) throw new Error(`企业目录里没有安装界面图片 ${name}`);
	if (info.size > coverLimit) throw new Error(`安装界面图片 ${name} 超过 1 MB`);
	const bytes = readFileSync(path);
	// PNG 固定以 8 字节签名开头，紧接着是 IHDR 块，宽高在第 16、20 字节。
	if (
		bytes.length < 24 ||
		bytes.toString("latin1", 0, 8) !== "\x89PNG\r\n\x1a\n" ||
		bytes.toString("latin1", 12, 16) !== "IHDR"
	)
		throw new Error(`安装界面图片 ${name} 不是 PNG`);
	const width = bytes.readUInt32BE(16);
	const height = bytes.readUInt32BE(20);
	if (!width || !height || Math.abs(width / height / coverRatio - 1) > 0.02)
		throw new Error(`安装界面图片 ${name} 是 ${width}×${height}，宽高比要接近 164:314，建议 738×1413`);
}
