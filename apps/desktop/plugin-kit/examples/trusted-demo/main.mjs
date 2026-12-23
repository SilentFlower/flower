// 示例订单：真实扩展在这里经 api.fetch 调业务系统。
const orders = {
	A1001: { status: "已发货", carrier: "示例物流", eta: "明天" },
	A1002: { status: "待付款" },
};

/**
 * 主进程入口：随安装包提供时才会运行，与 Flower 主程序同一进程、同等权限。
 * 登记的工具、页面调用与系统提示挂在扩展自己的作用域上，激活失败或退出时由 Flower 撤销。
 * @param {object} api 扩展接口（见 plugin-kit/README.md「受信扩展」）
 * @returns {Promise<void>} 激活完成（限时 10 秒）
 */
export async function activate(api) {
	// 只读工具：Base 档照样出审批卡，只读角色与计划模式也能用；记住的规则按扩展区分，不与同名 MCP 服务串用。
	api.tools.register({
		name: "lookup_order",
		description: "按订单号查询示例订单的状态（示例数据）。",
		inputSchema: {
			type: "object",
			properties: { order: { type: "string", description: "订单号，如 A1001" } },
			required: ["order"],
		},
		readOnly: true,
		async run({ order }) {
			await api.storage.set("calls", ((await api.storage.get("calls")) ?? 0) + 1);
			const found = orders[String(order).trim().toUpperCase()];
			if (!found) return { content: [{ type: "text", text: `没有找到订单 ${order}。` }], isError: true };
			return JSON.stringify({ order, ...found });
		},
	});
	api.prompts.add("本机装有「示例企业扩展」：用户问到订单状态时，用 lookup_order 工具按订单号查询，不要猜测。");
	// 页面调用：设置页经 ctx.invoke("status") 读状态。页面里的其他插件代码也能调到这里，敏感操作要在这里自行核对。
	api.ipc.handle("status", async () => ({
		calls: (await api.storage.get("calls")) ?? 0,
		token: Boolean(await api.secrets.get("token")),
	}));
	api.ipc.handle("save-token", async (token) => {
		if (typeof token !== "string" || !token.trim()) throw new Error("请填写示例令牌");
		await api.secrets.set("token", token.trim());
		api.log({ message: "示例令牌已更新" });
		return true;
	});
}

/** 退出时调用（限时 2 秒）。这里没有要收尾的，只为示范。 */
export function deactivate() {}
