import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, open, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep, win32 } from "node:path";
import { Worker } from "node:worker_threads";
import { clipAttachmentText } from "./attachment-reader.mjs";
import { isViewable } from "./document-view.mjs";
import { documentFileLimit, documentText, isDocument } from "./office-text.mjs";
import { isCredentialPath } from "./permissions.mjs";
import { replaceFile } from "./storage.mjs";
import { decodeText, encodeText } from "./text-codec.mjs";
import {
	checkRoot,
	isWorkspacePath,
	samePath,
	workspaceEntryPath,
	workspaceRootOf,
	workspaceRoots,
} from "./workspace.mjs";
import { listDirectories, wslBatch } from "./wsl-helper.mjs";

/** 读取、编辑时整份载入的文件上限。 */
export const textFileLimit = 16 * 1024 * 1024;
const outputLimit = 64 * 1024;
const defaultLines = 2000;
const lineWidth = 2000;
const writeLimit = 4 * 1024 * 1024;
const searchFileLimit = 2 * 1024 * 1024;
const scanLimit = 20000;
const scanTime = 15000;
const resultLimit = 200;
const previewLimit = 4000;
const wslRoot = /^\\\\(?:wsl\.localhost|wsl\$)\\[^\\]+/i;
// 遍历时跳过的目录：版本库内部、依赖目录与撤销文件时生成的恢复目录。
// 助手按字节筛掉必然不含关键字的文件，只在不会漏掉命中时使用：忽略大小写时 JS 正则（非 u 模式）只让 ASCII 字母互相匹配，
// 关键字只含可见 ASCII 与没有大小写的中日韩文字时，按字节比较（只折叠 ASCII）与正则的结果一致。
const caseless = /^[ -~\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f]*$/u;
const skippedNames = /^(?:\.git|node_modules|\.flower-撤销-[a-f\d-]{36})$/i;
// 匹配线程的源码：以字符串启动，不依赖文件路径，打包进 asar 后也能加载。
// 需要命中范围时（右栏搜索高亮），每个命中行另给最多 20 段 [起, 止)，空匹配前进一格以免死循环。
const matchSource = `const { parentPort, workerData } = require("node:worker_threads");
const expression = new RegExp(workerData.pattern, workerData.flags);
const global = workerData.ranges && new RegExp(workerData.pattern, workerData.flags + "g");
parentPort.on("message", ({ id, lines }) => {
	const hits = [];
	const ranges = [];
	for (let index = 0; index < lines.length; index++) {
		if (!expression.test(lines[index])) continue;
		hits.push(index);
		if (!global) continue;
		const found = [];
		global.lastIndex = 0;
		for (let match; found.length < 20 && (match = global.exec(lines[index])); ) {
			found.push([match.index, match.index + match[0].length]);
			if (!match[0].length) global.lastIndex++;
		}
		ranges.push(found);
	}
	parentPort.postMessage({ id, hits, ranges: global ? ranges : undefined });
});`;

/**
 * 把工具参数里的路径解析为本机绝对路径（未解析符号链接）。相对路径按工作区根解析；
 * WSL 工作区里以 / 开头的路径按同一发行版的 Linux 路径处理。
 * @param {string} root 工作区实际根目录
 * @param {string} input 模型给出的路径
 * @returns {string} 本机绝对路径
 */
export function toolPath(root, input) {
	if (typeof input !== "string" || !input.trim() || input.length > 4096 || /\p{Cc}/u.test(input))
		throw new Error("路径无效。");
	const wsl = process.platform === "win32" && wslRoot.exec(root);
	if (wsl && input.startsWith("/")) return win32.join(wsl[0], ...input.split("/").filter(Boolean));
	return resolve(root, input);
}

/**
 * 工具回执与审批卡中展示的路径：工作区内为相对路径，工作区外为绝对路径。
 * @param {object} workspace 已批准工作区
 * @param {string} path 本机绝对路径
 * @returns {string} 展示路径
 */
export function displayPath(workspace, path) {
	if (samePath(path, workspace.root)) return ".";
	if (!isWorkspacePath(workspace, path)) return path;
	return relative(workspace.root, path).split(sep).join("/");
}

const inside = (workspace, path) => samePath(path, workspace.root) || isWorkspacePath(workspace, path);

/**
 * 把 glob 转为正则：`*`、`?` 不跨目录，`**` 可跨目录，支持 `{a,b}` 与 `[abc]`。
 * @param {string} glob 通配模式
 * @param {boolean} [fold] 是否忽略大小写
 * @returns {RegExp} 整串匹配的正则
 */
export function globRegex(glob, fold = false) {
	const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	let source = "";
	for (let index = 0; index < glob.length; index++) {
		const character = glob[index];
		if (character === "*" && glob[index + 1] === "*") {
			index++;
			if (glob[index + 1] === "/") {
				index++;
				source += "(?:.*/)?";
			} else source += ".*";
		} else if (character === "*") source += "[^/]*";
		else if (character === "?") source += "[^/]";
		else if (character === "{" && glob.indexOf("}", index) > index) {
			const end = glob.indexOf("}", index);
			source += `(?:${glob
				.slice(index + 1, end)
				.split(",")
				.map(literal)
				.join("|")})`;
			index = end;
		} else if (character === "[" && glob.indexOf("]", index + 2) > index) {
			const end = glob.indexOf("]", index + 2);
			source += `[${glob
				.slice(index + 1, end)
				.replace(/^!/, "^")
				.replaceAll("\\", "\\\\")}]`;
			index = end;
		} else source += literal(character);
	}
	return new RegExp(`^${source}$`, fold ? "i" : "");
}

/**
 * 解析根目录 .gitignore 的常见写法：目录名、`*` 通配、开头或中间带 `/` 的锚定路径。不支持 `!` 取反。
 * @param {string} text .gitignore 内容
 * @param {boolean} fold 是否忽略大小写
 * @returns {{pattern: RegExp, anchored: boolean, directory: boolean}[]} 规则
 */
function ignoreRules(text, fold) {
	const rules = [];
	for (const raw of text.split(/\r?\n/)) {
		let line = raw.trim();
		if (!line || line.startsWith("#") || line.startsWith("!")) continue;
		const directory = line.endsWith("/");
		if (directory) line = line.slice(0, -1);
		const anchored = line.slice(0, -1).includes("/");
		line = line.replace(/^\/+/, "");
		if (line) rules.push({ pattern: globRegex(line, fold), anchored, directory });
	}
	return rules;
}

const ignored = (rules, path, directory) => {
	const name = path.slice(path.lastIndexOf("/") + 1);
	return rules.some((rule) => (!rule.directory || directory) && rule.pattern.test(rule.anchored ? path : name));
};

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const binaryHint = "这是二进制文件（如图片、压缩包或旧版 Office 文档），不能按文本读写。";

// 最近一次提取的文档：翻页时不重复解析。只留一份，免得几份长文档一直占着内存。
let recentDocument;

/**
 * 提取文档的文字并分行，过长的段落折成多行，免得行尾读不到。
 * @param {string} actual 实际路径
 * @param {import("node:fs").Stats} info 读取时的文件信息
 * @param {Buffer} bytes 文件内容
 * @param {AbortSignal} [signal] 取消信号
 * @returns {Promise<{lines: string[], truncated: boolean}>} 各行文字与是否没有提取完
 */
async function documentLines(actual, info, bytes, signal) {
	const key = JSON.stringify([actual, info.ino, info.size, info.mtimeMs]);
	if (recentDocument?.key === key) return recentDocument;
	const { text: content, truncated } = await documentText(bytes, actual, signal);
	const lines = content.split(/\r?\n/).flatMap((line) => {
		const parts = [];
		let rest = line;
		do {
			const part = clipAttachmentText(rest, lineWidth);
			parts.push(part);
			rest = rest.slice(part.length);
		} while (rest);
		return parts;
	});
	recentDocument = { key, lines, truncated };
	return recentDocument;
}

async function existing(path) {
	try {
		const actual = await realpath(path);
		return { actual, info: await stat(actual) };
	} catch (error) {
		if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
		throw error;
	}
}

/**
 * 读取文件全部内容，并核对打开的正是此前检查过的文件，避免检查后被替换成链接或别的文件。
 * @param {string} actual 实际路径
 * @param {import("node:fs").Stats} info 检查时的文件信息
 * @param {number} limit 大小上限
 * @param {AbortSignal} [signal] 取消信号
 * @returns {Promise<Buffer>} 文件内容
 */
export async function readChecked(actual, info, limit, signal) {
	if (info.size > limit) throw new Error(`文件超过 ${limit / 1024 / 1024} MiB 的读取上限。`);
	const handle = await open(actual, "r");
	try {
		const opened = await handle.stat();
		if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino)
			throw new Error("文件位置已变化，请重试。");
		const bytes = await handle.readFile({ signal });
		if (bytes.length > limit) throw new Error(`文件超过 ${limit / 1024 / 1024} MiB 的读取上限。`);
		return bytes;
	} finally {
		await handle.close();
	}
}

/**
 * 写入前核对目标：已有文件不能经由符号链接，新文件逐级检查已存在的上级目录不是链接；Windows 上拒绝会被系统改写的名称。
 * @param {string} target 目标绝对路径
 * @returns {Promise<{actual: string, info: import("node:fs").Stats} | undefined>} 已有文件，新文件为空
 */
export async function writableTarget(target) {
	const found = await existing(target);
	if (found) {
		if (!samePath(found.actual, target)) throw new Error("拒绝写入符号链接指向的位置。");
		if (!found.info.isFile()) throw new Error("目标已存在且不是文件。");
		return found;
	}
	let parent = dirname(target);
	const created = [basename(target)];
	for (;;) {
		const folder = await existing(parent);
		if (folder) {
			if (!samePath(folder.actual, parent) || !folder.info.isDirectory()) throw new Error("拒绝写入符号链接指向的位置。");
			break;
		}
		if (dirname(parent) === parent) throw new Error("目标位置不存在。");
		created.unshift(basename(parent));
		parent = dirname(parent);
	}
	// Windows 会去掉名称末尾的点和空格，保留设备名，冒号会写入备用数据流；写到的位置与审批时显示的不同。
	if (
		process.platform === "win32" &&
		created.some(
			(part) => /[. ]$/.test(part) || /[:*?"<>|]/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part),
		)
	)
		throw new Error("文件名在 Windows 上无效。");
	return undefined;
}

/**
 * 逐行比较（最长公共子序列），给出保留、删除、新增的行。规模过大时整段视为替换，只影响摘要精度。
 * @param {string[]} before 原有行
 * @param {string[]} after 新行
 * @returns {[string, string][]} 「 」保留、「-」删除、「+」新增
 */
function lineDiff(before, after) {
	if (before.length * after.length > 250000)
		return [...before.map((line) => ["-", line]), ...after.map((line) => ["+", line])];
	const table = Array.from({ length: before.length + 1 }, () => new Uint32Array(after.length + 1));
	for (let left = before.length - 1; left >= 0; left--)
		for (let right = after.length - 1; right >= 0; right--)
			table[left][right] =
				before[left] === after[right]
					? table[left + 1][right + 1] + 1
					: Math.max(table[left + 1][right], table[left][right + 1]);
	const ops = [];
	let left = 0;
	let right = 0;
	while (left < before.length && right < after.length) {
		if (before[left] === after[right]) {
			ops.push([" ", before[left++]]);
			right++;
		} else if (table[left + 1][right] >= table[left][right + 1]) ops.push(["-", before[left++]]);
		else ops.push(["+", after[right++]]);
	}
	while (left < before.length) ops.push(["-", before[left++]]);
	while (right < after.length) ops.push(["+", after[right++]]);
	return ops;
}

/**
 * 统计改动的增删行数并生成预览：每处修改去掉前后相同的行后逐行比较，按「- 原内容 / + 新内容」列出，中间未变的行作上下文。
 * @param {{line: number, before: string, after: string}[]} changes 修改处，line 为起始行号
 * @returns {{added: number, removed: number, preview: string}} 摘要
 */
function summarize(changes) {
	let added = 0;
	let removed = 0;
	const preview = [];
	for (const change of changes) {
		const before = change.before === "" ? [] : change.before.replace(/\r\n/g, "\n").split("\n");
		const after = change.after === "" ? [] : change.after.replace(/\r\n/g, "\n").split("\n");
		let start = 0;
		while (start < before.length && start < after.length && before[start] === after[start]) start++;
		let end = 0;
		while (
			end < before.length - start &&
			end < after.length - start &&
			before[before.length - 1 - end] === after[after.length - 1 - end]
		)
			end++;
		const ops = lineDiff(before.slice(start, before.length - end), after.slice(start, after.length - end));
		removed += ops.filter(([op]) => op === "-").length;
		added += ops.filter(([op]) => op === "+").length;
		preview.push(`@@ 第 ${change.line + start} 行 @@`, ...ops.map(([op, line]) => `${op} ${line}`));
	}
	const text = preview.join("\n");
	return { added, removed, preview: text.length > previewLimit ? `${text.slice(0, previewLimit)}\n…` : text };
}

const lineCount = (text) => (text ? text.replace(/\r?\n$/, "").split(/\r?\n/).length : 0);

/**
 * 按片段替换：每段 oldText 必须恰好出现一次且互不重叠。文件使用 CRLF 时把片段里的 LF 换成 CRLF 再匹配，其余行保持原样。
 * @param {string} text 文件原文
 * @param {{oldText: string, newText: string}[]} edits 修改
 * @returns {{text: string, changes: {line: number, before: string, after: string}[]}} 新文本与修改处
 */
function applyEdits(text, edits) {
	const crlf = text.includes("\r\n");
	const adapt = (value) => (crlf ? value.replace(/\r?\n/g, "\r\n") : value);
	const ranges = edits.map(({ oldText, newText }, index) => {
		const label = edits.length > 1 ? `第 ${index + 1} 处修改的 oldText` : "oldText";
		if (typeof oldText !== "string" || !oldText) throw new Error(`${label}不能为空。`);
		if (typeof newText !== "string") throw new Error(`第 ${index + 1} 处修改缺少 newText。`);
		for (const needle of new Set([adapt(oldText), oldText])) {
			const first = text.indexOf(needle);
			if (first < 0) continue;
			let count = 0;
			for (let at = first; at >= 0; at = text.indexOf(needle, at + needle.length)) count++;
			if (count > 1) throw new Error(`${label}在文件中出现了 ${count} 次，请加入更多上下文使其唯一。`);
			return { start: first, end: first + needle.length, replacement: adapt(newText) };
		}
		throw new Error(
			`${label}在文件中找不到。请先用 read_text_file 读取最新内容，oldText 须与文件逐字一致，不含行号前缀。`,
		);
	});
	ranges.sort((left, right) => left.start - right.start);
	for (let index = 1; index < ranges.length; index++)
		if (ranges[index].start < ranges[index - 1].end) throw new Error("多处修改的 oldText 互相重叠，请合并为一处。");
	let result = "";
	let cursor = 0;
	const changes = [];
	for (const { start, end, replacement } of ranges) {
		result += text.slice(cursor, start) + replacement;
		changes.push({
			line: text.slice(0, start).split("\n").length,
			before: text.slice(start, end),
			after: replacement,
		});
		cursor = end;
	}
	result += text.slice(cursor);
	if (result === text) throw new Error("修改前后内容相同，文件未改动。");
	return { text: result, changes };
}

/**
 * 原子写回已有文件：同目录临时文件写完后替换，保留原权限位。
 * @param {string} target 目标绝对路径
 * @param {Buffer} bytes 新内容
 * @param {number} mode 原文件权限
 * @returns {Promise<void>}
 */
export async function replaceContent(target, bytes, mode) {
	const temporary = join(dirname(target), `.${basename(target)}.flower-${randomUUID()}.tmp`);
	try {
		await writeFile(temporary, bytes, { flag: "wx", flush: true });
		if (process.platform !== "win32") await chmod(temporary, mode & 0o7777);
		await replaceFile(temporary, target);
	} catch (error) {
		await rm(temporary, { force: true });
		throw error;
	}
}

/**
 * 在独立线程里逐行匹配正则。JavaScript 正则没有线性时间保证，嵌套量词遇到长行时可能长时间回溯；
 * 放在独立线程里，到达截止时间或取消时直接结束线程，不会占住 worker 的事件循环、拖住其他会话。
 * @param {string} pattern 正则源码，已在调用方校验语法
 * @param {string} flags 正则标志
 * @param {number} deadline 截止时间戳
 * @param {AbortSignal} [signal] 取消信号
 * @param {boolean} [ranges] 是否同时给出命中范围
 * @returns {{match(lines: string[]): Promise<{hits: number[], ranges?: number[][][]}>, close(): void}} 匹配与收尾
 */
function lineMatcher(pattern, flags, deadline, signal, ranges = false) {
	const thread = new Worker(matchSource, { eval: true, workerData: { pattern, flags, ranges } });
	const pending = new Map();
	let sequence = 0;
	let failure;
	const stop = (error) => {
		if (failure) return;
		failure = error;
		clearTimeout(timer);
		signal?.removeEventListener("abort", abort);
		void thread.terminate();
		for (const { reject } of pending.values()) reject(error);
		pending.clear();
	};
	const abort = () => stop(new Error("操作已取消。"));
	const timer = setTimeout(
		() => stop(Object.assign(new Error("搜索超时。"), { timedOut: true })),
		deadline - Date.now(),
	);
	signal?.addEventListener("abort", abort, { once: true });
	thread.on("message", ({ id, hits, ranges }) => {
		pending.get(id)?.resolve({ hits, ranges });
		pending.delete(id);
	});
	thread.on("error", stop);
	return {
		match(lines) {
			if (failure) return Promise.reject(failure);
			const id = ++sequence;
			return new Promise((resolve, reject) => {
				pending.set(id, { resolve, reject });
				thread.postMessage({ id, lines });
			});
		},
		close: () => stop(new Error("搜索已结束。")),
	};
}

/**
 * 广度优先遍历目录下的文件：跳过 .git、node_modules、恢复目录、凭据目录、符号链接与根目录 .gitignore 列出的路径。
 * 扫描数量或时间达到上限时停止，并在 budget 中标记。
 * @param {object} options 遍历参数
 * @returns {AsyncGenerator<{path: string, relative: string}>} 文件绝对路径与相对起点的路径
 */
async function* walkFiles({ start, rules, prefix, home, budget, signal }) {
	// 逐层列目录：WSL 工作区一层一次请求助手；层内仍按原队列顺序处理，截断点与逐个访问相同。
	let level = [[start, ""]];
	while (level.length) {
		const next = [];
		let index = 0;
		for await (const entries of listDirectories(
			level.map(([directory]) => directory),
			signal,
		)) {
			const [directory, base] = level[index++];
			if (!entries) continue;
			for await (const item of entries) {
				signal?.throwIfAborted();
				if (++budget.scanned > scanLimit || Date.now() > budget.deadline) {
					budget.truncated = true;
					return;
				}
				if (item.isSymbolicLink() || skippedNames.test(item.name)) continue;
				const path = join(directory, item.name);
				const relativePath = base ? `${base}/${item.name}` : item.name;
				const rooted = prefix === undefined ? undefined : prefix ? `${prefix}/${relativePath}` : relativePath;
				if (rooted !== undefined && ignored(rules, rooted, item.isDirectory())) continue;
				if (item.isDirectory()) {
					if (!isCredentialPath(`${path}/`, home)) next.push([path, relativePath]);
				} else if (item.isFile() && !isCredentialPath(path, home)) yield { path, relative: relativePath };
			}
		}
		level = next;
	}
}

/**
 * 搜索与查找的范围：起点在工作区内时带上根目录 .gitignore 规则与相对前缀。不做权限裁决，调用方须先确认可读。
 * @param {object} workspace 已批准工作区，调用方已用 checkRoot 复核
 * @param {{actual: string, info: import("node:fs").Stats}} found 已存在的起点
 * @returns {Promise<{found: object, rules: object[], prefix?: string, fold: boolean}>} 遍历参数
 */
export async function searchScope(workspace, found) {
	const root = workspace.root;
	const fold = process.platform === "win32" && !wslRoot.test(root);
	let rules = [];
	let prefix;
	if (inside(workspace, found.actual)) {
		prefix = samePath(found.actual, root) ? "" : displayPath(workspace, found.actual);
		const gitignore = await readFile(join(root, ".gitignore"), "utf8").catch(() => "");
		rules = ignoreRules(gitignore, fold);
	}
	return { found, rules, prefix, fold };
}

/**
 * 按遍历顺序逐个产出有命中的文本文件：每批并发读取 16 个，跳过大于 2 MiB 与无法按文本解码的文件，逐行匹配在独立线程中进行。
 * 到达截止时间时抛出带 timedOut 的错误；调用方提前结束遍历时线程随之结束。
 * @param {object} options 搜索参数
 * @param {object} options.scope searchScope 的结果
 * @param {string} options.pattern 已校验的正则源码
 * @param {string} options.flags 正则标志
 * @param {string} [options.glob] 文件名或相对路径过滤
 * @param {string} options.home 用户主目录，判断凭据位置
 * @param {{scanned: number, deadline: number, truncated: boolean}} options.budget 扫描预算
 * @param {AbortSignal} [options.signal] 取消信号
 * @param {boolean} [options.ranges] 是否给出命中范围
 * @param {string} [options.literal] 按字面搜索时的关键字（pattern 为其转义），WSL 助手据此先筛掉必然不含它的文件
 * @returns {AsyncGenerator<{path: string, relative: string, lines: string[], hits: number[], ranges?: number[][][]}>} 命中的文件
 */
export async function* matchFiles({ scope, pattern, flags, glob, home, budget, signal, ranges = false, literal }) {
	const filter = glob && globRegex(glob, scope.fold);
	const nested = glob?.includes("/");
	const matcher = lineMatcher(pattern, flags, budget.deadline, signal, ranges);
	// content 为 WSL 助手读回的结果：超限、不是普通文件或读取失败时没有 data，与逐个读取时一样跳过。
	const search = async (file, content) => {
		let bytes;
		if (content) {
			if (!content.data) return;
			bytes = Buffer.from(content.data, "base64");
		} else {
			const info = await stat(file.path).catch(() => undefined);
			if (!info || info.size > searchFileLimit) return;
			bytes = await readFile(file.path).catch(() => Buffer.alloc(0));
		}
		const decoded = decodeText(bytes);
		if (!decoded?.text) return;
		const lines = decoded.text.replace(/\r?\n$/, "").split(/\r?\n/);
		const found = await matcher.match(lines);
		return found.hits.length ? { ...file, lines, ...found } : undefined;
	};
	// 每批 16 个：WSL 工作区一批一次请求助手读回，其余逐个读取。助手不传回二进制文件与必然不含关键字的文件，
	// 它们在 decodeText 或逐行匹配时本来也会被跳过。
	const fold = flags.includes("i");
	const filters = {
		limit: searchFileLimit,
		text: true,
		...(literal && (!fold || caseless.test(literal)) && { contains: literal, fold }),
	};
	const searchBatch = async (batch) => {
		const contents = await wslBatch(
			"read",
			batch.map(({ path }) => path),
			filters,
			signal,
		);
		return Promise.all(batch.map((file, index) => search(file, contents?.[index])));
	};
	try {
		let batch = [];
		for await (const file of walkFiles({ start: scope.found.actual, ...scope, home, budget, signal })) {
			if (filter && !filter.test(nested ? file.relative : basename(file.relative))) continue;
			batch.push(file);
			if (batch.length < 16) continue;
			for (const result of await searchBatch(batch)) if (result) yield result;
			batch = [];
		}
		for (const result of await searchBatch(batch)) if (result) yield result;
	} finally {
		matcher.close();
	}
}

/**
 * 创建通用文件工具：读取、按内容搜索、按名称查找、按片段编辑、新建或覆盖。
 * 工作区内读取直接进行；工作区外的读取与全部写入经 approve 由 Main 按权限档和规则裁决。
 * @param {object} options 工具依赖
 * @param {object} options.workspace 已批准工作区
 * @param {string} options.home 用户主目录，判断凭据位置
 * @param {(request: object, signal?: AbortSignal) => Promise<string>} options.approve 请求裁决，返回 allow、deny 或 read
 * @param {(path: string, signal?: AbortSignal) => Promise<object>} options.resolveInput 把附件编号解析为存储位置
 * @param {() => object | undefined} options.track 进入写入工具时绑定本轮文件变更账本，运行已结束时为空
 * @param {(path: string, bytes: Uint8Array) => void} [options.onRead] 读完工作区里的文件后调用（受信扩展的 file.read），
 *   带实际读到的字节；对话附件不算
 * @param {(path: string, operation: string, bytes: Uint8Array, signal?: AbortSignal) => Promise<{commit: () => void, release: () => void, unknown: () => void} | undefined>} [options.audit]
 *   写入获批后、核对内容之前调用（受信扩展的 file.write 裁决与快照）：拒绝时抛出理由；写成后 commit，没写 release，
 *   新建到一半失败（文件可能已生成）unknown
 * @param {{prepare: (toolCallId: string, signal?: AbortSignal) => Promise<unknown>, render: (input: object, signal?: AbortSignal) => Promise<{text: string, images: {label: string, data: string}[]}>}} [options.view]
 *   看文档画面的能力（在 Main）：prepare 备好组件，没启用时问用户；模型不能看图或这台电脑用不了时不给，也就没有这个工具
 * @param {number} [options.searchTime] 搜索与查找的时间上限（毫秒），测试可调低
 * @returns {object[]} pi AgentTool
 */
export function fileTools({
	workspace,
	home,
	approve,
	resolveInput,
	track,
	onRead,
	audit,
	view,
	searchTime = scanTime,
}) {
	/** 路径所在的附加目录；目录已移动或删除时为空，按工作区外处理。 */
	async function liveFolder(path) {
		const root = workspaceRootOf(workspace, path);
		if (!root || root === workspace) return undefined;
		return checkRoot(root).then(
			() => root,
			() => undefined,
		);
	}

	async function allowRead(path, signal) {
		if (isCredentialPath(path, home)) throw new Error("凭据位置一律不允许读取。");
		// 附加目录与主目录同等对待，读取不经审批。
		if (inside(workspace, path) || (await liveFolder(path))) return;
		const decision = await approve({ category: "read", path }, signal);
		signal?.throwIfAborted();
		if (decision !== "allow") throw new Error("读取工作区外的位置未经批准。");
	}

	/**
	 * 找到要读的文件：工作区外的先取得批准；对话附件保存在会话资料目录，已随会话授权。
	 * @param {string} path 模型给出的路径或附件编号
	 * @param {AbortSignal} [signal] 取消信号
	 * @returns {Promise<{actual: string, info: import("node:fs").Stats, label: string, attachment: boolean}>} 实际文件与显示的名字
	 */
	async function locate(path, signal) {
		const origin = await resolveInput(path, signal);
		if (origin.workspace !== workspace) {
			const actual = await workspaceEntryPath(origin.workspace, origin.path);
			return { actual, info: await stat(actual), label: origin.label, attachment: true };
		}
		const found = await existing(toolPath(await checkRoot(workspace), path));
		if (!found) throw new Error(`文件不存在：${path}`);
		if (!found.info.isFile()) throw new Error("这是目录，请用 list_workspace 或 find_files 查看。");
		await allowRead(found.actual, signal);
		return { ...found, label: path, attachment: false };
	}

	async function searchStart(input, signal) {
		const root = await checkRoot(workspace);
		const target = input ? toolPath(root, input) : root;
		const found = await existing(target);
		if (!found && workspace.direct && samePath(target, root)) return undefined;
		if (!found) throw new Error(`位置不存在：${input}`);
		await allowRead(found.actual, signal);
		const folder = await liveFolder(found.actual);
		// 附加目录内按该目录的 .gitignore 与 glob 起点搜索；交给模型的仍是绝对路径，模型可直接再用。
		return folder ? { ...(await searchScope(folder, found)), folder: true } : searchScope(workspace, found);
	}

	/** 搜索起点：给了 path 时只有它；没给时依次为主目录与仍然有效的各附加目录。直接对话还没有文件夹时没有主目录这一处。 */
	async function searchStarts(input, signal) {
		const starts = [await searchStart(input, signal)].filter(Boolean);
		if (input) return starts;
		for (const folder of workspaceRoots(workspace).slice(1)) {
			const real = await checkRoot(folder).catch(() => undefined);
			const found = real && (await existing(real));
			if (found) starts.push({ ...(await searchScope(folder, found)), folder: true });
		}
		return starts;
	}

	const label = (start, file) =>
		start.prefix === undefined || start.folder ? file.path : displayPath(workspace, file.path);

	async function write(params, signal, plan) {
		const ledger = track();
		if (!ledger) throw new Error("当前运行已结束，文件未改动。");
		const root = await checkRoot(workspace);
		const target = toolPath(root, params.path);
		const current = await writableTarget(target);
		const before = current && (await readChecked(current.actual, current.info, textFileLimit, signal));
		const { bytes, operation, summary } = plan(before);
		const file = displayPath(workspace, target);
		const decision = await approve({ category: "write", operation, path: target, ...summary }, signal);
		signal?.throwIfAborted();
		if (decision === "read") throw new Error("当前会话为只读，不能修改文件。");
		if (decision !== "allow") throw new Error("本次修改未经批准，文件未改动。");
		// 企业扩展的写入裁决与快照预留：放行后才核对内容并写入；写成即提交（之后账本出错不影响审计），没写就放弃。
		const receipt = await audit?.(target, operation, bytes, signal);
		try {
			// 审批期间文件可能被用户或命令改动，按审批时的内容核对后再写。
			const latest = await writableTarget(target);
			if (Boolean(latest) !== Boolean(current)) throw new Error("审批期间文件被新建或删除，未写入。请重新读取后再试。");
			if (latest && digest(await readChecked(latest.actual, latest.info, textFileLimit, signal)) !== digest(before))
				throw new Error("审批期间文件被修改，未写入。请重新读取后再试。");
			const entry = await ledger.prepare({ path: target, file, before });
			let creating = false;
			try {
				// 覆盖先写临时文件再原子替换，失败时原文件不动；新建直接写目标，失败时文件可能已经生成。
				if (current) await replaceContent(target, bytes, current.info.mode);
				else {
					await mkdir(dirname(target), { recursive: true });
					creating = true;
					await writeFile(target, bytes, { flag: "wx", flush: true });
				}
			} catch (error) {
				await ledger.discard(entry).catch(() => {});
				// 新建到一半失败（磁盘满、刷盘失败）：按不确定提交，不能当没写放掉；目标已存在（EEXIST）时没动它。
				if (creating && error.code !== "EEXIST") receipt?.unknown();
				throw error;
			}
			receipt?.commit();
			await ledger.commit(entry, bytes);
		} catch (error) {
			receipt?.release();
			throw error;
		}
		return file;
	}

	return [
		{
			name: "read_text_file",
			label: "读取文件",
			description:
				"读取文本文件，或 Word（.docx）、PowerPoint（.pptx）、Excel（.xlsx）与 PDF 里的文字，返回带行号的内容（行号仅供定位，不属于文件内容）。路径相对工作区，也可用绝对路径；对话附件用 attachment: 编号。大文件用 offset（起始行，从 1 开始）和 limit（行数）分段读取。",
			parameters: {
				type: "object",
				properties: {
					path: { type: "string", minLength: 1, maxLength: 4096 },
					offset: { type: "integer", minimum: 1 },
					limit: { type: "integer", minimum: 1, maximum: defaultLines },
				},
				required: ["path"],
				additionalProperties: false,
			},
			async execute(_id, { path, offset = 1, limit = defaultLines }, signal) {
				const found = await locate(path, signal);
				const document = isDocument(found.actual);
				const raw = await readChecked(found.actual, found.info, document ? documentFileLimit : textFileLimit, signal);
				const decoded = document ? undefined : decodeText(raw);
				if (!document && !decoded) throw new Error(binaryHint);
				if (!found.attachment) onRead?.(found.actual, raw);
				const { lines, truncated } = document
					? await documentLines(found.actual, found.info, raw, signal)
					: { lines: decoded.text.replace(/\r?\n$/, "").split(/\r?\n/) };
				if (lines.length === 1 && !lines[0]) return text(document ? "（没有可提取的文字）" : "（空文件）");
				if (offset > lines.length) throw new Error(`offset 超出文件行数（共 ${lines.length} 行）。`);
				const rows = [];
				let size = 0;
				let index = offset - 1;
				for (; index < lines.length && index < offset - 1 + limit; index++) {
					const line = lines[index].length > lineWidth ? `${lines[index].slice(0, lineWidth)}…（本行已截断）` : lines[index];
					const row = `${String(index + 1).padStart(6)}\t${line}`;
					size += Buffer.byteLength(row) + 1;
					if (size > outputLimit && rows.length) break;
					rows.push(row);
				}
				const notes = [];
				if (decoded?.legacy) notes.push("（文件不是 UTF-8 编码，已按 GB18030 读取。）");
				if (index < lines.length)
					notes.push(`（共 ${lines.length} 行，已显示第 ${offset}–${index} 行；继续读取请设置 offset 为 ${index + 1}。）`);
				else if (truncated) notes.push("（文档太长，只提取到这里，后面的内容没有读到。）");
				return text([rows.join("\n"), ...notes].join("\n"));
			},
		},
		...(view
			? [
					{
						name: "view_document",
						label: "查看画面",
						// 没启用时要问用户，同时来两个只能显示一张提问卡。
						executionMode: "sequential",
						description:
							'把文档转成图片来看版式、图片与图表。PPT、Word、PDF 用 pages 选页，如 "1,3-5"，一次最多 6 页，缺省前 3 页；Excel 用 sheet 写工作表名、range 写区域（缺省 A1:P40）。path 写法同 read_text_file；只要文字时用 read_text_file。',
						parameters: {
							type: "object",
							properties: {
								path: { type: "string", minLength: 1, maxLength: 4096 },
								pages: { type: "string", maxLength: 100 },
								sheet: { type: "string", maxLength: 100 },
								range: { type: "string", maxLength: 40 },
							},
							required: ["path"],
							additionalProperties: false,
						},
						async execute(toolCallId, { path, ...wanted }, signal) {
							const found = await locate(path, signal);
							if (!isViewable(found.actual)) throw new Error("只能看 PPT、Word、Excel 与 PDF 的画面。");
							await view.prepare(toolCallId, signal);
							const bytes = await readChecked(found.actual, found.info, documentFileLimit, signal);
							if (!found.attachment) onRead?.(found.actual, bytes);
							const input = { ...wanted, name: basename(found.actual), title: found.label, bytes };
							const { text: note, images } = await view.render(input, signal);
							return {
								content: [
									{ type: "text", text: note },
									...images.flatMap(({ label: name, data }) => [
										{ type: "text", text: name },
										{ type: "image", mimeType: "image/jpeg", data },
									]),
								],
								details: {},
							};
						},
					},
				]
			: []),
		{
			name: "search_files",
			label: "搜索内容",
			description:
				"在文件内容中按正则表达式（JavaScript 语法）搜索，返回「路径:行号: 内容」。path 为搜索起点（默认工作区根与全部附加目录），glob 按文件名或相对路径过滤，如 *.ts、src/**/*.md。跳过 .git、node_modules、.gitignore 列出的路径、二进制与大于 2 MiB 的文件。",
			parameters: {
				type: "object",
				properties: {
					pattern: { type: "string", minLength: 1, maxLength: 1000 },
					path: { type: "string", minLength: 1, maxLength: 4096 },
					glob: { type: "string", minLength: 1, maxLength: 200 },
					ignoreCase: { type: "boolean" },
					context: { type: "integer", minimum: 0, maximum: 5 },
					limit: { type: "integer", minimum: 1, maximum: resultLimit },
				},
				required: ["pattern"],
				additionalProperties: false,
			},
			async execute(_id, { pattern, path, glob, ignoreCase = false, context = 0, limit = 100 }, signal) {
				const flags = ignoreCase ? "i" : "";
				try {
					new RegExp(pattern, flags);
				} catch (error) {
					throw new Error(`正则表达式无效：${error.message}`);
				}
				const starts = await searchStarts(path, signal);
				const budget = { scanned: 0, deadline: Date.now() + searchTime, truncated: false };
				const blocks = [];
				let matches = 0;
				let files = 0;
				let size = 0;
				let full = false;
				let timedOut = false;
				try {
					for (const start of starts) {
						for await (const result of matchFiles({ scope: start, pattern, flags, glob, home, budget, signal })) {
							const name = label(start, result);
							files++;
							const shown = new Set();
							const rows = [];
							for (const hit of result.hits) {
								if (matches >= limit) {
									full = true;
									break;
								}
								matches++;
								const last = Math.min(result.lines.length - 1, hit + context);
								for (let index = Math.max(0, hit - context); index <= last; index++) {
									if (shown.has(index)) continue;
									if (rows.length && !shown.has(index - 1)) rows.push("--");
									shown.add(index);
									const mark = index === hit ? ":" : "-";
									rows.push(`${name}${mark}${index + 1}${mark} ${result.lines[index].slice(0, 300)}`);
								}
							}
							const block = rows.join("\n");
							size += Buffer.byteLength(block) + 1;
							if (size > outputLimit) {
								full = true;
								break;
							}
							blocks.push(block);
							if (full) break;
						}
						if (full) break;
					}
				} catch (error) {
					if (!error?.timedOut) throw error;
					timedOut = true;
				}
				const notes = [];
				if (timedOut)
					notes.push("（搜索超时：已达时间上限，可能是 pattern 回溯过多或范围过大。请简化 pattern，或缩小 path、glob。）");
				if (full) notes.push(`（结果不完整：已达 ${limit} 处匹配或输出上限，请缩小 path、glob 或改写 pattern。）`);
				if (budget.truncated) notes.push("（结果不完整：扫描文件数或时间已达上限，请缩小 path 或 glob。）");
				if (!blocks.length) return text(["没有匹配。", ...notes].join("\n"));
				return text([`共 ${matches} 处匹配，位于 ${files} 个文件：`, blocks.join("\n"), ...notes].join("\n"));
			},
		},
		{
			name: "find_files",
			label: "查找文件",
			description:
				"按 glob 查找文件，如 *.json、src/**/test-*.ts。不含 / 的模式只匹配文件名。path 为查找起点（默认工作区根与全部附加目录）。跳过 .git、node_modules 与 .gitignore 列出的路径。",
			parameters: {
				type: "object",
				properties: {
					pattern: { type: "string", minLength: 1, maxLength: 200 },
					path: { type: "string", minLength: 1, maxLength: 4096 },
					limit: { type: "integer", minimum: 1, maximum: resultLimit },
				},
				required: ["pattern"],
				additionalProperties: false,
			},
			async execute(_id, { pattern, path, limit = 100 }, signal) {
				const starts = await searchStarts(path, signal);
				const nested = pattern.includes("/");
				const budget = { scanned: 0, deadline: Date.now() + searchTime, truncated: false };
				const found = [];
				let full = false;
				for (const start of starts) {
					const matcher = globRegex(pattern, start.fold);
					for await (const file of walkFiles({ start: start.found.actual, ...start, home, budget, signal })) {
						if (!matcher.test(nested ? file.relative : basename(file.relative))) continue;
						if (found.length >= limit) {
							full = true;
							break;
						}
						found.push(label(start, file));
					}
					if (full) break;
				}
				const notes = [];
				if (full) notes.push(`（只列出前 ${limit} 个，请缩小 path 或 pattern。）`);
				if (budget.truncated) notes.push("（结果不完整：扫描文件数或时间已达上限，请缩小 path。）");
				if (!found.length) return text(["没有找到匹配的文件。", ...notes].join("\n"));
				return text([...found, ...notes].join("\n"));
			},
		},
		{
			name: "edit_file",
			label: "编辑文件",
			// 写入需要审批，顺序执行以免同一轮同时弹出多张审批卡，也避免同一文件的快照交错。
			executionMode: "sequential",
			description:
				"按片段修改已有文本文件：edits 中每段 oldText 须与文件内容逐字一致（不含 read_text_file 的行号前缀）且只出现一次，替换为 newText。可一次替换多处，互不重叠。先读取再编辑；保留文件原有的换行符与编码。",
			parameters: {
				type: "object",
				properties: {
					path: { type: "string", minLength: 1, maxLength: 4096 },
					edits: {
						type: "array",
						minItems: 1,
						maxItems: 50,
						items: {
							type: "object",
							properties: { oldText: { type: "string", minLength: 1 }, newText: { type: "string" } },
							required: ["oldText", "newText"],
							additionalProperties: false,
						},
					},
				},
				required: ["path", "edits"],
				additionalProperties: false,
			},
			async execute(_id, params, signal) {
				let summary;
				const file = await write(params, signal, (before) => {
					if (!before) throw new Error(`文件不存在：${params.path}。新建文件请用 write_file。`);
					const decoded = decodeText(before);
					if (!decoded) throw new Error(binaryHint);
					if (decoded.legacy)
						throw new Error("该文件不是 UTF-8 编码，不能按片段编辑；如需修改，可用 write_file 以 UTF-8 重写。");
					const { text: next, changes } = applyEdits(decoded.text, params.edits);
					summary = summarize(changes);
					return { bytes: encodeText(next, decoded.bom), operation: "edit", summary };
				});
				return text(`已编辑 ${file}：+${summary.added} −${summary.removed} 行。`);
			},
		},
		{
			name: "write_file",
			label: "写入文件",
			executionMode: "sequential",
			description:
				"新建文本文件，或用 content 整体覆盖已有文件（会自动创建上级目录）。修改已有文件的局部内容请用 edit_file。覆盖时沿用原文件的换行符与编码。",
			parameters: {
				type: "object",
				properties: {
					path: { type: "string", minLength: 1, maxLength: 4096 },
					content: { type: "string", maxLength: writeLimit },
				},
				required: ["path", "content"],
				additionalProperties: false,
			},
			async execute(_id, params, signal) {
				if (typeof params.content !== "string" || Buffer.byteLength(params.content) > writeLimit)
					throw new Error("content 最多 4 MiB。");
				let summary;
				let operation;
				const file = await write(params, signal, (before) => {
					if (!before) {
						operation = "create";
						summary = summarize([{ line: 1, before: "", after: params.content.replace(/\r?\n$/, "") }]);
						return { bytes: Buffer.from(params.content, "utf8"), operation, summary };
					}
					operation = "overwrite";
					const decoded = decodeText(before);
					const previous = decoded?.text ?? "";
					// 覆盖时沿用原文件的 CRLF 与 BOM，避免整份文件因换行符不同而全部变化。
					const content =
						previous.includes("\r\n") && !params.content.includes("\r\n")
							? params.content.replace(/\n/g, "\r\n")
							: params.content;
					summary = decoded
						? summarize([{ line: 1, before: previous, after: content }])
						: { added: lineCount(content), removed: 0, preview: "（原文件不是文本，将被整体替换。）" };
					return {
						bytes: decoded && !decoded.legacy ? encodeText(content, decoded.bom) : Buffer.from(content),
						operation,
						summary,
					};
				});
				return text(
					operation === "create"
						? `已新建 ${file}（${summary.added} 行）。`
						: `已覆盖 ${file}：+${summary.added} −${summary.removed} 行。`,
				);
			},
		},
	];
}

function text(value) {
	return { content: [{ type: "text", text: value }], details: {} };
}
