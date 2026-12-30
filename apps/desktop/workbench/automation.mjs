import { randomUUID } from "node:crypto";
import { latestScheduleSlot, nextRuns, scheduleFields } from "./automation-schedule.mjs";
import { migrateWriteMode, permissionModes } from "./permissions.mjs";
import { readJson, writeJson } from "./storage.mjs";

export { latestScheduleSlot };

const active = new Set(["queued", "starting", "running", "cancelling"]);
const terminal = new Set(["succeeded", "failed", "denied", "cancelled", "interrupted", "missed"]);
const permissions = new Set(permissionModes);
// 每个计划保留的已结束执行记录条数；高频计划不会挤掉其他计划的记录。
const keepRuns = 50;
const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

function planInput(value, now) {
	const { workspaceId, title, prompt, writeMode, skill, notify, partner } = value ?? {};
	if (
		typeof workspaceId !== "string" ||
		!workspaceId ||
		typeof title !== "string" ||
		!title.trim() ||
		title.trim().length > 120 ||
		typeof prompt !== "string" ||
		!prompt.trim() ||
		prompt.length > 16000 ||
		!permissions.has(writeMode) ||
		(skill !== undefined && (typeof skill !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(skill)))
	)
		throw new Error("请填写有效的标题、工作区、任务和执行时刻。");
	if (
		notify !== undefined &&
		(typeof notify?.channel !== "string" ||
			!notify.channel ||
			notify.channel.length > 64 ||
			!["always", "failure"].includes(notify.when))
	)
		throw new Error("请选择有效的推送方式。");
	if (partner !== undefined && (typeof partner !== "string" || !uuid.test(partner)))
		throw new Error("请选择有效的执行者。");
	return {
		workspaceId,
		title: title.trim(),
		prompt,
		...scheduleFields(value, now),
		writeMode,
		...(skill && { skill }),
		...(notify && { notify: { channel: notify.channel, when: notify.when } }),
		...(partner && { partner }),
	};
}

function newRun(plan, at, trigger, status) {
	const id = randomUUID();
	return {
		id,
		plan: plan.id,
		workspaceId: plan.workspaceId,
		title: plan.title,
		prompt: plan.prompt,
		writeMode: plan.writeMode,
		...(plan.skill && { skill: plan.skill }),
		// 推送按运行开始时的设置，运行中改计划不影响这一次。
		...(plan.notify && { notify: plan.notify }),
		// 由伙伴执行时记下执行者，启动时按这次运行的执行者建会话。
		...(plan.partner && { partner: plan.partner }),
		at,
		trigger,
		status,
	};
}

/**
 * 持久化自动化计划和运行账本，恢复记录，向现有运行时派发新任务。
 * @param options 保存文件和工作台的运行、取消、恢复回调；settled 在运行结束（含启动失败、取消排队）并保存后调用，启动时补记的结果不调用；
 *   executor(partner) 在保存、立即执行、启用由伙伴执行的计划前核对伙伴还在，不在时抛出中文原因
 * @returns 加载、调度和管理计划的入口
 */
export function createAutomation({
	path,
	workspace,
	available,
	launch,
	abort,
	recover,
	changed,
	settled = () => {},
	executor = () => {},
	clock = Date.now,
}) {
	let data = { plans: [], runs: [] };
	let pending = Promise.resolve();
	let loading;
	let closed = false;
	let draining;
	let wakeRequested = false;
	const starts = new Map();

	function view() {
		const now = clock();
		return {
			plans: data.plans.map(({ cursor, ...plan }) => ({
				...plan,
				next: plan.enabled ? (nextRuns(plan, now)[0] ?? null) : null,
			})),
			runs: [...data.runs].reverse(),
		};
	}

	async function save(next) {
		// 历史按计划各自有界保留，未结束的任务保留到收敛。
		const recent = new Set();
		const counts = new Map();
		for (let index = next.runs.length - 1; index >= 0; index--) {
			const { id, plan, status } = next.runs[index];
			const count = counts.get(plan) ?? 0;
			if (active.has(status) || count < keepRuns) recent.add(id);
			if (!active.has(status)) counts.set(plan, count + 1);
		}
		next.runs = next.runs.filter(({ id }) => recent.has(id));
		const before = new Map(data.runs.map(({ id, status }) => [id, status]));
		await writeJson(path, next);
		data = next;
		changed();
		for (const run of next.runs)
			if (!active.has(run.status) && active.has(before.get(run.id))) settled(structuredClone(run));
	}

	function mutate(action) {
		const operation = pending.then(async () => {
			if (closed) throw new Error("工作台正在关闭。");
			await load();
			const next = structuredClone(data);
			const result = await action(next);
			if (result !== false) await save(next);
			return result;
		});
		pending = operation.catch(() => {});
		return operation;
	}

	function settleOld(next, now, startup) {
		let changed = false;
		for (const plan of next.plans) {
			if (!plan.enabled) continue;
			const slot = latestScheduleSlot(plan, now);
			if (slot.at <= plan.cursor) continue;
			plan.cursor = slot.at;
			const already = next.runs.some((run) => run.plan === plan.id && active.has(run.status));
			const status = startup || !slot.valid || already || now - slot.at >= 60000 ? "missed" : "queued";
			const run = newRun(plan, slot.at, "scheduled", status);
			if (status === "missed") run.result = already ? "上一次任务尚未结束。" : "应用在这个时刻无法启动任务。";
			next.runs.push(run);
			changed = true;
		}
		return changed;
	}

	function load() {
		loading ??= (async () => {
			const stored = await readJson(path);
			if (!stored) return;
			if (!Array.isArray(stored.plans) || !Array.isArray(stored.runs)) throw new Error("无法读取已保存的自动化计划。");
			let dirty = false;
			// 已删除的「请求批准」读为自动编辑：计划与排队中的执行都改写后落盘。
			for (const entry of [...stored.plans, ...stored.runs])
				if (entry?.writeMode === "ask") {
					entry.writeMode = migrateWriteMode(entry.writeMode);
					dirty = true;
				}
			for (const run of stored.runs) {
				if (!active.has(run.status)) continue;
				const history = await recover(run).catch(() => undefined);
				run.status = terminal.has(history?.status) ? history.status : "interrupted";
				run.result = history?.result || (run.status === "interrupted" ? "上次运行已中断。" : "");
				if (history?.request) run.request = history.request;
				dirty = true;
			}
			if (settleOld(stored, clock(), true)) dirty = true;
			if (dirty) await save(stored);
			else data = stored;
		})();
		return loading;
	}

	function requirePlan(next, id) {
		const plan = next.plans.find((entry) => entry.id === id);
		if (!plan) throw new Error("找不到这项自动化。");
		return plan;
	}

	function update(id, apply) {
		return mutate((next) => {
			const run = next.runs.find((entry) => entry.id === id);
			return run ? apply(run) : false;
		});
	}

	function drain() {
		if (closed || !available()) return draining;
		wakeRequested = true;
		if (draining) return draining;
		draining = (async () => {
			while (!closed && available()) {
				wakeRequested = false;
				const run = await mutate((next) => {
					const first = next.runs.find(({ status }) => status === "queued");
					if (!first) return false;
					first.status = "starting";
					return first;
				});
				if (!run || closed) break;
				const controller = new AbortController();
				starts.set(run.id, controller);
				try {
					const accepted = await launch(run, controller.signal);
					await update(run.id, (saved) => {
						saved.request = accepted.requestId;
						if (saved.status === "starting") saved.status = "running";
					});
				} catch (error) {
					await update(run.id, (saved) => {
						if (!active.has(saved.status)) return false;
						saved.status = controller.signal.aborted ? "cancelled" : "failed";
						saved.result = controller.signal.aborted ? "" : String(error?.message || "任务无法启动。").slice(0, 240);
					});
				} finally {
					starts.delete(run.id);
				}
			}
		})()
			.catch(() => {})
			.finally(() => {
				draining = undefined;
				// 队列判空后仍可能收到一次唤醒，退出时转交给下一轮。
				if (wakeRequested) return drain();
			});
		return draining;
	}

	return {
		load,
		async view() {
			await load();
			return view();
		},
		async tick() {
			await mutate((next) => settleOld(next, clock(), false));
			await drain();
		},
		drain,
		/**
		 * 按保存的规则校验计划字段，不保存。
		 * @param {object} input 计划字段
		 * @returns {object} 规范化后的字段；无效时抛出与保存相同的错误
		 */
		check(input) {
			const fields = planInput(input, clock());
			workspace(fields.workspaceId);
			if (fields.partner) executor(fields.partner);
			return fields;
		},
		async savePlan(id, input) {
			const fields = planInput(input, clock());
			workspace(fields.workspaceId);
			if (fields.partner) executor(fields.partner);
			const result = await mutate((next) => {
				const prior = id ? requirePlan(next, id) : undefined;
				const slot = latestScheduleSlot(fields, clock());
				const plan = { ...fields, id: prior?.id ?? randomUUID(), enabled: prior?.enabled ?? true, cursor: slot.at };
				if (prior) next.plans[next.plans.indexOf(prior)] = plan;
				else next.plans.push(plan);
				return plan.id;
			});
			return result;
		},
		async enable(id, enabled) {
			if (typeof enabled !== "boolean") throw new Error("启用状态无效。");
			await mutate((next) => {
				const plan = requirePlan(next, id);
				if (plan.enabled === enabled) return false;
				// 执行者已删除的计划只能暂停，改选执行者保存后才能再启用。
				if (enabled && plan.partner) executor(plan.partner);
				plan.enabled = enabled;
				plan.cursor = latestScheduleSlot(plan, clock()).at;
			});
		},
		async remove(id) {
			await mutate((next) => {
				requirePlan(next, id);
				next.plans = next.plans.filter((plan) => plan.id !== id);
			});
		},
		/**
		 * 删除伙伴后暂停它执行的计划；计划与执行者保留，界面据此写「执行者已删除」，改选执行者保存后才能再启用。
		 * @param {string} partner 伙伴 ID
		 * @returns {Promise<number>} 暂停的计划数
		 */
		async removePartner(partner) {
			const paused = await mutate((next) => {
				const now = clock();
				let count = 0;
				for (const plan of next.plans) {
					if (plan.partner !== partner || !plan.enabled) continue;
					plan.enabled = false;
					plan.cursor = latestScheduleSlot(plan, now).at;
					count++;
				}
				return count || false;
			});
			return paused || 0;
		},
		async runNow(id) {
			const run = await mutate((next) => {
				const plan = requirePlan(next, id);
				workspace(plan.workspaceId);
				if (plan.partner) executor(plan.partner);
				if (next.runs.some((run) => run.plan === id && active.has(run.status)))
					throw new Error("上一次任务仍在运行或等待。");
				const run = newRun(plan, clock(), "manual", "queued");
				next.runs.push(run);
				return run;
			});
			void drain();
			return run.id;
		},
		async cancel(id) {
			const affected = await update(id, (run) => {
				if (!active.has(run.status) || run.status === "cancelling") throw new Error("任务当前无法取消。");
				const stopping = starts.get(id);
				stopping?.abort(new Error("用户取消任务。"));
				if (run.status === "queued") run.status = "cancelled";
				else run.status = "cancelling";
				return { ...run };
			});
			if (!affected) throw new Error("找不到这次运行。");
			if (affected.status === "cancelling") await abort(affected).catch(() => {});
		},
		/**
		 * 计划时间字段的接下来 3 次执行时刻，供表单预览。
		 * @param input 表单的时间字段
		 * @returns {number[]} 毫秒时间戳；字段无效时抛出与保存相同的错误
		 */
		preview(input) {
			const now = clock();
			return nextRuns(scheduleFields(input, now), now, 3);
		},
		/** 这个 ID 是否为尚未结束的自动化运行（运行 ID 即会话 ID）。@param {string} id 会话 ID @returns {boolean} */
		running(id) {
			return data.runs.some((run) => run.id === id && active.has(run.status));
		},
		/**
		 * 记下这次运行的推送结果，不改运行状态。
		 * @param {string} id 运行 ID
		 * @param {{ok: boolean, message?: string, at: number}} push 推送结果
		 * @returns {Promise<unknown>}
		 */
		notePush(id, push) {
			return update(id, (run) => {
				run.push = push;
			});
		},
		finish(id, status, result, request) {
			if (!terminal.has(status)) return Promise.resolve(false);
			return update(id, (run) => {
				if (!active.has(run.status)) return false;
				run.status = status;
				run.result = typeof result === "string" ? result.slice(0, 240) : "";
				if (request) run.request = request;
			});
		},
		close() {
			closed = true;
			for (const controller of starts.values()) controller.abort();
		},
	};
}
