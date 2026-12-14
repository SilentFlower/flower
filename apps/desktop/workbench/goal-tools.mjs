/**
 * 目标模式：目标轮的系统提示段、「更新清单」与「更新目标」两个工具及其参数校验。
 * 目标状态由 Main 保存，工具调用经 host call 交给 Main，参数在两边各校验一次。
 */

export const todoToolName = "update_todos";
export const goalToolName = "update_goal";
/** 清单项的状态：待办、进行中、已完成。 */
export const todoStatuses = Object.freeze(["pending", "active", "done"]);
/** 计划卡转目标时，批准消息只带这一句：计划全文已在系统提示的目标里，不必在上下文中出现两次。 */
export const goalApprovedNote = "已批准的计划全文见系统提示中的目标，按它执行；与实际情况不符时先说明再调整。";

const todoLimit = 30;
const todoLength = 200;
const summaryLength = 2000;

/**
 * 目标轮追加在系统提示里的说明。同一目标期间原文不变，不破坏提示缓存；每轮的进度另附在消息里。
 * @param {string} objective 目标原文
 * @returns {string} 提示段
 */
export function goalPrompt(objective) {
	return `当前是目标模式，目标：\n${objective}\n\n一轮接一轮推进，不用等用户说继续。开始时和每完成一步用 update_todos 更新清单。标完成前逐项对照目标核对证据（改动的文件、运行的命令与结果、测试）；全部达成才用 update_goal 标 complete 并写出依据。缺权限、缺信息或需要用户决定而无法推进时，用 update_goal 标 blocked 并写明缺什么。不要为了结束而降低标准。`;
}

/**
 * 校验整份清单。
 * @param {unknown} args 模型给出的参数 { items }
 * @returns {{text: string, status: string}[]} 去掉首尾空白的清单
 */
export function checkedTodos(args) {
	const items = args?.items;
	if (!Array.isArray(items) || !items.length || items.length > todoLimit)
		throw new Error(`清单要有 1 到 ${todoLimit} 项。`);
	return items.map((item) => {
		const text = typeof item?.text === "string" ? item.text.trim() : "";
		if (!text || [...text].length > todoLength) throw new Error(`清单每项不能为空，最多 ${todoLength} 字。`);
		if (!todoStatuses.includes(item.status)) throw new Error("清单项的状态只能是 pending、active 或 done。");
		return { text, status: item.status };
	});
}

/**
 * 校验目标的结束标记：模型只能标完成或卡住，并必须写出依据。
 * @param {unknown} args 模型给出的参数 { status, summary }
 * @returns {{status: "complete" | "blocked", summary: string}} 去掉首尾空白的标记
 */
export function checkedFinish(args) {
	const status = args?.status;
	if (status !== "complete" && status !== "blocked") throw new Error("目标只能标为 complete 或 blocked。");
	const summary = typeof args?.summary === "string" ? args.summary.trim() : "";
	if (!summary || summary.length > summaryLength) throw new Error(`依据不能为空，最多 ${summaryLength} 字符。`);
	return { status, summary };
}

/**
 * 创建目标轮的两个工具。标完成或卡住后整批结果带 terminate，本轮随之结束，Main 不再续轮。
 * @param {(op: "todos" | "finish", fields: object, signal?: AbortSignal) => Promise<unknown>} call 交给 Main 处理
 * @returns {object[]} pi 工具声明和执行器
 */
export function createGoalTools(call) {
	return [
		{
			name: todoToolName,
			label: "更新清单",
			description:
				"目标模式下维护步骤清单：每次传整份清单，每项写状态 pending（待办）、active（进行中）或 done（已完成）。",
			executionMode: "sequential",
			parameters: {
				type: "object",
				required: ["items"],
				properties: {
					items: {
						type: "array",
						minItems: 1,
						maxItems: todoLimit,
						items: {
							type: "object",
							required: ["text", "status"],
							properties: {
								text: { type: "string", minLength: 1, maxLength: todoLength },
								status: { type: "string", enum: todoStatuses },
							},
							additionalProperties: false,
						},
					},
				},
				additionalProperties: false,
			},
			async execute(_id, args, signal) {
				signal?.throwIfAborted();
				const items = checkedTodos(args);
				await call("todos", { items }, signal);
				const done = items.filter(({ status }) => status === "done").length;
				return { content: [{ type: "text", text: `清单已更新（${done}/${items.length} 已完成）。` }], details: {} };
			},
		},
		{
			name: goalToolName,
			label: "更新目标",
			description:
				"目标模式下结束目标：对照证据确认全部达成时标 complete，无法推进时标 blocked；summary 写依据或缺什么。调用后本轮结束。",
			executionMode: "sequential",
			parameters: {
				type: "object",
				required: ["status", "summary"],
				properties: {
					status: { type: "string", enum: ["complete", "blocked"] },
					summary: { type: "string", minLength: 1, maxLength: summaryLength },
				},
				additionalProperties: false,
			},
			async execute(_id, args, signal) {
				signal?.throwIfAborted();
				const finish = checkedFinish(args);
				await call("finish", finish, signal);
				const text = finish.status === "complete" ? "目标已标记完成。" : "目标已标记卡住，等待用户处理。";
				return { content: [{ type: "text", text }], details: {}, terminate: true };
			},
		},
	];
}
