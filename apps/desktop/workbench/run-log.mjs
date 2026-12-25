import { appendFile, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";

// 本机运行日志：JSON 行，只记元数据与脱敏后的错误说明，不记对话正文、附件、工具参数与任何密钥。

const current = "flower-desktop.log";
const pattern = /^flower-desktop(?:-\d{8}-\d{6}-\d{3})?\.log$/;
// 字段白名单，其余字段一律丢弃。
const fields = new Set([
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
]);

/**
 * 创建运行日志。写入串行进行，任何文件错误都静默忽略，不影响业务。
 * @param {object} options 日志目录、单文件上限、保留天数、时间来源（测试注入）与用户主目录（脱敏用）
 * @param {string} options.directory 日志目录
 * @param {number} [options.maxBytes] 单文件上限，超过时改名归档再新建
 * @param {number} [options.keepDays] 保留天数，按文件修改时间清理
 * @param {() => number} [options.now] 当前时间
 * @param {string} [options.home] 用户主目录，日志中替换为 ~
 * @returns {{directory: string, write: (entry: object) => void, files: () => Promise<string[]>, flush: () => Promise<void>}}
 * 日志目录、写入一条（category 为类别，process 为进程，缺省 main）、按时间先后列出日志文件、等待已排队的写入完成
 */
export function createRunLog({ directory, maxBytes = 5 * 1024 * 1024, keepDays = 7, now = Date.now, home }) {
	const path = join(directory, current);
	let size;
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
			const line = `${JSON.stringify(record(entry, now(), home))}\n`;
			queue = queue.then(() => append(line)).catch(() => {});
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
function record(entry, time, home) {
	const line = { t: new Date(time).toISOString(), p: entry?.process ?? "main", c: String(entry?.category ?? "") };
	for (const [key, value] of Object.entries(entry ?? {})) {
		if (!fields.has(key)) continue;
		if (typeof value === "number" && Number.isFinite(value)) line[key] = value;
		else if (typeof value === "string") line[key] = Array.from(redact(value, home)).slice(0, 300).join("");
	}
	return line;
}

/**
 * 去除日志文字中的敏感内容：网址只留协议与主机，令牌、密钥、口令与长串换成 [redacted]，用户主目录换成 ~。
 * @param {string} text 原文
 * @param {string} [home] 用户主目录
 * @returns {string} 脱敏后的文字
 */
export function redact(text, home) {
	// 网址止于空白、引号、尖括号与全角标点，避免把紧跟的「）」「，」算进网址；路径中的中文仍属于网址。
	let result = String(text).replace(/\b(?:https?|wss?):\/\/[^\s"'<>\u3000-\u303f\uff00-\uffef]+/gi, (url) => {
		const parsed = URL.parse(url);
		return parsed ? `${parsed.protocol}//${parsed.host}` : "[url]";
	});
	result = result
		.replace(/\bBearer\s+[^\s"',;]+/gi, "Bearer [redacted]")
		.replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, "[redacted]")
		.replace(/\bsk-[\w-]{8,}/g, "[redacted]")
		.replace(
			// 已按 Bearer 规则处理的值不再替换，保留「Bearer [redacted]」的可读形式。
			/\b(api[_-]?key|access_token|refresh_token|token|secret|password|authorization)(["']?\s*[:=]\s*["']?)(?!Bearer\b|\[redacted\])([^\s"'&,;}]+)/gi,
			"$1$2[redacted]",
		)
		.replace(/[A-Za-z0-9]{32,}/g, "[redacted]");
	if (home) {
		for (const prefix of new Set([home, home.replaceAll("\\", "/")])) result = result.replaceAll(prefix, "~");
	}
	return result;
}
