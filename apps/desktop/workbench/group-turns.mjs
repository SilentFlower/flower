/** 群聊的发言调度、提示拼接与回复切取；纯函数，Main 持有轮次状态并负责提交与落盘。 */

/** 每条用户消息（或一次「继续讨论」）最多几圈、几条伙伴发言。 */
export const roundLimits = Object.freeze({ circles: 3, messages: 10 });
/** 伙伴没有要补充时回复的约定文字。 */
export const noReply = "NO_REPLY";

const everyone = "所有人";
const messageLimit = 4000;
const totalLimit = 12000;
// 第一次被问（新建、新加入、清空记录后）时带最近几条群消息。
const recentLimit = 20;
const unique = (values) => [...new Set(values)];

/**
 * 找出文字里 @ 到的成员与「@所有人」。名字不分大小写、取最长匹配；紧跟在字母或数字后的 @（如邮箱）不算。
 * @param {string} text 消息正文
 * @param {{partner: string, name: string}[]} members 成员（伙伴 ID 与名字）
 * @returns {{all: boolean, partners: string[]}} 是否 @所有人，以及按出现顺序去重的伙伴 ID
 */
export function mentionsOf(text, members) {
	const named = [...members].sort((left, right) => right.name.length - left.name.length);
	const lower = String(text ?? "").toLocaleLowerCase();
	const partners = [];
	let all = false;
	for (let index = lower.indexOf("@"); index !== -1; index = lower.indexOf("@", index + 1)) {
		if (/[\p{L}\p{N}_]/u.test(lower[index - 1] ?? "")) continue;
		const rest = lower.slice(index + 1);
		if (rest.startsWith(everyone)) {
			all = true;
			continue;
		}
		const found = named.find(({ name }) => rest.startsWith(name.toLocaleLowerCase()));
		if (found) partners.push(found.partner);
	}
	return { all, partners: unique(partners) };
}

/**
 * 开始一轮：用户 @ 了某几位只排这几位，@所有人排全员，都没有时按成员顺序开放接话。
 * @param {{members: string[], mentions?: {all: boolean, partners: string[]}, continued?: boolean}} options
 *   成员顺序即发言顺序；continued 为「继续讨论」开的一轮
 * @returns {object} 轮次状态，交给 nextSpeaker / settle / stopRound
 */
export function createRound({ members, mentions, continued = false }) {
	const named = unique((mentions?.partners ?? []).filter((id) => members.includes(id)));
	const mode = mentions?.all ? "all" : named.length ? "mentioned" : "open";
	const order = mode === "mentioned" ? named : members;
	return {
		members: [...members],
		mode,
		continued,
		queue: order.map((partner) => ({ partner, reason: mode })),
		circle: 1,
		spoke: false,
		messages: 0,
		// 每位成员上次被问之后别人新发言的条数；开放接话的后几圈跳过没有新内容的成员，免得对着已看过的话再问一遍。
		news: new Map(members.map((id) => [id, 1])),
		current: undefined,
		end: undefined,
	};
}

/**
 * 取下一位发言的成员；本轮已结束时为空，结束原因写在 round.end（quiet 说完了、limit 到上限、stopped 已停止）。
 * @param {object} round createRound 返回的轮次
 * @returns {{partner: string, reason: "mentioned" | "all" | "relay" | "open", by?: string} | undefined} 下一位及被问的原因
 */
export function nextSpeaker(round) {
	while (!round.end) {
		const item = round.queue.shift();
		// 开放接话的后几圈轮到时才看有没有新内容：同一圈里前面的人发言后，排在后面的也要被问。
		if (item?.reason === "open" && round.circle > 1 && !round.news.get(item.partner)) continue;
		if (item) {
			round.news.set(item.partner, 0);
			round.current = item;
			return item;
		}
		// 点名与 @所有人只走一遍；开放接话一圈有人发言才再来一圈，最多 3 圈。
		if (round.mode !== "open" || !round.spoke) round.end = "quiet";
		else if (round.circle >= roundLimits.circles) round.end = "limit";
		else {
			round.circle++;
			round.spoke = false;
			round.queue = round.members.map((partner) => ({ partner, reason: "open" }));
		}
	}
	return undefined;
}

/**
 * 记下一位成员的结果：发言了就计数，并把它回复里 @ 到的其他成员排到下一位（接力）。
 * @param {object} round 轮次
 * @param {string} partner 刚说完的成员
 * @param {{spoke: boolean, mentions?: string[]}} result 是否发言（NO_REPLY、失败、停止都不算）与回复里 @ 到的成员
 * @returns {void}
 */
export function settle(round, partner, { spoke, mentions = [] }) {
	round.current = undefined;
	if (!spoke || round.end) return;
	round.messages++;
	round.spoke = true;
	for (const id of round.members) if (id !== partner) round.news.set(id, (round.news.get(id) ?? 0) + 1);
	const relay = unique(mentions.filter((id) => id !== partner && round.members.includes(id)));
	round.queue = [
		...relay.map((id) => ({ partner: id, reason: "relay", by: partner })),
		...round.queue.filter((item) => !relay.includes(item.partner)),
	];
	if (round.messages >= roundLimits.messages) round.end = "limit";
}

/**
 * 停止本轮：剩下的不再发言。
 * @param {object} round 轮次
 * @returns {void}
 */
export function stopRound(round) {
	round.queue = [];
	round.current = undefined;
	round.end = "stopped";
}

/**
 * 取某位成员上次被问之后的群消息：用户消息与其他成员说完的发言，不含它自己的、没说完的与失败的。
 * @param {object[]} messages 群聊记录
 * @param {string | undefined} seen 上次被问时看到的最后一条记录 ID
 * @param {string} partner 这位成员的伙伴 ID
 * @returns {{first: boolean, messages: {name: string, text: string}[]}} seen 不在记录里时为第一次，取最近 20 条
 */
export function unseen(messages, seen, partner) {
	const index = seen ? messages.findIndex((message) => message.id === seen) : -1;
	const first = index === -1;
	const picked = (first ? messages : messages.slice(index + 1))
		.filter(
			(message) =>
				message.kind === "user" ||
				(message.kind === "member" && message.status === "spoke" && message.partner !== partner && message.text),
		)
		.map((message) => ({ name: message.kind === "user" ? "用户" : message.name, text: message.text }));
	return { first, messages: first ? picked.slice(-recentLimit) : picked };
}

/**
 * 拼出轮到某位成员时交给它的消息：它上次发言后的群消息加这次被问的原因。
 * 单条超 4000 字截断，合计超 12000 字时去掉较早的消息并注明。
 * @param {{group: string, messages: {name: string, text: string}[], reason: string, by?: string, continued?: boolean, first?: boolean}} turn
 *   群名、按时间排列的新消息（用户署名「用户」）、被问的原因（nextSpeaker 的 reason，by 为接力时点名者的名字）、
 *   是否「继续讨论」、是否这位成员在群里第一次被问
 * @returns {string} 提交给成员隐藏会话的原文
 */
export function turnInput({ group, messages, reason, by, continued = false, first = false }) {
	const lines = messages.map(({ name, text }) => {
		const body = [...text].length > messageLimit ? `${[...text].slice(0, messageLimit).join("")}…（已截断）` : text;
		return `${name}：${body}`;
	});
	let dropped = false;
	while (lines.length > 1 && lines.join("\n").length > totalLimit) {
		lines.shift();
		dropped = true;
	}
	const instruction =
		reason === "mentioned"
			? "用户点名请你回答。"
			: reason === "all"
				? "用户 @所有人，请你回答。"
				: reason === "relay"
					? `「${by}」点名请你接着说。`
					: `${continued ? "用户请大家接着讨论。" : "没有人点名你。"}有要补充、纠正或回应的再说，没有就只回复 ${noReply}。`;
	return [
		first ? `（群「${group}」最近的消息）` : `（群「${group}」里自你上次发言以来的消息）`,
		...(dropped ? ["（较早的消息已略）"] : []),
		...lines,
		"——",
		instruction,
	].join("\n");
}

/**
 * 从成员隐藏会话的快照里取这次请求最后一条助手回复的正文；只有成功的请求保存了消息。
 * @param {object} snapshot 会话记录文件的内容
 * @param {string} requestId 请求 ID
 * @returns {string | undefined} 回复正文，取不到时为空
 */
export function finalReply(snapshot, requestId) {
	const requests = Array.isArray(snapshot?.requests) ? snapshot.requests : [];
	const record = requests.find((item) => item.requestId === requestId);
	const start = record?.userMessageIndex;
	if (record?.status !== "succeeded" || !Number.isSafeInteger(start) || !Array.isArray(snapshot.messages)) return;
	const end =
		requests
			.map(({ userMessageIndex }) => userMessageIndex)
			.filter((index) => Number.isSafeInteger(index) && index > start)
			.sort((left, right) => left - right)[0] ?? snapshot.messages.length;
	for (const message of snapshot.messages.slice(start + 1, end).reverse()) {
		if (message?.role !== "assistant") continue;
		const text =
			typeof message.content === "string"
				? message.content
				: Array.isArray(message.content)
					? message.content
							.filter((part) => part?.type === "text")
							.map((part) => part.text ?? "")
							.join("")
					: "";
		if (text.trim()) return text.trim();
	}
}

/**
 * 回复是否表示没有要补充：去掉首尾空白、引号、反引号与句末标点后等于 NO_REPLY（不分大小写）。
 * @param {string | undefined} text 回复正文
 * @returns {boolean} 是否不发言
 */
export function silent(text) {
	const core = String(text ?? "")
		.trim()
		.replace(/^[`"'「“\s]+|[`"'」”。.!！\s]+$/g, "");
	return core.toUpperCase() === noReply;
}
