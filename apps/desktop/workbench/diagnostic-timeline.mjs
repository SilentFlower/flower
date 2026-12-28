import { messageForRequest } from "./attachment-history.mjs";

// 把一条对话的快照与调用记录整理成按轮次的时间线，并挑出可疑处。导出诊断包与开发者命令共用，只有这一份判断。

const statuses = {
	queued: "排队中",
	running: "运行中",
	cancelling: "正在停止",
	succeeded: "成功",
	failed: "失败",
	denied: "被拒绝",
	cancelled: "用户停止",
	interrupted: "中断",
};
const modes = { read: "只读", auto: "自动编辑", full: "完全访问" };
const outcomes = {
	aborted: "被停止",
	refused: "企业策略拒绝",
	"context-limit": "上下文超出上限",
};
const purposes = { chat: "回复", summary: "压缩上下文", search: "代搜", review: "自动审核" };
const stallLimit = 30_000;
const firstLimit = 60_000;
const gapLimit = 120_000;

/** 说接下来要去做什么、却没有下文的句子：自己要去做、带动作，且不是已经做完、在问用户、给条件或教用户怎么做。 */
const verbs = "查|看|搜|找|读|跑|试|处理|整理|核对|检查|分析|确认|打开|运行|执行|修改|生成";
const intention = new RegExp(
	`(?:我(?:先|这就|马上|现在|接下来|再|来|去|会|将)|(?:接下来|下面)(?!的|是|[你您])|稍等)[^\\n]{0,60}(?:${verbs})|(?:let me|i['’]ll|i will|i am going to)[^\\n]{0,60}(?:check|look|search|read|run|find|fetch)`,
	"i",
);
const finished = new RegExp(`(?:${verbs})(?:过|了|完|好了|到(?!底))|已经|已完成`);
const conditional = /[?？]\s*$|如果|要是|是否|要不要|需要的话|告诉我|[你您](?:可以|能|先|再|需要)|if you|you can/i;

/** 说完要去做就停：看正文最后一句。@param {string} text 正文 @returns {boolean} 是不是 */
export function promisesMore(text) {
	const last = text
		.trim()
		.split(/(?<=[。！!\n])/)
		.map((part) => part.trim())
		.filter(Boolean)
		.at(-1);
	if (!last || last.length > 200 || conditional.test(last)) return false;
	// 「我先看了日志，接下来去查数据库」：前半句做完了，后半句还没有，从每个分句往后各看一次。
	const clauses = last.split(/(?<=[，,；;])/);
	return clauses.some((_, index) => {
		const rest = clauses.slice(index).join("");
		return intention.test(rest) && !finished.test(rest);
	});
}

/** 截到上限，留头尾并写明省略了多少。@param {string} text 原文 @param {number} limit 字数 @returns {string} 文字 */
export function clip(text, limit) {
	if (text.length <= limit) return text;
	const head = Math.ceil(limit * 0.75);
	const tail = limit - head;
	return `${text.slice(0, head)}\n〔省略 ${text.length - limit} 字〕\n${tail ? text.slice(-tail) : ""}`;
}

const pad = (value) => String(value).padStart(2, "0");
/** 本机时间。@param {number} at 毫秒 @returns {string} 如 2026-12-28 19:20:11 */
export function localTime(at) {
	const date = new Date(at);
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
const duration = (ms) =>
	ms < 60_000
		? `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} 秒`
		: `${Math.floor(ms / 60_000)} 分 ${Math.round((ms % 60_000) / 1000)} 秒`;
const textOf = (content) =>
	typeof content === "string"
		? content
		: (content ?? [])
				.map((part) => (part?.type === "text" ? part.text : part?.type === "image" ? (part.text ?? "〔图片〕") : ""))
				.join("\n");
/** 引用块：每行前加「> 」，原文里的标题与列表不会混进文档结构。@param {string} text 文字 @returns {string} 引用 */
const quote = (text) =>
	text
		.split("\n")
		.map((line) => `> ${line}`)
		.join("\n");

/**
 * 解析调用记录：每个请求当时的配置与各次模型调用。
 * @param {string} text sessions/trace/<会话>.jsonl 的内容 @returns {Map<string, {setup?: object, calls: object[]}>} 请求 ID → 记录
 */
export function parseTrace(text) {
	const found = new Map();
	let setup;
	for (const line of text.split("\n")) {
		let entry;
		try {
			entry = JSON.parse(line);
		} catch {
			// 写到一半断电的最后一行。
			continue;
		}
		if (entry.setup) setup = entry.setup;
		else if (typeof entry.request === "string") {
			if (!found.has(entry.request)) found.set(entry.request, { setup, calls: [] });
			found.get(entry.request).calls.push(entry);
		}
	}
	return found;
}

/** 一次模型调用没有顺利结束时的说明。@param {object} call 调用记录 @returns {string} 说明，顺利时为空 */
function callProblem(call) {
	const why = [call.kind, call.code, call.status && `HTTP ${call.status}`, call.message].filter(Boolean).join("，");
	const who = purposes[call.purpose] ?? call.purpose ?? "模型";
	if (call.c === "model-retry")
		return `${who}第 ${call.attempt} 次请求没成功（${why}），${duration(call.delayMs ?? 0)}后重试`;
	if (call.c === "model-failed") return `${who}请求失败（${why}）`;
	if (call.c === "model-stopped") return `${who}请求没有完成：${outcomes[call.outcome] ?? call.outcome}`;
	return "";
}

/**
 * 每轮的提问在消息里的位置。早期版本既没有位置也没有标记，沿用历史附件的定位规则；找不准的不给，免得把回答配给别的提问。
 * @param {object} snapshot 快照 @returns {Map<string, number>} 请求 ID → 消息下标，只含找得到的
 */
export function turnStarts(snapshot) {
	const { messages = [], requests = [] } = snapshot;
	const tagged = new Map(
		messages.flatMap((message, index) => (message?.flowerRequestId ? [[message.flowerRequestId, index]] : [])),
	);
	return new Map(
		requests.flatMap((record) => {
			const { requestId, userMessageIndex, status, messagesOmitted } = record;
			const known = userMessageIndex ?? tagged.get(requestId);
			if (known !== undefined) return [[requestId, known]];
			if (status !== "succeeded" || messagesOmitted) return [];
			const index = messages.indexOf(messageForRequest(snapshot, record));
			return index < 0 ? [] : [[requestId, index]];
		}),
	);
}

/** 每轮的消息：这一轮的提问之后、下一轮的提问之前。@param {object} snapshot 快照 @returns {(record: object) => object[]} 取消息 */
function messagesOf(snapshot) {
	const messages = snapshot.messages ?? [];
	const located = turnStarts(snapshot);
	const starts = [...located.values()].sort((a, b) => a - b);
	return ({ requestId }) => {
		const start = located.get(requestId);
		if (start === undefined) return [];
		return messages.slice(start + 1, starts.find((index) => index > start) ?? messages.length);
	};
}

/** 一轮里的可疑处。@param {object} record 请求 @param {object[]} messages 本轮消息 @param {object[]} calls 调用记录 @returns {string[]} 说明 */
function inspect(record, messages, calls) {
	const found = [];
	const failure = record.failure?.message;
	if (["failed", "interrupted", "denied"].includes(record.status))
		found.push(`${statuses[record.status]}${failure ? `：${failure}` : ""}`);
	const replies = messages.filter(({ role }) => role === "assistant");
	const last = replies.at(-1);
	const finalText = last ? textOf(last.content).trim() : (record.text ?? "").trim();
	if (record.status === "succeeded") {
		if (!finalText) found.push("成功结束，但最后一次回复没有正文");
		else if (last?.stopReason === "stop" && promisesMore(finalText))
			found.push(
				`模型说完接下来要做的事就停了：停止原因是正常结束（stop），没有发起工具。最后一句：${finalText.split("\n").at(-1).slice(-80)}`,
			);
	}
	if (replies.some(({ stopReason }) => stopReason === "length")) found.push("回复因为到了输出上限被截断（length）");
	const results = new Set(messages.filter(({ role }) => role === "toolResult").map(({ toolCallId }) => toolCallId));
	const missing = replies
		.flatMap(({ content }) => (Array.isArray(content) ? content : []))
		.filter((part) => part?.type === "toolCall" && !results.has(part.id));
	if (missing.length) found.push(`有工具调用没有结果：${missing.map(({ name }) => name).join("、")}`);
	const steps = record.steps ?? [];
	const broken = steps.filter(({ isError }) => isError);
	if (broken.length)
		found.push(
			`工具报错 ${broken.length} 次：${broken
				.slice(0, 5)
				.map(({ toolName, target }) => `${toolName}${target ? `（${target}）` : ""}`)
				.join("、")}`,
		);
	const open = steps.filter(({ endedAt }) => !endedAt);
	if (open.length && !["queued", "running", "cancelling"].includes(record.status))
		found.push(`工具没有等到结束：${open.map(({ toolName }) => toolName).join("、")}`);
	const retries = calls.filter(({ c }) => c === "model-retry").length;
	if (retries) found.push(`模型请求自动重试了 ${retries} 次`);
	for (const { stallMs, firstMs } of calls) {
		if (firstMs >= firstLimit) found.push(`等了 ${duration(firstMs)}才有第一个字`);
		if (stallMs >= stallLimit) found.push(`输出中途停顿 ${duration(stallMs)}`);
	}
	// 两步之间的空档：扣掉模型自己在回复的时间不容易算准，只报特别长的。
	const times = steps
		.flatMap(({ startedAt, endedAt }) => (endedAt ? [[startedAt, endedAt]] : []))
		.sort((a, b) => a[0] - b[0]);
	for (let index = 1; index < times.length; index++) {
		const gap = times[index][0] - times[index - 1][1];
		if (gap >= gapLimit) found.push(`第 ${index} 步与第 ${index + 1} 步之间隔了 ${duration(gap)}`);
	}
	return found;
}

/** 当时的配置一行。@param {object} [setup] 配置 @returns {string} 文字 */
function setupLine(setup) {
	if (!setup) return "当时的配置：没有记录";
	return `当时的配置：版本 ${setup.version}，${setup.service ?? "?"} / ${setup.model ?? "?"}（${setup.api ?? "?"}），思考 ${setup.effort}，权限 ${modes[setup.mode] ?? setup.mode ?? "?"}，工具 ${setup.tools?.length ?? 0} 个，技能 ${setup.skills?.length ?? 0} 个`;
}

/**
 * 整理一条对话。
 * @param {object} options 选项
 * @param {object} options.snapshot 对话快照 @param {string} [options.trace] 调用记录原文
 * @param {number} [options.recent] 只给最近几轮写细节（有可疑处的总是写），缺省全部
 * @param {{text: number, tool: number}} [options.limits] 正文与工具内容的截断字数
 * @returns {{lines: string[], findings: {turn: number, text: string}[], turns: number}} 时间线、可疑处与轮数
 */
export function sessionTimeline({ snapshot, trace = "", recent = Infinity, limits = { text: 4000, tool: 1500 } }) {
	const requests = snapshot.requests ?? [];
	const traced = parseTrace(trace);
	const take = messagesOf(snapshot);
	const lines = [];
	const findings = [];
	let shownSetup;
	for (const [index, record] of requests.entries()) {
		const turn = index + 1;
		const messages = take(record);
		const { setup, calls = [] } = traced.get(record.requestId) ?? {};
		const problems = inspect(record, messages, calls);
		for (const text of problems) findings.push({ turn, text });
		const input = snapshot.desktopMessages?.[record.requestId]?.input ?? record.input ?? "";
		const spent = record.startedAt && record.endedAt ? ` · 用时 ${duration(record.endedAt - record.startedAt)}` : "";
		const when = record.startedAt ? ` · ${localTime(record.startedAt)}` : "";
		const heading = `第 ${turn} 轮 · ${statuses[record.status] ?? record.status}${when}${spent}`;
		if (index < requests.length - recent && !problems.length) {
			lines.push(`- ${heading} · ${clip(input.replace(/\s+/g, " "), 60)}`);
			continue;
		}
		lines.push("", `### ${heading}`, "", `请求编号 ${record.requestId}`);
		const configured = setupLine(setup);
		lines.push(configured === shownSetup && setup ? "当时的配置：同上一轮" : configured);
		shownSetup = configured;
		for (const text of problems) lines.push("", `⚠ ${text}`);
		const files = record.attachments?.map(({ name }) => name) ?? [];
		lines.push("", `**提问**${files.length ? `（附件：${files.join("、")}）` : ""}`, "", quote(clip(input, limits.text)));
		lines.push(...body(record, messages, limits));
		const notes = calls.map((call) => [call, callProblem(call)]).filter(([, text]) => text);
		if (notes.length)
			lines.push("", "**模型请求的异常**", "", ...notes.map(([{ t }, text]) => `- ${localTime(Date.parse(t))} ${text}`));
	}
	return { lines, findings, turns: requests.length };
}

/** 一轮的经过：有消息按消息写；失败、停止的轮次运行时不存消息，按步骤与工具结果写。 */
function body(record, messages, limits) {
	const lines = [];
	const steps = new Map((record.steps ?? []).map((step) => [step.toolCallId, step]));
	const stepNote = (id) => {
		const step = steps.get(id);
		return step
			? `，${step.endedAt ? duration(step.endedAt - step.startedAt) : "没有结束"}${step.isError ? "，报错" : ""}`
			: "";
	};
	const result = (name, id, text, isError) =>
		lines.push(
			"",
			`← ${name} ${isError ? "报错" : "的结果"}${stepNote(id)}`,
			"",
			quote(clip(text || "（空）", limits.tool)),
		);
	if (!messages.length) {
		const why = record.messagesOmitted
			? "这一轮的完整消息因为记录太大没有带上"
			: record.status === "succeeded"
				? "这是早期版本的记录，缺少定位信息，对不上这一轮的完整消息"
				: "这一轮没有正常完成，应用没有保存模型的完整消息";
		if (record.status !== "queued") lines.push("", `（${why}，下面是步骤与已输出的文字；工具参数没有记录。）`);
		const results = new Map((record.toolResults ?? []).map((entry) => [entry.toolCallId, entry]));
		for (const { toolCallId, toolName, target } of record.steps ?? []) {
			lines.push("", `→ 工具 ${toolName}${target ? `（${target}）` : ""}`);
			const entry = results.get(toolCallId);
			if (entry) result(toolName, toolCallId, entry.text.join("\n"), entry.isError);
		}
		if (record.text) lines.push("", "**已输出的回复**", "", quote(clip(record.text, limits.text)));
		return lines;
	}
	if (record.messagesOmitted) lines.push("", "（这一轮前面的消息因为记录太大没有带上。）");
	for (const message of messages) {
		if (message.role === "assistant") {
			lines.push(
				"",
				`**模型**（${message.model ?? "?"}，停止原因 ${message.stopReason ?? "?"}${message.timestamp ? `，${localTime(message.timestamp)}` : ""}）`,
			);
			for (const part of Array.isArray(message.content) ? message.content : []) {
				if (part.type === "text" && part.text.trim()) lines.push("", quote(clip(part.text, limits.text)));
				else if (part.type === "thinking" && part.thinking?.trim())
					lines.push("", "思考：", "", quote(clip(part.thinking, limits.tool)));
				else if (part.type === "toolCall")
					lines.push("", `→ 工具 ${part.name}`, "", quote(clip(JSON.stringify(part.arguments ?? {}, null, 2), limits.tool)));
			}
		} else if (message.role === "toolResult")
			result(message.toolName, message.toolCallId, textOf(message.content), message.isError);
		else if (message.role === "user") lines.push("", "**插话**", "", quote(clip(textOf(message.content), limits.text)));
		else lines.push("", `**${message.role}**`, "", quote(clip(textOf(message.content), limits.tool)));
	}
	return lines;
}
