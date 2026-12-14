const attachmentPattern = /^attachment:[a-f\d]{64}$/;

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
 * @returns {string | undefined} 工作区相对路径、附件名，或无目标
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
		const command = field(args.command)?.replace(/\s+/g, " ");
		if (!command) return undefined;
		const shown = Array.from(command).length > 120 ? `${Array.from(command).slice(0, 119).join("")}…` : command;
		return args.background === true ? `后台：${shown}` : shown;
	}
	if (toolName === "command_job") return describeCommandJob(args, field);
	if (toolName === "read_web_page") {
		const url = URL.parse(field(args.url) ?? "");
		const shown = url ? `${url.host}${url.pathname === "/" ? "" : url.pathname}` : field(args.url);
		return shown && (Array.from(shown).length > 80 ? `${Array.from(shown).slice(0, 79).join("")}…` : shown);
	}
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
	if (toolName === "skill")
		return [field(args.skill), display(field(args.path))].filter(Boolean).join(" · ") || undefined;
	const target = display(field(args.path));
	const sheet = toolName === "analyze_excel" ? field(args.sheet) : undefined;
	return target && sheet ? `${target} · ${sheet}` : target;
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
