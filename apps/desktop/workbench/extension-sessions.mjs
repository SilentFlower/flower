/**
 * 受信扩展的 api.sessions：往指定会话派活、补记一问一答、读结果、停下一轮，读到正在等人的卡片并代用户裁决。
 * 给实时语音通话这类扩展用：不要求停在那个会话，不碰输入框与草稿附件，忙时按先后排队。这里只核对参数，做事的函数由主进程给。
 */
const idPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/;
const inputLimit = 16000;
const replyLimit = 64000;
const callLimit = 100;
const recentLimit = 10;

/** 会话、请求或卡片编号。@param {unknown} value 值 @param {string} what 是什么，写进错误说明 @returns {string} 编号 */
function idOf(value, what) {
	if (typeof value !== "string" || !idPattern.test(value)) throw new Error(`${what}编号无效`);
	return value;
}

/** 必填的文字。@param {unknown} value 值 @param {string} what 是什么 @param {number} limit 最多字数 @returns {string} 去掉首尾空白的文字 */
function textOf(value, what, limit) {
	const text = typeof value === "string" ? value.trim() : "";
	if (!text || text.length > limit) throw new Error(`${what}要是 1～${limit} 个字符的文字`);
	return text;
}

/**
 * 为一个扩展构造 api.sessions。
 * @param {object} host 主进程提供的能力
 * @param {() => string | undefined} host.current 当前会话
 * @param {(id: string) => Promise<object[]>} host.history 会话的历史行
 * @param {(id: string, text: string, spoken: {call: string, said: string}) => Promise<object>} host.send 派活
 * @param {(id: string, turn: object, spoken: {call: string, said: string}) => Promise<void>} host.record 补记
 * @param {(id: string, target: string) => Promise<boolean>} host.cancel 停下一轮或撤掉还在排队的一条
 * @param {(id: string) => Promise<object | undefined>} host.pending 正在等人的卡片
 * @param {(card: string, choice: "once" | "deny") => Promise<boolean>} host.decide 裁决审批
 * @param {(card: string, selection: unknown) => boolean} host.answer 回答提问
 * @param {(id: string, requestId: string, toolCallId: string) => Promise<object>} host.approvePlan 批准计划
 * @param {(row: object) => string} host.answerOf 一轮最后的答复
 * @param {() => void} alive 扩展已停止时抛错
 * @returns {object} api.sessions
 */
export function extensionSessions(host, alive) {
	const guarded =
		(fn) =>
		async (...args) => {
			alive();
			return fn(...args);
		};
	return Object.freeze({
		current() {
			alive();
			return host.current();
		},
		recent: guarded(async (id, limit = recentLimit) => {
			const count = Number.isSafeInteger(limit) ? Math.min(Math.max(limit, 1), recentLimit) : recentLimit;
			const rows = await host.history(idOf(id, "会话"));
			return rows
				.filter(({ status, input }) => status === "succeeded" && input?.trim())
				.slice(-count)
				.map((row) => ({ input: row.input, text: host.answerOf(row) }));
		}),
		send: guarded(async (id, text, { call, said = "" } = {}) => {
			if (typeof said !== "string") throw new Error("said 要是文字");
			const accepted = await host.send(idOf(id, "会话"), textOf(text, "任务说明", inputLimit), {
				call: textOf(call, "通话编号", callLimit),
				// 只留最后说的：判断网址与要求都看最近的话，整通电话的转写不必存进每一轮。
				said: said.trim().slice(-inputLimit),
			});
			return accepted.queued ? { queued: accepted.queued } : { requestId: accepted.requestId };
		}),
		record: guarded(async (id, { input, text, startedAt, endedAt, call } = {}) => {
			const question = textOf(input, "提问", inputLimit);
			if (![startedAt, endedAt].every((at) => Number.isSafeInteger(at) && at > 0) || endedAt < startedAt)
				throw new Error("起止时刻无效");
			await host.record(
				idOf(id, "会话"),
				{ input: question, reply: { text: textOf(text, "回答", replyLimit), startedAt, endedAt } },
				{ call: textOf(call, "通话编号", callLimit), said: question },
			);
		}),
		reply: guarded(async (id, requestId) => {
			idOf(requestId, "请求");
			const row = (await host.history(idOf(id, "会话"))).find((entry) => entry.requestId === requestId);
			return row && { status: row.status, text: host.answerOf(row), ...(row.failure && { failure: row.failure }) };
		}),
		cancel: guarded((id, target) => host.cancel(idOf(id, "会话"), idOf(target, "请求"))),
		pending: guarded((id) => host.pending(idOf(id, "会话"))),
		decide: guarded((card, choice) => {
			if (choice !== "once" && choice !== "deny") throw new Error("只能允许这一次或拒绝");
			return host.decide(idOf(card, "卡片"), choice);
		}),
		answer: guarded((card, selection) => host.answer(idOf(card, "卡片"), selection)),
		approvePlan: guarded(async (id, requestId, toolCallId) => {
			const accepted = await host.approvePlan(idOf(id, "会话"), idOf(requestId, "请求"), toolCallId);
			return accepted.queued ? { queued: accepted.queued } : { requestId: accepted.requestId };
		}),
	});
}
