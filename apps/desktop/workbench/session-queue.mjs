import { randomUUID } from "node:crypto";

const queueLimit = 20;
const inputLimit = 16000;

function validInput(input) {
	if (typeof input !== "string" || !input.trim() || input.length > inputLimit) {
		throw new Error(`请输入有效任务说明，最多 ${inputLimit} 字符`);
	}
	return input;
}

/**
 * 批准标记是否有效：指向计划所在请求与提交计划的调用。
 * @param {unknown} approve 排队消息的 approve 字段
 * @returns {boolean} 是否有效
 */
function validApprove(approve) {
	return typeof approve?.requestId === "string" && typeof approve.toolCallId === "string";
}

/**
 * 通话标记是否有效。
 * @param {unknown} spoken 排队消息的 spoken 字段 @returns {boolean} 是否有效
 */
function validSpoken(spoken) {
	return typeof spoken?.call === "string" && Boolean(spoken.call) && typeof spoken.said === "string";
}

/**
 * 补记的回答是否有效：有它的排队项是已经答完的一问一答，派发时直接写进会话，不调模型。
 * @param {unknown} reply 排队消息的 reply 字段 @returns {boolean} 是否有效
 */
function validReply(reply) {
	return (
		typeof reply?.text === "string" &&
		Boolean(reply.text.trim()) &&
		Number.isSafeInteger(reply.startedAt) &&
		Number.isSafeInteger(reply.endedAt) &&
		reply.endedAt >= reply.startedAt
	);
}

/** 读取会话记录中的有效排队消息。@param owner 会话记录 @returns 排队消息 */
export function storedQueue(owner) {
	return (Array.isArray(owner?.queue) ? owner.queue : []).filter(
		(item) =>
			typeof item?.id === "string" &&
			typeof item.input === "string" &&
			(item.skill === undefined || typeof item.skill === "string") &&
			(item.plan === undefined || item.plan === true) &&
			(item.approve === undefined || validApprove(item.approve)) &&
			(item.agent === undefined || typeof item.agent === "string") &&
			(item.spoken === undefined || validSpoken(item.spoken)) &&
			(item.reply === undefined || (validSpoken(item.spoken) && validReply(item.reply))) &&
			(item.attachments === undefined || Array.isArray(item.attachments)),
	);
}

/**
 * 等着发给模型的排队消息，不含补记项：那些一有空就写进会话，不显示、不占条数，也不算没做完的事。
 * @param {object} owner 会话记录 @returns {object[]} 排队消息
 */
export const waitingMessages = (owner) => storedQueue(owner).filter(({ reply }) => !reply);

/**
 * 会话排队消息：运行、待批准或压缩中发送的消息先在本机排队，当前任务结束后按顺序发送。
 * 用户停止运行、工作进程退出或应用重启后暂停，点继续或再次发送时恢复。
 * @param {object} host 宿主能力
 * @param {(id: string) => object | undefined} host.find 按 ID 取会话记录
 * @param {() => object[]} host.list 全部会话记录
 * @param {() => Promise<void>} host.persist 保存全部会话记录
 * @param {(id: string, item: {input: string, attachments?: object[]}) => Promise<object>} host.submit 直接提交给运行时
 * @param {(id: string, item: {input: string, spoken: object, reply: object}) => Promise<object>} [host.append] 把已经答完的一问一答写进会话，不调模型
 * @param {(id: string, runId: string, item: object) => Promise<void>} host.steer 向当前运行插话，排入执行体后兑现
 * @param {(runId: string) => void} [host.urge] 插话已排入执行体：让这次运行里正在等的命令先交回，插话随即送达
 * @param {(id: string, runId: string) => Promise<unknown>} [host.cancel] 取消会话当前的运行，供「停止并发送」使用
 * @param {() => void} [host.changed] 插话或「停止并发送」的状态变了，用于刷新界面
 * @param {(id: string) => {runId: string} | undefined} host.running 会话当前运行中的请求
 * @param {(id: string) => boolean} host.busy 会话是否有运行、排队、待批准或压缩中的任务
 * @param {(id: string, text: string) => void} host.notify 向界面发送错误提示
 * @param {(action: () => Promise<unknown>) => Promise<unknown>} host.serialize 与其他会话变更同序执行
 * @param {() => boolean} [host.open] 能否派发（企业登录关卡开放）；不能时队首留着、不暂停，开放后由宿主逐个会话 schedule
 * @param {number} [host.gather] 连发的插话里还有没排入的（如附件读得慢），最多等这么多毫秒再一起送
 * @returns {object} 队列操作
 */
export function createSessionQueue({
	find,
	list,
	persist,
	submit,
	append,
	steer,
	urge = () => {},
	cancel,
	changed = () => {},
	running,
	busy,
	notify,
	serialize,
	open = () => true,
	gather = 3000,
}) {
	// 已交给运行时、尚未确认送达的插话，只在本次运行期间有效。queued 为已排入执行体：只有这时让命令交回，
	// 下一次模型请求才一定带着它；附件还在读取时就让，模型会先走一步。
	const steering = new Map();
	// 「停止并发送」的一次性意图（会话 ID → 运行编号与消息）：那次运行结束时不暂停队列，直接发这一条。
	const intents = new Map();
	// 界面正在行内编辑的消息（会话 ID → 消息 ID），编辑结束前不派发，避免把修改前的原文发出。
	const editing = new Map();
	// 用户点停止的次数（会话 ID → 次数）：消息受理要先存附件，这期间点了停止的，受理时按停止处理。
	const stops = new Map();

	function owner(id) {
		const found = find(id);
		if (!found) throw new Error("没有找到对应的本机会话。");
		return found;
	}

	async function save(record, queue, paused) {
		const before = { queue: record.queue, paused: record.queuePaused };
		if (queue.length) record.queue = queue;
		else delete record.queue;
		if (paused && queue.length) record.queuePaused = true;
		else delete record.queuePaused;
		try {
			await persist();
		} catch (error) {
			record.queue = before.queue;
			record.queuePaused = before.paused;
			throw error;
		}
	}

	/** 消息已经交出去，移出队列。写盘失败也不放回来，否则这一轮结束后会再发一遍。@param {object} record 会话记录 @param {string} itemId 排队消息 ID @returns {Promise<void>} */
	async function leave(record, itemId) {
		const queue = storedQueue(record).filter(({ id }) => id !== itemId);
		await save(record, queue, record.queuePaused).catch(() => {
			if (queue.length) record.queue = queue;
			else delete record.queue;
		});
	}

	function item(record, itemId) {
		const found = storedQueue(record).find(({ id }) => id === itemId);
		if (!found) throw new Error("这条排队消息已发送或已删除。");
		if (steering.has(itemId)) throw new Error("这条消息正在插话，送达后会从队列移除。");
		return found;
	}

	async function dispatch(id) {
		const record = find(id);
		const [next] = storedQueue(record);
		// 关卡未开放时不派发也不改状态：靠提交失败来拦会把队列持久化成暂停，重新登录后永远停住。
		// 补记项不跑模型，暂停时也照常写进去，遇到要跑模型的才停。
		if (!next || (record.queuePaused && !next.reply) || busy(id) || !open() || editing.get(id) === next.id) return;
		try {
			await (next.reply ? append(id, next) : submit(id, next));
		} catch (error) {
			// 提交途中关卡关上了（退出登录、身份到期）：只是暂缓，队列原样留着，重新开放后再派发。
			if (!open()) return;
			// 补记时别的一轮抢先开始了：等它结束再写，不算失败。
			if (next.reply && busy(id)) return;
			// 队首保留，暂停后由用户处理，避免反复失败。
			await save(record, storedQueue(record), true).catch(() => {});
			notify(id, `${next.reply ? "通话内容没能记进会话" : "排队消息未能发送"}：${error?.message ?? "请稍后重试"}`);
			return;
		}
		await leave(record, next.id);
		// 补记写完就结束了，没有终态来带出下一条。
		if (next.reply) await dispatch(id);
	}

	function schedule(id) {
		void serialize(() => dispatch(id)).catch(() => {});
	}

	/**
	 * 把排队消息作为插话送入当前运行。送达前保留在队列中。
	 * @param {string} id 会话 ID
	 * @param {string} itemId 排队消息 ID
	 * @returns {Promise<void>}
	 */
	async function deliver(id, itemId) {
		const record = owner(id);
		const current = item(record, itemId);
		if (current.skill) throw new Error("选用技能的消息会单独运行，无法作为插话发送。");
		// 插话会并进正在进行的另一种运行：计划消息可能被直接执行，批准消息拿不到计划全文。
		if (current.plan) throw new Error("计划模式的消息会单独运行，无法作为插话发送。");
		if (current.approve) throw new Error("批准计划的消息会单独运行，无法作为插话发送。");
		if (current.agent) throw new Error("点名子代理的消息会单独运行，无法作为插话发送。");
		// 插话一律按用户亲口说的算，而它的说明是通话模型整理的。
		if (current.spoken) throw new Error("通话里交来的事会单独运行，无法作为插话发送。");
		const run = running(id);
		if (!run) throw new Error("当前没有运行中的任务，无法插话。");
		const entry = { session: id, runId: run.runId, queued: false };
		steering.set(itemId, entry);
		changed();
		try {
			entry.sending = Promise.resolve(steer(id, run.runId, current));
			await entry.sending;
		} catch (error) {
			if (steering.get(itemId) === entry) steering.delete(itemId);
			changed();
			throw error;
		}
		entry.queued = true;
		// 连发的几条一起送：同一次运行里还有没排入的，稍等它有结果再让命令交回。
		const others = [...steering.values()].filter(({ runId, queued }) => runId === run.runId && !queued);
		if (others.length) {
			let timer;
			const late = new Promise((resolve) => (timer = setTimeout(resolve, gather)));
			await Promise.race([Promise.allSettled(others.map(({ sending }) => sending)), late]);
			clearTimeout(timer);
		}
		if (steering.get(itemId) === entry) urge(run.runId);
	}

	return {
		/**
		 * 会话空闲且队列为空时直接提交，否则加入队尾；暂停中的队列随之恢复。
		 * @param {object} record 会话记录
		 * @param {string} input 消息原文
		 * @param {object[]} attachments 附件引用
		 * @param {string} [skill] 本次技能
		 * @param {{plan?: true, approve?: {requestId: string, toolCallId: string}, agent?: string, spoken?: {call: string, said: string}, steer?: boolean, stops?: number}} [marks]
		 *   计划消息或批准消息的标记、点名的子代理与通话标记，发出时确定；steer 为直接插进正在进行的这一轮，stops 为开始受理时的停止次数
		 * @returns {Promise<object>} 运行时请求记录，或 {queued: 排队消息 ID}
		 */
		async accept(
			record,
			input,
			attachments = [],
			skill,
			{ plan, approve, agent, spoken, steer: direct, stops: seen } = {},
		) {
			validInput(input);
			const queue = storedQueue(record);
			const marks = {
				...(plan === true && { plan: true }),
				...(approve && { approve }),
				...(typeof agent === "string" && agent && { agent }),
				...(spoken && { spoken }),
			};
			// 受理途中用户点了停止：那时队列里还没有这一条，停止管不到它，在这里按暂停入队。
			const stopped = seen !== undefined && seen !== (stops.get(record.id) ?? 0);
			if (!stopped && !busy(record.id) && !queue.length && !record.queuePaused)
				return submit(record.id, { input, attachments, skill, ...marks });
			if (waitingMessages(record).length >= queueLimit)
				throw new Error(`排队消息最多 ${queueLimit} 条，请等待当前任务结束。`);
			const queued = {
				id: randomUUID(),
				input,
				...(attachments.length && { attachments }),
				...(skill && { skill }),
				...marks,
				createdAt: Date.now(),
			};
			await save(record, [...queue, queued], stopped);
			if (stopped) return { queued: queued.id };
			if (!busy(record.id)) schedule(record.id);
			// 先落盘再插话：进程这时退出也不丢。不等它排入，附件读得慢时不挡别的操作；没插成的留在队列里照常发。
			else if (direct && running(record.id)) void deliver(record.id, queued.id).catch(() => {});
			return { queued: queued.id };
		},
		/**
		 * 补记一轮已经答完的问答：会话空闲、前面没有等着的就马上写进去，否则排在队尾，先后就是说话的先后。
		 * 不恢复暂停的队列，也不受条数限制。
		 * @param {object} record 会话记录 @param {{input: string, spoken: {call: string, said: string}, reply: {text: string, startedAt: number, endedAt: number}}} turn 问答
		 * @returns {Promise<object>} 请求记录，或 {queued: 排队编号}
		 */
		async record(record, { input, spoken, reply }) {
			validInput(input);
			if (!validSpoken(spoken) || !validReply(reply)) throw new Error("补记的对话内容无效。");
			const queue = storedQueue(record);
			if (!busy(record.id) && !queue.length) return append(record.id, { input, spoken, reply });
			const queued = { id: randomUUID(), input, spoken, reply, createdAt: Date.now() };
			await save(record, [...queue, queued], record.queuePaused);
			if (!busy(record.id)) schedule(record.id);
			return { queued: queued.id };
		},
		/**
		 * 行内编辑排队消息：替换文字，只保留指定的附件，位置不变。
		 * @param {string} id 会话 ID
		 * @param {string} itemId 排队消息 ID
		 * @param {string} input 新的原文
		 * @param {string[]} keep 保留的附件 ID
		 * @returns {Promise<object[]>} 被移除的附件
		 */
		async edit(id, itemId, input, keep) {
			validInput(input);
			if (!Array.isArray(keep)) throw new Error("附件列表无效。");
			const record = owner(id);
			const current = item(record, itemId);
			// 批准消息的原话固定，计划全文在发出时附上。
			if (current.approve) throw new Error("批准计划的消息不能编辑。");
			const attachments = (current.attachments ?? []).filter((ref) => keep.includes(ref.id));
			const next = { ...current, input };
			if (attachments.length) next.attachments = attachments;
			else delete next.attachments;
			await save(
				record,
				storedQueue(record).map((entry) => (entry.id === itemId ? next : entry)),
				record.queuePaused,
			);
			if (editing.get(id) === itemId) {
				editing.delete(id);
				schedule(id);
			}
			return (current.attachments ?? []).filter((ref) => !keep.includes(ref.id));
		},
		/**
		 * 从队列取出一条消息，用于删除或转为侧边追问。
		 * @param {string} id 会话 ID
		 * @param {string} itemId 排队消息 ID
		 * @returns {Promise<object>} 取出的消息
		 */
		async take(id, itemId) {
			const record = owner(id);
			const current = item(record, itemId);
			if (editing.get(id) === itemId) editing.delete(id);
			await save(
				record,
				storedQueue(record).filter((entry) => entry.id !== itemId),
				record.queuePaused,
			);
			// 它后面可能是补记：没有别的会带出它，界面上又看不到。
			schedule(id);
			return current;
		},
		/**
		 * 把取出后未能使用的消息放回队首。
		 * @param {string} id 会话 ID
		 * @param {object} entry 之前取出的消息
		 * @param {boolean} [paused] 要不要停着：取走最后一条时暂停随之清掉，放回时由调用方说明。取出之后新加的暂停（如工作进程退出）照样留着
		 * @returns {Promise<void>}
		 */
		async restore(id, entry, paused = false) {
			const record = owner(id);
			await save(record, [entry, ...storedQueue(record)], paused || record.queuePaused);
		},
		/**
		 * 按给定顺序重排，ID 集合必须与当前队列一致。补记项界面上看不到，留在原来的位置。
		 * @param {string} id 会话 ID
		 * @param {string[]} ids 新顺序
		 * @returns {Promise<void>}
		 */
		async reorder(id, ids) {
			const record = owner(id);
			const shown = waitingMessages(record);
			if (
				!Array.isArray(ids) ||
				ids.length !== shown.length ||
				new Set(ids).size !== ids.length ||
				!shown.every((entry) => ids.includes(entry.id))
			)
				throw new Error("队列已变化，请重新排序。");
			const ordered = ids.map((key) => shown.find((entry) => entry.id === key));
			await save(
				record,
				storedQueue(record).map((entry) => (entry.reply ? entry : ordered.shift())),
				record.queuePaused,
			);
		},
		/**
		 * 界面开始或结束行内编辑。开始时校验消息仍在队列且未在插话；结束后补派发。
		 * @param {string} id 会话 ID
		 * @param {string} [itemId] 正在编辑的消息 ID，缺省表示结束编辑
		 * @returns {void}
		 */
		hold(id, itemId) {
			if (itemId) {
				item(owner(id), itemId);
				editing.set(id, itemId);
				return;
			}
			if (editing.delete(id)) schedule(id);
		},
		/** 切换会话或页面重新加载时放弃编辑暂缓。@param {string} [id] 会话 ID，缺省时全部放弃 @returns {void} */
		release(id) {
			for (const key of id ? [id] : [...editing.keys()]) if (editing.delete(key)) schedule(key);
		},
		/** 恢复暂停的队列并发送队首。@param {string} id 会话 ID @returns {Promise<void>} */
		async resume(id) {
			const record = owner(id);
			await save(record, storedQueue(record), false);
			schedule(id);
		},
		/** 用户停止运行时暂停队列。先同步置位，确保随后到达的终态不会派发。@param {string} id 会话 ID @returns {void} */
		pause(id) {
			stops.set(id, (stops.get(id) ?? 0) + 1);
			const record = find(id);
			intents.delete(id);
			if (!record || !storedQueue(record).length || record.queuePaused) return;
			record.queuePaused = true;
			void persist().catch(() => {});
		},
		steer: deliver,
		/** 用户到现在为止点停止的次数，开始受理消息时取一次交给 accept。@param {string} id 会话 ID @returns {number} 次数 */
		stops: (id) => stops.get(id) ?? 0,
		/** 这次运行有没有已排入、还没送达的插话：有时新开始的等待也要尽快交回。@param {string} runId 运行编号 @returns {boolean} 有时为 true */
		urgent: (runId) => [...steering.values()].some((entry) => entry.runId === runId && entry.queued),
		/**
		 * 停止当前运行并立刻发出这一条，不等它送达，也不暂停队列。正在插话的同样可用。
		 * @param {string} id 会话 ID
		 * @param {string} itemId 排队消息 ID
		 * @returns {Promise<void>} 已请求取消；消息在那次运行结束时发出
		 */
		async sendNow(id, itemId) {
			const record = owner(id);
			const current = storedQueue(record).find((entry) => entry.id === itemId);
			if (!current) throw new Error("这条排队消息已发送或已删除。");
			const run = running(id);
			if (!run) throw new Error("当前没有运行中的任务，这条消息会按顺序发送。");
			if (editing.get(id) === itemId) editing.delete(id);
			const intent = { runId: run.runId, item: current };
			intents.set(id, intent);
			changed();
			try {
				await cancel(id, run.runId);
			} catch (error) {
				// 运行恰好自己结束时取消会失败，但终态已经按意图发出了。
				if (intents.get(id) !== intent) return;
				intents.delete(id);
				changed();
				throw error;
			}
		},
		/**
		 * 处理运行事件：插话送达后移出队列；运行结束时还没送达的插话排到队首，没有被用户停止时马上作为下一轮发出。
		 * @param {object} event 运行时事件
		 * @returns {{input: string, attachments?: object[]} | undefined} steered 事件对应的插话原文
		 */
		receive(event) {
			const { type, sessionId: id } = event;
			if (type === "steered") {
				const entry = steering.get(event.steerId);
				if (entry?.session !== id) return;
				steering.delete(event.steerId);
				const record = find(id);
				const delivered = storedQueue(record).find(({ id: key }) => key === event.steerId);
				void serialize(() => leave(record, event.steerId)).catch(() => {});
				return delivered && { input: delivered.input, attachments: delivered.attachments ?? [] };
			}
			if (type !== "terminal") return;
			const returned = [...steering].filter(([, entry]) => entry.session === id && entry.runId === event.runId);
			for (const [key] of returned) steering.delete(key);
			const record = find(id);
			const intent = intents.get(id);
			const wanted = intent && intent.runId === event.runId;
			if (wanted) intents.delete(id);
			if (!record) return;
			if (wanted) {
				void serialize(async () => {
					const queue = storedQueue(record);
					// 取消生效前恰好送达的已移出队列，而取消的运行不进上下文：用留下的那份重新发。
					const target = queue.find(({ id: key }) => key === intent.item.id) ?? intent.item;
					const next = [target, ...queue.filter(({ id: key }) => key !== target.id)];
					try {
						await save(record, next, false);
					} catch (error) {
						// 写盘失败会退回原来的队列，已送达的那条就不在里面了：留在队首并暂停，由用户决定。
						Object.assign(record, { queue: next, queuePaused: true });
						changed();
						notify(id, `这条消息没能马上发送，已放回队首并暂停队列：${error?.message ?? "请稍后重试"}`);
						return;
					}
					await dispatch(id);
				}).catch(() => {});
				return;
			}
			if (returned.length) {
				void serialize(async () => {
					const keys = new Set(returned.map(([key]) => key));
					const queue = storedQueue(record);
					// 暂停与否照旧：用户点停止时已经先置位，那时不自动发。顺序没存成也照常发，只是排在原来的位置。
					await save(
						record,
						[...queue.filter(({ id: key }) => keys.has(key)), ...queue.filter(({ id: key }) => !keys.has(key))],
						record.queuePaused,
					).catch(() => {});
					await dispatch(id);
				}).catch(() => {});
				return;
			}
			schedule(id);
		},
		/** 工作进程退出时暂停所有队列，插话状态随运行一起失效。@returns {void} */
		pauseAll() {
			steering.clear();
			intents.clear();
			const paused = list().filter((record) => storedQueue(record).length && !record.queuePaused);
			for (const record of paused) record.queuePaused = true;
			if (paused.length) void persist().catch(() => {});
		},
		/**
		 * 换人登录：清掉全部还没发出的排队消息（都是上一位员工的），不能用新员工的身份与额度发出。
		 * @returns {Promise<{record: object, attachments: object[]}[]>} 写盘后各会话清掉的附件引用，供回收不再被引用的副本
		 */
		async discardAll() {
			steering.clear();
			intents.clear();
			const records = list().filter((record) => storedQueue(record).length || record.queuePaused);
			const dropped = records.map((record) => ({
				record,
				attachments: storedQueue(record).flatMap((item) => item.attachments ?? []),
			}));
			for (const record of records) {
				delete record.queue;
				delete record.queuePaused;
			}
			if (records.length) await persist();
			return dropped;
		},
		/** 会话空闲时派发队首，例如压缩结束后。@param {string} id 会话 ID @returns {void} */
		schedule,
		/** 把没来得及写的补记（上次退出、工作进程崩溃时留下的）写进会话：它们不跑模型，不用等用户点继续。@param {string} id 会话 @returns {void} */
		catchUp(id) {
			if (storedQueue(find(id))[0]?.reply) schedule(id);
		},
		/**
		 * 当前会话的队列视图。
		 * @param {string} id 会话 ID
		 * @returns {{items: object[], paused: boolean, steerable: boolean}} 排队消息、暂停状态与能否插话
		 */
		view(id) {
			const record = find(id);
			const waiting = waitingMessages(record);
			return {
				items: waiting.map(({ id: key, input, attachments, skill, plan, approve, agent, spoken }) => ({
					id: key,
					input,
					attachments: attachments ?? [],
					...(skill && { skill }),
					...(plan && { plan: true }),
					...(approve && { approve: true }),
					...(agent && { agent }),
					...(spoken && { spoken: true }),
					steering: steering.has(key),
					...(intents.get(id)?.item.id === key && { sending: true }),
				})),
				// 只剩补记项时没有要用户继续的，不显示暂停。
				paused: Boolean(record?.queuePaused && waiting.length),
				steerable: Boolean(running(id)),
			};
		},
	};
}
