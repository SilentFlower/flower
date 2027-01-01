window.agentUI = (() => {
	const { element, button, icon, mark } = window.flowerUI;
	const states = {
		queued: "已排队",
		running: "运行中",
		cancelling: "正在取消",
		succeeded: "已完成",
		cancelled: "已取消",
		failed: "未完成",
		denied: "授权已失效",
		interrupted: "上次运行已中断",
	};
	const stepStates = { error: "出错", stopped: "已结束" };
	// AI 自动审核放行的工具调用：toolCallId → 理由。只在本次运行中保留，主时间线、群聊面板与历史行都按编号查这一张表，
	// 所以通知先于步骤到达、本轮结束后换成历史行、步骤合并成组时标记都在。
	const toolReviews = new Map();

	/**
	 * 记下 AI 自动审核放行的工具调用，之后渲染的工具步骤据此标「AI 已审核」。最多保留 200 条。
	 * @param {string} toolCallId 工具调用编号
	 * @param {string} reason 审核理由
	 * @returns {void}
	 */
	function markReviewed(toolCallId, reason) {
		toolReviews.delete(toolCallId);
		toolReviews.set(toolCallId, reason || "AI 审核放行。");
		if (toolReviews.size > 200) toolReviews.delete(toolReviews.keys().next().value);
	}

	/** 「AI 已审核」标签，悬停看理由；没有审核记录时为空。@param {object} step 工具步骤 @returns {HTMLElement | undefined} 标签 */
	function reviewedTag(step) {
		const reason = toolReviews.get(step.toolCallId);
		if (!reason) return undefined;
		const tag = element("span", "tool-reviewed", "AI 已审核");
		tag.title = reason;
		return tag;
	}
	// 需要用户处理的状态显示文字徽标，其余状态以点提示。
	const indicators = {
		running: "运行中",
		done: "已完成，未查看",
		failed: "失败，未查看",
		approval: "待批准",
		answer: "待回答",
	};
	const indicatorRank = { approval: 5, answer: 4, running: 3, failed: 2, done: 1 };
	const needsUser = (indicator) => indicator === "approval" || indicator === "answer";

	/**
	 * 设置状态点。
	 * @param {HTMLElement} dot 状态点
	 * @param {string | undefined} indicator 状态
	 * @param {boolean} [waiting] 待批准、待回答也显示点（会话行首的状态位）；否则这两种只由文字徽标表示
	 * @returns {void}
	 */
	function showIndicator(dot, indicator, waiting = false) {
		dot.dataset.indicator = indicator ?? "";
		dot.hidden = !indicator || (!waiting && needsUser(indicator));
	}
	const activeStatuses = new Set(["queued", "running", "cancelling"]);
	// 每个工具的进行中、完成、基础动作与摘要量词；未知工具归入「另外 N 项」。
	const toolActions = {
		list_workspace: ["正在查看", "已查看", "查看", "个目录"],
		read_text_file: ["正在读取", "已读取", "读取", "个文件"],
		prepare_python: ["正在准备文档工具", "已准备文档工具", "准备", "次文档工具"],
		view_document: ["正在查看画面", "已查看画面", "查看", "份文档的画面"],
		inspect_excel: ["正在检查", "已检查", "检查", "个工作簿"],
		analyze_excel: ["正在分析", "已分析", "分析", "个工作簿"],
		write_report: ["正在写入", "已写入", "写入", "份报告"],
		search_files: ["正在搜索", "已搜索", "搜索", "次"],
		find_files: ["正在查找", "已查找", "查找", "次"],
		edit_file: ["正在编辑", "已编辑", "编辑", "个文件"],
		write_file: ["正在写入", "已写入", "写入", "个文件"],
		run_command: ["正在运行", "已运行", "运行", "条命令"],
		skill: ["正在读取技能", "已读取技能", "读取", "次技能"],
		read_web_page: ["正在读取网页", "已读取网页", "读取", "个网页"],
		web_search: ["正在联网搜索", "已联网搜索", "联网搜索", "次"],
		// 浏览器步骤的目标已写明动作，如「打开 example.com」「点击 e12」。
		browser: ["", "", "操作浏览器", "次"],
		// 目标只写动作与编号（会进审计），不写窗口标题与输入的文字。
		computer: ["", "", "操作电脑", "次"],
		// 查看或调整应用自己，目标已写明动作，如「查看定时任务」「改设置 · theme」。
		app: ["", "", "查看或调整应用", "次"],
		// 命令管理的目标已写明动作，如「读取命令输出 1a2b3c4d」。
		command_job: ["", "", "操作", "次命令"],
		ask_user_question: ["提出问题", "已询问", "询问", "组问题"],
		submit_plan: ["正在提交计划", "已提交计划", "提交", "份计划"],
		// 目标模式的清单与结束标记，目标写明进度或标记，如「3/7 已完成」「标记已完成」。
		update_todos: ["正在更新清单", "已更新清单", "更新", "次清单"],
		update_goal: ["正在更新目标", "已更新目标", "更新", "次目标"],
		// 子代理步骤的目标已写明动作，如「派出 2 个子代理」「等待子代理」。
		subagent: ["", "", "调用", "次子代理"],
		// 子代理向主代理的中途汇报，目标写明进度或提问，如「提问 · A 表缺列」。
		report_to_parent: ["正在汇报", "已汇报", "汇报", "次汇报"],
		// 记忆的目标已写明操作，如「记住 · 金额用万元」「搜索记忆 · 预算表」。
		memory: ["", "", "使用", "次记忆"],
		// 交给伙伴的目标是「名字：交代的事」，如「交给 执行：把 a.txt 改成 B」。
		ask_partner: ["正在交给", "已交给", "交给", "次伙伴"],
	};
	const otherAction = ["正在调用工具", "已调用工具", "调用工具"];
	const endings = {
		succeeded: "已处理",
		failed: "处理失败，耗时",
		cancelled: "已取消，耗时",
		denied: "未获授权，耗时",
		interrupted: "运行已中断",
	};
	// 导航预览卡在回复尚无正文时显示的状态说明；失败另取失败原因。
	const previewStates = {
		queued: "正在处理…",
		running: "正在处理…",
		cancelled: "已取消",
		interrupted: "上次运行已中断",
		denied: "未获授权",
	};

	function orderChildren(parent, children) {
		let cursor = parent.firstElementChild;
		for (const child of children) {
			if (child !== cursor) parent.insertBefore(child, cursor);
			cursor = child.nextElementSibling;
		}
		while (cursor) {
			const next = cursor.nextElementSibling;
			cursor.remove();
			cursor = next;
		}
	}

	/**
	 * 工作区组头上用来区分同名工作区的位置片段。
	 * @param {{workspace: string, path: string}} entry 工作区
	 * @param {{workspace: string, path: string}[]} entries 当前列出的全部工作区
	 * @returns {string} 没有同名工作区时为空串；否则为最短可区分的上级目录，如「…\项目甲」
	 */
	function workspaceLocation(entry, entries) {
		const separator = entry.path.startsWith("/") ? "/" : "\\";
		const parentsOf = (path) => path.split(separator).slice(0, -1);
		const parents = parentsOf(entry.path);
		// 同名目录逐级补充父目录，直到侧栏能区分它们；没有同名工作区时不显示位置，完整路径在悬停提示里。
		const peers = entries
			.filter((other) => other.workspace === entry.workspace && other.path !== entry.path)
			.map(({ path }) => parentsOf(path));
		if (!peers.length) return "";
		let length = 1;
		let location = parents.at(-1);
		while (length < parents.length && peers.some((parts) => parts.slice(-length).join(separator) === location)) {
			length++;
			location = parents.slice(-length).join(separator);
		}
		if (!location) return separator;
		return length < parents.length ? `…${separator}${location}` : location;
	}

	/** 按平铺或工作区组织会话，复用可聚焦的会话行。@param {HTMLElement} root 列表 @param {Function} select 选择会话 @param {Function} openMenu 打开所选行的操作菜单 @param {(id: string, requestId: string) => void} [openHit] 打开正文命中的那一轮 @param {{create?: (workspaceId: string) => void, folded?: string[], onFold?: (ids: string[]) => void}} [options] 组头「+」与空组的新建动作、启动时折叠的工作区、折叠变化回调 @returns {Function} 更新列表 */
	/**
	 * 侧栏会话的排序与日期分组：置顶在前单独成组，其余按所选时间从新到旧，并按本机日历日分为今天、昨天、近 7 天、更早。
	 * 时间缺失的会话排在最后；时间相同时保持传入顺序。
	 * @param {object[]} items 会话（含 pinned、createdAt、activeAt）
	 * @param {"activity" | "created"} sort 排序方式
	 * @param {number} now 当前时刻
	 * @returns {{item: object, section: string, at: number}[]} 排好序的会话、分组名与所按的时间（缺失为 0）
	 */
	function arrangeSessions(items, sort, now) {
		const time = (item) => (sort === "created" ? item.createdAt : (item.activeAt ?? item.createdAt)) ?? 0;
		// 按本机年月日换算成日序号再相减，夏令时切换日也不会错组。
		const day = (moment) => {
			const date = new Date(moment);
			return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000;
		};
		const today = day(now);
		const section = (item) => {
			if (item.pinned) return "置顶";
			const moment = time(item);
			if (!moment) return "更早";
			// 时钟回拨导致的未来时刻也归入今天。
			const ago = today - day(moment);
			return ago <= 0 ? "今天" : ago === 1 ? "昨天" : ago < 7 ? "近 7 天" : "更早";
		};
		return items
			.map((item) => ({ item, section: section(item), at: time(item) }))
			.sort((a, b) => Number(Boolean(b.item.pinned)) - Number(Boolean(a.item.pinned)) || time(b.item) - time(a.item));
	}

	// 相对时间的单位：分钟数达到 limit 前按 size 折算，short 用于行尾，spoken 用于读屏。
	const timeUnits = [
		{ limit: 60, size: 1, short: "m", spoken: "分钟" },
		{ limit: 60 * 24, size: 60, short: "h", spoken: "小时" },
		{ limit: 60 * 24 * 30, size: 60 * 24, short: "d", spoken: "天" },
		{ limit: 60 * 24 * 365, size: 60 * 24 * 30, short: "mo", spoken: "个月" },
		{ limit: Number.POSITIVE_INFINITY, size: 60 * 24 * 365, short: "y", spoken: "年" },
	];

	/**
	 * 会话行尾的相对时间：不到 1 分钟为 now，之后依次是分钟、小时、天（30 天内）、月、年，向下取整。
	 * 时钟回拨导致的未来时刻也算 now。
	 * @param {number} moment 时刻
	 * @param {number} now 当前时刻
	 * @returns {{short: string, spoken: string}} 行尾文字（6m、1d）与读屏文字（6 分钟前、1 天前）
	 */
	function relativeTime(moment, now) {
		const minutes = Math.floor((now - moment) / 60000);
		if (minutes < 1) return { short: "now", spoken: "刚刚" };
		const unit = timeUnits.find(({ limit }) => minutes < limit);
		const count = Math.floor(minutes / unit.size);
		return { short: `${count}${unit.short}`, spoken: `${count} ${unit.spoken}前` };
	}

	function sessionList(root, select, openMenu, openHit, options = {}) {
		const nodes = new Map();
		// 会话行内需要更新的元素：标题、「已归档」标记、状态点、待处理徽标与行尾时间。
		const parts = new Map();
		// 平铺视图的日期分组标题，按分组名复用。
		const headings = new Map();
		// 正文搜索的命中片段，显示在会话行下方。
		const hitNodes = new Map();

		/**
		 * 写行尾时间与读屏文字；没有时间时隐藏。
		 * @param {object} part 行内元素
		 * @param {HTMLElement} control 会话行按钮
		 * @param {number} now 当前时刻
		 * @returns {void}
		 */
		function paintTime(part, control, now) {
			const time = part.at ? relativeTime(part.at, now) : undefined;
			part.time.hidden = !time;
			part.time.textContent = time?.short ?? "";
			if (time) part.time.dateTime = new Date(part.at).toISOString();
			control.setAttribute("aria-label", [...part.description, time?.spoken].filter(Boolean).join("，"));
		}
		// 列表没有变化时时间也要往前走：每分钟只改行尾文字与读屏文字。
		setInterval(() => {
			const now = Date.now();
			for (const [id, part] of parts) if (part.at) paintTime(part, nodes.get(id).firstElementChild, now);
		}, 60000);

		function hits(id, list) {
			if (!list?.length) {
				hitNodes.get(id)?.remove();
				hitNodes.delete(id);
				return;
			}
			let node = hitNodes.get(id);
			if (!node) {
				node = element("div", "session-snippets");
				hitNodes.set(id, node);
			}
			const key = JSON.stringify(list);
			if (node.dataset.key !== key) {
				node.dataset.key = key;
				node.replaceChildren(
					...list.map((hit) => {
						const control = button("", () => openHit?.(id, hit.requestId), "session-snippet");
						control.append(
							element("span", "session-snippet-kind", hit.field === "input" ? "提问" : "回复"),
							element("span", "", hit.before),
							element("mark", "", hit.match),
							element("span", "", hit.after),
						);
						control.setAttribute(
							"aria-label",
							`${hit.field === "input" ? "提问" : "回复"}中命中：${hit.before}${hit.match}${hit.after}`,
						);
						return control;
					}),
				);
			}
			return node;
		}
		const groups = new Map();
		// 常规折叠记录由渲染层存到本机，重启后保持；搜索时的折叠只在本次搜索内有效。
		const collapsed = new Set(options.folded ?? []);
		const searchCollapsed = new Set();
		const saveFolds = () => options.onFold?.([...collapsed]);
		let query = "";
		let groupNumber = 0;

		function managedRow(control, type, key) {
			const row = element("div", "managed-row");
			const pin = icon("pin");
			pin.classList.add("sidebar-pin");
			const more = button("", () => openMenu(type, key, more), "icon-button sidebar-options");
			more.append(icon("more"));
			more.setAttribute("aria-haspopup", "menu");
			row.addEventListener("contextmenu", (event) => {
				event.preventDefault();
				openMenu(type, key, more);
			});
			row.dataset.type = type;
			row.append(control, pin);
			// 工作区组头悬停时在「⋯」前多一个「+」，直接在该工作区新建会话。
			if (type === "workspace" && options.create) {
				const create = button("", () => options.create(key), "icon-button sidebar-create");
				create.append(icon("plus"));
				row.append(create);
			}
			row.append(more);
			return row;
		}

		function showGroup(group, expanded) {
			group.control.setAttribute("aria-expanded", String(expanded));
			// 折叠时组上只显示最高优先级的状态，展开后由各会话行显示。
			const indicator = expanded ? undefined : group.indicator;
			const badge = indicator ? `，${indicators[indicator]}` : "";
			// aria-label 覆盖按钮内的可见文字，折叠时可见的会话数也要写进来。
			const count = expanded ? "" : `，${group.count.textContent} 个会话`;
			group.control.setAttribute("aria-label", `${group.name.textContent}，${group.control.title}${badge}${count}`);
			group.control.dataset.current = String(!expanded && group.containsActive);
			group.entries.hidden = !expanded;
			group.badge.hidden = !needsUser(indicator);
			group.badge.textContent = needsUser(indicator) ? indicators[indicator] : "";
			showIndicator(group.dot, indicator);
			// 折叠时显示组内会话数（含 0），分得清空组与折叠的组。
			group.count.hidden = expanded;
		}

		function workspaceGroup(id) {
			if (groups.has(id)) return groups.get(id);
			const elementRoot = element("div", "workspace-group");
			const entries = element("div", "workspace-group-entries");
			entries.id = `workspace-group-${++groupNumber}`;
			const name = element("span", "workspace-group-name");
			const path = element("span", "workspace-group-path");
			const caption = element("span", "workspace-group-caption");
			caption.append(name, path);
			const badge = element("span", "session-approval", "待批准");
			const dot = element("span", "session-indicator");
			const count = element("span", "workspace-group-count");
			const status = element("span", "workspace-group-state");
			status.append(dot, badge, count);
			const disclosure = element("span", "workspace-disclosure");
			disclosure.setAttribute("aria-hidden", "true");
			const control = button(
				"",
				() => {
					const folds = query ? searchCollapsed : collapsed;
					if (folds.delete(id)) showGroup(group, true);
					else {
						folds.add(id);
						showGroup(group, false);
					}
					if (!query) saveFolds();
				},
				"workspace-group-toggle",
			);
			control.setAttribute("aria-controls", entries.id);
			control.append(disclosure, caption, status);
			const row = managedRow(control, "workspace", id);
			elementRoot.append(row, entries);
			// 空组提示：展开且不在搜索时显示，「新建会话」在该工作区开草稿。
			const empty = element("p", "workspace-group-empty", "暂无会话 · ");
			if (options.create) {
				const create = button("新建会话", () => options.create(id), "workspace-group-create");
				empty.append(create);
			}
			const group = { elementRoot, entries, name, path, badge, dot, count, empty, control, row };
			groups.set(id, group);
			return group;
		}

		/** 按当前搜索态取折叠集合。@returns {Set<string>} 折叠的工作区 */
		const foldSet = () => (query ? searchCollapsed : collapsed);

		const render = (items, { active, grouped, spaces, query: nextQuery, snippets, sections }) => {
			// 搜索自动展开结果，清除查询后恢复原来的折叠状态。
			if (query !== nextQuery) searchCollapsed.clear();
			query = nextQuery;
			const live = new Set(items.map(({ id }) => id));
			for (const [id, control] of nodes) {
				if (live.has(id)) continue;
				control.remove();
				nodes.delete(id);
				parts.delete(id);
			}
			for (const id of hitNodes.keys()) if (!live.has(id) || !snippets?.has(id)) hits(id);
			const now = Date.now();
			const rows = items.map(
				({ id, title, awaitingWrite, awaitingAnswer, pinned, indicator, archived, muted, partner, at }) => {
					if (!nodes.has(id)) {
						const control = button("", () => select(id), "session-row");
						control.dataset.part = "session-row";
						const quiet = icon("mute");
						quiet.classList.add("sidebar-muted");
						const part = {
							name: element("span", "session-name"),
							tag: element("span", "session-archived"),
							dot: element("span", "session-indicator"),
							// 伙伴对话在状态位之后带伙伴头像；状态位仍是行首第一个元素。
							avatar: element("span", "session-partner"),
							badge: element("span", "session-approval", "待批准"),
							time: element("time", "session-time"),
						};
						// 状态位在行首，空闲时由样式保留占位，标题始终左对齐；时间在最右。
						part.name.dataset.part = "session-title";
						control.append(part.dot, part.avatar, part.name, part.tag, quiet, part.badge, part.time);
						nodes.set(id, managedRow(control, "session", id));
						parts.set(id, part);
					}
					const row = nodes.get(id);
					const part = parts.get(id);
					const { name, tag, dot, badge } = part;
					// 头像只在伙伴、表情、颜色或图片变化时重建，刷新列表不重复读图。
					const avatarKey = partner ? JSON.stringify(partner) : "";
					if (part.avatarKey !== avatarKey) {
						part.avatarKey = avatarKey;
						part.avatar.replaceChildren(...(partner ? [window.flowerPartnerAvatar.node(partner)] : []));
						part.avatar.hidden = !partner;
					}
					row.dataset.pinned = String(Boolean(pinned));
					row.dataset.muted = String(Boolean(muted));
					row.lastElementChild.setAttribute("aria-label", `会话操作：${title}`);
					const control = row.firstElementChild;
					name.textContent = title;
					// 标记只在已归档时带文字，避免隐藏的文字混进行内容。
					tag.hidden = !archived;
					tag.textContent = archived ? "已归档" : "";
					const label = awaitingWrite ? "approval" : awaitingAnswer ? "answer" : indicator;
					badge.hidden = !needsUser(label);
					badge.textContent = needsUser(label) ? indicators[label] : "";
					showIndicator(dot, label, true);
					control.title = title;
					control.setAttribute("aria-current", String(id === active));
					part.description = [
						partner ? `${partner.name} · ${title}` : title,
						label && indicators[label],
						muted && "免打扰",
						archived && "已归档",
					].filter(Boolean);
					// 置顶行尾是图钉，待批准、待回答行尾是徽标，这两种不显示时间。
					part.at = at && !pinned && !needsUser(label) ? at : undefined;
					row.dataset.time = String(Boolean(part.at));
					paintTime(part, control, now);
					// 插件替换会话行内容（ctx.views.replace）：行本身、点击选中、选项菜单与标记由内核保留，数据或登记变化时才重画。
					const views = window.flowerViews;
					if (views) {
						const data = {
							id,
							title,
							indicator: label ?? "",
							pinned: Boolean(pinned),
							archived: Boolean(archived),
							muted: Boolean(muted),
							partner: partner ?? null,
							at: at ?? null,
							active: id === active,
						};
						const viewKey = `${views.version("session-row")}:${JSON.stringify(data)}`;
						if (part.viewKey !== viewKey) {
							part.viewKey = viewKey;
							views.fill("session-row", control, data);
						}
					}
					const hit = hits(id, snippets?.get(id));
					return hit ? [row, hit] : [row];
				},
			);
			if (!grouped) {
				// 日期标题插在每组第一行之前；分组名随会话传入，与行一同排列。
				const children = [];
				const shown = new Set();
				for (const [index, item] of items.entries()) {
					if (sections && !shown.has(item.section)) {
						shown.add(item.section);
						if (!headings.has(item.section)) headings.set(item.section, element("h3", "session-section", item.section));
						children.push(headings.get(item.section));
					}
					children.push(...rows[index]);
				}
				orderChildren(root, children);
				groups.clear();
				return;
			}

			const entries = new Map(
				spaces.map((space) => [
					space.workspaceId,
					{ ...space, rows: [], count: 0, indicator: undefined, containsActive: false },
				]),
			);
			for (const [index, item] of items.entries()) {
				const { workspaceId, awaitingWrite, awaitingAnswer, id } = item;
				const entry = entries.get(workspaceId);
				// 按会话计数：正文命中片段也占一行，不能用行数代替。
				entry.count++;
				entry.rows.push(...rows[index]);
				const indicator = awaitingWrite ? "approval" : awaitingAnswer ? "answer" : item.indicator;
				if ((indicatorRank[indicator] ?? 0) > (indicatorRank[entry.indicator] ?? 0)) entry.indicator = indicator;
				entry.containsActive ||= id === active;
			}
			const folds = query ? searchCollapsed : collapsed;
			const roots = [];
			const workspaces = [...entries.values()];
			for (const [id, entry] of entries) {
				const group = workspaceGroup(id);
				group.name.textContent = entry.workspace || entry.path;
				const location = workspaceLocation(entry, workspaces);
				group.path.textContent = location;
				group.path.hidden = !location;
				group.control.title = entry.path;
				group.row.dataset.pinned = String(Boolean(entry.pinned));
				group.row.lastElementChild.setAttribute("aria-label", `工作区操作：${entry.workspace}`);
				group.row.querySelector(".sidebar-create")?.setAttribute("aria-label", `在「${entry.workspace}」新建会话`);
				group.indicator = entry.indicator;
				group.containsActive = entry.containsActive;
				group.count.textContent = String(entry.count);
				orderChildren(group.entries, entry.count || query ? entry.rows : [group.empty]);
				showGroup(group, !folds.has(id));
				roots.push(group.elementRoot);
			}
			orderChildren(root, roots);
			for (const id of groups.keys()) {
				if (!entries.has(id)) groups.delete(id);
			}
		};
		/** 折叠或展开全部工作区分组，搜索中作用于搜索结果。@param {boolean} collapse 为 true 时全部折叠 @returns {void} */
		render.collapseAll = (collapse) => {
			for (const [id, group] of groups) {
				if (collapse) foldSet().add(id);
				else foldSet().delete(id);
				showGroup(group, !collapse);
			}
			if (!query) saveFolds();
		};
		/** 是否还有展开的分组。@returns {boolean} 有展开分组时为 true */
		render.anyExpanded = () => [...groups.keys()].some((id) => !foldSet().has(id));
		/**
		 * 展开会话所在分组，滚动到侧栏中部并聚焦、短暂高亮。
		 * @param {string} id 会话 ID
		 * @returns {boolean} 会话行在列表中时为 true
		 */
		render.reveal = (id) => {
			const row = nodes.get(id);
			if (!row?.isConnected) return false;
			for (const [key, group] of groups) {
				if (!group.entries.contains(row) || !foldSet().delete(key)) continue;
				showGroup(group, true);
				if (!query) saveFolds();
			}
			const control = row.firstElementChild;
			const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
			control.scrollIntoView({ block: "center", behavior: reduced ? "auto" : "smooth" });
			control.focus({ preventScroll: true });
			control.removeAttribute("data-located");
			void control.offsetWidth;
			control.toggleAttribute("data-located", true);
			setTimeout(() => control.removeAttribute("data-located"), 1200);
			return true;
		};
		return render;
	}

	/**
	 * 历史输入召回：空输入框按 ↑ 取出更早的已发输入，↓ 返回较新的一条，越过最新一条或 Esc 恢复原草稿。
	 * 召回内容被修改后退出召回，方向键回到普通光标移动。
	 * @returns {{key(key: string, value: string, entries: string[]): string | undefined}} 按键处理，返回新的输入内容或 undefined
	 */
	function inputRecall() {
		let cursor = -1;
		let saved = "";
		let shown = "";
		return {
			key(key, value, entries) {
				if (cursor >= 0 && value !== shown) cursor = -1;
				if (key === "Escape") {
					if (cursor < 0) return;
					cursor = -1;
					return saved;
				}
				if (key === "ArrowUp") {
					if (cursor < 0) {
						if (value || !entries.length) return;
						saved = value;
						cursor = entries.length;
					}
					cursor = Math.max(0, cursor - 1);
					shown = entries[cursor];
					return shown;
				}
				if (key !== "ArrowDown" || cursor < 0) return;
				cursor += 1;
				if (cursor >= entries.length) {
					cursor = -1;
					return saved;
				}
				shown = entries[cursor];
				return shown;
			},
		};
	}

	/**
	 * 绑定任务输入快捷键并保留原生中文输入。
	 * @param {HTMLTextAreaElement} input 输入框
	 * @param {HTMLButtonElement} submit 提交按钮
	 * @param {() => string[]} [history] 当前会话已发输入，旧到新
	 * @param {() => void} [later] 按 Ctrl/⌘ + 回车时的另一种发法（排到下一轮），没有时这组按键不处理
	 * @returns {void}
	 */
	function bindComposer(input, submit, history, later) {
		const recall = inputRecall();
		let composing = false;
		input.addEventListener("compositionstart", () => {
			composing = true;
		});
		input.addEventListener("compositionend", () => {
			composing = false;
		});
		input.addEventListener("blur", () => {
			composing = false;
		});
		input.addEventListener("keydown", (event) => {
			const plain =
				!event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey && !event.isComposing && !composing;
			if (history && plain && event.keyCode !== 229 && ["ArrowUp", "ArrowDown", "Escape"].includes(event.key)) {
				const next = recall.key(event.key, input.value, history());
				if (next === undefined) return;
				event.preventDefault();
				input.value = next;
				input.setSelectionRange(next.length, next.length);
				// 与用户输入一致地通知发送按钮与草稿状态。
				input.dispatchEvent(new Event("input", { bubbles: true }));
				return;
			}
			if (
				event.key !== "Enter" ||
				event.shiftKey ||
				event.altKey ||
				((event.ctrlKey || event.metaKey) && !later) ||
				event.isComposing ||
				composing ||
				event.keyCode === 229
			)
				return;
			event.preventDefault();
			// 没写字也没附件时回车什么也不做：发送键这时可能是停止键，回车永远不会停止运行。
			const ready = input.value.trim() || submit.dataset.state !== "stop";
			if (event.repeat || submit.disabled || !ready) return;
			if (event.ctrlKey || event.metaKey) later();
			else submit.click();
		});
	}

	/**
	 * 发送键的状态：没有要发的（文字或附件）且有可停止的运行时是停止；有要发的时，能直接插进正在进行的回复就是发送，
	 * 会话忙或队列里还有消息是排队，否则是发送。
	 * @param {{text: string, files?: number, running: boolean, busy: boolean, steer?: boolean}} view 输入框文字、附件数、有没有可停止的运行、会话是否忙、现在发送会不会直接插话
	 * @returns {"stop" | "queue" | "send"} 状态
	 */
	function sendState({ text, files = 0, running, busy, steer = false }) {
		if (!text.trim() && !files) return running ? "stop" : "send";
		return busy && !steer ? "queue" : "send";
	}

	/**
	 * 按状态更新发送键的 data-state、图标与提示。
	 * @param {HTMLButtonElement} send 发送键
	 * @param {"stop" | "queue" | "send"} state 状态
	 * @param {string} label 提示与无障碍名称
	 * @returns {void}
	 */
	function paintSend(send, state, label) {
		// 每次重绘都会走到这里：状态没变时不写，重设图标的 href 会让图标重新生成。
		if (send.dataset.state !== state) {
			send.dataset.state = state;
			send.querySelector("use")?.setAttribute("href", state === "stop" ? "#icon-stop" : "#icon-up");
		}
		if (send.title === label) return;
		send.title = label;
		send.setAttribute("aria-label", label);
	}

	/**
	 * 输入框上方的排队消息：显示首行与附件数，可行内编辑、删除、拖动或键盘排序、插话、停止并发送，暂停时显示「继续」。
	 * @param {HTMLElement} root 队列区域
	 * @param {object} actions 编辑、删除、排序、继续、插话、停止并发送与更多菜单
	 * @returns {(view?: {items: object[], paused: boolean, steerable: boolean}) => void} 按 Main 的队列视图更新
	 */
	function queueBar(root, actions) {
		const head = element("div", "queue-head");
		const title = element("span", "queue-title");
		const paused = element("span", "queue-paused", "已暂停");
		const resume = button("继续", () => actions.resume(), "quiet queue-resume");
		head.append(title, paused, resume);
		const list = element("ol", "queue-list");
		window.flowerUI.softScroll(list);
		root.append(head, list);
		const rows = new Map();
		let items = [];
		let editing;
		let dragged;

		function reorder(ids) {
			if (ids.join("\n") !== items.map(({ id }) => id).join("\n")) actions.reorder(ids);
		}
		function move(id, step) {
			const ids = items.map((item) => item.id);
			const index = ids.indexOf(id);
			const target = index + step;
			if (index < 0 || target < 0 || target >= ids.length) return;
			[ids[index], ids[target]] = [ids[target], ids[index]];
			reorder(ids);
		}
		async function editor(item, entry) {
			// 先占位再请 Main 暂缓派发这一条，连续点击只进入一次；已发出或正在插话时不进入编辑。
			if (editing) return;
			editing = item.id;
			if (!(await actions.hold(item.id))) {
				editing = undefined;
				return;
			}
			if (editing !== item.id || !rows.has(item.id) || !entry.row.isConnected) {
				if (editing === item.id) editing = undefined;
				return void actions.hold();
			}
			const form = element("form", "queue-editor");
			const field = element("textarea");
			field.value = item.input;
			field.maxLength = 16000;
			field.rows = 3;
			field.setAttribute("aria-label", "编辑排队消息");
			let kept = [...item.attachments];
			const files = element("div", "queue-editor-files");
			const showFiles = () =>
				files.replaceChildren(
					...kept.map((ref) => {
						const chip = element("span", "file-chip", ref.name);
						const remove = button(
							"",
							() => {
								kept = kept.filter(({ id }) => id !== ref.id);
								showFiles();
								field.focus();
							},
							"chip-remove",
						);
						remove.setAttribute("aria-label", `移除 ${ref.name}`);
						remove.title = remove.getAttribute("aria-label");
						remove.append(icon("panel-close"));
						chip.append(remove);
						return chip;
					}),
				);
			showFiles();
			const close = () => {
				editing = undefined;
				actions.hold();
				form.replaceWith(entry.row);
				entry.signature = "";
				update();
				entry.row.querySelector(".queue-edit")?.focus();
			};
			const save = button("保存", () => form.requestSubmit(), "primary");
			save.type = "submit";
			const cancel = button("取消", close, "secondary");
			const footer = element("div", "queue-editor-actions");
			footer.append(cancel, save);
			form.append(field, files, footer);
			form.addEventListener("submit", async (event) => {
				event.preventDefault();
				if (!field.value.trim()) return field.focus();
				if (
					await actions.edit(
						item.id,
						field.value,
						kept.map(({ id }) => id),
					)
				)
					close();
			});
			field.addEventListener("keydown", (event) => {
				if (event.isComposing || event.keyCode === 229) return;
				if (event.key === "Escape") {
					event.preventDefault();
					close();
				} else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
					event.preventDefault();
					form.requestSubmit();
				}
			});
			entry.row.replaceWith(form);
			field.focus();
			field.setSelectionRange(field.value.length, field.value.length);
		}
		function row(item) {
			let entry = rows.get(item.id);
			if (!entry) {
				const node = element("li", "queue-item");
				node.dataset.id = item.id;
				node.draggable = true;
				const grip = icon("grip");
				grip.classList.add("queue-grip");
				// 计划消息与批准消息单独成一轮，标出方式，且不能插话。
				const mode = element("span", "queue-mode");
				const text = element("span", "queue-text");
				const files = element("span", "queue-files");
				const steering = element("span", "queue-steering", "插话中…");
				const steer = button("插话", () => actions.steer(item.id), "quiet queue-steer");
				steer.title = "马上送进正在进行的回复；正在跑的命令会转到后台继续，不会中断";
				// 插话还没送达（如在等子代理），或这条不能插话时，给一个立刻生效的办法。
				const now = button("停止并发送", () => actions.sendNow(item.id), "quiet queue-steer queue-now");
				now.title = "停止正在进行的这一轮，马上发送这一条";
				const edit = button("", () => void editor(entry.item, entry), "quiet icon-button queue-edit");
				edit.setAttribute("aria-label", "编辑");
				edit.title = "编辑";
				edit.append(icon("pencil"));
				const remove = button("", () => actions.remove(item.id), "quiet icon-button");
				remove.setAttribute("aria-label", "删除");
				remove.title = "删除";
				remove.append(icon("trash"));
				const more = button(
					"",
					() => actions.menu(entry.item.id, more, items.indexOf(entry.item), items.length),
					"quiet icon-button",
				);
				more.setAttribute("aria-label", "更多操作");
				more.setAttribute("aria-haspopup", "menu");
				more.title = "更多操作";
				more.append(icon("more"));
				node.append(grip, mode, text, files, steering, steer, now, edit, remove, more);
				// Alt + ↑/↓ 在键盘上调整顺序，与拖动等效。
				node.addEventListener("keydown", (event) => {
					if (!event.altKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
					event.preventDefault();
					move(entry.item.id, event.key === "ArrowUp" ? -1 : 1);
				});
				entry = { row: node, mode, text, files, steering, steer, now, edit, remove, more, signature: "" };
				rows.set(item.id, entry);
			}
			entry.item = item;
			return entry;
		}
		function update(
			view = { items, paused: root.dataset.paused === "true", steerable: root.dataset.steerable === "true" },
		) {
			items = view.items ?? [];
			root.hidden = !items.length;
			root.dataset.paused = String(Boolean(view.paused));
			root.dataset.steerable = String(Boolean(view.steerable));
			title.textContent = `排队 ${items.length} 条`;
			paused.hidden = resume.hidden = !view.paused;
			for (const id of rows.keys()) if (!items.some((item) => item.id === id)) rows.delete(id);
			if (editing && !rows.has(editing)) editing = undefined;
			const nodes = items.map((item, index) => {
				const entry = row(item);
				const signature = JSON.stringify([item, view.steerable, index, items.length]);
				if (entry.signature !== signature) {
					entry.signature = signature;
					const first = item.input.trim().split(/\r?\n/)[0];
					entry.text.textContent = first;
					entry.row.title = item.input;
					entry.files.replaceChildren(
						...(item.attachments.length ? [icon("clip"), document.createTextNode(String(item.attachments.length))] : []),
					);
					entry.files.hidden = !item.attachments.length;
					entry.files.title = item.attachments.map(({ name }) => name).join("、");
					entry.steering.hidden = !item.steering && !item.sending;
					entry.steering.textContent = item.sending ? "正在停止，马上发送…" : "插话中，等这一步结束…";
					// 点名子代理的消息写上所点角色，与计划、批准一样单独成一轮。
					entry.mode.textContent = item.approve
						? "批准计划"
						: [item.spoken && "语音", item.plan && "计划", item.agent && `@${item.agent}`].filter(Boolean).join(" · ");
					entry.mode.hidden = !entry.mode.textContent;
					const alone = Boolean(item.skill || item.plan || item.approve || item.agent || item.spoken);
					entry.steer.hidden = item.steering || item.sending || !view.steerable || alone;
					entry.now.hidden = item.sending || !view.steerable || !(item.steering || alone);
					// 批准消息的原话固定，计划全文在发出时附上，不能编辑。
					entry.edit.hidden = Boolean(item.approve);
					const moving = Boolean(item.steering || item.sending);
					for (const control of [entry.edit, entry.remove, entry.more]) control.disabled = moving;
					entry.row.draggable = !moving;
					entry.row.dataset.steering = String(Boolean(item.steering));
				}
				// 正在编辑的行保留输入框，不被状态推送替换。
				return editing === item.id ? (entry.row.isConnected ? entry.row : list.querySelector(".queue-editor")) : entry.row;
			});
			let cursor = list.firstElementChild;
			for (const node of nodes) {
				if (!node) continue;
				if (node !== cursor) list.insertBefore(node, cursor);
				cursor = node.nextElementSibling;
			}
			while (cursor) {
				const next = cursor.nextElementSibling;
				cursor.remove();
				cursor = next;
			}
		}

		list.addEventListener("dragstart", (event) => {
			const node = event.target.closest?.(".queue-item");
			if (!node) return;
			dragged = node.dataset.id;
			event.dataTransfer.effectAllowed = "move";
			event.dataTransfer.setData("application/x-flower-queue", dragged);
			node.toggleAttribute("data-dragging", true);
		});
		list.addEventListener("dragover", (event) => {
			if (!dragged) return;
			event.preventDefault();
			const target = event.target.closest?.(".queue-item");
			for (const node of list.querySelectorAll("[data-drop]")) if (node !== target) node.removeAttribute("data-drop");
			if (!target || target.dataset.id === dragged) return;
			const box = target.getBoundingClientRect();
			target.dataset.drop = event.clientY < box.top + box.height / 2 ? "before" : "after";
		});
		list.addEventListener("drop", (event) => {
			if (!dragged) return;
			event.preventDefault();
			const target = list.querySelector("[data-drop]");
			if (target) {
				const ids = items.map(({ id }) => id).filter((id) => id !== dragged);
				const index = ids.indexOf(target.dataset.id) + (target.dataset.drop === "after" ? 1 : 0);
				ids.splice(index, 0, dragged);
				reorder(ids);
			}
		});
		list.addEventListener("dragend", () => {
			dragged = undefined;
			for (const node of list.querySelectorAll("[data-drop], [data-dragging]")) {
				node.removeAttribute("data-drop");
				node.removeAttribute("data-dragging");
			}
		});
		update.move = move;
		return update;
	}

	/**
	 * 把选中文字转为 Markdown 引用块并插入到光标处，前后留空行，光标停在引用之后。
	 * @param {string} value 输入框原文
	 * @param {number} start 选区起点
	 * @param {number} end 选区终点
	 * @param {string} text 被引用的文字
	 * @param {number} limit 输入框字数上限
	 * @returns {{value: string, caret: number} | undefined} 插入后的内容与光标；超出上限时为 undefined
	 */
	function quoteInsertion(value, start, end, text, limit) {
		const block = text
			.replace(/\r\n?/g, "\n")
			.trim()
			.split("\n")
			.map((line) => (line ? `> ${line}` : ">"))
			.join("\n");
		const before = value.slice(0, start);
		const lead = !before || before.endsWith("\n\n") ? "" : before.endsWith("\n") ? "\n" : "\n\n";
		const insert = `${lead}${block}\n\n`;
		const next = before + insert + value.slice(end);
		if (next.length > limit) return;
		return { value: next, caret: before.length + insert.length };
	}

	/**
	 * 回复选区工具条：选区完全位于同一条回复的正文内时，在选区末端上方显示「引用」「侧边追问」。
	 * @param {HTMLElement} scroll 会话滚动区域
	 * @param {HTMLElement} toolbar 工具条，按钮带 data-selection="quote|side"
	 * @param {{quote(text: string): void, side(text: string): void}} actions 引用与侧边追问
	 * @returns {{current(): {text: string} | undefined}} 当前有效的回复选区
	 */
	function selectionActions(scroll, toolbar, actions) {
		let frame = 0;
		let picked;
		// 有落在回复里的选区时才随滚动重算位置：流式贴底时每帧都在滚，没有选区时不必每帧读选区。
		let selected = false;
		function current() {
			const selection = document.getSelection();
			if (!selection || selection.isCollapsed || !selection.rangeCount) return;
			const range = selection.getRangeAt(0);
			const holder = (node) =>
				(node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement)?.closest(".markdown-reply");
			const start = holder(range.startContainer);
			const end = holder(range.endContainer);
			const reply = start?.closest(".assistant-message");
			if (!end || !reply || reply !== end.closest(".assistant-message") || !scroll.contains(reply)) return;
			const text = selection.toString().trim();
			return text ? { text, range } : undefined;
		}
		function hide() {
			toolbar.hidden = true;
			picked = undefined;
		}
		function sync() {
			frame = 0;
			picked = current();
			selected = Boolean(picked);
			if (!picked || scroll.hidden) return hide();
			const rects = picked.range.getClientRects();
			const last = rects[rects.length - 1] ?? picked.range.getBoundingClientRect();
			const area = scroll.getBoundingClientRect();
			// 选区末端已滚出会话区时不显示，避免工具条浮在输入区或标题栏上。
			if (last.bottom < area.top || last.top > area.bottom) return hide();
			toolbar.hidden = false;
			const above = last.top - toolbar.offsetHeight - 6;
			const top = above >= area.top ? above : Math.min(last.bottom + 6, area.bottom - toolbar.offsetHeight);
			const left = Math.min(
				Math.max(area.left + 6, last.right - toolbar.offsetWidth / 2),
				area.right - toolbar.offsetWidth - 6,
			);
			toolbar.style.top = `${top}px`;
			toolbar.style.left = `${left}px`;
		}
		const schedule = () => {
			if (!frame) frame = requestAnimationFrame(sync);
		};
		document.addEventListener("selectionchange", schedule);
		scroll.addEventListener(
			"scroll",
			() => {
				if (selected) schedule();
			},
			{ passive: true },
		);
		window.addEventListener("resize", schedule);
		// 按下按钮时保留选区。
		toolbar.addEventListener("mousedown", (event) => event.preventDefault());
		toolbar.addEventListener("click", (event) => {
			const choice = event.target.closest("[data-selection]")?.dataset.selection;
			if (!choice || !picked) return;
			const { text } = picked;
			document.getSelection()?.removeAllRanges();
			hide();
			actions[choice]?.(text);
		});
		document.addEventListener("keydown", (event) => {
			if (event.key === "Escape" && !toolbar.hidden) hide();
		});
		return { current };
	}

	/**
	 * 取光标前正在输入的 @ 查询：@ 位于行首或空白之后，查询中不含空白与 @。
	 * @param {string} value 输入框原文
	 * @param {number} caret 光标位置
	 * @returns {{start: number, query: string} | undefined} @ 的位置与查询
	 */
	function mentionQuery(value, caret) {
		const match = /(^|\s)@([^\s@]{0,80})$/.exec(value.slice(0, caret));
		if (!match) return;
		return { start: caret - match[2].length - 1, query: match[2] };
	}

	/**
	 * 取光标前正在输入的「/」查询：「/」是输入框的第一个字符，光标仍在第一个词里。
	 * @param {string} value 输入框原文
	 * @param {number} caret 光标位置
	 * @returns {{start: number, query: string} | undefined} 「/」的位置与查询
	 */
	function slashQuery(value, caret) {
		const match = /^\/([^\s/]{0,80})$/.exec(value.slice(0, caret));
		if (!match) return;
		return { start: 0, query: match[1] };
	}

	// 没有缓存时等读取的上限（毫秒）：超过后先列出已有的候选，读完再补入。
	const skillGrace = 150;

	/**
	 * 按工作区缓存补全用的列表（技能、子代理）：每次打开菜单在后台重读，读取不挡住其他候选。
	 * 失败时保留旧列表；clear() 之后迟到的结果写在已移出缓存的旧条目上，不会再被读到。
	 * @param {() => Promise<object[]>} loadList 读取当前工作区的列表
	 * @param {() => void} onLoaded 一次读取结束（成功或失败）后调用
	 * @returns {{get(key: string | undefined, fresh: boolean): Promise<{list?: object[], loading?: Promise<void>} | undefined>, clear(): void}}
	 *   取缓存条目（fresh 或没有条目时先在后台读取）与清空
	 */
	function listCache(loadList, onLoaded) {
		const cache = new Map();
		function load(key) {
			const entry = cache.get(key) ?? {};
			cache.set(key, entry);
			if (entry.loading) return;
			entry.loading = Promise.resolve()
				.then(loadList)
				.then(
					(list) => {
						entry.list = list;
					},
					() => {},
				)
				.finally(() => {
					entry.loading = undefined;
					onLoaded();
				});
		}
		return {
			async get(key, fresh) {
				if (key && (fresh || !cache.has(key))) load(key);
				const entry = key ? cache.get(key) : undefined;
				// 打开菜单时还没有缓存，先等读取一小会儿：本地工作区几十毫秒就读完，首屏直接带上、不闪占位行；
				// WSL 等慢的读取到点就先列出其他候选。菜单已显示后继续输入不再等待。
				if (fresh && entry?.loading && !entry.list)
					await Promise.race([entry.loading, new Promise((resolve) => setTimeout(resolve, skillGrace))]);
				return entry;
			},
			clear() {
				cache.clear();
			},
		};
	}

	/**
	 * @ 补全的来源：可点名的子代理在前（给出 agents 时），工作区文件在后，文件按文件名与所在目录两行显示。
	 * @param {object} actions
	 * @param {(query: string) => Promise<string[] | undefined>} actions.search 查询工作区文件
	 * @param {(path: string) => void} actions.pick 选中文件
	 * @param {(path: string) => string} [actions.label] 把附加目录里的路径换成「目录名/相对路径」
	 * @param {object} [actions.agents] 子代理候选：workspace() 当前工作区标识，load() 读取可点名的角色，
	 *   onLoad() 读完时调用，allowed(agent) 当前能否点名（计划模式只能点只读角色），pick(agent) 选中
	 * @returns {object} completionPicker 的来源，另有 clear() 清空子代理缓存
	 */
	function mentionSource(actions) {
		const agents = actions.agents && listCache(actions.agents.load, actions.agents.onLoad);
		// 本次候选里有没有子代理：有时文件也写分组标题，两组才分得清。
		let grouped = false;
		return {
			detect: mentionQuery,
			async search(query, fresh) {
				const [entry, files] = await Promise.all([agents?.get(actions.agents.workspace(), fresh), actions.search(query)]);
				const needle = query.toLocaleLowerCase();
				const roles = (entry?.list ?? [])
					.filter((agent) => actions.agents.allowed(agent))
					.filter((agent) =>
						[agent.name, agent.label, agent.description].some((text) => text.toLocaleLowerCase().includes(needle)),
					)
					.map((agent) => ({ agent }));
				grouped = roles.length > 0;
				if (!files && !roles.length) return undefined;
				return [...roles, ...(files ?? [])];
			},
			describe(item) {
				if (item.agent)
					return {
						name: `@${item.agent.label}`,
						detail: item.agent.description,
						title: item.agent.description,
						group: "子代理",
					};
				const shown = actions.label ? actions.label(item) : item;
				const slash = shown.lastIndexOf("/");
				return {
					name: shown.slice(slash + 1),
					detail: slash > 0 ? shown.slice(0, slash) : "",
					title: shown,
					...(grouped && { group: "文件" }),
				};
			},
			empty: "没有匹配的文件",
			pick: (item) => (item.agent ? actions.agents.pick(item.agent) : actions.pick(item)),
			clear() {
				agents?.clear();
			},
		};
	}

	/**
	 * 「/」菜单的来源：内置命令立即列出，技能按工作区缓存，每次打开菜单都在后台重读。
	 * 技能读取在 WSL 工作区要好几秒，不能挡住命令；读完由 onSkills 通知补全器按当前输入重新筛选。
	 * @param {object} actions
	 * @param {{name: string, label: string, blocked(): string}[]} actions.commands 内置命令，blocked 返回停用原因
	 * @param {() => string | undefined} actions.workspace 当前工作区标识，没有工作区时为空
	 * @param {() => Promise<{id: string, name: string, description: string}[]>} actions.loadSkills 读取当前工作区的可选技能
	 * @param {() => void} actions.onSkills 一次技能读取结束（成功或失败）后调用
	 * @param {(item: {command?: object, skill?: object}) => void} actions.pick 选中命令或技能
	 * @returns {object} completionPicker 的来源，另有 clear() 清空全部缓存
	 */
	function slashSource(actions) {
		// 按工作区保存 { list, loading }：list 是上一次读到的技能，loading 是进行中的读取。
		const skills = listCache(actions.loadSkills, actions.onSkills);
		return {
			detect: slashQuery,
			async search(query, fresh) {
				const entry = await skills.get(actions.workspace(), fresh);
				const needle = query.toLocaleLowerCase();
				const items = actions.commands
					.filter(({ name, label }) => name.startsWith(needle) || label.includes(query))
					.map((command) => ({ command }));
				for (const skill of entry?.list ?? [])
					if ([skill.id, skill.name, skill.description].some((text) => text.toLocaleLowerCase().includes(needle)))
						items.push({ skill });
				// 还没读到技能，或已读到的都不匹配时，用一行占位说明技能还在读；读完再按结果补入或收起。
				if (entry?.loading && (!entry.list || !items.length)) items.push({ loading: true });
				// 没有匹配时不弹出，以「/」开头的普通文字照常发送。
				return items.length ? items : undefined;
			},
			describe({ command, skill, loading }) {
				if (loading) return { name: "正在读取技能…", detail: "", group: "技能", disabled: true };
				if (skill) return { name: `/${skill.name}`, detail: skill.description, group: "技能", title: skill.description };
				const reason = command.blocked();
				return { name: `/${command.name}`, detail: reason || command.label, group: "命令", disabled: Boolean(reason) };
			},
			pick: actions.pick,
			clear() {
				skills.clear();
			},
		};
	}

	/**
	 * 输入框补全：按光标前的文字找到第一个匹配的来源（如 @ 文件、「/」命令与技能），列出候选。
	 * 列表打开时方向键、Enter、Tab 与 Esc 由补全处理，不触发历史召回与发送；输入法组合中不触发。
	 * 来源：detect(value, caret) 返回 {start, query}；search(query, fresh) 返回候选，fresh 表示列表打开后的第一次查询；
	 * describe(item) 返回 {name, detail, title, group, disabled}；pick(item) 在删去输入的查询文字后调用。
	 * @param {HTMLTextAreaElement} input 输入框
	 * @param {HTMLElement} list 候选列表
	 * @param {object[]} sources 补全来源，按顺序匹配
	 * @returns {{close(): void, update(): void}} 关闭列表；来源数据到达后刷新已打开的列表
	 */
	function completionPicker(input, list, sources) {
		let composing = false;
		let current;
		let options = [];
		let nodes = [];
		let active = -1;
		let stamp = 0;
		let timer;
		// 列表刚为某个来源打开、尚未实际查询。连续按键合并查询时保留到真正执行的那次。
		let opening = false;
		window.flowerUI.softScroll(list);
		input.setAttribute("aria-autocomplete", "list");
		input.setAttribute("aria-controls", list.id);
		input.setAttribute("aria-expanded", "false");
		function close() {
			clearTimeout(timer);
			stamp++;
			current = undefined;
			opening = false;
			options = [];
			nodes = [];
			active = -1;
			list.hidden = true;
			list.replaceChildren();
			input.setAttribute("aria-expanded", "false");
			input.removeAttribute("aria-activedescendant");
		}
		function highlight(index) {
			active = index;
			for (const [position, node] of nodes.entries()) node.setAttribute("aria-selected", String(position === index));
			const node = nodes[index];
			if (!node) return input.removeAttribute("aria-activedescendant");
			input.setAttribute("aria-activedescendant", node.id);
			node.scrollIntoView({ block: "nearest" });
		}
		function show(items, source, keep) {
			if (!items) return close();
			options = items;
			list.hidden = false;
			input.setAttribute("aria-expanded", "true");
			const children = [];
			let group;
			nodes = items.map((item, index) => {
				const view = source.describe(item);
				// 分组标题只是说明，不是候选项，方向键跳过它。
				if (view.group && view.group !== group) {
					group = view.group;
					const heading = element("div", "mention-group", group);
					heading.setAttribute("role", "presentation");
					children.push(heading);
				}
				const option = element("div", "mention-option");
				option.id = `mention-option-${index}`;
				option.setAttribute("role", "option");
				if (view.title) option.title = view.title;
				if (view.disabled) option.setAttribute("aria-disabled", "true");
				option.append(element("span", "mention-name", view.name), element("span", "mention-path", view.detail ?? ""));
				children.push(option);
				return option;
			});
			list.replaceChildren(...(items.length ? children : [element("div", "mention-empty", source.empty)]));
			// 方向键可以停在停用项上，保持高亮时按名称找回，不论它是否可选。
			const kept = keep === undefined ? -1 : items.findIndex((item) => source.describe(item).name === keep);
			highlight(kept >= 0 ? kept : items.findIndex((item) => !source.describe(item).disabled));
		}
		/**
		 * 按光标前的文字重新匹配来源并查询。
		 * @param {string} [keep] 结果中仍有同名候选时保持高亮在它上面，缺省高亮第一个可选项
		 * @param {number} [wait] 查询前等待的毫秒数：输入时合并连续按键，来源数据到达时立即重查
		 * @returns {void}
		 */
		function refresh(keep, wait = 120) {
			if (composing) return;
			const caret = input.selectionStart;
			let next;
			const source =
				input.selectionStart === input.selectionEnd &&
				sources.find((candidate) => (next = candidate.detect(input.value, caret)));
			if (!source) return close();
			if (current?.source !== source) opening = true;
			current = { ...next, source };
			clearTimeout(timer);
			const ticket = ++stamp;
			// 连续输入时合并查询，迟到的结果按序号丢弃。
			timer = setTimeout(async () => {
				const fresh = opening;
				opening = false;
				let items;
				try {
					items = await source.search(next.query, fresh);
				} catch {
					items = [];
				}
				if (ticket === stamp) show(items, source, keep);
			}, wait);
		}
		/**
		 * 来源的数据到达后（如技能读完），按当前输入重新查询并保持原高亮项。
		 * 列表已关闭（Esc、发送、光标移走）时不重新打开。
		 * @returns {void}
		 */
		function update() {
			if (list.hidden || !current) return;
			refresh(options[active] && current.source.describe(options[active]).name, 0);
		}
		function choose(index) {
			const item = options[index];
			if (!item || !current || current.source.describe(item).disabled) return;
			const { start, source } = current;
			input.value = input.value.slice(0, start) + input.value.slice(input.selectionStart);
			input.setSelectionRange(start, start);
			close();
			input.dispatchEvent(new Event("input", { bubbles: true }));
			source.pick(item);
		}
		input.addEventListener("input", () => refresh());
		input.addEventListener("compositionstart", () => {
			composing = true;
			close();
		});
		input.addEventListener("compositionend", () => {
			composing = false;
			refresh();
		});
		input.addEventListener("blur", close);
		input.addEventListener("keyup", (event) => {
			if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) refresh();
		});
		// 输入区被插件替换时，插件编辑器只移了光标（ui/kernel/slots.js 的 api.sync）：按新光标重查。
		input.addEventListener("flower-caret", () => refresh());
		// 捕获阶段先于输入框的普通按键监听执行，列表打开时截获导航与确认键。
		input.addEventListener(
			"keydown",
			(event) => {
				if (list.hidden || event.isComposing || composing || event.keyCode === 229) return;
				const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
				const confirm = (event.key === "Enter" || event.key === "Tab") && !event.shiftKey;
				if (step === undefined && !confirm && event.key !== "Escape") return;
				event.preventDefault();
				event.stopImmediatePropagation();
				if (step !== undefined) {
					if (options.length) highlight((active + step + options.length) % options.length);
				} else if (confirm && options.length) choose(active);
				else close();
			},
			{ capture: true },
		);
		list.addEventListener("mousedown", (event) => event.preventDefault());
		list.addEventListener("click", (event) => {
			const option = event.target.closest(".mention-option");
			if (option) choose(nodes.indexOf(option));
		});
		return { close, update };
	}

	/** 将毫秒耗时格式化为中文时长。@param {number} ms 毫秒 @returns {string} 如「2 分 13 秒」 */
	function duration(ms) {
		const seconds = Math.max(1, Math.round(ms / 1000));
		if (seconds < 60) return `${seconds} 秒`;
		const minutes = Math.floor(seconds / 60);
		if (minutes < 60) return seconds % 60 ? `${minutes} 分 ${seconds % 60} 秒` : `${minutes} 分`;
		return minutes % 60 ? `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分` : `${Math.floor(minutes / 60)} 小时`;
	}

	/**
	 * 每次语音通话从什么时候到什么时候，记在它的第一轮上。
	 * @param {object[]} records 按先后排的请求记录
	 * @returns {Map<string, {from: number, to: number, talked: boolean}>} 通话第一轮的请求 ID → 起止时刻，talked 为有说完的一问一答
	 */
	function callSpans(records) {
		const spans = new Map();
		const firsts = new Map();
		for (const { requestId, spoken, runId, startedAt, endedAt } of records) {
			if (!spoken || !startedAt) continue;
			// 交给它做的事常常挂断以后才做完，只算到开始；补记的一问一答（没有运行编号）算到说完。
			const to = runId ? startedAt : endedAt;
			const span = spans.get(firsts.get(spoken.call));
			if (span) Object.assign(span, { to: Math.max(span.to, to), talked: span.talked || !runId });
			else {
				firsts.set(spoken.call, requestId);
				spans.set(requestId, { from: startedAt, to, talked: !runId });
			}
		}
		return spans;
	}

	// 自动重试前的失败原因，与 Main 的失败类别对应。
	const retryReasons = { network: "连接中断", timeout: "连接超时", rate: "请求过于频繁", unavailable: "服务暂不可用" };

	/**
	 * 自动重试的等待说明，显示在运行中回复的状态处。
	 * @param {{attempt: number, reason: string, until: number}} retry 第几次重试、失败类别与开始重试的时刻
	 * @param {number} now 当前时刻
	 * @returns {string} 如「服务暂不可用，3 秒后第 1 次重试」；等待结束后为「正在第 1 次重试」
	 */
	function retryLabel(retry, now) {
		const seconds = Math.ceil((retry.until - now) / 1000);
		if (seconds <= 0) return `正在第 ${retry.attempt} 次重试`;
		return `${retryReasons[retry.reason] ?? "请求未完成"}，${seconds} 秒后第 ${retry.attempt} 次重试`;
	}

	/** 按工具统计摘要计数。@param {object[]} steps 工具步骤 @returns {string} 如「读取 3 个文件、分析 1 个工作簿」 */
	function stepCounts(steps) {
		const counts = new Map();
		for (const { toolName } of steps) {
			const key = toolActions[toolName] ? toolName : "";
			counts.set(key, (counts.get(key) ?? 0) + 1);
		}
		return [...counts]
			.map(([toolName, count]) => {
				if (!toolName) return `另外 ${count} 项`;
				const [, , action, unit] = toolActions[toolName];
				return `${action} ${count} ${unit}`;
			})
			.join("、");
	}

	// 目标不是文件路径的工具，展示时不按 / 截取最后一级。
	const plainTargets = new Set([
		"run_command",
		"search_files",
		"find_files",
		"command_job",
		"subagent",
		"read_web_page",
		"web_search",
		"browser",
		"computer",
		"app",
		"memory",
		"ask_partner",
	]);
	/** 展示用目标只保留最后一级，完整路径放在悬停提示。@param {object} step 工具步骤 @returns {string} 目标名 */
	const targetName = ({ toolName, target }) => {
		if (!plainTargets.has(toolName)) return target?.split("/").at(-1) ?? "";
		// 命令的目标是带换行的原文，标题里压成一行；完整的点开看。
		return toolName === "run_command" ? (target ?? "").replace(/\s+/g, " ").slice(0, 200) : (target ?? "");
	};

	/**
	 * 一步的一句话：模型写了说明的用说明，否则是动作加目标。
	 * @param {object} step 工具步骤 @param {string} verb 动作 @param {boolean} running 是否正在进行
	 * @returns {string} 如「正在查看最近三次提交」「已读取 notes.txt」
	 */
	const stepWords = (step, verb, running) => {
		if (!step.label) return `${verb} ${targetName(step)}`.trim();
		return running && !step.label.startsWith("正在") ? `正在${step.label}` : step.label;
	};

	/** 步骤的一句话，如「正在读取 notes.txt」，已结束的为「已读取 notes.txt」。@param {object} step 工具步骤 @returns {string} 文案 */
	const stepProgress = (step) =>
		stepWords(step, (toolActions[step.toolName] ?? otherAction)[step.endedAt ? 1 : 0], !step.endedAt);

	// 运行中展开区最多列出的行数（只裁展示，计数、合并与思考的位置仍按全部步骤）。
	const recentRows = 5;
	// 消息视图的署名：插件替换或撤下 message-header 时逐个重画，主会话、侧边追问等共用消息视图的地方都在内。
	// 视图销毁时注销；暂时移出页面的跳过并注销，重新显示时由 update 按版本补画。
	const signatures = new Set();
	let watchingSignatures = false;

	/** 第一次创建消息视图时订阅署名替换的登记变化（视图模块在本脚本之后载入）。@returns {void} */
	function watchSignatures() {
		if (watchingSignatures || !window.flowerViews) return;
		watchingSignatures = true;
		window.flowerViews.watch("message-header", () => {
			for (const entry of signatures) {
				if (entry.host.isConnected) entry.paint();
				else signatures.delete(entry);
			}
		});
	}
	// 主会话回复的插件扩展（ctx.messages）：插件按钮与代码块渲染在登记变化时逐条重画，注销与补画同署名。
	const extended = new Set();
	let watchingExtensions = false;

	/** 第一次创建开启扩展的消息视图时订阅回复扩展的登记变化（扩展模块在本脚本之后载入）。@returns {void} */
	function watchExtensions() {
		if (watchingExtensions || !window.flowerMessages) return;
		watchingExtensions = true;
		window.flowerMessages.watch(() => {
			for (const entry of extended) {
				if (entry.host.isConnected) entry.paint();
				else extended.delete(entry);
			}
		});
	}
	// 运行中的步骤计时：共用一个每秒计时器，只刷新显示在页面上的；移出页面或藏起（群聊、右栏、管理页盖住会话）即注销，
	// 藏起期间可能收不到终态，不留着空转；重新显示时视图重绘（update）再登记。没有登记项时停掉。
	const clocks = new Set();
	let clockTimer = 0;

	/** 每秒刷新一次显示中的计时。@returns {void} */
	function tickClocks() {
		for (const clock of clocks) {
			if (clock.node.isConnected && clock.node.getClientRects().length) clock.show();
			else clocks.delete(clock);
		}
		if (!clocks.size) {
			clearInterval(clockTimer);
			clockTimer = 0;
		}
	}

	/**
	 * 登记或注销一个计时。
	 * @param {{node: HTMLElement, show: () => void}} clock 计时所在节点与刷新函数
	 * @param {boolean} on 是否在运行
	 * @returns {void}
	 */
	function watchClock(clock, on) {
		if (on) clocks.add(clock);
		else clocks.delete(clock);
		if (clocks.size && !clockTimer) clockTimer = setInterval(tickClocks, 1000);
		else if (!clocks.size && clockTimer) {
			clearInterval(clockTimer);
			clockTimer = 0;
		}
	}

	// 正文停下这么久还没有新字，就当作在等模型的下一步，不再写「正在回复」。
	const replyPause = 2000;
	// 等模型回复超过这么久时说明是模型慢，免得以为卡住了。
	const slowReply = 30_000;
	// 提问超过这么多字或行时先收起，免得粘贴的一大段把回复挤到几屏以外。
	const longInput = { chars: 800, lines: 16 };
	// 首包前等过这么久才写出时长：平时一两秒就有，写了反而闪一下。
	const quietWait = 10_000;

	/**
	 * 运行中此刻在做什么、从什么时候开始。两步之间也要写明在等什么：只写「已执行几步」看起来像做完了。
	 * @param {object[]} steps 工具步骤
	 * @param {object} record 所属请求
	 * @param {string} [waiting] 没有进行中的步骤时的说法，如「正在思考」「等待子代理回报」
	 * @returns {{text: string, since?: number}} 说法与开始时刻
	 */
	function activity(steps, record, waiting) {
		const current = steps.findLast(({ endedAt }) => !endedAt);
		if (current) {
			const [doing] = toolActions[current.toolName] ?? otherAction;
			return { text: stepWords(current, doing, true), since: current.startedAt };
		}
		// 本轮的全部步骤（含不在这里列出的，如提问）都算：等的是最后一件事之后的回复。
		const since = Math.max(
			record.startedAt ?? 0,
			record.textAt ?? 0,
			...(record.steps ?? steps).map(({ endedAt }) => endedAt ?? 0),
		);
		if (waiting) return { text: waiting, since: waiting === "正在思考" ? record.thinkingSince : since || undefined };
		if (record.status === "cancelling") return { text: "正在停止" };
		if (record.textAt && Date.now() - record.textAt < replyPause) return { text: "正在回复" };
		if (!since) return { text: "等模型回复" };
		return { text: Date.now() - since > slowReply ? "等模型回复，这次响应较慢" : "等模型回复", since };
	}

	/**
	 * 渲染工具步骤与思考：运行中展开显示当前动作、这一步的用时、总步数与最近几行，结束后折叠为耗时与动作计数。
	 * @param {{brief?: boolean}} [options] brief 为夹在两条进展之间的一段：始终先收起，标题只写做了几步，不计时，展开列出全部
	 * @returns {object} 节点与更新接口
	 */
	function toolSteps({ brief = false } = {}) {
		const node = element("details", "step-list");
		// 夹在进展之间的不带公开标记：给执行过程加框的皮肤框住的是外面那一层，里面再框会一层套一层。
		if (brief) node.classList.add("step-brief");
		else node.dataset.part = "step-list";
		const summary = element("summary");
		const title = element("span", "step-title");
		const clock = element("span", "step-clock");
		const spinner = element("span", "session-indicator step-spinner");
		spinner.dataset.indicator = "running";
		spinner.setAttribute("aria-hidden", "true");
		const total = element("span", "step-total");
		// 收起时也看得到命令的最新一行输出；展开时列表里有，不重复。
		const latest = element("span", "step-latest");
		summary.append(spinner, title, clock, total, latest);
		const list = element("ol");
		node.append(summary, list);
		let previous = "";
		let active;
		// 运行中的步骤、请求与说法，每秒据此刷新标题；不在运行时为空。
		let live;
		const expanded = new Set();
		// 正在进行的这一段思考：列表最后一行，只占一行写最新一句，展开看原文。节点留着原地更新，想完后由「思考 N 秒」那一行接替。
		const thinking = element("li");
		thinking.dataset.state = "thinking";
		thinking.dataset.part = "thinking";
		const sentence = element("span", "step-what");
		const thought = element("div", "step-thought-text");
		let thinkingAt;

		/**
		 * 更新正在进行的思考。原文每秒变几次，只改文字，不重画列表。
		 * @param {object} record 所属请求，reasoning 为最新一句，thinking 为这一段原文
		 * @param {number | undefined} index 它在列表里的行序号；没在思考时为空
		 * @returns {void}
		 */
		function showThinking(record, index) {
			if (index === undefined) {
				thinkingAt = undefined;
				thinking.remove();
				return;
			}
			if (thinkingAt !== index) {
				// 按行序号记展开状态，想完换成普通的思考行后仍是展开的。
				thinkingAt = index;
				thinking.replaceChildren(fold(index, [element("span", "step-label", "思考中"), sentence], thought));
			}
			if (thinking.parentNode !== list || thinking.nextSibling) list.append(thinking);
			if (sentence.textContent !== record.reasoning) sentence.textContent = record.reasoning;
			const text = record.thinking?.trim() || record.reasoning;
			if (thought.textContent !== text) thought.textContent = text;
		}

		/** 刷新此刻在做什么、这一步的用时与合计。@returns {void} */
		function showClock() {
			const put = (target, text) => {
				if (target.textContent !== text) target.textContent = text;
			};
			if (!live) {
				for (const target of [clock, total, latest]) put(target, "");
				return;
			}
			const { steps, record, waiting } = live;
			const { text, since } = activity(steps, record, waiting);
			put(title, text);
			put(clock, since ? `· ${duration(Date.now() - since)}` : "");
			put(total, steps.length > 1 ? `共 ${steps.length} 步 · ${duration(Date.now() - record.startedAt)}` : "");
			put(
				latest,
				steps
					.findLast(({ endedAt }) => !endedAt)
					?.output?.trim()
					.split("\n")
					.at(-1) ?? "",
			);
		}
		const ticking = { node, show: showClock };
		/**
		 * 运行中每秒刷新标题与计时；结束时注销，节点移出页面或藏起后由共用计时器注销。
		 * @param {{steps: object[], record: object, waiting?: string} | undefined} next 运行中的内容，不在运行时为空
		 * @returns {void}
		 */
		function runClock(next) {
			live = next;
			spinner.toggleAttribute("hidden", !live);
			node.toggleAttribute("data-running", Boolean(live));
			showClock();
			watchClock(ticking, Boolean(live));
		}
		return {
			node,
			/**
			 * 按最新步骤重绘。
			 * @param {object[]} steps 工具步骤
			 * @param {object} record 所属请求，thoughts 为已结束的思考
			 * @param {string} [waiting] 运行中没有进行中的步骤时的标题，如等待子代理回报
			 * @returns {void}
			 */
			update(steps, record, waiting) {
				const thoughts = record.thoughts ?? [];
				const running = activeStatuses.has(record.status);
				const reasoning = record.status === "running" && !record.awaitingAnswer && Boolean(record.reasoning);
				// 计时在判断是否重绘之前处理：视图移出页面后计时已停，重新挂上时即使内容没变也要接着走。
				runClock(running && !brief && record.startedAt ? { steps, record, waiting } : undefined);
				// 思考原文可能很长，只用段数、末段长度与各段时长判断是否变化。
				const key = JSON.stringify([
					steps,
					record.status,
					record.startedAt,
					record.endedAt,
					waiting,
					thoughts.length,
					thoughts.at(-1)?.text.length,
					thoughts.map(({ ms }) => ms ?? 0),
					reasoning,
				]);
				if (previous === key) {
					if (reasoning) showThinking(record, thinkingAt);
					return;
				}
				previous = key;
				node.hidden = steps.length === 0 && thoughts.length === 0 && !reasoning;
				// 只在运行与结束之间切换时改变展开状态，保留用户手动展开或收起的选择。
				if (!brief && active !== running) node.open = running;
				active = running;
				if (brief) title.textContent = stepCounts(steps) || `思考 ${Math.max(thoughts.length, 1)} 段`;
				else if (running) {
					// 还没有开始时刻（排队中）时不计时，只写说法。
					if (!live) title.textContent = activity(steps, record, waiting).text;
				} else {
					const counts = [stepCounts(steps), thoughts.length ? `思考 ${thoughts.length} 段` : ""];
					title.textContent = `${endingLabel(record)} · ${counts.filter(Boolean).join("、")}`;
				}
				const rows = timeline(steps, thoughts, record.steps ?? steps, running);
				// 正在进行的思考和「前面还有几项」都算一行：满了以后总行数不变，步骤框不会忽高忽低。
				const lines = rows.length + (reasoning ? 1 : 0);
				const skipped = running && !brief && lines > recentRows ? lines - recentRows + 1 : 0;
				list.replaceChildren(
					...(skipped ? [element("li", "step-more", `前面还有 ${skipped} 项，结束后可查看全部`)] : []),
					...rows.slice(skipped).map((item, offset) => {
						const index = skipped + offset;
						const line = element("li");
						if (item.thought) {
							// 思考：标题写用了多久（本次运行里记下的；重启或重读旧会话时没有），一行预览，展开看原文。
							line.dataset.state = "thought";
							const body = element("div", "step-thought-text", item.thought.text);
							const preview = item.thought.text.replace(/\s+/g, " ").slice(0, 200);
							const label = item.thought.ms ? `思考 ${duration(item.thought.ms)}` : "思考";
							line.append(fold(index, [element("span", "step-label", label), element("span", "step-what", preview)], body));
							return line;
						}
						const [doing, done, action, unit = "项"] = toolActions[item.toolName] ?? otherAction;
						const { state } = item;
						const verb = state === "running" ? doing : state === "done" ? done : action;
						line.dataset.state = state;
						const status = element("span", "step-state", stepStates[state] ?? "");
						if (item.steps.length === 1) {
							const [step] = item.steps;
							const what = element("span", "step-what", stepWords(step, verb, state === "running"));
							// 标题写的是说明，或原文有好几行、放不下时，点开看命令原文。
							const folded =
								step.toolName === "run_command" && step.target && (step.label || step.target !== targetName(step));
							if (step.target && !folded) what.title = step.target;
							// 命令步骤写明退出码与用时，运行中显示最后几行输出。
							if (step.note) status.textContent = [status.textContent, step.note].filter(Boolean).join(" · ");
							// 自动编辑下由 AI 审核放行的命令与 MCP 调用，悬停看理由；只在本次运行中显示。
							const head = [what, reviewedTag(step), status].filter(Boolean);
							if (folded) line.append(fold(index, head, element("pre", "step-command", step.target)));
							else line.append(...head);
							if (step.output && state === "running") line.append(element("pre", "step-output", step.output));
							return line;
						}
						// 多步一组：标题写数量与名称，展开列出完整路径。
						const names = groupNames(item.steps).join("、");
						const head = verb ? `${verb} ${item.steps.length} ${unit}：${names}` : names;
						const paths = element("ul");
						paths.append(
							...item.steps.map((step) => {
								const row = element("li", "", [step.target || targetName(step), step.note].filter(Boolean).join(" — "));
								const tag = reviewedTag(step);
								if (tag) row.append(" ", tag);
								return row;
							}),
						);
						// 组内有 AI 放行的步骤时，标题行也标一下，收起时也能看到。
						const reviewed = item.steps.filter((step) => toolReviews.has(step.toolCallId)).length;
						const groupTag =
							reviewed &&
							element("span", "tool-reviewed", reviewed === item.steps.length ? "AI 已审核" : `AI 已审核 ${reviewed} 条`);
						if (groupTag) groupTag.title = "展开查看各条的审核理由";
						line.append(fold(index, [element("span", "step-what", head), groupTag, status].filter(Boolean), paths));
						return line;
					}),
				);
				showThinking(record, reasoning ? rows.length : undefined);
			},
			/** 这一段改由进展视图显示：藏起并停掉计时。@returns {void} */
			clear() {
				runClock(undefined);
				previous = "";
				node.hidden = true;
			},
		};

		/**
		 * 可展开的一行。展开状态按行序号保留，运行中刷新列表时不收起。
		 * @param {number} index 行序号
		 * @param {HTMLElement[]} head 标题内容
		 * @param {HTMLElement} content 展开内容
		 * @returns {HTMLDetailsElement} 行
		 */
		function fold(index, head, content) {
			const node = element("details", "step-group");
			const title = element("summary");
			title.append(...head);
			node.append(title, content);
			node.open = expanded.has(index);
			node.addEventListener("toggle", () => {
				if (node.open) expanded.add(index);
				else expanded.delete(index);
			});
			return node;
		}
	}

	/**
	 * 按发生顺序排出思考与步骤：思考插在其后第一次工具调用之前；相邻的同类、同状态步骤合为一组，
	 * 连续查看多个目录只占一行，进行中、出错的步骤与已完成的分开，思考也会把前后的步骤隔开。
	 * @param {object[]} steps 要显示的步骤
	 * @param {{after: number, text: string}[]} thoughts 思考，after 为其前已有的工具调用次数
	 * @param {object[]} all 本轮全部步骤，用于换算被隐藏步骤之后的位置
	 * @param {boolean} running 所属请求是否仍在运行
	 * @returns {object[]} 行：思考 `{thought}` 或步骤组 `{toolName, state, steps}`
	 */
	function timeline(steps, thoughts, all, running) {
		const order = new Map(all.map(({ toolCallId }, index) => [toolCallId, index]));
		const items = [];
		let next = 0;
		for (const step of steps) {
			const position = order.get(step.toolCallId) ?? all.length;
			while (next < thoughts.length && thoughts[next].after <= position) items.push({ thought: thoughts[next++] });
			const state = step.endedAt ? (step.isError ? "error" : "done") : running ? "running" : "stopped";
			const last = items.at(-1);
			// 带说明的命令各占一行：合成一组后说明会挤在标题里，看不出每条做了什么。
			const alike = last && !last.thought && last.toolName === step.toolName && last.state === state;
			if (alike && !step.label && !last.steps[0].label) last.steps.push(step);
			else items.push({ toolName: step.toolName, state, steps: [step] });
		}
		while (next < thoughts.length) items.push({ thought: thoughts[next++] });
		return items;
	}

	/**
	 * 把一轮按插话分成几段：每条插话送达以后开始的步骤与思考归下一段，各段自己计时，前面几段都算做完了。
	 * 步骤按开始时刻分；拿不到送达时刻时全部留在第一段。
	 * @param {object} record 请求记录
	 * @returns {object[]} 各段的请求记录，比插话多一段；没有插话时就是原来的记录
	 */
	function stretches(record) {
		const steers = record.steers ?? [];
		if (!steers.length) return [record];
		const all = record.steps ?? [];
		let from = 0;
		return [undefined, ...steers].map((steer, index) => {
			const next = steers[index];
			const cut = next ? all.findIndex(({ startedAt }) => startedAt >= next.at) : -1;
			const start = from;
			from = cut < 0 ? all.length : Math.max(start, cut);
			return {
				...record,
				steps: all.slice(start, from),
				thoughts: (record.thoughts ?? [])
					.filter((item) => (item.steers ?? 0) === index)
					.map((item) => ({ ...item, after: item.after - start })),
				startedAt: steer?.at ?? record.startedAt,
				// 「已带入子代理结果」说的是整轮开头，只在第一段。
				...(index && { subagentResults: undefined }),
				...(next && { status: "succeeded", endedAt: next.at, reasoning: "", thinking: "" }),
			};
		});
	}

	/**
	 * 插话把回复正文切在哪几处，按先后不倒退。
	 * @param {object[]} steers 插话 @param {string} full 回复全文 @returns {number[]} 与插话一一对应的位置，拿不到的算在末尾
	 */
	function steerCuts(steers, full) {
		let last = 0;
		return steers.map(({ textOffset }) => {
			last = Math.min(Math.max(last, Number.isSafeInteger(textOffset) ? textOffset : full.length), full.length);
			return last;
		});
	}

	/**
	 * 把一段回复按先后切开：中途说的话与前后的步骤交替排，最后一次工具调用之后的文字是这一段的答复。
	 * 步骤没有记下位置的旧记录切不开，全部文字都算答复，照旧显示。
	 * @param {object} part 这一段的请求记录 @param {string} full 回复全文 @param {number} from 这一段正文的起点 @param {number} to 终点
	 * @returns {{pieces: ({text: string} | {steps: object[], start: number})[], told: number, answer: string}}
	 *   过程各节（start 为第一步在这一段里的序号）、进展条数与答复
	 */
	function splitWork(part, full, from, to) {
		const pieces = [];
		let cursor = from;
		let told = 0;
		let block;
		for (const [index, step] of (part.steps ?? []).entries()) {
			const at = Number.isSafeInteger(step.textOffset) ? Math.min(Math.max(step.textOffset, cursor), to) : cursor;
			const text = full.slice(cursor, at).trim();
			if (text) {
				pieces.push({ text });
				told++;
				block = undefined;
				cursor = at;
			}
			if (!block) {
				block = { steps: [], start: index };
				pieces.push(block);
			}
			block.steps.push(step);
		}
		return { pieces, told, answer: full.slice(cursor, to).replace(/^\n+/, "") };
	}

	/**
	 * 有进展的一段执行过程：运行中按先后平铺进展与收起的步骤；整轮完成后收成一行，点开看全部。
	 * 没完成的（取消、失败）保持展开，已经说过的看得到。
	 * @param {(root: HTMLElement) => object} markdown 建立一条进展的正文视图
	 * @returns {{node: HTMLElement, update: Function, dispose(): void}} 节点与更新接口
	 */
	function workLog(markdown) {
		const node = element("details", "step-process");
		node.hidden = true;
		node.open = true;
		const summary = element("summary");
		const title = element("span", "step-title");
		summary.append(title);
		const body = element("div", "step-process-body");
		node.append(summary, body);
		const shown = [];
		let state;
		const drop = ({ node: old, view }) => {
			view.dispose?.();
			old.remove();
		};
		const make = (told) => {
			if (!told) {
				const steps = toolSteps({ brief: true });
				return { told, node: steps.node, view: steps };
			}
			const words = element("div", "message-text markdown-reply message-progress");
			words.dataset.part = "message-progress";
			return { told, node: words, view: markdown(words) };
		};
		return {
			node,
			/**
			 * @param {object[]} pieces 过程各节，没有时藏起 @param {object} part 这一段的请求记录 @param {(steps: object[]) => object[]} listed 去掉由卡片展示的步骤
			 * @param {string} status 整轮的状态 @param {number} told 进展条数
			 */
			update(pieces, part, listed, status, told) {
				node.toggleAttribute("hidden", !pieces.length);
				for (const [index, piece] of pieces.entries()) {
					const words = piece.text !== undefined;
					if (shown[index] && shown[index].told !== words) shown.splice(index).forEach(drop);
					if (!shown[index]) {
						shown.push(make(words));
						body.append(shown[index].node);
					}
					if (words) {
						shown[index].view.update(piece.text, true);
						continue;
					}
					const last = !pieces.slice(index + 1).some(({ steps }) => steps);
					const end = last ? Number.POSITIVE_INFINITY : piece.start + piece.steps.length;
					shown[index].view.update(listed(piece.steps), {
						...part,
						steps: piece.steps,
						thoughts: (part.thoughts ?? [])
							.filter(({ after }) => after >= piece.start && after < end)
							.map((item) => ({ ...item, after: item.after - piece.start })),
						// 正在进行的思考只跟在最后一节步骤后面；后面已经又说了话时由末尾那一行写明。
						...(index < pieces.length - 1 && { reasoning: "", thinking: "" }),
					});
				}
				shown.splice(pieces.length).forEach(drop);
				if (!pieces.length) return;
				const finished = !activeStatuses.has(status);
				if (state !== status) {
					state = status;
					// 只在状态变化时收放，之后用户自己展开或收起的不动。
					node.open = status !== "succeeded";
					summary.toggleAttribute("hidden", !finished);
					// 平铺时不带标记：给执行过程加框的皮肤只框收成一行之后的。
					if (finished) node.dataset.part = "step-list";
					else delete node.dataset.part;
				}
				if (!finished) return;
				const count = listed(part.steps).length;
				const text = `${endingLabel(part)} · ${told} 条进展${count ? `、${count} 步` : ""}`;
				if (title.textContent !== text) title.textContent = text;
			},
			dispose: () => shown.splice(0).forEach(drop),
		};
	}

	/** 结束后的说法与用时。@param {object} record 请求记录 @returns {string} 如「已处理 9 分 44 秒」 */
	function endingLabel(record) {
		const ending = endings[record.status] ?? "已结束";
		const spent = record.startedAt && record.endedAt ? ` ${duration(record.endedAt - record.startedAt)}` : "";
		return ending.endsWith("耗时") && !spent ? ending.slice(0, -3) : `${ending}${spent}`;
	}

	/** 组内名称：重名的目标（如多个 src）带上一级目录以便区分。@param {object[]} steps 组内步骤 @returns {string[]} 名称 */
	function groupNames(steps) {
		const names = steps.map(targetName);
		return steps.map(({ target }, index) => {
			const repeated = names.indexOf(names[index]) !== names.lastIndexOf(names[index]);
			return repeated && target ? target.split("/").slice(-2).join("/") : names[index];
		});
	}

	/**
	 * 回复末尾的运行状态：上面已有正文或插话时，执行过程那一行离得远，在读到的最后一行也写明在做什么。
	 * @returns {{node: HTMLElement, update(steps: object[], record: object, on: boolean, waiting?: string, total?: {steps: number, since?: number}): void}}
	 *   节点与更新接口，total 为整轮的步数与开始时刻：有进展时步骤都收起了，总数写在这一行右端
	 */
	function liveLine() {
		const node = element("p", "reply-live");
		const spinner = element("span", "session-indicator step-spinner");
		spinner.dataset.indicator = "running";
		const label = element("span", "reply-live-text");
		const spent = element("span", "reply-live-clock");
		const sum = element("span", "reply-live-total");
		// 标题行的状态已播报「运行中」，这里每秒在变，不再读一遍。
		node.setAttribute("aria-hidden", "true");
		node.append(spinner, label, spent, sum);
		node.hidden = true;
		let current;
		let whole;
		const clock = {
			node,
			show() {
				if (!current) return;
				const { text, since } = activity(...current);
				if (label.textContent !== text) label.textContent = text;
				const time = since ? ` · ${duration(Date.now() - since)}` : "";
				if (spent.textContent !== time) spent.textContent = time;
				const count = whole?.steps && whole.since ? `共 ${whole.steps} 步 · ${duration(Date.now() - whole.since)}` : "";
				if (sum.textContent !== count) sum.textContent = count;
			},
		};
		return {
			node,
			update(steps, record, on, waiting, total) {
				current = on ? [steps, record, waiting] : undefined;
				whole = total;
				node.toggleAttribute("hidden", !on);
				clock.show();
				watchClock(clock, on);
			},
		};
	}

	/** 交付卡片的元信息文案。@param {object} [summary] 宿主返回的元信息 @returns {string} 如「2 个工作表 · 1,024 行」 */
	function artifactMeta(summary) {
		if (summary?.kind === "xlsx") return `${summary.sheets} 个工作表 · ${summary.rows.toLocaleString("zh-CN")} 行`;
		if (summary?.kind === "md") return `约 ${summary.chars.toLocaleString("zh-CN")} 字`;
		return "";
	}

	function deliverables(open, preview, menu, info) {
		const node = element("section", "deliveries");
		const files = element("div", "deliveries");
		node.append(element("h3", "", "交付文件"), files);
		let previous = "";
		return {
			node,
			update(paths) {
				const key = JSON.stringify(paths);
				if (key === previous) return;
				previous = key;
				node.hidden = paths.length === 0;
				files.replaceChildren(
					...paths.map((path) => {
						const name = path.split(/[\\/]/).at(-1) || path;
						const workbook = /\.xlsx$/i.test(name);
						const row = element("div", "deliverable");
						const kind = element("span", "document-icon", workbook ? "XLSX" : "MD");
						const title = element("span", "document-name", name);
						title.title = path;
						// 元信息异步读取，失败或文件已删除时不显示。
						const meta = element("span", "document-meta");
						meta.hidden = true;
						void info?.(path).then((summary) => {
							meta.textContent = artifactMeta(summary);
							meta.hidden = !meta.textContent;
						});
						const control = button("打开 ↗", () => open(path));
						control.setAttribute(
							"aria-label",
							workbook ? "打开汇总工作簿" : name === "核对报告.md" ? "打开核对报告" : "打开分析报告",
						);
						const inspect = button("预览", (event) => preview(path, event.currentTarget));
						inspect.setAttribute(
							"aria-label",
							workbook ? "预览汇总工作簿" : name === "核对报告.md" ? "预览核对报告" : "预览分析报告",
						);
						row.append(kind, title, meta, inspect, control);
						// 右键或菜单键提供预览、在文件夹中显示与复制路径。
						row.addEventListener("contextmenu", (event) => {
							if (!menu) return;
							event.preventDefault();
							menu(path, event.target.closest("button") ?? inspect);
						});
						return row;
					}),
				);
			},
		};
	}

	function shareCheckbox(kind, index, name) {
		const label = element("label", "tier3-select-message");
		const input = element("input");
		input.type = "checkbox";
		input.dataset.kind = kind;
		input.dataset.index = String(index);
		input.setAttribute("aria-label", name);
		label.append(input, element("span", "", "选择"));
		return label;
	}

	function message(id, actions) {
		const node = element("article", "task");
		node.dataset.part = "turn";
		node.dataset.request = id;
		const prompt = element("div", "user-message");
		Object.assign(prompt.dataset, { part: "message", role: "user" });
		// 计划模式下发出的消息标「计划」，点名子代理的标所点角色，与普通消息区分。
		const planTag = element("span", "user-message-mode", "计划");
		// 另用一个类：计划标签的「.user-message-mode」在验收脚本里按唯一元素定位。
		const agentTag = element("span", "user-message-agent");
		// 实时语音通话里说的（或由它交来的事）标「语音」。
		const voiceTag = element("span", "user-message-voice", "语音");
		// 目标自动续出的一轮不显示成用户气泡，只留一行分隔写明轮次。
		const goalDivider = element("p", "compaction-divider goal-divider");
		goalDivider.setAttribute("role", "separator");
		goalDivider.append(element("span", "compaction-label"));
		goalDivider.hidden = true;
		// 同一次通话的第一轮前写明这次通话有多长，通话里的几轮由此归在一起。
		const callDivider = element("p", "compaction-divider goal-divider call-divider");
		callDivider.setAttribute("role", "separator");
		callDivider.append(element("span", "compaction-label"));
		callDivider.hidden = true;
		const input = element("p", "user-message-text");
		// 正文与「展开全文」成组：消息编排按整组移动，插件的版式里也能展开。
		const inputGroup = element("div", "user-message-body");
		const unfold = button("展开全文", () => foldInput(!input.hasAttribute("data-folded")), "quiet user-message-unfold");
		unfold.hidden = true;
		inputGroup.append(input, unfold);
		/** 收起或展开提问正文。@param {boolean} folded 是否收起 @returns {void} */
		const foldInput = (folded) => {
			input.toggleAttribute("data-folded", folded);
			unfold.textContent = folded ? "展开全文" : "收起";
			unfold.setAttribute("aria-expanded", String(!folded));
		};
		const file = element("div", "message-file file-chips");
		const showFiles = window.flowerAttachments.view(file, undefined, id, actions.previewAttachment);
		const copyInput = button("", () => actions.copyInput(id), "quiet copy-reply copy-input");
		copyInput.title = "复制提问原文";
		copyInput.setAttribute("aria-label", copyInput.title);
		copyInput.append(icon("copy"));
		const selectInput = shareCheckbox("user", 0, "选择提问");
		prompt.classList.add("tier3-share-piece");
		// 计划与点名标签成组，消息编排整组移动；包裹不参与排版。
		const tags = element("span", "message-tags");
		const reply = element("section", "assistant-message");
		Object.assign(reply.dataset, { part: "message", role: "assistant" });
		const head = element("header", "assistant-head");
		head.dataset.part = "message-header";
		const status = element("span", "status");
		status.dataset.part = "message-status";
		status.setAttribute("role", "status");
		// 本轮用量：状态后常显总 tokens 与费用，悬停或键盘聚焦时浮出明细。
		const usage = element("span", "turn-usage");
		const usageTotal = element("button", "turn-usage-total");
		usageTotal.type = "button";
		const usageCard = element("div", "turn-usage-card");
		usageCard.id = `turn-usage-${id}`;
		usageCard.setAttribute("role", "tooltip");
		usageTotal.setAttribute("aria-describedby", usageCard.id);
		usage.append(usageTotal, usageCard);
		usage.hidden = true;
		// 回复操作排到回复末尾时明细向上浮出；上方到滚动区顶部放不下（如首轮的短回复）就改向下，免得被裁掉。
		const placeUsage = () => {
			let scroller = usage.parentElement;
			while (scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
			if (!scroller) return;
			const room = usage.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
			usage.toggleAttribute("data-below", room < usageCard.offsetHeight + 8);
		};
		usage.addEventListener("pointerenter", placeUsage);
		usage.addEventListener("focusin", placeUsage);
		let usageKey;
		let record;
		const waitText = () =>
			Date.now() - (record.startedAt ?? Number.POSITIVE_INFINITY) > slowReply ? "等模型回复，这次响应较慢" : "等模型回复";
		// 首包前的标题行每秒刷新等了多久。时长放在属性里由样式显示：状态文字会被读屏播报，不能每秒变一次。
		const waitClock = {
			node: status,
			show() {
				const counting = clocks.has(waitClock);
				const spent = counting ? Date.now() - record.startedAt : 0;
				const waited = spent > quietWait ? duration(spent) : "";
				if ((status.dataset.waited ?? "") !== waited) {
					if (waited) status.dataset.waited = waited;
					else delete status.dataset.waited;
				}
				if (counting && status.textContent !== waitText()) status.textContent = waitText();
			},
		};
		const cancel = button("取消任务", () => actions.cancel(id, record.runId), "quiet cancel-task");
		const copy = button("", () => actions.copy(id), "quiet copy-reply");
		copy.title = "复制回复原文";
		copy.setAttribute("aria-label", copy.title);
		copy.append(icon("copy"));
		const revise = button("", () => actions.revise(id, revise), "quiet tier3-revise-turn");
		revise.title = "修订此轮消息";
		revise.setAttribute("aria-label", revise.title);
		revise.setAttribute("aria-haspopup", "menu");
		revise.append(icon("more"));
		// 最后一轮成功回答可在原会话重新回答；更早的轮次只能经「修订此轮消息」另开会话。
		const regenerate = button("", () => actions.regenerate.run(id), "quiet regenerate-turn");
		regenerate.title = "重新回答";
		regenerate.setAttribute("aria-label", regenerate.title);
		regenerate.append(icon("reset"));
		// 未完成请求的回复正文不进入模型上下文（只保留工具回执），可以原样重试，或放回输入框修改后再发。
		const retry = button("重试", () => actions.retry(id), "quiet retry-task");
		const edit = button("编辑", () => actions.edit(id), "quiet retry-task");
		// 伙伴对话的回复以伙伴的头像和名字署名。署名可由插件替换（ctx.views.replace 的 message-header），外壳不参与排版。
		const signature = element("span", "message-author");
		signature.dataset.part = "message-author";
		let shownAuthor;
		let signatureKey;
		/**
		 * 按当前伙伴资料与替换登记重画署名：伙伴改名、换头像或删除后内置署名跟着换，插件拿到的也是新资料。
		 * @returns {void}
		 */
		const paintSignature = () => {
			const author = actions.author?.() ?? null;
			const authorKey = JSON.stringify(author);
			if (authorKey !== shownAuthor) {
				shownAuthor = authorKey;
				signature.replaceChildren(
					author ? window.flowerPartnerAvatar.node(author) : mark("small"),
					element("h2", "", author?.name ?? window.flowerBrand.name),
				);
			}
			const key = `${window.flowerViews?.version("message-header") ?? 0}:${authorKey}`;
			if (key === signatureKey) return;
			signatureKey = key;
			window.flowerViews?.fill("message-header", signature, { author });
		};
		paintSignature();
		const signatureEntry = { host: signature, paint: paintSignature };
		signatures.add(signatureEntry);
		watchSignatures();
		// 操作按钮（含插件按钮）成组，消息编排整组移动；包裹不参与排版，按钮仍是消息头的弹性子项。
		const buttons = element("span", "message-buttons");
		buttons.dataset.part = "message-buttons";
		// 开启插件扩展的回复（actions.extensions：主会话与侧边追问）：按所在的地方读登记，插件按钮排在内置按钮之前，
		// 标了登记语言的代码块交给插件渲染。
		const surface = actions.extensions?.surface ?? "main";
		const extensions = actions.extensions && window.flowerMessages?.scope(surface);
		const pluginActions = [];
		let actionsKey;
		/** @returns {{surface: string, sessionId: string, turnId: string, text: string, status: string}} 交给插件的回复（点击时取最新内容） */
		const replyInfo = () => ({
			surface,
			sessionId: actions.extensions.session(),
			turnId: id,
			text: record?.text ?? "",
			status: record?.status ?? "",
		});
		// 右键菜单的 message 目标：点在提问气泡里是用户的提问，其余是回复。
		if (extensions)
			window.flowerMessages.own(node, (target) => ({
				surface,
				sessionId: actions.extensions.session(),
				turnId: id,
				...(prompt.contains(target)
					? { role: "user", text: record?.input ?? "" }
					: { role: "assistant", text: record?.text ?? "" }),
			}));
		/**
		 * 按登记与回复状态重排插件按钮：状态或登记变了才重新判断 when，流式输出的逐帧更新不碰。
		 * @returns {void}
		 */
		const paintActions = () => {
			if (!extensions || !record) return;
			const key = `${extensions.actions.version()}:${record.status}`;
			if (key === actionsKey) return;
			actionsKey = key;
			for (const node of pluginActions.splice(0)) node.remove();
			pluginActions.push(...extensions.actions.buttons(replyInfo(), replyInfo));
			cancel.before(...pluginActions);
		};
		const live = liveLine();
		const text = element("div", "message-text markdown-reply");
		text.dataset.part = "message-body";
		// 移到工作区之前的回复，里面的路径要按原来的文件夹认。
		const paths = actions.paths && {
			...actions.paths,
			resolve: (value) => actions.paths.resolve(value, record?.earlier),
		};
		/**
		 * 一段回复正文的视图：开启扩展时可由插件替换（ctx.messages.replace），接口与 Markdown 视图相同。
		 * @param {HTMLElement} root 正文元素 @param {number} segment 第几段（0 为首段） @returns {object} 视图
		 */
		const bodyView = (root, segment) => {
			const view = window.flowerMarkdown.view(root, actions.openLink, paths, extensions?.blocks);
			return extensions ? extensions.body(root, view, { reply: replyInfo, segment, openLink: actions.openLink }) : view;
		};
		const markdown = bodyView(text, 0);
		const firstReply = element("div", "tier3-share-piece");
		const selectReply = shareCheckbox("reply", 0, "选择助手回复");
		firstReply.append(text, selectReply);
		/**
		 * 一段回复的执行过程：工具步骤，以及紧随其后的子代理与伙伴往来卡片。第一段在正文之前，每条插话之后另有一段。
		 * 派发本身不列为步骤：子代理与交给伙伴的调用都由卡片展示。
		 * @returns {object} 各部分与按显示顺序的节点
		 */
		const work = () => {
			const steps = toolSteps();
			const log = workLog((root) => window.flowerMarkdown.view(root, actions.openLink, paths));
			const subagents = actions.subagents && window.flowerSubagents.card(actions.subagents);
			const delegations = actions.delegations && window.flowerDelegations.card(actions.delegations);
			const nodes = [steps.node, log.node, subagents?.node, delegations?.node].filter(Boolean);
			return { steps, log, subagents, delegations, nodes, empty: () => nodes.every(({ hidden }) => hidden) };
		};
		// 每条插话后接它之后的执行过程与一段回复正文，正文按送达时的位置切分。
		const segments = [];
		const extensionEntry = {
			host: node,
			paint() {
				paintActions();
				markdown.redraw();
				for (const segment of segments) segment.view.redraw();
				paintLayout();
			},
		};
		if (extensions) {
			extended.add(extensionEntry);
			watchExtensions();
		}
		/**
		 * 显示插话与各段的答复。
		 * @param {object[]} steers 插话 @param {{answer: string, whole: boolean}[]} replies 各段的答复，比插话多一段；whole 为这一段（含进展）有没有正文
		 * @param {boolean} canSelect 能否勾选分享 @param {boolean} done 回复是否已完成（插件代码块按它画最终结果）
		 */
		function showSteers(steers, replies, canSelect, done) {
			markdown.update(replies[0].answer, done);
			// 流式输出时每帧都会走到这里，显隐没变时不写。勾选的是整段（导出也带进展），只有进展没有答复时也能选。
			selectReply.toggleAttribute("hidden", !canSelect || !replies[0].whole);
			while (segments.length < steers.length) {
				const index = segments.length;
				// 一整行，气泡在里面靠右：给回复加框的皮肤按这一行把框断开。
				const row = element("div", "steer-row");
				row.dataset.part = "message-steer";
				const bubble = element("div", "steer-message tier3-share-piece");
				const words = element("p", "steer-text");
				const files = element("div", "message-file file-chips");
				const showFiles = window.flowerAttachments.view(files, undefined, id, actions.previewAttachment);
				const chooseSteer = shareCheckbox("steer", index, `选择第 ${index + 1} 条插话`);
				bubble.append(element("span", "steer-label", "插话"), words, files, chooseSteer);
				row.append(bubble);
				const later = work();
				const body = element("div", "message-text markdown-reply");
				body.dataset.part = "message-body";
				const view = bodyView(body, index + 1);
				const response = element("div", "tier3-share-piece");
				const chooseReply = shareCheckbox("reply", index + 1, `选择第 ${index + 1} 条插话后的回复`);
				response.append(body, chooseReply);
				(segments.at(-1)?.response ?? firstReply).after(row, ...later.nodes, response);
				segments.push({ row, words, showFiles, work: later, response, view, chooseSteer, chooseReply });
			}
			while (segments.length > steers.length) {
				const last = segments.pop();
				last.showFiles.dispose();
				last.view.dispose?.();
				last.work.log.dispose();
				last.row.remove();
				for (const node of last.work.nodes) node.remove();
				last.response.remove();
			}
			for (const [index, steer] of steers.entries()) {
				const segment = segments[index];
				if (segment.words.textContent !== steer.input) segment.words.textContent = steer.input;
				segment.showFiles(steer.attachments ?? []);
				const { answer, whole } = replies[index + 1];
				segment.view.update(answer, done);
				segment.response.toggleAttribute("hidden", !answer && !(canSelect && whole));
				segment.chooseSteer.toggleAttribute("hidden", !canSelect || !steer.input);
				segment.chooseReply.toggleAttribute("hidden", !canSelect || !whole);
			}
		}
		// 已经发出、还没送达的插话：排在末尾那行状态下面，送达后由正式的那一段接替。
		const waiting = new Map();
		/**
		 * 显示还没送达的插话。
		 * @param {{id: string, input: string, attachments: object[], sending?: boolean}[]} items 正在插话的消息
		 * @returns {void}
		 */
		function showWaiting(items) {
			for (const [key, { row, showFiles }] of waiting) {
				if (items.some((item) => item.id === key)) continue;
				showFiles.dispose();
				row.remove();
				waiting.delete(key);
			}
			for (const [index, item] of items.entries()) {
				if (!waiting.has(item.id)) {
					const row = element("div", "steer-row steer-waiting");
					row.dataset.part = "message-steer";
					const bubble = element("div", "steer-message");
					const label = element("span", "steer-label");
					const now = button("停止并发送", () => actions.steerNow(item.id), "quiet steer-now");
					now.title = "停止正在进行的这一轮，马上发送这一条";
					const head = element("div", "steer-head");
					head.append(label, now);
					const words = element("p", "steer-text");
					const files = element("div", "message-file file-chips");
					bubble.append(head, words, files);
					row.append(bubble);
					([...waiting.values()].at(-1)?.row ?? live.node).after(row);
					waiting.set(item.id, {
						row,
						label,
						now,
						words,
						// 送达前附件归这条排队消息，不归正在进行的这一轮。
						showFiles: window.flowerAttachments.view(files, undefined, item.id, actions.previewAttachment),
					});
				}
				const { row, label, now, words, showFiles } = waiting.get(item.id);
				const text = item.sending ? "正在停止，马上发送…" : "插话 · 等这一步结束";
				if (label.textContent !== text) label.textContent = text;
				now.toggleAttribute("hidden", Boolean(item.sending) || !actions.steerNow);
				if (words.textContent !== item.input) words.textContent = item.input;
				showFiles(item.attachments ?? []);
				row.dataset.status = [index ? "above" : "", index < items.length - 1 ? "below" : "last"].filter(Boolean).join(" ");
			}
		}
		const failure = element("p", "message-text message-error");
		// 关闭自动压缩后上下文已满：失败说明下方给出手动压缩入口，可用性与上下文详情卡的按钮一致。
		const compactRow = element("div", "message-error-actions");
		const compactFull = button("压缩上下文", () => actions.compact?.run(), "secondary");
		// 出错或中断的一轮：直接导出这条对话的诊断包，不用再去设置里选。
		const diagnose = button("导出诊断包", () => actions.diagnose.run(), "quiet");
		compactRow.append(compactFull, diagnose);
		// 子代理带入结果的标签在回复头下方，其余执行过程跟在后面。
		const first = work();
		const { subagents, delegations } = first;
		const deliveries = deliverables(
			(path) => actions.open(id, path),
			actions.preview,
			actions.paths?.menu,
			actions.artifactInfo,
		);
		const stepGroup = element("div", "message-steps");
		stepGroup.dataset.part = "message-steps";
		const stepNodes = [subagents?.delivered, ...first.nodes].filter(Boolean);
		// 计划审阅卡紧随正文；内容来自会话历史，运行中不显示。
		const plans =
			actions.plans &&
			window.flowerPlans.card({
				...actions.plans,
				markdown: (target) => window.flowerMarkdown.view(target, actions.openLink, paths),
			});
		// 服务商自带的联网搜索不经工具步骤，在正文下方显示次数，展开看搜索词与来源。
		const searchRow = element("details", "turn-search");
		const searchSummary = element("summary");
		const searchBody = element("div", "turn-search-body");
		searchRow.append(searchSummary, searchBody);
		searchRow.hidden = true;
		let searchKey = "";
		// 模型标注了用到的偏好或笔记、或读过以前的会话时，在正文下方列出，展开看内容；运行中不显示，结束后随历史出现。
		const memoryRow = element("details", "turn-search turn-memory");
		const memorySummary = element("summary");
		const memoryBody = element("div", "turn-search-body");
		memoryRow.append(memorySummary, memoryBody);
		memoryRow.hidden = true;
		let memoryKey = "";
		// 正文（插话连同它之后的步骤与回复段插在上一段之后，进展始终留在最后）、失败说明与压缩入口、搜索与记忆各成一组，
		// 消息编排整组移动；包裹在内置版式里不参与排版。
		const content = element("div", "message-content");
		content.dataset.part = "message-content";
		const failureGroup = element("div", "message-failure");
		const details = element("div", "message-details");
		const changes = actions.turnChanges && window.flowerTurnChanges.card(actions.turnChanges);
		// 内置版式：各层的父元素与子元素按顺序。先照它搭好，消息编排变化时照它放回（插件按钮与插话段取当前的）。
		const promptHomes = () => [
			[prompt, [tags, inputGroup, file, copyInput, selectInput]],
			[tags, [voiceTag, planTag, agentTag]],
		];
		const replyHomes = () => [
			[
				reply,
				[
					head,
					stepGroup,
					content,
					...(plans ? [plans.node] : []),
					failureGroup,
					details,
					deliveries.node,
					...(changes ? [changes.node] : []),
				],
			],
			[head, [signature, status, usage, buttons]],
			[buttons, [...pluginActions, cancel, retry, edit, regenerate, revise, copy]],
			[stepGroup, stepNodes],
			[
				content,
				[
					firstReply,
					...segments.flatMap(({ row, work, response }) => [row, ...work.nodes, response]),
					live.node,
					...[...waiting.values()].map(({ row }) => row),
				],
			],
			[failureGroup, [failure, compactRow]],
			[details, [searchRow, memoryRow]],
		];
		for (const [parent, children] of [...promptHomes(), ...replyHomes()]) parent.append(...children);
		// 主会话的消息编排（ctx.messages.layout）交给插件的零件：都是 Flower 的元素，插件只移动，内核照常原地更新。
		const promptParts = Object.freeze({ tags, text: inputGroup, files: file, copy: copyInput, select: selectInput });
		const replyParts = Object.freeze({
			header: head,
			author: signature,
			status,
			usage,
			actions: buttons,
			steps: stepGroup,
			content,
			...(plans && { plan: plans.node }),
			failure: failureGroup,
			details,
			deliverables: deliveries.node,
			...(changes && { changes: changes.node }),
		});
		let layoutKey;
		let arranged = false;
		let turn;
		/**
		 * 按消息编排的登记重排提问与回复：首次在拿到请求记录之后、插入页面之前，之后只在登记变化时；流式输出的逐帧更新不碰。
		 * 从没编排过、现在也没有编排的轮次不动内置结构。
		 * @returns {void}
		 */
		const paintLayout = () => {
			if (!extensions || !record) return;
			const key = extensions.layouts.version();
			if (key === layoutKey) return;
			layoutKey = key;
			if (!arranged && !extensions.layouts.any()) return;
			arranged = true;
			turn ??= Object.freeze({
				surface,
				sessionId: actions.extensions.session(),
				turnId: id,
				/** @returns {{text: string, status: string, input: string}} 这一轮的最新内容 */
				info: () => ({ text: record?.text ?? "", status: record?.status ?? "", input: record?.input ?? "" }),
			});
			extensions.layouts.arrange("prompt", prompt, promptParts, promptHomes, turn);
			extensions.layouts.arrange("reply", reply, replyParts, replyHomes, turn);
		};
		// 最近一次压缩落在本轮之前或之后时显示分隔，注明自动还是手动；早期检查点不区分。
		const [compactedBefore, compactedAfter] = [0, 1].map(() => {
			const divider = element("p", "compaction-divider");
			divider.setAttribute("role", "separator");
			divider.append(element("span", "compaction-label"));
			divider.hidden = true;
			return divider;
		});
		node.append(compactedBefore, goalDivider, callDivider, prompt, reply, compactedAfter);
		/**
		 * 刷新标题行的用量与明细浮层；用量不变时不重建节点。
		 * @param {object|undefined} used 本轮累计用量，或升级前回答的归档 tokens
		 * @param {boolean} legacy 是否只有归档 tokens
		 */
		function showUsage(used, legacy) {
			const { summary, details } = window.flowerUsage;
			const text = used ? summary(used) : "";
			usage.toggleAttribute("hidden", !text);
			const key = text && JSON.stringify([used, legacy]);
			if (key === usageKey) return;
			usageKey = key;
			if (!text) return;
			usageTotal.textContent = text;
			const list = element("dl");
			for (const [name, value] of details(used, legacy)) list.append(element("dt", "", name), element("dd", "", value));
			usageCard.replaceChildren(element("strong", "", "本轮用量"), list);
			if (legacy) usageCard.append(element("p", "", "升级前的回答只记录了 tokens。"));
		}
		/**
		 * 刷新「本次用到的记忆」：偏好与笔记写编号和当时的内容，读过的会话可点开（已删除的停用）；记录不变时不重建节点，保留展开状态。
		 * @param {{entries?: object[], conversations?: object[]} | undefined} used 本轮用到的条目与读过的会话
		 */
		function showMemory(used) {
			const entries = (Array.isArray(used?.entries) ? used.entries : []).filter(
				(item) => typeof item?.entry === "string" && typeof item.text === "string",
			);
			const conversations = (Array.isArray(used?.conversations) ? used.conversations : []).filter(
				(item) => typeof item?.conversation === "string",
			);
			const key = JSON.stringify([entries, conversations]);
			if (key === memoryKey) return;
			memoryKey = key;
			const count = entries.length + conversations.length;
			memoryRow.hidden = !count;
			if (!count) return;
			memorySummary.textContent = `本次用到的记忆 · ${count}`;
			const rows = entries.map(({ entry, text, auto }) => {
				const line = element("p", "turn-memory-entry");
				line.append(element("span", "turn-memory-id", entry), element("span", "turn-memory-text", text));
				if (auto) line.append(element("span", "memory-auto", "自动归纳"));
				return line;
			});
			for (const { conversation, title } of conversations) {
				const exists = actions.sessionExists?.(conversation) ?? false;
				const name = typeof title === "string" && title ? title : "未命名会话";
				const open = button(
					`以前的会话：${name}${exists ? "" : "（已删除）"}`,
					() => actions.openSession?.(conversation),
					"quiet turn-memory-session",
				);
				open.disabled = !exists || !actions.openSession;
				rows.push(open);
			}
			memoryBody.replaceChildren(...rows);
		}
		/**
		 * 刷新联网搜索行；记录不变时不重建节点，保留展开状态。
		 * @param {{count: number, queries: string[], sources: {title: string, url: string}[]} | undefined} search 本轮自带搜索
		 */
		function showSearch(search) {
			const key = search ? JSON.stringify(search) : "";
			if (key === searchKey) return;
			searchKey = key;
			searchRow.hidden = !search;
			if (!search) return;
			searchSummary.textContent = `联网搜索 ${search.count} 次${search.sources.length ? ` · ${search.sources.length} 个来源` : ""}`;
			const parts = [];
			if (search.queries.length) parts.push(element("p", "turn-search-queries", `搜索：${search.queries.join("、")}`));
			if (search.sources.length) {
				const list = element("ol");
				for (const source of search.sources) {
					const link = element("a", "", source.title);
					link.href = source.url;
					link.title = source.url;
					link.addEventListener("click", (event) => {
						event.preventDefault();
						if (event.isTrusted) actions.openLink(source.url);
					});
					const item = element("li");
					item.append(link);
					list.append(item);
				}
				parts.push(list);
			} else parts.push(element("p", "turn-search-queries", "服务商没有返回来源链接。"));
			searchBody.replaceChildren(...parts);
		}
		/**
		 * 标出每条插话上下有没有内容，加框的皮肤据此不画空框：above、below 为紧接着另一条插话，
		 * last 为回复到此为止（如刚插话就取消）。
		 * @returns {void}
		 */
		function markSteers() {
			const empty = ({ work, response }) => work.empty() && response.hidden;
			const rest = [live.node, plans?.node, failure, compactRow, searchRow, memoryRow, deliveries.node, changes?.node];
			for (const [index, segment] of segments.entries()) {
				const final = index === segments.length - 1 && !waiting.size;
				const status = [
					index && empty(segments[index - 1]) ? "above" : "",
					empty(segment) && !final ? "below" : "",
					empty(segment) && final && rest.every((part) => !part || part.hidden) ? "last" : "",
				]
					.filter(Boolean)
					.join(" ");
				if ((segment.row.dataset.status ?? "") === status) continue;
				if (status) segment.row.dataset.status = status;
				else delete segment.row.dataset.status;
			}
		}
		return {
			node,
			reply: text,
			dispose() {
				showFiles.dispose();
				markdown.dispose?.();
				first.log.dispose();
				for (const segment of segments) {
					segment.showFiles.dispose();
					segment.view.dispose?.();
					segment.work.log.dispose();
				}
				showWaiting([]);
				signatures.delete(signatureEntry);
				extended.delete(extensionEntry);
			},
			/** 放进页面后补画插件代码块（首次渲染时还不在页面里）。@returns {void} */
			flush() {
				markdown.flush();
				for (const segment of segments) segment.view.flush();
			},
			/** @param {object} next 请求记录 @param {boolean} [last] 是否为会话最后一轮 */
			update(next, last = false, call) {
				record = next;
				// 移出页面期间被注销的，重新显示后的这次更新里补回。
				signatures.add(signatureEntry);
				paintSignature();
				if (extensions) extended.add(extensionEntry);
				paintActions();
				// 值没变时不写：hidden 与若干 data-* 出现在 :has() 的参数里，写入相同的值也会让 body、#workbench 等
				// :has() 主体重算样式；流式输出时这一轮每帧都在更新（显隐用 toggleAttribute，状态相同时不动 DOM）。
				if (node.dataset.status !== record.status) node.dataset.status = record.status;
				compactedBefore.toggleAttribute("hidden", !record.compactedBefore);
				compactedAfter.toggleAttribute("hidden", !record.compactedAfter);
				const how = { auto: "自动", manual: "手动" }[record.compactedBy] ?? "";
				const compacted = `以上对话已${how}压缩为摘要`;
				for (const divider of [compactedBefore, compactedAfter])
					if (divider.firstChild.textContent !== compacted) divider.firstChild.textContent = compacted;
				// 自动开的一轮（目标续轮、后台命令跑完接着做）不是用户说的话，用分隔线代替提问气泡。
				const continued = Boolean(record.goal?.continued || record.follow);
				goalDivider.toggleAttribute("hidden", !continued);
				if (continued) {
					// 旧版历史行另带轮数上限，现在只标第几轮。
					const label = record.follow ? "后台命令跑完了，接着做" : `继续目标 · 第 ${record.goal.round} 轮`;
					if (goalDivider.firstChild.textContent !== label) goalDivider.firstChild.textContent = label;
				}
				prompt.toggleAttribute("hidden", !record.input || continued);
				callDivider.toggleAttribute("hidden", !call);
				if (call) {
					// 只派了活、没有说完的一问一答时量不出多长：后一件的开始时刻里有等前一件做完的时间。
					const label = call.talked ? `语音通话 ${duration(call.to - call.from)}` : "语音通话";
					if (callDivider.firstChild.textContent !== label) callDivider.firstChild.textContent = label;
				}
				voiceTag.toggleAttribute("hidden", !record.spoken);
				planTag.toggleAttribute("hidden", !record.plan);
				agentTag.toggleAttribute("hidden", !record.agent);
				if (record.agent) agentTag.textContent = `@${record.agent.label}`;
				const said = record.input ?? "";
				if (input.textContent !== said) {
					input.textContent = said;
					const long = said.length > longInput.chars || said.split("\n").length > longInput.lines;
					unfold.hidden = !long;
					foldInput(long);
				}
				showFiles(record.attachments ?? (record.file ? [{ id: `file:${record.file}`, name: record.file }] : []));
				// 前面没有别的请求时不是排队，是在存盘、核对权限和准备工具。
				const preparing = record.status === "queued" && !(record.position > 1);
				const state = preparing ? "正在准备" : (states[record.status] ?? record.status);
				// 首个正文或工具步骤到达前给出等待提示，避免用户以为没有响应。
				const awaitingAnswer = record.status === "running" && record.awaitingAnswer;
				const waiting = record.status === "running" && !awaitingAnswer && !record.text && !record.steps?.length;
				const retrying = record.status === "running" && !awaitingAnswer && record.retry;
				const label = awaitingAnswer
					? "待回答"
					: retrying
						? retryLabel(record.retry, Date.now())
						: waiting
							? // 收到推理原文才算在思考：关闭思考时，或模型不给原文时，这里只知道还在等。
								record.reasoning
								? "正在思考"
								: waitText()
							: state;
				if (status.textContent !== label) status.textContent = label;
				watchClock(waitClock, waiting && !retrying && !record.reasoning && Boolean(record.startedAt));
				waitClock.show();
				const shown = awaitingAnswer ? "awaiting-answer" : retrying ? "retrying" : record.status;
				if (status.dataset.state !== shown) status.dataset.state = shown;
				// 重试等待用提醒色显示倒计时，不叠加首包前的扫光。
				status.toggleAttribute("data-thinking", preparing || (waiting && !retrying));
				showUsage(record.usage ?? record.archivedUsage, !record.usage);
				showSearch(record.usage?.search);
				const reasoning = record.status === "running" && !awaitingAnswer ? (record.reasoning ?? "") : "";
				cancel.toggleAttribute("hidden", awaitingAnswer || !["queued", "running"].includes(record.status));
				const unfinished =
					["failed", "cancelled", "interrupted", "denied"].includes(record.status) && Boolean(record.input);
				retry.toggleAttribute("hidden", !unfinished);
				edit.toggleAttribute("hidden", !unfinished);
				const retryText = record.status === "interrupted" ? "继续任务" : "重试";
				if (retry.textContent !== retryText) retry.textContent = retryText;
				copyInput.toggleAttribute("hidden", !record.input);
				const finished = Boolean(record.status) && !["queued", "running", "cancelling"].includes(record.status);
				copy.toggleAttribute("hidden", !record.text || !finished);
				showMemory(finished ? record.memoryUsed : undefined);
				revise.toggleAttribute("hidden", !actions.revise || record.status !== "succeeded" || !record.input);
				regenerate.toggleAttribute(
					"hidden",
					!actions.regenerate || !last || record.status !== "succeeded" || !record.input,
				);
				if (!regenerate.hidden) {
					const view = actions.regenerate.view();
					regenerate.disabled = view.disabled;
					if (regenerate.title !== view.title) regenerate.title = view.title;
				}
				const canSelect = Boolean(actions.revise) && finished;
				selectInput.toggleAttribute("hidden", !canSelect || !record.input);
				// 插话之后的步骤与派出去的子代理、伙伴列在那条插话下面；正在进行的步骤只会在最后一段。
				const parts = stretches(record);
				const full = record.text ?? "";
				const cuts = steerCuts(record.steers ?? [], full);
				const flows = parts.map((part, index) => {
					const [from, to] = [index ? cuts[index - 1] : 0, cuts[index] ?? full.length];
					return { ...splitWork(part, full, from, to), whole: Boolean(full.slice(from, to).trim()) };
				});
				showSteers(record.steers ?? [], flows, canSelect, finished);
				// 送达的那一刻排队里可能还没移走，同一条不显示两遍。
				const delivered = new Set((record.steers ?? []).map(({ steerId }) => steerId));
				showWaiting((record.waitingSteers ?? []).filter((item) => !delivered.has(item.id)));
				failure.toggleAttribute("hidden", !record.failure);
				if (failure.textContent !== (record.failure ?? "")) failure.textContent = record.failure ?? "";
				const contextFull = Boolean(actions.compact) && record.status === "failed" && Boolean(record.contextFull);
				const broken =
					["failed", "interrupted"].includes(record.status) && !contextFull && Boolean(actions.diagnose?.available());
				compactFull.toggleAttribute("hidden", !contextFull);
				diagnose.toggleAttribute("hidden", !broken);
				compactRow.toggleAttribute("hidden", !contextFull && !broken);
				if (contextFull) {
					const view = actions.compact.view();
					compactFull.disabled = view.disabled;
					if (compactFull.title !== view.title) compactFull.title = view.title;
				}
				// 等待时只保留标题状态和可操作的问题。工具历史在真正收到结果后再显示。
				// 已由子代理卡片展示的派发不再列为步骤，同一子代理只出现一次；模型的查看、停止等控制仍列出。
				// 交给伙伴的调用都由往来卡片展示。
				const dispatched = new Set(subagents ? actions.subagents.rows().map(({ toolCallId }) => toolCallId) : []);
				const card = ({ toolName, toolCallId }) =>
					(toolName === "subagent" && dispatched.has(toolCallId)) || (Boolean(delegations) && toolName === "ask_partner");
				const awaiting =
					delegations && window.flowerDelegations.waiting(record.steps ?? [], actions.delegations.partners());
				const listed = (steps) =>
					(steps ?? []).filter((step) => !card(step) && (step.toolName !== "ask_user_question" || step.endedAt));
				const pausing = record.steps?.some((step) => step.toolName === "subagent" && card(step) && !step.endedAt)
					? "等待子代理回报"
					: (awaiting ?? (reasoning ? "正在思考" : undefined));
				const works = [first, ...segments.map((segment) => segment.work)];
				for (const [index, part] of parts.entries()) {
					const { steps, log, subagents, delegations } = works[index];
					// 中途说过话的按先后排成进展；没说过的（含没记下位置的旧记录）照旧是一个步骤框。
					const { pieces, told } = flows[index];
					if (told) steps.clear();
					else steps.update(listed(part.steps), part, index === parts.length - 1 ? pausing : undefined);
					log.update(told ? pieces : [], part, listed, record.status, told);
					subagents?.update(part);
					delegations?.update(part);
				}
				const tail = segments.at(-1);
				// 重试等待与待回答由标题行说明。插话之后紧跟着步骤框、还没有正文时，框里已写明在做什么，不再重复；有进展时步骤都收起了，总要写。
				live.update(
					listed(parts.at(-1).steps),
					parts.at(-1),
					record.status === "running" &&
						!awaitingAnswer &&
						!retrying &&
						Boolean(flows.at(-1).told || (tail ? !tail.response.hidden || tail.work.steps.node.hidden : record.text)),
					pausing,
					flows.some(({ told }) => told) ? { steps: listed(record.steps).length, since: record.startedAt } : undefined,
				);
				deliveries.update(record.artifacts ?? []);
				plans?.update(record);
				changes?.update(record);
				if (tail) markSteers();
				paintLayout();
			},
		};
	}

	/**
	 * 让屏幕外跳过渲染（content-visibility: auto）的轮次暂时按实际内容排版：跳过时只按估计高度占位，读位置、算滚动终点前要先排好。
	 * 两帧后去掉行内样式，中间经过一次尺寸记录，这些轮次记住实际高度，之后再被跳过也不变高。没有跳过渲染的轮次（群聊、侧边追问）不动。
	 * @param {HTMLElement[]} nodes 轮次节点
	 * @returns {() => void} 稍后恢复跳过
	 */
	function showTurns(nodes) {
		const skipped = nodes.filter((node) => getComputedStyle(node).contentVisibility === "auto");
		for (const node of skipped) node.style.contentVisibility = "visible";
		return () => {
			if (!skipped.length) return;
			requestAnimationFrame(() =>
				requestAnimationFrame(() => {
					for (const node of skipped) node.style.removeProperty("content-visibility");
				}),
			);
		};
	}

	/**
	 * 从视口里最上面那一轮到目标轮次（含两端）的节点，用于跳转前把沿途的轮次排好。
	 * @param {HTMLElement} scroll 滚动区域
	 * @param {HTMLElement} node 目标轮次
	 * @returns {HTMLElement[]} 沿途的轮次
	 */
	function turnsToward(scroll, node) {
		const nodes = [...node.parentElement.children];
		const top = scroll.getBoundingClientRect().top;
		const from = Math.max(
			0,
			nodes.findIndex((item) => item.getBoundingClientRect().bottom > top),
		);
		const to = nodes.indexOf(node);
		return nodes.slice(Math.min(from, to), Math.max(from, to) + 1);
	}

	/**
	 * 把一轮滚到会话区顶部附近，减弱动效时直接跳转。往下跳时途中的轮次会从估计高度变成实际高度、把目标往下推，所以先把沿途排好再算终点。
	 * @param {HTMLElement} scroll 滚动区域
	 * @param {HTMLElement} node 该轮节点
	 * @param {() => void} [stop] 停止跟随输出贴底：流式贴底时，第一次向上的滚动事件到达前下一个分片会把位置写回底部，打断跳转
	 * @returns {void}
	 */
	function scrollToTurn(scroll, node, stop) {
		const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
		const release = showTurns(turnsToward(scroll, node));
		const top = scroll.scrollTop + node.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 12;
		// 终点已在底部（如贴底时跳到最后一轮）时不停止：位置不变就没有滚动事件让跟随恢复。
		if (top < scroll.scrollHeight - scroll.clientHeight - 4) stop?.();
		scroll.scrollTo({ top, behavior: reduced ? "auto" : "smooth" });
		release();
	}

	let flashTimer;
	/**
	 * 短暂高亮该轮中的关键词约 2 秒；关键词被格式拆开找不到时，整轮短暂提示。
	 * @param {HTMLElement} node 该轮节点
	 * @param {string} query 关键词
	 * @returns {void}
	 */
	function flashTurn(node, query) {
		const needle = query?.toLocaleLowerCase();
		const ranges = [];
		if (needle && window.CSS?.highlights) {
			const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
			for (let text = walker.nextNode(); text; text = walker.nextNode()) {
				const value = text.nodeValue.toLocaleLowerCase();
				if (value.length !== text.nodeValue.length) continue;
				for (let index = value.indexOf(needle); index >= 0; index = value.indexOf(needle, index + needle.length)) {
					const range = new Range();
					range.setStart(text, index);
					range.setEnd(text, index + needle.length);
					ranges.push(range);
				}
			}
		}
		clearTimeout(flashTimer);
		window.CSS?.highlights?.delete("flower-search");
		if (ranges.length) window.CSS.highlights.set("flower-search", new Highlight(...ranges));
		else {
			node.removeAttribute("data-located");
			void node.offsetWidth;
			node.toggleAttribute("data-located", true);
		}
		flashTimer = setTimeout(() => {
			window.CSS?.highlights?.delete("flower-search");
			node.removeAttribute("data-located");
		}, 2000);
	}

	/**
	 * 判定当前阅读的轮次：贴底时为最后一轮，否则为顶部已进入视口上部三分之一的最后一轮。
	 * @param {number[]} tops 各轮顶部相对滚动视口顶部的偏移，按时间顺序递增
	 * @param {number} viewport 滚动视口高度
	 * @param {boolean} atBottom 是否贴底
	 * @returns {number} 当前轮次下标，没有轮次时为 -1
	 */
	function navigatorTurn(tops, viewport, atBottom) {
		if (!tops.length) return -1;
		// 最后一轮可能很短，顶部到不了阅读线，贴底时直接视为在读最后一轮。
		if (atBottom) return tops.length - 1;
		let current = 0;
		for (const [index, top] of tops.entries()) {
			if (top > viewport / 3) break;
			current = index;
		}
		return current;
	}

	/**
	 * 生成导航预览卡文案：提问取原话，只有附件时取附件名；回复取正文开头，尚无正文时按状态说明。
	 * @param {object} record 请求记录
	 * @param {string} replyText 回复正文的纯文本
	 * @returns {{title: string, body: string}} 提问与回复开头
	 */
	function turnPreview(record, replyText) {
		const files = record.attachments ?? (record.file ? [{ name: record.file }] : []);
		const input = (record.input ?? "").replace(/\s+/g, " ").trim();
		const title = input || files.map(({ name }) => name).join("、") || "（无文字）";
		const reply = (replyText ?? "").replace(/\s+/g, " ").trim();
		// 按码点截取，避免把表情等代理对切成乱码。
		if (reply) return { title, body: Array.from(reply.slice(0, 320)).slice(0, 160).join("") };
		if (record.status === "failed") return { title, body: record.failure || "运行失败" };
		return { title, body: previewStates[record.status] ?? "" };
	}

	/**
	 * 会话导航条：每轮一个刻度并高亮当前阅读的轮次，悬停或聚焦刻度时预览该轮，点击跳到该轮开头。
	 * 只占一个 Tab 停留点，方向键在刻度间移动。
	 * @param {HTMLElement} nav 导航条
	 * @param {HTMLElement} scroll 滚动区域
	 * @param {HTMLElement} root 消息列表
	 * @param {Map<string, object>} views 按请求 ID 保存的消息视图
	 * @param {() => void} stop 跳转前停止跟随输出贴底
	 * @returns {{update(records: object[]): void, reset(): void}} 刻度更新与清空接口
	 */
	function navigatorView(nav, scroll, root, views, stop) {
		const list = nav.querySelector(".navigator-ticks");
		const card = nav.querySelector(".navigator-card");
		const [title, body] = card.children;
		const items = new Map();
		let records = [];
		let ticks = [];
		let current = -1;
		let previewed = -1;
		let frame = 0;

		function rove(index) {
			for (const [position, tick] of ticks.entries()) tick.tabIndex = position === Math.max(index, 0) ? 0 : -1;
		}
		function hide() {
			card.hidden = true;
			previewed = -1;
		}
		function preview(index) {
			const view = views.get(records[index]?.requestId);
			if (!view) return hide();
			// 每次显示都从回复节点读取，流式输出中也是最新内容。
			const text = turnPreview(records[index], view.reply.textContent);
			if (title.textContent !== text.title) title.textContent = text.title;
			if (body.textContent !== text.body) body.textContent = text.body;
			body.hidden = !text.body;
			card.hidden = false;
			previewed = index;
			// 卡片与刻度垂直居中对齐，靠近上下边缘时收在导航条内。
			const tick = ticks[index].getBoundingClientRect();
			const center = tick.top + tick.height / 2 - nav.getBoundingClientRect().top;
			const top = Math.min(center - card.offsetHeight / 2, nav.clientHeight - card.offsetHeight);
			card.style.top = `${Math.max(0, top)}px`;
		}
		function jump(index) {
			const node = views.get(records[index]?.requestId)?.node;
			if (node) scrollToTurn(scroll, node, stop);
		}
		function sync() {
			frame = 0;
			const viewport = scroll.getBoundingClientRect();
			// 留白从消息列正文左缘量起，窄窗时只剩边距，放不下刻度就不显示。
			const gap =
				root.getBoundingClientRect().left + Number.parseFloat(getComputedStyle(root).paddingLeft) - viewport.left;
			const shown = !scroll.hidden && ticks.length >= 3 && scroll.scrollHeight > scroll.clientHeight && gap >= 40;
			nav.hidden = !shown;
			if (!shown) return hide();
			// 导航条覆盖滚动区域的可视高度；刻度中线固定离会话区左缘 20 像素，宽窗留白再大也贴边，不悬在空白中间。
			nav.style.top = `${scroll.offsetTop}px`;
			nav.style.height = `${scroll.clientHeight}px`;
			nav.style.left = `${scroll.offsetLeft + 20}px`;
			const tops = records.map(({ requestId }) => views.get(requestId).node.getBoundingClientRect().top - viewport.top);
			const atBottom = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 65;
			const next = navigatorTurn(tops, scroll.clientHeight, atBottom);
			if (next !== current) {
				ticks[current]?.removeAttribute("aria-current");
				ticks[next]?.setAttribute("aria-current", "true");
				current = next;
				// 刻度多到在导航条内滚动时，让当前刻度保持可见。
				ticks[next]?.scrollIntoView({ block: "nearest" });
			}
			// 焦点在导航条内时停留点跟随焦点，离开后回到当前轮次。
			if (!nav.contains(document.activeElement)) rove(current);
			if (previewed >= 0) preview(previewed);
		}
		function schedule() {
			if (!frame) frame = requestAnimationFrame(sync);
		}

		scroll.addEventListener("scroll", schedule, { passive: true });
		list.addEventListener("scroll", schedule, { passive: true });
		const observer = new ResizeObserver(schedule);
		observer.observe(scroll);
		observer.observe(root);
		list.addEventListener("click", (event) => jump(ticks.indexOf(event.target.closest(".navigator-tick"))));
		list.addEventListener("pointerover", (event) => {
			const index = ticks.indexOf(event.target.closest(".navigator-tick"));
			if (index >= 0 && index !== previewed) preview(index);
		});
		list.addEventListener("focusin", (event) => {
			const index = ticks.indexOf(event.target);
			if (index < 0) return;
			rove(index);
			preview(index);
		});
		list.addEventListener("keydown", (event) => {
			const index = ticks.indexOf(event.target);
			if (index < 0) return;
			if (event.key === "Escape") {
				if (card.hidden) return;
				event.preventDefault();
				hide();
				return;
			}
			const target = { ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: ticks.length - 1 }[event.key];
			if (target === undefined) return;
			event.preventDefault();
			ticks[Math.max(0, Math.min(target, ticks.length - 1))].focus();
		});
		// 指针离开时若刻度仍有键盘焦点，卡片回到该刻度，否则收起。
		nav.addEventListener("pointerleave", () => {
			const focused = ticks.findIndex((tick) => tick.matches(":focus-visible"));
			if (focused >= 0) preview(focused);
			else hide();
		});
		nav.addEventListener("focusout", ({ relatedTarget }) => {
			if (nav.contains(relatedTarget)) return;
			rove(current);
			if (!nav.matches(":hover")) hide();
		});
		// 点击卡片不抢走刻度焦点，效果与点击刻度相同。
		card.addEventListener("mousedown", (event) => event.preventDefault());
		card.addEventListener("click", () => jump(previewed));

		return {
			/** 按请求记录同步刻度与名称。@param {object[]} next 当前会话的请求记录 @returns {void} */
			update(next) {
				const ids = next.map(({ requestId }) => requestId);
				if (ids.join("\n") !== records.map(({ requestId }) => requestId).join("\n")) {
					for (const id of items.keys()) if (!ids.includes(id)) items.delete(id);
					for (const id of ids) {
						if (items.has(id)) continue;
						const item = element("li");
						const tick = element("button", "navigator-tick");
						tick.type = "button";
						tick.tabIndex = -1;
						tick.dataset.request = id;
						item.append(tick);
						items.set(id, item);
					}
					// 复用已有刻度，新增轮次时不打断正在刻度上的键盘焦点。
					orderChildren(
						list,
						ids.map((id) => items.get(id)),
					);
					ticks = ids.map((id) => items.get(id).firstElementChild);
					for (const tick of ticks) tick.removeAttribute("aria-current");
					current = -1;
					hide();
				}
				records = next;
				for (const [index, tick] of ticks.entries()) {
					const label = `第 ${index + 1} 轮：${Array.from(turnPreview(records[index], "").title).slice(0, 40).join("")}`;
					if (tick.getAttribute("aria-label") !== label) tick.setAttribute("aria-label", label);
				}
				schedule();
			},
			/** 切换会话时清空刻度并隐藏导航条。@returns {void} */
			reset() {
				records = [];
				ticks = [];
				items.clear();
				list.replaceChildren();
				current = -1;
				hide();
				nav.hidden = true;
			},
		};
	}

	/**
	 * 更新同一会话的消息，保留工具折叠、键盘焦点与阅读位置；切换会话时记住并恢复各自的位置。
	 * @param {HTMLElement} root 消息列表
	 * @param {HTMLElement} scroll 滚动区域
	 * @param {object} actions 取消与打开交付物；可选的 view(id) 返回自定义的消息视图 { node, update(record, last), dispose() }（群聊用），缺省为回复块
	 * @param {HTMLButtonElement} bottom 回到底部按钮
	 * @param {HTMLElement} [navigator] 会话导航条，未传时不显示导航
	 * @returns {object} 消息更新与重置接口
	 */
	function thread(root, scroll, actions, bottom, navigator) {
		const views = new Map();
		// 各会话离开时的阅读位置：{ requestId, offset, top, atBottom }，按轮次记，屏幕外的轮次只按估计高度占位，像素位置切回后对不上。
		const positions = new Map();
		const navigation =
			navigator &&
			navigatorView(navigator, scroll, root, views, () => {
				stick = false;
			});
		let pending;
		// 最近一次滚动停下时的位置：会话区被藏起后（如选中群聊时先藏起再切换）读不到位置，切换时用它。
		let saved;
		// 重置后的第一次渲染：滚到底前先把屏幕上的最后几轮排好。
		let settle = false;
		let lastId;
		let unseen = false;
		// 是否跟随输出贴底。由用户的滚动决定：往上翻立即停止，回到最底部再恢复。
		// 不用「离底部多近」判断，否则刚开始往上滚时下一帧又被拉回底部。
		let stick = true;
		let lastTop = 0;
		const distance = () => scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop;
		/** 视口里最上面那一轮与从它开头到视口顶部的距离（轮次按页面顺序，二分查找）。@returns {{requestId?: string, offset: number}} 位置 */
		function topTurn() {
			const nodes = [...root.children];
			const top = scroll.getBoundingClientRect().top;
			let low = 0;
			let high = nodes.length - 1;
			let found;
			while (low <= high) {
				const middle = (low + high) >> 1;
				if (nodes[middle].getBoundingClientRect().bottom > top) {
					found = nodes[middle];
					high = middle - 1;
				} else low = middle + 1;
			}
			const requestId = found && [...views].find(([, view]) => view.node === found)?.[0];
			return { requestId, offset: found ? top - found.getBoundingClientRect().top : 0 };
		}
		/** 当前阅读位置。@returns {{requestId?: string, offset?: number, top: number, atBottom: boolean}} 位置 */
		const where = () =>
			stick ? { top: scroll.scrollTop, atBottom: true } : { ...topTurn(), top: scroll.scrollTop, atBottom: false };
		/** 滚到底：先从最后一轮往前把盖满视口的几轮按实际内容排好（每批一次排版），估计高度会让「底部」落在实际底部之前。@returns {void} */
		function toBottom() {
			const releases = [];
			let node = root.lastElementChild;
			for (let covered = 0; node && covered < scroll.clientHeight; ) {
				const batch = [];
				for (let guess = covered; node && guess < scroll.clientHeight; node = node.previousElementSibling) {
					batch.push(node);
					guess += node.getBoundingClientRect().height;
				}
				releases.push(showTurns(batch));
				for (const item of batch) covered += item.getBoundingClientRect().height;
			}
			scroll.scrollTop = scroll.scrollHeight;
			for (const release of releases) release();
		}
		/** 回到离开时的位置：同一轮的同一偏移；这一轮已不在（如重新回答）时按像素位置。@param {object} position 位置 @returns {void} */
		function restore(position) {
			if (position.atBottom) return toBottom();
			const node = views.get(position.requestId)?.node;
			if (!node) {
				scroll.scrollTop = Math.min(position.top, scroll.scrollHeight - scroll.clientHeight);
				return;
			}
			const release = showTurns([node]);
			scroll.scrollTop += node.getBoundingClientRect().top - scroll.getBoundingClientRect().top + position.offset;
			release();
		}
		function syncBottom() {
			const away = !scroll.hidden && distance() >= 65;
			if (!away) unseen = false;
			// 每次更新与滚动都会走到这里，值没变时不写。
			bottom.toggleAttribute("hidden", !away);
			bottom.toggleAttribute("data-unseen", unseen);
			const label = unseen ? "回到底部，有新消息" : "回到底部";
			if (bottom.getAttribute("aria-label") !== label) bottom.setAttribute("aria-label", label);
			// 下方还有内容时底部渐隐，贴底时不遮挡最后一行。
			scroll.toggleAttribute("data-more", !scroll.hidden && distance() > 1);
		}
		scroll.addEventListener(
			"scroll",
			() => {
				// 先看是否到底：内容收起导致位置被压回底部时仍算贴底。滚轮、键盘、拖动滚动条往上都会让位置变小。
				if (distance() < 4) stick = true;
				else if (scroll.scrollTop < lastTop - 1) stick = false;
				lastTop = scroll.scrollTop;
				syncBottom();
			},
			{ passive: true },
		);
		// 滚轮往上在滚动真正发生前就停止跟随，避免这一帧的输出又把位置拉回底部。
		scroll.addEventListener(
			"wheel",
			(event) => {
				if (event.deltaY < 0) stick = false;
			},
			{ passive: true },
		);
		scroll.addEventListener("scrollend", () => {
			if (scroll.getClientRects().length) saved = where();
		});
		bottom.addEventListener("click", () => {
			const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
			// 沿途的轮次先排好，否则终点停在实际底部之前。点下即恢复跟随：输出中途还在变高，下一个分片会把位置带到新的底部；
			// 滚动途中往上滚照样取消。
			const release = root.lastElementChild ? showTurns(turnsToward(scroll, root.lastElementChild)) : () => {};
			stick = true;
			scroll.scrollTo({ top: scroll.scrollHeight, behavior: reduced ? "auto" : "smooth" });
			release();
		});
		return {
			/** 切换会话前记住旧会话的位置。@param {string} [previous] 旧会话 @param {string} [next] 新会话 @returns {void} */
			reset(previous, next) {
				if (previous && views.size)
					positions.set(previous, scroll.getClientRects().length ? where() : (saved ?? { top: lastTop, atBottom: stick }));
				for (const view of views.values()) view.dispose();
				root.replaceChildren();
				views.clear();
				scroll.scrollTop = 0;
				pending = next ? positions.get(next) : undefined;
				saved = undefined;
				settle = true;
				lastId = undefined;
				stick = pending?.atBottom ?? true;
				unseen = false;
				navigation?.reset();
			},
			/**
			 * 按请求记录更新消息。
			 * @param {Iterable<object>} records 请求记录
			 * @param {boolean} [forceFollow] 是否强制贴底
			 * @param {Set<string>} [touched] 合并到同一帧的流式更新动过的请求：只更新这些、新出现的与前后两次的最后一轮，缺省时全部更新
			 * @returns {void}
			 */
			update(records, forceFollow = false, touched) {
				// 紧凑会话刚出现滚动条时，停在顶部仍代表用户正在回看。
				const offset = scroll.scrollTop;
				const height = scroll.scrollHeight;
				const overflow = height - scroll.clientHeight;
				// 重置后的第一次渲染若在会话区藏起时做了，显示出来后仍要滚到底。
				const follow = forceFollow || overflow <= 0 || (offset > 0 && stick) || (settle && stick);
				let cursor = root.firstElementChild;
				const list = [...records];
				const calls = callSpans(list);
				const last = list.at(-1)?.requestId;
				const fresh = [];
				for (const [index, record] of list.entries()) {
					const { requestId } = record;
					const created = !views.has(requestId);
					if (created) views.set(requestId, actions.view?.(requestId) ?? message(requestId, actions));
					const view = views.get(requestId);
					if (created) fresh.push(view);
					// 「是否最后一轮」决定重新回答等按钮，最后一轮换了人时新旧两轮都要更新。
					if (!touched || created || touched.has(requestId) || requestId === last || requestId === lastId)
						view.update(record, index === list.length - 1, calls.get(requestId));
					if (view.node !== cursor) root.insertBefore(view.node, cursor);
					cursor = view.node.nextElementSibling;
				}
				lastId = last;
				// 新轮次先更新再插入：插入后、定滚动位置前补画插件代码块，插件量得到宽度，画出的高度也算进贴底。
				for (const view of fresh) view.flush?.();
				// 重新回答会从会话中移除一轮，列表里已不存在的轮次一并移出。
				const kept = new Set(list.map(({ requestId }) => requestId));
				for (const [requestId, view] of views) {
					if (kept.has(requestId)) continue;
					view.dispose();
					view.node.remove();
					views.delete(requestId);
				}
				// 会话区被藏起（管理页、群聊盖住）时没有排版，位置读不出也写不进：待恢复的位置留到重新显示后的那次重绘。
				const laidOut = scroll.getClientRects().length > 0;
				if (pending && views.size) {
					// 会话内容首次渲染后回到上次离开的位置，离开时贴底的会话继续跟随输出。
					if (laidOut) {
						restore(pending);
						pending = undefined;
					}
				} else if (follow) {
					if (settle && views.size && laidOut) toBottom();
					else scroll.scrollTop = scroll.scrollHeight;
				} else if (scroll.scrollHeight > height) {
					// 不跟随时不改写滚动位置：输出追加在下方，阅读位置本来就不变；
					// 逐帧写回同一位置会打断滚轮的平滑滚动，流式输出时上下滚动就会发涩。
					unseen = true;
				}
				if (views.size && laidOut) settle = false;
				syncBottom();
				navigation?.update(list);
			},
			/**
			 * 跳到某轮并短暂高亮关键词，覆盖切换会话时待恢复的阅读位置。
			 * @param {string} requestId 请求 ID
			 * @param {string} [query] 关键词
			 * @returns {boolean} 该轮已渲染且会话区看得见时为 true；会话区被藏起（管理页盖住）时留给重新显示后的那次重绘
			 */
			reveal(requestId, query) {
				const view = views.get(requestId);
				if (!view || !scroll.getClientRects().length) return false;
				pending = undefined;
				// 命中的是收起来的进展：先展开，否则高亮了也看不见。
				const needle = query?.toLocaleLowerCase();
				for (const box of needle ? view.node.querySelectorAll(".step-process:not([open])") : []) {
					const words = [...box.querySelectorAll(".message-progress")];
					if (words.some((node) => node.textContent.toLocaleLowerCase().includes(needle))) box.open = true;
				}
				scrollToTurn(scroll, view.node, () => {
					stick = false;
				});
				flashTurn(view.node, query);
				return true;
			},
		};
	}

	return {
		arrangeSessions,
		relativeTime,
		sessionList,
		workspaceLocation,
		bindComposer,
		sendState,
		paintSend,
		thread,
		toolSteps,
		markReviewed,
		stepProgress,
		duration,
		watchClock,
		inputRecall,
		navigatorTurn,
		turnPreview,
		queueBar,
		quoteInsertion,
		selectionActions,
		artifactMeta,
		mentionQuery,
		slashQuery,
		mentionSource,
		slashSource,
		completionPicker,
		retryLabel,
	};
})();
