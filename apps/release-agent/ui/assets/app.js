(() => {
	const { stages, labels, sessionLabels, day, sessions } = demo;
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
		stageIcon,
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
		copy,
	} = view;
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
		selectedTool: 1,
		from: "#desk",
		page: "",
		folded: new Set(),
		lastListScroll: 0,
		inspectorOpen: false,
	};
	const count = (value) => `<span class="count">${value}</span>`;
	const dot = (tone = "") => `<span class="dot ${tone}"></span>`;
	const titleMeta = (r) =>
		`<span class="repo">${repoMark(r, 18)}<span>${r.project}</span></span><span class="slash">/</span><b class="mr mono">!${r.iid}</b>`;
	const badge = (status, session = false) => {
		const [color, symbol] = statusStyle[status];
		return `<span class="badge ${color}">${i(symbol, 15)}${session ? sessionLabels[status] : labels[status]}</span>`;
	};
	const sessionBadge = (s) =>
		`<span class="session-state ${statusStyle[s.status][0]}">${i(statusStyle[s.status][1], 15)}${sessionLabels[s.status]}</span>`;
	const detailLink = (s, idx = 0) => `#trace/${s.sessionId}/${idx + 1}`;
	const evidence = (r) => {
		const { session, tool } = evidenceFor(r);
		return session ? detailLink(session, tool?.index) : "#history";
	};
	/** 详情还没取到的会话:先显示加载中,取到后重绘 */
	let loadingDetail = "";
	let pendingRender = false;

	/**
	 * 顶栏保留跨页入口和同步状态。
	 * @param {string} page 当前视图
	 * @return {string} 顶栏标记
	 */
	function header(page) {
		const past = page === "history" || (page === "trace" && ui.from === "#history");
		return `<div class="bar">
      <a class="brand" href="#desk"><img width="34" height="34" alt="" src="/assets/mark.svg">上线助手</a>
      <span class="env">${i("branch", 14)}prod</span>
      <nav aria-label="工作区">
        <a href="#desk" ${past ? "" : 'aria-current="page"'}>${i("grid", 17)}值班台</a>
        <a href="#history" ${past ? 'aria-current="page"' : ""}>${i("history", 18)}会话历史</a>
        <a href="/timeline">${i("pulse", 17)}时间线</a>
      </nav>
      <div class="bar-right">
        <button data-modal="find" class="search-launch" aria-label="搜索">${i("search", 17)}<span>搜索 MR、作者或会话</span><kbd>/</kbd></button>
        <span class="sync" title="最近一次同步数据的时间（北京时间），有新事件时自动刷新">${dot("green")}已同步 <time>${time(demo.now, true)}</time></span>
        <button class="readonly" data-modal="about" aria-label="只读说明">${i("eye", 17)}<span>只读</span></button>
      </div></div>`;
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
          <div class="task-detail"><span>${esc(taskNote(r))}</span><time title="${time(r.stateSince, true)} 进入当前状态">${r.status.startsWith("pending") ? "已等 " : ""}${elapsed(demo.now - r.stateSince)}${r.status === "blocked" ? "前" : ""}</time></div>
        </a>`,
								)
								.join("") || `<p class="no-tasks">${human ? "当前无需人工处理" : "当前没有自动执行中的任务"}</p>`
						}</div>
    </section>`;
	};

	/**
	 * 一条流程只展示有记录的时刻。排队和阻断分别落在所在环节。
	 * @param {object} r 当前上线单
	 * @return {string} 流程图
	 */
	function flow(r) {
		const list = allFor(r);
		const analysis = list.find((s) => s.stage === "analyze");
		const check = list.find((s) => s.stage === "pre-deploy");
		const track = [
			["变更分析", analysis?.endedAt],
			["作者确认", r.confirmed?.at],
			["审批", r.approved?.at],
			[r.status === "queued" ? "排队合并" : "合并", r.mergedAt],
			["上线前检查", check?.startedAt],
			["执行上线", null],
			["线上观察", r.observeSince],
		];
		// 拦截与失败按实际走到的环节定位:没批准前在分析,合并前在合并,合并后在检查或上线;推迟、驳回同理
		const reached = r.observeSince ? 6 : r.mergedAt ? 5 : r.approved ? 3 : r.confirmed ? 2 : 0;
		const active =
			{
				pending_confirm: 1,
				pending_approval: 2,
				queued: 3,
				merging: 3,
				deploying: 5,
				observing: 6,
				done: 7,
			}[r.status] ?? (r.status === "blocked" && r.mergedAt ? 4 : reached);
		const [tone, symbol] = statusStyle[r.status];
		return `<ol class="flow ${tone}" aria-label="上线进度">${track
			.map(([label, at], n) => {
				const current = n === active;
				const past = n < active;
				const title = current ? r.stateSince : at;
				return `<li class="${current ? "current" : past ? "past" : "future"}" ${current ? 'aria-current="step"' : ""}>
        <span class="node">${past ? i("check", 14) : current ? i(symbol, 16) : ""}</span>
        <span class="phase-name">${label}</span><span class="phase-name phase-short">${["分析", "确认", "审批", r.status === "queued" ? "排队" : "合并", "检查", "上线", "观察"][n]}</span>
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
		const [tone, symbol] = statusStyle[r.status];
		const alert = ["blocked", "failed"].includes(r.status);
		const review = r.status.startsWith("pending");
		const title = prose(review ? taskNote(r) : r.result);
		const latest = allFor(r)[0];
		return `<div class="diagnosis ${tone}">
      <span class="diagnosis-sign">${i(symbol, 21)}</span>
      <div class="reason"><strong>${title}</strong>
      <p>${esc(r.next)}</p></div>
      ${
							review
								? r.analysis
									? `<button class="cta" data-tab="analysis">查看分析${i("arrow", 16)}</button>`
									: ""
								: latest
									? `<a class="cta" href="${alert ? evidence(r) : detailLink(latest, Math.max(0, latest.steps - 1))}">${alert ? "追查原因" : "查看会话"}${i("arrow", 16)}</a>`
									: ""
						}
    </div>`;
	}

	/**
	 * 显示会话入口和对应的可点击工具链。
	 * @param {object} r 上线单
	 * @return {string} 会话列表
	 */
	function sessionList(r) {
		const list = allFor(r);
		// 还在人工环节的任务只有一次变更分析，把决策所需的摘要直接接到该会话下方。
		const summary =
			list.length === 1 && r.analysis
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
				return `<div class="session-item">
        <a class="session-row" href="${detailLink(s)}">
          <span class="stage-mark ${s.stage}">${i(stageIcon[s.stage], 20)}</span>
          <span class="session-name"><strong>${stages[s.stage]}</strong>${sessionBadge(s)}</span>
          <time>${time(s.startedAt, true)}</time>
          <span class="divided">${i("timer", 16)}${duration(s)}</span>
          <span class="divided">${i("tool", 15)}${s.steps} 次调用</span>${i("next", 17)}
        </a>
        ${n === 0 && sequence.length ? `<div class="call-chain">${sequence.map((t) => `<a href="${detailLink(s, t.index)}" class="mini-call ${t.reply?.isError || t.name === "release_block" ? "warn" : !t.reply ? "live" : ""}" title="查看${toolTitle[t.name]}的参数和结果">${i(toolIcon[t.name], 14)}${t.name}</a>`).join(i("arrow", 14, "connector"))}</div>` : ""}
      </div>`;
			})
			.join("")}${summary}</div>`;
	}

	const analysisPanel = (r) =>
		!r.analysis
			? `<div class="card analysis-panel"><p class="empty small">还没有分析结果。</p></div>`
			: `<div class="card analysis-panel">
    <h3>${i("sprite", 18)}变更摘要</h3><p>${esc(r.analysis.summary)}</p>
    <h3>检查项</h3>
    ${r.analysis.checks.map(([level, text]) => `<p class="check-row ${level}">${i(level === "ok" ? "done" : level === "warn" ? "alert" : "stop", 16)}${esc(text)}</p>`).join("")}
    ${r.analysis.risks.length ? `<h3>风险</h3><p>${r.analysis.risks.map(esc).join("<br>")}</p>` : ""}
    <h3>上线后检查</h3><p>${r.analysis.postActions.map(esc).join("<br>")}</p>
    ${allFor(r).some((s) => s.stage === "analyze") ? `<a class="textbtn" href="${detailLink(allFor(r).find((s) => s.stage === "analyze"))}">查看分析会话${i("arrow", 16)}</a>` : ""}
  </div>`;
	const jobsPanel = (r) => `<div class="card job-panel">
    <h3>上线任务</h3>${r.jobs.map((job, n) => `<p>${i("cube", 17)}<span class="mono">${esc(job)}</span><small>顺序 ${n + 1}</small></p>`).join("")}
    ${r.wait ? `<h3>等待条件</h3><p>${esc(r.wait.reason)} · 截止 ${time(r.wait.deadline, true)}</p>` : ""}
    ${r.rollout?.length ? `<h3>自动删除的旧 Pod</h3>${r.rollout.map((x) => `<p>${esc(x.pod)}<small>${time(x.at, true)} · 新 Pod ${esc(x.pending)} 一直 Pending</small></p>`).join("")}` : ""}
  </div>`;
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
        <span>${i("branch", 15)}prod</span>${r.jobs.length ? `<button data-tab="jobs" title="查看全部上线任务">${i("cube", 16)}${esc(r.jobs[0])}${r.jobs.length > 1 ? ` 等 ${r.jobs.length} 项` : ""}</button>` : ""}
        ${r.webUrl ? `<a class="textbtn" href="${esc(r.webUrl)}" target="_blank" rel="noopener">${i("open", 15)}在 GitLab 打开</a>` : ""}
      </div>
      <article class="flow-card card">
        <div class="flow-heading"><h2>上线进度</h2><span>${i("clock", 15)}${r.status === "blocked" ? "拦截于" : r.status.startsWith("pending") ? "开始等待于" : "当前状态始于"} ${time(r.stateSince, true)}</span></div>
        ${flow(r)}${diagnosis(r)}
      </article>
      <section class="focus-tabs">${focusTabs(r)}</section>
    </div>`;
	}

	/**
	 * 把待人工处理的任务放在自动执行的任务之前。
	 * @param {boolean} narrowFocus 手机端是否展开详情
	 * @return {string} 值班台标记
	 */
	function desk(narrowFocus) {
		const list = work().filter((r) => !ui.project || ui.project === r.project);
		const r = list.find((r) => r.key === ui.key) || list[0];
		if (!r) return quiet();
		ui.key = r.key;
		return `<div class="desk ${narrowFocus ? "narrow-focus" : ""}">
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
		const a = call.args;
		if (a.path) return a.path;
		if (a.resource) return [a.namespace, a.resource, a.name].filter(Boolean).join(" / ");
		return call.hint || a.reason || a.command || a.summary || a.jobs?.join(" · ") || JSON.stringify(a);
	};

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
	 * 将模型轮次和当前调用保持在同一个阅读视口。
	 * @param {object} s 当前会话
	 * @return {string} 会话回放页面
	 */
	function trace(s) {
		const r = s.release;
		const list = turns(s);
		const options = Object.fromEntries(allFor(r).map((x) => [x.sessionId, stages[x.stage]]));
		const prompt = s.transcript.find((x) => x.type === "prompt");
		const origin = ui.from === "#history" ? "会话历史" : "值班台";
		return `<div class="trace-layout">
      <div class="context-bar">
        <a class="back-link" href="${ui.from}">${i("back", 18)}<span>${origin}</span></a>
        <div class="crumb-line">${titleMeta(r)}</div>
        <strong>${esc(r.title)}</strong>${badge(r.status)}
        <div class="context-actions">${picker("session", "", options, s.sessionId, stageIcon[s.stage])}
          <button class="textbtn" data-modal="meta">${i("info", 17)}<span>会话信息</span></button>
        </div>
      </div>
      <div class="reading">
        <section class="walk">
          <div class="walk-heading">
            <h1>会话回放</h1>${sessionBadge(s)}
            <button data-modal="prompt" class="textbtn">${i("file", 16)}系统提示</button>
          </div>
          <div class="walk-summary">
            <span>${esc(list[0]?.model || s.model || "")}</span><span><time>${shortDate(s.startedAt)} ${time(s.startedAt, true)}</time></span>
            <span>${duration(s)}</span><span>${list.length} 轮对话</span><span>${s.steps} 次调用</span>
          </div>
          ${s.failure ? `<div class="failure-line">${i("fail", 16)}${esc(s.failure)}</div>` : ""}
          <button class="prompt-strip" data-modal="phase">
            ${i("terminal", 17)}<b>阶段提示</b><span>${esc(
													// 第一句任务说明;标题行(## 阶段)跳过
													prompt.text
														.split("\n")
														.map((x) => x.trim())
														.find((x) => x && !x.startsWith("#")) || "",
												)}</span>${i("open", 16)}
          </button>
          <ol class="rounds">${list.map(transcriptItem).join("") || '<li class="empty small">模型还没有输出。</li>'}</ol>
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
		const s = ui.session;
		if (!calls(s)[ix]) return;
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
	const histMatches = () => {
		const f = ui.filters;
		return sessions.filter(
			(s) =>
				(!f.project || f.project === s.project) &&
				(!f.stage || f.stage === s.stage) &&
				(!f.status || f.status === s.status) &&
				(!f.q || matchSession(s, f.q)),
		);
	};
	const segments = ["done", "failed", "running"];
	const byState = (list) =>
		Object.fromEntries(segments.map((key) => [key, list.filter((s) => s.status === key).length]));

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
		return `<a class="history-row" href="${target}">
      <span class="hist-time">${dt} <time>${time(s.startedAt, true)}</time></span>
      <span class="hist-mr">
        <span class="repo-tile ${repoIcon(r)}">${repoMark(r, 19)}</span>
        <span><strong>${esc(r.title)}${r.evidence?.sessionId === s.sessionId ? '<span class="blocked-flag">MR 已拦截</span>' : ""}</strong><small>${r.project} <b class="mono">!${r.iid}</b></small></span>
      </span>
      <span class="hist-stage">${i(stageIcon[s.stage], 16)}${stages[s.stage]}</span>${sessionBadge(s)}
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
	 * 清闲时以最近结束的真实记录填充值班台，继续保留回看入口。
	 * @return {string} 另一个样例时刻的空闲画面
	 */
	function quiet() {
		const last = sessions.filter((s) => !s.release.active && s.stage === "observe" && s.endedAt);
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
            <span class="hist-job mono">${esc(r.jobs.join("、"))}</span>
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
      ${historyList.length ? `<h4>最近会话</h4>${historyList.map((s) => `<a class="found" href="${detailLink(s)}">${i(stageIcon[s.stage], 17)}<span>${stages[s.stage]} · ${esc(s.release.title)}<small>${s.project} !${s.iid} · ${shortDate(s.startedAt)} ${time(s.startedAt)}</small></span>${sessionBadge(s)}</a>`).join("")}` : ""}
      ${!list.length && !historyList.length ? '<p class="empty">没有匹配项，试试其他标题或编号。</p>' : ""}`;
	}

	const fact = (key, value) => `<div><dt>${key}</dt><dd>${value}</dd></div>`;
	const metaPanel = (s) => {
		const totals = usageTotal(s);
		return `<dl class="facts">
      ${fact("会话编号", `<code>${s.sessionId}</code>${copyButton(s.sessionId, "复制会话编号")}`)}
      ${fact("合并请求", esc(`!${s.iid} ${s.release.title}`))}
      ${fact("会话阶段", stages[s.stage])}${fact("会话状态", sessionBadge(s))}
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
      ${r.confirmed ? fact("作者确认", time(r.confirmed.at, true)) : ""}
      ${r.approved ? fact("审批通过", time(r.approved.at, true)) : ""}
      ${r.mergedAt ? fact("合并完成", time(r.mergedAt, true)) : ""}
      ${r.observeSince ? fact("开始观察", time(r.observeSince, true)) : ""}
      ${fact("上线任务", r.jobs.map(esc).join("、") || "—")}
      ${r.webUrl ? fact("GitLab", `<a href="${esc(r.webUrl)}" target="_blank" rel="noopener">打开 MR</a>`) : ""}
    </dl><p class="note">${i("eye", 17)}确认和审批在 GitLab MR 面板或钉钉卡片中完成。</p>`;

	/**
	 * 打开辅助信息，保留底层选择与滚动位置。
	 * @param {string} key 对话框类型
	 * @return {void}
	 */
	function openModal(key) {
		const s = ui.session;
		const map = {
			find: [
				"快速查找",
				() =>
					`<label class="query modal-query">${i("search", 19)}<input id="find" type="search" autocomplete="off" aria-label="搜索 MR、标题、作者或会话编号" placeholder="搜索 MR、标题、作者或会话编号"></label><div id="found">${matches("")}</div>`,
			],
			release: ["MR 信息", () => releasePanel(getRelease(ui.key))],
			meta: ["会话信息", () => metaPanel(s)],
			prompt: ["系统提示", () => `<p class="prompt-full">${esc(s.systemPrompt)}</p>`],
			phase: ["阶段提示", () => `<p class="prompt-full">${esc(s.transcript.find((x) => x.type === "prompt").text)}</p>`],
			about: [
				"只读说明",
				() => `<div class="about"><p>在这里查看上线状态、检查依据和最近 30 天的助手会话。</p>
        <p>作者确认与审批人批准在 GitLab MR 面板或钉钉卡片中完成。工具结果已打码，单次最多展示 4000 字。</p>
        <h4>键盘操作</h4><p><kbd>/</kbd> 快速查找　<kbd>←</kbd> <kbd>→</kbd> 切换工具　<kbd>Esc</kbd> 返回</p>
        <h4>刷新</h4><p>有新事件时自动刷新，另外每 30 秒同步一次。会话保留 30 天。</p>
        <div class="demo-links"><a class="textbtn" href="/timeline">切换到时间线${i("arrow", 16)}</a></div>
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
			if (el.hash === location.hash && el.hash.startsWith("#mr/")) {
				$(".focus").scrollTop = 0;
			}
			if (el.closest("nav") && el.hash === "#history") {
				ui.filters = defaultFilters();
				if (location.hash === "#history") render();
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
	});

	/**
	 * 根据片段地址展示视图。所有跳转都支持本地文件和浏览器前进后退。
	 * @return {void}
	 */
	function render() {
		const [page, key, step] = location.hash.slice(1).split("/");
		const sx = $(".inbox-list")?.scrollTop;
		if (sx != null) ui.lastListScroll = sx;
		if (dialog.open) dialog.close();
		const prev = ui.page;
		ui.page = page || "desk";
		if (ui.page === "mr" && getRelease(key)?.active) {
			if (ui.key !== key) ui.tab = "log";
			ui.key = key;
			if (ui.project && getRelease(key).project !== ui.project) ui.project = "";
		}
		if (ui.page === "trace") {
			if (prev !== "trace")
				ui.from = prev === "history" ? "#history" : prev === "quiet" ? "#quiet" : prev === "mr" ? `#mr/${ui.key}` : "#desk";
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
			const evidenceTool = calls(ui.session).find((c) => c.id === ui.session.release.evidence?.toolCallId);
			const fallback = evidenceTool ? evidenceTool.index : 0;
			ui.selectedTool = Math.max(0, Math.min(ui.session.steps - 1, step ? Number(step) - 1 || 0 : fallback));
			ui.inspectorOpen = false;
		} else demo.watch = null;
		$("#top").innerHTML = header(ui.page);
		document.title = `上线助手 · ${({ history: "会话历史", trace: "会话回放", quiet: "值班台" })[page] || "值班台"}`;
		const routes = { trace: () => trace(ui.session), history: archive, quiet };
		main.innerHTML = Object.hasOwn(routes, ui.page) ? routes[ui.page]() : desk(ui.page === "mr");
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
		// 会话回放保留选中的调用,刷新只换内容
		if (ui.page === "trace" && location.hash.startsWith("#trace/"))
			history.replaceState(null, "", detailLink(ui.session, ui.selectedTool));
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
