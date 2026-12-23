/**
 * Flower 插件程序的帮手（零依赖，Node 20 及以上）：把一组工具包装成经标准输入输出通信的 MCP 服务。复制进插件包使用：
 *
 *   import { serve } from "./flower-tools.mjs";
 *   serve({
 *     name: "orders",
 *     tools: [{ name: "find_order", description: "按订单号查询", inputSchema: { … }, readOnly: true, run: async (input, { signal }) => "…" }],
 *   });
 *
 * run 返回文字、可转成 JSON 的值或 { content, isError }；抛错按工具错误交回模型；对话里取消调用时 signal 中止。
 * 只实现 Flower 用到的部分：initialize、tools/list、tools/call、ping 与取消通知。
 */
import { createInterface } from "node:readline";

/**
 * 工具结果整理成 MCP 的 { content, isError }。
 * @param {unknown} value run 的返回值 @returns {{content: {type: string, text: string}[], isError?: boolean}} 结果
 */
function resultOf(value) {
	if (typeof value === "string") return { content: [{ type: "text", text: value }] };
	if (Array.isArray(value?.content)) return { content: value.content, ...(value.isError === true && { isError: true }) };
	return { content: [{ type: "text", text: value === undefined ? "" : JSON.stringify(value) }] };
}

/**
 * 开始服务：读标准输入的请求、往标准输出写回复。标准输入关闭（Flower 停用插件或退出）时中止进行中的调用，进程随之结束。
 * @param {object} options 选项
 * @param {string} [options.name] 服务名 @param {string} [options.version] 版本
 * @param {{name: string, description: string, inputSchema?: object, readOnly?: boolean, run: (input: object, context: {signal: AbortSignal}) => unknown}[]} options.tools 工具
 * @returns {void}
 */
export function serve({ name = "flower-plugin", version = "1.0.0", tools }) {
	if (!Array.isArray(tools) || !tools.length) throw new Error("serve 要有 tools");
	for (const tool of tools)
		if (typeof tool?.name !== "string" || typeof tool.description !== "string" || typeof tool.run !== "function")
			throw new Error("每个工具要有 name、description 与 run");
	const byName = new Map(tools.map((tool) => [tool.name, tool]));
	// 请求编号 → 中止控制
	const running = new Map();
	const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
	const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
	const failure = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });

	async function call(id, params) {
		const tool = byName.get(params?.name);
		if (!tool) return failure(id, -32602, `没有工具 ${params?.name}`);
		const controller = new AbortController();
		running.set(id, controller);
		try {
			reply(id, resultOf(await tool.run(params.arguments ?? {}, { signal: controller.signal })));
		} catch (error) {
			// 已取消的调用 Flower 不再等结果，不用回。
			if (!controller.signal.aborted)
				reply(id, { content: [{ type: "text", text: String(error?.message ?? error) || "工具出错" }], isError: true });
		} finally {
			running.delete(id);
		}
	}

	const lines = createInterface({ input: process.stdin });
	lines.on("line", (line) => {
		let message;
		try {
			message = JSON.parse(line);
		} catch {
			return;
		}
		if (message?.method === "notifications/cancelled") {
			running.get(message.params?.requestId)?.abort(new Error("已取消"));
			return;
		}
		// 其余通知（没有 id）不用回。
		if (message?.id === undefined || typeof message.method !== "string") return;
		const { id, method, params } = message;
		if (method === "initialize")
			reply(id, {
				protocolVersion: params?.protocolVersion ?? "2025-06-18",
				capabilities: { tools: {} },
				serverInfo: { name, version },
			});
		else if (method === "tools/list")
			reply(id, {
				tools: tools.map((tool) => ({
					name: tool.name,
					description: tool.description,
					inputSchema: tool.inputSchema ?? { type: "object", properties: {} },
					...(tool.readOnly === true && { annotations: { readOnlyHint: true } }),
				})),
			});
		else if (method === "tools/call") void call(id, params);
		else if (method === "ping") reply(id, {});
		else failure(id, -32601, `不支持 ${method}`);
	});
	lines.on("close", () => {
		for (const controller of running.values()) controller.abort(new Error("Flower 已关闭插件程序"));
	});
}
