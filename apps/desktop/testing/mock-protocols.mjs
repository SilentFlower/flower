import { once } from "node:events";
import { createServer } from "node:http";

/** 启动只用于验收的多接口回环模型：同一个本机服务同时提供 Anthropic Messages、Google Gemini 与 OpenAI Responses。
 * 路径前缀区分接口：`/anthropic`（SDK 自拼 `/v1/messages`）、`/gemini/v1beta`、`/openai/v1`。
 * 对话应答由 `reply({ api, body, round })` 决定，返回 `{ text?, thinking?, toolCall?: { name, arguments }, usage? }`；
 * round 为该接口第几次对话请求（从 0 起）。缺省回复「收到。」。
 * 故障脚本按对话请求的到达顺序逐条消费：`{ status, body?, headers? }` 直接应答，`{ reset: true }` 断开连接。
 * 识别到自动标题的系统提示时按 `titleReply` 回复，单独记录，不消费故障脚本。
 * @param options 各接口的模型清单、可选 Key、应答函数、标题回复与故障脚本
 * @returns 各接口的地址、调用记录、可追加的故障脚本和关闭操作
 */
export async function startMockProtocols({
	models = { anthropic: ["claude-sonnet-5-5"], gemini: ["gemini-2.5-pro"], openai: ["gpt-5.2"] },
	apiKey,
	reply = () => ({ text: "收到。" }),
	titleReply = () => "回环标题",
	faults = [],
} = {}) {
	const observations = { requests: [], discovery: [], titles: [] };
	const rounds = { anthropic: 0, gemini: 0, openai: 0 };
	const handler = async (req, res) => {
		// 每次应答后关闭连接，故障脚本落在新连接上才可预期。
		res.shouldKeepAlive = false;
		try {
			const url = new URL(req.url, "http://127.0.0.1");
			const api = url.pathname.split("/")[1];
			const headers = {
				authorization: req.headers.authorization,
				"x-api-key": req.headers["x-api-key"],
				"x-goog-api-key": req.headers["x-goog-api-key"],
				"anthropic-version": req.headers["anthropic-version"],
			};
			const expected = typeof apiKey === "function" ? apiKey() : apiKey;
			const presented =
				req.headers["x-api-key"] ?? req.headers["x-goog-api-key"] ?? req.headers.authorization?.replace(/^Bearer /, "");
			const authorized = expected ? presented === expected : !presented;
			if (req.method === "GET") {
				observations.discovery.push({ api, path: url.pathname, search: url.search, headers });
				if (!authorized) return void res.writeHead(401).end();
				const list = {
					"/anthropic/v1/models": () => ({
						data: models.anthropic.map((id) => ({ id, type: "model", display_name: id })),
						has_more: false,
					}),
					"/gemini/v1beta/models": () => ({
						models: [
							...models.gemini.map((id) => ({
								name: `models/${id}`,
								supportedGenerationMethods: ["generateContent", "countTokens"],
							})),
							{ name: "models/text-embedding-004", supportedGenerationMethods: ["embedContent"] },
						],
					}),
					"/openai/v1/models": () => ({ object: "list", data: models.openai.map((id) => ({ id, object: "model" })) }),
				}[url.pathname];
				if (!list) return void res.writeHead(404).end();
				return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(list()));
			}
			const chunks = [];
			for await (const chunk of req) chunks.push(chunk);
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
			const route =
				url.pathname === "/anthropic/v1/messages"
					? "anthropic"
					: /^\/gemini\/v1beta\/models\/[^/]+:streamGenerateContent$/.test(url.pathname)
						? "gemini"
						: url.pathname === "/openai/v1/responses"
							? "openai"
							: undefined;
			if (!route) return void res.writeHead(404).end();
			if (isTitle(route, body)) {
				const text = await titleReply(body);
				observations.titles.push({ api: route, body, headers });
				return void send(res, route, body, { text }, url);
			}
			observations.requests.push({ api: route, path: url.pathname, search: url.search, headers, body });
			const fault = faults.shift();
			if (fault?.reset) return void req.socket.destroy();
			if (fault?.status) {
				res.writeHead(fault.status, { "content-type": "application/json", ...fault.headers });
				return void res.end(JSON.stringify(fault.body ?? { error: { message: `mock ${fault.status}` } }));
			}
			if (!authorized) return void res.writeHead(401).end();
			const answer = (await reply({ api: route, body, round: rounds[route]++ })) ?? { text: "收到。" };
			send(res, route, body, answer, url);
		} catch (error) {
			if (!res.headersSent) res.writeHead(500).end(String(error));
			else res.destroy();
		}
	};
	const server = createServer(handler);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const origin = `http://127.0.0.1:${server.address().port}`;
	return {
		origin,
		baseUrls: { anthropic: `${origin}/anthropic`, gemini: `${origin}/gemini/v1beta`, openai: `${origin}/openai/v1` },
		observations,
		faults,
		close: () => new Promise((resolve) => server.close(resolve)),
	};
}

/** 判断请求是否为自动标题。@param {string} api 接口 @param {object} body 请求体 @returns {boolean} 系统提示含「生成会话标题」时为真 */
function isTitle(api, body) {
	const system =
		api === "anthropic"
			? JSON.stringify(body.system ?? "")
			: api === "gemini"
				? JSON.stringify(body.systemInstruction ?? "")
				: JSON.stringify(
						body.instructions ?? body.input?.filter?.((item) => ["system", "developer"].includes(item.role)) ?? "",
					);
	return system.includes("生成会话标题");
}

/** 按接口写出流式应答。@param res HTTP 应答 @param {string} api 接口 @param {object} body 请求体 @param {object} answer 应答内容 @returns {void} */
function send(res, api, body, answer, url) {
	res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
	const usage = { input: 12, output: 7, cacheRead: 0, ...answer.usage };
	const model = body.model ?? decodeURIComponent(url.pathname.match(/models\/([^/:]+):/)?.[1] ?? "");
	if (api === "anthropic") return anthropicStream(res, model, answer, usage);
	if (api === "gemini") return geminiStream(res, answer, usage);
	return responsesStream(res, model, answer, usage);
}

function anthropicStream(res, model, { text, thinking, toolCall }, usage) {
	const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
	event("message_start", {
		message: {
			id: "msg_mock",
			type: "message",
			role: "assistant",
			model,
			content: [],
			stop_reason: null,
			usage: {
				input_tokens: usage.input,
				output_tokens: 0,
				cache_read_input_tokens: usage.cacheRead,
				cache_creation_input_tokens: 0,
			},
		},
	});
	let index = 0;
	if (thinking) {
		event("content_block_start", { index, content_block: { type: "thinking", thinking: "", signature: "" } });
		event("content_block_delta", { index, delta: { type: "thinking_delta", thinking } });
		event("content_block_delta", { index, delta: { type: "signature_delta", signature: "sig-anthropic-mock" } });
		event("content_block_stop", { index });
		index++;
	}
	if (text) {
		event("content_block_start", { index, content_block: { type: "text", text: "" } });
		event("content_block_delta", { index, delta: { type: "text_delta", text } });
		event("content_block_stop", { index });
		index++;
	}
	if (toolCall) {
		event("content_block_start", {
			index,
			content_block: { type: "tool_use", id: "toolu_mock_1", name: toolCall.name, input: {} },
		});
		event("content_block_delta", {
			index,
			delta: { type: "input_json_delta", partial_json: JSON.stringify(toolCall.arguments) },
		});
		event("content_block_stop", { index });
	}
	event("message_delta", {
		delta: { stop_reason: toolCall ? "tool_use" : "end_turn", stop_sequence: null },
		usage: { output_tokens: usage.output },
	});
	event("message_stop", {});
	res.end();
}

function geminiStream(res, { text, thinking, toolCall }, usage) {
	const chunk = (parts, final) =>
		res.write(
			`data: ${JSON.stringify({
				candidates: [{ content: { role: "model", parts }, index: 0, ...(final && { finishReason: "STOP" }) }],
				...(final && {
					usageMetadata: {
						promptTokenCount: usage.input,
						candidatesTokenCount: usage.output,
						cachedContentTokenCount: usage.cacheRead,
						totalTokenCount: usage.input + usage.output,
					},
				}),
			})}\r\n\r\n`,
		);
	if (thinking) chunk([{ text: thinking, thought: true, thoughtSignature: "c2lnLWdlbWluaS1tb2Nr" }]);
	if (text) chunk([{ text }]);
	if (toolCall)
		chunk([
			{ functionCall: { name: toolCall.name, args: toolCall.arguments }, thoughtSignature: "c2lnLWdlbWluaS10b29s" },
		]);
	chunk([], true);
	res.end();
}

function responsesStream(res, model, { text, thinking, toolCall }, usage) {
	const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
	const output = [];
	event("response.created", {
		response: { id: "resp_mock", object: "response", status: "in_progress", model, output: [] },
	});
	let index = 0;
	if (thinking) {
		const item = { type: "reasoning", id: "rs_mock", summary: [] };
		event("response.output_item.added", { output_index: index, item });
		event("response.reasoning_summary_text.delta", {
			output_index: index,
			item_id: item.id,
			summary_index: 0,
			delta: thinking,
		});
		const done = { ...item, summary: [{ type: "summary_text", text: thinking }], encrypted_content: "enc-openai-mock" };
		event("response.output_item.done", { output_index: index, item: done });
		output.push(done);
		index++;
	}
	if (text) {
		const item = { type: "message", id: "msg_mock", role: "assistant", status: "in_progress", content: [] };
		event("response.output_item.added", { output_index: index, item });
		event("response.output_text.delta", { output_index: index, item_id: item.id, content_index: 0, delta: text });
		const done = { ...item, status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
		event("response.output_item.done", { output_index: index, item: done });
		output.push(done);
		index++;
	}
	if (toolCall) {
		const args = JSON.stringify(toolCall.arguments);
		const item = { type: "function_call", id: "fc_mock_1", call_id: "call_mock_1", name: toolCall.name, arguments: "" };
		event("response.output_item.added", { output_index: index, item });
		event("response.function_call_arguments.delta", { output_index: index, item_id: item.id, delta: args });
		event("response.function_call_arguments.done", { output_index: index, item_id: item.id, arguments: args });
		const done = { ...item, arguments: args, status: "completed" };
		event("response.output_item.done", { output_index: index, item: done });
		output.push(done);
	}
	event("response.completed", {
		response: {
			id: "resp_mock",
			object: "response",
			status: "completed",
			model,
			output,
			usage: {
				input_tokens: usage.input,
				input_tokens_details: { cached_tokens: usage.cacheRead },
				output_tokens: usage.output,
				output_tokens_details: { reasoning_tokens: 0 },
				total_tokens: usage.input + usage.output,
			},
		},
	});
	res.end();
}
