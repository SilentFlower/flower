/**
 * 诊断包：把一条对话连同日志、配置摘要整理成可以发给开发者的文件夹，再压成 zip。
 * 在子进程里跑（diagnostic-host.mjs）：长对话的解析、脱敏与压缩会占住线程，放在主进程里窗口会卡。
 * 落盘的每个字符串都先脱敏；预览打开的就是这个文件夹，保存的也是它。
 */
import { createWriteStream } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { pipeline } from "node:stream/promises";
import JSZip from "jszip";
import { resolveStoredSource } from "./attachment-assets.mjs";
import { clip, localTime, sessionTimeline, turnStarts } from "./diagnostic-timeline.mjs";
import { memoryToolName } from "./memory-tools.mjs";
import { quotedValue, redact } from "./run-log.mjs";
import { replaceFile } from "./storage.mjs";

const mega = 1024 * 1024;
/** 各项上限，测试可调低。textSteps 为一条对话超过上限时逐级缩短的单段字数。 */
const defaultLimits = Object.freeze({
	textSteps: [200_000, 20_000, 4000],
	session: 40 * mega,
	sessions: 100 * mega,
	logs: 30 * mega,
	attachments: 100 * mega,
	turns: 30,
	readme: 2 * mega,
});
/** 用户选中的对话的关系名，其余记录都附属于它们。 */
const chosenRelation = "对话";
/** 诊断包格式版本，开发者命令据此判断能不能读。 */
export const packFormat = 1;

/** 这些字段的值整个抹掉：名字与密钥分开放时按内容认不出来。单独一个 key 不算（按键动作的参数就叫 key）。 */
const secretKey = /(?:[-_a-z]key|secret|passw(?:or)?d|pwd|authorization|cookies?|credentials?|token)$/i;
/** 命令行里用空格隔开的密钥参数（值可能带引号与空格）与 curl 的「-u 用户:密码」，日志的规则只认冒号与等号。 */
const secretFlag = new RegExp(
	String.raw`(--?(?:api[-_]?key|token|secret|password|passwd)[\s=]+)(?:(\\{0,8}["'])${quotedValue(2)}|[^\s"']+)`,
	"gi",
);
const userFlag = new RegExp(
	String.raw`(\s(?:-u|--user)[\s=]+)(?:(\\{0,8}["'])(?=[^\r\n"']*:)${quotedValue(2)}|[^\s"':]+:[^\s"']+)`,
	"g",
);
/** 请求头里的鉴权方式名本身不是密钥：抹掉它，后面的规则就认不出跟着的令牌了。 */
const scheme = /^(?:bearer|basic|digest|negotiate|token|apikey)$/i;
/** 记忆工具的结果是别的对话的标题、摘要与原文，也可能是个人偏好，跟这次的问题无关。 */
const memoryResult = (text) => `〔记忆工具的结果，${text.length} 字，没有带上〕`;
/** 模型接口的签名与加密思考：只是长串，没有排查价值。 */
const opaqueKey = /signature$|^encrypted/i;
/** 附件说明行由 Flower 生成（见 worker 的 attachmentContent），没有内容，留着能对上是哪份附件。 */
const attachmentNote = /^(?:对话附件|图片附件)：/;

const sizeText = (bytes) =>
	bytes < mega ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / mega).toFixed(1)} MB`;
const imageBytes = (data) => Math.floor((data.length * 3) / 4);
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * 脱敏一段文字：应用里存着的密钥原文、日志现有的规则，以及主目录的各种写法。
 * @param {{secrets?: string[], home?: string}} options secrets 为密钥原文，太短的不替换（会误伤普通文字） @returns {(text: string) => string} 脱敏函数
 */
export function createCleaner({ secrets = [], home }) {
	// 长的先替换，免得短的先把长的拆开；网址里的密钥多半经过编码。
	const values = [...new Set(secrets.flatMap((value) => [value, encodeURIComponent(value)]))]
		.filter((value) => value.trim().length >= 6 && !scheme.test(value.trim()))
		.sort((left, right) => right.length - left.length);
	const known = values.length ? new RegExp(values.map(escapeRegExp).join("|"), "g") : undefined;
	const drive = /^([A-Za-z]):[\\/](.*)$/.exec(home ?? "");
	const homes = home
		? [
				home,
				home.replaceAll("\\", "/"),
				home.replaceAll("\\", "\\\\"),
				drive && `/mnt/${drive[1].toLowerCase()}/${drive[2].replaceAll("\\", "/")}`,
			]
				.filter(Boolean)
				.sort((left, right) => right.length - left.length)
		: [];
	const own = homes.length ? new RegExp([...new Set(homes)].map(escapeRegExp).join("|"), "gi") : undefined;
	// 别的写法（WSL 与远程机器上的主目录）：只去掉用户名所在的这一段。
	const others =
		/(?:[A-Za-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/)|\/(?:home|Users)\/|\/mnt\/[a-z]\/Users\/)[^\\/\s"'<>|:*?]+/gi;
	return (text) => {
		let result = known ? text.replace(known, "[redacted]") : text;
		if (own) result = result.replace(own, "~");
		return redact(result, undefined, { links: true })
			.replace(secretFlag, "$1$2[redacted]")
			.replace(userFlag, "$1$2[redacted]")
			.replace(others, "~");
	};
}

/**
 * 整理快照：每个字符串脱敏，图片换成说明，没勾选附件时去掉嵌在消息里的附件正文，用到的记忆只留编号。
 * @param {object} snapshot 对话快照
 * @param {{clean: (text: string) => string, limit: number, attachments: boolean, image: (part: object) => string}} options
 *   脱敏函数、单段字数上限、是否带附件，以及一张图片换成的说明
 * @returns {object} 可以写进诊断包的快照
 */
export function cleanSnapshot(snapshot, { clean, limit, attachments, image }) {
	const walk = (value, key) => {
		if (typeof value === "string") {
			if (key && opaqueKey.test(key)) return `〔签名，${value.length} 字〕`;
			if (key && value && secretKey.test(key)) return "[redacted]";
			return clip(clean(value), limit);
		}
		if (Array.isArray(value)) return value.map((item) => walk(item, key));
		if (!value || typeof value !== "object") return value;
		if (value.type === "image" && typeof value.data === "string")
			return { type: "image", mimeType: value.mimeType, text: image(value) };
		return Object.fromEntries(Object.entries(value).map(([name, item]) => [walk(name), walk(item, name)]));
	};
	const message = (entry) => {
		if (entry?.role === "toolResult" && entry.toolName === memoryToolName)
			return { ...entry, details: undefined, content: [{ type: "text", text: memoryResult(textOf(entry.content)) }] };
		// 回执是没完成的请求留给模型看的摘录，完整结果在那个请求的 toolResults 里。
		if (entry?.role === "flowerToolReceipt") return { ...entry, content: "〔工具回执，见这个请求的 toolResults〕" };
		if (attachments || entry?.role !== "user" || !Array.isArray(entry.content)) return entry;
		// 第一块是用户自己的话，后面几块是发送时附上的附件说明与提取出的正文。
		return {
			...entry,
			content: entry.content.map((part, index) => {
				if (!index || part?.type !== "text" || attachmentNote.test(part.text)) return part;
				return { type: "text", text: `〔附件内容 ${part.text.length} 字，没有带上〕` };
			}),
		};
	};
	const { desktopMessages = {}, messages = [], requests = [], ...rest } = snapshot;
	const request = (record) =>
		record.toolResults?.some(({ toolName }) => toolName === memoryToolName)
			? {
					...record,
					toolResults: record.toolResults.map((entry) =>
						entry.toolName === memoryToolName ? { ...entry, text: [memoryResult(entry.text.join("\n"))] } : entry,
					),
				}
			: record;
	const prompts = Object.fromEntries(
		Object.entries(desktopMessages).map(([id, { memoryUsed, ...prompt }]) => [
			id,
			{
				...prompt,
				// 记忆的内容与别的对话的标题跟这次的问题无关，只留编号说明用到过。
				...(memoryUsed && {
					memoryUsed: {
						entries: (memoryUsed.entries ?? []).map(({ entry }) => ({ entry })),
						conversations: (memoryUsed.conversations ?? []).length,
					},
				}),
			},
		]),
	);
	return walk({ ...rest, requests: requests.map(request), messages: messages.map(message), desktopMessages: prompts });
}

/** 消息里的文字。@param {unknown} content 内容 @returns {string} 文字 */
const textOf = (content) =>
	typeof content === "string" ? content : (content ?? []).map((part) => part?.text ?? "").join("\n");

/**
 * 脱敏一份 JSON 行文件：逐行解析后按值处理，原文里的转义不会让密钥漏过去，也不会弄坏格式。
 * @param {string} text 内容 @param {(text: string) => string} clean 脱敏函数 @returns {string} 结果
 */
function cleanLines(text, clean) {
	const walk = (value) => {
		if (typeof value === "string") return clean(value);
		if (Array.isArray(value)) return value.map(walk);
		if (!value || typeof value !== "object") return value;
		return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, walk(item)]));
	};
	return text
		.split("\n")
		.map((line) => {
			if (!line) return line;
			try {
				return JSON.stringify(walk(JSON.parse(line)));
			} catch {
				return clean(line);
			}
		})
		.join("\n");
}

/**
 * 去掉大约一半最早的消息：从某一轮的提问处断开，留下的轮次改写提问位置，去掉的标明，免得把回答配给别的提问。
 * 只剩一轮时留下提问与后半段。
 * @param {object} snapshot 整理过的快照 @returns {{snapshot: object, dropped: number}} 新快照与去掉的条数
 */
function dropOldest(snapshot) {
	const { messages, requests = [] } = snapshot;
	const half = Math.ceil(messages.length / 2);
	const located = turnStarts(snapshot);
	const starts = [...located.values()].sort((left, right) => left - right);
	const cut = starts.find((index) => index >= half) ?? starts.at(-1) ?? half;
	const within = cut === 0;
	return {
		dropped: within ? half : cut,
		snapshot: {
			...snapshot,
			messages: within ? [messages[0], ...messages.slice(half + 1)] : messages.slice(cut),
			requests: requests.map(({ userMessageIndex: _moved, ...record }) => {
				const start = located.get(record.requestId);
				if (start === undefined) return record.status === "succeeded" ? { ...record, messagesOmitted: true } : record;
				if (start < cut) return { ...record, messagesOmitted: true };
				return { ...record, userMessageIndex: start - cut, ...(within && { messagesOmitted: true }) };
			}),
		},
	};
}

/** 只缩短段落，不再脱敏。@param {unknown} value 整理过的内容 @param {number} limit 单段字数 @returns {unknown} 缩短后的内容 */
function shorten(value, limit) {
	if (typeof value === "string") return clip(value, limit);
	if (Array.isArray(value)) return value.map((item) => shorten(item, limit));
	if (!value || typeof value !== "object") return value;
	return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, shorten(item, limit)]));
}

/** 快照里引用的附件，按编号去重。@param {object} snapshot 快照 @returns {{id: string, name: string}[]} 附件 */
function attachmentsOf(snapshot) {
	const refs = (snapshot.requests ?? []).flatMap(({ attachments = [], steers = [] }) => [
		...attachments,
		...steers.flatMap((steer) => steer.attachments ?? []),
	]);
	return [...new Map(refs.map((ref) => [ref.id, ref])).values()];
}

const readText = (path) =>
	readFile(path, "utf8").catch((error) => (error.code === "ENOENT" ? "" : Promise.reject(error)));
/** 能当文件名的文字。@param {string} name 名称 @returns {string} 文件名 */
const fileName = (name) =>
	name
		.replace(/[<>:"/\\|?*\p{Cc}]/gu, " ")
		.trim()
		.slice(0, 80) || "未命名";

/**
 * 导出弹窗要显示的数量与大小，不写任何文件。
 * @param {{directory: string, sessions: {id: string, relation: string}[]}} job 会话目录与要带的对话
 * @returns {Promise<{turns: number, bytes: number, attachments: {name: string, size?: number}[]}>} 选中的对话一共几轮、全部记录的大小与附件清单
 */
export async function packContents({ directory, sessions }) {
	let bytes = 0;
	let turns = 0;
	const attachments = [];
	for (const { id, relation } of sessions) {
		const text = await readText(join(directory, `${id}.json`)).catch(() => "");
		bytes += Buffer.byteLength(text);
		let snapshot;
		try {
			snapshot = JSON.parse(text);
		} catch {
			continue;
		}
		if (relation === chosenRelation) turns += snapshot.requests?.length ?? 0;
		for (const ref of attachmentsOf(snapshot)) {
			const size = await storedFile(directory, id, ref)
				.then((path) => stat(path))
				.then((info) => info.size)
				.catch(() => undefined);
			attachments.push({ name: ref.name, ...(size !== undefined && { size }) });
		}
	}
	return { turns, bytes, attachments };
}

/** 附件副本的位置。工作区文件没有副本。@param {string} directory 会话目录 @param {string} id 会话 @param {object} ref 附件 @returns {Promise<string>} 路径 */
async function storedFile(directory, id, ref) {
	if (!ref.id.startsWith("asset:")) throw new Error("工作区里的文件");
	const { workspace, path } = await resolveStoredSource(directory, id, ref);
	return join(workspace.root, path);
}

/**
 * 把脱敏后的全部文件写进一个新文件夹。
 * @param {object} job 主进程给出的数据
 * @param {string} job.folder 要新建的文件夹
 * @param {string} job.directory 会话目录
 * @param {{id: string, relation: string, title: string, owner?: number}[]} job.sessions 要带的对话：用户选的各条在前，其余为它们的子代理、侧边追问与往来记录，
 *   owner 为属于第几条；为空时只有日志与配置
 * @param {string} job.text 诊断信息文字 @param {string[]} job.logs 日志文件，旧的在前
 * @param {string} [job.note] 用户写的问题描述 @param {boolean} [job.attachments] 带上附件原文件
 * @param {string[]} [job.secrets] 要抹掉的密钥原文 @param {string} [job.home] 主目录
 * @param {string} job.product 产品名 @param {string} job.version 应用版本
 * @param {object} [job.limits] 上限，测试用
 * @returns {Promise<{files: {name: string, size: number}[], omitted: string[]}>} 写出的文件与省略了什么
 */
export async function preparePack(job) {
	const { folder, directory, sessions, text, logs, note = "", attachments = false, product, version } = job;
	const limits = { ...defaultLimits, ...job.limits };
	const clean = createCleaner(job);
	const files = [];
	const omitted = [];
	await mkdir(folder, { recursive: true });
	const write = async (name, content) => {
		const path = join(folder, ...name.split("/"));
		await mkdir(join(path, ".."), { recursive: true });
		await writeFile(path, content, { flag: "wx" });
		files.push({ name, size: Buffer.byteLength(content) });
		return Buffer.byteLength(content);
	};
	const index = [];
	const sections = [];
	const findings = [];
	const attached = [];
	let total = 0;
	let attachedBytes = 0;
	const chosen = sessions.filter(({ relation }) => relation === chosenRelation).length;
	// 选得越多每条写得越短，说明文件不至于被截掉中间；完整的时间线由开发者命令展开。
	const turns = Math.max(5, Math.floor(limits.turns / Math.max(1, chosen)));

	for (const [position, { id, relation, title, owner }] of sessions.entries()) {
		const label = `${pad(position + 1)}-${relation}`;
		const main = relation === chosenRelation;
		const belongs = chosen > 1 && owner !== undefined && `${pad(owner + 1)}-${chosenRelation}`;
		let snapshot;
		try {
			snapshot = JSON.parse(await readFile(join(directory, `${id}.json`), "utf8"));
		} catch (error) {
			omitted.push(`${relation}「${clean(title)}」的记录读不出来（${error.code ?? "内容损坏"}）`);
			continue;
		}
		let images = 0;
		const pictures = [];
		const image = (part) => {
			const size = imageBytes(part.data);
			images++;
			const type = String(part.mimeType ?? "image");
			if (!attachments || attachedBytes + size > limits.attachments)
				return `〔图片，${type}，${sizeText(size)}，没有带上〕`;
			attachedBytes += size;
			const name = `附件/${label}-图片${images}.${/^image\/(png|jpeg|webp|gif)$/.exec(type)?.[1] ?? "bin"}`;
			pictures.push([name, part.data]);
			return `〔图片，${type}，${sizeText(size)}，见 ${name}〕`;
		};
		let cleaned = cleanSnapshot(snapshot, { clean, limit: limits.textSteps[0], attachments, image });
		let content = JSON.stringify(cleaned, null, "\t");
		// 时间线按最完整的一份写，对话原文超过上限时再逐级缩短。
		const trace = cleanLines(await readText(join(directory, "trace", `${id}.jsonl`)).catch(() => ""), clean);
		const timeline = sessionTimeline({ snapshot: cleaned, trace, recent: main ? turns : 5 });
		for (const limit of limits.textSteps.slice(1)) {
			if (Buffer.byteLength(content) <= limits.session) break;
			cleaned = shorten(cleaned, limit);
			content = JSON.stringify(cleaned, null, "\t");
			omitted.push(`${label} 的记录很大，超过 ${limit} 字的段落只留了头尾`);
		}
		while (Buffer.byteLength(content) > limits.session && cleaned.messages.length > 1) {
			const { snapshot: rest, dropped } = dropOldest(cleaned);
			cleaned = rest;
			content = JSON.stringify(cleaned, null, "\t");
			omitted.push(`${label} 的记录仍然太大，去掉了最早的 ${dropped} 条消息`);
		}
		if (position && total + Buffer.byteLength(content) > limits.sessions) {
			omitted.push(`${label}「${clean(title)}」：全部对话超过 ${sizeText(limits.sessions)}，没有带上`);
			continue;
		}
		total += await write(`对话/${label}.json`, content);
		if (trace) await write(`对话/${label}.调用.jsonl`, trace);
		for (const [name, data] of pictures) await write(name, Buffer.from(data, "base64"));
		index.push({
			id,
			relation,
			title: clean(title),
			file: `对话/${label}.json`,
			...(belongs && { owner: belongs }),
			...(trace && { calls: `对话/${label}.调用.jsonl` }),
		});
		for (const finding of timeline.findings) findings.push({ label: main && chosen === 1 ? "" : label, ...finding });
		sections.push(
			"",
			`## 时间线：${main && chosen === 1 ? clean(title) : `${main ? label : relation}「${clean(title)}」`}${belongs ? `（属于 ${belongs}）` : ""}`,
			"",
			`共 ${timeline.turns} 轮，原始记录见 对话/${label}.json`,
			...timeline.lines,
		);

		for (const ref of attachmentsOf(snapshot)) {
			const name = clean(ref.name);
			if (!ref.id.startsWith("asset:")) {
				attached.push(`- ${name}：工作区里的文件，没有带上`);
				continue;
			}
			try {
				const path = await storedFile(directory, id, ref);
				const { size } = await stat(path);
				if (!attachments) attached.push(`- ${name}（${sizeText(size)}）：没有勾选，没有带上`);
				else if (attachedBytes + size > limits.attachments) {
					attached.push(`- ${name}（${sizeText(size)}）：附件超过 ${sizeText(limits.attachments)}，没有带上`);
					omitted.push(`附件 ${name}`);
				} else {
					attachedBytes += size;
					const target = `附件/${label}-${pad(attached.length + 1)}-${fileName(name)}`;
					await mkdir(join(folder, "附件"), { recursive: true });
					await copyFile(path, join(folder, ...target.split("/")));
					files.push({ name: target, size });
					attached.push(`- ${name}（${sizeText(size)}）：${target}`);
				}
			} catch {
				attached.push(`- ${name}：副本已经不在了`);
			}
		}
	}

	const related = new Set(sessions.map(({ id }) => id));
	const own = [];
	let logged = 0;
	// 从新到旧装，超过上限时略去旧的。
	for (const path of [...logs].reverse()) {
		const content = cleanLines(await readText(path).catch(() => ""), clean);
		if (!content) continue;
		if (logged + Buffer.byteLength(content) > limits.logs) {
			omitted.push(`日志 ${basename(path)}`);
			continue;
		}
		logged += await write(`日志/${basename(path)}`, content);
		own.unshift(...content.split("\n").filter((line) => [...related].some((id) => line.includes(id))));
	}
	if (own.length) await write("日志/所选对话.log", `${own.join("\n")}\n`);
	await write("诊断信息.txt", `${clean(text)}\n`);
	await write(
		"清单.json",
		`${JSON.stringify({ format: packFormat, product, version, createdAt: new Date().toISOString(), note: clean(note), sessions: index, omitted }, null, "\t")}\n`,
	);
	const offset = -new Date().getTimezoneOffset() / 60;
	const readme = [
		"# 诊断说明",
		"",
		`${product} ${version} 导出，${localTime(Date.now())}（UTC${offset < 0 ? "" : "+"}${offset}）。`,
		...(sessions.length
			? [
					"",
					"这份包里有用户和 AI 的对话、读过的文件内容与命令输出。密钥与主目录已经去掉，姓名和业务内容没有打码，请不要转发给无关的人。",
				]
			: []),
		"",
		"## 问题描述",
		"",
		note.trim() ? clean(note.trim()) : "（没有填写）",
		"",
		"## 可疑处",
		"",
		...(findings.length
			? findings.map(({ label, turn, text }) => `- ${label ? `${label} ` : ""}第 ${turn} 轮：${text}`)
			: [sessions.length ? "没有自动发现明显的异常。" : "没有选择对话。"]),
		...(attached.length ? ["", "## 附件", "", ...attached] : []),
		"",
		"## 省略了什么",
		"",
		...(omitted.length ? omitted.map((line) => `- ${line}`) : ["没有省略。"]),
		"",
		"## 应用与配置",
		"",
		"```text",
		clean(text),
		"```",
		...sections,
	].join("\n");
	await write("说明.md", `${clip(readme, limits.readme)}\n`);
	return { files: files.sort((left, right) => left.name.localeCompare(right.name, "zh")), omitted };
}

const pad = (value) => String(value).padStart(2, "0");

/** 文件夹里的全部文件，路径用正斜杠。@param {string} folder 文件夹 @param {string} [prefix] 上级 @returns {Promise<string[]>} 相对路径 */
async function listed(folder, prefix = "") {
	const found = [];
	for (const entry of await readdir(join(folder, prefix), { withFileTypes: true })) {
		const name = prefix ? `${prefix}/${entry.name}` : entry.name;
		if (entry.isDirectory()) found.push(...(await listed(folder, name)));
		else if (entry.isFile()) found.push(name);
	}
	return found;
}

/**
 * 把准备好的文件夹压成 zip。文件夹里此刻有什么就压什么：用户看过之后删掉的文件不会出现。
 * @param {{folder: string, target: string, temporary: string}} job 文件夹、目标路径与同目录的临时文件（中途被停下时由主进程删）
 * @returns {Promise<{size: number}>} 压缩包大小
 */
export async function zipPack({ folder, target, temporary }) {
	const names = await listed(folder);
	if (!names.length) throw new Error("诊断包里没有文件了，请重新准备。");
	const zip = new JSZip();
	for (const name of names) zip.file(name, await readFile(join(folder, ...name.split("/"))));
	try {
		await pipeline(
			zip.generateNodeStream({ streamFiles: true, compression: "DEFLATE", compressionOptions: { level: 6 } }),
			createWriteStream(temporary, { flags: "wx", mode: 0o600 }),
		);
		await replaceFile(temporary, target);
	} catch (error) {
		await rm(temporary, { force: true });
		throw error;
	}
	return { size: (await stat(target)).size };
}
