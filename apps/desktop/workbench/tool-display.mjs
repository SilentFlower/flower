const attachmentPattern = /^attachment:[a-f\d]{64}$/;
/** 命令说明最多的字数，工具参数与步骤显示共用。 */
export const commandNoteLimit = 60;

/**
 * 长路径保留末尾的目录与文件名，超出时以省略号开头。
 * @param {string} path 工作区相对路径
 * @param {number} limit 最多保留的字符数
 * @returns {string} 适合展示的路径
 */
export function shortPath(path, limit = 120) {
	const characters = Array.from(path);
	if (characters.length <= limit) return path;
	// 文件名比上级目录更能说明对象，截断时从左侧舍弃。
	return `…${characters.slice(characters.length - limit + 1).join("")}`;
}

/**
 * 为工作区工具调用生成展示目标。只读取路径类参数，不保留报告正文等大参数。
 * @param {string} toolName 工具名
 * @param {unknown} args 模型给出的工具参数
 * @param {(id: string) => string | undefined} attachmentName 按 asset: 编号查附件名
 * @param {(path: string) => string} [labelPath] 把附加目录内的绝对路径换成「目录名/相对路径」
 * @returns {string | {target?: string, label?: string} | undefined} 工作区相对路径、附件名，或无目标；命令另带模型写的一句说明
 */
export function describeToolCall(toolName, args, attachmentName, labelPath = (path) => path) {
	if (!args || typeof args !== "object") return undefined;
	const field = (value) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
	const display = (path) => {
		if (!path) return undefined;
		if (attachmentPattern.test(path)) return attachmentName(path.replace("attachment:", "asset:")) ?? "对话附件";
		return shortPath(labelPath(path).replaceAll("\\", "/"));
	};
	if (toolName === "subagent") return describeSubagent(args, field);
	if (toolName === "run_command") {
		// 保留换行：点开步骤要看得到完整命令，标题行由界面压成一行。更长的以审批卡与命令输出文件为准。
		const command = field(args.command);
		if (!command) return undefined;
		const shown = Array.from(command).length > 990 ? `${Array.from(command).slice(0, 989).join("")}…` : command;
		// 说明是模型写的，只用在步骤显示，不进审批、审核与审计。这里拿到的是还没校正过的参数，写长了自己截。
		const label = Array.from(field(args.description)?.replace(/\s+/g, " ") ?? "")
			.slice(0, commandNoteLimit)
			.join("");
		return { target: args.background === true ? `后台：${shown}` : shown, ...(label && { label }) };
	}
	if (toolName === "command_job") return describeCommandJob(args, field);
	if (toolName === "read_web_page") {
		const url = URL.parse(field(args.url) ?? "");
		const shown = url ? `${url.host}${url.pathname === "/" ? "" : url.pathname}` : field(args.url);
		return shown && (Array.from(shown).length > 80 ? `${Array.from(shown).slice(0, 79).join("")}…` : shown);
	}
	if (toolName === "browser") return describeBrowser(args, field);
	if (toolName === "computer") return describeComputer(args, field);
	if (toolName === "app") return describeApp(args, field);
	if (toolName === "web_search") {
		const query = field(args.query);
		return query && Array.from(query).slice(0, 80).join("");
	}
	if (toolName === "search_files" || toolName === "find_files") {
		const pattern = field(args.pattern);
		const scope = [field(args.path), field(args.glob)].filter(Boolean).map(display).join(" · ");
		return (
			pattern &&
			(scope ? `${Array.from(pattern).slice(0, 80).join("")} · ${scope}` : Array.from(pattern).slice(0, 80).join(""))
		);
	}
	if (toolName === "list_workspace") {
		const directory = field(args.directory);
		return !directory || directory === "." ? "工作区" : display(directory);
	}
	if (toolName === "write_report") return display(field(args.input));
	// 计划只显示标题，正文在审阅卡中展示。
	if (toolName === "submit_plan") {
		const title = field(args.title);
		return title && Array.from(title).slice(0, 60).join("");
	}
	// 目标模式：清单写进度，结束标记写完成或卡住；依据在目标条里展示。
	if (toolName === "update_todos") {
		const items = Array.isArray(args.items) ? args.items : [];
		return items.length ? `${items.filter((item) => item?.status === "done").length}/${items.length} 已完成` : undefined;
	}
	if (toolName === "update_goal") return { complete: "标记已完成", blocked: "标记卡住" }[args.status];
	// 子代理的中途汇报：写明是提问还是进度，正文截短。
	if (toolName === "report_to_parent") {
		const text = field(args.message);
		return text && `${args.kind === "question" ? "提问" : "进度"} · ${Array.from(text).slice(0, 40).join("")}`;
	}
	// 记忆：目标写明操作，如「记住 · 金额用万元」「搜索记忆 · 预算表」。
	if (toolName === "memory") {
		const brief = (value) => field(value) && Array.from(field(value)).slice(0, 40).join("");
		if (args.action === "save") return brief(args.text) && `记住 · ${brief(args.text)}`;
		if (args.action === "update")
			return `更新记忆 ${field(args.entry) ?? ""}${brief(args.text) ? ` · ${brief(args.text)}` : ""}`;
		if (args.action === "forget") return `忘记 ${field(args.entry) ?? ""}`.trim();
		if (args.action === "search") return brief(args.query) && `搜索记忆 · ${brief(args.query)}`;
		if (args.action === "read") return "读取以前的会话";
		return undefined;
	}
	if (toolName === "skill")
		return [field(args.skill), display(field(args.path))].filter(Boolean).join(" · ") || undefined;
	// 参考资料：搜索写关键词，读取写资料名与位置，如「搜索资料 · 退货政策」「退货手册.pdf · 位置 1200」。
	if (toolName === "knowledge") {
		const query = field(args.query);
		if (query) return `搜索资料 · ${Array.from(query).slice(0, 40).join("")}`;
		const name = field(args.document);
		return name && (Number.isSafeInteger(args.offset) && args.offset > 0 ? `${name} · 位置 ${args.offset}` : name);
	}
	// 交给伙伴：「名字：交代的事首行」，往来卡片按开头的名字找头像。
	if (toolName === "ask_partner") {
		const name = field(args.partner);
		const task = field(args.task)?.split("\n", 1)[0].trim();
		return name && (task ? `${name}：${Array.from(task).slice(0, 60).join("")}` : name);
	}
	const target = display(field(args.path));
	// 看画面时写明看的是哪几页或哪张表。
	const pages = toolName === "view_document" && field(args.pages) ? `第 ${field(args.pages)} 页` : undefined;
	const part = pages ?? (["analyze_excel", "view_document"].includes(toolName) ? field(args.sheet) : undefined);
	return target && part ? `${target} · ${part}` : target;
}

/**
 * 浏览器工具的展示目标：打开的网站或操作的元素编号。输入的文字不在这里显示，结果首行说明里密码框已隐藏。
 * @param {object} args 模型给出的参数
 * @param {(value: unknown) => string | undefined} field 读取非空字符串
 * @returns {string | undefined} 展示目标
 */
function describeBrowser(args, field) {
	const ref = field(args.ref);
	if (args.action === "navigate") {
		const url = URL.parse(field(args.url) ?? "");
		const shown = url ? `${url.host}${url.pathname === "/" ? "" : url.pathname}` : field(args.url);
		return shown && `打开 ${Array.from(shown).length > 80 ? `${Array.from(shown).slice(0, 79).join("")}…` : shown}`;
	}
	if (args.action === "click") return ref && `点击 ${ref}`;
	if (args.action === "type") return ref && `输入到 ${ref}`;
	if (args.action === "select") return ref && `选择 ${ref}`;
	if (args.action === "press") return field(args.key) && `按 ${field(args.key)}`;
	if (args.action === "scroll") return args.direction === "up" ? "向上滚动" : "向下滚动";
	if (args.action === "switch_tab") return field(args.tab) && `切换到 ${field(args.tab)}`;
	if (args.action === "close_tab") return field(args.tab) && `关闭 ${field(args.tab)}`;
	if (args.action === "dialog") return args.accept === true ? "下次对话框选确定" : "对话框恢复取消";
	if (args.action === "upload") return ref && `上传到 ${ref}`;
	if (args.action === "script") return "运行脚本";
	return { snapshot: "查看页面", back: "后退", screenshot: "截图", tabs: "查看标签", new_tab: "新开标签" }[args.action];
}

/**
 * 应用自管理工具的展示目标：只写动作与标题，不写任务原文与设置的内容。
 * @param {object} args 模型给出的参数
 * @param {(value: unknown) => string | undefined} field 读取非空字符串
 * @returns {string | undefined} 展示目标
 */
function describeApp(args, field) {
	const brief = (value) => (field(value) ? ` · ${Array.from(field(value)).slice(0, 40).join("")}` : "");
	const names = {
		status: "查看应用状态",
		updates: "查看更新内容",
		automations: "查看定时任务",
		save_automation: "保存定时任务",
		pause: "暂停定时任务",
		resume: "恢复定时任务",
		run: "立即运行定时任务",
		remove: "删除定时任务",
		set: "改设置",
		plugin: "启停插件",
	};
	const name = Object.hasOwn(names, args.action) ? names[args.action] : undefined;
	if (args.action === "save_automation") return `${name}${brief(args.automation?.title)}`;
	return name && `${name}${args.action === "set" ? brief(args.key) : args.action === "plugin" ? brief(args.id) : ""}`;
}

/**
 * 操作电脑工具的展示目标：只写动作与编号。目标会进审计事件，不带窗口标题、控件名与输入的文字。
 * @param {object} args 模型给出的参数
 * @param {(value: unknown) => string | undefined} field 读取非空字符串
 * @returns {string | undefined} 展示目标
 */
function describeComputer(args, field) {
	// 摘要在校验参数之前就生成：模型可能误把标题、按钮名填进来，不像编号、地址与按键的一律不写。
	const known = (value, pattern) => (pattern.test(field(value) ?? "") ? ` ${value}` : "");
	const view = known(args.window, /^w\d{1,6}$/);
	const target = known(args.ref, /^(?:e\d{1,7}|[A-Z]{1,3}\d{1,7})$/);
	const spot = (value) => (/^\s*\d{1,5}\s*[,，]\s*\d{1,5}\s*$/.test(field(value) ?? "") ? ` (${value.trim()})` : "");
	if (args.action === "windows") return "查看打开的窗口";
	if (args.action === "read") return `读取窗口${view}`;
	if (args.action === "screenshot") return `窗口截图${view}`;
	if (args.action === "click") {
		const verb = { double: "双击", right: "右键点击", hold: "长按" }[args.kind] ?? "点击";
		const times = Number.isInteger(args.times) && args.times > 1 ? ` × ${args.times}` : "";
		return `${verb}${args.at === undefined ? target : spot(args.at)}${times}`;
	}
	if (args.action === "drag") return `拖动${spot(args.from)} →${spot(args.to)}`;
	if (args.action === "type") return `输入到控件${target}`;
	if (args.action === "key")
		return `按键${known(args.key, /^(?:Enter|Tab|Escape|Backspace|Delete|Arrow(?:Up|Down|Left|Right)|Page(?:Up|Down)|Home|End|(?:Ctrl|Cmd)\+[ACSVXZ])$/)}`;
	if (args.action === "scroll") return args.direction === "up" ? "向上滚动" : "向下滚动";
	return undefined;
}

/**
 * 命令管理工具的展示目标：写明动作与命令编号。
 * @param {object} args 模型给出的参数
 * @param {(value: unknown) => string | undefined} field 读取非空字符串
 * @returns {string | undefined} 展示目标
 */
function describeCommandJob(args, field) {
	const id = field(args.id) ?? "";
	if (args.action === "list") return "查看命令";
	if (args.action === "read") return `读取命令输出 ${id}`.trim();
	if (args.action === "wait") return `等命令跑完 ${id}`.trim();
	if (args.action === "stop") return `停止命令 ${id}`.trim();
	return undefined;
}

const subagentActions = {
	capabilities: "查看子代理能力",
	list: "查看子代理",
	get: "读取子代理结果",
	wait: "等待子代理",
	stop: "停止子代理",
	steer: "向子代理插话",
	follow_up: "给子代理追加任务",
	resume: "续跑子代理",
};

/**
 * 子代理工具的展示目标：派发写明数量或标题，控制动作写明操作。
 * @param {object} args 模型给出的参数
 * @param {(value: unknown) => string | undefined} field 读取非空字符串
 * @returns {string | undefined} 展示目标
 */
function describeSubagent(args, field) {
	const action = field(args.action) ?? "run";
	if (action !== "run") return subagentActions[action];
	if (Array.isArray(args.tasks)) return `派出 ${args.tasks.length} 个子代理`;
	const name = field(args.title) ?? field(args.agent);
	return name ? `派出子代理：${name}` : "派出子代理";
}
