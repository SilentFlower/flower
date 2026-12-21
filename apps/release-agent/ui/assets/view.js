/* 值班台的数据访问、时间口径、调用关联和代码着色逻辑。 */
// biome-ignore lint/correctness/noUnusedVariables: 页面脚本之间共享的全局对象,由后加载的脚本使用
const view = (() => {
	const { projects, releases, sessions } = demo;

	/**
	 * 在当前文档中获取首个匹配元素。
	 * @param {string} selector 选择器
	 * @return {Element|null} 对应元素
	 */
	const $ = (selector) => document.querySelector(selector);
	const main = $("#main");
	const dialog = $("#dialog");
	const i = icon;
	// 刷新时数组原地替换,按需重新筛选
	const work = () => releases.filter((r) => r.active);

	/**
	 * 判断任务是否需要人工介入。
	 * @param {object} r 上线单
	 * @return {boolean} 是否需人工介入
	 */
	const needsHelp = (r) => ["blocked", "failed", "pending_approval", "pending_confirm"].includes(r.status);

	/**
	 * 严格校验会话是否归属指定上线单：
	 * - 独立合批会话(`stage === "batch"`)按 `(projectPath, batchId, mrIid)` 完整三元组校验，供批内全部成员查看与追查证据；
	 * - 普通单 MR 会话严格按 `(projectPath, mrIid)` 隔离，绝不跨 MR 串出其它成员的个人对话会话。
	 * @param {object} s 会话记录
	 * @param {object} r 上线单
	 * @return {boolean} 是否归属该上线单
	 */
	const belongsToRelease = (s, r) => {
		if (!s || !r) return false;
		if (s.stage === "batch") {
			if (s.path !== r.path) return false;
			if (!Array.isArray(s.batchIids) || !s.batchIids.includes(r.iid)) return false;
			if (r.batchId && s.batchId && s.batchId !== r.batchId) return false;
			return true;
		}
		return s.path === r.path && s.iid === r.iid;
	};

	/**
	 * 按上线单匹配该 MR 的所有阶段(含所属多 MR 合批独立会话,严格隔离其它 MR 私有会话)。
	 * @param {object} r 上线单
	 * @return {object[]} 按开始时间倒序排列的会话
	 */
	const allFor = (r) => sessions.filter((s) => belongsToRelease(s, r));

	/**
	 * 按仓库与 MR 编号找到上线单。
	 * @param {string} key 唯一标识
	 * @return {object|undefined} 匹配的上线单
	 */
	const getRelease = (key) => releases.find((r) => r.key === key);

	/**
	 * 根据会话编号定位详情。
	 * @param {string} sid 会话编号
	 * @return {object|undefined} 匹配的会话
	 */
	const getSession = (sid) => sessions.find((s) => s.sessionId === sid);
	const stageIcons = {
		release: "robot",
		batch: "merge",
		analyze: "sprite",
		"pre-merge": "merge",
		"pre-deploy": "verify",
		observe: "pulse",
		retro: "history",
		"spec-tidy": "file",
		chat: "chat",
		code_inspector: "code",
		ops_inspector: "server",
		log_analyst: "terminal",
	};
	const stageIcon = new Proxy(stageIcons, { get: (map, name) => map[name] || "robot" });
	const stageLabel = (name) => demo.stages[name] || demo.subagentRoles?.[name] || String(name || "");
	const toolIcons = {
		read: "file",
		write: "file",
		edit: "file",
		bash: "terminal",
		subagent: "robot",
		release_ack_get: "server",
		release_secret_check: "lock",
		release_block: "block",
		release_clear_block: "done",
		release_fail: "fail",
		release_merge: "merge",
		release_reorder_jobs: "list",
		release_play_jobs: "play",
		release_wait_until: "clock",
		release_wait_mr: "clock",
		release_set_deps: "merge",
		release_defer: "clock",
		release_defer_until: "clock",
		release_report_analysis: "list",
		release_report_result: "send",
		release_find_spec: "list",
		release_read_spec: "file",
		release_lint_specs: "list",
		release_update_spec: "file",
		release_archive_spec: "history",
		release_reply: "chat",
		release_recheck: "history",
		release_resume: "play",
		release_retry_deploy: "play",
		release_resolve_failed: "done",
	};
	const toolTitles = {
		read: "读取文件",
		write: "写入文件",
		edit: "修改文件",
		bash: "执行命令",
		subagent: "派发只读子代理",
		release_ack_get: "查询集群",
		release_secret_check: "校验密钥",
		release_block: "拦截上线",
		release_clear_block: "豁免非硬拦截",
		release_fail: "终止上线",
		release_merge: "合并变更",
		release_reorder_jobs: "调整发布顺序",
		release_play_jobs: "执行上线任务",
		release_wait_until: "登记等待条件",
		release_wait_mr: "等待前置单",
		release_set_deps: "设置前置依赖",
		release_defer: "推迟",
		release_defer_until: "推迟到指定时间",
		release_report_analysis: "上报分析",
		release_report_result: "上报结果",
		release_find_spec: "检索上线经验",
		release_read_spec: "读取上线经验",
		release_lint_specs: "体检上线经验",
		release_update_spec: "更新上线经验",
		release_archive_spec: "归档过期经验",
		release_reply: "回复对话消息",
		release_recheck: "重新分析检查",
		release_resume: "恢复推迟上线",
		release_retry_deploy: "重试失败上线",
		release_resolve_failed: "标记已人工处理",
	};
	// 未登记的工具用通用图标和工具名,避免页面出现空白
	const toolIcon = new Proxy(toolIcons, { get: (map, name) => map[name] || "tool" });
	const toolTitle = new Proxy(toolTitles, { get: (map, name) => map[name] || String(name) });

	/**
	 * 为各仓库指定便于辨别的图标。
	 * @param {object} r 上线单
	 * @return {string} 图标名
	 */
	const repoIcon = (r) => (/sprite/.test(r.project) ? "sprite" : /doc/.test(r.project) ? "docs" : "platform");

	/**
	 * 渲染仓库标识。
	 * @param {object} r 上线单
	 * @param {number} size 图标边长
	 * @return {string} 标识图形
	 */
	const repoMark = (r, size = 16) => i(repoIcon(r), size, `repo-${repoIcon(r)}`);

	/**
	 * 将文本安全地写入页面片段。
	 * @param {unknown} text 待转义的文本
	 * @return {string} 转义结果
	 */
	const esc = (text) =>
		String(text ?? "").replace(
			/[&<>"']/g,
			(c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
		);
	const local = (t) => new Date(t + 8 * 3600000).toISOString();

	/**
	 * 将时间戳转换成统一的北京时刻。
	 * @param {number} t 毫秒时间戳
	 * @param {boolean} full 是否显示秒
	 * @return {string} 时刻
	 */
	const time = (t, full = false) => local(t).slice(11, full ? 19 : 16);

	/**
	 * 取得作为历史分组依据的日期。
	 * @param {number} t 毫秒时间戳
	 * @return {string} 年月日
	 */
	const date = (t) => local(t).slice(0, 10);

	/**
	 * 按中文习惯显示月日。
	 * @param {number} t 毫秒时间戳
	 * @return {string} 月日
	 */
	const shortDate = (t) => `${Number(date(t).slice(5, 7))}月${Number(date(t).slice(8))}日`;

	/**
	 * 取得样例时区的星期。
	 * @param {number} t 毫秒时间戳
	 * @return {string} 星期简称
	 */
	const weekday = (t) => `周${"日一二三四五六"[new Date(t + 8 * 3600000).getUTCDay()]}`;

	/**
	 * 显示当前状态的持续时间。
	 * @param {number} t 持续毫秒数
	 * @return {string} 用于扫读的时长
	 */
	const elapsed = (t) =>
		t >= 3600000
			? `${Math.floor(t / 3600000)} 小时 ${Math.floor((t % 3600000) / 60000)} 分钟`
			: t >= 60000
				? `${Math.floor(t / 60000)} 分钟`
				: `${Math.floor(t / 1000)} 秒`;

	/**
	 * 计算会话时长，运行中的会话以快照时刻为终点。
	 * @param {object} s 会话记录
	 * @return {string} 会话时长
	 */
	const duration = (s) => {
		const seconds = Math.max(0, Math.floor(((s.endedAt || demo.now) - s.startedAt) / 1000));
		return seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${String(seconds % 60).padStart(2, "0")} 秒`;
	};

	/**
	 * 在工具执行期间使用等待文案。
	 * @param {number|undefined} ms 工具执行毫秒数
	 * @return {string} 时长或运行状态
	 */
	const toolTime = (ms) => (ms === undefined ? "执行中" : ms < 1000 ? `${ms} ms` : `${+(ms / 1000).toFixed(2)} s`);
	const num = (t) => t.toLocaleString("en-US");
	let toastTimer;

	/**
	 * 按工具调用编号关联返回，避免并行工具返回顺序改变时错配。
	 * @param {object} s 会话记录
	 * @return {object[]} 带返回内容和序号的模型轮次
	 */
	function turns(s) {
		if (!s.transcript) return [];
		const replies = new Map(s.transcript.filter((x) => x.type === "tool").map((x) => [x.toolCallId, x]));
		let index = 0;
		return s.transcript
			.filter((x) => x.type === "assistant")
			.map((x, turn) => ({
				...x,
				turn,
				calls: x.toolCalls.map((call) => ({
					...call,
					index: index++,
					turn,
					reply: replies.get(call.id),
					ms: s.toolDurations[call.id],
				})),
			}));
	}

	/**
	 * 按模型发起顺序平铺工具调用。
	 * @param {object} s 会话记录
	 * @return {object[]} 工具调用列表
	 */
	const calls = (s) => (s.transcript ? turns(s).flatMap((x) => x.calls) : s.summaryCalls);

	/**
	 * 精确查找已登记的证据。缺少证据时优先展示真实报错，再回到会话入口。
	 * @param {object} r 上线单
	 * @return {object} 所属会话与可用的工具调用
	 */
	function evidenceFor(r) {
		const list = allFor(r);
		const logged = list.find((s) => s.sessionId === r.evidence?.sessionId);
		if (logged) {
			const tool = calls(logged).find((c) => c.id === r.evidence.toolCallId);
			return { session: logged, tool };
		}
		for (const session of list) {
			const tool = calls(session).find((c) => c.reply?.isError);
			if (tool) return { session, tool };
		}
		return { session: list[0] };
	}

	/**
	 * 生成只复制原始字段值的操作。
	 * @param {string} value 复制内容
	 * @param {string} name 无障碍说明
	 * @return {string} 复制按钮
	 */
	const copyButton = (value, name = "复制") =>
		`<button type="button" class="iconbtn copy" title="${name}" aria-label="${name}" data-copy="${esc(value)}">${i("copy", 15)}</button>`;
	/**
	 * 自适应选单宽度，同时用原生选择框承接键盘与触摸操作。
	 * @param {string} name 选单标识
	 * @param {string} text 空选项名称
	 * @param {object} choices 选项键值对
	 * @param {string} selected 已选值
	 * @param {string} symbol 选单图标
	 * @return {string} 选单标记
	 */
	function picker(name, text, choices, selected, symbol = "") {
		const entries = Object.entries(choices);
		if (text) entries.unshift(["", text]);
		return `<label class="picker ${selected && text ? "filtered" : ""}">${symbol ? i(symbol, 16) : ""}
      <span>${esc(choices[selected] || text)}</span>${i("down", 15)}
      <select aria-label="${text || "切换会话"}" data-picker="${name}">${entries.map(([k, v]) => `<option value="${esc(k)}" ${k === selected ? "selected" : ""}>${esc(v)}</option>`).join("")}</select>
    </label>`;
	}
	const repos = () => Object.fromEntries(projects.map((p) => [p, p]));

	/**
	 * 根据面板状态明确需要谁接手，避免将自动等待误解为人工待办。
	 * @param {object} r 上线单
	 * @return {string} 当前进展
	 */
	function taskNote(r) {
		if (r.status === "pending_approval") return `等待${r.approvers?.join("、") || "审批人"}审批`;
		if (r.status === "pending_confirm") return `等待${r.author}确认分析结果`;
		// 列表里是纯文本,去掉标记行内代码的反引号
		return r.result.replaceAll("`", "");
	}

	/**
	 * 先转义，再把反引号包住的片段显示成行内代码。
	 * @param {string} text 模型正文或说明
	 * @return {string} 适合阅读的标记
	 */
	const prose = (text) => esc(text).replace(/`([^`\n]+)`/g, "<code>$1</code>");

	/**
	 * 保留返回文本的换行、空格和打码标识，只标注 JSON 的词法类型。
	 * @param {string} raw 参数或结果的原文
	 * @return {string} 带行号的代码区域
	 */
	function markedCode(raw) {
		const json = /^\s*[[{]/.test(raw);
		const token = /"(?:\\.|[^"\\])*"(?=\s*:)|"(?:\\.|[^"\\])*"|\b(?:true|false|null|-?\d+(?:\.\d+)?)\b/g;
		return raw
			.split("\n")
			.map((line, k) => {
				let last = 0;
				let html = "";
				if (json)
					for (const m of line.matchAll(token)) {
						html += esc(line.slice(last, m.index));
						const end = m.index + m[0].length;
						const color = m[0].startsWith('"') ? (/^\s*:/.test(line.slice(end)) ? "prop" : "string") : "literal";
						html += `<span class="${color}">${esc(m[0])}</span>`;
						last = end;
					}
				html += esc(line.slice(last));
				return `<span class="code-line" data-line="${k + 1}"><span>${html || " "}</span></span>`;
			})
			.join("\n");
	}

	/**
	 * 分别合计各轮的输入、输出和缓存读取。
	 * @param {object} s 会话记录
	 * @return {object} 三类用量
	 */
	const usageTotal = (s) =>
		turns(s).reduce(
			(sum, t) => ({
				input: sum.input + t.usage.input,
				output: sum.output + t.usage.output,
				cacheRead: sum.cacheRead + t.usage.cacheRead,
			}),
			{ input: 0, output: 0, cacheRead: 0 },
		);

	/**
	 * 按用途展示模型消耗。
	 * @param {object} usage 用量记录
	 * @return {string} 用量文本与标签
	 */
	const tokenDisplay = (usage) =>
		`<span class="usage"><span>输入 <b>${num(usage.input)}</b></span><span>输出 <b>${num(usage.output)}</b></span><span>缓存读取 <b>${num(usage.cacheRead)}</b></span></span>`;
	const norm = (s) => String(s).toLowerCase().trim();

	/**
	 * 在 MR 的可检索信息中匹配关键词。
	 * @param {object} r 上线单
	 * @param {string} q 查询词
	 * @return {boolean} 是否匹配
	 */
	const matchRelease = (r, q) => norm(`${r.project} !${r.iid} ${r.title} ${r.author}`).includes(norm(q));

	/**
	 * 检索会话编号及对应的 MR(独立合批会话按全部成员 MR 编号与批次 ID 匹配)。
	 * @param {object} s 会话记录
	 * @param {string} q 查询词
	 * @return {boolean} 是否匹配
	 */
	const matchSession = (s, q) => {
		const nq = norm(q);
		if (matchRelease(s.release, q) || norm(s.sessionId).includes(nq)) return true;
		if (s.stage === "batch") {
			const batchText = `${s.project} ${(s.batchIids || []).map((id) => `!${id}`).join(" ")} ${s.batchId || ""}`;
			if (norm(batchText).includes(nq)) return true;
		}
		return false;
	};
	/**
	 * 在文件模式中复制原文。如果浏览器禁用剪贴板，提供可选中的原文。
	 * @param {string} value 待复制的原文
	 * @return {Promise<void>} 复制流程结束
	 */
	async function copy(value) {
		try {
			await navigator.clipboard.writeText(value);
			const toast = $("#toast");
			toast.textContent = "已复制";
			toast.classList.add("raised");
			clearTimeout(toastTimer);
			toastTimer = setTimeout(() => toast.classList.remove("raised"), 1500);
		} catch {
			if (dialog.open) dialog.close();
			dialog.innerHTML = `<div class="modal-head"><h2 id="dialog-title">复制原文</h2><button class="iconbtn" data-close aria-label="关闭">${i("close")}</button></div><div class="modal-content"><textarea readonly aria-label="可复制的内容">${esc(value)}</textarea></div>`;
			dialog.showModal();
			dialog.querySelector("textarea").select();
		}
	}

	/**
	 * 计算指定上线单的跨仓关联发布链(上游前置单、下游等待单与未显式建边的跨仓同工单 MR)。
	 * @param {object} r 当前上线单
	 * @return {{ upstream: object[], downstream: object[], sameWorkorder: object[], hasAny: boolean }} 发布链结构
	 */
	function releaseChain(r) {
		if (!r) return { upstream: [], downstream: [], sameWorkorder: [], hasAny: false };
		const shortOf = (project) =>
			String(project || "")
				.split("/")
				.pop() || String(project || "");
		const keyOf = (project, iid) => `${shortOf(project)}_${iid}`;
		const waitSet = new Set((r.waitDeps || []).map((d) => `${d.project}#${d.iid}`));
		const seenUp = new Set();
		const upstream = [];
		// 优先读取当前正在等待的 waitDeps,确保当 waitDeps 里程碑严于 dependsOn(如 done vs deployed)时展示真实等待节点
		for (const dep of [...(r.waitDeps || []), ...(r.dependsOn || [])]) {
			const id = `${dep.project}#${dep.iid}`;
			if (seenUp.has(id)) continue;
			seenUp.add(id);
			const key = keyOf(dep.project, dep.iid);
			const target = getRelease(key);
			upstream.push({
				project: shortOf(dep.project),
				path: dep.project,
				iid: dep.iid,
				key,
				until: dep.until || "deployed",
				reason: dep.reason || "",
				waiting: r.status === "deferred" && waitSet.has(id),
				release: target,
			});
		}
		const seenDown = new Set();
		const downstream = [];
		for (const other of releases) {
			if (other.key === r.key) continue;
			const refs = [...(other.waitDeps || []), ...(other.dependsOn || [])];
			const hit = refs.find((d) => (d.project === r.path || shortOf(d.project) === r.project) && d.iid === r.iid);
			if (!hit || seenDown.has(other.key)) continue;
			seenDown.add(other.key);
			const otherWaiting =
				other.status === "deferred" &&
				(other.waitDeps || []).some((d) => (d.project === r.path || shortOf(d.project) === r.project) && d.iid === r.iid);
			downstream.push({
				project: other.project,
				path: other.path,
				iid: other.iid,
				key: other.key,
				until: hit.until || "deployed",
				reason: hit.reason || "",
				waiting: otherWaiting,
				release: other,
			});
		}
		const explicitKeys = new Set([r.key, ...upstream.map((x) => x.key), ...downstream.map((x) => x.key)]);
		const rWos = new Set(r.workorders || []);
		const sameWorkorder = [];
		if (rWos.size > 0) {
			for (const other of releases) {
				if (explicitKeys.has(other.key) || other.path === r.path) continue;
				const shared = (other.workorders || []).filter((id) => rWos.has(id));
				if (shared.length === 0) continue;
				sameWorkorder.push({ release: other, shared });
			}
		}
		return {
			upstream,
			downstream,
			sameWorkorder,
			hasAny: upstream.length > 0 || downstream.length > 0 || sameWorkorder.length > 0,
		};
	}

	const formatBytes = (bytes) => {
		const n = Number(bytes) || 0;
		return n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`;
	};

	/**
	 * 按目录、标题、路径、job、触发词等筛选 spec 项。
	 * @param {object} item 目录项
	 * @param {string} q 查询词
	 * @return {boolean} 是否匹配
	 */
	const matchSpec = (item, q) => {
		const nq = norm(q);
		if (!nq) return true;
		const bag = [
			item.path,
			item.group,
			item.title,
			item.kind || "",
			...(item.stages || []),
			...(item.projects || []),
			...(item.jobs || []),
			...(item.paths || []),
			...(item.triggers || []),
			...(item.keywords || []),
		].join(" ");
		return norm(bag).includes(nq);
	};

	/**
	 * 将 Markdown 相对链接解析为合法的 `specs/.../*.md` 路径;越界或非 spec 链接返回 null。
	 * @param {string} currentPath 当前 spec 路径
	 * @param {string} href 链接目标
	 * @return {string|null} 归一化路径
	 */
	function resolveSpecHref(currentPath, href) {
		const cleaned = String(href || "")
			.split("#")[0]
			.split("?")[0]
			.trim();
		if (!cleaned || cleaned.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(cleaned) || cleaned.startsWith("//")) {
			return null;
		}
		const baseParts = cleaned.startsWith("/")
			? []
			: String(currentPath || "specs/index.md")
					.split("/")
					.slice(0, -1);
		const rawParts = (cleaned.startsWith("/") ? cleaned.slice(1) : cleaned).split("/");
		const stack = [...baseParts];
		for (const part of rawParts) {
			if (!part || part === ".") continue;
			if (part === "..") {
				if (stack.length === 0) return null;
				stack.pop();
				continue;
			}
			stack.push(part);
		}
		const resolved = stack.join("/");
		return /^specs\/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*\.md$/.test(resolved)
			? resolved
			: null;
	}

	/**
	 * 安全的行内 Markdown 渲染:严格转义 HTML,仅放行 http(s) 外链与站内 `specs/*.md` 相对链接。
	 * @param {string} text 行内文本
	 * @param {string} currentPath 当前文档路径
	 * @param {boolean} inLink 是否已位于链接内部
	 * @return {string} 安全 HTML
	 */
	function renderInlineMd(text, currentPath, inLink = false) {
		const src = String(text || "");
		let out = "";
		let idx = 0;
		while (idx < src.length) {
			const ch = src[idx];
			if (ch === "`") {
				const end = src.indexOf("`", idx + 1);
				if (end !== -1) {
					out += `<code>${esc(src.slice(idx + 1, end))}</code>`;
					idx = end + 1;
					continue;
				}
			}
			if (!inLink && ch === "[") {
				const closeBracket = src.indexOf("]", idx + 1);
				if (closeBracket !== -1 && src[closeBracket + 1] === "(") {
					let depth = 1;
					let closeParen = -1;
					for (let j = closeBracket + 2; j < src.length; j += 1) {
						if (src[j] === "(") depth += 1;
						else if (src[j] === ")") {
							depth -= 1;
							if (depth === 0) {
								closeParen = j;
								break;
							}
						}
					}
					if (closeParen !== -1) {
						const label = src.slice(idx + 1, closeBracket);
						const rawHref =
							src
								.slice(closeBracket + 2, closeParen)
								.trim()
								.split(/\s+/)[0] || "";
						const labelHtml = renderInlineMd(label, currentPath, true);
						if (/^https?:\/\//i.test(rawHref)) {
							out += `<a href="${esc(rawHref)}" target="_blank" rel="noopener noreferrer">${labelHtml}</a>`;
						} else {
							const specTarget = resolveSpecHref(currentPath, rawHref);
							if (specTarget) {
								out += `<a class="spec-link" href="#specs/${encodeURIComponent(specTarget)}">${labelHtml}</a>`;
							} else {
								out += labelHtml;
							}
						}
						idx = closeParen + 1;
						continue;
					}
				}
			}
			if (ch === "*" && src[idx + 1] === "*") {
				const end = src.indexOf("**", idx + 2);
				if (end !== -1 && end > idx + 2) {
					out += `<strong>${renderInlineMd(src.slice(idx + 2, end), currentPath, inLink)}</strong>`;
					idx = end + 2;
					continue;
				}
			}
			out += esc(ch);
			idx += 1;
		}
		return out;
	}

	function splitTableCells(line) {
		const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
		const cells = [];
		let cur = "";
		let inCode = false;
		for (let idx = 0; idx < trimmed.length; idx += 1) {
			const ch = trimmed[idx];
			if (ch === "\\" && trimmed[idx + 1] === "|") {
				cur += "|";
				idx += 1;
				continue;
			}
			if (ch === "`") inCode = !inCode;
			if (ch === "|" && !inCode) {
				cells.push(cur.trim());
				cur = "";
				continue;
			}
			cur += ch;
		}
		cells.push(cur.trim());
		return cells;
	}

	/**
	 * 轻量、无外部依赖且严格防 XSS 的 Markdown 块级渲染器(专用于只读浏览 `specs/` 文档)。
	 * @param {string} markdown Markdown 原文
	 * @param {string} currentPath 当前文档路径(用于解析相对 `.md` 跳转)
	 * @return {string} 安全 HTML
	 */
	function renderMarkdown(markdown, currentPath = "specs/index.md") {
		const lines = String(markdown || "")
			.replace(/\r\n?/g, "\n")
			.split("\n");
		const blocks = [];
		let idx = 0;

		while (idx < lines.length) {
			const line = lines[idx];
			const trimmed = line.trim();
			if (!trimmed) {
				idx += 1;
				continue;
			}

			const fenceMatch = /^(`{3,}|~{3,})\s*([A-Za-z0-9_+-]*)/.exec(trimmed);
			if (fenceMatch) {
				const fenceChar = fenceMatch[1][0];
				const fenceLen = fenceMatch[1].length;
				const lang = fenceMatch[2] || "";
				idx += 1;
				const codeLines = [];
				while (idx < lines.length) {
					const closeMatch = /^(`{3,}|~{3,})\s*$/.exec(lines[idx].trim());
					if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
						idx += 1;
						break;
					}
					codeLines.push(lines[idx]);
					idx += 1;
				}
				const langTag = lang ? `<span class="spec-code-lang">${esc(lang)}</span>` : "";
				blocks.push(
					`<div class="spec-code-wrap">${langTag}<pre class="spec-code"><code>${esc(codeLines.join("\n"))}</code></pre></div>`,
				);
				continue;
			}

			const headingMatch = /^(#{1,4})\s+(.+?)\s*#*$/.exec(trimmed);
			if (headingMatch) {
				const level = headingMatch[1].length;
				blocks.push(`<h${level}>${renderInlineMd(headingMatch[2], currentPath)}</h${level}>`);
				idx += 1;
				continue;
			}

			if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
				blocks.push("<hr>");
				idx += 1;
				continue;
			}

			if (
				trimmed.includes("|") &&
				idx + 1 < lines.length &&
				/^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(lines[idx + 1])
			) {
				const headers = splitTableCells(line);
				idx += 2;
				const rows = [];
				while (idx < lines.length && lines[idx].trim() && lines[idx].includes("|")) {
					rows.push(splitTableCells(lines[idx]));
					idx += 1;
				}
				blocks.push(
					`<div class="spec-table-wrap"><table><thead><tr>${headers.map((cell) => `<th>${renderInlineMd(cell, currentPath)}</th>`).join("")}</tr></thead><tbody>${rows
						.map(
							(row) =>
								`<tr>${headers.map((_, col) => `<td>${renderInlineMd(row[col] || "", currentPath)}</td>`).join("")}</tr>`,
						)
						.join("")}</tbody></table></div>`,
				);
				continue;
			}

			if (trimmed.startsWith(">")) {
				const quoteLines = [];
				while (idx < lines.length && lines[idx].trim().startsWith(">")) {
					quoteLines.push(lines[idx].trim().replace(/^>\s?/, ""));
					idx += 1;
				}
				blocks.push(
					`<blockquote>${quoteLines.map((l) => `<p>${renderInlineMd(l, currentPath)}</p>`).join("")}</blockquote>`,
				);
				continue;
			}

			const listMatch = /^(\s*)(?:([-*+])|(\d+)\.)\s+(.*)$/.exec(line);
			if (listMatch) {
				const stack = [];
				let html = "";
				const closeTo = (targetIndent) => {
					while (stack.length > 0 && stack[stack.length - 1].indent > targetIndent) {
						const top = stack.pop();
						html += `</li></${top.tag}>`;
					}
				};
				while (idx < lines.length) {
					const cur = lines[idx];
					const m = /^(\s*)(?:([-*+])|(\d+)\.)\s+(.*)$/.exec(cur);
					if (!m) {
						if (cur.trim() && stack.length > 0 && /^\s{2,}/.test(cur) && !/^\s*(?:`{3,}|~{3,}|#{1,4}\s|>)/.test(cur)) {
							html += `<br>${renderInlineMd(cur.trim(), currentPath)}`;
							idx += 1;
							continue;
						}
						break;
					}
					const indent = m[1].replace(/\t/g, "  ").length;
					const tag = m[3] ? "ol" : "ul";
					const content = m[4];
					if (stack.length === 0) {
						stack.push({ indent, tag });
						html += `<${tag}><li>${renderInlineMd(content, currentPath)}`;
					} else if (indent > stack[stack.length - 1].indent) {
						stack.push({ indent, tag });
						html += `<${tag}><li>${renderInlineMd(content, currentPath)}`;
					} else {
						closeTo(indent);
						if (stack.length === 0 || stack[stack.length - 1].tag !== tag) {
							if (stack.length > 0) {
								const top = stack.pop();
								html += `</li></${top.tag}>`;
							}
							stack.push({ indent, tag });
							html += `<${tag}><li>${renderInlineMd(content, currentPath)}`;
						} else {
							html += `</li><li>${renderInlineMd(content, currentPath)}`;
						}
					}
					idx += 1;
				}
				while (stack.length > 0) {
					const top = stack.pop();
					html += `</li></${top.tag}>`;
				}
				blocks.push(html);
				continue;
			}

			const paraLines = [];
			while (idx < lines.length) {
				const cur = lines[idx];
				const t = cur.trim();
				if (
					!t ||
					/^(`{3,}|~{3,})/.test(t) ||
					/^#{1,4}\s+/.test(t) ||
					/^(?:-{3,}|\*{3,}|_{3,})$/.test(t) ||
					t.startsWith(">") ||
					/^(\s*)(?:[-*+]|\d+\.)\s+/.test(cur) ||
					(t.includes("|") &&
						idx + 1 < lines.length &&
						/^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(lines[idx + 1]))
				) {
					break;
				}
				paraLines.push(t);
				idx += 1;
			}
			blocks.push(`<p>${paraLines.map((l) => renderInlineMd(l, currentPath)).join("<br>")}</p>`);
		}

		return blocks.join("\n");
	}

	return Object.freeze({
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
	});
})();
