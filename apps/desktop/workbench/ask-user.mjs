const idPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/;
const questionLimit = 4;
const optionLimit = 6;
const questionLength = 360;
const optionLength = 120;
// 与提问卡输入框的 maxlength 一致（ui/ask-user.js）。
const answerLength = 4000;

function questionText(value, limit) {
	if (typeof value !== "string" || !value.trim() || value.length > limit) throw new Error("提问文字为空或超出长度。");
	return value.trim();
}

function checkedQuestions(items) {
	if (!Array.isArray(items) || !items.length || items.length > questionLimit)
		throw new Error("一次可提出 1 至 4 个问题。");
	return Array.from(items, (item) => {
		if (
			!Array.isArray(item?.options) ||
			item.options.length < 2 ||
			item.options.length > optionLimit ||
			(item.multiple !== undefined && typeof item.multiple !== "boolean")
		)
			throw new Error("每个问题应提供 2 至 6 个选项，并明确是否允许多选。");
		const options = Array.from(item.options, (value) => questionText(value, optionLength));
		if (new Set(options).size !== options.length) throw new Error("同一个问题的选项不能重复。");
		return {
			question: questionText(item.question, questionLength),
			options,
			multiple: item.multiple === true,
			// 宿主自己问的「启用或不启用」只认选项，写了字也没有人读，提问卡不给输入框。
			...(item.choicesOnly === true && { choicesOnly: true }),
		};
	});
}

/**
 * 核对用户的回答并换成给模型的结果。
 * @param {object[]} questions checkedQuestions 核对过的题目
 * @param {null | {selected: number[], text?: string}[]} selection 逐题的选项索引与自己写的字，null 为跳过
 * @returns {object} 工具结果；没选选项时 text 是用户自己的回答，选了时是对所选项的备注
 */
function questionResult(questions, selection) {
	if (selection === null) return { status: "skipped" };
	if (!Array.isArray(selection) || selection.length !== questions.length)
		throw new Error("请回答每个问题，或跳过本次提问。");
	const answers = questions.map(({ question, options, multiple, choicesOnly }, index) => {
		const { selected: values, text: written = "" } = selection[index] ?? {};
		if (typeof written !== "string" || written.length > answerLength || (choicesOnly && written))
			throw new Error("自己写的回答无效或超出长度。");
		const text = written.trim();
		if (
			!Array.isArray(values) ||
			(!values.length && !text) ||
			values.length > (multiple ? options.length : 1) ||
			new Set(values).size !== values.length
		)
			throw new Error("请为每个问题选择有效选项，或写下自己的回答。");
		return {
			question,
			selected: Array.from(values, (value) => {
				if (!Number.isSafeInteger(value) || value < 0 || value >= options.length) throw new Error("提问包含无效选项。");
				return options[value];
			}),
			...(text && { text }),
		};
	});
	return { status: "answered", answers };
}

/** 创建可在真实 pi 工具循环中等待用户选择的提问工具。
 * @param {Function} ask 向桌面宿主请求逐题的选项索引与自己写的字，取消时返回 undefined
 * @returns {object} pi 工具声明和执行器
 */
export function createQuestionTool(ask) {
	return {
		name: "ask_user_question",
		label: "向用户提问",
		description:
			"任务确实需要用户作决定时，在当前对话里请用户选择。每题给可直接理解的简洁选项，用户可跳过。每题自带输入框，不要列「其他」。结果的 text 是用户写的：没选选项时是回答，选了时是备注。不要索取密码或密钥；回答不构成工作区写入审批。",
		executionMode: "sequential",
		parameters: {
			type: "object",
			required: ["questions"],
			properties: {
				questions: {
					type: "array",
					minItems: 1,
					maxItems: questionLimit,
					items: {
						type: "object",
						required: ["question", "options"],
						properties: {
							question: { type: "string", minLength: 1, maxLength: questionLength },
							options: {
								type: "array",
								minItems: 2,
								maxItems: optionLimit,
								items: { type: "string", minLength: 1, maxLength: optionLength },
							},
							multiple: { type: "boolean" },
						},
						additionalProperties: false,
					},
				},
			},
			additionalProperties: false,
		},
		async execute(_id, args, signal) {
			signal?.throwIfAborted();
			const questions = checkedQuestions(args?.questions);
			const selection = await ask(questions, signal);
			signal?.throwIfAborted();
			if (selection === undefined) throw new Error("提问已结束，未收到用户选择。");
			const result = questionResult(questions, selection);
			return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
		},
	};
}

/** 主进程的临时提问登记处，仅向当前会话发布题目，并在裁定时重新校验运行归属。
 * @param {object} options 当前会话、运行及状态变更回调；owner 把提问的会话换成它显示所在的界面（群聊成员换成群），缺省为本身
 * @returns {object} 收取、读取、回答和清理本次运行的提问
 */
export function createQuestionBroker({ selected, isCurrent, changed, notify, owner = (session) => session }) {
	const entries = new Map();
	return {
		request({ id, session, requestId, runId, questions }, signal) {
			if (
				signal.aborted ||
				![id, session, requestId, runId].every((value) => typeof value === "string" && idPattern.test(value)) ||
				entries.has(id) ||
				!isCurrent({ session, requestId, runId }) ||
				Array.from(entries.values()).some(({ prompt }) => prompt.session === session)
			)
				return;
			const prompt = { id, session, requestId, runId, questions: checkedQuestions(questions) };
			return new Promise((resolve) => {
				const finish = (selection) => {
					if (!entries.delete(id)) return;
					signal.removeEventListener("abort", abort);
					resolve(selection);
					changed();
				};
				const abort = () => finish();
				entries.set(id, { prompt, finish });
				signal.addEventListener("abort", abort, { once: true });
				changed();
				notify(session, prompt);
			});
		},
		current() {
			return Array.from(entries.values()).find(({ prompt }) => owner(prompt.session) === selected())?.prompt;
		},
		sessions() {
			return new Set(Array.from(entries.values(), ({ prompt }) => prompt.session));
		},
		/** 某个界面（会话或群）正在等的提问。@param {string} target 会话或群 @returns {object | undefined} 提问 */
		waiting(target) {
			return Array.from(entries.values()).find(({ prompt }) => owner(prompt.session) === target)?.prompt;
		},
		/**
		 * 回答一次提问。
		 * @param {string} id 提问编号 @param {unknown} selection 逐题的选择，null 为跳过
		 * @param {{anywhere?: boolean}} [options] anywhere 为不要求停在那个会话（扩展代用户回答），界面上点的只认当前会话
		 * @returns {boolean} 有没有生效
		 */
		answer(id, selection, { anywhere = false } = {}) {
			const entry = entries.get(id);
			if (!entry || (!anywhere && owner(entry.prompt.session) !== selected())) return false;
			if (!isCurrent(entry.prompt)) {
				entry.finish();
				return false;
			}
			questionResult(entry.prompt.questions, selection);
			entry.finish(selection);
			return true;
		},
		dismiss(matches = () => true) {
			for (const { prompt, finish } of entries.values()) if (matches(prompt)) finish();
		},
	};
}
