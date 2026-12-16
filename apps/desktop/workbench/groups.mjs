import { randomUUID } from "node:crypto";
import { rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { readJson, writeJson } from "./storage.mjs";

/** 群聊的数量与长度上限。 */
export const groupLimits = Object.freeze({ groups: 10, minMembers: 2, maxMembers: 6, name: 20, messages: 1000 });

const idPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/;
const statuses = new Set(["running", "spoke", "failed", "stopped", "interrupted"]);
const ends = new Set(["quiet", "limit", "stopped", "plan-done"]);
const planStatuses = new Set(["draft", "running", "paused", "done", "stopped", "revised", "cancelled"]);
const stepStatuses = new Set(["pending", "running", "done", "failed", "skipped", "stopped", "interrupted"]);
const unavailableText = "群聊记录暂时无法读取，为免覆盖，本次不能修改；重启 Flower 后再试。";
const chars = (value) => [...value].length;

/**
 * 校验群名、成员、负责人与自动安排分工的开关。
 * @param {object} input { name, members, leader?, autoDivide? }，members 为伙伴 ID，顺序即发言顺序；leader 为负责人的伙伴 ID；
 *   autoDivide 为是否自动判断要不要分工，缺省为开
 * @param {(id: string) => boolean} exists 伙伴是否存在
 * @returns {{name: string, members: string[], leader?: string, autoDivide?: false}}
 *   规范化后的群名、去重的成员与负责人（不在成员里时缺省，即第一位）；开关只在关掉时返回
 */
export function groupFields(input, exists) {
	const name = typeof input?.name === "string" ? input.name.replace(/\s+/g, " ").trim() : "";
	if (!name || chars(name) > groupLimits.name || /[\p{Cc}\p{Cf}]/u.test(name))
		throw new Error(`请填写群名（最多 ${groupLimits.name} 个字）。`);
	const members = Array.isArray(input?.members) ? [...new Set(input.members)] : [];
	if (members.length < groupLimits.minMembers || members.length > groupLimits.maxMembers)
		throw new Error(`群聊需要 ${groupLimits.minMembers}–${groupLimits.maxMembers} 位伙伴。`);
	if (members.some((id) => typeof id !== "string" || !exists(id))) throw new Error("这位伙伴已删除。");
	if (input.autoDivide !== undefined && typeof input.autoDivide !== "boolean")
		throw new Error("无效的自动安排分工设置。");
	return {
		name,
		members,
		...(members.includes(input.leader) && { leader: input.leader }),
		...(input.autoDivide === false && { autoDivide: false }),
	};
}

/** 读盘时逐条核对，不合规的条目丢掉，不影响其余记录。 */
function storedMessage(value) {
	if (!idPattern.test(value?.id) || !Number.isSafeInteger(value.at)) return undefined;
	if (value.kind === "user" && typeof value.text === "string") return value;
	if (value.kind === "round" && ends.has(value.end)) return value;
	if (
		value.kind === "plan" &&
		idPattern.test(value.leader) &&
		typeof value.request === "string" &&
		typeof value.summary === "string" &&
		planStatuses.has(value.status) &&
		Array.isArray(value.steps) &&
		value.steps.length &&
		value.steps.every(
			(step) =>
				idPattern.test(step?.partner) &&
				typeof step.name === "string" &&
				typeof step.task === "string" &&
				stepStatuses.has(step.status),
		)
	)
		return { ...value, notes: Array.isArray(value.notes) ? value.notes.filter((note) => typeof note === "string") : [] };
	if (
		value.kind === "member" &&
		idPattern.test(value.partner) &&
		idPattern.test(value.lane) &&
		typeof value.name === "string" &&
		statuses.has(value.status)
	)
		return value;
	return undefined;
}

/**
 * 群聊记录：每个群一份 `<资料>/local-workbench/groups/<群 ID>.json`，只保留最近 1000 条。
 * 第一次读到某个群时，上次关闭前还在回答的发言改为中断，执行中（含失败暂停）的分工计划改为已停止、其中进行中的一步改为中断。
 * 只在 Main 使用，每个群的写入串行。
 * @param {string} directory Flower 本机工作台资料目录
 * @param {object} [options] 依赖
 * @param {() => number} [options.now] 当前时间，测试可替换
 * @param {(entry: object) => void} [options.log] 运行日志
 * @returns 群聊记录的读写接口
 */
export function createGroupLogs(directory, { now = Date.now, log = () => {} } = {}) {
	const root = join(directory, "groups");
	const loaded = new Map();
	const writes = new Map();

	const location = (id) => join(root, `${id}.json`);

	/** 读入一个群的记录：不存在时为空；内容损坏时改名备份后按空；版本未知时本次不能修改。 */
	async function load(id) {
		if (loaded.has(id)) return loaded.get(id);
		let stored;
		try {
			stored = await readJson(location(id));
		} catch (error) {
			if (!(error instanceof SyntaxError)) throw new Error(unavailableText);
			const backup = `${location(id)}.broken-${now()}`;
			await rename(location(id), backup);
			log({ category: "group-log-broken", backup });
		}
		if (stored !== undefined && stored?.version !== 1) {
			log({ category: "group-log-unavailable", version: stored?.version });
			throw new Error(unavailableText);
		}
		const messages = (Array.isArray(stored?.messages) ? stored.messages : []).map(storedMessage).filter(Boolean);
		const entry = { messages };
		const running = messages.filter((message) => message.kind === "member" && message.status === "running");
		for (const message of running) message.status = "interrupted";
		// 分工不跨重启续做：上次没做完的计划停在原处，由用户看交接后另行安排。
		const plans = messages.filter((message) => message.kind === "plan" && ["running", "paused"].includes(message.status));
		for (const plan of plans) {
			plan.status = "stopped";
			for (const step of plan.steps) if (step.status === "running") step.status = "interrupted";
		}
		loaded.set(id, entry);
		if (running.length || plans.length) await writeJson(location(id), { version: 1, messages });
		return entry;
	}

	/** 串行修改一个群的记录并落盘，失败时回到修改前。 */
	function modify(id, apply) {
		const next = (writes.get(id) ?? Promise.resolve()).then(async () => {
			const entry = await load(id);
			const before = entry.messages;
			try {
				entry.messages = structuredClone(before);
				const result = apply(entry.messages);
				entry.messages = entry.messages.slice(-groupLimits.messages);
				await writeJson(location(id), { version: 1, messages: entry.messages });
				return result;
			} catch (error) {
				entry.messages = before;
				throw error;
			}
		});
		writes.set(
			id,
			next.catch(() => {}),
		);
		return next;
	}

	return {
		/**
		 * @param {string} id 群 ID
		 * @returns {Promise<object[]>} 记录（副本），按时间先后
		 */
		async read(id) {
			await (writes.get(id) ?? Promise.resolve());
			return structuredClone((await load(id)).messages);
		},
		/**
		 * 追加一条记录，自动补 ID 与时间。
		 * @param {string} id 群 ID
		 * @param {object} message 用户消息 { kind: "user", text, mentions?, division? }、成员发言、轮次结束或分工计划
		 * @returns {Promise<object>} 写入的记录
		 */
		append(id, message) {
			return modify(id, (messages) => {
				const entry = { id: randomUUID(), at: now(), ...message };
				messages.push(entry);
				return structuredClone(entry);
			});
		},
		/**
		 * 修改一条记录（如成员发言结束时写入状态与正文）；记录已被清空或挤出时忽略。
		 * @param {string} id 群 ID
		 * @param {string} messageId 记录 ID
		 * @param {object | ((entry: object) => object)} patch 要改的字段；按当前内容计算时传函数（在串行写入里调用，抛错则不改）
		 * @returns {Promise<object | undefined>} 修改后的记录
		 */
		update(id, messageId, patch) {
			return modify(id, (messages) => {
				const entry = messages.find((message) => message.id === messageId);
				if (!entry) return undefined;
				Object.assign(entry, typeof patch === "function" ? patch(structuredClone(entry)) : patch);
				return structuredClone(entry);
			});
		},
		/**
		 * 去掉一条记录（成员没话说时撤下它的占位）。
		 * @param {string} id 群 ID
		 * @param {string} messageId 记录 ID
		 * @returns {Promise<void>} 写入完成
		 */
		discard(id, messageId) {
			return modify(id, (messages) => {
				const index = messages.findIndex((message) => message.id === messageId);
				if (index !== -1) messages.splice(index, 1);
			});
		},
		/**
		 * 清空一个群的记录。
		 * @param {string} id 群 ID
		 * @returns {Promise<void>} 写入完成
		 */
		clear(id) {
			return modify(id, (messages) => {
				messages.length = 0;
			});
		},
		/**
		 * 删除一个群的记录文件。
		 * @param {string} id 群 ID
		 * @returns {Promise<void>} 删除完成
		 */
		async remove(id) {
			const previous = writes.get(id) ?? Promise.resolve();
			const next = previous.then(async () => {
				loaded.delete(id);
				await rm(location(id), { force: true });
			});
			writes.set(
				id,
				next.catch(() => {}),
			);
			await next;
		},
	};
}
