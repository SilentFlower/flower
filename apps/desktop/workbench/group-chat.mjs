import { randomUUID } from "node:crypto";
import {
	createRound,
	divisionInput,
	divisionLimits,
	divisionPlan,
	finalReply,
	mentionsOf,
	nextSpeaker,
	settle,
	silent,
	stepFiles,
	stepInput,
	stopRound,
	turnInput,
	unseen,
} from "./group-turns.mjs";
import { createGroupLogs, groupFields, groupLimits } from "./groups.mjs";

const uid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/;
const inputLimit = 16000;
const busyText = "伙伴们还在说，请先停止或等待这一轮结束。";
const planBusyText = "分工还在进行，请先停止或等它做完。";
const shortText = "群里至少要有 2 位伙伴，请先在群设置里加人。";
const draftText = "已有一份分工计划，请先开始或取消它；在输入框写修改意见会让负责人重拟。";
const planGoneText = "这份计划已经开始、已重拟或已取消。";
const waitingText = "这份计划没有在等你处理。";
const noMentions = { all: false, partners: [] };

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
		}));
	// 「本群内」的允许记在群上，全群成员共用；旧版记在成员上的读盘时并入群，去重后最多 100 条。
	const allows = [
		...(Array.isArray(value.toolAllows) ? value.toolAllows : []),
		...value.members.flatMap((member) => (Array.isArray(member?.toolAllows) ? member.toolAllows : [])),
	].filter((rule, index, all) => all.findIndex((other) => JSON.stringify(other) === JSON.stringify(rule)) === index);
	return {
		id: value.id,
		name: value.name,
		workspace: value.workspace,
		// 直接对话的附加目录记在群上，读盘时由 Main 核对。
		...(Array.isArray(value.folders) && { folders: value.folders }),
		members,
		...(uid.test(value.leader) && { leader: value.leader }),
		// 自动安排分工缺省为开，只记关掉的。
		...(value.autoDivide === false && { autoDivide: false }),
		...(allows.length && { toolAllows: allows.slice(-100) }),
		createdAt: Number.isSafeInteger(value.createdAt) ? value.createdAt : 0,
		activeAt: Number.isSafeInteger(value.activeAt) ? value.activeAt : 0,
	};
}

/**
 * 群聊：群的增删改、轮流发言的调度、负责人分工与成员隐藏会话（lane）的归属。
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
 * @param {(workspace: object) => Promise<number | undefined>} options.dirty 工作区未提交的改动数，不是 Git 项目时为空
 * @param {(group: object, end: string) => void} options.finished 一轮结束（提醒与未读）：end 为结束行的原因，
 *   或 plan-ready（计划拟好）、plan-paused（某步失败暂停）
 * @param {(input: object, signal: AbortSignal) => Promise<boolean>} options.judge 自动判断这条消息要不要分工：
 *   input 为 judgeInput 的参数（群名、负责人、成员、之前的群聊记录与这条消息）另带 partner（负责人的伙伴 ID，选模型用），
 *   出错或超时时抛错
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
	dirty,
	finished,
	judge,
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
	// 进行中的轮次：群 ID → 讨论 { kind: "discussion", round, spoken, asked, speaking?, stopped?, superseded?, pending? }、
	// 自动判断要不要分工 { kind: "judging", message, history, spoken, abort, stopped?, pending?, pendingSpoken? }、
	// 拟计划 { kind: "division", request, notes, auto?, source?, speaking?, stopped? } 或执行计划 { kind: "plan", plan, index?, speaking?, stopped?, paused? }。
	// 四者互斥；只在内存，重启后不续。
	const rounds = new Map();
	// 每个群的用户操作（发言、拟计划、调整、开始、处理失败）串行：先读记录再决定走哪条路，两次操作不会看到同一份草稿。
	const queues = new Map();
	function serial(id, task) {
		const next = (queues.get(id) ?? Promise.resolve()).then(task);
		queues.set(
			id,
			next.catch(() => {}),
		);
		return next;
	}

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

	/** 负责人：设定的成员还在群里时是它，否则是第一位成员。 */
	function leaderOf(group) {
		const members = roster(group);
		return members.find(({ partner }) => partner.id === group.leader) ?? members[0];
	}

	/** 群聊记录里还没开始的计划。 */
	const draftOf = (history) => history.findLast((message) => message.kind === "plan" && message.status === "draft");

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

	/** 把新消息的点名并入攒下的点名。 */
	const merged = (pending, mentions) => ({
		all: Boolean(pending?.all || mentions.all),
		partners: [...new Set([...(pending?.partners ?? []), ...mentions.partners])],
	});

	/**
	 * 追加用户消息；division 标明它在分工里的作用：request 交给负责人的任务、auto 自动判断为要分工的消息、
	 * revision 修改意见、note 补充。
	 */
	async function appendUser(group, text, mentions, division) {
		const message = await logs.append(group.id, {
			kind: "user",
			text,
			...((mentions.all || mentions.partners.length) && {
				mentions: { ...(mentions.all && { all: true }), ...(mentions.partners.length && { partners: mentions.partners }) },
			}),
			...(division && { division }),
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
			kind: "discussion",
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
			const { status } = await speak(group, state, entry, undefined, {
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
			if (status !== "failed") return;
			settle(state.round, partner.id, { spoke: false });
			if (state.stopped) return finish(group, "stopped");
		}
	}

	/**
	 * 把一段消息交给某位成员的 lane：先在群聊记录追加它的占位（marks 为拟计划、交接等标记），再提交。
	 * 每次 await 后核对轮次仍有效：清空或删群时撤下占位、不再提交，提交期间作废的 lane 交回 retire。
	 * @returns {Promise<{status: "sent" | "void" | "failed", message: string}>}
	 *   已提交（终态由 settleLane 处理）、轮次已作废，或提交失败（占位已写失败），以及占位的记录 ID
	 */
	async function speak(group, state, { member, partner }, marks, frame) {
		const id = group.id;
		const message = await logs.append(id, {
			kind: "member",
			partner: partner.id,
			name: partner.name,
			avatar: badge(partner).avatar,
			lane: member.lane,
			requestId: "",
			status: "running",
			...marks,
		});
		if (rounds.get(id) !== state) {
			if (groups().includes(group)) await logs.discard(id, message.id);
			return { status: "void", message: message.id };
		}
		state.speaking = { partner: partner.id, lane: member.lane, message: message.id };
		changed();
		let submitted = false;
		try {
			const record = await submit(member.lane, { ...frameOf(group, partner), ...frame });
			submitted = true;
			// 提交期间群被清空或删除，lane 已作废：交回去登记删除（运行中的先停下，终态后清理），不留孤立的会话文件。
			if (rounds.get(id) !== state) {
				if (!laneOf(member.lane)) await retire([member.lane]);
				return { status: "void", message: message.id };
			}
			// 终态可能先于响应到达：先到的终态已经结束了这一位，就不再改写。
			if (state.speaking?.message === message.id) {
				state.speaking.requestId ??= record.requestId;
				await logs.update(id, message.id, { requestId: state.speaking.requestId });
				if (state.stopped) cancel(member.lane);
			}
			void save();
			changed();
			return { status: "sent", message: message.id };
		} catch (error) {
			state.speaking = undefined;
			// 已经交给运行时、之后记录写不进去：这一轮不再跟踪它，先停下，免得它在后台接着跑、改文件。
			if (submitted) cancel(member.lane);
			if (rounds.get(id) !== state) return { status: "void", message: message.id };
			await logs.update(id, message.id, { status: "failed", failure: error.message });
			return { status: "failed", message: message.id };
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
	 * lane 的一轮结束：按群里进行中的是讨论、拟计划还是执行计划分别收尾。
	 * @param {object} event 运行时 terminal 事件
	 * @returns {Promise<void>}
	 */
	async function settleLane(event) {
		const owned = laneOf(event.sessionId);
		if (owned) await settleOn(owned.group, event);
	}

	/** 认领正在说的这位的终态；成员被移出时由 removePartner 按已停止直接调用。 */
	async function settleOn(group, event) {
		const state = rounds.get(group.id);
		const speaking = state?.speaking;
		if (!speaking || speaking.lane !== event.sessionId) return;
		if (speaking.requestId && speaking.requestId !== event.requestId) return;
		speaking.requestId = event.requestId;
		state.speaking = undefined;
		group.activeAt = now();
		if (state.kind === "division")
			return settleDivision(group, state, speaking, event).catch((error) => abandon(group, state, error));
		if (state.kind === "plan")
			return settleStep(group, state, speaking, event).catch((error) => abandon(group, state, error));
		// 讨论：取最后一条回复贴回群里（NO_REPLY 不留痕），记下结果后排下一位。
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
		} else await unspoken(group, speaking, event);
		settle(state.round, speaking.partner, result);
		if (state.stopped || state.superseded) return finish(group, "stopped");
		await advance(group.id);
	}

	/** 写下没说成的发言：取消为已停止，其余为失败或中断。 */
	function unspoken(group, speaking, event) {
		return logs.update(
			group.id,
			speaking.message,
			event.status === "cancelled"
				? { status: "stopped", requestId: event.requestId }
				: {
						status: event.status === "interrupted" ? "interrupted" : "failed",
						failure: event.failure?.message ?? "这位伙伴没能回答。",
						requestId: event.requestId,
					},
		);
	}

	/**
	 * 自动判断要不要分工：把这条消息交给负责人的模型判断。判为要分工就转入拟计划，其余（不分工、出错、超时、
	 * 判断期间又发了消息）照常讨论；判断期间停止时写结束行。轮次已作废（删群、清空、工作进程退出）时什么都不做。
	 */
	async function judgeTurn(group, state) {
		const entry = leaderOf(group);
		let divide = false;
		let failure;
		try {
			divide = await judge(
				{
					group: group.name,
					partner: entry.partner.id,
					leader: entry.partner.name,
					members: roster(group).map(({ partner }) => ({ name: partner.name, intro: partner.intro })),
					messages: state.history,
					request: state.message.text,
				},
				state.abort.signal,
			);
		} catch (error) {
			if (!state.abort.signal.aborted) failure = error.message;
		}
		if (rounds.get(group.id) !== state) return;
		if (state.stopped) return finish(group, "stopped");
		const decision = divide && !state.pending ? "divide" : "discuss";
		log({
			category: "group-auto-division",
			decision,
			...(failure && { failure }),
			...(state.pending && { superseded: true }),
		});
		if (decision === "discuss")
			return begin(group, state.pending, false, [...state.spoken, ...(state.pendingSpoken ?? [])]);
		// 先同步换成拟计划的轮次，之后发来的消息按补充处理，不会再落到判断上。
		const next = { kind: "division", request: state.message.text, notes: [], auto: true, source: state.message.id };
		rounds.set(group.id, next);
		changed();
		try {
			await logs.update(group.id, state.message.id, { division: "auto" });
			await propose(group, next, { history: state.history, message: state.message });
		} catch (error) {
			await abandon(group, next, error);
		}
	}

	/**
	 * 交给负责人拟计划：追加它的占位，拼上它没看过的群消息、任务与成员提交到它的 lane（按计划消息只读运行）。
	 * history 为追加任务之前的记录，message 为这次的任务或修改意见；revision 为重拟时的旧计划与修改意见。
	 */
	async function propose(group, state, { history, message, revision }) {
		if (rounds.get(group.id) !== state) return;
		const entry = leaderOf(group);
		if (!entry) return closeDivision(group, state, "quiet");
		const news = unseen(history, entry.member.seen, entry.partner.id);
		entry.member.seen = message.id;
		const { status } = await speak(
			group,
			state,
			entry,
			{ division: true },
			{
				input: divisionInput({
					group: group.name,
					messages: news.messages,
					first: news.first,
					request: state.request,
					members: roster(group).map(({ partner }) => ({
						name: partner.name,
						intro: partner.intro,
						writeMode: partner.writeMode,
					})),
					revision,
				}),
				spoken: message.text,
				division: true,
			},
		);
		if (status === "failed") await endDivision(group, state, "quiet");
	}

	/**
	 * 负责人拟计划的一轮结束：提交了分工就撤下占位、追加计划卡（草稿）；直接回答的按普通发言（NO_REPLY 不留痕）。
	 * 计划里的成员名字按当前成员换成伙伴 ID，已不在群里的那几步去掉。
	 */
	async function settleDivision(group, state, speaking, event) {
		let end = event.status === "cancelled" ? "stopped" : "quiet";
		if (event.status === "succeeded") {
			const snap = await snapshot(speaking.lane).catch(() => undefined);
			const proposal = divisionPlan(snap, event.requestId);
			const members = roster(group);
			const steps = (proposal?.steps ?? []).flatMap(({ member, task }) => {
				const found = members.find(({ partner }) => partner.name === member);
				return found ? [{ ...stepOf(found.partner), task, status: "pending" }] : [];
			});
			if (steps.length) {
				await logs.discard(group.id, speaking.message);
				const changes = await dirty(group.workspace).catch(() => undefined);
				await logs.append(group.id, {
					kind: "plan",
					leader: speaking.partner,
					request: state.request,
					summary: proposal.summary,
					steps,
					status: "draft",
					notes: state.notes,
					...(state.auto && { auto: true, source: state.source }),
					...(changes > 0 && { dirty: changes }),
				});
				end = "plan-ready";
			} else {
				const text = finalReply(snap, event.requestId);
				if (!text || silent(text)) await logs.discard(group.id, speaking.message);
				else await logs.update(group.id, speaking.message, { status: "spoke", text, requestId: event.requestId });
			}
		} else await unspoken(group, speaking, event);
		await endDivision(group, state, end);
	}

	/**
	 * 拟计划正常结束：自动安排的没出计划（负责人直接回答、没说话、失败或被停止）时补一行结束行，
	 * 让其他伙伴可以「继续讨论」；手动安排分工的没有结束行。
	 */
	async function endDivision(group, state, end) {
		if (state.auto && end !== "plan-ready" && rounds.get(group.id) === state)
			await logs.append(group.id, { kind: "round", end });
		closeDivision(group, state, end);
	}

	/** 拟计划结束：交还群的轮次并提醒。 */
	function closeDivision(group, state, end) {
		if (rounds.get(group.id) === state) rounds.delete(group.id);
		if (groups().includes(group)) {
			void save();
			finished(group, end);
		}
		changed();
	}

	/** 计划里一步的成员：伙伴 ID、名字与头像（成员被移出后计划卡仍能显示）。 */
	const stepOf = (partner) => ({ partner: partner.id, name: partner.name, avatar: badge(partner).avatar });

	/** 按当前内容改计划里的一步。 */
	const setStep = (id, planId, index, patch) =>
		logs.update(id, planId, (plan) => ({
			steps: plan.steps.map((step, at) => (at === index ? { ...step, ...patch } : step)),
		}));

	/**
	 * 执行下一步：取第一个等待中的步骤，拼原始任务、整份计划、前面的交接与文件、用户补充交给这一步的成员；没有了就完成。
	 * 这一步的成员已不在群里时记失败并暂停，由用户重试（先换人不行，计划已开始）、跳过或停止。
	 */
	async function proceed(group, state) {
		const id = group.id;
		const history = await logs.read(id);
		if (rounds.get(id) !== state) return;
		const plan = history.find((message) => message.id === state.plan);
		if (!plan || state.stopped) return closePlan(group, state, "stopped");
		const index = plan.steps.findIndex((step) => step.status === "pending");
		if (index === -1) return closePlan(group, state, "done");
		state.index = index;
		const step = plan.steps[index];
		const entry = roster(group).find(({ partner }) => partner.id === step.partner);
		if (!entry) {
			await setStep(id, plan.id, index, { status: "failed", failure: "这位伙伴已不在群里。" });
			return pausePlan(group, state);
		}
		await setStep(id, plan.id, index, { status: "running", failure: undefined });
		if (rounds.get(id) !== state) return;
		if (state.stopped) return closePlan(group, state, "stopped");
		const handoffs = plan.steps.slice(0, index).flatMap((item, at) => {
			if (item.status !== "done") return [];
			const message = history.find((entry) => entry.id === item.message);
			return [{ index: at, name: item.name, text: message?.text ?? "", files: message?.files ?? [] }];
		});
		entry.member.seen = history.at(-1)?.id;
		const { status, message } = await speak(
			group,
			state,
			entry,
			{ step: { plan: plan.id, index } },
			{
				input: stepInput({
					group: group.name,
					request: plan.request,
					summary: plan.summary,
					steps: plan.steps,
					index,
					handoffs,
					notes: plan.notes,
				}),
			},
		);
		if (status !== "failed") return;
		await setStep(id, plan.id, index, { status: "failed", message });
		await pausePlan(group, state);
	}

	/**
	 * 计划里一步的成员说完：成功时最后一条回复作交接（不按 NO_REPLY 撤下）、记下改过的文件，接着下一步；
	 * 取消时停下整份计划；失败时暂停，等用户重试、跳过或停止。
	 */
	async function settleStep(group, state, speaking, event) {
		const id = group.id;
		const index = state.index;
		if (event.status === "succeeded") {
			const snap = await snapshot(speaking.lane).catch(() => undefined);
			const files = stepFiles(snap, event.requestId);
			await logs.update(id, speaking.message, {
				status: "spoke",
				text: finalReply(snap, event.requestId) ?? "（没有写交接）",
				requestId: event.requestId,
				...(files.length && { files }),
			});
			await setStep(id, state.plan, index, { status: "done", message: speaking.message });
			if (state.stopped) return closePlan(group, state, "stopped");
			return proceed(group, state);
		}
		await unspoken(group, speaking, event);
		const stopped = event.status === "cancelled" || state.stopped;
		await setStep(id, state.plan, index, {
			status: event.status === "cancelled" ? "stopped" : "failed",
			message: speaking.message,
		});
		if (stopped) return closePlan(group, state, "stopped");
		await pausePlan(group, state);
	}

	/** 某步失败：计划暂停，轮次留着（讨论与新的分工仍要等），由用户重试、跳过或停止。 */
	async function pausePlan(group, state) {
		if (rounds.get(group.id) !== state) return;
		state.paused = true;
		await logs.update(group.id, state.plan, { status: "paused" });
		void save();
		finished(group, "plan-paused");
		changed();
	}

	/** 计划结束：done 全部做完，stopped 被停下（进行中或刚标为进行中的那步记已停止）；写一条结束行。 */
	async function closePlan(group, state, outcome) {
		const id = group.id;
		if (groups().includes(group) && rounds.get(id) === state) {
			await logs.update(id, state.plan, (plan) => ({
				status: outcome,
				steps: plan.steps.map((step) => (step.status === "running" ? { ...step, status: "stopped" } : step)),
			}));
			await logs.append(id, { kind: "round", end: outcome === "done" ? "plan-done" : "stopped" });
			group.activeAt = now();
			void save();
			finished(group, outcome === "done" ? "plan-done" : "stopped");
		}
		if (rounds.get(id) === state) rounds.delete(id);
		changed();
	}

	/** 停下一个群正在进行的轮次；正在说的那位停下后由终态结束本轮。 */
	function halt(group) {
		const state = rounds.get(group.id);
		if (!state) return;
		state.stopped = true;
		// 失败暂停的计划没有在跑的成员，直接停下。
		if (state.paused) {
			void closePlan(group, state, "stopped").catch((error) => abandon(group, state, error));
			return;
		}
		// 判断中：中止判断，由 judgeTurn 写结束行。
		if (state.kind === "judging") state.abort.abort();
		if (state.kind === "discussion") {
			// 停止也作废停止前插话攒下的新一轮；停止之后再发的消息另记，结束后照常开。
			state.superseded = false;
			state.pending = undefined;
			state.pendingSpoken = undefined;
			stopRound(state.round);
		}
		// 还没提交到运行时的，由 speak 在提交返回后停下；没有正在说的，advance、proceed 取下一位或下一步前结束。
		if (state.speaking) cancel(state.speaking.lane);
	}

	/** 开始或继续执行计划：占用群的轮次后逐步执行。 */
	function run(group, state) {
		void proceed(group, state).catch((error) => abandon(group, state, error));
	}

	/**
	 * 分工的后台步骤出错（如群聊记录写盘失败）时收尾：轮次仍是这一个就停下正在说的成员，
	 * 执行中的计划尽量标已停止并写结束行，拟计划尽量把占位标失败；收尾再出错也交还轮次，
	 * 免得群一直显示进行中、点停止也没有反应。
	 */
	async function abandon(group, state, error) {
		log({ category: state.kind === "plan" ? "group-plan-failed" : "group-division-failed", reason: error.message });
		if (rounds.get(group.id) !== state) return;
		const speaking = state.speaking;
		state.speaking = undefined;
		try {
			if (speaking) {
				cancel(speaking.lane);
				await logs.update(group.id, speaking.message, { status: "failed", failure: error.message });
			}
			if (state.kind === "plan") await closePlan(group, state, "stopped");
			else closeDivision(group, state, "quiet");
		} catch (failure) {
			log({ category: "group-abandon-failed", reason: failure.message });
		} finally {
			if (rounds.get(group.id) === state) {
				rounds.delete(group.id);
				changed();
			}
		}
	}

	/** 群里已有轮次时的说明：讨论中（含判断要不要分工）或分工中。 */
	const busyOf = (id) => (["discussion", "judging"].includes(rounds.get(id)?.kind) ? busyText : planBusyText);

	/** 核对能交给伙伴：伙伴资料可读、群里至少 2 位。 */
	function ready(group) {
		if (partners.unavailable()) throw new Error(partners.unavailable());
		if (roster(group).length < groupLimits.minMembers) throw new Error(shortText);
	}

	/** 核对消息正文。 */
	function checkedText(text) {
		if (typeof text !== "string" || !text.trim() || text.length > inputLimit)
			throw new Error(`请输入有效的消息，最多 ${inputLimit} 字符。`);
		return text.trim();
	}

	/**
	 * 先占住群的轮次再做异步准备，期间别的入口（继续讨论、另一次操作）看到群已忙；准备失败时交还。
	 * @returns {Promise<unknown>} task 的结果
	 */
	async function claim(group, state, task) {
		if (rounds.has(group.id)) throw new Error(busyOf(group.id));
		rounds.set(group.id, state);
		changed();
		try {
			return await task();
		} catch (error) {
			if (rounds.get(group.id) === state) rounds.delete(group.id);
			changed();
			throw error;
		}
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
		 * lane 当作会话时的归属：权限按伙伴当前的档（D2），「本群内」的允许记在群上，全群成员共用。
		 * @param {string} id 会话 ID
		 * @returns {object | undefined} { id, workspace, writeMode, toolAllows, partner, group, name }，不是 lane 或伙伴已删除时为空
		 */
		laneOwner(id) {
			const owned = laneOf(id);
			const partner = owned && partners.get(owned.member.partner);
			if (!partner) return undefined;
			const { group } = owned;
			return {
				id,
				workspace: group.workspace,
				writeMode: partner.writeMode,
				partner: partner.id,
				name: partner.name,
				group: group.id,
				get toolAllows() {
					return group.toolAllows;
				},
				set toolAllows(value) {
					group.toolAllows = value;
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
		 * @returns {object[]} { id, name, workspaceId, members: 伙伴摘要, count, lanes: 成员隐藏会话, leader: 负责人,
		 *   autoDivide: 是否自动安排分工, activeAt, busy }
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
						leader: leaderOf(group)?.partner.id,
						autoDivide: group.autoDivide !== false,
						activeAt: group.activeAt,
						// 计划失败暂停时在等用户，不算忙。
						busy: rounds.has(group.id) && !rounds.get(group.id).paused,
					};
				})
				.sort((left, right) => right.activeAt - left.activeAt),
		/**
		 * 选中的群的视图。
		 * @param {string} id 群 ID
		 * @param {(workspaceId: string) => string} title 工作区在侧栏的名字
		 * @returns {object | undefined} 群视图：成员、负责人、进行中的轮次（mode 为 discussion、division 或 plan，
		 *   paused 为计划失败暂停）、谁在说与接下来、记录版本与不能发言的原因
		 */
		view(id, title) {
			const group = groups().find((item) => item.id === id);
			if (!group) return undefined;
			const state = rounds.get(id);
			const members = roster(group);
			// 开放接话的后几圈，没有新内容的成员轮到时会跳过，不列在「接下来」里。
			const queued = state?.round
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
				leader: leaderOf(group)?.partner.id,
				running: Boolean(state),
				...(state && { mode: state.kind }),
				...(state?.paused && { paused: true }),
				revision: revisions.get(id) ?? 0,
				...(state?.speaking && { speaking: state.speaking.partner }),
				...(state?.round && { next: [...new Set(queued)].filter((partner) => partner !== state.speaking?.partner) }),
				// 伙伴资料读不出时成员都取不到，写明真正的原因，不说「不足 2 位」。
				...((partners.unavailable() || members.length < groupLimits.minMembers) && {
					blocked: partners.unavailable() ?? shortText,
				}),
			};
		},
		/**
		 * 新建或修改群。工作区只在新建时设定；成员有变化时进行中的轮次须先结束。
		 * @param {{id?: string, name: string, members: string[], leader?: string, autoDivide?: boolean, workspace?: object}} input
		 *   群名、成员（伙伴 ID）、负责人（不是成员或缺省时为第一位）、是否自动安排分工（缺省为开）与新建时的工作区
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
				if (!same && rounds.has(existing.id)) throw new Error(busyOf(existing.id));
				existing.name = fields.name;
				if (fields.leader) existing.leader = fields.leader;
				else delete existing.leader;
				if (fields.autoDivide === false) existing.autoDivide = false;
				else delete existing.autoDivide;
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
					...(fields.leader && { leader: fields.leader }),
					...(fields.autoDivide === false && { autoDivide: false }),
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
			return {
				id: group.id,
				name: group.name,
				members: group.members.map(({ partner }) => partner),
				leader: leaderOf(group)?.partner.id,
				autoDivide: group.autoDivide !== false,
			};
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
			// 清空记录等于重新开始：「本群内」的允许一并失效。
			delete group.toolAllows;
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
		 * 没 @ 人且群开着自动安排分工时，先交给负责人的模型判断要不要分工；判断期间又发的消息让判断作罢，一起照常讨论。
		 * 有分工时另走：拟计划或执行中的消息只记下并带给之后的步骤；有计划草稿时当作修改意见，旧计划标已重拟，交给负责人重拟。
		 * @param {string} id 群 ID
		 * @param {string} text 消息
		 * @returns {Promise<object>} 写入的用户消息
		 */
		send(id, text) {
			return serial(id, async () => {
				const group = find(id);
				const body = checkedText(text);
				ready(group);
				const members = roster(group);
				const mentions = mentionsOf(
					body,
					members.map(({ partner }) => ({ partner: partner.id, name: partner.name })),
				);
				const state = rounds.get(id);
				if (state?.kind === "judging") {
					// 先同步记下并中止判断，再写记录：写盘期间判断回来也会按讨论开轮并带上这条；
					// 讨论读记录时会等排队中的写入，第一位成员同样看得到它。
					state.pending = merged(state.pending, mentions);
					state.pendingSpoken = [...(state.pendingSpoken ?? []), body];
					state.abort.abort();
					const message = await appendUser(group, body, mentions);
					void save();
					return message;
				}
				if (state && state.kind !== "discussion") {
					const message = await appendUser(group, body, mentions, "note");
					if (state.kind === "division") state.notes.push(message.text);
					else await logs.update(id, state.plan, (plan) => ({ notes: [...plan.notes, message.text] }));
					void save();
					return message;
				}
				if (!state) {
					const history = await logs.read(id);
					const plan = draftOf(history);
					if (plan) {
						// 自动安排的草稿重拟后仍可改为讨论。
						const revising = {
							kind: "division",
							request: plan.request,
							notes: [...plan.notes],
							...(plan.auto && { auto: true, source: plan.source }),
						};
						return claim(group, revising, async () => {
							await logs.update(id, plan.id, { status: "revised" });
							const message = await appendUser(group, body, mentions, "revision");
							revising.notes.push(message.text);
							void save();
							void propose(group, revising, {
								history,
								message,
								revision: { summary: plan.summary, steps: plan.steps, feedback: message.text },
							}).catch((error) => abandon(group, revising, error));
							return message;
						});
					}
					// 没 @ 人：先交给负责人的模型判断要不要分工（D1、D4）。
					if (group.autoDivide !== false && !mentions.all && !mentions.partners.length) {
						const judging = { kind: "judging", history, spoken: [], abort: new AbortController() };
						return claim(group, judging, async () => {
							const message = await appendUser(group, body, mentions);
							judging.message = message;
							judging.spoken.push(message.text);
							void save();
							void judgeTurn(group, judging).catch((error) => {
								log({ category: "group-round-failed", reason: error.message });
								if (rounds.get(id) === judging) {
									rounds.delete(id);
									changed();
								}
							});
							return message;
						});
					}
				}
				const message = await appendUser(group, body, mentions);
				const current = rounds.get(id);
				if (current) {
					// 这期间的新消息合起来记在 pending 上，本轮结束时按它们另开一轮（D4）。
					current.pending = merged(current.pending, mentions);
					current.pendingSpoken = [...(current.pendingSpoken ?? []), message.text];
					// 还在进行的：剩下的不再排，正在说的这位说完（或 advance 取不到下一位）就换新话题。
					// 已停止的：等被停下的那位真正结束、写完「这一轮已停止」再开，不与它的收尾交错。
					if (!current.stopped) {
						current.superseded = true;
						stopRound(current.round);
					}
				} else begin(group, mentions, false, [message.text]);
				void save();
				return message;
			});
		},
		/**
		 * 安排分工：把这条消息作为任务交给负责人拟计划（D1）。群里有进行中的轮次或计划草稿时不行。
		 * @param {string} id 群 ID
		 * @param {string} text 任务
		 * @returns {Promise<object>} 写入的用户消息
		 */
		divide(id, text) {
			return serial(id, async () => {
				const group = find(id);
				const body = checkedText(text);
				ready(group);
				const state = { kind: "division", request: body, notes: [] };
				return claim(group, state, async () => {
					const history = await logs.read(id);
					if (draftOf(history)) throw new Error(draftText);
					const message = await appendUser(group, body, noMentions, "request");
					void save();
					void propose(group, state, { history, message }).catch((error) => abandon(group, state, error));
					return message;
				});
			});
		},
		/**
		 * 开始前调整计划：换人、改说明、删步（D2）。不能加步；顺序由渲染层保持。
		 * @param {string} id 群 ID
		 * @param {string} planId 计划的记录 ID
		 * @param {{partner: string, task: string}[]} steps 调整后的各步，至少一步
		 * @returns {Promise<object>} 修改后的计划
		 */
		editPlan(id, planId, steps) {
			return serial(id, async () => {
				const group = find(id);
				if (partners.unavailable()) throw new Error(partners.unavailable());
				const members = roster(group);
				if (!Array.isArray(steps) || !steps.length) throw new Error("至少留一步。");
				const checked = steps.map((step, index) => {
					const found = members.find(({ partner }) => partner.id === step?.partner);
					if (!found) throw new Error(`第 ${index + 1} 步的伙伴不在群里，请换人。`);
					const task = typeof step.task === "string" ? step.task.trim() : "";
					if (!task || [...task].length > divisionLimits.task)
						throw new Error(`第 ${index + 1} 步的说明不能为空，最多 ${divisionLimits.task} 字。`);
					return { ...stepOf(found.partner), task, status: "pending" };
				});
				const plan = await logs.update(id, planId, (entry) => {
					if (entry.kind !== "plan" || entry.status !== "draft") throw new Error(planGoneText);
					if (checked.length > entry.steps.length) throw new Error("计划不能加步。");
					return { steps: checked };
				});
				if (!plan) throw new Error(planGoneText);
				return plan;
			});
		},
		/**
		 * 取消计划草稿；之后的消息恢复为普通群聊。
		 * @param {string} id 群 ID
		 * @param {string} planId 计划的记录 ID
		 * @returns {Promise<void>}
		 */
		cancelPlan(id, planId) {
			return serial(id, async () => {
				find(id);
				const plan = await logs.update(id, planId, (entry) => {
					if (entry.kind !== "plan" || entry.status !== "draft") throw new Error(planGoneText);
					return { status: "cancelled" };
				});
				if (!plan) throw new Error(planGoneText);
			});
		},
		/**
		 * 改为讨论：放弃自动安排的计划草稿，伙伴们按开放接话讨论原消息（D3）。
		 * 拟这份计划的负责人已看过原消息，把它的已读位置退回原消息之前，讨论时它也能看到。
		 * @param {string} id 群 ID
		 * @param {string} planId 计划的记录 ID
		 * @returns {Promise<void>}
		 */
		discussPlan(id, planId) {
			return serial(id, async () => {
				const group = find(id);
				ready(group);
				if (rounds.has(id)) throw new Error(busyOf(id));
				const history = await logs.read(id);
				const plan = await logs.update(id, planId, (entry) => {
					if (entry.kind !== "plan" || entry.status !== "draft") throw new Error(planGoneText);
					if (!entry.auto) throw new Error("只有自动安排的计划可以改为讨论。");
					return { status: "cancelled", discussed: true };
				});
				if (!plan) throw new Error(planGoneText);
				const leader = group.members.find(({ partner }) => partner === plan.leader);
				const index = history.findIndex((message) => message.id === plan.source);
				// 原消息已不在记录里时不动已读位置。
				if (leader && index > 0) leader.seen = history[index - 1].id;
				else if (leader && index === 0) delete leader.seen;
				// 「继续讨论」不走串行，读写记录期间可能已经开了一轮。
				if (!rounds.has(id)) begin(group, undefined, false, [plan.request]);
				void save();
			});
		},
		/**
		 * 开始执行计划草稿：每步做完自动交给下一位（D2）。各步的伙伴须还在群里。
		 * @param {string} id 群 ID
		 * @param {string} planId 计划的记录 ID
		 * @returns {Promise<void>}
		 */
		startPlan(id, planId) {
			return serial(id, async () => {
				const group = find(id);
				ready(group);
				const state = { kind: "plan", plan: planId };
				await claim(group, state, async () => {
					const members = roster(group);
					const plan = await logs.update(id, planId, (entry) => {
						if (entry.kind !== "plan" || entry.status !== "draft") throw new Error(planGoneText);
						const gone = entry.steps.findIndex((step) => !members.some(({ partner }) => partner.id === step.partner));
						if (gone !== -1) throw new Error(`第 ${gone + 1} 步的伙伴已不在群里，请先换人。`);
						return { status: "running" };
					});
					if (!plan) throw new Error(planGoneText);
				});
				void save();
				run(group, state);
			});
		},
		/**
		 * 处理失败暂停的计划：retry 重新做这一步，skip 跳过它接着下一步，stop 停下整份计划（D2）。
		 * @param {string} id 群 ID
		 * @param {string} planId 计划的记录 ID
		 * @param {"retry" | "skip" | "stop"} action 处理方式
		 * @returns {Promise<void>}
		 */
		resolvePlan(id, planId, action) {
			return serial(id, async () => {
				const group = find(id);
				const state = rounds.get(id);
				if (state?.kind !== "plan" || state.plan !== planId || !state.paused) throw new Error(waitingText);
				if (!["retry", "skip", "stop"].includes(action)) throw new Error("请选择重试、跳过或停止。");
				if (action === "stop") {
					state.stopped = true;
					return closePlan(group, state, "stopped").catch((error) => abandon(group, state, error));
				}
				ready(group);
				await setStep(id, planId, state.index, { status: action === "retry" ? "pending" : "skipped" });
				await logs.update(id, planId, { status: "running" });
				state.paused = false;
				changed();
				run(group, state);
			});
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
			if (rounds.has(id)) throw new Error(busyOf(id));
			ready(group);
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
				// 正在说的是它：lane 移出后收不到归属，这里直接按已停止收尾（讨论排下一位，拟计划与执行计划停下）。
				const speaking = state?.speaking;
				if (speaking?.partner === partnerId) {
					cancel(speaking.lane);
					void settleOn(group, { sessionId: speaking.lane, requestId: speaking.requestId, status: "cancelled" }).catch(
						(error) => log({ category: "group-round-failed", reason: error.message }),
					);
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
		 * 工作进程退出：进行中的轮次收不到终态，正在说的标中断后结束本轮；执行中的计划停下，进行中的那步标中断。
		 * @returns {Promise<void>}
		 */
		async interrupt() {
			for (const [id, state] of [...rounds]) {
				const group = groups().find((item) => item.id === id);
				rounds.delete(id);
				if (state.kind === "judging") state.abort.abort();
				if (!group) continue;
				if (state.speaking) await logs.update(id, state.speaking.message, { status: "interrupted" }).catch(() => {});
				if (state.kind === "plan")
					await logs
						.update(id, state.plan, (plan) => ({
							status: "stopped",
							steps: plan.steps.map((step) => (step.status === "running" ? { ...step, status: "interrupted" } : step)),
						}))
						.catch(() => {});
				// 拟计划没有结束行，负责人的占位标中断即可。
				if (state.kind !== "division") await logs.append(id, { kind: "round", end: "stopped" }).catch(() => {});
			}
			changed();
		},
	};
}
