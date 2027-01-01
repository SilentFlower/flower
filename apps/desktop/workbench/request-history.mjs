import { join } from "node:path";
import { readJson, writeJson } from "./storage.mjs";

const attachmentHint = "\n\n已选择的工作区相对路径：";
// 「本次用到的记忆」每次请求最多列 10 条偏好或笔记、5 个读过的会话。
const usedEntryLimit = 10;
const usedConversationLimit = 5;

/** 为共享核心提供桌面会话存储，并在同一份快照中保留每条请求的展示信息。
 * @param directory 当前本机工作台的记录目录
 * @returns 会话存储、请求提交及历史展示入口
 */
export function createRequestHistory(directory) {
	const saved = new Map();
	const pending = new Map();
	const submissionTails = new Map();

	function display(sessionId, record) {
		const message = saved.get(sessionId)?.messages[record.requestId];
		// 旧版记录没有附件来源字段。原样显示才能保留用户亲自输入的同形文字。
		return typeof message?.input === "string"
			? {
					...record,
					input: message.input,
					file: message.file,
					...(message.skill?.id && { skill: message.skill.id }),
					...(message.agent && { agent: message.agent }),
					...(message.plan === true && { plan: true }),
					...(message.approve && { approve: message.approve }),
					...(message.goal && { goal: message.goal }),
					...(message.follow === true && { follow: true }),
					...(message.memoryUsed && { memoryUsed: message.memoryUsed }),
					...(message.delegated && { delegated: message.delegated }),
					...(message.spoken && { spoken: message.spoken }),
				}
			: record;
	}

	/**
	 * 让一次写入带上它的桌面原话：同一会话依次进行，写入期间落盘的那条新请求就是它。
	 * @param {string} sessionId 会话 @param {object} stored 存进桌面原话的内容 @param {() => Promise<object>} write 写入，返回请求记录
	 * @returns {Promise<object>} 带原话的请求记录
	 */
	async function linked(sessionId, stored, write) {
		const previous = submissionTails.get(sessionId) ?? Promise.resolve();
		const submitted = previous.then(async () => {
			pending.set(sessionId, stored);
			try {
				return display(sessionId, await write());
			} finally {
				pending.delete(sessionId);
			}
		});
		const tail = submitted.catch(() => {});
		submissionTails.set(sessionId, tail);
		try {
			return await submitted;
		} finally {
			if (submissionTails.get(sessionId) === tail) submissionTails.delete(sessionId);
		}
	}

	return {
		store: {
			async load({ sessionId }) {
				const stored = await readJson(join(directory, `${sessionId}.json`));
				if (!stored) return undefined;
				const { desktopMessages, ...snapshot } = stored;
				saved.set(sessionId, { count: snapshot.requests.length, messages: desktopMessages ?? {} });
				return snapshot;
			},
			async save({ sessionId }, snapshot) {
				const before = saved.get(sessionId) ?? { count: 0, messages: {} };
				const count = snapshot.requests.length;
				let { messages } = before;
				// 子会话的请求由运行时按派发或续跑追加，没有桌面原话可关联。
				if (count === before.count - 1 && !snapshot.parent) {
					// 「重新回答」移除最后一轮时请求数减一，只删去被移除请求的原话。
					const kept = new Set(snapshot.requests.map(({ requestId }) => requestId));
					messages = Object.fromEntries(Object.entries(messages).filter(([requestId]) => kept.has(requestId)));
				} else if (count !== before.count && !snapshot.parent) {
					const message = pending.get(sessionId);
					const request = snapshot.requests.at(-1);
					// 核心只追加请求或移除最后一轮。当前提交串行到入队落盘，状态更新和恢复沿用已保存的请求数。
					// 补记的一轮一写进来就是成功的，只有带通话标记的原话才认。
					const expected = message?.reply ? "succeeded" : "queued";
					if (!message || count !== before.count + 1 || request.status !== expected)
						throw new Error("无法关联桌面请求与原始输入");
					const { reply: _reply, ...original } = message;
					messages = { ...messages, [request.requestId]: original };
				}
				await writeJson(join(directory, `${sessionId}.json`), { ...snapshot, desktopMessages: messages });
				saved.set(sessionId, { count, messages });
			},
		},
		submit(sessionId, message, enqueue) {
			// note 只拼进交给运行时的提示（如批准时的计划全文），不存进桌面原话。
			const { note, ...stored } = message;
			const { input, file } = stored;
			const prompt = input.trim() + (file ? attachmentHint + JSON.stringify(file) : "") + (note ? `\n\n${note}` : "");
			return linked(sessionId, stored, () => enqueue(prompt));
		},
		/**
		 * 补记一轮已经完成的问答（语音通话里直接答完的），原话带通话标记。排过队的一并记下排队编号，供 recorded 核对。
		 * @param {string} sessionId 会话 @param {{input: string, spoken: {call: string, said: string}, item?: string}} message 用户的话、通话标记与排队编号
		 * @param {() => Promise<object>} append 写进运行时，返回请求记录 @returns {Promise<object>} 带原话的请求记录
		 */
		append(sessionId, message, append) {
			return linked(sessionId, { ...message, reply: true }, append);
		},
		/**
		 * 排队的补记是不是已经写进会话了：写完还没来得及回话工作进程就退出的，重来时不能再写一遍。
		 * @param {string} sessionId 会话，要先读进来 @param {string} item 排队编号 @returns {string | undefined} 它成了哪一轮
		 */
		recorded(sessionId, item) {
			return Object.entries(saved.get(sessionId)?.messages ?? {}).find(([, message]) => message.item === item)?.[0];
		},
		display,
		/**
		 * 获取此次请求入队时保存的技能选择，仅供工作进程复核。
		 * @param {string} sessionId 当前会话
		 * @param {string} requestId 本次请求
		 * @returns {{id: string, token: string} | undefined} 技能选择和安装令牌
		 */
		selectedSkill(sessionId, requestId) {
			return saved.get(sessionId)?.messages[requestId]?.skill;
		},
		/**
		 * 此次请求是否为计划消息（计划模式下发出，只读调研并提交计划）。
		 * @param {string} sessionId 当前会话
		 * @param {string} requestId 本次请求
		 * @returns {boolean} 是否为计划消息
		 */
		planned(sessionId, requestId) {
			return saved.get(sessionId)?.messages[requestId]?.plan === true;
		},
		/**
		 * 把「本次用到的记忆」并入此次请求的展示信息：条目按编号、会话按 ID 去重并限量，随这次请求的下一次存盘落盘。
		 * 直接改已保存的那条原话记录：存盘进行中替换整张表会被存盘结束时的旧表覆盖。
		 * @param {string} sessionId 当前会话
		 * @param {string} requestId 本次请求
		 * @param {{entries?: {entry: string, text: string, auto?: true}[], conversations?: {conversation: string, title: string}[]}} used 用到的条目与读过的会话
		 */
		noteMemoryUsed(sessionId, requestId, { entries = [], conversations = [] }) {
			const message = saved.get(sessionId)?.messages[requestId];
			if (!message) return;
			const old = message.memoryUsed ?? { entries: [], conversations: [] };
			const unique = (list, key) =>
				list.filter((item, index) => list.findIndex((other) => other[key] === item[key]) === index);
			message.memoryUsed = {
				entries: unique([...old.entries, ...entries], "entry").slice(0, usedEntryLimit),
				conversations: unique([...old.conversations, ...conversations], "conversation").slice(0, usedConversationLimit),
			};
		},
		/**
		 * 此次请求里用户亲口输入的原话。目标续轮与批准计划的原话由程序合成，不算用户说的，返回空；
		 * 群聊成员的原文拼了别人的发言，只取其中用户亲口说的部分；往来记录交来的事是发起方写的，返回空；
		 * 通话里交来的任务说明是通话模型整理的，只取用户这次通话里说过的话。
		 * @param {string} sessionId 当前会话
		 * @param {string} requestId 本次请求
		 * @returns {string | undefined} 原话
		 */
		spokenInput(sessionId, requestId) {
			const message = saved.get(sessionId)?.messages[requestId];
			if (message?.group) return typeof message.group.spoken === "string" ? message.group.spoken : undefined;
			if (message?.spoken) return message.spoken.said || undefined;
			if (message?.delegated) return undefined;
			if (typeof message?.input !== "string" || message.approve || message.goal?.continued || message.follow)
				return undefined;
			return message.input;
		},
	};
}

/**
 * 推导最近一次压缩（自动或手动）在时间线中的位置：检查点之后第一条成功请求之前；全部已归纳时在最后一条成功请求之后。
 * @param {object} snapshot 会话快照
 * @returns {{before?: string, after?: string, trigger?: "auto" | "manual"} | undefined} 分隔所在的请求与压缩方式，无法确定时为空
 */
export function compactionMark(snapshot) {
	const through = snapshot.contextCheckpoint?.through;
	if (!Number.isSafeInteger(through) || through < 1) return;
	// 早期记录没有 userMessageIndex，按消息上的 flowerRequestId 找回位置。
	const tagged = new Map(
		snapshot.messages.flatMap((message, index) => (message.flowerRequestId ? [[message.flowerRequestId, index]] : [])),
	);
	const trigger = snapshot.contextCheckpoint.trigger;
	const succeeded = snapshot.requests.filter(({ status }) => status === "succeeded");
	for (const record of succeeded) {
		const index = record.userMessageIndex ?? tagged.get(record.requestId);
		// 位置字段与检查点同时引入，缺位置的只会是会话开头的旧轮次，跳过后按后续轮次定位。
		if (index === undefined) continue;
		if (index >= through) return { before: record.requestId, trigger };
	}
	const last = succeeded.at(-1);
	return last && { after: last.requestId, trigger };
}
