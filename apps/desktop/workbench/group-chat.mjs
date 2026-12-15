import { randomUUID } from "node:crypto";
import {
	createRound,
	finalReply,
	mentionsOf,
	nextSpeaker,
	settle,
	silent,
	stopRound,
	turnInput,
	unseen,
} from "./group-turns.mjs";
import { createGroupLogs, groupFields, groupLimits } from "./groups.mjs";

const uid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/;
const inputLimit = 16000;
const busyText = "伙伴们还在说，请先停止或等待这一轮结束。";
const shortText = "群里至少要有 2 位伙伴，请先在群设置里加人。";

/**
 * 读盘时的群：只按结构核对，成员的伙伴是否还在由 prune 在伙伴目录读入后处理。
 * @param {unknown} value 读到的群
 * @returns {object | undefined} 群，不合规时为空
 */
function storedGroup(value) {
	if (!uid.test(value?.id) || typeof value.name !== "string" || typeof value.workspace?.id !== "string") return;
	if (typeof value.workspace.root !== "string" || !Array.isArray(value.members)) return;
	const members = value.members
		.filter((member) => uid.test(member?.partner) && uid.test(member.lane))
		.map((member) => ({
			partner: member.partner,
			lane: member.lane,
			joinedAt: Number.isSafeInteger(member.joinedAt) ? member.joinedAt : 0,
			...(uid.test(member.seen) && { seen: member.seen }),
			...(Array.isArray(member.toolAllows) && { toolAllows: member.toolAllows }),
		}));
	return {
		id: value.id,
		name: value.name,
		workspace: value.workspace,
		members,
		createdAt: Number.isSafeInteger(value.createdAt) ? value.createdAt : 0,
		activeAt: Number.isSafeInteger(value.activeAt) ? value.activeAt : 0,
	};
}

/**
 * 群聊：群的增删改、轮流发言的调度与成员隐藏会话（lane）的归属。
 * 群列表存在 workbench.groups（随 workbench.json 保存），群聊记录由 groups.mjs 另存；只在 Main 使用。
 * 每位成员在每个群有一条 lane：普通的运行时会话，带伙伴身份与群说明，在群的工作区干活，不进会话列表。
 * @param {object} options 依赖
 * @param {string} options.directory Flower 本机工作台资料目录
 * @param {() => object} options.workbench 当前的工作台资料（groups、workspaces）
 * @param {object} options.partners 伙伴目录（get、unavailable）
 * @param {(partner: object) => object} options.badge 渲染层用的伙伴摘要
 * @param {(lane: string, frame: object) => Promise<object>} options.submit 登记 lane 并提交一轮，返回运行时请求记录
 * @param {(lane: string) => Promise<object | undefined>} options.snapshot 读 lane 的会话记录文件
 * @param {(lane: string) => void} options.cancel 停止 lane 正在进行或排队的请求
 * @param {(lanes: string[]) => Promise<void>} options.retire 登记删除 lane（运行中的先停止，终态后再清理）
 * @param {() => Promise<void>} options.persist 保存 workbench.json
 * @param {() => void} options.changed 推送状态
 * @param {(group: object, end: string) => void} options.finished 一轮结束（提醒与未读）
 * @param {() => number} [options.now] 当前时间
 * @param {(entry: object) => void} [options.log] 运行日志
 * @returns 群聊接口
 */
export function createGroupChat({
	directory,
	workbench,
	partners,
	badge,
	submit,
	snapshot,
	cancel,
	retire,
	persist,
	changed,
	finished,
	now = Date.now,
	log = () => {},
}) {
	const store = createGroupLogs(directory, { now, log });
	// 每个群的记录版本：写入后加一并推送状态，渲染层据此重读群聊记录。
	const revisions = new Map();
	const touched = (id) => {
		revisions.set(id, (revisions.get(id) ?? 0) + 1);
		changed();
	};
	const logs = {
		...store,
		async append(id, message) {
			const result = await store.append(id, message);
			touched(id);
			return result;
		},
		async update(id, messageId, patch) {
			const result = await store.update(id, messageId, patch);
			touched(id);
			return result;
		},
		async discard(id, messageId) {
			await store.discard(id, messageId);
			touched(id);
		},
		async clear(id) {
			await store.clear(id);
			touched(id);
		},
	};
	// 进行中的轮次：群 ID → { round, spoken, asked, speaking?, stopped?, superseded?, pending? }。只在内存，重启后不续。
	const rounds = new Map();

	const groups = () => workbench().groups;

	function find(id) {
		const group = typeof id === "string" ? groups().find((item) => item.id === id) : undefined;
		if (!group) throw new Error("这个群聊已删除。");
		return group;
	}

	/** 群里还在的成员与对应的伙伴，顺序即发言顺序。 */
	function roster(group) {
		return group.members.flatMap((member) => {
			const partner = partners.get(member.partner);
			return partner ? [{ member, partner }] : [];
		});
	}

	/** lane 登记所需的群工作区、伙伴与群说明（群名、成员名字与简介）。 */
	function frameOf(group, partner) {
		return {
			workspace: group.workspace,
			partner: partner.id,
			group: {
				name: group.name,
				members: roster(group).map((other) => ({ name: other.partner.name, intro: other.partner.intro })),
			},
		};
	}

	function laneOf(id) {
		for (const group of groups()) {
			const member = group.members.find((entry) => entry.lane === id);
			if (member) return { group, member };
		}
	}

	/** 写进 workbench.json；状态字段（seen、activeAt）失败时下次再写，不打断这一轮。 */
	function save() {
		return persist().catch((error) => log({ category: "group-save-failed", reason: error.message }));
	}

	async function appendUser(group, text, mentions) {
		const message = await logs.append(group.id, {
			kind: "user",
			text,
			...((mentions.all || mentions.partners.length) && {
				mentions: { ...(mentions.all && { all: true }), ...(mentions.partners.length && { partners: mentions.partners }) },
			}),
		});
		group.activeAt = now();
		return message;
	}

	/**
	 * 开一轮并排第一位。
	 * spoken 是引发本轮的用户原话：每位成员本轮第一次被问时作为「用户亲口说的」交给记忆判定，之后几圈不再算。
	 */
	function begin(group, mentions, continued, spoken = []) {
		const state = {
			round: createRound({ members: roster(group).map(({ partner }) => partner.id), mentions, continued }),
			spoken,
			asked: new Set(),
		};
		rounds.set(group.id, state);
		changed();
		void advance(group.id).catch((error) => log({ category: "group-round-failed", reason: error.message }));
	}

	/** 轮到下一位：拼它没看过的群消息提交给它的 lane；没人可排时结束本轮。 */
	async function advance(id) {
		const state = rounds.get(id);
		const group = groups().find((item) => item.id === id);
		if (!state || !group) return;
		for (;;) {
			const item = nextSpeaker(state.round);
			if (!item) return finish(group, state.round.end ?? "quiet");
			const entry = roster(group).find(({ partner }) => partner.id === item.partner);
			// 排队期间被移出群或删除的成员直接跳过。
			if (!entry) continue;
			const { member, partner } = entry;
			const history = await logs.read(id);
			// 读记录期间群被清空或删除：这一轮已作废，不再写占位、不再提交。
			if (rounds.get(id) !== state) return;
			const news = unseen(history, member.seen, partner.id);
			const by = item.by && partners.get(item.by)?.name;
			const spoken = state.asked.has(partner.id) ? "" : state.spoken.join("\n\n");
			state.asked.add(partner.id);
			member.seen = history.at(-1)?.id;
			const message = await logs.append(id, {
				kind: "member",
				partner: partner.id,
				name: partner.name,
				avatar: badge(partner).avatar,
				lane: member.lane,
				requestId: "",
				status: "running",
			});
			if (rounds.get(id) !== state) {
				if (groups().includes(group)) await logs.discard(id, message.id);
				return;
			}
			state.speaking = { partner: partner.id, lane: member.lane, message: message.id };
			changed();
			try {
				const record = await submit(member.lane, {
					...frameOf(group, partner),
					input: turnInput({
						group: group.name,
						messages: news.messages,
						reason: item.reason,
						by,
						continued: state.round.continued,
						first: news.first,
					}),
					...(spoken && { spoken }),
				});
				// 提交期间群被清空或删除，lane 已作废：交回去登记删除（运行中的先停下，终态后清理），不留孤立的会话文件。
				if (rounds.get(id) !== state) {
					if (!laneOf(member.lane)) await retire([member.lane]);
					return;
				}
				// 终态可能先于响应到达：先到的终态已经结束了这一位，就不再改写。
				if (state.speaking?.message === message.id) {
					state.speaking.requestId ??= record.requestId;
					await logs.update(id, message.id, { requestId: state.speaking.requestId });
					if (state.stopped) cancel(member.lane);
				}
				void save();
				changed();
				return;
			} catch (error) {
				state.speaking = undefined;
				if (rounds.get(id) !== state) return;
				await logs.update(id, message.id, { status: "failed", failure: error.message });
				settle(state.round, partner.id, { spoke: false });
				if (state.stopped) return finish(group, "stopped");
			}
		}
	}

	/**
	 * 结束本轮：被插话打断的不写结束行，直接按新消息另开一轮；其余写一条结束行。
	 * 写结束行期间轮次仍留在 rounds 里，这期间（以及停止后、被停下的那位结束前）发来的消息记在 pending 上，
	 * 结束行写完后按它们另开一轮，不会和旧轮次同时进行。
	 */
	async function finish(group, end) {
		const state = rounds.get(group.id);
		const alive = () => groups().includes(group);
		if (state?.superseded && !state.stopped && alive()) {
			rounds.delete(group.id);
			begin(group, state.pending, false, state.pendingSpoken);
			return;
		}
		if (alive()) {
			await logs.append(group.id, { kind: "round", end });
			group.activeAt = now();
			void save();
			finished(group, end);
		}
		if (rounds.get(group.id) === state) rounds.delete(group.id);
		if (state?.pending && alive()) begin(group, state.pending, false, state.pendingSpoken);
		changed();
	}

	/**
	 * lane 的一轮结束：取最后一条回复贴回群里（NO_REPLY 不留痕），记下结果后排下一位。
	 * @param {object} event 运行时 terminal 事件
	 * @returns {Promise<void>}
	 */
	async function settleLane(event) {
		const owned = laneOf(event.sessionId);
		if (!owned) return;
		const { group } = owned;
		const state = rounds.get(group.id);
		const speaking = state?.speaking;
		if (!speaking || speaking.lane !== event.sessionId) return;
		if (speaking.requestId && speaking.requestId !== event.requestId) return;
		speaking.requestId = event.requestId;
		state.speaking = undefined;
		let result = { spoke: false };
		if (event.status === "succeeded") {
			const text = finalReply(await snapshot(speaking.lane).catch(() => undefined), event.requestId);
			if (!text || silent(text)) await logs.discard(group.id, speaking.message);
			else {
				await logs.update(group.id, speaking.message, { status: "spoke", text, requestId: event.requestId });
				const others = roster(group)
					.filter(({ partner }) => partner.id !== speaking.partner)
					.map(({ partner }) => ({ partner: partner.id, name: partner.name }));
				result = { spoke: true, mentions: mentionsOf(text, others).partners };
			}
		} else if (event.status === "cancelled") {
			await logs.update(group.id, speaking.message, { status: "stopped", requestId: event.requestId });
		} else {
			await logs.update(group.id, speaking.message, {
				status: event.status === "interrupted" ? "interrupted" : "failed",
				failure: event.failure?.message ?? "这位伙伴没能回答。",
				requestId: event.requestId,
			});
		}
		settle(state.round, speaking.partner, result);
		group.activeAt = now();
		if (state.stopped || state.superseded) return finish(group, "stopped");
		await advance(group.id);
	}

	/** 停下一个群正在进行的轮次；正在说的那位停下后由终态结束本轮。 */
	function halt(group) {
		const state = rounds.get(group.id);
		if (!state) return;
		state.stopped = true;
		// 停止也作废停止前插话攒下的新一轮；停止之后再发的消息另记，结束后照常开。
		state.superseded = false;
		state.pending = undefined;
		state.pendingSpoken = undefined;
		stopRound(state.round);
		// 还没提交到运行时的，由 advance 在提交返回后停下；没有正在说的，advance 取不到下一位时结束本轮。
		if (state.speaking) cancel(state.speaking.lane);
	}

	return {
		/**
		 * 读盘时整理群列表：结构不合规的丢掉，最多 10 个。
		 * @param {unknown} stored workbench.json 里的 groups
		 * @returns {object[]} 群列表
		 */
		restore: (stored) =>
			(Array.isArray(stored) ? stored.map(storedGroup).filter(Boolean) : []).slice(0, groupLimits.groups),
		/**
		 * 伙伴目录与工作区读入后清理：伙伴已删除的成员移出，工作区已移除的群删除。伙伴资料读不出时不动成员。
		 * @returns {string[]} 要登记删除的 lane
		 */
		prune() {
			const lanes = [];
			const spaces = new Set(workbench().workspaces.map(({ workspace }) => workspace.id));
			const kept = [];
			for (const group of groups()) {
				if (!spaces.has(group.workspace.id)) {
					lanes.push(...group.members.map(({ lane }) => lane));
					void logs.remove(group.id).catch(() => {});
					continue;
				}
				if (!partners.unavailable()) {
					const gone = group.members.filter(({ partner }) => !partners.get(partner));
					lanes.push(...gone.map(({ lane }) => lane));
					group.members = group.members.filter((member) => !gone.includes(member));
				}
				kept.push(group);
			}
			workbench().groups = kept;
			return lanes;
		},
		/** @returns {string[]} 全部 lane，启动恢复与工作区忙碌判断用 */
		lanes: () => groups().flatMap(({ members }) => members.map(({ lane }) => lane)),
		/**
		 * lane 当作会话时的归属：权限按伙伴当前的档（D2），「本会话允许」记在成员上。
		 * @param {string} id 会话 ID
		 * @returns {object | undefined} { id, workspace, writeMode, toolAllows, partner, group, name }，不是 lane 或伙伴已删除时为空
		 */
		laneOwner(id) {
			const owned = laneOf(id);
			const partner = owned && partners.get(owned.member.partner);
			if (!partner) return undefined;
			const { group, member } = owned;
			return {
				id,
				workspace: group.workspace,
				writeMode: partner.writeMode,
				partner: partner.id,
				name: partner.name,
				group: group.id,
				get toolAllows() {
					return member.toolAllows;
				},
				set toolAllows(value) {
					member.toolAllows = value;
				},
			};
		},
		/**
		 * lane 读历史前登记用的帧。
		 * @param {string} id 会话 ID
		 * @returns {{workspace: object, partner: string, group: object} | undefined} 不是 lane 或伙伴已删除时为空
		 */
		laneFrame(id) {
			const owned = laneOf(id);
			const partner = owned && partners.get(owned.member.partner);
			return partner && frameOf(owned.group, partner);
		},
		/**
		 * @param {string} id 会话 ID
		 * @returns {string | undefined} lane 所在的群
		 */
		groupOfLane: (id) => laneOf(id)?.group.id,
		/**
		 * @param {string} id 群 ID
		 * @returns {boolean} 是否有进行中的轮次
		 */
		busy: (id) => rounds.has(id),
		/**
		 * 侧栏摘要，按最近活动降序。
		 * @returns {object[]} { id, name, workspaceId, members: 伙伴摘要, count, lanes: 成员隐藏会话, activeAt, busy }
		 */
		summaries: () =>
			groups()
				.map((group) => {
					const members = roster(group).map(({ partner }) => badge(partner));
					return {
						id: group.id,
						name: group.name,
						workspaceId: group.workspace.id,
						members,
						count: members.length,
						lanes: group.members.map(({ lane }) => lane),
						activeAt: group.activeAt,
						busy: rounds.has(group.id),
					};
				})
				.sort((left, right) => right.activeAt - left.activeAt),
		/**
		 * 选中的群的视图。
		 * @param {string} id 群 ID
		 * @param {(workspaceId: string) => string} title 工作区在侧栏的名字
		 * @returns {object | undefined} 群视图
		 */
		view(id, title) {
			const group = groups().find((item) => item.id === id);
			if (!group) return undefined;
			const state = rounds.get(id);
			const members = roster(group);
			// 开放接话的后几圈，没有新内容的成员轮到时会跳过，不列在「接下来」里。
			const queued = state
				? state.round.queue
						.filter(({ partner, reason }) => reason !== "open" || state.round.circle === 1 || state.round.news.get(partner))
						.map(({ partner }) => partner)
				: [];
			return {
				id,
				name: group.name,
				workspaceId: group.workspace.id,
				workspace: title(group.workspace.id) ?? group.workspace.name,
				path: group.workspace.root,
				members: members.map(({ member, partner }) => ({
					...badge(partner),
					intro: partner.intro,
					writeMode: partner.writeMode,
					lane: member.lane,
				})),
				running: Boolean(state),
				revision: revisions.get(id) ?? 0,
				...(state?.speaking && { speaking: state.speaking.partner }),
				...(state && { next: [...new Set(queued)].filter((partner) => partner !== state.speaking?.partner) }),
				// 伙伴资料读不出时成员都取不到，写明真正的原因，不说「不足 2 位」。
				...((partners.unavailable() || members.length < groupLimits.minMembers) && {
					blocked: partners.unavailable() ?? shortText,
				}),
			};
		},
		/**
		 * 新建或修改群。工作区只在新建时设定；成员有变化时进行中的轮次须先结束。
		 * @param {{id?: string, name: string, members: string[], workspace?: object}} input 群名、成员（伙伴 ID）与新建时的工作区
		 * @returns {Promise<object>} 群摘要
		 */
		async save(input) {
			if (partners.unavailable()) throw new Error(partners.unavailable());
			const fields = groupFields(input, (id) => Boolean(partners.get(id)));
			const existing = input?.id === undefined ? undefined : find(input.id);
			const previous = structuredClone(groups());
			let retired = [];
			if (existing) {
				const current = existing.members.map(({ partner }) => partner);
				const same = current.length === fields.members.length && current.every((id, index) => id === fields.members[index]);
				if (!same && rounds.has(existing.id)) throw new Error(busyText);
				existing.name = fields.name;
				const kept = existing.members.filter(({ partner }) => fields.members.includes(partner));
				retired = existing.members.filter((member) => !kept.includes(member)).map(({ lane }) => lane);
				existing.members = fields.members.map(
					(partner) => kept.find((member) => member.partner === partner) ?? { partner, lane: randomUUID(), joinedAt: now() },
				);
			} else {
				if (groups().length >= groupLimits.groups) throw new Error(`最多 ${groupLimits.groups} 个群聊，请先删除不用的。`);
				if (!input?.workspace) throw new Error("请选择工作区。");
				const at = now();
				groups().unshift({
					id: randomUUID(),
					name: fields.name,
					workspace: input.workspace,
					members: fields.members.map((partner) => ({ partner, lane: randomUUID(), joinedAt: at })),
					createdAt: at,
					activeAt: at,
				});
			}
			try {
				await persist();
			} catch (error) {
				workbench().groups = previous;
				throw error;
			}
			if (retired.length) await retire(retired);
			const group = existing ?? groups()[0];
			changed();
			return { id: group.id, name: group.name, members: group.members.map(({ partner }) => partner) };
		},
		/**
		 * 删除群：停下进行中的轮次，登记删除全部 lane 与群聊记录。不影响伙伴、笔记与私聊。
		 * @param {string} id 群 ID
		 * @returns {Promise<void>}
		 */
		async remove(id) {
			const group = find(id);
			const previous = structuredClone(groups());
			rounds.delete(id);
			workbench().groups = groups().filter((item) => item !== group);
			try {
				await persist();
			} catch (error) {
				workbench().groups = previous;
				throw error;
			}
			await retire(group.members.map(({ lane }) => lane));
			await logs.remove(id);
			changed();
		},
		/**
		 * 清空记录：停下进行中的轮次，换掉全部 lane（成员从头开始），群名、成员与工作区不变。
		 * @param {string} id 群 ID
		 * @returns {Promise<void>}
		 */
		async clear(id) {
			const group = find(id);
			const previous = structuredClone(groups());
			const lanes = group.members.map(({ lane }) => lane);
			rounds.delete(id);
			group.members = group.members.map(({ partner, joinedAt }) => ({ partner, lane: randomUUID(), joinedAt }));
			try {
				await persist();
			} catch (error) {
				workbench().groups = previous;
				throw error;
			}
			await retire(lanes);
			await logs.clear(id);
			changed();
		},
		/**
		 * 群聊记录。
		 * @param {string} id 群 ID
		 * @returns {Promise<object[]>} 记录
		 */
		history: (id) => logs.read(find(id).id),
		/**
		 * 用户在群里发言：没有进行中的轮次就按点名开一轮；正在进行时不打断正在说的这位，它说完后按新消息重排（D4）。
		 * @param {string} id 群 ID
		 * @param {string} text 消息
		 * @returns {Promise<object>} 写入的用户消息
		 */
		async send(id, text) {
			const group = find(id);
			if (typeof text !== "string" || !text.trim() || text.length > inputLimit)
				throw new Error(`请输入有效的消息，最多 ${inputLimit} 字符。`);
			if (partners.unavailable()) throw new Error(partners.unavailable());
			const members = roster(group);
			if (members.length < groupLimits.minMembers) throw new Error(shortText);
			const mentions = mentionsOf(
				text,
				members.map(({ partner }) => ({ partner: partner.id, name: partner.name })),
			);
			const message = await appendUser(group, text.trim(), mentions);
			const state = rounds.get(id);
			if (state) {
				// 这期间的新消息合起来记在 pending 上，本轮结束时按它们另开一轮（D4）。
				state.pending = {
					all: Boolean(state.pending?.all || mentions.all),
					partners: [...new Set([...(state.pending?.partners ?? []), ...mentions.partners])],
				};
				state.pendingSpoken = [...(state.pendingSpoken ?? []), message.text];
				// 还在进行的：剩下的不再排，正在说的这位说完（或 advance 取不到下一位）就换新话题。
				// 已停止的：等被停下的那位真正结束、写完「这一轮已停止」再开，不与它的收尾交错。
				if (!state.stopped) {
					state.superseded = true;
					stopRound(state.round);
				}
			} else begin(group, mentions, false, [message.text]);
			void save();
			return message;
		},
		/**
		 * 停止：停下正在说的这位并结束本轮（D4）。
		 * @param {string} id 群 ID
		 * @returns {void}
		 */
		stop(id) {
			halt(find(id));
		},
		/**
		 * 继续讨论：开一轮没有点名的开放接话。
		 * @param {string} id 群 ID
		 * @returns {void}
		 */
		resume(id) {
			const group = find(id);
			if (rounds.has(id)) throw new Error(busyText);
			if (partners.unavailable()) throw new Error(partners.unavailable());
			if (roster(group).length < groupLimits.minMembers) throw new Error(shortText);
			begin(group, undefined, true);
		},
		settleLane,
		/**
		 * 伙伴删除后把它从所有群移出；正在说的先停下。
		 * @param {string} partnerId 伙伴 ID
		 * @returns {string[]} 要登记删除的 lane
		 */
		removePartner(partnerId) {
			const lanes = [];
			for (const group of groups()) {
				const gone = group.members.filter(({ partner }) => partner === partnerId);
				if (!gone.length) continue;
				const state = rounds.get(group.id);
				group.members = group.members.filter((member) => !gone.includes(member));
				lanes.push(...gone.map(({ lane }) => lane));
				// 正在说的是它：lane 移出后收不到归属，这里直接记为已停止并排下一位。
				const speaking = state?.speaking;
				if (speaking?.partner === partnerId) {
					state.speaking = undefined;
					cancel(speaking.lane);
					settle(state.round, partnerId, { spoke: false });
					void logs
						.update(group.id, speaking.message, { status: "stopped" })
						.then(() => (state.stopped || state.superseded ? finish(group, "stopped") : advance(group.id)))
						.catch((error) => log({ category: "group-round-failed", reason: error.message }));
				}
			}
			return lanes;
		},
		/**
		 * 移除工作区时一起删除其中的群。
		 * @param {string} workspaceId 工作区 ID
		 * @returns {{count: number, lanes: string[], ids: string[]}} 群数、要登记删除的 lane 与群 ID
		 */
		removeWorkspace(workspaceId) {
			const gone = groups().filter((group) => group.workspace.id === workspaceId);
			for (const group of gone) {
				const state = rounds.get(group.id);
				rounds.delete(group.id);
				if (state?.speaking) cancel(state.speaking.lane);
			}
			workbench().groups = groups().filter((group) => !gone.includes(group));
			return {
				count: gone.length,
				lanes: gone.flatMap(({ members }) => members.map(({ lane }) => lane)),
				ids: gone.map(({ id }) => id),
			};
		},
		/**
		 * 工作区里的群数，用于移除工作区的确认文案。
		 * @param {string} workspaceId 工作区 ID
		 * @returns {number} 群数
		 */
		countIn: (workspaceId) => groups().filter((group) => group.workspace.id === workspaceId).length,
		/**
		 * 删除群聊记录文件（移除工作区之后）。
		 * @param {string[]} ids 群 ID
		 * @returns {Promise<void>}
		 */
		async forget(ids) {
			for (const id of ids) await logs.remove(id);
		},
		/**
		 * 工作进程退出：进行中的轮次收不到终态，正在说的标中断后结束本轮。
		 * @returns {Promise<void>}
		 */
		async interrupt() {
			for (const [id, state] of [...rounds]) {
				const group = groups().find((item) => item.id === id);
				rounds.delete(id);
				if (!group) continue;
				if (state.speaking) await logs.update(id, state.speaking.message, { status: "interrupted" }).catch(() => {});
				await logs.append(id, { kind: "round", end: "stopped" }).catch(() => {});
			}
			changed();
		},
	};
}
