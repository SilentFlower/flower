/**
 * 运行状态网页的单页 HTML
 *
 * 原生 JS,不依赖构建;所有来自服务的文本都用 textContent 写入,不拼 innerHTML。
 */

export const STATUS_PAGE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>上线助手运行状态</title>
<style>
  :root { color-scheme: light dark; --muted: #888; --line: #8884; --ok: #1e8e3e; --warn: #b26a00; --bad: #c5221f; --run: #1a73e8; }
  body { font: 14px/1.5 -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; margin: 0; padding: 16px 20px; }
  h1 { font-size: 18px; margin: 0 0 4px; }
  h2 { font-size: 15px; margin: 20px 0 8px; }
  .muted { color: var(--muted); }
  .grid { display: grid; grid-template-columns: minmax(380px, 1fr) minmax(380px, 1fr); gap: 16px; }
  .card { border: 1px solid var(--line); border-radius: 8px; padding: 10px 12px; margin-bottom: 10px; }
  .mr { border-top: 1px solid var(--line); padding: 8px 0; }
  .mr:first-of-type { border-top: 0; }
  .badge { display: inline-block; padding: 0 6px; border-radius: 4px; font-size: 12px; border: 1px solid currentColor; margin-right: 6px; }
  .s-done, .s-succeeded { color: var(--ok); } .s-failed, .s-blocked, .s-rejected, .s-cancelled, .s-interrupted { color: var(--bad); }
  .s-deferred, .s-pending_confirm, .s-pending_approval { color: var(--warn); } .s-running, .s-queued, .s-merging, .s-deploying, .s-observing { color: var(--run); }
  button.link { background: none; border: 0; color: var(--run); cursor: pointer; padding: 0; font: inherit; }
  table { width: 100%; border-collapse: collapse; }
  td, th { text-align: left; padding: 4px 6px; border-bottom: 1px solid var(--line); vertical-align: top; }
  tr.pick { cursor: pointer; } tr.pick:hover { background: #8881; }
  pre { white-space: pre-wrap; word-break: break-all; margin: 4px 0; font-size: 12px; }
  details summary { cursor: pointer; }
  #feed div { padding: 2px 0; border-bottom: 1px dashed var(--line); font-size: 13px; }
</style>
</head>
<body>
<h1>上线助手运行状态</h1>
<div class="muted" id="updated"></div>
<div class="grid">
  <div>
    <h2>各仓库上线</h2>
    <div id="overview"></div>
    <h2>实时动态</h2>
    <div id="feed" class="card"></div>
  </div>
  <div>
    <h2 id="sessions-title">最近的 agent 会话</h2>
    <div class="card"><table><thead><tr><th>开始</th><th>MR</th><th>阶段</th><th>状态</th><th>工具</th></tr></thead><tbody id="sessions"></tbody></table></div>
    <h2 id="detail-title">会话详情</h2>
    <div id="detail" class="card muted">点上面的会话查看 agent 每一步调用了什么工具、得到了什么结果。</div>
  </div>
</div>
<script>
const STATUS = { pending_confirm: "待确认", pending_approval: "待审批", queued: "排队上线", merging: "合并中", deploying: "上线中",
  observing: "观察中", deferred: "已推迟", done: "已上线", failed: "上线失败", blocked: "已拦截", rejected: "已驳回",
  running: "运行中", succeeded: "完成", cancelling: "取消中", cancelled: "已取消", interrupted: "已中断", denied: "被拒绝" };
const STAGE = { analyze: "分析", "pre-merge": "合并前", "pre-deploy": "点 job 前", observe: "观察", retro: "复盘" };
const el = (tag, props = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "text") node.textContent = value; else if (key.startsWith("on")) node.addEventListener(key.slice(2), value); else node.setAttribute(key, value);
  }
  for (const child of children) if (child) node.append(child);
  return node;
};
const time = (value) => value ? new Date(value).toLocaleString("zh-CN", { hour12: false, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "";
const badge = (status) => el("span", { class: "badge s-" + status, text: STATUS[status] || status });
const short = (project) => project.split("/").pop();
const get = async (path) => { const res = await fetch(path); if (!res.ok) throw new Error(path + " " + res.status); return res.json(); };

async function loadOverview() {
  try {
    const data = await get("/ui/api/overview");
    const root = document.getElementById("overview");
    root.replaceChildren(...data.projects.map(({ project, releases }) => el("div", { class: "card" },
      el("strong", { text: short(project) }), el("span", { class: "muted", text: "  " + project }),
      releases.length === 0 ? el("div", { class: "muted", text: "没有带上线面板的 MR" }) : null,
      ...releases.map((mr) => el("div", { class: "mr" },
        el("div", {}, badge(mr.status), el("a", { href: mr.webUrl, target: "_blank", text: "!" + mr.iid + " " + mr.title }),
          el("span", { class: "muted", text: "  " + mr.author + "  " }),
          el("button", { class: "link", text: "会话", onclick: () => loadSessions(project, mr.iid) })),
        mr.result ? el("div", { class: "muted", text: mr.result }) : null,
        mr.jobs.length ? el("div", { class: "muted", text: "job:" + mr.jobs.join(" → ") }) : null,
        mr.wait ? el("div", { text: "⏳ 等待:" + mr.wait.reason + "(最晚 " + time(mr.wait.deadline) + ")" }) : null,
        !mr.wait && mr.status === "deferred" && mr.deferUntil ? el("div", { text: "⏸️ 推迟到 " + time(mr.deferUntil) }) : null,
        mr.batch && mr.batch.length > 1 ? el("div", { class: "muted", text: "同批:" + mr.batch.map((iid) => "!" + iid).join("、") }) : null,
        ...(mr.rollout || []).map((item) => el("div", { text: "🔁 " + time(item.at) + " 新 Pod " + item.pending + " 一直 Pending,已删除旧 Pod " + item.pod }))
      )))));
    document.getElementById("updated").textContent = "更新于 " + time(data.at) + " · 队列 " + JSON.stringify(data.queue);
  } catch (error) {
    document.getElementById("updated").textContent = "概览读取失败:" + error.message;
  }
}

async function loadSessions(project, iid) {
  const query = project ? "?project=" + encodeURIComponent(project) + "&iid=" + iid : "";
  document.getElementById("sessions-title").textContent = project ? short(project) + " !" + iid + " 的 agent 会话" : "最近的 agent 会话";
  const data = await get("/ui/api/sessions" + query);
  document.getElementById("sessions").replaceChildren(...data.sessions.map((item) =>
    el("tr", { class: "pick", onclick: () => loadDetail(item.sessionId) },
      el("td", { text: time(item.startedAt) }), el("td", { text: short(item.project) + " !" + item.iid }),
      el("td", { text: STAGE[item.stage] || item.stage }), el("td", {}, badge(item.status), item.failure ? el("span", { class: "muted", text: item.failure }) : null),
      el("td", { text: String(item.steps) }))));
}

async function loadDetail(sessionId) {
  const data = await get("/ui/api/sessions/" + encodeURIComponent(sessionId));
  const { meta } = data;
  document.getElementById("detail-title").textContent = short(meta.project) + " !" + meta.iid + " · " + (STAGE[meta.stage] || meta.stage) + " · " + time(meta.startedAt);
  const root = document.getElementById("detail");
  root.classList.remove("muted");
  root.replaceChildren(...data.requests.map((request) => el("div", {},
    el("div", {}, badge(request.status), el("span", { class: "muted", text: time(request.startedAt) + " → " + time(request.endedAt) }),
      request.failure ? el("div", { class: "s-failed", text: request.failure }) : null),
    el("table", {}, el("tbody", {}, ...request.steps.map((step) => el("tr", {},
      el("td", { text: time(step.startedAt) }),
      el("td", { text: (step.isError ? "❌ " : "") + step.toolName }),
      el("td", {}, step.target ? el("div", { text: step.target }) : null,
        step.result ? el("details", {}, el("summary", { class: "muted", text: "结果摘要" }), el("pre", { text: step.result })) : null),
      el("td", { class: "muted", text: step.endedAt ? ((step.endedAt - step.startedAt) / 1000).toFixed(1) + "s" : "…" }))))),
    request.conclusion ? el("details", { open: "" }, el("summary", { text: "agent 结论" }), el("pre", { text: request.conclusion })) : null)));
}

function connectFeed() {
  const feed = document.getElementById("feed");
  const source = new EventSource("/ui/api/stream");
  source.onmessage = (message) => {
    const item = JSON.parse(message.data);
    let text;
    if (item.kind === "panel") text = "面板 " + short(item.project) + " !" + item.iid + " [" + (STATUS[item.status] || item.status) + "] " + item.result;
    else {
      const { session, event } = item;
      const head = short(session.project) + " !" + session.iid + " " + (STAGE[session.stage] || session.stage) + " ";
      if (event.type === "tool_started") text = head + "▶ " + event.toolName + (event.target ? " " + event.target : "");
      else if (event.type === "tool_result") text = head + (event.isError ? "✖ " : "✔ ") + event.toolName + " " + (event.text[0] || "").slice(0, 120);
      else if (event.type === "terminal") text = head + "会话结束 " + (STATUS[event.status] || event.status) + (event.failure ? ":" + event.failure.message : "");
      else if (event.type === "started") text = head + "会话开始";
      else return;
    }
    feed.prepend(el("div", {}, el("span", { class: "muted", text: time(item.at) + " " }), document.createTextNode(text)));
    while (feed.childElementCount > 200) feed.lastElementChild.remove();
    if (item.kind === "panel") loadOverview();
  };
}

loadOverview();
loadSessions();
connectFeed();
setInterval(loadOverview, 30000);
</script>
</body>
</html>
`;
