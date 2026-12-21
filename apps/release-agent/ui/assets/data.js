/*
 * 运行状态网页的数据层:取 /api/state 组装成值班台使用的数据结构,会话详情点开时再取,
 * 订阅 /api/stream 后防抖重取。首次取到数据后才依次加载页面脚本,页面初始化时就能用上真实数据。
 * 数组在刷新时原地替换内容,页面里解构出来的引用一直有效。
 */
// biome-ignore lint/correctness/noUnusedVariables: 页面脚本之间共享的全局对象,由后加载的脚本使用
const demo = (() => {
	const stages = {
		release: "主协调",
		batch: "合批上线",
		analyze: "变更分析",
		"pre-merge": "合并前检查",
		"pre-deploy": "上线前检查",
		observe: "线上观察",
		retro: "复盘",
		"spec-tidy": "Spec 清理",
		chat: "对话纠偏",
	};
	const subagentRoles = {
		code_inspector: "代码核查",
		ops_inspector: "线上核验",
		log_analyst: "日志诊断",
	};
	const subagentLabels = {
		queued: "排队中",
		running: "运行中",
		succeeded: "已完成",
		failed: "失败",
		cancelled: "已停止",
		interrupted: "已中断",
		timed_out: "已超时",
	};
	const labels = {
		pending_confirm: "待确认",
		pending_approval: "待审批",
		queued: "排队中",
		merging: "合并中",
		deploying: "上线中",
		observing: "观察中",
		deferred: "已推迟",
		done: "已上线",
		failed: "上线失败",
		blocked: "已拦截",
		rejected: "已驳回",
		unknown: "未记录",
	};
	const sessionLabels = { running: "运行中", done: "已完成", failed: "失败" };
	const releases = [];
	const sessions = [];
	const projects = [];
	const listeners = new Set();
	const data = {
		stages,
		subagentRoles,
		subagentLabels,
		labels,
		sessionLabels,
		day: 86400000,
		now: Date.now(),
		releases,
		sessions,
		projects,
		queue: {},
		incident: null,
		ready: null,
		onUpdate: (fn) => listeners.add(fn),
		detail,
		subagentDetail,
		specCatalog: null,
		specsDirty: false,
		specsCatalog,
		specFile,
		cachedSpecFile: (path) => specFiles.get(path) || null,
		refresh: () => schedule(0),
		watch: null,
	};

	let specCatalogPending = null;
	let specDirtySeq = 0;
	let specRevisionMap = new Map();
	const specFiles = new Map();
	const specFilePending = new Map();

	const short = (path) => String(path).split("/").pop();
	// 工具名与结束原因来自模型输出,只保留标识符字符,页面里可以直接拼接
	const safe = (name) => String(name ?? "").replace(/[^\w.:-]/g, "_");
	const ms = (iso) => (iso ? Date.parse(iso) : undefined);

	/**
	 * 结果行去掉开头的图标和时间,只留说明。
	 * @param {string} result 面板结果行,如「⛔ 12-12 10:00 · 原因」
	 * @return {string} 说明
	 */
	const plain = (result) => (/^\S+\s+\d{2}-\d{2} \d{2}:\d{2} · ([\s\S]*)$/.exec(result || "") || [])[1] || result || "";

	/**
	 * 把接口里的上线单换成页面使用的结构,时间一律换成毫秒。
	 * @param {object} r 接口里的上线单
	 * @return {object} 上线单
	 */
	function release(r) {
		return {
			key: `${short(r.project)}_${r.iid}`,
			project: short(r.project),
			path: r.project,
			iid: r.iid,
			title: r.title,
			author: r.author || "提单人",
			webUrl: r.webUrl,
			status: r.status,
			active: r.current && !["done", "rejected"].includes(r.status),
			result: plain(r.result),
			next: r.next || "",
			jobs: r.jobs || [],
			mergeOnly: Boolean(r.mergeOnly),
			batch: r.batch,
			batchId: r.batchId,
			// 改版前写的面板没有进入时间,取完会话后再用最近一次会话的时间补上
			stateSince: ms(r.since),
			confirmed: r.confirmedAt ? { at: ms(r.confirmedAt) } : undefined,
			approved: r.approvedAt ? { at: ms(r.approvedAt) } : undefined,
			mergedAt: ms(r.mergedAt),
			observeSince: ms(r.observeSince),
			wait: r.wait ? { reason: r.wait.reason, deadline: ms(r.wait.deadline) } : undefined,
			dependsOn: r.dependsOn || [],
			waitDeps: r.waitDeps || [],
			workorders: r.workorders || [],
			recovery: r.recovery || "",
			deferUntil: ms(r.deferUntil),
			rollout: (r.rollout || []).map((x) => ({ pod: x.pod, pending: x.pending, at: ms(x.at) })),
			rolloutStrategy: r.rolloutStrategy
				? {
						deployment: r.rolloutStrategy.deployment,
						original: r.rolloutStrategy.original,
						temporary: r.rolloutStrategy.temporary,
						pending: r.rolloutStrategy.pending,
						appliedAt: ms(r.rolloutStrategy.appliedAt),
						restoredAt: ms(r.rolloutStrategy.restoredAt),
						restoreSkippedReason: r.rolloutStrategy.restoreSkippedReason || "",
					}
				: undefined,
			approvers: r.approvers || [],
			analysis: r.analysis
				? {
						summary: r.analysis.summary,
						checks: (r.analysis.checks || []).map((c) => [c.level, c.text]),
						risks: r.analysis.risks || [],
						postActions: r.analysis.postActions || [],
					}
				: undefined,
			evidence: r.evidence,
		};
	}

	/**
	 * 会话里出现、但没有上线单快照的 MR(快照功能上线前的会话),补一个只有编号的上线单。
	 * @param {object} x 会话摘要
	 * @return {object} 上线单
	 */
	const orphan = (x) => ({
		key: `${short(x.project)}_${x.iid}`,
		project: short(x.project),
		path: x.project,
		iid: x.iid,
		title: `!${x.iid}`,
		author: "提单人",
		status: "unknown",
		active: false,
		result: "没有这张 MR 的上线记录",
		next: "",
		jobs: [],
		mergeOnly: false,
		dependsOn: [],
		waitDeps: [],
		workorders: [],
		rollout: [],
		approvers: [],
		stateSince: ms(x.startedAt),
	});

	/**
	 * 会话摘要换成页面结构;工具调用先只有名字、轮次和结果状态,点开会话再取参数与结果。
	 * @param {object} x 接口里的会话摘要
	 * @param {Map<string, object>} byKey 上线单索引
	 * @return {object} 会话
	 */
	function session(x, byKey) {
		const key = `${short(x.project)}_${x.iid}`;
		let linked = byKey.get(key);
		if (!linked && x.stage === "batch" && Array.isArray(x.batchIids)) {
			for (const memberIid of x.batchIids) {
				const candidate = byKey.get(`${short(x.project)}_${memberIid}`);
				if (candidate) {
					linked = candidate;
					break;
				}
			}
		}
		if (!linked) {
			linked = orphan(x);
			byKey.set(key, linked);
			releases.push(linked);
		}
		return {
			sessionId: x.sessionId,
			project: short(x.project),
			path: x.project,
			iid: x.iid,
			stage: x.stage,
			latestStage: x.latestStage || x.stage,
			batchId: x.batchId,
			batchIids: x.batchIids,
			stages: x.stages || [x.stage],
			requestCount: x.requestCount || 1,
			requestSlices: (x.requests || []).map((req) => ({
				...req,
				startedAt: ms(req.startedAt),
				endedAt: ms(req.endedAt) ?? null,
			})),
			subagentSummaries: x.subagents || [],
			startedAt: ms(x.startedAt),
			endedAt: ms(x.endedAt) ?? null,
			status: x.status,
			failure: x.failure,
			model: x.model,
			turnCount: x.turnCount,
			steps: x.steps,
			release: linked,
			summaryCalls: x.calls.map((c) => ({
				id: c.id,
				name: safe(c.name),
				turn: c.turn,
				index: c.index,
				ms: c.ms,
				hint: c.hint,
				args: {},
				reply: c.done ? { isError: c.isError } : undefined,
			})),
		};
	}

	/**
	 * 取全量数据,原地替换数组;已经取过详情、之后没再变化的会话保留详情。
	 * @return {Promise<void>} 替换完成
	 */
	async function load() {
		const response = await fetch("/api/state", { cache: "no-store" });
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		const state = await response.json();
		data.now = state.now;
		data.queue = state.queue || {};
		projects.splice(0, projects.length, ...state.projects.map(short));
		const loaded = new Map(sessions.filter((s) => s.transcript).map((s) => [s.sessionId, s]));
		// 按处理优先级排:拦截、失败最先,其次等审批、等确认,再是自动执行中的
		const order = { blocked: 0, failed: 1, pending_approval: 2, pending_confirm: 3 };
		const list = state.releases.map(release);
		list.sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9));
		releases.splice(0, releases.length, ...list);
		const byKey = new Map(releases.map((r) => [r.key, r]));
		const next = state.sessions.map((x) => session(x, byKey));
		for (const s of next) {
			const old = loaded.get(s.sessionId);
			if (
				old &&
				old.status === s.status &&
				old.steps === s.steps &&
				old.requestCount === s.requestCount &&
				(old.subagentSummaries?.length || 0) === (s.subagentSummaries?.length || 0)
			) {
				Object.assign(s, {
					transcript: old.transcript,
					systemPrompt: old.systemPrompt,
					toolDurations: old.toolDurations,
					requests: old.requests,
					requestDetails: old.requestDetails,
					subagents: old.subagents,
					subagentDetails: old.subagentDetails,
				});
			}
		}
		sessions.splice(0, sessions.length, ...next);
		for (const r of releases) {
			if (r.stateSince !== undefined) continue;
			const latest = sessions.find(
				(s) =>
					(s.path === r.path && s.iid === r.iid) ||
					(s.stage === "batch" &&
						s.path === r.path &&
						Array.isArray(s.batchIids) &&
						s.batchIids.includes(r.iid) &&
						(!r.batchId || !s.batchId || s.batchId === r.batchId)),
			);
			r.stateSince = latest?.endedAt ?? latest?.startedAt ?? r.approved?.at ?? r.confirmed?.at ?? data.now;
		}
		// 没有指定会话时默认打开的会话:最近一单拦截或失败的依据,没有就是最新的会话
		const alert = releases.find((r) => r.active && r.evidence && ["blocked", "failed"].includes(r.status));
		data.incident = (alert && sessions.find((s) => s.sessionId === alert.evidence.sessionId)) || sessions[0] || null;
	}

	/** 把后端返回的对话数组转成前端渲染结构 */
	function normalizeTranscript(items) {
		const list = (items || []).flatMap((t) => {
			if (t.kind === "prompt") return [{ type: "prompt", text: t.text }];
			if (t.kind === "assistant")
				return [
					{
						type: "assistant",
						model: t.model,
						text: t.text || (t.error ? `模型请求出错:${t.error}` : ""),
						thinking: t.thinking || "",
						usage: t.usage,
						stopReason: safe(t.stopReason),
						toolCalls: t.toolCalls.map((c) => ({ id: c.id, name: safe(c.name), args: c.args ?? {} })),
					},
				];
			if (t.kind === "tool")
				return [
					{
						type: "tool",
						toolName: safe(t.toolName),
						toolCallId: t.toolCallId,
						result: t.result,
						truncated: t.truncated,
						isError: t.isError,
					},
				];
			return [];
		});
		if (!list.some((t) => t.type === "prompt")) list.unshift({ type: "prompt", text: "" });
		return list;
	}

	/**
	 * 取会话详情:完整对话、系统提示、每轮起止、工具耗时与子代理摘要。
	 * @param {object} s 会话
	 * @return {Promise<object>} 补全详情的会话
	 */
	async function detail(s) {
		const response = await fetch(`/api/sessions/${encodeURIComponent(s.sessionId)}`, { cache: "no-store" });
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		const d = await response.json();
		s.systemPrompt = d.systemPrompt;
		s.toolDurations = d.toolDurations || {};
		s.transcript = normalizeTranscript(d.transcript);
		s.requests = (d.turns || []).map((t, j) => ({ status: "done", startedAt: t.startedAt, endedAt: t.endedAt, turn: j }));
		s.requestDetails = d.requests || [];
		s.subagents = d.subagents || [];
		s.subagentDetails = s.subagentDetails || {};
		if (d.summary) {
			Object.assign(s, {
				status: d.summary.status,
				latestStage: d.summary.latestStage || d.summary.stage || s.stage,
				stages: d.summary.stages || s.stages,
				requestCount: d.summary.requestCount || s.requestCount,
				requestSlices: (d.summary.requests || []).map((req) => ({
					...req,
					startedAt: ms(req.startedAt),
					endedAt: ms(req.endedAt) ?? null,
				})),
				subagentSummaries: d.summary.subagents || s.subagentSummaries,
				steps: d.summary.steps,
				turnCount: d.summary.turnCount,
				failure: d.summary.failure,
				endedAt: ms(d.summary.endedAt) ?? null,
			});
		}
		return s;
	}

	/**
	 * 按父会话与 childId 懒加载子代理完整回放。
	 * @param {object} parent 父会话
	 * @param {string} childId 子代理 ID
	 * @return {Promise<object>} 子代理会话视图对象
	 */
	async function subagentDetail(parent, childId) {
		parent.subagentDetails = parent.subagentDetails || {};
		const response = await fetch(
			`/api/sessions/${encodeURIComponent(parent.sessionId)}/subagents/${encodeURIComponent(childId)}`,
			{ cache: "no-store" },
		);
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		const d = await response.json();
		const summary = d.summary || {};
		const child = {
			isSubagent: true,
			sessionId: childId,
			parentSessionId: parent.sessionId,
			parentToolCallId: d.meta?.parent?.toolCallId || d.record?.toolCallId,
			role: d.meta?.role || d.record?.role || "subagent",
			title: d.record?.title || "",
			task: d.record?.task || "",
			project: parent.project,
			path: parent.path,
			iid: parent.iid,
			stage: d.meta?.role || "subagent",
			startedAt: ms(summary.startedAt || d.meta?.startedAt) || parent.startedAt,
			endedAt: ms(summary.endedAt) ?? (d.record?.endedAt || null),
			status: summary.status || "done",
			failure: summary.failure || d.record?.failure,
			model: summary.model || parent.model,
			turnCount: summary.turnCount || 0,
			steps: summary.steps || 0,
			release: parent.release,
			systemPrompt: d.systemPrompt || "",
			toolDurations: d.toolDurations || {},
			transcript: normalizeTranscript(d.transcript),
			requests: (d.turns || []).map((t, j) => ({ status: "done", startedAt: t.startedAt, endedAt: t.endedAt, turn: j })),
			summaryCalls: (summary.calls || []).map((c) => ({
				id: c.id,
				name: safe(c.name),
				turn: c.turn,
				index: c.index,
				ms: c.ms,
				hint: c.hint,
				args: {},
				reply: c.done ? { isError: c.isError } : undefined,
			})),
		};
		parent.subagentDetails[childId] = child;
		return child;
	}

	/**
	 * 只读拉取 `specs/` 目录清单与体检汇总(支持手动强制同步远端)。
	 * @param {boolean} refresh 是否强制绕过服务端 30 秒缓存同步远端
	 * @return {Promise<object>} 目录总览
	 */
	function specsCatalog(refresh = false) {
		if (!refresh && !data.specsDirty && data.specCatalog) return Promise.resolve(data.specCatalog);
		if (refresh) {
			specCatalogPending = null;
			specFiles.clear();
			specFilePending.clear();
		}
		if (specCatalogPending) return specCatalogPending;
		const seqAtStart = specDirtySeq;
		const url = refresh ? "/api/specs?refresh=1" : "/api/specs";
		const pending = fetch(url, { cache: "no-store" })
			.then(async (response) => {
				if (!response.ok) throw new Error(`HTTP ${response.status}`);
				const catalog = await response.json();
				const nextRev = new Map();
				for (const item of catalog.items || []) nextRev.set(item.path, item.revision);
				for (const item of catalog.archived || []) nextRev.set(item.path, item.revision);
				for (const [path, file] of specFiles.entries()) {
					if (!nextRev.has(path) || nextRev.get(path) !== file.revision) specFiles.delete(path);
				}
				specRevisionMap = nextRev;
				data.specCatalog = catalog;
				// 若请求在途期间又收到新的 spec 变更 SSE,保留 specsDirty 让页面补拉最新目录
				data.specsDirty = specDirtySeq !== seqAtStart;
				return catalog;
			})
			.finally(() => {
				if (specCatalogPending === pending) specCatalogPending = null;
			});
		specCatalogPending = pending;
		return pending;
	}

	/**
	 * 只读拉取单篇 spec 全文与元数据(按 revision 命中前端缓存)。
	 * @param {string} path 相对仓库路径(如 `specs/platform/workflow-pending.md`)
	 * @return {Promise<object>} 单篇文档详情
	 */
	function specFile(path) {
		const cached = specFiles.get(path);
		const expectedRev = specRevisionMap.get(path);
		if (cached && (!expectedRev || cached.revision === expectedRev)) return Promise.resolve(cached);
		const existing = specFilePending.get(path);
		if (existing) return existing;
		const pending = fetch(`/api/specs/file?path=${encodeURIComponent(path)}`, { cache: "no-store" })
			.then(async (response) => {
				if (!response.ok) throw new Error(`HTTP ${response.status}`);
				const file = await response.json();
				specFiles.set(path, file);
				return file;
			})
			.finally(() => {
				if (specFilePending.get(path) === pending) specFilePending.delete(path);
			});
		specFilePending.set(path, pending);
		return pending;
	}

	let timer = 0;
	let busy = false;

	/**
	 * 防抖重取;正在看的会话还在运行时一并重取它的详情,然后通知页面重绘。
	 * @param {number} wait 等待毫秒数
	 * @return {void}
	 */
	function schedule(wait = 1500) {
		clearTimeout(timer);
		timer = setTimeout(async () => {
			if (busy) return schedule(wait);
			busy = true;
			try {
				const watched = data.watch;
				await load();
				const current = watched && sessions.find((s) => s.sessionId === watched);
				if (current && !current.transcript) await detail(current).catch(() => undefined);
				for (const fn of listeners) fn();
			} catch (error) {
				console.warn("刷新失败", error);
			} finally {
				busy = false;
			}
		}, wait);
	}

	/**
	 * 首次加载;失败时在页面里给出重试入口。
	 * @param {string[]} scripts 数据就绪后依次加载的页面脚本
	 * @return {Promise<void>} 页面脚本加载完成
	 */
	async function boot(scripts) {
		try {
			await load();
		} catch (error) {
			document.getElementById("main").innerHTML =
				`<div class="boot-error"><p>读取运行状态失败(${String(error.message || error)})。</p><a href="">重试</a></div>`;
			throw error;
		}
		for (const src of scripts) {
			await new Promise((resolve, reject) => {
				const script = document.createElement("script");
				script.src = src;
				script.onload = resolve;
				script.onerror = reject;
				document.body.appendChild(script);
			});
		}
		// 有新事件时重取;另外每 30 秒刷新一次,让「已等多久」之类的时长跟着走
		const stream = new EventSource("/api/stream");
		stream.onmessage = (event) => {
			try {
				const item = JSON.parse(event.data || "{}");
				if (
					item.kind === "runtime" &&
					item.event?.type === "tool_result" &&
					(item.event.toolName === "release_update_spec" || item.event.toolName === "release_archive_spec")
				) {
					specDirtySeq += 1;
					data.specsDirty = true;
				}
			} catch {
				// 忽略心跳或非 JSON 帧
			}
			schedule();
		};
		setInterval(() => schedule(0), 30000);
	}

	data.ready = boot((document.currentScript.dataset.scripts || "").split(/\s+/).filter(Boolean));
	return data;
})();
