/**
 * 计划模式：「提交计划」工具、计划卡状态推导与批准时交给模型的计划全文。
 * 计划卡不另存状态，全部由会话历史中的 submit_plan 调用与批准消息推导。
 */

export const planToolName = "submit_plan";
/** 批准消息在对话里显示的原话。 */
export const approvedInput = "已批准计划，开始执行";
/** 计划请求里不提供给模型的工具：写入、命令与报告产物。 */
export const planHiddenTools = Object.freeze([
	"edit_file",
	"write_file",
	"write_report",
	"run_command",
	"command_job",
	"prepare_python",
]);
/** 计划请求追加在系统提示末尾的说明。 */
export const planPrompt =
	"当前是计划模式：先只读调研，不修改文件、不运行命令。弄清任务后用 submit_plan 提交一份 Markdown 计划，写明目标、步骤、涉及的文件、风险与待确认点；提交后本轮结束，等用户审阅。用户只是提问、不需要改动时直接回答，不提交计划。可派调研或核对子代理，不能派执行子代理。";

const titleLength = 60;
const planLength = 20000;

/**
 * 校验计划参数。
 * @param {unknown} args 模型给出的参数
 * @returns {{title: string, plan: string}} 去掉首尾空白的标题与正文
 */
function checkedPlan(args) {
	const title = typeof args?.title === "string" ? args.title.trim() : "";
	const plan = typeof args?.plan === "string" ? args.plan.trim() : "";
	if (!title || [...title].length > titleLength) throw new Error(`计划标题不能为空，最多 ${titleLength} 字。`);
	if (!plan || plan.length > planLength) throw new Error(`计划正文不能为空，最多 ${planLength} 字符。`);
	return { title, plan };
}

/**
 * 创建「提交计划」工具。只有计划消息可以提交；提交后整批结果带 terminate，本轮随之结束，等用户审阅。
 * @param {() => boolean | Promise<boolean>} isPlanRun 当前请求是否为计划消息
 * @returns {object} pi 工具声明和执行器
 */
export function createPlanTool(isPlanRun) {
	return {
		name: planToolName,
		label: "提交计划",
		description:
			"计划模式下调研完成后提交 Markdown 计划，写明目标、步骤、涉及的文件、风险与待确认点。提交后本轮结束，由用户在对话里批准或提修改意见。",
		executionMode: "sequential",
		parameters: {
			type: "object",
			required: ["title", "plan"],
			properties: {
				title: { type: "string", minLength: 1, maxLength: titleLength, description: "计划标题，一句话概括要做的事" },
				plan: { type: "string", minLength: 1, maxLength: planLength, description: "Markdown 计划正文" },
			},
			additionalProperties: false,
		},
		async execute(_id, args, signal) {
			signal?.throwIfAborted();
			if (!(await isPlanRun())) throw new Error("只有计划模式下可以提交计划。");
			checkedPlan(args);
			return { content: [{ type: "text", text: "计划已提交，等待用户审阅。" }], details: {}, terminate: true };
		},
	};
}

/**
 * 取出一轮消息里的计划调用。参数不合法的调用（工具已报错）不算计划。
 * @param {object[]} messages 本轮的归档消息
 * @returns {{toolCallId: string, title: string, body: string}[]} 计划
 */
export function planCalls(messages) {
	const plans = [];
	for (const message of messages) {
		if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
		for (const part of message.content) {
			if (part.type !== "toolCall" || part.name !== planToolName) continue;
			try {
				const { title, plan } = checkedPlan(part.arguments);
				plans.push({ toolCallId: part.id, title, body: plan });
			} catch {
				// 参数不合法时工具已向模型报错，不出计划卡。
			}
		}
	}
	return plans;
}

/**
 * 由各轮的计划与批准标记推导计划卡状态：被批准消息指向的为 approved；
 * 其余只有全会话最新的一份为 pending，更早的为 superseded。
 * @param {{requestId: string, plans: object[], approve?: {toolCallId: string}}[]} turns 按时间顺序的各轮
 * @returns {Map<string, object[]>} 请求 ID → 带 state 的计划，只含有计划的轮次
 */
export function planStates(turns) {
	const approved = new Set(turns.flatMap(({ approve }) => (approve ? [approve.toolCallId] : [])));
	const latest = turns.flatMap(({ plans }) => plans).at(-1)?.toolCallId;
	const state = ({ toolCallId }) =>
		approved.has(toolCallId) ? "approved" : toolCallId === latest ? "pending" : "superseded";
	return new Map(
		turns
			.filter(({ plans }) => plans.length)
			.map(({ requestId, plans }) => [requestId, plans.map((plan) => ({ ...plan, state: state(plan) }))]),
	);
}

/**
 * 找到要批准的计划并核对仍可批准。
 * @param {object[]} turns 同 planStates
 * @param {string} requestId 计划所在请求
 * @param {string} toolCallId 提交计划的调用
 * @returns {{title: string, body: string}} 计划
 */
export function pendingPlan(turns, requestId, toolCallId) {
	const plan = planStates(turns)
		.get(requestId)
		?.find((item) => item.toolCallId === toolCallId);
	if (!plan) throw new Error("找不到这份计划。");
	if (plan.state === "approved") throw new Error("这份计划已批准。");
	if (plan.state === "superseded") throw new Error("这份计划已被新计划取代。");
	return { title: plan.title, body: plan.body };
}

/**
 * 批准消息交给模型的附加说明：带上计划全文，执行依据不依赖更早的工具调用，压缩后仍然完整。
 * @param {{title: string, body: string}} plan 已批准的计划
 * @returns {string} 附在原话之后的说明
 */
export function approvedNote({ title, body }) {
	return `按下面已批准的计划执行；与实际情况不符时先说明再调整。\n\n【已批准的计划】\n# ${title}\n\n${body}\n【计划结束】`;
}
