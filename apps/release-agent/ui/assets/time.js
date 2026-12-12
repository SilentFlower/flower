(() => {
	const { stages, labels, day, sessions, sessionLabels } = demo;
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
		tokenDisplay,
		matchSession,
		copy,
	} = view;
	const state = {
		page: "",
		key: work()[0]?.key,
		mode: "all",
		project: "",
		window: 90,
		preview: demo.incident?.sessionId,
		selected: 1,
		session: demo.incident,
		from: "#live",
		day: date(demo.now),
		historyProject: "",
		historyStage: "",
		onlyFailed: false,
		query: "",
		limit: 8,
	};
	const tones = {
		blocked: "danger",
		failed: "danger",
		rejected: "queue",
		pending_approval: "manual",
		pending_confirm: "manual",
		merging: "run",
		deploying: "run",
		queued: "queue",
		deferred: "queue",
		observing: "watch",
		done: "watch",
		running: "run",
		unknown: "queue",
	};
	const signs = {
		blocked: "stop",
		failed: "fail",
		rejected: "block",
		pending_approval: "verify",
		pending_confirm: "approve",
		merging: "merge",
		deploying: "load",
		queued: "clock",
		deferred: "clock",
		observing: "pulse",
		done: "done",
		running: "load",
		unknown: "info",
	};
	let pendingRender = false;
	let loadingDetail = "";
	const groups = { all: "全部", stuck: "已拦截", human: "等待人工", auto: "自动执行" };
	const group = (r) => (r.status === "blocked" ? "stuck" : needsHelp(r) ? "human" : "auto");
	const padded = (n) => String(n).padStart(2, "0");
	const tag = (status, session = false) =>
		`<span class="tag ${tones[status]}">${i(signs[status], 15)}${session ? sessionLabels[status] : labels[status]}</span>`;
	const when = (at) =>
		date(at) === date(demo.now) ? "今天" : date(at) === date(demo.now - day) ? "昨天" : shortDate(at);
	const jump = (s, idx = 0) => `#replay/${s.sessionId}/${idx + 1}`;
	const optionsFor = (r) => Object.fromEntries(allFor(r).map((s) => [s.sessionId, stages[s.stage]]));
	const activeList = () => work().filter((r) => !state.project || r.project === state.project);
	const relTime = (ms) =>
		ms === 0 ? "00:00" : `${padded(Math.floor(ms / 60000))}:${padded(Math.floor(ms / 1000) % 60)}`;
	const tip = $("#hover-card");

	/**
	 * 以运行时段和回看档案作为两个稳定入口。
	 * @return {string} 主导航
	 */
	function top() {
		const archives = state.page === "history" || (state.page === "replay" && state.from === "#history");
		return `<div class="topline">
      <a href="#live" class="signature"><img width="34" height="34" src="/assets/time-mark.svg" alt="">上线助手</a>
      <span class="target">${i("branch", 14)}prod</span>
      <nav aria-label="主导航">
        <a href="#live" ${archives ? "" : 'aria-current="page"'}>${i("pulse", 17)}运行现场</a>
        <a href="#history" ${archives ? 'aria-current="page"' : ""}>${i("history", 17)}会话历史</a>
        <a href="/">${i("grid", 17)}值班台</a>
      </nav>
      <div class="right-tools">
        <span class="date">${shortDate(demo.now)} ${weekday(demo.now)}</span>
        <span class="live-demo.now"><em></em>已同步 <time>${time(demo.now, true)}</time></span>
        <button data-dialog="about" class="read" aria-label="只读说明">${i("eye", 17)}<span>只读</span></button>
      </div>
    </div>`;
	}

	/**
	 * 构造时间段边界，仅在记录的会话或状态变化处切分。
	 * @param {object} r 上线单
	 * @return {object[]} 按时刻排序的状态段
	 */
	function periods(r) {
		const list = allFor(r);
		const find = (stage) => list.find((s) => s.stage === stage);
		const analysis = find("analyze");
		const deploy = find("pre-deploy");
		// 样例中合并完成到上线前检查之间仅声明“已合并”，不把留白当作单个任务的耗时。
		const marks = [
			[analysis?.startedAt, "分析", "analysis"],
			[analysis?.endedAt, "待确认", "past"],
			[r.confirmed?.at, "待审批", "past"],
			[r.approved?.at, "合并前", "past"],
			[r.mergedAt, "已合并", "merged"],
			[deploy?.startedAt, "上线前检查", "merged"],
			[r.stateSince, labels[r.status], tones[r.status]],
		]
			.filter(([at], j) => at && (j === 6 || at < r.stateSince))
			.sort((a, b) => a[0] - b[0]);
		// 至少有当前状态这一段;起点晚于现在时按现在算
		if (!marks.length) marks.push([Math.min(r.stateSince, demo.now), labels[r.status], tones[r.status]]);
		return marks.map(([at, label, tone], j) => ({
			at,
			label,
			tone,
			end: marks[j + 1]?.[0] || demo.now,
			current: j === marks.length - 1,
		}));
	}

	const windowStart = () => demo.now - state.window * 60000;
	const axisMarks = () => Array.from({ length: 7 }, (_, j) => windowStart() + j * state.window * 10000);

	/**
	 * 按可见区间裁剪历史片段，悬停信息仍使用实际起止时间。
	 * @param {object} r 上线单
	 * @return {string} 单条时间轴
	 */
	function ruler(r) {
		const start = windowStart();
		const segments = periods(r);
		const visible = segments.filter((p) => p.end > start);
		const html = visible
			.map((p, j) => {
				const left = ((Math.max(start, p.at) - start) / (demo.now - start)) * 100;
				const width = ((p.end - Math.max(start, p.at)) / (demo.now - start)) * 100;
				const tipTitle = `${p.label} · ${elapsed(p.end - p.at)}`;
				const note = `${time(p.at, true)} — ${p.current ? "现在" : time(p.end, true)}`;
				return `<span class="period ${p.tone} ${p.current ? "striped" : ""} ${j === 0 ? "first" : ""}" style="left:${left}%;width:${width}%"
        data-tip="${esc(tipTitle)}" data-desc="${esc(note)}">
        <span>${width >= 9 ? p.label : ""}</span>
      </span>`;
			})
			.join("");
		const first = visible[0];
		if (!first) return '<span class="ruler" aria-hidden="true"></span>';
		const x = Math.max(0, ((first.at - start) / (demo.now - start)) * 100);
		return `<span class="ruler" aria-hidden="true">
      ${html}
      <span class="start-mark ${first.at < start ? "continued" : ""}" style="left:${x}%"></span>
    </span>`;
	}

	/**
	 * 一行同时提供项目、当前责任、停留时间和可比较的阶段长度。
	 * @param {object} r 上线单
	 * @return {string} 可选择的时间轴行
	 */
	function lane(r) {
		const selected = r.key === state.key;
		return `<button class="lane gridlines ${tones[r.status]}" aria-pressed="${selected}" data-mr="${r.key}">
      <span class="subject">
        <span class="subject-title"><b>!${r.iid}</b><strong>${esc(r.title)}</strong></span>
        <small>${r.project} <em>·</em> ${esc(r.author)}</small>
      </span>
      ${ruler(r)}
      <span class="right-state">
        <span>${tag(r.status)}<time>${elapsed(demo.now - r.stateSince)}</time></span>
        <small>${esc(taskNote(r))}</small>
      </span>
      <span class="next-icon">${i("next", 16)}</span>
    </button>`;
	}

	const toolHint = (t) =>
		t.hint ||
		t.args.path ||
		t.args.name ||
		t.args.reason ||
		t.args.jobs?.join("、") ||
		t.args.command ||
		t.args.summary ||
		"";
	const mainTarget = (r) => {
		const latest = allFor(r)[0];
		if (!latest) return "#history";
		if (r.evidence || r.status === "failed") {
			const { session, tool } = evidenceFor(r);
			if (session) return jump(session, tool?.turn);
		}
		return jump(latest, r.status.startsWith("pending") ? 0 : Math.max(0, latest.turnCount - 1));
	};

	/**
	 * 展示选中任务某个阶段内的工具返回入口。
	 * @param {object} r 上线单
	 * @return {string} 关联会话与工具清单
	 */
	function recentTools(r) {
		const s = allFor(r).find((x) => x.sessionId === state.preview) || allFor(r)[0];
		if (!s) return '<p class="empty">还没有这张 MR 的助手会话</p>';
		return `<div class="recent-heading">
      ${picker("preview", "", optionsFor(r), s.sessionId, "terminal")}
      <span>${time(s.startedAt, true)} 开始</span>
      <a href="${jump(s)}">会话回放${i("open", 15)}</a></div>
      <div class="tool-shortcuts">${calls(s)
							.map(
								(t, j) => `
        <a href="${jump(s, t.turn)}" class="tool-link">
          <span class="serial">${padded(j + 1)}</span>
          <code>${t.name}</code>
          <span class="tool-hint">${esc(toolHint(t))}</span>
          <span class="tool-time ${t.reply ? (t.reply.isError ? "danger" : "watch") : "run"}">${i(t.reply ? (t.reply.isError ? "fail" : "check") : "load", 14)}${toolTime(t.ms)}</span>
          ${i("next", 15)}
        </a>`,
							)
							.join("")}</div>`;
	}

	const selection = (r) => {
		const title = r.status.startsWith("pending") ? taskNote(r) : r.result;
		const link =
			r.status === "blocked" ? "查看拦截依据" : r.status.startsWith("pending") ? "查看分析会话" : "定位当前步骤";
		return `<section class="spotlight panel ${tones[r.status]}">
      <div class="focus-mr">
        <div class="selection-note"><b>!${r.iid}</b>${tag(r.status)}<time>${time(r.stateSince, true)}</time></div>
        <h2>${prose(title)}</h2><p>${esc(r.next)}</p>
        <div class="selection-actions">
          <a href="${mainTarget(r)}" class="primary">${link} ${i("arrow", 16)}</a>
          ${r.analysis ? `<button data-dialog="report" class="flat">${i("file", 15)}分析报告</button>` : ""}
          ${r.webUrl ? `<a href="${esc(r.webUrl)}" class="flat" target="_blank" rel="noopener">${i("open", 15)}GitLab</a>` : ""}
          <button data-dialog="periods" class="flat">${i("clock", 15)}阶段耗时</button>
        </div>
      </div>
      <div class="recent">${recentTools(r)}</div>
    </section>`;
	};

	/**
	 * 按排查目的过滤，同时保持当前任务在可见列表中。
	 * @return {string} 运行现场
	 */
	function live() {
		const base = activeList();
		const rows = base.filter((r) => state.mode === "all" || group(r) === state.mode);
		const r = rows.find((x) => x.key === state.key) || rows[0];
		if (r) state.key = r.key;
		const counts = Object.fromEntries(
			Object.keys(groups).map((k) => [k, k === "all" ? base.length : base.filter((x) => group(x) === k).length]),
		);
		const times = axisMarks();
		return `<div class="live-view">
      <div class="board-heading">
        <h1>上线时间线</h1>
        <div class="view-modes">${Object.entries(groups)
									.map(
										([
											k,
											name,
										]) => `<button class="mode ${k}" data-mode="${k}" aria-pressed="${k === state.mode}" ${counts[k] ? "" : "disabled"}>
          ${k === "all" ? "" : "<i></i>"}${name} <b>${counts[k]}</b>
        </button>`,
									)
									.join("")}</div>
        <div class="tools">
          ${picker("repo", "全部仓库", repos(), state.project, "repo")}
          ${picker("window", "", { 30: "近 30 分钟", 60: "近 60 分钟", 90: "近 90 分钟", 120: "近 2 小时" }, String(state.window), "clock").replace("切换会话", "选择时间范围")}
        </div>
      </div>
      <section class="board panel">
        <div class="gridlines board-head">
          <span>合并请求</span>
          <div class="scale">${times.map((t, j) => `<time style="left:${(j * 100) / 6}%">${time(t)}</time>`).join("")}</div>
          <span>当前进展<em>已持续</em></span>
        </div>
        <div class="lanes">${rows.map(lane).join("")}</div>
        <div class="footkey">
          <span><b class="key-swatch"></b>已结束的阶段</span>
          <span><b class="key-swatch hatch"></b>当前阶段</span>
          <span><b class="key-tick"></b>现在</span>
          <span class="guide">${i("info", 14)}指向时间段查看起止时间，选择整行查看会话</span>
        </div>
      </section>
      ${r ? selection(r) : '<div class="empty">这段时间内没有匹配的任务</div>'}
    </div>`;
	}

	let playTimer = 0;
	let activeCall = 0;

	/**
	 * 轮次偏移来自本例逐一关联的模型请求，工具时长独立展示。
	 * @param {object} s 会话记录
	 * @param {object[]} list 本会话轮次
	 * @return {string} 可跳转的回放目录
	 */
	function sequence(s, list) {
		return `<div class="sequence" aria-label="选择轮次">
      ${list
							.map((t) => {
								const call = t.calls[0];
								const name = call ? toolTitle[call.name] : "最终回复";
								const offset = s.requests[t.turn]?.startedAt;
								return `<button data-turn="${t.turn}" aria-current="${state.selected === t.turn ? "step" : "false"}"
          class="piece ${t.turn < state.selected ? "visited" : ""} ${call?.reply?.isError ? "error" : ""}">
          <span class="piece-top">
            <b>${padded(t.turn + 1)}</b>${name}
            ${offset ? `<time>+${relTime(offset - s.startedAt)}</time>` : ""}
          </span>
          <span class="piece-lower">${call ? i(toolIcon[call.name], 15) : i("chat", 15)}
            <code>${call ? call.name : t.stopReason}</code>
          </span>
          <span class="piece-line"></span>
        </button>`;
							})
							.join("")}
    </div>`;
	}

	const controls = (list) => `<div class="controls">
    <button class="iconbtn" aria-label="上一轮" data-step="-1" ${state.selected === 0 ? "disabled" : ""}>${i("prev", 19)}</button>
    <button class="play" data-action="play" title="演示节奏为每 4 秒一轮">${playTimer ? `<span class="pause"></span>暂停播放` : `${i("play", 17)}按轮播放`}</button>
    <button class="iconbtn" aria-label="下一轮" data-step="1" ${state.selected === list.length - 1 ? "disabled" : ""}>${i("next", 19)}</button>
  </div>`;

	/**
	 * 展示工具原始输入与打码结果。错误与运行中的等待分开处理。
	 * @param {object} call 选中调用
	 * @param {boolean} output 是否读取返回内容
	 * @return {string} 代码片段
	 */
	function rawBlock(call, output) {
		const str = output ? call.reply?.result : JSON.stringify(call.args, null, 2);
		const pending = str === undefined;
		return `<div class="raw ${output ? "out" : "input"}">
      <div class="raw-head">
        <b>${output ? "返回结果" : "调用参数"}</b>
        ${output ? (!pending ? `<span>${i("lock", 13)}已打码</span>` : "") : "<span>JSON</span>"}
        ${pending ? "" : copyButton(str, output ? "复制返回结果" : "复制调用参数")}
      </div>
      ${
							pending
								? `<div class="waiter">${i("clock", 22)}正在等候工具返回</div>`
								: `<pre><code>${markedCode(str)}</code></pre>`
						}
      ${output && call.reply?.truncated ? "<small>内容已截断，最多保留 4000 字。</small>" : ""}
    </div>`;
	}

	/**
	 * 将所选轮次的模型判断、参数和返回完整地放在同一屏。
	 * @param {object} s 会话
	 * @param {object[]} list 模型轮次
	 * @return {string} 当前轮次
	 */
	function evidencePanel(s, list) {
		const t = list[state.selected];
		const call = t.calls[activeCall] || t.calls[0];
		const next = list[state.selected + 1];
		const toolStatus = call?.reply ? (call.reply.isError ? "failed" : "done") : "running";
		const all = calls(s);
		const retro = allFor(s.release).find((x) => x.stage === "retro" && x.startedAt > s.startedAt);
		return `<section class="reading-panel panel">
      <article class="model-side">
        <div class="model-caption">${i("sprite", 19)}<h2>第 ${padded(t.turn + 1)} 轮</h2><span class="model-type">${esc(t.model)}</span></div>
        <p class="model-text">${prose(t.text)}</p>
        ${t.thinking ? `<details class="thinking" open><summary>${i("brain", 16)}思考摘要${i("down", 14)}</summary><p>${prose(t.thinking)}</p></details>` : ""}
        <div class="use-line"><span>Token</span>${tokenDisplay(t.usage)}</div>
        ${call ? rawBlock(call, false) : `<div class="conclusion">${tag(s.status, true)}<span>${s.failure ? esc(s.failure) : `本次会话历时 ${duration(s)}，共调用 ${s.steps} 次工具。`}</span></div>`}
      </article>
      <article class="tool-side">
        ${
									call
										? `<div class="result-heading">
            ${i(toolIcon[call.name], 19)}
            ${t.calls.length > 1 ? picker("call", "", Object.fromEntries(t.calls.map((c, index) => [index, c.name])), String(activeCall)) : `<h2>${esc(call.name)}</h2>`}
            <span class="tag ${tones[toolStatus]}">${i(signs[toolStatus], 15)}${toolStatus === "done" ? "成功" : sessionLabels[toolStatus]}</span>
            ${call.ms != null ? `<time>${toolTime(call.ms)}</time>` : ""}
          </div>
          ${rawBlock(call, true)}
          ${
											toolStatus === "failed" && s.failure
												? `<div class="failure-note">
            ${i("fail", 19)}<div><b>会话失败原因</b><p>${esc(s.failure)}</p></div>
            ${retro ? `<a href="${jump(retro)}">查看复盘${i("arrow", 16)}</a>` : ""}
          </div>`
												: ""
										}`
										: `<div class="result-heading">${i("list", 18)}<h2>本次工具调用</h2></div>
          <div class="final-tools">${all
											.map(
												(c, ix) => `<button data-turn="${c.turn}">
            <small>${padded(ix + 1)}</small><span><b>${toolTitle[c.name]}</b><code>${esc(c.name)}</code></span>
            <time>${toolTime(c.ms)}</time>${i("next", 16)}</button>`,
											)
											.join("")}</div>`
								}
      </article>
    </section>
    ${
					next
						? `<button class="forth" data-step="1">
      <span>下一轮</span><strong>${prose(next.text)}</strong>${i("arrow", 19)}
    </button>`
						: `<a class="forth" href="${state.from}"><span>${s.status === "running" ? "最近一轮" : "会话结束"}</span><strong>返回${state.from === "#history" ? "会话历史" : "运行现场"}</strong>${i("back", 18)}</a>`
				}`;
	}

	/**
	 * 呈现一份可逐轮翻看的会话。
	 * @param {object} s 会话
	 * @return {string} 回放视图
	 */
	function replay(s) {
		const r = s.release;
		const list = turns(s);
		return `<div class="replay">
      <div class="path">
        <a href="${state.from}">${i("back", 17)}${state.from === "#history" ? "会话历史" : "运行现场"}</a>
        <span class="slash">/</span><span class="path-repo">${r.project}</span><b>!${r.iid}</b>${tag(r.status)}
        <div class="path-options">
          <button data-dialog="prompts" class="flat">${i("terminal", 17)}<span>系统与阶段提示</span></button>
          <button data-dialog="meta" class="flat">${i("info", 16)}<span>会话信息</span></button>
        </div>
      </div>
      <div class="play-head">
        <h1>${esc(r.title)}</h1>
        ${picker("session", "", optionsFor(r), s.sessionId, stageIcon[s.stage])}
        <div class="control-holder">${controls(list)}</div>
      </div>
      <div class="replay-info">
        ${tag(s.status, true)}
        <span>${when(s.startedAt)} <time>${time(s.startedAt, true)}${s.endedAt ? ` – ${time(s.endedAt, true)}` : ""}</time></span>
        <span>${duration(s)}</span><span>${list.length} 轮对话</span><span>${s.steps} 次工具调用</span>
      </div>
      <div id="strip">${sequence(s, list)}</div>
      <div id="evidence" aria-live="polite">${evidencePanel(s, list)}</div>
    </div>`;
	}

	/**
	 * 停止定时推进。切换视图时也会停止，避免在另一个会话继续翻页。
	 * @return {void}
	 */
	function pause() {
		clearInterval(playTimer);
		playTimer = 0;
		if ($(".control-holder")) $(".control-holder").innerHTML = controls(turns(state.session));
	}

	/**
	 * 按轮推进，同步地址并保留浏览器返回时的来源页。
	 * @param {number} ix 轮次下标
	 * @param {boolean} auto 是否由定时播放触发
	 * @return {void}
	 */
	function seek(ix, auto = false) {
		const s = state.session;
		const list = turns(s);
		if (ix < 0 || ix >= list.length) return;
		state.selected = ix;
		activeCall = 0;
		if (!auto || ix === list.length - 1) pause();
		history.replaceState(null, "", jump(s, ix));
		$(".control-holder").innerHTML = controls(list);
		$("#strip").innerHTML = sequence(s, list);
		$("#evidence").innerHTML = evidencePanel(s, list);
		const current = $('.piece[aria-current="step"]');
		if (current) current.scrollIntoView({ block: "nearest", inline: "center" });
		if (!auto && $("#strip").getBoundingClientRect().top < 65) window.scrollTo(0, 0);
	}

	/**
	 * 使用固定阅读节奏，不模拟模型实时逐字输出。
	 * @return {void}
	 */
	function play() {
		if (playTimer) return pause();
		const list = turns(state.session);
		if (state.selected === list.length - 1) seek(0);
		playTimer = window.setInterval(() => seek(state.selected + 1, true), 4000);
		$(".control-holder").innerHTML = controls(list);
	}

	// 刷新后「今天」会变,每次按当前时间重算
	const rangeOf = () => Array.from({ length: 30 }, (_, j) => demo.now - (29 - j) * day);
	const labelsShort = { analyze: "分析", "pre-merge": "合并前", "pre-deploy": "上线前", observe: "观察", retro: "复盘" };
	const failuresOf = () => sessions.filter((s) => s.status === "failed");

	/**
	 * 用保留期内的连续日期标记失败记录，跨月时用月日文本区分。
	 * @return {string} 近三十天日历
	 */
	function calendar() {
		const range = rangeOf();
		const skip = (new Date(range[0] + 8 * 3600000).getUTCDay() + 6) % 7;
		const grid = range
			.map((t, j) => {
				const d = date(t);
				const list = sessions.filter((s) => date(s.startedAt) === d);
				const faults = list.filter((s) => s.status === "failed").length;
				const label = j === 29 ? "今" : Number(d.slice(8)) === 1 ? `${Number(d.slice(5, 7))}月` : Number(d.slice(8));
				const title = `${shortDate(t)} · ${list.length} 次会话`;
				return `<button class="day ${list.length ? "has-log" : ""} ${faults ? "has-error" : ""}" aria-label="${title}" data-day="${d}"
        aria-pressed="${state.day === d}" data-tip="${title}" data-desc="${faults ? `失败 ${faults} 次` : weekday(t)}">${label}</button>`;
			})
			.join("");
		return `<section class="calendar panel">
      <div class="calendar-top"><h2>选择日期</h2><button data-day="" class="flat" aria-pressed="${!state.day}">全部日期</button></div>
      <p>${shortDate(range[0])} – ${shortDate(demo.now)}</p>
      <div class="days">
        ${Array.from("一二三四五六日")
									.map((w) => `<span>${w}</span>`)
									.join("")}
        ${"<span></span>".repeat(skip)}${grid}
      </div>
      <small><span class="fault-dot"></span>当天有失败会话</small>
    </section>`;
	}

	/**
	 * 失败入口直达首个错误返回，减少在多个正常轮次里查找的成本。
	 * @param {object} s 会话记录
	 * @return {string} 回放地址
	 */
	function firstIssue(s) {
		const call = calls(s).find((c) => c.reply?.isError || c.id === s.release.evidence?.toolCallId);
		return jump(s, call?.turn || 0);
	}

	const recentFailures = (failures = failuresOf()) => `<section class="panel last-faults">
    <div class="calendar-top"><h2>最近失败</h2><button class="flat" data-action="all-failed">全部 ${failures.length} 次${i("next", 14)}</button></div>
    ${failures
					.slice(0, 3)
					.map(
						(s) => `<a href="${firstIssue(s)}">
      <span>${i("fail", 14)}<b>!${s.iid}</b> ${stages[s.stage]} <time>${date(s.startedAt).slice(5).replace("-", "/")} ${time(s.startedAt)}</time></span>
      <small>${esc(s.failure)}</small>
    </a>`,
					)
					.join("")}
  </section>`;

	const caseRow = (list) => {
		const r = list[0].release;
		return `<div class="case-row">
      <div class="case-subject">
        <div><b>!${r.iid}</b><strong>${esc(r.title)}</strong>${r.status === "blocked" ? tag(r.status) : ""}</div>
        <small>${r.project} · ${esc(r.author)}${!state.day ? ` · ${date(list[0].startedAt).slice(5).replace("-", "/")}` : ""}</small>
      </div>
      <div class="case-stages">${list
							.slice()
							.reverse()
							.map(
								(s) => `<a class="case-stage ${tones[s.status]}" href="${firstIssue(s)}"
        data-tip="${stages[s.stage]} · ${sessionLabels[s.status]}" data-desc="${duration(s)} · ${s.steps} 次工具调用">
        <span>${i(signs[s.status], 14)}${labelsShort[s.stage]}</span>
        <time>${time(s.startedAt, true)}</time>
      </a>`,
							)
							.join("")}</div>
    </div>`;
	};

	/**
	 * 将同一合并请求的会话归在一起，组内保留原有阶段顺序。
	 * @return {string} 归档记录
	 */
	function cases() {
		const filtered = sessions.filter(
			(s) =>
				(!state.historyProject || state.historyProject === s.project) &&
				(!state.historyStage || state.historyStage === s.stage) &&
				(!state.onlyFailed || s.status === "failed") &&
				(!state.day || state.day === date(s.startedAt)) &&
				(!state.query || matchSession(s, state.query)),
		);
		const byMR = new Map();
		filtered.forEach((s) => {
			const key = s.release.key;
			if (!byMR.has(key)) byMR.set(key, []);
			byMR.get(key).push(s);
		});
		const entries = [...byMR.values()];
		const t = rangeOf().find((at) => date(at) === state.day);
		return `<div class="case-heading">
      <h2>${t ? `${shortDate(t)}<span>${weekday(t)}</span>` : "近 30 天"}</h2>
      <span>${entries.length} 个 MR <em>·</em> ${filtered.length} 次会话</span>
      <div class="case-key">${["done", "running", "failed"].map((k) => tag(k, true)).join("")}</div>
    </div>
    ${
					entries.slice(0, state.limit).map(caseRow).join("") ||
					`<div class="empty">${i("history", 32)}<strong>当前条件下没有会话</strong><button data-action="reset" class="primary">查看近 30 天</button></div>`
				}
    ${entries.length > state.limit ? `<button class="more-cases" data-action="more">加载更多${i("down", 16)}</button>` : ""}`;
	}

	/**
	 * 导航保留正在使用的日期与查询条件。
	 * @return {string} 会话档案视图
	 */
	function archive() {
		return `<div class="archives">
      <div class="board-heading">
        <h1>会话历史</h1><span class="retain">保留 30 天</span>
        <div class="tools">
          <label class="archive-query">${i("search", 16)}<input type="search" id="query" placeholder="MR、作者、标题或会话编号" aria-label="查找会话" value="${esc(state.query)}"></label>
          ${picker("historyRepo", "全部仓库", repos(), state.historyProject, "repo")}
          ${picker("historyStage", "全部阶段", stages, state.historyStage)}
          <button class="failures" data-action="failed" aria-pressed="${state.onlyFailed}">${i("fail", 16)}只看失败</button>
        </div>
      </div>
      <div class="archive-grid">
        <aside>${calendar()}${recentFailures()}</aside>
        <section class="cases panel" aria-label="会话列表">${cases()}</section>
      </div>
    </div>`;
	}

	/**
	 * 汇总变更检查、阶段指令或会话元信息，供只读查看。
	 * @param {string} type 信息分类
	 * @return {void}
	 */
	function showDialog(type) {
		pause();
		const r = getRelease(state.key);
		const s = state.session;
		const panels = {
			periods: [
				"阶段耗时",
				() => `<p class="info-project">${r.project} !${r.iid} · ${esc(r.title)}</p>
        <div class="segments-table">${periods(r)
									.map(
										(p) => `<div class="request ${p.tone}">
          <span>${p.label}</span><time>${time(p.at, true)} – ${p.current ? "现在" : time(p.end, true)}</time>
          <code>${Math.floor((p.end - p.at) / 60000)} 分 ${padded(Math.floor(((p.end - p.at) % 60000) / 1000))} 秒</code></div>`,
									)
									.join("")}</div>
        ${r.wait ? `<h4>等待条件</h4><p>${esc(r.wait.reason)} · 最晚 ${time(r.wait.deadline, true)}</p>` : ""}
        ${r.rollout?.length ? `<h4>自动删除的旧 Pod</h4>${r.rollout.map((x) => `<p>${time(x.at, true)} ${esc(x.pod)}(新 Pod ${esc(x.pending)} 一直 Pending)</p>`).join("")}` : ""}`,
			],
			report: [
				"分析报告",
				() =>
					!r.analysis
						? "<p>还没有分析结果。</p>"
						: `<div class="report">
        <p class="info-project">${r.project} !${r.iid} · ${esc(r.author)}</p>
        <h3>${esc(r.title)}</h3><p>${esc(r.analysis.summary)}</p><h4>检查项</h4>
        ${r.analysis.checks.map(([level, text]) => `<p class="item ${level}">${i(level === "ok" ? "done" : "alert", 16)}${esc(text)}</p>`).join("")}
        ${r.analysis.risks.length ? `<h4>风险</h4><p>${r.analysis.risks.map(esc).join("<br>")}</p>` : ""}
        <h4>上线任务</h4><p>${r.jobs.map(esc).join("、")}</p>
        <h4>上线后检查</h4><p>${r.analysis.postActions.map(esc).join("<br>")}</p>
        ${allFor(r).some((x) => x.stage === "analyze") ? `<a class="primary" href="${jump(allFor(r).find((x) => x.stage === "analyze"))}">分析会话 ${i("arrow", 16)}</a>` : ""}
      </div>`,
			],
			prompts: [
				"系统与阶段提示",
				() =>
					`<h4>系统提示</h4><p>${esc(s.systemPrompt)}</p><h4>阶段提示</h4><p>${esc(s.transcript.find((t) => t.type === "prompt").text)}</p>`,
			],
			meta: [
				"会话信息",
				() => `<p class="info-project">${s.project} !${s.iid} · ${stages[s.stage]}</p>
        <div class="sid"><code>${s.sessionId}</code>${copyButton(s.sessionId, "复制会话编号")}</div>
        <p>${date(s.startedAt)} ${time(s.startedAt, true)} 开始，${s.endedAt ? `${time(s.endedAt, true)} 结束` : "运行中"}。</p>
        ${s.failure ? `<p class="fault">${esc(s.failure)}</p>` : ""}
        <h4>每轮请求</h4>${turns(s)
									.map((t, j) =>
										s.requests?.[j]
											? `<div class="request"><span>第 ${j + 1} 轮</span><time>${time(s.requests[j].startedAt, true)} – ${time(s.requests[j].endedAt, true)}</time><code>${esc(t.stopReason)}</code></div>`
											: "",
									)
									.join("")}`,
			],
			about: [
				"只读说明",
				() => `<p>网页用于查阅状态和会话。确认与审批在 GitLab MR 面板或钉钉卡片完成。</p>
        <h4>时间线</h4><p>色条表示当前阶段的持续时间，左侧灰色区间是已经过的阶段。点击任务查看处理建议与工具记录。</p>
        <h4>会话回放</h4><p>方向键可逐轮查看。按轮播放每 4 秒切换一次。时间标记表示该轮请求相对会话开始的偏移。</p>
        <h4>刷新</h4><p>有新事件时自动刷新，另外每 30 秒同步一次。会话保留 30 天，返回结果已打码，单次最多展示 4000 字。</p>`,
			],
		};
		const [title, body] = panels[type];
		dialog.innerHTML = `<div class="modal-head"><h2 id="dialog-title">${title}</h2><button class="iconbtn" data-close aria-label="关闭">${i("close", 20)}</button></div><div class="modal-content">${body()}</div>`;
		dialog.showModal();
	}

	/**
	 * 展示指针下时间段的准确起止，限制提示框在可视区内。
	 * @param {PointerEvent} e 指针事件
	 * @return {void}
	 */
	function hover(e) {
		const anchor = e.target.closest("[data-tip]");
		if (!anchor || e.pointerType === "touch" || dialog.open) {
			tip.hidden = true;
			return;
		}
		tip.innerHTML = `<b>${esc(anchor.dataset.tip)}</b><code>${esc(anchor.dataset.desc)}</code>`;
		tip.hidden = false;
		tip.style.left = `${Math.max(10, Math.min(innerWidth - tip.offsetWidth - 10, e.clientX - tip.offsetWidth / 2))}px`;
		tip.style.top = `${e.clientY - tip.offsetHeight < 26 ? e.clientY + 18 : e.clientY - tip.offsetHeight - 15}px`;
	}

	const resetFilters = () => {
		state.historyStage = "";
		state.historyProject = "";
		state.query = "";
		state.limit = 8;
		state.day = "";
		state.onlyFailed = false;
	};

	document.addEventListener("pointermove", hover);
	document.documentElement.addEventListener("pointerleave", () => {
		tip.hidden = true;
	});
	document.addEventListener(
		"scroll",
		() => {
			tip.hidden = true;
		},
		true,
	);
	document.addEventListener("visibilitychange", () => {
		if (document.hidden) pause();
	});

	document.addEventListener("input", (event) => {
		if (event.target.id === "query") {
			state.query = event.target.value;
			state.limit = 8;
			$(".cases").innerHTML = cases();
		}
	});
	document.addEventListener("change", (event) => {
		const el = event.target;
		const value = el.value;
		switch (el.dataset.picker) {
			case "repo":
				state.project = value;
				state.mode = "all";
				break;
			case "window":
				state.window = Number(value);
				break;
			case "preview":
				state.preview = value;
				$(".recent").innerHTML = recentTools(getRelease(state.key));
				return;
			case "session":
				location.hash = jump(getSession(value));
				return;
			case "historyRepo":
				state.historyProject = value;
				state.limit = 8;
				break;
			case "historyStage":
				state.historyStage = value;
				state.limit = 8;
				break;
			case "call":
				activeCall = +value;
				$("#evidence").innerHTML = evidencePanel(state.session, turns(state.session));
				return;
			default:
				return;
		}
		render();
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
			return;
		}
		const d = el.dataset;
		if ("close" in d) dialog.close();
		if ("copy" in d) copy(d.copy);
		if (d.dialog) showDialog(d.dialog);
		if (d.mr) {
			state.key = d.mr;
			const r = getRelease(d.mr);
			state.preview = allFor(r)[0]?.sessionId;
			for (const item of document.querySelectorAll(".lane")) {
				item.setAttribute("aria-pressed", String(item.dataset.mr === d.mr));
			}
			$(".spotlight").outerHTML = selection(r);
			if (innerWidth < 930 || $(".spotlight").getBoundingClientRect().top >= innerHeight - 45)
				$(".spotlight").scrollIntoView({ block: "nearest" });
		}
		if (d.mode) {
			state.mode = d.mode;
			render();
		}
		if ("step" in d) seek(state.selected + Number(d.step));
		if ("turn" in d) seek(+d.turn);
		if ("day" in d) {
			state.day = d.day === state.day ? "" : d.day;
			state.limit = 8;
			render();
		}
		if (d.action === "play") play();
		if (d.action === "more") {
			state.limit += 8;
			$(".cases").innerHTML = cases();
		}
		if (d.action === "failed" || d.action === "all-failed" || d.action === "reset") {
			if (d.action === "all-failed" || d.action === "reset") resetFilters();
			if (d.action !== "reset") {
				state.onlyFailed = !state.onlyFailed;
				if (state.onlyFailed) state.day = "";
			}
			state.limit = 8;
			render();
		}
	});
	document.addEventListener("keydown", (event) => {
		if (
			dialog.open ||
			event.isComposing ||
			event.ctrlKey ||
			event.metaKey ||
			event.altKey ||
			/TEXTAREA|SELECT|INPUT/.test(event.target.tagName)
		)
			return;
		if (state.page === "replay") {
			if (event.key === "ArrowLeft") seek(state.selected - 1);
			if (event.key === "ArrowRight") seek(state.selected + 1);
			if (event.key === "Escape") location.hash = state.from;
		} else if (event.key === "/") {
			event.preventDefault();
			location.hash = "#history";
			setTimeout(() => $("#query")?.focus(), 100);
		}
	});

	/**
	 * 根据本地地址选择运行时间线、逐轮阅读或档案区。
	 * @return {void}
	 */
	function render() {
		const [page, sid, no] = location.hash.slice(1).split("/");
		pause();
		activeCall = 0;
		const prev = state.page;
		state.page = page || "live";
		if (dialog.open) dialog.close();
		tip.hidden = true;
		if (state.page === "replay") {
			if (prev !== "replay") state.from = prev === "history" ? "#history" : "#live";
			state.session = getSession(sid) || demo.incident;
			if (!state.session) {
				location.hash = "#live";
				return;
			}
			demo.watch = state.session.sessionId;
			if (!state.session.transcript) {
				$("#top").innerHTML = top();
				main.innerHTML = `<div class="empty">${i("load", 22)}正在读取会话…</div>`;
				const target = state.session;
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
			const evidenceCall = calls(state.session).find((c) => c.id === state.session.release.evidence?.toolCallId);
			state.selected = Math.min(
				Math.max(0, turns(state.session).length - 1),
				Math.max(0, no ? parseInt(no, 10) - 1 || 0 : evidenceCall?.turn || 0),
			);
		} else demo.watch = null;
		document.title = `上线助手 · ${state.page === "history" ? "会话历史" : state.page === "replay" ? "逐轮回放" : "运行现场"}`;
		$("#top").innerHTML = top();
		main.innerHTML = state.page === "history" ? archive() : state.page === "replay" ? replay(state.session) : live();
		if (state.page === "replay") $('.piece[aria-current="step"]')?.scrollIntoView({ block: "nearest", inline: "center" });
		if (state.page !== prev) window.scrollTo(0, 0);
	}
	/**
	 * 数据刷新后重绘;正在输入、看对话框或按轮播放时推迟,避免打断操作。
	 * @return {void}
	 */
	function refresh() {
		if (dialog.open || playTimer || /INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName || "")) {
			pendingRender = true;
			return;
		}
		pendingRender = false;
		if (state.page === "replay" && state.session) history.replaceState(null, "", jump(state.session, state.selected));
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
