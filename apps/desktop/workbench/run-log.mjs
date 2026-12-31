import { appendFileSync, mkdirSync } from "node:fs";
import { appendFile, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";

// 本机运行日志：JSON 行，只记元数据与脱敏后的错误说明，不记对话正文、附件、工具参数与任何密钥。

const current = "flower-desktop.log";
const pattern = /^flower-desktop(?:-\d{8}-\d{6}-\d{3})?\.log$/;
// 字段白名单，其余字段一律丢弃。session、request 是对话与轮次的编号，stop 是模型停止的原因。
const fields = new Set([
	"session",
	"request",
	"stop",
	"host",
	"status",
	"durationMs",
	"firstMs",
	"stallMs",
	"attempt",
	"retries",
	"delayMs",
	"kind",
	"code",
	"purpose",
	"outcome",
	"mode",
	"channel",
	"server",
	// 随安装包提供的扩展的 id（扩展宿主与 api.log 写入）。
	"extension",
	"transport",
	"exitCode",
	"reason",
	"message",
	"version",
	"platform",
	"arch",
	"electron",
	"chrome",
	"node",
	// 应用自身的运行记录（app-events.mjs）：哪种窗口、哪个页面调用、出错位置、重复次数，启动时的显卡、内存与屏幕，上次怎么退出、从哪版来。
	"window",
	"action",
	"where",
	"count",
	"graphics",
	"gpu",
	"system",
	"memoryMb",
	"displays",
	"previous",
	"from",
]);

/**
 * 创建运行日志。写入串行进行，任何文件错误都静默忽略，不影响业务。
 * @param {object} options 日志目录、单文件上限、保留天数、时间来源（测试注入）与用户主目录（脱敏用）
 * @param {string} options.directory 日志目录
 * @param {number} [options.maxBytes] 单文件上限，超过时改名归档再新建
 * @param {number} [options.keepDays] 保留天数，按文件修改时间清理
 * @param {() => number} [options.now] 当前时间
 * @param {string} [options.home] 用户主目录，日志中替换为 ~
 * @returns {{directory: string, write: (entry: object) => void, last: (entry: object) => void, files: () => Promise<string[]>, flush: () => Promise<void>}}
 * 日志目录、写入一条（category 为类别，process 为进程，缺省 main）、马上写完一条（退出或崩溃前）、按时间先后列出日志文件、等待已排队的写入完成
 */
export function createRunLog({ directory, maxBytes = 5 * 1024 * 1024, keepDays = 7, now = Date.now, home }) {
	const path = join(directory, current);
	let size;
	// 排着队还没开始写的行。
	const waiting = new Set();
	// 首次写入前建目录、读当前大小并清理过期文件。
	let queue = mkdir(directory, { recursive: true })
		.then(() => prune())
		.then(() => stat(path))
		.then(
			(info) => {
				size = info.size;
			},
			() => {
				size = 0;
			},
		);

	async function prune() {
		const cutoff = now() - keepDays * 24 * 60 * 60 * 1000;
		for (const name of await readdir(directory).catch(() => [])) {
			if (!pattern.test(name)) continue;
			const file = join(directory, name);
			const info = await stat(file).catch(() => undefined);
			if (info && info.mtimeMs < cutoff) await rm(file, { force: true }).catch(() => {});
		}
	}

	async function append(line) {
		const bytes = Buffer.byteLength(line);
		if (size > 0 && size + bytes > maxBytes) {
			const stamp = new Date(now()).toISOString().replace(/[-:]/g, "").replace("T", "-").replace(".", "-").slice(0, 19);
			await rename(path, join(directory, `flower-desktop-${stamp}.log`));
			size = 0;
			await prune();
		}
		await appendFile(path, line);
		size += bytes;
	}

	return {
		directory,
		write(entry) {
			const item = { line: `${JSON.stringify(logRecord(entry, now(), home))}\n` };
			waiting.add(item);
			// last 已经替它写掉的不再写。
			queue = queue.then(() => waiting.delete(item) && append(item.line)).catch(() => {});
		},
		last(entry) {
			const lines = [...waiting].map(({ line }) => line);
			waiting.clear();
			try {
				mkdirSync(directory, { recursive: true });
				appendFileSync(path, `${lines.join("")}${JSON.stringify(logRecord(entry, now(), home))}\n`);
			} catch {}
		},
		async files() {
			await queue;
			const names = (await readdir(directory).catch(() => [])).filter((name) => pattern.test(name));
			// 归档文件名带时间，按名排序即按时间先后；当前文件最新，放在最后。
			return names
				.filter((name) => name !== current)
				.sort()
				.concat(names.includes(current) ? [current] : [])
				.map((name) => join(directory, name));
		},
		flush: () => queue,
	};
}

/**
 * 按白名单整理一条日志：字符串脱敏并截断到 300 字符，数字须有限。
 * @param {object} entry 调用方给出的类别、进程与字段
 * @param {number} time 记录时间
 * @param {string} [home] 用户主目录
 * @returns {object} 可写入的一行
 */
export function logRecord(entry, time, home) {
	const line = { t: new Date(time).toISOString(), p: entry?.process ?? "main", c: String(entry?.category ?? "") };
	for (const [key, value] of Object.entries(entry ?? {})) {
		if (!fields.has(key)) continue;
		if (typeof value === "number" && Number.isFinite(value)) line[key] = value;
		else if (typeof value === "string") line[key] = Array.from(redact(value, home)).slice(0, 300).join("");
	}
	return line;
}

/**
 * 引号里的内容，到同一个引号为止，中间可以有空格与别的引号；引号自己可能带转义（文字里嵌着 JSON），转义层数不同的不算同一个。
 * @param {number} group 开头那个引号是第几个捕获组 @returns {string} 正则片段，空内容不算
 */
export const quotedValue = (group) => `(?:(?!(?<!\\\\)\\${group})[^\\r\\n])+`;
const quote = String.raw`(\\{0,8}["'])`;
const schemes = "Bearer|Basic|Digest|Negotiate|Token|ApiKey";
const headers = "(?:proxy-)?authorization|(?:set-)?cookie";
/**
 * 鉴权与 Cookie 请求头的值里有空格、分号和引号，按写法整段去掉：整个头放在引号里（curl -H）、JSON 的键值（值可能是数组）、
 * 单独一行。单独一行的 Authorization 除 Digest 外值里没有空格，留给后面的规则，不吃掉同一行后面的话。
 */
const header = new RegExp(
	[
		String.raw`${quote}(${headers})(\s*:\s*)${quotedValue(1)}`,
		String.raw`(${headers})${quote}(\s*:\s*)(?:(\[)[^\]]*|\5${quotedValue(5)})`,
		String.raw`\b((?:set-)?cookie|(?:proxy-)?authorization(?=\s*[:=]\s*Digest\b))(\s*[:=]\s*)(?:(?!\\[rn])[^\r\n])+`,
	].join("|"),
	"gi",
);
const bareScheme = new RegExp(String.raw`\b(authorization\s*[:=]\s*(?:${schemes}))\s+[^\s"',;]+`, "gi");
/** 键值写法的密钥。名字前面可以有别的词（DB_PASSWORD）；值带引号时取到引号为止，口令里可能有空格。 */
const assignment = new RegExp(
	String.raw`(?<![A-Za-z0-9])(api[_-]?key|access_token|refresh_token|token|secret|password|passwd|authorization(?!\\{0,8}["']?\s*[:=]\s*\\{0,8}["']?(?:${schemes})\b))(\\{0,8}["']?\s*[:=]\s*)(?:${quote}${quotedValue(3)}|(?!\[redacted\])[^\s"'&,;}]+)`,
	"gi",
);
const hideHeader = (text, open, name, colon, key, close, separator, list, line, equals) => {
	const kept = new RegExp(String.raw`^\s*(?:${schemes})\s`, "i");
	const hidden = (value) => `${kept.exec(value)?.[0].trim().concat(" ") ?? ""}[redacted]`;
	if (name) return `${open}${name}${colon}${hidden(text.slice(open.length + name.length + colon.length))}`;
	const start = key ? key.length + close.length + separator.length : line.length + equals.length;
	if (list) return `${key}${close}${separator}[${close}[redacted]${close}`;
	if (key) return `${key}${close}${separator}${close}${hidden(text.slice(start + close.length))}`;
	return `${line}${equals}${hidden(text.slice(start))}`;
};

/**
 * 去除日志文字中的敏感内容：网址只留协议与主机，令牌、密钥、口令与长串换成 [redacted]，用户主目录换成 ~。
 * @param {string} text 原文
 * @param {string} [home] 用户主目录
 * @param {{links?: boolean}} [options] links 为真时网址保留路径、只去掉账号与查询参数，附件编号也保留：诊断包里的对话要看得出读的是哪个网页、哪份附件
 * @returns {string} 脱敏后的文字
 */
export function redact(text, home, { links = false } = {}) {
	// 网址止于空白、引号、尖括号与全角标点，避免把紧跟的「）」「，」算进网址；路径中的中文仍属于网址。
	let result = String(text).replace(/\b(?:https?|wss?):\/\/[^\s"'<>\u3000-\u303f\uff00-\uffef]+/gi, (url) => {
		const parsed = URL.parse(url);
		if (!parsed) return "[url]";
		const origin = `${parsed.protocol}//${parsed.host}`;
		if (!links) return origin;
		const path = url.replace(/^[^/]*\/\/[^/?#]*/, "");
		const cut = path.search(/[?#]/);
		return `${origin}${cut < 0 ? path : `${path.slice(0, cut)}?…`}`;
	});
	result = result
		.replace(header, hideHeader)
		.replace(bareScheme, "$1 [redacted]")
		.replace(/\bBearer\s+[^\s"',;]+/gi, "Bearer [redacted]")
		.replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, "[redacted]")
		.replace(/\bsk-[\w-]{8,}/g, "[redacted]")
		.replace(assignment, (_, name, equals, open = "") => `${name}${equals}${open}[redacted]`)
		.replace(/(?:asset|attachment):[a-f\d]{64}|[A-Za-z0-9]{32,}/g, (value) =>
			links && value.includes(":") ? value : value.replace(/[A-Za-z0-9]{32,}/, "[redacted]"),
		);
	if (home) {
		for (const prefix of new Set([home, home.replaceAll("\\", "/")])) result = result.replaceAll(prefix, "~");
	}
	return result;
}
