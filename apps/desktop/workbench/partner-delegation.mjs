/**
 * 伙伴之间当场委派：worker 侧的「交给伙伴」工具、被委派一方的【委派】提示段与 register 帧字段的核对，
 * 以及 Main 交回回复时的截断。往来记录（不进侧栏的隐藏会话）由 Main 建立与提交，工具经 host call 等对方做完。
 */
import { permissionModes } from "./permissions.mjs";

export const delegateToolName = "ask_partner";
/** 发起方一轮最多交出的次数、交代的事与交回的回复的长度上限。 */
export const delegationLimits = Object.freeze({ perTurn: 5, task: 16000, reply: 16000 });
const modeNames = { read: "只读", auto: "自动编辑", full: "完全访问" };
const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
// 与伙伴目录一致：名字最多 20 字、简介最多 80 字，名单最多 30 位。
const nameLimit = 20;
const introLimit = 80;
const rosterLimit = 30;

/**
 * 被委派一方的系统提示段。同一条往来里发起者不变，原文不变，不破坏提示缓存。
 * @param {string} by 发起者的名字：伙伴名字或 Flower
 * @returns {string} 提示段
 */
export function delegatedPrompt(by) {
	return `【委派】这条对话里的消息是「${by}」在与用户的对话中交给你的事，不是用户直接发的。你的最后一条回复会原样交回给「${by}」，由它接着处理：直接把事做完，结论、依据（文件、行号）和未完成项写清楚。不要再交给别的伙伴；你无法向用户提问，缺少信息或需要用户决定的写在回复里。`;
}

/**
 * 核对 register 帧里发起方可以交给的伙伴名单；格式不对的项丢掉，名字重复的只留第一个。
 * @param {unknown} value 帧中的 delegates
 * @returns {{name: string, intro: string, writeMode: string}[]} 名单，没有时为空数组
 */
export function delegatesFrom(value) {
	if (!Array.isArray(value)) return [];
	const roster = [];
	for (const item of value.slice(0, rosterLimit)) {
		const name = typeof item?.name === "string" ? item.name : "";
		if (!name || [...name].length > nameLimit || roster.some((entry) => entry.name === name)) continue;
		if (!permissionModes.includes(item.writeMode)) continue;
		const intro = typeof item.intro === "string" ? Array.from(item.intro).slice(0, introLimit).join("") : "";
		roster.push({ name, intro, writeMode: item.writeMode });
	}
	return roster;
}

/**
 * 核对 register 帧里往来记录的发起者：发起者名字、发起会话与发起请求，写入账本与用量按它们归到发起方这一轮。
 * @param {unknown} value 帧中的 delegated
 * @returns {{by: string, session: string, requestId: string} | undefined} 不是往来记录或格式不对时为空
 */
export function delegatedFrom(value) {
	const by = typeof value?.by === "string" ? value.by : "";
	if (!by || [...by].length > nameLimit || !uuid.test(value.session) || !uuid.test(value.requestId)) return undefined;
	return { by, session: value.session, requestId: value.requestId };
}

/**
 * 校验模型给出的参数：伙伴须在名单里，交代的事去首尾空白后不能为空、不超过上限。
 * @param {unknown} args 模型给出的参数 { partner, task }
 * @param {{name: string}[]} roster 名单
 * @returns {{partner: string, task: string}} 伙伴名字与交代的事
 */
export function checkedDelegation(args, roster) {
	const partner = typeof args?.partner === "string" ? args.partner.trim() : "";
	if (!roster.some(({ name }) => name === partner))
		throw new Error(`没有可以交给的伙伴「${partner}」。可以交给：${roster.map(({ name }) => name).join("、")}。`);
	const task = typeof args?.task === "string" ? args.task.trim() : "";
	if (!task || task.length > delegationLimits.task)
		throw new Error(`交代的事不能为空，最多 ${delegationLimits.task} 字符。`);
	return { partner, task };
}

/**
 * 交回发起方的回复：超过上限时截断，并说明完整内容在往来记录里。
 * @param {string} text 对方这次的最后一条回复
 * @returns {string} 交回的正文
 */
export function delegationReply(text) {
	if (text.length <= delegationLimits.reply) return text;
	return `${text.slice(0, delegationLimits.reply)}\n\n（回复超过 ${delegationLimits.reply} 字符，后面的部分没有带回，完整内容在往来记录里。）`;
}

/**
 * 创建「交给伙伴」工具。名单写进说明与参数枚举，名单变化时工具定义随之变化；没有名单时不应调用。
 * @param {{name: string, intro: string, writeMode: string}[]} roster 可以交给的伙伴
 * @param {(fields: {toolCallId: string, partner: string, task: string}, signal?: AbortSignal) => Promise<{name: string, reply: string}>} call
 *   交给 Main：建立或续用往来记录、提交并等对方做完
 * @returns {object[]} pi 工具声明和执行器
 */
export function createDelegationTool(roster, call) {
	const lines = roster.map(
		({ name, intro, writeMode }) => `- ${name}（${modeNames[writeMode]}）${intro ? `：${intro}` : ""}`,
	);
	return [
		{
			name: delegateToolName,
			label: "交给伙伴",
			description: [
				"把一件事交给另一位伙伴：它在当前工作区用自己的身份、模型、笔记和权限把事做完，做完后返回它的回复，你再接着处理。可以交给：",
				...lines,
				`对方看不到当前对话，task 要写清背景、要求和交付物；同一位伙伴在本对话里记得之前交给它的事。用户点名让某位伙伴做，或这件事更适合某位伙伴时使用。每轮最多交 ${delegationLimits.perTurn} 次；对方做完才返回，期间它要审批的操作由用户批准。`,
			].join("\n"),
			parameters: {
				type: "object",
				required: ["partner", "task"],
				properties: {
					partner: { type: "string", enum: roster.map(({ name }) => name), description: "伙伴的名字" },
					task: {
						type: "string",
						minLength: 1,
						maxLength: delegationLimits.task,
						description: "交代的事：背景、要求和交付物",
					},
				},
				additionalProperties: false,
			},
			async execute(toolCallId, args, signal) {
				signal?.throwIfAborted();
				const fields = checkedDelegation(args, roster);
				const { name, reply } = await call({ toolCallId, ...fields }, signal);
				return { content: [{ type: "text", text: `「${name}」的回复：\n${reply}` }], details: {} };
			},
		},
	];
}
