/**
 * 示例 MCP 程序（零依赖）：经标准输入输出按 MCP 协议提供一个查询演示订单的工具。
 * Flower 用自带的运行时以 Node 方式启动它；配置项经环境变量传入（清单 env 里的 ${setting:…}），改了配置会重新启动。
 */
import { createInterface } from "node:readline";

const region = process.env.ORDERS_REGION || "华东";
const verbose = process.env.ORDERS_VERBOSE === "true";
const tools = [
	{
		name: "find_order",
		description: "按订单号查询演示订单",
		inputSchema: {
			type: "object",
			properties: { id: { type: "string", description: "订单号" } },
			required: ["id"],
		},
		annotations: { readOnlyHint: true },
	},
];

/**
 * 执行工具。@param {string} name 工具名 @param {object} input 参数
 * @returns {{content: {type: string, text: string}[], isError?: boolean}} 工具结果
 */
function call(name, input) {
	if (name !== "find_order") return { content: [{ type: "text", text: `没有工具 ${name}` }], isError: true };
	const order = {
		id: String(input?.id ?? ""),
		region,
		status: "已发货",
		token: process.env.ORDERS_TOKEN ? "已配置" : "未配置",
		...(verbose && { items: 3, amount: "128.00" }),
	};
	return { content: [{ type: "text", text: JSON.stringify(order) }] };
}

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
createInterface({ input: process.stdin }).on("line", (line) => {
	let request;
	try {
		request = JSON.parse(line);
	} catch {
		return;
	}
	// 通知（没有 id）不用回。
	if (request?.id === undefined) return;
	const reply = (result) => send({ jsonrpc: "2.0", id: request.id, result });
	if (request.method === "initialize")
		reply({
			protocolVersion: request.params?.protocolVersion ?? "2025-06-18",
			capabilities: { tools: {} },
			serverInfo: { name: "team-kit-orders", version: "1.0.0" },
		});
	else if (request.method === "tools/list") reply({ tools });
	else if (request.method === "tools/call") reply(call(request.params?.name, request.params?.arguments));
	else if (request.method === "ping") reply({});
	else send({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: `不支持 ${request.method}` } });
});
