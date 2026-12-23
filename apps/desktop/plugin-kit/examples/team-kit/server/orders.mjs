/**
 * 示例插件程序：用 flower-tools.mjs 提供一个查询演示订单的工具。
 * Flower 用自带的运行时以 Node 方式启动它；配置项经环境变量传入（清单 env 里的 ${setting:…}），改了配置会重新启动。
 */
import { serve } from "./flower-tools.mjs";

const region = process.env.ORDERS_REGION || "华东";
const verbose = process.env.ORDERS_VERBOSE === "true";

serve({
	name: "team-kit-orders",
	tools: [
		{
			name: "find_order",
			description: "按订单号查询演示订单",
			inputSchema: {
				type: "object",
				properties: { id: { type: "string", description: "订单号" } },
				required: ["id"],
			},
			readOnly: true,
			run: ({ id }) => ({
				id: String(id ?? ""),
				region,
				status: "已发货",
				token: process.env.ORDERS_TOKEN ? "已配置" : "未配置",
				...(verbose && { items: 3, amount: "128.00" }),
			}),
		},
	],
});
