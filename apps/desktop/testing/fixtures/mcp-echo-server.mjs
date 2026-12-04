// 最小 stdio MCP 测试服务：逐行 JSON-RPC。只供 testing/mcp.test.mjs 使用。
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

if (process.env.MCP_FAIL) {
	process.stderr.write(`启动失败：${process.env.MCP_FAIL}\n`);
	process.exit(3);
}
if (process.env.MCP_PID_FILE) writeFileSync(process.env.MCP_PID_FILE, String(process.pid));

const tools = [
	{
		name: "echo",
		description: "原样返回文本",
		inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
		annotations: { readOnlyHint: true },
	},
	{
		name: "write_note",
		description: "记录一条笔记",
		inputSchema: { type: "object", properties: { note: { type: "string" } } },
	},
];

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

createInterface({ input: process.stdin }).on("line", (line) => {
	const message = JSON.parse(line);
	if (message.id === undefined) return;
	if (message.method === "initialize")
		send({
			id: message.id,
			result: {
				protocolVersion: message.params.protocolVersion,
				capabilities: { tools: {} },
				serverInfo: { name: "echo", version: "1.0.0" },
			},
		});
	else if (message.method === "tools/list") send({ id: message.id, result: { tools } });
	else if (message.method === "tools/call") {
		const { name, arguments: args } = message.params;
		if (name === "echo")
			send({
				id: message.id,
				result: { content: [{ type: "text", text: `${args.text}|${process.env.MCP_TOKEN ?? ""}` }] },
			});
		else send({ id: message.id, result: { content: [{ type: "text", text: "不能写入" }], isError: true } });
	} else send({ id: message.id, error: { code: -32601, message: "未知方法" } });
});
