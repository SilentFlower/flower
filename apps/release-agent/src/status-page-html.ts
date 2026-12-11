/**
 * 运行状态网页的单页 HTML
 *
 * 原生 JS,不依赖构建;所有来自服务的文本都用 textContent 写入,不拼 innerHTML。
 * 布局:左侧各仓库上线与实时动态、中间会话列表、右侧 TUI 式会话详情(◆ 模型、⏺ 工具调用、⎿ 结果)。
 */

export const STATUS_PAGE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>上线助手</title>
<style>
  :root {
    --bg: #0b0e14; --panel: #11151d; --panel-2: #161b25; --term: #0d1117; --border: #222a36; --border-2: #2c3544;
    --text: #e4e8ef; --muted: #8b95a6; --faint: #5d6778;
    --accent: #7aa2f7; --ok: #4ec9a6; --warn: #e5b85c; --bad: #f7768e; --violet: #bb9af7; --cyan: #7dcfff;
    --sans: -apple-system, "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif;
    --mono: "JetBrains Mono", "SF Mono", Menlo, Consolas, "Microsoft YaHei Mono", monospace;
  }
  @media (prefers-color-scheme: light) {
    :root { --bg: #f4f6f9; --panel: #ffffff; --panel-2: #f7f8fa; --term: #fbfcfd; --border: #e3e7ed; --border-2: #d5dbe3;
      --text: #1f2430; --muted: #5f6b7c; --faint: #97a1b0; --accent: #3a66d6; --ok: #1a9a74; --warn: #b07800; --bad: #d23a57;
      --violet: #7c4dce; --cyan: #0a7fb5; }
  }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  html, body { height: 100%; }
  body { margin: 0; background: var(--bg); color: var(--text); font: 13.5px/1.55 var(--sans); -webkit-font-smoothing: antialiased; }
  button { font: inherit; color: inherit; }
  a { color: var(--accent); text-decoration: none; } a:hover { text-decoration: underline; }

  .top { height: 52px; display: flex; align-items: center; gap: 16px; padding: 0 20px; border-bottom: 1px solid var(--border); background: var(--panel); }
  .brand { display: flex; align-items: center; gap: 10px; font-weight: 650; font-size: 15px; letter-spacing: .2px; }
  .logo { width: 26px; height: 26px; border-radius: 7px; display: grid; place-items: center; color: #fff; font-size: 13px;
    background: linear-gradient(135deg, var(--accent), var(--violet)); box-shadow: 0 2px 10px color-mix(in srgb, var(--accent) 35%, transparent); }
  .brand small { color: var(--muted); font-weight: 400; font-size: 12.5px; }
  .stats { margin-left: auto; display: flex; align-items: center; gap: 14px; color: var(--muted); font-size: 12.5px; }
  .stat b { color: var(--text); font-weight: 600; font-variant-numeric: tabular-nums; }
  .live { display: inline-flex; align-items: center; gap: 6px; }
  .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--faint); display: inline-block; }
  .dot.on { background: var(--ok); box-shadow: 0 0 0 3px color-mix(in srgb, var(--ok) 22%, transparent); }
  .dot.off { background: var(--bad); }
  .dot.pulse { background: var(--accent); animation: pulse 1.4s ease-in-out infinite; }
  @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: .25; } }

  .layout { display: grid; grid-template-columns: 340px 380px minmax(0, 1fr); height: calc(100% - 52px); }
  .col { min-height: 0; overflow: auto; border-right: 1px solid var(--border); }
  .col:last-child { border-right: 0; }
  .col-head { position: sticky; top: 0; z-index: 2; display: flex; align-items: center; gap: 8px; padding: 14px 16px 10px;
    background: color-mix(in srgb, var(--bg) 92%, transparent); backdrop-filter: blur(6px); }
  .col-head h2 { margin: 0; font-size: 12px; font-weight: 600; color: var(--muted); text-transform: uppercase; letter-spacing: .8px; }
  .col-head .spacer { flex: 1; }
  .chip-btn { border: 1px solid var(--border-2); background: var(--panel); border-radius: 999px; padding: 2px 10px; font-size: 12px; cursor: pointer; color: var(--muted); }
  .chip-btn:hover { color: var(--text); border-color: var(--accent); }
  .pad { padding: 0 12px 14px; }

  .pill { display: inline-flex; align-items: center; gap: 5px; padding: 1px 8px; border-radius: 999px; font-size: 11.5px; font-weight: 550; white-space: nowrap;
    color: var(--muted); background: color-mix(in srgb, currentColor 13%, transparent); }
  .pill::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
  .c-ok { color: var(--ok); } .c-bad { color: var(--bad); } .c-warn { color: var(--warn); } .c-run { color: var(--accent); } .c-mute { color: var(--muted); }

  .proj { margin-bottom: 14px; }
  .proj-name { display: flex; align-items: baseline; gap: 8px; padding: 4px 4px 8px; font-weight: 600; min-width: 0; white-space: nowrap; }
  .proj-name small { color: var(--faint); font-weight: 400; font-size: 11.5px; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
  .empty { color: var(--faint); font-size: 12.5px; padding: 6px 4px; }
  .mr { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 10px 12px; margin-bottom: 8px; cursor: pointer; transition: border-color .15s, transform .15s; }
  .mr:hover { border-color: var(--border-2); }
  .mr.sel { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent) inset; }
  .mr-title { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .mr-title a { font-weight: 600; white-space: nowrap; }
  .mr-title span.t { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .mr-meta { color: var(--faint); font-size: 12px; margin-top: 4px; }
  .mr-result { color: var(--muted); font-size: 12.5px; margin-top: 6px; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .tags { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
  .tag { font-size: 11.5px; padding: 1px 7px; border-radius: 6px; background: var(--panel-2); border: 1px solid var(--border); color: var(--muted); }

  .feed { font: 12px/1.6 var(--mono); }
  .feed-row { display: grid; grid-template-columns: 62px 1fr; gap: 6px; padding: 3px 4px; border-bottom: 1px dashed var(--border); }
  .feed-row time { color: var(--faint); }
  .feed-row .msg { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

  .filters { display: flex; gap: 6px; padding: 0 12px 10px; }
  .filters select, .filters input { background: var(--panel); color: var(--text); border: 1px solid var(--border-2); border-radius: 8px; padding: 4px 8px; font: inherit; font-size: 12.5px; min-width: 0; }
  .filters select:focus, .filters input:focus { outline: none; border-color: var(--accent); }
  .filters #f-project { flex: 1.4; } .filters #f-iid { flex: 1; width: 0; } .filters #f-stage { flex: 1; }
  .day { color: var(--faint); font-size: 12px; font-weight: 600; padding: 10px 4px 6px; }
  .more-btn { display: block; width: 100%; margin: 8px 0 4px; padding: 7px; border-radius: 8px; border: 1px dashed var(--border-2); background: transparent; color: var(--muted); cursor: pointer; }
  .more-btn:hover { color: var(--text); border-color: var(--accent); }
  .sess { display: grid; grid-template-columns: 3px 1fr auto; gap: 10px; align-items: center; padding: 10px 12px; margin-bottom: 6px;
    background: var(--panel); border: 1px solid var(--border); border-radius: 10px; cursor: pointer; }
  .sess:hover { border-color: var(--border-2); }
  .sess.sel { border-color: var(--accent); }
  .sess .bar { align-self: stretch; border-radius: 3px; background: currentColor; }
  .sess-main { min-width: 0; }
  .sess-top { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .stage { flex-shrink: 0; white-space: nowrap; font-size: 11.5px; font-weight: 600; padding: 1px 7px; border-radius: 6px; background: color-mix(in srgb, var(--violet) 15%, transparent); color: var(--violet); }
  .sess-mr { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .sess-sub { color: var(--faint); font-size: 12px; margin-top: 3px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .sess-right { text-align: right; font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; }

  .detail { padding: 16px 20px 40px; }
  .placeholder { height: 100%; display: grid; place-items: center; color: var(--faint); text-align: center; padding: 40px; }
  .placeholder .big { font-size: 34px; margin-bottom: 10px; opacity: .6; }
  .d-head { display: flex; align-items: flex-start; gap: 12px; margin-bottom: 14px; }
  .d-title { font-size: 16px; font-weight: 650; }
  .d-meta { display: flex; flex-wrap: wrap; gap: 6px 14px; color: var(--muted); font-size: 12.5px; margin-top: 6px; }
  .d-meta b { color: var(--text); font-weight: 550; font-variant-numeric: tabular-nums; }
  .d-head .right { margin-left: auto; display: flex; gap: 8px; align-items: center; }

  .term { background: var(--term); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px; font: 12.8px/1.65 var(--mono); }
  .blk { margin: 0 0 14px; }
  .blk:last-child { margin-bottom: 0; }
  details > summary { cursor: pointer; list-style: none; user-select: none; }
  details > summary::-webkit-details-marker { display: none; }
  .fold > summary { color: var(--muted); }
  .fold > summary:hover { color: var(--text); }
  .fold > summary .hint { color: var(--faint); margin-left: 8px; }
  .fold[open] > summary .caret { transform: rotate(90deg); }
  .caret { display: inline-block; transition: transform .15s; color: var(--faint); margin-right: 4px; }
  pre { margin: 6px 0 0; white-space: pre-wrap; word-break: break-word; font: inherit; }
  .box { margin-top: 6px; padding: 10px 12px; border-left: 2px solid var(--border-2); background: var(--panel-2); border-radius: 0 8px 8px 0; max-height: 460px; overflow: auto; color: var(--muted); }
  .ai-head { color: var(--faint); font-size: 12px; display: flex; flex-wrap: wrap; gap: 4px 12px; }
  .ai-head .m { color: var(--violet); font-weight: 600; }
  .ai-text { margin-top: 4px; white-space: pre-wrap; word-break: break-word; color: var(--text); }
  .think { margin-top: 4px; color: var(--faint); font-style: italic; }
  .call { margin-top: 8px; }
  .call-line { display: flex; gap: 8px; align-items: baseline; }
  .call-line .bullet { color: var(--ok); }
  .call-line.err .bullet { color: var(--bad); }
  .call-line .name { font-weight: 700; color: var(--text); }
  .call-line .args { color: var(--cyan); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; flex: 1; }
  .call-line .dur { color: var(--faint); font-size: 11.5px; white-space: nowrap; }
  .res { margin: 2px 0 0 18px; color: var(--muted); display: grid; grid-template-columns: 18px minmax(0, 1fr); }
  .res .elbow { color: var(--faint); }
  .res.err { color: var(--bad); }
  .res pre { margin: 0; }
  .res .more { grid-column: 2; }
  .res .more > summary, .args-more > summary { color: var(--accent); font-size: 12px; margin-top: 2px; }
  .args-more { margin: 2px 0 0 36px; }
  .pending { color: var(--faint); }
  .errline { color: var(--bad); margin-top: 4px; white-space: pre-wrap; }
  .end { border-top: 1px dashed var(--border-2); padding-top: 10px; color: var(--muted); }

  @media (max-width: 1180px) {
    .layout { grid-template-columns: 1fr; height: auto; }
    .col { border-right: 0; border-bottom: 1px solid var(--border); max-height: none; overflow: visible; }
  }
</style>
</head>
<body>
<header class="top">
  <div class="brand"><div class="logo">◆</div>上线助手 <small>运行状态</small></div>
  <div class="stats">
    <span class="stat">分析队列 <b id="q-analysis">-</b></span>
    <span class="stat">上线队列 <b id="q-release">-</b></span>
    <span class="live"><span class="dot" id="live-dot"></span><span id="live-text">连接中</span></span>
    <span id="updated"></span>
  </div>
</header>
<main class="layout">
  <section class="col">
    <div class="col-head"><h2>上线</h2></div>
    <div class="pad" id="overview"></div>
    <div class="col-head"><h2>实时动态</h2></div>
    <div class="pad feed" id="feed"><div class="empty">等待事件…</div></div>
  </section>
  <section class="col">
    <div class="col-head"><h2 id="sessions-title">会话记录</h2><span class="spacer"></span><button class="chip-btn" id="clear-filter" hidden>清除筛选</button></div>
    <div class="filters">
      <select id="f-project"><option value="">全部仓库</option></select>
      <input id="f-iid" inputmode="numeric" placeholder="MR 号">
      <select id="f-stage"><option value="">全部阶段</option></select>
    </div>
    <div class="pad" id="sessions"></div>
  </section>
  <section class="col" id="detail-col">
    <div class="placeholder" id="placeholder"><div><div class="big">◆</div>选择一个会话,查看 agent 每一轮的模型输出、工具调用和结果</div></div>
    <div class="detail" id="detail" hidden></div>
  </section>
</main>
<script>
const STATUS = { pending_confirm: ["待确认", "c-warn"], pending_approval: ["待审批", "c-warn"], queued: ["排队上线", "c-run"], merging: ["合并中", "c-run"],
  deploying: ["上线中", "c-run"], observing: ["观察中", "c-run"], deferred: ["已推迟", "c-warn"], done: ["已上线", "c-ok"], failed: ["上线失败", "c-bad"],
  blocked: ["已拦截", "c-bad"], rejected: ["已驳回", "c-mute"], running: ["运行中", "c-run"], succeeded: ["完成", "c-ok"], cancelling: ["取消中", "c-warn"],
  cancelled: ["已取消", "c-bad"], interrupted: ["已中断", "c-bad"], denied: ["被拒绝", "c-bad"] };
const STAGE = { analyze: "分析", "pre-merge": "合并前", "pre-deploy": "点 job 前", observe: "观察", retro: "复盘" };
const state = { filter: { project: "", iid: "", stage: "" }, offset: 0, session: null, detailTimer: null, projects: [] };

const el = (tag, props = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "text") node.textContent = value;
    else if (key === "class") node.className = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children.flat()) if (child !== null && child !== undefined && child !== false) node.append(child);
  return node;
};
const pill = (status, label) => { const [text, cls] = STATUS[status] || [status, "c-mute"]; return el("span", { class: "pill " + cls, text: label || text }); };
const short = (project) => project.split("/").pop();
const pad = (n) => String(n).padStart(2, "0");
const clock = (value) => { if (!value) return ""; const d = new Date(value); return pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds()); };
const when = (value) => {
  if (!value) return "";
  const d = new Date(value), today = new Date();
  const hm = pad(d.getHours()) + ":" + pad(d.getMinutes());
  return d.toDateString() === today.toDateString() ? hm : pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + hm;
};
const dur = (ms) => { if (ms === undefined || ms === null || ms < 0) return ""; const s = ms / 1000; if (s < 60) return s.toFixed(s < 10 ? 1 : 0) + "s"; const m = Math.floor(s / 60); return m + "m" + pad(Math.round(s % 60)) + "s"; };
const tokens = (n) => n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1) + "k" : String(n);
const get = async (path) => { const res = await fetch(path, { cache: "no-store" }); if (!res.ok) throw new Error(path + " " + res.status); return res.json(); };
const debounce = (fn, ms) => { let timer; return () => { clearTimeout(timer); timer = setTimeout(fn, ms); }; };

function setHash() {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(state.filter)) if (value) params.set(key, value);
  if (state.session) params.set("s", state.session);
  const text = params.toString();
  history.replaceState(null, "", text ? "#" + text : location.pathname);
}
function readHash() {
  const params = new URLSearchParams(location.hash.slice(1));
  for (const key of Object.keys(state.filter)) state.filter[key] = params.get(key) || "";
  if (params.get("s")) state.session = params.get("s");
}
function syncFilterInputs() {
  const select = document.getElementById("f-project");
  const known = new Set([...select.options].map((option) => option.value));
  for (const project of state.projects) if (!known.has(project)) select.append(el("option", { value: project, text: short(project) }));
  select.value = state.filter.project;
  document.getElementById("f-iid").value = state.filter.iid;
  document.getElementById("f-stage").value = state.filter.stage;
  document.getElementById("clear-filter").hidden = !(state.filter.project || state.filter.iid || state.filter.stage);
}

// ---------- 左栏:各仓库上线 ----------
async function loadOverview() {
  try {
    const data = await get("/api/overview");
    state.projects = data.projects.map(({ project }) => project);
    syncFilterInputs();
    document.getElementById("q-analysis").textContent = data.queue.analysis ?? "-";
    document.getElementById("q-release").textContent = data.queue.release ?? "-";
    document.getElementById("updated").textContent = "更新于 " + clock(data.at);
    document.getElementById("overview").replaceChildren(...data.projects.map(({ project, releases }) => el("div", { class: "proj" },
      el("div", { class: "proj-name" }, short(project), el("small", { text: project })),
      releases.length === 0 ? el("div", { class: "empty", text: "没有进行中或待处理的 MR" }) : null,
      releases.map((mr) => {
        const selected = state.filter.project === project && state.filter.iid === String(mr.iid);
        const tags = [
          mr.jobs && mr.jobs.length ? el("span", { class: "tag", text: mr.jobs.map((job) => job.replace(/^(fc-)?deploy-submit-/, "")).join(" → ") }) : null,
          mr.wait ? el("span", { class: "tag", text: "⏳ " + mr.wait.reason + " · 最晚 " + when(mr.wait.deadline) }) : null,
          !mr.wait && mr.status === "deferred" && mr.deferUntil ? el("span", { class: "tag", text: "⏸ 推迟到 " + when(mr.deferUntil) }) : null,
          mr.batch && mr.batch.length > 1 ? el("span", { class: "tag", text: "同批 " + mr.batch.map((iid) => "!" + iid).join(" ") }) : null,
          ...(mr.rollout || []).map((item) => el("span", { class: "tag", text: "🔁 " + when(item.at) + " 删 " + item.pod })),
        ].filter(Boolean);
        return el("div", { class: "mr" + (selected ? " sel" : ""), onclick: () => selectMr(project, mr.iid) },
          el("div", { class: "mr-title" }, pill(mr.status),
            el("a", { href: mr.webUrl, target: "_blank", rel: "noopener", text: "!" + mr.iid, onclick: (event) => event.stopPropagation() }),
            el("span", { class: "t", text: mr.title, title: mr.title })),
          el("div", { class: "mr-meta", text: mr.author }),
          mr.result ? el("div", { class: "mr-result", text: mr.result.replace(/^\\S+\\s+\\d{2}-\\d{2} \\d{2}:\\d{2} · /, ""), title: mr.result }) : null,
          tags.length ? el("div", { class: "tags" }, tags) : null);
      }))));
  } catch (error) {
    document.getElementById("updated").textContent = "概览读取失败";
  }
}

// ---------- 中栏:会话列表 ----------
function selectMr(project, iid) {
  const same = state.filter.project === project && state.filter.iid === String(iid);
  state.filter = { project: same ? "" : project, iid: same ? "" : String(iid), stage: state.filter.stage };
  applyFilter();
  loadOverview();
}
function applyFilter() {
  setHash();
  syncFilterInputs();
  loadSessions(true);
}
const dayLabel = (value) => {
  const d = new Date(value), today = new Date();
  const days = Math.round((new Date(today.toDateString()) - new Date(d.toDateString())) / 86400000);
  const week = "日一二三四五六"[d.getDay()];
  if (days === 0) return "今天";
  if (days === 1) return "昨天";
  return pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " 周" + week;
};
function sessionRow(item) {
  const [label, cls] = STATUS[item.status] || [item.status, "c-mute"];
  const running = item.status === "running" || item.status === "queued";
  return el("div", { class: "sess" + (state.session === item.sessionId ? " sel" : ""), "data-id": item.sessionId, onclick: () => selectSession(item.sessionId) },
    el("span", { class: "bar " + cls }),
    el("div", { class: "sess-main" },
      el("div", { class: "sess-top" }, el("span", { class: "stage", text: STAGE[item.stage] || item.stage }),
        el("span", { class: "sess-mr", text: short(item.project) + " !" + item.iid }),
        running ? el("span", { class: "dot pulse" }) : null),
      el("div", { class: "sess-sub " + (item.failure ? "c-bad" : ""), text: item.failure ? label + " · " + item.failure : label + " · " + item.steps + " 次工具调用", title: item.failure || "" })),
    el("div", { class: "sess-right" }, el("div", { text: when(item.startedAt) }),
      el("div", { text: item.endedAt ? dur(item.endedAt - Date.parse(item.startedAt)) : "进行中" })));
}
async function loadSessions(reset) {
  // 实时刷新只重载已经展开的范围,不把翻到的历史收回去
  const offset = reset ? 0 : state.offset;
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(state.filter)) if (value) query.set(key, value);
  const title = [state.filter.project ? short(state.filter.project) : "", state.filter.iid ? "!" + state.filter.iid : "", STAGE[state.filter.stage] || ""].filter(Boolean).join(" ");
  document.getElementById("sessions-title").textContent = title ? title + " 的会话" : "会话记录";
  const root = document.getElementById("sessions");
  try {
    const pages = [];
    let hasMore = false;
    for (let at = 0; at <= offset; at += 50) {
      query.set("offset", String(at));
      const data = await get("/api/sessions?" + query.toString());
      pages.push(...data.sessions);
      hasMore = data.hasMore;
      if (!data.hasMore) break;
    }
    state.offset = Math.max(0, pages.length - 50);
    if (pages.length === 0) { root.replaceChildren(el("div", { class: "empty", text: title ? "没有符合条件的会话(会话保留 30 天)" : "还没有 agent 会话" })); return; }
    const nodes = [];
    let day = "";
    for (const item of pages) {
      const label = dayLabel(item.startedAt);
      if (label !== day) { day = label; nodes.push(el("div", { class: "day", text: label })); }
      nodes.push(sessionRow(item));
    }
    if (hasMore) nodes.push(el("button", { class: "more-btn", text: "加载更早的会话", onclick: () => { state.offset = pages.length; loadSessions(false); } }));
    else nodes.push(el("div", { class: "empty", text: "以上是 30 天内的全部会话" }));
    root.replaceChildren(...nodes);
  } catch (error) {
    root.replaceChildren(el("div", { class: "empty", text: "会话读取失败" }));
  }
}

// ---------- 右栏:TUI 式会话详情 ----------
function selectSession(sessionId) {
  state.session = sessionId;
  setHash();
  document.querySelectorAll(".sess").forEach((node) => node.classList.toggle("sel", node.dataset.id === sessionId));
  loadDetail(true);
}
// 括号里已经是完整参数的工具,不再给「查看完整参数」
const FULL_IN_SUMMARY = new Set(["bash", "read", "release_ack_get", "release_defer", "release_defer_until", "release_merge", "release_play_jobs", "release_block", "release_fail"]);
function summarizeArgs(name, args) {
  const a = args && typeof args === "object" ? args : {};
  if (name === "bash" && a.command) return String(a.command).replace(/\\s+/g, " ").trim();
  if ((name === "read" || name === "write" || name === "edit") && a.path) return String(a.path);
  if (name === "release_ack_get") return [a.namespace, a.resource, a.name].filter(Boolean).join("/");
  if (name === "release_wait_until") return a.reason || a.command || "";
  if (name === "release_defer") return (a.minutes ?? "") + " 分钟 · " + (a.reason || "");
  if (name === "release_defer_until") return (a.at || "") + " · " + (a.reason || "");
  const text = JSON.stringify(a);
  return text === "{}" ? "" : text;
}
function resultBlock(result, isError) {
  const lines = (result.result || "(无输出)").replace(/\\n+$/, "").split("\\n");
  const head = lines.slice(0, 4).join("\\n");
  const rest = lines.slice(4);
  return el("div", { class: "res" + (isError ? " err" : "") },
    el("span", { class: "elbow", text: "⎿" }), el("pre", { text: head }),
    rest.length ? el("details", { class: "more" }, el("summary", { text: "展开另外 " + rest.length + " 行" + (result.truncated ? "(已截断到 4000 字)" : "") }),
      el("div", { class: "box" }, el("pre", { text: rest.join("\\n") }))) : null);
}
async function loadDetail(scrollTop) {
  clearTimeout(state.detailTimer);
  if (!state.session) return;
  let data;
  try { data = await get("/api/sessions/" + encodeURIComponent(state.session)); }
  catch (error) { document.getElementById("detail").replaceChildren(el("div", { class: "empty", text: "会话读取失败:" + error.message })); return; }
  document.getElementById("placeholder").hidden = true;
  const root = document.getElementById("detail");
  root.hidden = false;
  const { meta, transcript, requests } = data;
  const last = requests.at(-1) || {};
  const running = last.status === "running" || last.status === "queued" || last.status === "cancelling";
  const results = new Map(transcript.filter((entry) => entry.kind === "tool").map((entry) => [entry.toolCallId, entry]));
  const assistants = transcript.filter((entry) => entry.kind === "assistant");
  const total = assistants.reduce((sum, entry) => ({ input: sum.input + entry.usage.input, output: sum.output + entry.usage.output }), { input: 0, output: 0 });
  const model = assistants.find((entry) => entry.model)?.model || "";
  const calls = assistants.reduce((sum, entry) => sum + entry.toolCalls.length, 0);

  const blocks = [el("details", { class: "blk fold" }, el("summary", {}, el("span", { class: "caret", text: "▸" }), "⚙ 系统提示",
    el("span", { class: "hint", text: data.systemPrompt.length + " 字" })), el("div", { class: "box" }, el("pre", { text: data.systemPrompt })))];
  for (const entry of transcript) {
    if (entry.kind === "prompt") {
      blocks.push(el("details", { class: "blk fold" }, el("summary", {}, el("span", { class: "caret", text: "▸" }), "› 阶段提示",
        el("span", { class: "hint", text: clock(entry.at) + " · " + entry.text.length + " 字 · MR 描述原文不展示" })), el("div", { class: "box" }, el("pre", { text: entry.text }))));
    } else if (entry.kind === "assistant") {
      const head = el("div", { class: "ai-head" }, el("span", { class: "m", text: "◆ " + (entry.model || "模型") }),
        el("span", { text: "↑" + tokens(entry.usage.input) + " ↓" + tokens(entry.usage.output) + (entry.usage.cacheRead ? " · 缓存 " + tokens(entry.usage.cacheRead) : "") }),
        el("span", { text: clock(entry.at) }), entry.stopReason && entry.stopReason !== "toolUse" && entry.stopReason !== "stop" ? el("span", { text: entry.stopReason }) : null);
      blocks.push(el("div", { class: "blk" }, head,
        entry.thinking ? el("details", { class: "fold think" }, el("summary", { text: "∴ 推理过程" }), el("pre", { text: entry.thinking })) : null,
        entry.text ? el("div", { class: "ai-text", text: entry.text }) : null,
        entry.error ? el("div", { class: "errline", text: "✖ " + entry.error }) : null,
        entry.toolCalls.map((call) => {
          const result = results.get(call.id);
          const ms = data.toolDurations[call.id];
          const summary = summarizeArgs(call.name, call.args);
          const full = JSON.stringify(call.args, null, 2);
          return el("div", { class: "call" },
            el("div", { class: "call-line" + (result && result.isError ? " err" : "") }, el("span", { class: "bullet", text: "⏺" }),
              el("span", { class: "name", text: call.name }), el("span", { class: "args", text: summary ? "(" + summary + ")" : "", title: summary }),
              el("span", { class: "dur", text: ms !== undefined ? dur(ms) : "" })),
            FULL_IN_SUMMARY.has(call.name) ? null : el("details", { class: "args-more" }, el("summary", { text: "查看完整参数" }), el("div", { class: "box" }, el("pre", { text: full }))),
            result ? resultBlock(result, result.isError) : el("div", { class: "res pending" }, el("span", { class: "elbow", text: "⎿" }), el("span", { text: "执行中…" })));
        })));
    } else if (entry.kind === "other") {
      blocks.push(el("div", { class: "blk" }, el("div", { class: "ai-head", text: "· " + entry.role + " " + clock(entry.at) }), el("pre", { text: entry.text })));
    }
  }
  const [label] = STATUS[last.status] || [last.status || ""];
  blocks.push(el("div", { class: "blk end" }, running
    ? el("span", {}, el("span", { class: "dot pulse" }), " 运行中…")
    : el("span", { text: (last.status === "succeeded" ? "✔ " : "✖ ") + "会话" + label + (last.endedAt && last.startedAt ? " · 用时 " + dur(last.endedAt - last.startedAt) : "") + (last.failure ? " · " + last.failure : "") })));

  root.replaceChildren(
    el("div", { class: "d-head" },
      el("div", {}, el("div", { class: "d-title", text: short(meta.project) + " !" + meta.iid + " · " + (STAGE[meta.stage] || meta.stage) }),
        el("div", { class: "d-meta" },
          el("span", {}, "开始 ", el("b", { text: when(meta.startedAt) })),
          last.endedAt && last.startedAt ? el("span", {}, "用时 ", el("b", { text: dur(last.endedAt - last.startedAt) })) : null,
          model ? el("span", {}, "模型 ", el("b", { text: model })) : null,
          el("span", {}, "模型轮次 ", el("b", { text: String(assistants.length) })),
          el("span", {}, "工具调用 ", el("b", { text: String(calls) })),
          el("span", {}, "tokens ", el("b", { text: "↑" + tokens(total.input) + " ↓" + tokens(total.output) })))),
      el("div", { class: "right" }, pill(last.status || "queued"))),
    el("div", { class: "term" }, blocks));
  if (scrollTop) document.getElementById("detail-col").scrollTop = 0;
  if (running) state.detailTimer = setTimeout(() => loadDetail(false), 4000);
}

// ---------- 实时动态 ----------
const refreshOverview = debounce(loadOverview, 800);
const refreshSessions = debounce(() => loadSessions(false), 1200);
const refreshDetail = debounce(() => loadDetail(false), 600);
function feedLine(item) {
  if (item.kind === "panel") return [STATUS[item.status]?.[1] || "c-mute", short(item.project) + " !" + item.iid + " " + (STATUS[item.status]?.[0] || item.status) + " · " + item.result.replace(/^\\S+\\s+\\d{2}-\\d{2} \\d{2}:\\d{2} · /, "")];
  const { session, event } = item;
  const head = short(session.project) + " !" + session.iid + " " + (STAGE[session.stage] || session.stage) + " ";
  if (event.type === "started") return ["c-run", head + "开始"];
  if (event.type === "tool_started") return ["c-run", head + "⏺ " + event.toolName + (event.target ? " " + event.target : "")];
  if (event.type === "tool_result") return [event.isError ? "c-bad" : "c-ok", head + "⎿ " + event.toolName + " " + (event.text[0] || "").replace(/\\s+/g, " ").slice(0, 100)];
  if (event.type === "terminal") return [event.status === "succeeded" ? "c-ok" : "c-bad", head + "结束 · " + (STATUS[event.status]?.[0] || event.status) + (event.failure ? " · " + event.failure.message : "")];
  return null;
}
function connectFeed() {
  const feed = document.getElementById("feed");
  const dot = document.getElementById("live-dot");
  const text = document.getElementById("live-text");
  const source = new EventSource("/api/stream");
  source.onopen = () => { dot.className = "dot on"; text.textContent = "实时"; };
  source.onerror = () => { dot.className = "dot off"; text.textContent = "重连中"; };
  source.onmessage = (message) => {
    const item = JSON.parse(message.data);
    const line = feedLine(item);
    if (!line) return;
    if (feed.firstElementChild && feed.firstElementChild.classList.contains("empty")) feed.replaceChildren();
    feed.prepend(el("div", { class: "feed-row" }, el("time", { text: clock(item.at) }), el("span", { class: "msg " + line[0], text: line[1], title: line[1] })));
    while (feed.childElementCount > 200) feed.lastElementChild.remove();
    if (item.kind === "panel") refreshOverview();
    else {
      refreshSessions();
      if (item.session.sessionId === state.session) refreshDetail();
    }
  };
}

for (const [key, value] of Object.entries(STAGE)) document.getElementById("f-stage").append(el("option", { value: key, text: value }));
document.getElementById("f-project").addEventListener("change", (event) => { state.filter.project = event.target.value; if (!state.filter.project) state.filter.iid = ""; applyFilter(); loadOverview(); });
document.getElementById("f-stage").addEventListener("change", (event) => { state.filter.stage = event.target.value; applyFilter(); });
document.getElementById("f-iid").addEventListener("input", debounce(() => {
  const value = document.getElementById("f-iid").value.replace(/D/g, "");
  if (value === state.filter.iid) return;
  state.filter.iid = value;
  applyFilter();
  loadOverview();
}, 400));
document.getElementById("clear-filter").addEventListener("click", () => { state.filter = { project: "", iid: "", stage: "" }; applyFilter(); loadOverview(); });
readHash();
syncFilterInputs();
loadOverview();
loadSessions(true);
if (state.session) loadDetail(true);
connectFeed();
setInterval(loadOverview, 30000);
</script>
</body>
</html>
`;
