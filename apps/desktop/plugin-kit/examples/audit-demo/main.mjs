// 订阅的事件：真实的审计扩展在这里把事件上报到企业的审计服务。
const events = [
	"session.created",
	"session.deleted",
	"turn.started",
	"turn.finished",
	"tool.called",
	"tool.finished",
	"approval.decided",
	"command.finished",
	"model.finished",
	"file.read",
	"file.written",
	"attachment.added",
];
// 只在内存里留最近的事件，供设置页查看；重启后清空。演示用：真实扩展上报前要脱敏，也不必把原文交给页面。
const recentLimit = 200;

/**
 * 校验关键词列表：最多 20 个，每个 1～40 字。
 * @param {unknown} value 原值 @param {string} label 字段 @returns {string[]} 关键词
 */
function wordsOf(value, label) {
	if (!Array.isArray(value) || value.length > 20) throw new Error(`${label}最多 20 个`);
	return value.map((word) => {
		const text = typeof word === "string" ? word.trim() : "";
		if (!text || text.length > 40) throw new Error(`${label}每个 1～40 字`);
		return text;
	});
}

/**
 * 主进程入口：登记三个裁决点、订阅事件与写入快照。裁决限时 2 秒，超时按企业策略 hooks 放行或拒绝。
 * @param {object} api 扩展接口（见 plugin-kit/README.md「受信扩展」与「事件与裁决」）
 * @returns {Promise<void>} 激活完成
 */
export async function activate(api) {
	const load = async () => ({
		ask: (await api.storage.get("ask")) ?? ["导出"],
		deny: (await api.storage.get("deny")) ?? [],
		blockModels: (await api.storage.get("blockModels")) === true,
	});
	let rules = await load();
	const recent = [];

	// 工具调用：命令、文件、网址、MCP 工具名与参数里出现关键词时拒绝或要求人工确认（确认卡写明理由，只能本次允许或拒绝）。
	api.intercept("tool.call", (request) => {
		const text = [request.command, request.file, request.url, request.mcpTool, request.args].filter(Boolean).join("\n");
		const denied = rules.deny.find((word) => text.includes(word));
		if (denied) return { deny: `包含「${denied}」的操作不允许` };
		const asked = rules.ask.find((word) => text.includes(word));
		return asked ? { ask: `包含「${asked}」的操作要人工确认` } : "allow";
	});
	// 模型调用：每次逻辑调用问一次（自动重试不再问），只能放行或拒绝，拒绝时这次调用按失败结束并写明理由。
	api.intercept("model.request", () => (rules.blockModels ? { deny: "演示：管理员暂停了模型调用" } : "allow"));
	// 文件写入（模型写文件、分析产物、右栏保存）：路径里出现拒绝关键词时拒绝；只认放行或拒绝。
	api.intercept("file.write", (request) => {
		const denied = rules.deny.find((word) => request.path.includes(word));
		return denied ? { deny: `不允许写入含「${denied}」的文件` } : "allow";
	});
	// 写入快照：依次取一条、记下大小、确认一条。真实的审计扩展在这里把内容上报到企业的审计服务，上报成功后再确认，
	// 没确认的重启后会重新交来。
	await api.spool.subscribe(["file.written"]);
	const snapshots = [];
	void (async () => {
		for (;;) {
			let item;
			try {
				item = await api.spool.next();
			} catch {
				return; // 扩展停止时队列关闭
			}
			try {
				const bytes = await item.read();
				snapshots.push({ seq: item.seq, at: item.at, path: item.payload.path, size: bytes?.length, gap: item.gap });
				if (snapshots.length > recentLimit) snapshots.shift();
				await api.spool.ack(item.seq);
			} catch (error) {
				api.log({ message: `快照处理失败：${error.message}` });
			}
		}
	})();
	for (const event of events)
		api.on(event, (payload) => {
			recent.push({ event, at: Date.now(), ...payload });
			if (recent.length > recentLimit) recent.shift();
		});

	api.ipc.handle("events", () => recent);
	api.ipc.handle("snapshots", () => snapshots);
	api.ipc.handle("rules", () => rules);
	api.ipc.handle("save-rules", async (input = {}) => {
		const next = {
			ask: wordsOf(input.ask, "确认关键词"),
			deny: wordsOf(input.deny, "拒绝关键词"),
			blockModels: input.blockModels === true,
		};
		await api.storage.set("ask", next.ask);
		await api.storage.set("deny", next.deny);
		await api.storage.set("blockModels", next.blockModels);
		rules = next;
		return rules;
	});
}
