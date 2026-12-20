(() => {
	const { stages, subagentRoles, subagentLabels, labels, sessionLabels, day, sessions } = demo;
	const {
		main,
		dialog,
		$,
		i,
		work,
		needsHelp,
		allFor,
		getRelease,
		getSession,
		releaseChain,
		stageIcon,
		stageLabel,
		toolIcon,
		toolTitle,
		repoIcon,
		repoMark,
		esc,
		time,
		date,
		shortDate,
		weekday,
		elapsed,
		duration,
		toolTime,
		turns,
		calls,
		evidenceFor,
		copyButton,
		picker,
		repos,
		taskNote,
		prose,
		markedCode,
		usageTotal,
		tokenDisplay,
		matchRelease,
		matchSession,
		formatBytes,
		matchSpec,
		renderMarkdown,
		copy,
	} = view;
	const triggerLabels = { gitlab_note: "GitLab 评论", dingtalk_bot: "钉钉群 @" };
	const roleLabels = { approver: "审批人", author: "作者", confirmer: "白名单", member: "成员" };
	const subagentTone = {
		queued: ["gray", "clock"],
		running: ["blue", "load"],
		succeeded: ["green", "done"],
		failed: ["red", "fail"],
		cancelled: ["gray", "block"],
		interrupted: ["amber", "alert"],
		timed_out: ["red", "clock"],
	};
	const statusStyle = {
		blocked: ["red", "stop"],
		failed: ["red", "fail"],
		rejected: ["gray", "block"],
		pending_approval: ["amber", "verify"],
		pending_confirm: ["amber", "approve"],
		queued: ["gray", "clock"],
		merging: ["blue", "merge"],
		deploying: ["blue", "load"],
		observing: ["green", "pulse"],
		deferred: ["gray", "clock"],
		done: ["green", "done"],
		running: ["blue", "load"],
		unknown: ["gray", "info"],
	};
	const defaultFilters = () => ({ project: "", stage: "", status: "", q: "", day: "", page: 1 });
	const ui = {
		project: "",
		key: work()[0]?.key,
		tab: "log",
		filters: defaultFilters(),
		session: demo.incident,
		subagent: null,
		selectedTool: 1,
		from: "#desk",
		page: "",
		folded: new Set(),
		lastListScroll: 0,
		inspectorOpen: false,
		specPath: "",
		specQuery: "",
		specMode: "rendered",
		specArchiveOpen: false,
		specError: "",
		specFileError: "",
	};
	const count = (value) => `<span class="count">${value}</span>`;
	const dot = (tone = "") => `<span class="dot ${tone}"></span>`;
	const titleMeta = (r) =>
		`<span class="repo">${repoMark(r, 18)}<span>${r.project}</span></span><span class="slash">/</span><b class="mr mono">!${r.iid}</b>`;
	const badge = (status, session = false) => {
		const [color, symbol] = statusStyle[status] || statusStyle.unknown;
		return `<span class="badge ${color}">${i(symbol, 15)}${session ? sessionLabels[status] : labels[status]}</span>`;
	};
	const sessionBadge = (s) => {
		const [color, symbol] = statusStyle[s.status] || statusStyle.unknown;
		return `<span class="session-state ${color}">${i(symbol, 15)}${sessionLabels[s.status] || s.status}</span>`;
	};
	const subagentBadge = (status) => {
		const [color, symbol] = subagentTone[status] || ["gray", "info"];
		return `<span class="session-state ${color}">${i(symbol, 14)}${subagentLabels?.[status] || status}</span>`;
	};
	const detailLink = (s, idx = 0) =>
		s.isSubagent ? `#trace/${s.parentSessionId}/sub/${s.sessionId}/${idx + 1}` : `#trace/${s.sessionId}/${idx + 1}`;
	const subagentLink = (parentSessionId, childId) => `#trace/${parentSessionId}/sub/${childId}`;
	const activeSession = () => ui.subagent || ui.session;
	const evidence = (r) => {
		const { session, tool } = evidenceFor(r);
		return session ? detailLink(session, tool?.index) : "#history";
	};
	/** 详情还没取到的会话:先显示加载中,取到后重绘 */
	let loadingDetail = "";
	let loadingSubagent = "";
	let loadingSpecs = false;
	let loadingSpecFile = "";
	let pendingRender = false;
	const specGroupLabels = { index: "索引目录", general: "通用基线", root: "根目录" };
	const specGroupTitle = (group) => specGroupLabels[group] || group;
	const specLink = (path) => `#specs/${encodeURIComponent(path)}`;

	/**
	 * 顶栏保留跨页入口和同步状态。
	 * @param {string} page 当前视图
	 * @return {string} 顶栏标记
	 */
	function header(page) {
		const past = page === "history" || (page === "trace" && ui.from === "#history");
		const inSpecs = page === "specs" || (page === "trace" && ui.from === "#specs");
		const inDesk = !past && !inSpecs;
		return `<div class="bar">
      <a class="brand" href="#desk"><img width="34" height="34" alt="" src="/assets/mark.svg">上线助手</a>
      <span class="env">${i("branch", 14)}prod</span>
      <nav aria-label="工作区">
        <a href="#desk" ${inDesk ? 'aria-current="page"' : ""}>${i("grid", 17)}值班台</a>
        <a href="#history" ${past ? 'aria-current="page"' : ""}>${i("history", 18)}会话历史</a>
        <a href="#specs" ${inSpecs ? 'aria-current="page"' : ""}>${i("book", 17)}上线经验</a>
      </nav>
      <div class="bar-right">
        <button data-modal="find" class="search-launch" aria-label="搜索">${i("search", 17)}<span>搜索 MR、作者或会话</span><kbd>/</kbd></button>
        <span class="sync" title="最近一次同步数据的时间（北京时间），有新事件时自动刷新">${dot("green")}已同步 <time>${time(demo.now, true)}</time></span>
        <button class="readonly" data-modal="about" aria-label="只读说明">${i("eye", 17)}<span>只读</span></button>
      </div></div>`;
	}

	/** 为存在跨仓依赖的任务卡片渲染紧凑依赖标签(保留原有左侧两栏分组) */
	function taskDepTags(r) {
		const chain = releaseChain(r);
		const tags = [];
		if (r.status === "deferred" && r.waitDeps?.length) {
			const first = r.waitDeps[0];
			const short =
				String(first.project || "")
					.split("/")
					.pop() || first.project;
			tags.push(
				`<span class="dep-pill is-waiting">${i("clock", 12)}等 ${esc(short)}!${first.iid}${r.waitDeps.length > 1 ? ` 等${r.waitDeps.length}单` : ""}</span>`,
			);
		} else if (chain.upstream.length) {
			const first = chain.upstream[0];
			tags.push(
				`<span class="dep-pill">${i("merge", 12)}前置 ${esc(first.project)}!${first.iid}${chain.upstream.length > 1 ? ` 等${chain.upstream.length}单` : ""}</span>`,
			);
		}
		if (chain.downstream.length) {
			const activeDown = chain.downstream.filter((x) => x.release?.active);
			const target = activeDown[0] || chain.downstream[0];
			tags.push(
				`<span class="dep-pill downstream">${i("arrow", 12)}下游 ${esc(target.project)}!${target.iid}${chain.downstream.length > 1 ? ` 等${chain.downstream.length}单` : ""}</span>`,
			);
		}
		return tags.length ? `<div class="task-deps">${tags.join("")}</div>` : "";
	}

	const taskGroup = (items, human) => {
		const id = human ? "human" : "auto";
		const folded = ui.folded.has(id);
		return `<section class="task-group ${id}">
      <button class="group-title" data-fold="${id}" aria-expanded="${!folded}">
        ${i(human ? "flag" : "bolt", 16)}${human ? "需要处理" : "自动执行"}${count(items.length)}${i(folded ? "next" : "down", 16)}
      </button>
      <div class="tasks" ${folded ? "hidden" : ""}>${
							items
								.map(
									(r) => `
        <a class="task ${ui.key === r.key ? "selected" : ""}" href="#mr/${r.key}" ${ui.key === r.key ? 'aria-current="true"' : ""}>
          <div class="task-title"><strong>${esc(r.title)}</strong>${badge(r.status)}</div>
          <div class="task-repo">${repoMark(r, 14)}<span>${r.project}</span><b class="mono">!${r.iid}</b></div>
          ${taskDepTags(r)}
          <div class="task-detail"><span>${esc(taskNote(r))}</span><time title="${time(r.stateSince, true)} 进入当前状态">${r.status.startsWith("pending") ? "已等 " : ""}${elapsed(demo.now - r.stateSince)}${r.status === "blocked" ? "前" : ""}</time></div>
        </a>`,
								)
								.join("") || `<p class="no-tasks">${human ? "当前无需人工处理" : "当前没有自动执行中的任务"}</p>`
						}</div>
    </section>`;
	};

	/** 从单阶段会话或持久主会话切片里找到指定阶段的起止时间 */
	function stageSlice(list, target) {
		for (const s of list) {
			const hit =
				(s.requestSlices || []).findLast?.((req) => req.stage === target) ||
				[...(s.requestSlices || [])].reverse().find((req) => req.stage === target);
			if (hit) return { session: s, startedAt: hit.startedAt, endedAt: hit.endedAt, startCall: hit.startCall };
			if (s.stage === target) return { session: s, startedAt: s.startedAt, endedAt: s.endedAt, startCall: 0 };
		}
		return null;
	}

	/**
	 * 一条流程只展示有记录的时刻。排队和阻断分别落在所在环节。
	 * @param {object} r 当前上线单
	 * @return {string} 流程图
	 */
	function flow(r) {
		const list = allFor(r);
		const analysis = stageSlice(list, "analyze");
		const check = stageSlice(list, "pre-deploy");
		const mergeOnly = Boolean(r.mergeOnly) && !r.jobs.length;
		const track = mergeOnly
			? [
					["变更分析", analysis?.endedAt],
					["作者确认", r.confirmed?.at],
					["审批", r.approved?.at],
					[r.status === "queued" ? "排队合并" : "合并", r.mergedAt],
				]
			: [
					["变更分析", analysis?.endedAt],
					["作者确认", r.confirmed?.at],
					["审批", r.approved?.at],
					[r.status === "queued" ? "排队合并" : "合并", r.mergedAt],
					["上线前检查", check?.startedAt],
					["执行上线", null],
					["线上观察", r.observeSince],
				];
		const shortNames = mergeOnly
			? ["分析", "确认", "审批", r.status === "queued" ? "排队" : "合并"]
			: ["分析", "确认", "审批", r.status === "queued" ? "排队" : "合并", "检查", "上线", "观察"];
		// 拦截与失败按实际走到的环节定位:没批准前在分析,合并前在合并,合并后在检查或上线;推迟、驳回同理
		const reached = mergeOnly
			? r.mergedAt || r.approved
				? 3
				: r.confirmed
					? 2
					: 0
			: r.observeSince
				? 6
				: r.mergedAt
					? 5
					: r.approved
						? 3
						: r.confirmed
							? 2
							: 0;
		const active = mergeOnly
			? ({
					pending_confirm: 1,
					pending_approval: 2,
					queued: 3,
					merging: 3,
					deploying: 3,
					done: 4,
				}[r.status] ?? reached)
			: ({
					pending_confirm: 1,
					pending_approval: 2,
					queued: 3,
					merging: 3,
					deploying: 5,
					observing: 6,
					done: 7,
				}[r.status] ?? (r.status === "blocked" && r.mergedAt ? 4 : reached));
		const [tone, symbol] = statusStyle[r.status];
		return `<ol class="flow ${tone}" aria-label="上线进度">${track
			.map(([label, at], n) => {
				const current = n === active;
				const past = n < active;
				const title = current ? r.stateSince : at;
				return `<li class="${current ? "current" : past ? "past" : "future"}" ${current ? 'aria-current="step"' : ""}>
        <span class="node">${past ? i("check", 14) : current ? i(symbol, 16) : ""}</span>
        <span class="phase-name">${label}</span><span class="phase-name phase-short">${shortNames[n]}</span>
        <time title="${title ? time(title, true) : ""}">${title ? time(title) : past ? "已完成" : "—"}</time>
      </li>`;
			})
			.join("")}</ol>`;
	}

	/**
	 * 将下一步说明和检查入口并列。只读界面只提供查阅动作。
	 * @param {object} r 上线单
	 * @return {string} 提示区
	 */
	function diagnosis(r) {
		const latest = allFor(r)[0];
		const runningAnalyze = Boolean(
			latest && latest.status === "running" && (latest.latestStage || latest.stage) === "analyze",
		);
		// 新提交或点击重新检查刚入队时面板会先写「正在…重新分析」;若最近会话已明确失败则不再视为进行中
		const queuedReanalyze = /正在(?:按当前提交)?重新分析/.test(r.result || "") && latest?.status !== "failed";
		const reanalyzing =
			!["done", "merging", "deploying", "observing"].includes(r.status) && (runningAnalyze || queuedReanalyze);
		if (reanalyzing) {
			const [runTone, runSymbol] = statusStyle.running;
			const runTitle = prose(queuedReanalyze ? r.result : "正在重新分析变更");
			const runNote =
				r.status === "blocked"
					? "上一轮处于已拦截状态，本轮分析完成后将自动更新结论。"
					: r.status === "rejected"
						? "上一轮处于已驳回状态，本轮分析完成后将自动更新结论。"
						: "本轮分析完成后将自动更新面板状态。";
			return `<div class="diagnosis ${runTone}">
      <span class="diagnosis-sign">${i(runSymbol, 21)}</span>
      <div class="reason"><strong>${runTitle}</strong>
      <p>${esc(runNote)}</p></div>
      ${latest ? `<a class="cta" href="${detailLink(latest, Math.max(0, latest.steps - 1))}">查看会话${i("arrow", 16)}</a>` : ""}
    </div>`;
		}
		const [tone, symbol] = statusStyle[r.status];
		const alert = ["blocked", "failed"].includes(r.status);
		const hasEvidence = alert || (r.status === "deferred" && Boolean(r.evidence));
		const review = r.status.startsWith("pending");
		const title = prose(review ? taskNote(r) : r.result);
		const blocks =
			r.status === "blocked" && r.analysis?.checks
				? r.analysis.checks.filter(([level]) => level === "block").map(([, text]) => text)
				: [];
		const blockDetail =
			blocks.length && !blocks.every((text) => (r.result || "").includes(text))
				? `<p class="recovery"><b>拦截原因：</b>${blocks.map(prose).join("；")}</p>`
				: "";
		const recovery =
			r.status === "deferred" && r.recovery ? `<p class="recovery"><b>恢复条件：</b>${prose(r.recovery)}</p>` : "";
		return `<div class="diagnosis ${tone}">
      <span class="diagnosis-sign">${i(symbol, 21)}</span>
      <div class="reason"><strong>${title}</strong>
      ${blockDetail}${recovery}<p>${esc(r.next)}</p></div>
      ${
							review
								? r.analysis
									? `<button class="cta" data-tab="analysis">查看分析${i("arrow", 16)}</button>`
									: ""
								: latest
									? `<a class="cta" href="${hasEvidence ? evidence(r) : detailLink(latest, Math.max(0, latest.steps - 1))}">${alert ? "追查原因" : hasEvidence ? "查看依据" : "查看会话"}${i("arrow", 16)}</a>`
									: ""
						}
    </div>`;
	}

	/**
	 * 显示会话入口和对应的可点击工具链(持久主会话展开各阶段与人类对话切片)。
	 * @param {object} r 上线单
	 * @return {string} 会话列表
	 */
	function sessionList(r) {
		const list = allFor(r);
		// 还在人工环节且只有单轮分析的任务，把决策所需的摘要直接接到该会话下方。
		const summary =
			list.length === 1 && (list[0].requestCount || 1) <= 1 && r.analysis
				? `<dl class="brief">
      ${fact("变更摘要", esc(r.analysis.summary))}
      ${r.analysis.risks.length ? fact("风险提示", r.analysis.risks.map(esc).join("<br>")) : ""}
      ${fact("上线后检查", r.analysis.postActions.map(esc).join("<br>"))}
    </dl>`
				: "";
		if (!list.length) return `<div class="session-list card"><p class="empty small">还没有这张 MR 的助手会话。</p></div>`;
		return `<div class="session-list card ${list.length >= 4 ? "compact" : ""}">${list
			.map((s, n) => {
				const sequence = calls(s);
				const displayStage = s.latestStage || s.stage;
				const subCount = s.subagentSummaries?.length || 0;
				const slices = s.requestSlices || [];
				const sliceHtml =
					slices.length > 1
						? `<div class="slice-list">${slices
								.slice()
								.reverse()
								.map((req) => {
									const label = stageLabel(req.stage);
									const who = req.actor
										? `<span class="slice-actor">${esc(triggerLabels[req.trigger] || "对话")} · ${esc(req.actor)}${req.role ? `(${roleLabels[req.role] || req.role})` : ""}</span>`
										: "";
									const stepCount = Math.max(0, (req.endCall ?? 0) - (req.startCall ?? 0));
									const idx = Math.min(Math.max(0, sequence.length - 1), req.startCall || 0);
									return `<a class="slice-row" href="${detailLink(s, idx)}">
                ${i(stageIcon[req.stage], 15)}
                <b>${esc(label)}</b>${who}
                <span class="slice-meta">${req.startedAt ? time(req.startedAt, true) : ""}${stepCount ? ` · ${stepCount} 次调用` : ""}${req.steerCount ? ` · ${req.steerCount} 次插话` : ""}</span>
                ${i("next", 14)}
              </a>`;
								})
								.join("")}</div>`
						: "";
				const isBatch = s.stage === "batch";
				const batchTag =
					isBatch && s.batchIids?.length
						? `<span class="batch-pill">${i("merge", 13)}合批 ${esc(s.batchIids.map((id) => `!${id}`).join("、"))}</span>`
						: "";
				const rowTitle = isBatch
					? `合批上线 · ${stageLabel(displayStage)}`
					: slices.length > 1
						? `主协调 · ${stageLabel(displayStage)}`
						: stageLabel(displayStage);
				return `<div class="session-item">
        <a class="session-row" href="${detailLink(s)}">
          <span class="stage-mark ${s.stage}">${i(stageIcon[isBatch ? "batch" : displayStage], 20)}</span>
          <span class="session-name"><strong>${esc(rowTitle)}</strong>${batchTag}${sessionBadge(s)}${subCount ? `<span class="subagent-pill">${i("robot", 13)}${subCount} 个子代理</span>` : ""}</span>
          <time>${time(s.startedAt, true)}</time>
          <span class="divided">${i("timer", 16)}${duration(s)}</span>
          <span class="divided">${i("tool", 15)}${s.steps} 次调用</span>${i("next", 17)}
        </a>
        ${sliceHtml}
        ${!sliceHtml && n === 0 && sequence.length ? `<div class="call-chain">${sequence.map((t) => `<a href="${detailLink(s, t.index)}" class="mini-call ${t.reply?.isError || t.name === "release_block" ? "warn" : !t.reply ? "live" : ""}" title="查看${toolTitle[t.name]}的参数和结果">${i(toolIcon[t.name], 14)}${t.name}</a>`).join(i("arrow", 14, "connector"))}</div>` : ""}
      </div>`;
			})
			.join("")}${summary}</div>`;
	}

	const analysisPanel = (r) => {
		const analysisTarget = stageSlice(allFor(r), "analyze");
		return !r.analysis
			? `<div class="card analysis-panel"><p class="empty small">还没有分析结果。</p></div>`
			: `<div class="card analysis-panel">
    <h3>${i("sprite", 18)}变更摘要</h3><p>${esc(r.analysis.summary)}</p>
    <h3>检查项</h3>
    ${r.analysis.checks.map(([level, text]) => `<p class="check-row ${level}">${i(level === "ok" ? "done" : level === "warn" ? "alert" : "stop", 16)}${esc(text)}</p>`).join("")}
    ${r.analysis.risks.length ? `<h3>风险</h3><p>${r.analysis.risks.map(esc).join("<br>")}</p>` : ""}
    <h3>上线后检查</h3><p>${r.analysis.postActions.map(esc).join("<br>")}</p>
    ${analysisTarget ? `<a class="textbtn" href="${detailLink(analysisTarget.session, analysisTarget.startCall)}">查看分析会话${i("arrow", 16)}</a>` : ""}
  </div>`;
	};
	const jobsPanel = (r) => {
		const shortOf = (p) =>
			String(p || "")
				.split("/")
				.pop() || String(p || "");
		const depLine = (d) => {
			const short = shortOf(d.project);
			const key = `${short}_${d.iid}`;
			const target = getRelease(key);
			const milestone = d.until === "done" ? "观察完成" : "部署校验通过";
			const ref = target
				? `<a class="mono" href="#mr/${key}">${esc(short)}!${d.iid}</a>`
				: `<span class="mono">${esc(short)}!${d.iid}</span>`;
			return `<p>${i("merge", 16)}${ref}<small>${milestone}${d.reason ? ` · ${esc(d.reason)}` : ""}</small></p>`;
		};
		const jobsHtml = r.jobs.length
			? r.jobs
					.map((job, n) => `<p>${i("cube", 17)}<span class="mono">${esc(job)}</span><small>顺序 ${n + 1}</small></p>`)
					.join("")
			: r.mergeOnly
				? `<p>${i("merge", 17)}<span>仅合并不部署</span><small>合并到目标分支后直接结束，不触发服务发布与线上观察</small></p>`
				: `<p><small>未选择上线 job</small></p>`;
		const rolloutStrategyHtml = r.rolloutStrategy
			? (() => {
					const s = r.rolloutStrategy;
					const orig = `${s.original?.maxSurge ?? "?"}/${s.original?.maxUnavailable ?? "?"}`;
					const temp = `${s.temporary?.maxSurge ?? "?"}/${s.temporary?.maxUnavailable ?? "?"}`;
					const statusNote = s.restoredAt
						? s.restoreSkippedReason
							? `恢复跳过（${s.restoreSkippedReason}）`
							: `已于 ${time(s.restoredAt, true)} 恢复为 ${orig}`
						: `待恢复为 ${orig}`;
					return `<h3>滚动策略自愈</h3><p><span class="mono">${esc(s.deployment)}</span> · ${esc(orig)} → ${esc(temp)}<small>${time(s.appliedAt, true)} · 新 Pod ${esc(s.pending)} Pending · ${esc(statusNote)}</small></p>`;
				})()
			: "";
		return `<div class="card job-panel">
    <h3>上线任务</h3>${jobsHtml}
    ${r.dependsOn?.length ? `<h3>前置依赖</h3>${r.dependsOn.map(depLine).join("")}` : ""}
    ${r.status === "deferred" && r.waitDeps?.length ? `<h3>当前等待前置单</h3>${r.waitDeps.map(depLine).join("")}` : ""}
    ${r.wait ? `<h3>等待条件</h3><p>${esc(r.wait.reason)} · 截止 ${time(r.wait.deadline, true)}</p>` : ""}
    ${rolloutStrategyHtml}
    ${r.rollout?.length ? `<h3>历史自动删除旧 Pod</h3>${r.rollout.map((x) => `<p>${esc(x.pod)}<small>${time(x.at, true)} · 新 Pod ${esc(x.pending)} 一直 Pending</small></p>`).join("")}` : ""}
  </div>`;
	};

	/** 渲染跨仓关联发布链卡片(上游前置单 → 当前单 → 下游等待单 + 跨仓同工单关联) */
	function chainCard(r) {
		const chain = releaseChain(r);
		if (!chain.hasAny) return "";
		const milestoneText = (until) => (until === "done" ? "观察完成" : "部署通过");
		const renderNode = (node, role) => {
			const rel = node.release;
			const statusHtml = rel ? badge(rel.status) : `<span class="badge gray">未同步</span>`;
			const tip = [`${node.project}!${node.iid}`, rel?.title || "", node.reason ? `依赖原因:${node.reason}` : ""]
				.filter(Boolean)
				.join(" · ");
			const meta =
				role === "current"
					? `<span class="chain-role">当前单</span>`
					: `<span class="chain-role">${role === "up" ? "前置" : "下游"} · ${milestoneText(node.until)}</span>`;
			const inner = `<div class="chain-node-top">${repoMark({ project: node.project }, 14)}<b class="mono">${esc(node.project)}!${node.iid}</b>${statusHtml}</div>
        <div class="chain-node-meta">${meta}${rel?.title ? `<span class="chain-node-title">${esc(rel.title)}</span>` : ""}</div>`;
			if (role === "current") return `<div class="chain-node current" title="${esc(tip)}">${inner}</div>`;
			if (rel)
				return `<a class="chain-node ${node.waiting ? "is-waiting" : ""}" href="#mr/${node.key}" title="${esc(tip)}">${inner}</a>`;
			return `<div class="chain-node stub ${node.waiting ? "is-waiting" : ""}" title="${esc(tip)}">${inner}</div>`;
		};
		const segments = [];
		if (chain.upstream.length) {
			segments.push(`<div class="chain-group">${chain.upstream.map((n) => renderNode(n, "up")).join("")}</div>`);
		}
		segments.push(
			`<div class="chain-group">${renderNode({ project: r.project, iid: r.iid, key: r.key, release: r }, "current")}</div>`,
		);
		if (chain.downstream.length) {
			segments.push(`<div class="chain-group">${chain.downstream.map((n) => renderNode(n, "down")).join("")}</div>`);
		}
		const woPills = (r.workorders || []).map((id) => `<span class="chain-wo-tag">工单 #${id}</span>`).join("");
		const sameWoHtml = chain.sameWorkorder.length
			? `<div class="chain-wo"><span>同工单跨仓关联：</span>${chain.sameWorkorder
					.map(
						({ release: other, shared }) =>
							`<a class="chain-wo-link" href="#mr/${other.key}" title="${esc(other.title)}">${repoMark(other, 13)}<b class="mono">${esc(other.project)}!${other.iid}</b>${badge(other.status)}<small>#${shared.join("/#")}</small></a>`,
					)
					.join("")}</div>`
			: "";
		return `<article class="chain-card card">
      <div class="chain-head"><h2>${i("merge", 16)}关联发布链</h2><div class="chain-head-tags">${woPills}</div></div>
      ${chain.upstream.length || chain.downstream.length ? `<div class="chain-flow">${segments.join(i("arrow", 16, "chain-arrow"))}</div>` : ""}
      ${sameWoHtml}
    </article>`;
	}
	const focusTabs = (r) => {
		const entries = [
			["log", "助手会话", allFor(r).length],
			["analysis", "分析报告"],
			["jobs", "上线 Job", r.jobs.length],
		];
		return `<div class="tabbar">${entries.map(([key, label, n]) => `<button data-tab="${key}" aria-pressed="${key === ui.tab}">${label}${n ? count(n) : ""}</button>`).join("")}
      <button data-all="${r.key}" class="textbtn history-link">${i("history", 15)}查历史</button></div>
      ${ui.tab === "log" ? sessionList(r) : ui.tab === "analysis" ? analysisPanel(r) : jobsPanel(r)}`;
	};

	/**
	 * 生成当前 MR 的上下文和追查入口。
	 * @param {object} r 上线单
	 * @return {string} 上线单详情
	 */
	function focusPanel(r) {
		return `<div class="focus-inner">
      <a href="#desk" class="mobile-back">${i("back", 17)}全部任务</a>
      <div class="crumb-line">${titleMeta(r)}${copyButton(`${r.project} !${r.iid}`, "复制仓库和 MR 编号")}
        <button class="textbtn more-info" data-modal="release">${i("file", 16)}MR 信息${i("next", 14)}</button></div>
      <div class="headline"><h1>${esc(r.title)}</h1>${badge(r.status)}</div>
      <div class="byline"><span class="person"><span class="avatar">${esc((r.author || "?")[0])}</span>${esc(r.author)} 发起</span>
        <span>${i("branch", 15)}prod</span>${r.jobs.length ? `<button data-tab="jobs" title="查看全部上线任务">${i("cube", 16)}${esc(r.jobs[0])}${r.jobs.length > 1 ? ` 等 ${r.jobs.length} 项` : ""}</button>` : r.mergeOnly ? `<button data-tab="jobs" title="仅合并不部署">${i("merge", 16)}仅合并不部署</button>` : ""}
        ${r.webUrl ? `<a class="textbtn" href="${esc(r.webUrl)}" target="_blank" rel="noopener">${i("open", 15)}在 GitLab 打开</a>` : ""}
      </div>
      <article class="flow-card card">
        <div class="flow-heading"><h2>上线进度</h2><span>${i("clock", 15)}${r.status === "blocked" ? "拦截于" : r.status.startsWith("pending") ? "开始等待于" : "当前状态始于"} ${time(r.stateSince, true)}</span></div>
        ${flow(r)}${diagnosis(r)}
      </article>
      ${chainCard(r)}
      <section class="focus-tabs">${focusTabs(r)}</section>
    </div>`;
	}

	/**
	 * 把待人工处理的任务放在自动执行的任务之前。
	 * @param {object|undefined} target 地址指定的上线单，结束后仍可查看详情
	 * @return {string} 值班台标记
	 */
	function desk(target) {
		const list = work().filter((r) => !ui.project || ui.project === r.project);
		const r = target || list.find((r) => r.key === ui.key) || list[0];
		if (!r) return quiet();
		ui.key = r.key;
		return `<div class="desk ${ui.page === "mr" ? "narrow-focus" : ""}">
      <aside class="inbox">
        <div class="inbox-head"><h2>当前上线${count(list.length)}</h2>${picker("project", "全部仓库", repos(), ui.project, "sliders")}</div>
        <div class="inbox-list">${taskGroup(list.filter(needsHelp), true)}${taskGroup(
									list.filter((r) => !needsHelp(r)),
									false,
								)}</div>
      </aside>
      <section class="focus" aria-label="上线详情">${focusPanel(r)}</section>
    </div>`;
	}

	const shortArgs = (call) => {
		const a = call.args || {};
		if (call.name === "subagent") {
			if (Array.isArray(a.tasks) && a.tasks.length) {
				const roles = a.tasks.map((x) => subagentRoles?.[x.agent] || x.agent).filter(Boolean);
				return `并行派出 ${a.tasks.length} 个子代理(${roles.join("、")})`;
			}
			if (a.agent) return `${subagentRoles?.[a.agent] || a.agent}${a.title ? `: ${a.title}` : ""}`;
			if (a.action) return `${a.action}${a.childId ? ` ${a.childId.slice(0, 8)}` : ""}`;
		}
		if (a.path) return a.path;
		if (a.resource) return [a.namespace, a.resource, a.name].filter(Boolean).join(" / ");
		return call.hint || a.reason || a.message || a.command || a.summary || a.jobs?.join(" · ") || JSON.stringify(a);
	};

	/** 渲染与某次 subagent 调用关联的子代理卡片列表,支持点击下钻查看完整回放 */
	function subagentCards(s, t) {
		if (s.isSubagent || t.name !== "subagent") return "";
		const all = s.subagents || [];
		if (!all.length) return "";
		let matched = all.filter((sub) => sub.toolCallId === t.id);
		if (!matched.length && t.args?.childId) matched = all.filter((sub) => sub.childId === t.args.childId);
		if (!matched.length && t.args?.taskId) matched = all.filter((sub) => sub.runId === t.args.taskId);
		if (!matched.length) return "";
		return `<div class="subagent-cards">
      <div class="code-title"><h3>派出的只读子代理</h3><small>点击查看子代理回放</small></div>
      ${matched
							.map((sub) => {
								const roleName = subagentRoles?.[sub.role] || sub.role;
								const took = sub.endedAt ? toolTime(Math.max(0, sub.endedAt - sub.createdAt)) : "运行中";
								return `<a class="subagent-card" href="${subagentLink(s.sessionId, sub.childId)}">
            <div class="subagent-card-head">
              <span class="subagent-role">${i(stageIcon[sub.role], 15)}<b>${esc(roleName)}</b></span>
              ${subagentBadge(sub.status)}
              <span class="mono took">${esc(took)}</span>
            </div>
            <p class="subagent-card-task">${esc(sub.title || sub.task || sub.childId)}</p>
            <span class="subagent-card-link">进入子代理回放${i("arrow", 14)}</span>
          </a>`;
							})
							.join("")}
    </div>`;
	}

	/**
	 * 展示原始参数与返回。仍在执行的工具保持等待状态。
	 * @param {object} s 会话
	 * @return {string} 调用详情
	 */
	function inspector(s) {
		const tools = calls(s);
		const ix = ui.selectedTool;
		const t = tools[ix];
		if (!t) return '<p class="empty small">本次会话只有模型文字输出。</p>';
		const { reply } = t;
		const error = reply?.isError;
		const args = JSON.stringify(t.args, null, 2);
		return `<div class="inspect-heading">
      <button class="iconbtn mobile-close" aria-label="返回会话" data-action="close-inspect">${i("back", 20)}</button>
      <h2>工具详情</h2>
      <div class="step-switch">
        <button class="iconbtn" data-tool="${ix - 1}" aria-label="上一次调用" title="上一次调用" ${ix ? "" : "disabled"}>${i("prev", 17)}</button>
        <span class="mono">${ix + 1} <em>/</em> ${tools.length}</span>
        <button class="iconbtn" data-tool="${ix + 1}" aria-label="下一次调用" title="下一次调用" ${ix + 1 < tools.length ? "" : "disabled"}>${i("next", 17)}</button>
      </div>
    </div>
    <div class="tool-name">
      <strong>${i(toolIcon[t.name], 19)}${t.name}</strong>
      <span class="session-state ${reply ? (error ? "red" : "green") : "blue"}">${i(!reply ? "load" : error ? "fail" : "done", 15)}${!reply ? "执行中" : error ? "失败" : "成功"}</span>
      ${t.ms != null ? `<span class="mono took">${toolTime(t.ms)}</span>` : ""}
    </div>
    ${subagentCards(s, t)}
    <div class="codeblock">
      <div class="code-title"><h3>调用参数</h3><small>JSON</small>${copyButton(args, "复制调用参数")}</div>
      <pre class="codebox input"><code>${markedCode(args)}</code></pre>
    </div>
    <div class="codeblock">
      <div class="code-title"><h3>返回结果</h3>${reply ? `<small>${i("lock", 13)}已打码</small>${copyButton(reply.result, "复制返回结果")}` : ""}</div>
      ${
							reply
								? `<pre class="codebox output ${error ? "error" : ""}"><code>${markedCode(reply.result)}</code></pre>
        ${reply.truncated ? '<p class="crop-note">结果已截断，最多保留 4000 字。</p>' : ""}`
								: `<div class="waiting">${i("load", 18)}正在等待工具返回</div>`
						}
    </div>`;
	}

	/**
	 * 呈现模型每一轮的正文、判断依据和全部工具入口。
	 * @param {object} t 当前轮次
	 * @return {string} 回放条目
	 */
	function transcriptItem(t) {
		const selected = t.calls.some((x) => x.index === ui.selectedTool);
		return `<li class="turn ${selected ? "active" : ""}">
      <span class="turn-n" aria-label="第 ${t.turn + 1} 轮">${String(t.turn + 1).padStart(2, "0")}</span>
      <div class="turn-main">
        <p>${prose(t.text)}</p>
        <div class="turn-meta">
          ${t.thinking ? `<button class="think" data-thinking="${t.turn}" aria-expanded="${selected}">${i("brain", 15)}思考摘要${i("down", 13)}</button>` : `<span class="answer-tag">${i("chat", 14)}最终回复</span>`}
          ${tokenDisplay(t.usage)}
        </div>
        ${t.thinking ? `<div class="thought" id="thought-${t.turn}" ${selected ? "" : "hidden"}>${prose(t.thinking)}</div>` : ""}
        ${t.calls
									.map(
										(c) => `<button class="tool-button" data-tool="${c.index}" aria-pressed="${c.index === ui.selectedTool}">
          ${i(toolIcon[c.name], 17)}<b>${c.name}</b>
          <span class="arg-mini" title="${esc(shortArgs(c))}">${esc(shortArgs(c))}</span>
          <span class="tool-ms ${c.reply?.isError ? "error" : ""}">${i(!c.reply ? "load" : c.reply.isError ? "fail" : "check", 15)}${toolTime(c.ms)}</span>${i("next", 16)}
        </button>`,
									)
									.join("")}
      </div>
    </li>`;
	}

	/**
	 * 将模型轮次和当前调用保持在同一个阅读视口(支持主会话阶段分节与子代理下钻视图)。
	 * @param {object} s 当前会话(主会话或子代理)
	 * @return {string} 会话回放页面
	 */
	function trace(s) {
		const focused = getRelease(ui.key);
		const r = s.stage === "batch" && focused && allFor(focused).includes(s) ? focused : s.release;
		const list = turns(s);
		const parent = ui.session;
		const options = Object.fromEntries(
			allFor(r).map((x) => [
				x.sessionId,
				x.stage === "batch" ? `合批 · ${stageLabel(x.latestStage || x.stage)}` : stageLabel(x.latestStage || x.stage),
			]),
		);
		const prompt = s.transcript.find((x) => x.type === "prompt") || { text: "" };
		const origin = ui.from === "#history" ? "会话历史" : "值班台";
		const parentToolIndex =
			s.isSubagent && parent
				? Math.max(
						0,
						calls(parent).findIndex((c) => c.id === s.parentToolCallId),
					)
				: 0;
		const backHref = s.isSubagent && parent ? detailLink(parent, parentToolIndex) : ui.from;
		const backText = s.isSubagent ? "返回主会话" : origin;

		const sliceByTurn = new Map();
		const detailsById = new Map((s.requestDetails || []).map((req) => [req.requestId, req]));
		if (!s.isSubagent && s.requestSlices?.length) {
			const showDividers =
				s.requestSlices.length > 1 || s.requestSlices.some((req) => req.trigger && req.trigger !== "stage");
			if (showDividers) {
				for (const slice of s.requestSlices) {
					const items = sliceByTurn.get(slice.startTurn) || [];
					items.push(slice);
					sliceByTurn.set(slice.startTurn, items);
				}
			}
		}

		const renderDivider = (slice) => {
			const reqDetail = detailsById.get(slice.requestId);
			const source = slice.trigger && triggerLabels[slice.trigger] ? triggerLabels[slice.trigger] : "自动阶段";
			const who = slice.actor ? `${slice.actor}${slice.role ? `(${roleLabels[slice.role] || slice.role})` : ""}` : "";
			const steers = (reqDetail?.steers || [])
				.map(
					(st) =>
						`<div class="steer-note">${i("chat", 13)}<b>运行中插话</b><span>${esc(st.input)}</span><time>${time(st.at, true)}</time></div>`,
				)
				.join("");
			return `<li class="phase-divider">
        <div class="phase-divider-head">
          ${i(stageIcon[slice.stage], 15)}
          <b>${esc(stageLabel(slice.stage))}</b>
          <span class="phase-source">${esc(source)}${who ? ` · ${esc(who)}` : ""}</span>
          ${slice.startedAt ? `<time>${time(slice.startedAt, true)}</time>` : ""}
        </div>
        ${steers}
      </li>`;
		};

		const roundsHtml =
			list
				.map((t) => {
					const dividers = (sliceByTurn.get(t.turn) || []).map(renderDivider).join("");
					return dividers + transcriptItem(t);
				})
				.join("") || '<li class="empty small">模型还没有输出。</li>';

		const headingTitle = s.isSubagent
			? `子代理 · ${subagentRoles?.[s.role] || s.role}`
			: s.stage === "batch"
				? `合批会话 · ${(s.batchIids || [s.iid]).map((id) => `!${id}`).join("、")}`
				: "会话回放";
		const promptLabel = s.isSubagent ? "子代理任务" : "阶段提示";
		const promptPreview = s.isSubagent
			? s.title || s.task || prompt.text.split("\n").find((x) => x.trim()) || ""
			: prompt.text
					.split("\n")
					.map((x) => x.trim())
					.find((x) => x && !x.startsWith("#")) || "";

		return `<div class="trace-layout">
      <div class="context-bar">
        <a class="back-link" href="${backHref}" aria-label="${backText}">${i("back", 18)}<span>${backText}</span></a>
        <div class="crumb-line">${titleMeta(r)}</div>
        <strong>${esc(s.isSubagent && s.title ? `${s.title} · ${r.title}` : r.title)}</strong>${badge(r.status)}
        <div class="context-actions">${s.isSubagent ? `<span class="subagent-pill">${i("robot", 14)}只读子代理</span>` : picker("session", "", options, s.sessionId, stageIcon[s.latestStage || s.stage])}
          <button class="textbtn" data-modal="meta">${i("info", 17)}<span>会话信息</span></button>
        </div>
      </div>
      <div class="reading">
        <section class="walk">
          <div class="walk-heading">
            <h1>${esc(headingTitle)}</h1>${sessionBadge(s)}
            <button data-modal="prompt" class="textbtn">${i("file", 16)}系统提示</button>
          </div>
          <div class="walk-summary">
            <span>${esc(list[0]?.model || s.model || "")}</span><span><time>${shortDate(s.startedAt)} ${time(s.startedAt, true)}</time></span>
            <span>${duration(s)}</span><span>${list.length} 轮对话</span><span>${s.steps} 次调用</span>
            ${!s.isSubagent && s.subagents?.length ? `<span>${s.subagents.length} 个子代理</span>` : ""}
          </div>
          ${s.failure ? `<div class="failure-line">${i("fail", 16)}${esc(s.failure)}</div>` : ""}
          <button class="prompt-strip" data-modal="phase">
            ${i("terminal", 17)}<b>${promptLabel}</b><span>${esc(promptPreview)}</span>${i("open", 16)}
          </button>
          <ol class="rounds">${roundsHtml}</ol>
          <div class="endline">${s.status === "running" ? "正在等待下一条事件" : s.status === "failed" ? "会话失败" : "会话结束"}<time>${s.endedAt ? time(s.endedAt, true) : ""}</time></div>
        </section>
        <aside class="inspect-body ${ui.inspectorOpen ? "show-inspector" : ""}" aria-label="工具详情">${inspector(s)}</aside>
      </div>
    </div>`;
	}

	/**
	 * 切换证据时保留会话的阅读位置，并同步可分享的本地地址。
	 * @param {number} ix 工具下标
	 * @return {void}
	 */
	function selectTool(ix) {
		const s = activeSession();
		if (!s || !calls(s)[ix]) return;
		ui.selectedTool = ix;
		ui.inspectorOpen = true;
		history.replaceState(null, "", detailLink(s, ix));
		const pane = $(".inspect-body");
		pane.innerHTML = inspector(s);
		pane.scrollTop = 0;
		pane.classList.add("show-inspector");
		document.querySelectorAll(".tool-button").forEach((btn) => {
			btn.setAttribute("aria-pressed", String(+btn.dataset.tool === ix));
		});
		const active = $('.tool-button[aria-pressed="true"]');
		$(".turn.active")?.classList.remove("active");
		active?.closest(".turn").classList.add("active");
		if (window.innerWidth > 900) active?.scrollIntoView({ block: "nearest" });
	}

	const pageSize = 7;
	/**
	 * 判断会话是否代表所属上线单的最新/证据会话，用于关联上线结果展示。
	 * @param {object} s 会话
	 * @return {boolean} 是否为该上线单最近或证据会话
	 */
	const isPrimaryReleaseSession = (s) => {
		const r = s.release;
		if (!r || r.status === "unknown") return false;
		if (r.evidence?.sessionId === s.sessionId) return true;
		return allFor(r)[0]?.sessionId === s.sessionId;
	};
	/** 上线单本身失败且本会话为代表会话（如复盘会话跑完后 s.status=done，但上线单仍为 failed） */
	const isReleaseFailedSession = (s) =>
		s.status === "done" && s.release?.status === "failed" && isPrimaryReleaseSession(s);
	/** 会话历史筛选与 30 天柱状图使用的展示状态桶，避免上线失败单只计入绿色已完成 */
	const historyStatus = (s) =>
		s.status === "running" ? "running" : s.status === "failed" || isReleaseFailedSession(s) ? "failed" : "done";
	const histMatches = () => {
		const f = ui.filters;
		return sessions.filter(
			(s) =>
				(!f.project || f.project === s.project) &&
				(!f.stage || f.stage === s.stage || s.stages?.includes(f.stage)) &&
				(!f.status || f.status === historyStatus(s)) &&
				(!f.q || matchSession(s, f.q)),
		);
	};
	const segments = ["done", "failed", "running"];
	const byState = (list) =>
		Object.fromEntries(segments.map((key) => [key, list.filter((s) => historyStatus(s) === key).length]));

	/**
	 * 所有柱子与下方记录使用同一套条件。选中某天只缩小列表，保留相邻日期作比较。
	 * @param {object[]} filtered 过滤后的会话
	 * @return {string} 近三十天分布及图例
	 */
	function dailyChart(filtered) {
		const dates = Array.from({ length: 30 }, (_, index) => demo.now - (29 - index) * day);
		const daily = dates.map((at) => {
			const list = filtered.filter((s) => date(s.startedAt) === date(at));
			return { at, total: list.length, buckets: byState(list) };
		});
		const counts = byState(filtered);
		const max = Math.max(1, ...daily.map((d) => d.total));
		return `<section class="card history-chart" aria-label="按天筛选">
      <div class="chart-heading">
        <span>近 30 天</span><div><b>${filtered.length}</b> 次会话</div>
        <small>${shortDate(dates[0])} – ${shortDate(demo.now)}</small>
      </div>
      <div class="chart-area">
        <div class="legend">${segments.map((k) => `<span>${dot(k)}${sessionLabels[k]} <b>${counts[k]}</b></span>`).join("")}
          <button class="clear-day" data-day="" ${ui.filters.day ? "" : "disabled"}>${ui.filters.day ? `${i("close", 14)}清除日期` : "点击柱形按天筛选"}</button>
        </div>
        <div class="columns">${daily
									.map(({ at, total, buckets }, j) => {
										const selected = ui.filters.day === date(at);
										const full = `${shortDate(at)} ${weekday(at)}，${total} 次会话，${buckets.failed} 次失败`;
										return `<button data-day="${date(at)}" class="column ${total ? "" : "zero"}" aria-label="${full}" aria-pressed="${selected}" title="${full}">
            <span class="histogram">
              ${segments
															.slice()
															.reverse()
															.map((k) =>
																buckets[k]
																	? `<span class="${k}" style="height:${Math.max(3, Math.round((buckets[k] * 76) / max))}px"></span>`
																	: "",
															)
															.join("")}
            </span>
            <span class="axis">${j === 29 ? "今天" : j === 0 || (j + 1) % 5 === 0 ? date(at).slice(5).replace("-", "/") : ""}</span>
          </button>`;
									})
									.join("")}</div>
      </div>
    </section>`;
	}

	/**
	 * 记录按会话开始时间排序，MR 状态和会话执行状态分别展示。
	 * @param {object} s 会话
	 * @return {string} 可点击的会话行
	 */
	function historyRow(s) {
		const r = s.release;
		const tool = calls(s).find((c) => c.reply?.isError || c.id === r.evidence?.toolCallId);
		const target = detailLink(s, tool?.index);
		const dt =
			date(s.startedAt) === date(demo.now)
				? "今天"
				: date(s.startedAt) === date(demo.now - day)
					? "昨天"
					: date(s.startedAt).slice(5).replace("-", "/");
		const displayStage = s.latestStage || s.stage;
		const isBatch = s.stage === "batch" && s.batchIids?.length > 1;
		const mrRefs = isBatch ? s.batchIids.map((id) => `!${id}`).join("、") : `!${r.iid}`;
		const primary = isPrimaryReleaseSession(s);
		const evidenceFlag =
			primary && (r.status === "failed" || r.status === "blocked")
				? `<span class="blocked-flag">${r.status === "failed" ? "上线失败" : "MR 已拦截"}</span>`
				: "";
		const stateBadge = isReleaseFailedSession(s)
			? `<span class="session-state red">${i("fail", 15)}上线失败</span>`
			: sessionBadge(s);
		return `<a class="history-row" href="${target}">
      <span class="hist-time">${dt} <time>${time(s.startedAt, true)}</time></span>
      <span class="hist-mr">
        <span class="repo-tile ${repoIcon(r)}">${repoMark(r, 19)}</span>
        <span><strong>${esc(isBatch ? `合批上线 ${mrRefs}` : r.title)}${evidenceFlag}</strong><small>${r.project} <b class="mono">${esc(mrRefs)}</b></small></span>
      </span>
      <span class="hist-stage">${i(stageIcon[isBatch ? "batch" : displayStage], 16)}${esc(isBatch ? `合批 · ${stageLabel(displayStage)}` : stageLabel(displayStage))}</span>${stateBadge}
      <span class="hist-calls">${s.steps} 次</span><span class="hist-duration">${duration(s)}</span>${i("next", 16)}
    </a>`;
	}

	const tableHeading = `<div class="history-row table-heading">
    <span>开始时间 ↓</span><span>合并请求</span><span>会话阶段</span><span>会话状态</span><span>工具调用</span><span>持续时间</span><span></span>
  </div>`;
	const resultTable = (filtered) => {
		const f = ui.filters;
		const list = f.day ? filtered.filter((s) => date(s.startedAt) === f.day) : filtered;
		const pages = Math.max(1, Math.ceil(list.length / pageSize));
		f.page = Math.max(1, Math.min(f.page, pages));
		const first = (f.page - 1) * pageSize;
		const narrowed = !!(f.day || f.project || f.stage || f.status || f.q);
		const pagination = Array.from({ length: pages }, (_, idx) => idx + 1).filter(
			(n) =>
				n === 1 ||
				n === pages ||
				Math.abs(f.page - n) <= 1 ||
				(n <= 3 && f.page < 3) ||
				(n > pages - 3 && f.page > pages - 2),
		);
		return `<section class="history-table card">
      ${tableHeading}
      ${
							list
								.slice(first, first + pageSize)
								.map((s) => historyRow(s))
								.join("") ||
							`<div class="empty">${i("search", 27)}<strong>没有符合条件的会话</strong><button class="textbtn" data-action="reset">清除筛选</button></div>`
						}
      <div class="pager">
        <span>${f.day ? `${f.day.slice(5).replace("-", " 月 ")} 日 · ` : ""}共 ${list.length} 次会话</span>
        ${narrowed ? `<button data-action="reset" class="textbtn clear-filters">清除筛选</button>` : ""}
        <div class="pages">
          <button data-page="${f.page - 1}" aria-label="上一页" ${f.page === 1 ? "disabled" : ""}>${i("prev", 15)}</button>
          ${pagination.map((n, idx) => `${idx && n > pagination[idx - 1] + 1 ? "<span>…</span>" : ""}<button data-page="${n}" ${n === f.page ? 'aria-current="page"' : ""}>${n}</button>`).join("")}
          <button data-page="${f.page + 1}" aria-label="下一页" ${f.page === pages ? "disabled" : ""}>${i("next", 15)}</button>
        </div>
      </div>
    </section>`;
	};

	/**
	 * 构建保留期内的历史检索页面。
	 * @return {string} 会话历史
	 */
	function archive() {
		const f = ui.filters;
		const filtered = histMatches();
		return `<div class="history-inner">
      <div class="history-toolbar">
        <h1>会话历史</h1><span class="retention">${i("clock", 15)}保留 30 天</span>
        <div class="history-controls">
          <label class="query">${i("search", 16)}<input type="search" value="${esc(f.q)}" placeholder="MR 编号、标题或作者" aria-label="按 MR、标题、作者或会话编号搜索" id="history-query"></label>
          ${picker("filter-project", "全部仓库", repos(), f.project, "repo")}
          ${picker("filter-stage", "全部阶段", stages, f.stage)}
          ${picker("filter-status", "全部状态", sessionLabels, f.status)}
        </div>
      </div>
      <div id="history-results">${dailyChart(filtered)}${resultTable(filtered)}</div>
    </div>`;
	}

	/**
	 * 渲染左侧上线经验目录树(索引置顶 + 目录分组 + 可折叠历史归档)。
	 * @param {object} catalog 接口返回的 spec 目录总览
	 * @return {string} 列表 HTML
	 */
	function specListHtml(catalog) {
		const q = ui.specQuery.trim();
		const active = (catalog.items || []).filter((item) => matchSpec(item, q));
		const archived = (catalog.archived || []).filter((item) => matchSpec(item, q));
		const indexItem = active.find((item) => item.isIndex);
		const regular = active.filter((item) => !item.isIndex);

		const isBaseline = (item) =>
			!item.isIndex &&
			!item.parseError &&
			item.stages.length > 0 &&
			item.jobs.length === 0 &&
			item.paths.length === 0 &&
			item.triggers.length === 0 &&
			item.keywords.length === 0;

		const renderActiveCard = (item) => {
			const selected = ui.specPath === item.path;
			const rel = item.path.replace(/^specs\//, "");
			const healthBadge =
				item.errors > 0 || item.parseError
					? `<span class="spec-flag red">${item.errors || 1} 错误</span>`
					: item.warnings > 0
						? `<span class="spec-flag amber">${item.warnings} 提醒</span>`
						: "";
			const rolePill = item.isIndex
				? '<span class="spec-pill blue">索引</span>'
				: isBaseline(item)
					? '<span class="spec-pill green">通用基线</span>'
					: item.kind
						? `<span class="spec-pill">${esc(item.kind)}</span>`
						: "";
			return `<a class="task spec-item ${selected ? "selected" : ""}" href="${specLink(item.path)}" ${selected ? 'aria-current="true"' : ""}>
        <div class="task-title"><strong>${esc(item.title)}</strong>${healthBadge}</div>
        <div class="spec-item-path mono">${i(item.isIndex ? "book" : "file", 13)}<span>${esc(rel)}</span></div>
        <div class="task-detail spec-item-meta"><span>${rolePill}${item.stages?.length ? `<span class="spec-stage-count">${item.stages.length} 个阶段</span>` : ""}</span><span>${item.lines} 行 · ${formatBytes(item.bytes)}</span></div>
      </a>`;
		};

		const groups = [];
		const byGroup = new Map();
		for (const item of regular) {
			if (!byGroup.has(item.group)) {
				byGroup.set(item.group, []);
				groups.push(item.group);
			}
			byGroup.get(item.group).push(item);
		}

		const parts = [];
		if (indexItem) {
			parts.push(
				`<section class="task-group spec-index-pin"><div class="tasks">${renderActiveCard(indexItem)}</div></section>`,
			);
		}
		for (const group of groups) {
			const list = byGroup.get(group);
			const foldKey = `spec:${group}`;
			const folded = !q && ui.folded.has(foldKey);
			parts.push(`<section class="task-group">
        <button class="group-title" data-fold="${esc(foldKey)}" aria-expanded="${!folded}">
          ${i("list", 15)}${esc(specGroupTitle(group))}${count(list.length)}${i(folded ? "next" : "down", 16)}
        </button>
        <div class="tasks" ${folded ? "hidden" : ""}>${list.map(renderActiveCard).join("")}</div>
      </section>`);
		}

		if (archived.length > 0) {
			const open = ui.specArchiveOpen || Boolean(q);
			parts.push(`<section class="task-group spec-archive-group">
        <button class="group-title" data-action="toggle-spec-archive" aria-expanded="${open}">
          ${i("history", 15)}历史归档 (archive)${count(archived.length)}${i(open ? "down" : "next", 16)}
        </button>
        <div class="tasks" ${open ? "" : "hidden"}>${archived
									.map((item) => {
										const selected = ui.specPath === item.path;
										const rel = item.path.replace(/^specs\/archive\//, "");
										return `<a class="task spec-item archived ${selected ? "selected" : ""}" href="${specLink(item.path)}" ${selected ? 'aria-current="true"' : ""}>
              <div class="task-title"><strong>${esc(item.title)}</strong><span class="spec-pill gray">归档</span></div>
              <div class="spec-item-path mono">${i("file", 13)}<span>${esc(rel)}</span></div>
              <div class="task-detail spec-item-meta"><span>${esc(item.group)}</span><span>${item.lines} 行 · ${formatBytes(item.bytes)}</span></div>
            </a>`;
									})
									.join("")}</div>
      </section>`);
		}

		if (!parts.length) {
			return `<div class="empty small"><strong>没有匹配的上线经验</strong>${q ? '<button class="textbtn" data-action="reset-spec-query">清除筛选</button>' : ""}</div>`;
		}
		return parts.join("");
	}

	/**
	 * 渲染右侧单篇上线经验详情与只读正文。
	 * @param {object} catalog 目录总览
	 * @param {string} targetPath 选中的 spec 路径
	 * @return {string} 右侧面板 HTML
	 */
	function specReaderHtml(catalog, targetPath) {
		const back = `<a class="mobile-back" href="#specs">${i("back", 15)}返回目录</a>`;
		if (!targetPath) {
			return `<div class="focus-inner">${back}<div class="empty">${i("book", 22)}<strong>specs/ 目录下暂无文档</strong></div></div>`;
		}
		const known =
			(catalog.items || []).some((item) => item.path === targetPath) ||
			(catalog.archived || []).some((item) => item.path === targetPath);
		if (!known) {
			return `<div class="focus-inner">${back}<div class="empty">${i("info", 22)}<strong>未找到文档 <code>${esc(targetPath)}</code></strong><a class="textbtn" href="#specs">返回上线经验目录</a></div></div>`;
		}
		const file = demo.cachedSpecFile?.(targetPath);
		if (!file) {
			if (ui.specFileError === targetPath) {
				return `<div class="focus-inner">${back}<div class="empty">${i("fail", 22)}<strong>读取文档失败</strong><button class="textbtn" data-action="reload-spec-file">重试</button></div></div>`;
			}
			return `<div class="focus-inner">${back}<div class="empty">${i("load", 22)}正在读取文档…</div></div>`;
		}

		const fm = file.frontmatter;
		const isBaseline =
			fm &&
			fm.stages.length > 0 &&
			fm.jobs.length === 0 &&
			fm.paths.length === 0 &&
			fm.triggers.length === 0 &&
			fm.keywords.length === 0;
		const headTags = [
			file.archived ? '<span class="badge gray">已归档</span>' : "",
			file.isIndex ? '<span class="badge blue">索引</span>' : "",
			fm?.kind ? `<span class="spec-pill">${esc(fm.kind)}</span>` : "",
			fm?.priority ? `<span class="spec-pill amber">priority: ${esc(fm.priority)}</span>` : "",
			fm?.load ? `<span class="spec-pill blue">load: ${esc(fm.load)}</span>` : "",
		]
			.filter(Boolean)
			.join("");

		const metaRows = [];
		if (fm) {
			metaRows.push(
				`<div><dt>生效阶段</dt><dd>${fm.stages.length ? fm.stages.map((s) => `<span class="spec-chip">${esc(stageLabel(s))}</span>`).join("") : "<span>—</span>"}</dd></div>`,
			);
			metaRows.push(
				`<div><dt>适用仓库</dt><dd>${
					fm.projects.length
						? fm.projects
								.map((p) => {
									const short = p.split("/").pop() || p;
									return `<span class="spec-chip mono" title="${esc(p)}">${esc(short)}</span>`;
								})
								.join("")
						: '<span class="spec-muted">全部受管仓库</span>'
				}</dd></div>`,
			);
			const triggerChips = [];
			if (isBaseline) {
				triggerChips.push('<span class="spec-pill green">阶段通用基线（无条件注入）</span>');
			} else {
				for (const job of fm.jobs) triggerChips.push(`<span class="spec-chip mono" title="job">job: ${esc(job)}</span>`);
				for (const p of fm.paths)
					triggerChips.push(`<span class="spec-chip mono" title="路径 glob">path: ${esc(p)}</span>`);
				for (const t of fm.triggers)
					triggerChips.push(`<span class="spec-chip blue" title="显式触发词">trigger: ${esc(t)}</span>`);
				for (const k of fm.keywords) triggerChips.push(`<span class="spec-chip" title="关键词">kw: ${esc(k)}</span>`);
			}
			metaRows.push(
				`<div><dt>路由触发</dt><dd>${triggerChips.length ? triggerChips.join("") : '<span class="spec-muted">按正文与标题按需检索</span>'}</dd></div>`,
			);
		}

		const readablePaths = new Set([
			...(catalog.items || []).map((item) => item.path),
			...(catalog.archived || []).map((item) => item.path),
		]);
		const fileFindings = (catalog.findings || []).filter((item) => item.file === file.path);
		const repoFindings = file.isIndex ? catalog.findings || [] : [];
		const renderRepoFinding = (f) => {
			const target = readablePaths.has(f.file)
				? `<a class="spec-link mono" href="${specLink(f.file)}">${esc(f.file)}:${f.line}</a>`
				: `<code class="mono">${esc(f.file)}:${f.line}</code>`;
			return `<li><span class="spec-flag ${f.severity === "error" ? "red" : "amber"}">${f.severity}</span> ${target} ${esc(f.message)}</li>`;
		};
		const alertBox =
			file.parseError || fileFindings.length > 0
				? `<section class="spec-alert ${file.parseError || fileFindings.some((f) => f.severity === "error") ? "is-error" : "is-warn"}">
            <strong>${i("alert", 16)}文档体检提示</strong>
            <ul>
              ${file.parseError ? `<li><span class="mono">parse</span> ${esc(file.parseError)}</li>` : ""}
              ${fileFindings
															.map(
																(f) =>
																	`<li><span class="spec-flag ${f.severity === "error" ? "red" : "amber"}">${f.severity}</span> <code class="mono">L${f.line} · ${esc(f.rule)}</code> ${esc(f.message)}</li>`,
															)
															.join("")}
            </ul>
          </section>`
				: repoFindings.length > 0
					? `<section class="spec-alert is-warn">
              <strong>${i("alert", 16)}全仓体检提醒（${catalog.summary.errors} 错误 / ${catalog.summary.warnings} 提醒）</strong>
              <ul>${repoFindings.slice(0, 12).map(renderRepoFinding).join("")}</ul>
            </section>`
					: "";

		const truncatedBanner = file.truncated
			? `<div class="spec-alert is-warn"><strong>${i("info", 15)}文档超出 64 KB 展示上限，已截断尾部内容。</strong></div>`
			: "";

		const contentHtml =
			ui.specMode === "raw"
				? `<pre class="codebox output spec-raw"><code>${markedCode(file.raw)}</code></pre>`
				: `<article class="spec-md">${renderMarkdown(file.isIndex ? file.raw : file.body, file.path)}</article>`;

		return `<div class="focus-inner spec-focus-inner">
      ${back}
      <section class="card spec-head">
        <div class="spec-head-top">
          <div class="spec-head-title">
            <div class="spec-tags">${headTags}</div>
            <h1>${esc(file.title)}</h1>
          </div>
          <div class="spec-actions">
            <div class="spec-mode" role="group" aria-label="文档查看方式">
              <button type="button" data-spec-mode="rendered" aria-pressed="${ui.specMode === "rendered"}">渲染视图</button>
              <button type="button" data-spec-mode="raw" aria-pressed="${ui.specMode === "raw"}">原始 Markdown</button>
            </div>
            ${copyButton(file.raw, "复制全文")}
          </div>
        </div>
        <div class="spec-path-bar">
          <span class="spec-path-text mono">${i("file", 14)}<code>${esc(file.path)}</code>${copyButton(file.path, "复制路径")}</span>
          <span class="spec-stats mono">rev ${esc(file.revision)} · ${file.lines} 行 · ${formatBytes(file.bytes)}</span>
        </div>
        ${metaRows.length ? `<dl class="spec-meta">${metaRows.join("")}</dl>` : ""}
        <p class="spec-readonly-note">${i("eye", 14)}只读浏览；修改、精炼或归档请通过审批人对话、复盘阶段或 spec 仓库提交。</p>
      </section>
      ${alertBox}
      ${truncatedBanner}
      <section class="card spec-body">${contentHtml}</section>
    </div>`;
	}

	/**
	 * 上线经验(spec)只读浏览双栏视图。
	 * @param {object} catalog 目录总览
	 * @param {boolean} narrowFocus 窄屏下是否聚焦到文档阅读区
	 * @return {string} 页面 HTML
	 */
	function specsView(catalog, narrowFocus) {
		const sum = catalog.summary || { activeCount: 0, archivedCount: 0, totalBytes: 0, errors: 0, warnings: 0 };
		const healthPill =
			sum.errors > 0
				? `<span class="spec-flag red">${sum.errors} 错误${sum.warnings > 0 ? ` · ${sum.warnings} 提醒` : ""}</span>`
				: sum.warnings > 0
					? `<span class="spec-flag amber">${sum.warnings} 提醒</span>`
					: '<span class="spec-flag green">体检通过</span>';
		return `<div class="desk ${narrowFocus ? "narrow-focus" : ""}">
      <aside class="inbox spec-inbox">
        <div class="inbox-head">
          <h2>上线经验 ${count(sum.activeCount)}</h2>
          <button type="button" class="textbtn spec-refresh-btn" data-action="refresh-specs" ${loadingSpecs ? "disabled" : ""} title="从远端同步最新 spec">${i("history", 15)}${loadingSpecs ? "同步中…" : "同步刷新"}</button>
        </div>
        <div class="spec-sidebar-tools">
          <div class="spec-summary-bar">
            ${healthPill}
            <span class="spec-summary-meta">${formatBytes(sum.totalBytes)}${sum.archivedCount > 0 ? ` · 归档 ${sum.archivedCount}` : ""}${catalog.commit ? ` · <code class="mono">${esc(catalog.commit)}</code>` : ""}</span>
          </div>
          ${catalog.syncError || ui.specError ? `<p class="spec-sync-warn">${i("alert", 14)}同步远端失败，当前展示本地缓存</p>` : ""}
          <label class="query spec-query">${i("search", 16)}<input id="spec-query" type="search" autocomplete="off" aria-label="筛选上线经验" placeholder="筛选标题、路径、job、触发词…" value="${esc(ui.specQuery)}"></label>
        </div>
        <div class="inbox-list" id="spec-list-items">${specListHtml(catalog)}</div>
      </aside>
      <section class="focus spec-focus">${specReaderHtml(catalog, ui.specPath)}</section>
    </div>`;
	}

	/**
	 * 清闲时以最近结束的真实记录填充值班台，继续保留回看入口。
	 * @return {string} 另一个样例时刻的空闲画面
	 */
	function quiet() {
		const last = sessions.filter(
			(s) => !s.release.active && (s.stage === "observe" || s.stages?.includes("observe")) && s.endedAt,
		);
		return `<div class="history-inner quiet">
      <section class="quiet-head card">
        <div class="quiet-copy">
          <span class="quiet-status">${i("done", 16)}${demo.projects.length} 个仓库均空闲</span>
          <h1>当前没有待处理的上线</h1>
          <p>${last.length ? `最近一次上线于 ${shortDate(last[0].endedAt)} ${time(last[0].endedAt)} 完成。` : "最近 30 天还没有完成的上线。"}</p>
        </div>
        <svg class="quiet-art" viewBox="0 0 500 170" fill="none" aria-hidden="true">
          <defs><pattern id="dots" width="15" height="15" patternUnits="userSpaceOnUse"><circle cx="3" cy="3" r="1.2" fill="#bbded8"/></pattern></defs>
          <rect width="500" height="170" fill="url(#dots)" opacity=".7"/>
          <g stroke-width="2.4" stroke-linecap="round">
            <path d="M0 40h110c59 0 53 45 112 45h257" stroke="#afc1ff"/>
            <path d="M20 85h434" stroke="#77c9b4"/>
            <path d="M65 130h112c59 0 53-45 112-45h169" stroke="#a2d9cc"/>
            <circle cx="88" cy="40" r="6" fill="#fff" stroke="#627cf2"/>
            <circle cx="144" cy="85" r="6" fill="#fff" stroke="#179982"/>
            <circle cx="111" cy="130" r="6" fill="#fff" stroke="#179982"/>
          </g>
          <circle cx="322" cy="85" r="63" fill="#17ae8c" opacity=".07"/>
          <circle cx="322" cy="85" r="49" fill="#d2f3e8" stroke="#91d9c5"/>
          <circle cx="322" cy="85" r="35" fill="#13a785"/>
          <path d="m306 85 11 11 22-23" stroke="white" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
      </section>
      <div class="quiet-title"><h2>最近上线结果</h2><a class="textbtn" href="#history">会话历史${i("arrow", 16)}</a></div>
      <section class="history-table card results">
        <div class="history-row table-heading"><span>结束时间 ↓</span><span>合并请求</span><span>作者</span><span>上线 Job</span><span>上线结果</span><span>关联会话</span><span></span></div>
        ${last.length ? "" : '<p class="empty small">暂无记录</p>'}${last
									.slice(0, 7)
									.map((s) => {
										const r = s.release;
										const when =
											date(r.stateSince) === date(demo.now)
												? "今天"
												: date(r.stateSince) === date(demo.now - day)
													? "昨天"
													: date(r.stateSince).slice(5).replace("-", "/");
										return `<button class="history-row" data-all="${r.key}">
            <span class="hist-time">${when} <time>${time(r.stateSince, true)}</time></span>
            <span class="hist-mr">
              <span class="repo-tile ${repoIcon(r)}">${repoMark(r, 19)}</span>
              <span><strong>${esc(r.title)}</strong><small>${r.project} <b class="mono">!${r.iid}</b></small></span>
            </span>
            <span class="hist-stage">${esc(r.author)}</span>
            <span class="hist-job mono">${esc(r.jobs.length ? r.jobs.join(" → ") : r.mergeOnly ? "仅合并不部署" : "")}</span>
            <span class="outcome">${badge(r.status)}</span>
            <span class="hist-duration">${allFor(r).length} 次会话</span>${i("next", 16)}
          </button>`;
									})
									.join("")}
      </section>
    </div>`;
	}

	/**
	 * 展示全局查询结果，以项目和 MR 编号确定对应记录。
	 * @param {string} value 搜索内容
	 * @return {string} 当前任务和历史入口
	 */
	function matches(value) {
		const list = work().filter((r) => matchRelease(r, value));
		const historyList = sessions.filter((s) => matchSession(s, value)).slice(0, 6);
		return `${list.length ? `<h4>上线任务</h4>${list.map((r) => `<a class="found" href="#mr/${r.key}">${repoMark(r, 17)}<span>${esc(r.title)}<small>${r.project} !${r.iid} · ${r.author}</small></span>${badge(r.status)}</a>`).join("")}` : ""}
      ${historyList.length ? `<h4>最近会话</h4>${historyList.map((s) => `<a class="found" href="${detailLink(s)}">${i(stageIcon[s.latestStage || s.stage], 17)}<span>${esc(stageLabel(s.latestStage || s.stage))} · ${esc(s.release.title)}<small>${s.project} !${s.iid} · ${shortDate(s.startedAt)} ${time(s.startedAt)}</small></span>${sessionBadge(s)}</a>`).join("")}` : ""}
      ${!list.length && !historyList.length ? '<p class="empty">没有匹配项，试试其他标题或编号。</p>' : ""}`;
	}

	const fact = (key, value) => `<div><dt>${key}</dt><dd>${value}</dd></div>`;
	const metaPanel = (s) => {
		const totals = usageTotal(s);
		return `<dl class="facts">
      ${fact("会话编号", `<code>${s.sessionId}</code>${copyButton(s.sessionId, "复制会话编号")}`)}
      ${s.isSubagent ? fact("父会话", `<code>${s.parentSessionId}</code>`) : ""}
      ${s.stage === "batch" && s.batchIids?.length ? fact("合批成员", esc(s.batchIids.map((id) => `!${id}`).join("、"))) : fact("合并请求", esc(`!${s.iid} ${s.release.title}`))}
      ${s.stage === "batch" && s.batchId ? fact("批次 ID", `<code>${esc(s.batchId)}</code>`) : ""}
      ${fact(s.isSubagent ? "子代理角色" : "会话阶段", esc(stageLabel(s.latestStage || s.stage)))}${fact("会话状态", sessionBadge(s))}
      ${fact("模型", esc(turns(s)[0]?.model || s.model || ""))}
      ${fact("开始时间", `${date(s.startedAt)} ${time(s.startedAt, true)}`)}
      ${fact("结束时间", s.endedAt ? `${date(s.endedAt)} ${time(s.endedAt, true)}` : "仍在运行")}
      ${fact("工具调用", `${s.steps} 次`)}
      ${fact("Token 用量", tokenDisplay(totals))}
      ${s.failure ? fact("失败原因", esc(s.failure)) : ""}
    </dl>
    <h4>模型请求</h4>
    <div class="requests">${(s.requests || []).map((x, j) => `<div><b>第 ${j + 1} 次</b><span>${time(x.startedAt, true)} – ${time(x.endedAt, true)}</span><code>${esc(turns(s)[j]?.stopReason || "")}</code></div>`).join("")}</div>`;
	};
	const releasePanel = (r) => `<h3>${esc(r.title)}</h3>
    <dl class="facts">
      ${fact("所属仓库", esc(r.project))}
      ${fact("合并请求", `!${r.iid}${copyButton(`${r.project} !${r.iid}`, "复制 MR 标识")}`)}
      ${fact("作者", esc(r.author))}${r.approvers ? fact("审批人", esc(r.approvers.join("、"))) : ""}
      ${fact("目标分支", "prod")}${fact("当前状态", badge(r.status))}${fact("最近结果", esc(r.result))}
      ${r.status === "deferred" && r.recovery ? fact("恢复条件", prose(r.recovery)) : ""}
      ${r.confirmed ? fact("作者确认", time(r.confirmed.at, true)) : ""}
      ${r.approved ? fact("审批通过", time(r.approved.at, true)) : ""}
      ${r.mergedAt ? fact("合并完成", time(r.mergedAt, true)) : ""}
      ${r.observeSince ? fact("开始观察", time(r.observeSince, true)) : ""}
      ${fact("上线任务", r.jobs.length ? r.jobs.map(esc).join(" → ") : r.mergeOnly ? "仅合并不部署" : "—")}
      ${r.dependsOn?.length ? fact("前置依赖", r.dependsOn.map((d) => `${esc((d.project || "").split("/").pop() || d.project)}!${d.iid}(${d.until === "done" ? "观察完成" : "部署通过"})`).join("、")) : ""}
      ${r.status === "deferred" && r.waitDeps?.length ? fact("当前等待前置单", r.waitDeps.map((d) => `${esc((d.project || "").split("/").pop() || d.project)}!${d.iid}(${d.until === "done" ? "观察完成" : "部署通过"})`).join("、")) : ""}
      ${r.workorders?.length ? fact("关联工单", r.workorders.map((id) => `#${id}`).join("、")) : ""}
      ${r.batch?.length > 1 ? fact("所属合批", `${esc(r.batch.map((id) => `!${id}`).join("、"))}${r.batchId ? ` · <code>${esc(r.batchId)}</code>` : ""}`) : ""}
      ${r.webUrl ? fact("GitLab", `<a href="${esc(r.webUrl)}" target="_blank" rel="noopener">打开 MR</a>`) : ""}
    </dl><p class="note">${i("eye", 17)}确认和审批在 GitLab MR 面板或钉钉卡片中完成。</p>`;

	/**
	 * 打开辅助信息，保留底层选择与滚动位置。
	 * @param {string} key 对话框类型
	 * @return {void}
	 */
	function openModal(key) {
		const s = activeSession();
		const map = {
			find: [
				"快速查找",
				() =>
					`<label class="query modal-query">${i("search", 19)}<input id="find" type="search" autocomplete="off" aria-label="搜索 MR、标题、作者或会话编号" placeholder="搜索 MR、标题、作者或会话编号"></label><div id="found">${matches("")}</div>`,
			],
			release: ["MR 信息", () => releasePanel(getRelease(ui.key))],
			meta: ["会话信息", () => metaPanel(s)],
			prompt: ["系统提示", () => `<p class="prompt-full">${esc(s.systemPrompt)}</p>`],
			phase: [
				s?.isSubagent ? "子代理任务" : "阶段提示",
				() => `<p class="prompt-full">${esc((s.transcript.find((x) => x.type === "prompt") || { text: "" }).text)}</p>`,
			],
			about: [
				"只读说明",
				() => `<div class="about"><p>在这里查看上线状态、检查依据、上线经验（spec）和最近 30 天的助手会话。</p>
        <p>作者确认与审批人批准在 GitLab MR 面板或钉钉卡片中完成。工具结果已打码，单次最多展示 4000 字。</p>
        <h4>键盘操作</h4><p><kbd>/</kbd> 快速查找　<kbd>←</kbd> <kbd>→</kbd> 切换工具　<kbd>Esc</kbd> 返回</p>
        <h4>刷新</h4><p>有新事件时自动刷新，另外每 30 秒同步一次。会话保留 30 天。</p>
        </div>`,
			],
		};
		const [title, body] = map[key];
		dialog.className = key === "find" ? "find-modal" : "";
		dialog.innerHTML = `<div class="modal-head"><h2 id="dialog-title">${title}</h2><button class="iconbtn" data-close aria-label="关闭">${i("close", 20)}</button></div>
      <div class="modal-content">${body()}</div>`;
		dialog.showModal();
		if (key === "find") $("#find").focus();
	}

	/**
	 * 保留搜索框焦点，只更新图表与筛选结果。
	 * @return {void}
	 */
	function updateResults() {
		const filtered = histMatches();
		$("#history-results").innerHTML = dailyChart(filtered) + resultTable(filtered);
	}

	document.addEventListener("input", (event) => {
		const el = event.target;
		if (el.id === "find") $("#found").innerHTML = matches(el.value);
		if (el.id === "history-query") {
			ui.filters.q = el.value;
			ui.filters.page = 1;
			updateResults();
		}
		if (el.id === "spec-query" && demo.specCatalog) {
			ui.specQuery = el.value;
			const list = $("#spec-list-items");
			if (list) list.innerHTML = specListHtml(demo.specCatalog);
		}
	});

	document.addEventListener("change", (event) => {
		const el = event.target;
		const p = el.dataset.picker;
		if (!p) return;
		if (p === "project") {
			ui.project = el.value;
			const next = work().find((r) => !ui.project || r.project === ui.project);
			ui.key = next.key;
			ui.tab = "log";
			ui.folded.clear();
			history.replaceState(null, "", "#desk");
			render();
			$(".inbox-list").scrollTop = 0;
		} else if (p === "session") location.hash = detailLink(getSession(el.value));
		else if (p.startsWith("filter-")) {
			ui.filters[p.slice(7)] = el.value;
			ui.filters.page = 1;
			render();
		}
	});

	document.addEventListener("click", (event) => {
		if (event.target === dialog) {
			const box = dialog.getBoundingClientRect();
			if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom)
				dialog.close();
		}
		const el = event.target.closest("a,button");
		if (!el || el.disabled) return;
		if (el.tagName === "A") {
			if (dialog.open) dialog.close();
			if (el.hash === location.hash && (el.hash.startsWith("#mr/") || el.hash.startsWith("#specs/"))) {
				const focus = $(".focus");
				if (focus) focus.scrollTop = 0;
			}
			if (el.closest("nav") && el.hash === "#history") {
				ui.filters = defaultFilters();
				if (location.hash === "#history") render();
			}
			if (el.closest("nav") && el.hash === "#specs") {
				ui.specQuery = "";
				if (location.hash === "#specs") render();
			}
			return;
		}
		const d = el.dataset;
		if ("close" in d) dialog.close();
		if (d.modal) openModal(d.modal);
		if ("copy" in d) copy(d.copy);
		if (d.fold) {
			const folded = ui.folded.has(d.fold);
			if (folded) ui.folded.delete(d.fold);
			else ui.folded.add(d.fold);
			el.nextElementSibling.hidden = !folded;
			el.setAttribute("aria-expanded", String(folded));
			el.querySelector(".ic:last-child").outerHTML = i(folded ? "down" : "next", 16);
		}
		if (d.tab) {
			ui.tab = d.tab;
			const tabs = $(".focus-tabs");
			tabs.innerHTML = focusTabs(getRelease(ui.key));
			if (!el.closest(".tabbar") || d.tab !== "log") tabs.scrollIntoView({ block: "nearest" });
		}
		if (d.all) {
			const r = getRelease(d.all);
			ui.filters = { ...defaultFilters(), q: `!${r.iid}`, project: r.project };
			location.hash = "#history";
		}
		if ("tool" in d) selectTool(+d.tool);
		if ("thinking" in d) {
			const panel = $(`#thought-${d.thinking}`);
			panel.hidden = !panel.hidden;
			el.setAttribute("aria-expanded", String(!panel.hidden));
		}
		if (d.action === "close-inspect") {
			ui.inspectorOpen = false;
			$(".inspect-body").classList.remove("show-inspector");
			$('.tool-button[aria-pressed="true"]')?.focus({ preventScroll: true });
		}
		if ("day" in d) {
			ui.filters.day = ui.filters.day === d.day ? "" : d.day;
			ui.filters.page = 1;
			updateResults();
		}
		if ("page" in d) {
			ui.filters.page = +d.page;
			updateResults();
			$(".history-table").scrollIntoView({ block: "nearest" });
		}
		if (d.action === "reset") {
			ui.filters = defaultFilters();
			render();
		}
		if (d.action === "reset-spec-query") {
			ui.specQuery = "";
			render();
		}
		if (d.action === "toggle-spec-archive") {
			ui.specArchiveOpen = !ui.specArchiveOpen;
			const list = $("#spec-list-items");
			if (list && demo.specCatalog) list.innerHTML = specListHtml(demo.specCatalog);
		}
		if (d.specMode) {
			ui.specMode = d.specMode;
			render();
		}
		if (d.action === "reload-spec-file") {
			ui.specFileError = "";
			render();
		}
		if (d.action === "refresh-specs" && typeof demo.specsCatalog === "function" && !loadingSpecs) {
			loadingSpecs = true;
			ui.specError = "";
			ui.specFileError = "";
			render();
			demo
				.specsCatalog(true)
				.then(() => {
					loadingSpecs = false;
					if (ui.page === "specs") render();
				})
				.catch((error) => {
					loadingSpecs = false;
					ui.specError = String(error?.message || error);
					if (ui.page === "specs") render();
				});
		}
	});

	document.addEventListener("keydown", (event) => {
		if (event.isComposing) return;
		if (dialog.open) {
			if (event.key === "Enter" && event.target.id === "find") $("#found a")?.click();
			return;
		}
		if (/INPUT|SELECT|TEXTAREA/.test(event.target.tagName)) return;
		if (event.altKey || event.metaKey || event.ctrlKey) return;
		if (event.key === "/") {
			event.preventDefault();
			openModal("find");
		}
		if (ui.page === "trace") {
			if (event.key === "ArrowLeft") selectTool(ui.selectedTool - 1);
			if (event.key === "ArrowRight") selectTool(ui.selectedTool + 1);
			if (event.key === "Escape") {
				if (ui.inspectorOpen && innerWidth <= 900) $(".mobile-close").click();
				else location.hash = ui.from;
			}
		} else if (event.key === "Escape" && ui.page === "mr") location.hash = "#desk";
		else if (event.key === "Escape" && ui.page === "specs" && location.hash.startsWith("#specs/"))
			location.hash = "#specs";
	});

	/**
	 * 根据片段地址展示视图。所有跳转都支持本地文件和浏览器前进后退。
	 * @return {void}
	 */
	function render() {
		const rawHash = location.hash.slice(1);
		const [page, key, seg3, seg4, seg5] = rawHash.split("/");
		const sx = $(".inbox-list")?.scrollTop;
		if (sx != null) ui.lastListScroll = sx;
		if (dialog.open) dialog.close();
		const prev = ui.page;
		ui.page = page || "desk";
		ui.subagent = null;
		const release = ui.page === "mr" ? getRelease(key) : undefined;
		if (release) {
			if (ui.key !== key) ui.tab = "log";
			ui.key = key;
			if (ui.project && release.project !== ui.project) ui.project = "";
		}
		if (ui.page === "specs") {
			demo.watch = null;
			if (prev !== "specs") ui.specError = "";
			$("#top").innerHTML = header(ui.page);
			document.title = "上线助手 · 上线经验";
			if (typeof demo.specsCatalog !== "function") {
				main.innerHTML = `<div class="empty">${i("book", 22)}<strong>当前未启用上线经验目录</strong></div>`;
				return;
			}
			const hasExplicitSpec = rawHash.startsWith("specs/") && rawHash.length > "specs/".length;
			let requestedSpec = "";
			if (hasExplicitSpec) {
				const rawPath = rawHash.slice("specs/".length);
				try {
					requestedSpec = decodeURIComponent(rawPath);
				} catch {
					requestedSpec = rawPath;
				}
			}
			if ((!demo.specCatalog || demo.specsDirty) && !loadingSpecs && !ui.specError) {
				loadingSpecs = true;
				demo
					.specsCatalog(false)
					.then(() => {
						loadingSpecs = false;
						if (ui.page === "specs") render();
					})
					.catch((error) => {
						loadingSpecs = false;
						ui.specError = String(error?.message || error);
						if (ui.page === "specs") render();
					});
			}
			if (!demo.specCatalog) {
				main.innerHTML = ui.specError
					? `<div class="empty">${i("fail", 22)}<strong>读取上线经验目录失败（${esc(ui.specError)}）</strong><button class="textbtn" data-action="refresh-specs">重试</button></div>`
					: `<div class="empty">${i("load", 22)}正在读取上线经验目录…</div>`;
				return;
			}
			const catalog = demo.specCatalog;
			const allPaths = new Set([
				...(catalog.items || []).map((item) => item.path),
				...(catalog.archived || []).map((item) => item.path),
			]);
			let targetPath = requestedSpec;
			if (!targetPath) {
				targetPath =
					(ui.specPath && allPaths.has(ui.specPath) ? ui.specPath : "") ||
					(allPaths.has("specs/index.md") ? "specs/index.md" : "") ||
					catalog.items?.[0]?.path ||
					catalog.archived?.[0]?.path ||
					"";
			}
			if (targetPath && (catalog.archived || []).some((item) => item.path === targetPath)) {
				ui.specArchiveOpen = true;
			}
			if (ui.specPath !== targetPath) ui.specFileError = "";
			ui.specPath = targetPath;
			if (
				targetPath &&
				allPaths.has(targetPath) &&
				!demo.cachedSpecFile?.(targetPath) &&
				loadingSpecFile !== targetPath &&
				ui.specFileError !== targetPath &&
				typeof demo.specFile === "function"
			) {
				loadingSpecFile = targetPath;
				demo
					.specFile(targetPath)
					.then(() => {
						loadingSpecFile = "";
						if (ui.page === "specs") render();
					})
					.catch(() => {
						loadingSpecFile = "";
						ui.specFileError = targetPath;
						if (ui.page === "specs") render();
					});
			}
			main.innerHTML = specsView(catalog, hasExplicitSpec);
			if ($(".inbox-list")) $(".inbox-list").scrollTop = ui.lastListScroll;
			if (prev !== ui.page) window.scrollTo(0, 0);
			return;
		}
		if (ui.page === "trace") {
			if (prev !== "trace")
				ui.from =
					prev === "history"
						? "#history"
						: prev === "quiet"
							? "#quiet"
							: prev === "specs"
								? "#specs"
								: prev === "mr"
									? `#mr/${ui.key}`
									: "#desk";
			ui.session = getSession(key) || demo.incident;
			if (!ui.session) {
				location.hash = "#desk";
				return;
			}
			demo.watch = ui.session.sessionId;
			if (!ui.session.transcript) {
				main.innerHTML = `<div class="empty">${i("load", 22)}正在读取会话…</div>`;
				$("#top").innerHTML = header(ui.page);
				const target = ui.session;
				if (loadingDetail !== target.sessionId) {
					loadingDetail = target.sessionId;
					demo
						.detail(target)
						.then(() => {
							loadingDetail = "";
							render();
						})
						.catch(() => {
							loadingDetail = "";
							main.innerHTML = `<div class="empty">${i("fail", 22)}读取会话失败，<a href="${location.hash}">重试</a></div>`;
						});
				}
				return;
			}
			let step = seg3;
			if (seg3 === "sub" && seg4) {
				const cachedSub = ui.session.subagentDetails?.[seg4];
				if (!cachedSub) {
					main.innerHTML = `<div class="empty">${i("load", 22)}正在读取子代理回放…</div>`;
					$("#top").innerHTML = header(ui.page);
					const subKey = `${ui.session.sessionId}/${seg4}`;
					if (loadingSubagent !== subKey) {
						loadingSubagent = subKey;
						demo
							.subagentDetail(ui.session, seg4)
							.then(() => {
								loadingSubagent = "";
								render();
							})
							.catch(() => {
								loadingSubagent = "";
								main.innerHTML = `<div class="empty">${i("fail", 22)}读取子代理回放失败，<a href="${detailLink(ui.session)}">返回主会话</a></div>`;
							});
					}
					return;
				}
				ui.subagent = cachedSub;
				step = seg5;
			}
			const current = activeSession();
			const evidenceTool = !current.isSubagent
				? calls(current).find((c) => c.id === current.release.evidence?.toolCallId)
				: null;
			const fallback = evidenceTool ? evidenceTool.index : 0;
			ui.selectedTool = Math.max(0, Math.min(Math.max(0, current.steps - 1), step ? Number(step) - 1 || 0 : fallback));
			ui.inspectorOpen = false;
		} else demo.watch = null;
		$("#top").innerHTML = header(ui.page);
		document.title = `上线助手 · ${({ history: "会话历史", trace: ui.subagent ? "子代理回放" : "会话回放", quiet: "值班台" })[page] || "值班台"}`;
		const routes = { trace: () => trace(activeSession()), history: archive, quiet };
		main.innerHTML = Object.hasOwn(routes, ui.page) ? routes[ui.page]() : desk(release);
		if ($(".inbox-list")) $(".inbox-list").scrollTop = ui.lastListScroll;
		if (prev !== ui.page) window.scrollTo(0, 0);
	}

	/**
	 * 数据刷新后重绘;正在输入或看对话框时推迟到结束后,避免打断操作。
	 * @return {void}
	 */
	function refresh() {
		if (dialog.open || /INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName || "")) {
			pendingRender = true;
			return;
		}
		pendingRender = false;
		// 上线经验页不因 30 秒 /api/state 心跳整页重绘,避免打断阅读滚动;仅更新时间或响应 spec 变更事件
		if (ui.page === "specs") {
			const syncTime = $(".sync time");
			if (syncTime) syncTime.textContent = time(demo.now, true);
			if (demo.specsDirty && !loadingSpecs) render();
			return;
		}
		// 会话回放保留选中的调用,刷新只换内容
		const current = activeSession();
		if (ui.page === "trace" && current && location.hash.startsWith("#trace/"))
			history.replaceState(null, "", detailLink(current, ui.selectedTool));
		render();
	}
	dialog.addEventListener("close", () => {
		if (pendingRender) refresh();
	});
	document.addEventListener("focusout", () =>
		setTimeout(() => {
			if (pendingRender) refresh();
		}, 0),
	);
	demo.onUpdate(refresh);
	window.addEventListener("hashchange", render);
	render();
})();
