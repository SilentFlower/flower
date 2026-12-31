import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { createServer as createSecureServer } from "node:https";
import { setTimeout } from "node:timers/promises";

const token = () => randomBytes(32).toString("hex");

/** 启动只用于验收的 OpenAI 兼容回环模型。
 * 故障脚本按对话请求的到达顺序逐条消费，每条只作用于一次请求：
 * - `{ status, headers?, body? }`：直接以该状态应答；
 * - `{ reset: true }`：不应答，直接断开连接；
 * - `{ resetAfter: "文字" }`：输出这段正文后断开连接；
 * - `{ hangMs }`：等待这么久才发送响应头，随后正常应答；
 * - `{ silenceMs, text? }`：输出一段正文后静默这么久，再输出剩余正文并结束；
 * - `{ slow: { chunks, gapMs } }`：分多片、按间隔输出正文；
 * - `{ redirect: 307 }`：以该状态跳转到同一服务的另一地址，`observations.redirected` 记录跳转目标是否被请求。
 * 传入 `tls`（{ key, cert }）时以 HTTPS 提供服务，供需要非回环主机名的代理验收使用。
 * 传入 `usage` 时，正常结束的对话、标题与记忆摘要请求在 `[DONE]` 前追加一个用量分片：可为固定的 OpenAI 用量对象，
 * 或 `({ kind: "chat" | "title" | "memory", model, messages }) => 用量对象 | undefined`。
 * 记忆摘要请求（系统提示含「生成会话记忆摘要」）记在 `observations.memory`，由 `memoryReply(body, model)` 应答，缺省回一段固定摘要。
 * 伙伴笔记整理请求（系统提示含「整理伙伴笔记」）记在 `observations.tidy`，由 `tidyReply(body, model)` 应答，缺省原样交回各条笔记。
 * 自动归纳偏好请求（系统提示含「归纳用户偏好」）记在 `observations.learns`，由 `learnReply(body, model)` 应答，
 * 缺省回 `{"preferences": []}`，不归纳，既有记忆断言不受影响。
 * AI 自动审核请求（系统提示含「审核工具调用」）记在 `observations.reviews`，由 `reviewReply(body, model)` 应答，
 * 缺省回 `{"allow": false, "reason": "测试缺省不放行"}`，照旧出审批卡，既有审批断言不受影响。
 * 群聊自动判断要不要分工的请求（系统提示含「判断要不要分工」）记在 `observations.divides`，由 `divideReply(body, model)` 应答，
 * 缺省回 `{"divide": false}`，没 @ 人的群消息照常讨论，既有群聊断言不受影响。
 * @param options 测试模型、发现清单、可选 Key、工具调用控制、故障脚本、用量与 TLS 证书
 * @returns 地址、调用记录、可继续追加的故障脚本和关闭操作
 */
export async function startMockModel({
	model = "local-test",
	alternatives = [],
	discover = true,
	apiKey,
	beforePermissionTool,
	attachmentReply,
	effortByModel = new Map(),
	titleReply,
	memoryReply,
	tidyReply,
	learnReply,
	reviewReply,
	divideReply,
	faults = [],
	usage,
	tls,
} = {}) {
	const models = [model, ...alternatives];
	const observations = {
		model: [],
		discovery: [],
		attempts: [],
		requestFields: [],
		// 每次对话请求的系统提示（核对 AI 的自称等）。
		systems: [],
		tools: [],
		interrupted: 0,
		titles: [],
		memory: [],
		tidy: [],
		learns: [],
		reviews: [],
		divides: [],
		// 对话请求的到达时间（毫秒），用于核对重试间隔与请求次数。
		arrivals: [],
		redirected: 0,
	};
	let origin;
	// 正常结束的流在 [DONE] 前按 stream_options.include_usage 的格式补一个只含用量的分片。
	const finish = (res, kind, input) => {
		const value = typeof usage === "function" ? usage({ kind, model: input.model, messages: input.messages }) : usage;
		if (value && input.stream_options?.include_usage) {
			res.write(
				`data: ${JSON.stringify({ id: "chatcmpl-flower-usage", object: "chat.completion.chunk", created: 1790000000, model: input.model, choices: [], usage: value })}\n\n`,
			);
		}
		res.end("data: [DONE]\n\n");
	};
	const handler = async (req, res) => {
		// 每次应答后关闭连接：Chromium 在复用的连接上遇到重置会自动重发一次，故障脚本须落在新连接上才可预期。
		res.shouldKeepAlive = false;
		try {
			const path = new URL(req.url, origin).pathname;
			const expectedKey = typeof apiKey === "function" ? apiKey() : apiKey;
			const tokenMatches = req.headers.authorization === (expectedKey ? `Bearer ${expectedKey}` : undefined);
			if (req.method === "GET" && path === "/compatible/v1/models") {
				observations.discovery.push({ hasAuthorization: Boolean(req.headers.authorization), tokenMatches });
				if (!tokenMatches || !discover) {
					res.writeHead(tokenMatches ? 404 : 401).end();
					return;
				}
				res.writeHead(200, { "content-type": "application/json" }).end(
					JSON.stringify({
						data: models.map((id) => ({
							id,
							effort: effortByModel.has(id) ? { supported_levels: effortByModel.get(id) } : undefined,
						})),
					}),
				);
				return;
			}
			if (path === "/compatible/v1/redirected") {
				observations.redirected++;
				res.writeHead(404).end();
				return;
			}
			if (req.method !== "POST" || path !== "/compatible/v1/chat/completions") {
				res.writeHead(404).end();
				return;
			}
			const chunks = [];
			for await (const chunk of req) chunks.push(chunk);
			const input = JSON.parse(Buffer.concat(chunks));
			// 会话标题请求单独记录与应答，不计入对话请求的观察记录，避免影响既有断言。
			const system = input.messages?.find(({ role }) => role === "system" || role === "developer")?.content;
			// 记忆摘要、伙伴笔记整理与自动归纳请求同样单独记录，后台整理不改变对话请求的次数。
			const tidy = typeof system === "string" && system.includes("整理伙伴笔记");
			const learn = typeof system === "string" && system.includes("归纳用户偏好");
			if (typeof system === "string" && (tidy || learn || system.includes("生成会话记忆摘要"))) {
				const content = input.messages.findLast(({ role }) => role === "user")?.content ?? "";
				const body = typeof content === "string" ? content : JSON.stringify(content);
				(tidy ? observations.tidy : learn ? observations.learns : observations.memory).push({
					body,
					model: input.model,
					reasoning: input.reasoning_effort ?? null,
				});
				// 整理缺省把 <notes> 里的各条（去掉编号）原样交回，不改动笔记。
				const echo = () => ({
					text: JSON.stringify({
						notes: body
							.split("\n")
							.filter((line) => /^p\d+ /.test(line))
							.map((line) => line.replace(/^p\d+ /, "")),
					}),
				});
				const reply = tidy
					? tidyReply
						? await tidyReply(body, input.model)
						: echo()
					: learn
						? learnReply
							? await learnReply(body, input.model)
							: { text: JSON.stringify({ preferences: [] }) }
						: memoryReply
							? await memoryReply(body, input.model)
							: { text: "目标：核对。做了什么：已核对。" };
				if (reply.status) {
					res.writeHead(reply.status).end();
					return;
				}
				res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
				const chunk = (delta, finish_reason = null) =>
					res.write(
						`data: ${JSON.stringify({ id: "chatcmpl-memory", object: "chat.completion.chunk", created: 1790000000, model: input.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
					);
				chunk({ role: "assistant", content: reply.text });
				chunk({}, "stop");
				finish(res, "memory", input);
				return;
			}
			if (typeof system === "string" && system.includes("审核工具调用")) {
				const content = input.messages.findLast(({ role }) => role === "user")?.content ?? "";
				const body = typeof content === "string" ? content : JSON.stringify(content);
				observations.reviews.push({ body, model: input.model, reasoning: input.reasoning_effort ?? null });
				const reply = reviewReply
					? await reviewReply(body, input.model)
					: { text: JSON.stringify({ allow: false, reason: "测试缺省不放行" }) };
				if (reply.status) {
					res.writeHead(reply.status).end();
					return;
				}
				if (reply.hangMs) await setTimeout(reply.hangMs);
				res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
				const chunk = (delta, finish_reason = null) =>
					res.write(
						`data: ${JSON.stringify({ id: "chatcmpl-review", object: "chat.completion.chunk", created: 1790000000, model: input.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
					);
				chunk({ role: "assistant", content: reply.text });
				chunk({}, "stop");
				finish(res, "review", input);
				return;
			}
			if (typeof system === "string" && system.includes("判断要不要分工")) {
				const content = input.messages.findLast(({ role }) => role === "user")?.content ?? "";
				const body = typeof content === "string" ? content : JSON.stringify(content);
				observations.divides.push({ body, model: input.model, reasoning: input.reasoning_effort ?? null });
				const reply = divideReply ? await divideReply(body, input.model) : { text: JSON.stringify({ divide: false }) };
				if (reply.status) {
					res.writeHead(reply.status).end();
					return;
				}
				if (reply.hangMs) await setTimeout(reply.hangMs);
				res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
				const chunk = (delta, finish_reason = null) =>
					res.write(
						`data: ${JSON.stringify({ id: "chatcmpl-divide", object: "chat.completion.chunk", created: 1790000000, model: input.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
					);
				chunk({ role: "assistant", content: reply.text });
				chunk({}, "stop");
				finish(res, "divide", input);
				return;
			}
			if (typeof system === "string" && system.includes("生成会话标题")) {
				const content = input.messages.findLast(({ role }) => role === "user")?.content ?? "";
				const body = typeof content === "string" ? content : JSON.stringify(content);
				observations.titles.push({ body, reasoning: input.reasoning_effort ?? null, keys: Object.keys(input).sort() });
				const reply = titleReply
					? await titleReply(body)
					: { text: `标题·${(body.match(/<user_message>\n([^\n]{0,10})/)?.[1] ?? "会话").trim()}` };
				if (reply.status) {
					res.writeHead(reply.status).end();
					return;
				}
				res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
				const chunk = (delta, finish_reason = null) =>
					res.write(
						`data: ${JSON.stringify({ id: "chatcmpl-title", object: "chat.completion.chunk", created: 1790000000, model: input.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
					);
				chunk({ role: "assistant", content: reply.text });
				chunk({}, "stop");
				finish(res, "title", input);
				return;
			}
			observations.requestFields.push({
				path,
				model: input.model,
				keys: Object.keys(input).sort(),
				reasoning: input.reasoning_effort,
				thinking: input.thinking?.type,
				hasAnthropicHeaders: Boolean(req.headers["anthropic-version"] || req.headers["x-api-key"]),
				tokenMatches,
			});
			observations.systems.push(typeof system === "string" ? system : "");
			// 每次请求声明的工具名，用于核对只读会话的工具集。
			observations.tools.push((input.tools ?? []).map((tool) => tool.function?.name));
			observations.attempts.push({
				model: input.model,
				hasAuthorization: Boolean(req.headers.authorization),
				tokenMatches,
				reasoning: input.reasoning_effort ?? null,
				thinking: input.thinking?.type ?? null,
			});
			observations.arrivals.push(Date.now());
			const fault = faults.shift();
			if (fault && (await injectFault(fault, req, res, input.model, observations))) return;
			if (!models.includes(input.model) || !tokenMatches) {
				res.writeHead(401).end();
				return;
			}
			const messages = input.messages;
			const last = messages.at(-1);
			const userInput = messages.findLast((item) => item.role === "user")?.content;
			const prompt = typeof userInput === "string" ? userInput : JSON.stringify(userInput);
			observations.model.push({
				model: input.model,
				tool: last.role,
				hasAuthorization: Boolean(req.headers.authorization),
				tokenMatches,
			});
			const sse = (delta, finish_reason = null) =>
				res.write(
					`data: ${JSON.stringify({
						id: "chatcmpl-flower-fixture",
						object: "chat.completion.chunk",
						created: 1790000000,
						model: input.model,
						choices: [{ index: 0, delta, finish_reason }],
					})}\n\n`,
				);
			const tool = (name, args) => {
				sse({
					role: "assistant",
					tool_calls: [
						{ index: 0, id: `call_${token()}`, type: "function", function: { name, arguments: JSON.stringify(args) } },
					],
				});
				sse({}, "tool_calls");
			};
			res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
			const filename = "orders.xlsx";
			if (attachmentReply) {
				// 第二个参数是本次请求声明的工具（OpenAI 格式），用于核对各会话拿到的工具定义。
				const answer = await attachmentReply(messages, input.tools ?? []);
				// 兼容网关以 reasoning_content 分片返回推理，先于正文或工具调用。
				for (const [index, chunk] of (answer.reasoning ?? []).entries()) {
					if (index) await setTimeout(answer.reasoningDelay ?? 0);
					sse({ role: "assistant", reasoning_content: chunk });
				}
				if (answer.toolCall) {
					// 边说边做：同一条消息里先有正文，再调用工具。
					if (answer.text) sse({ role: "assistant", content: answer.text });
					tool(answer.toolCall.name, answer.toolCall.args);
				} else if (answer.markdown) tool("write_report", { markdown: answer.markdown, input: answer.source });
				else if (answer.chunks) {
					// 正文分多个分片输出，用于核对跨分片的处理（如回复末尾的隐藏标记）。
					for (const [index, chunk] of answer.chunks.entries())
						sse(index ? { content: chunk } : { role: "assistant", content: chunk });
					sse({}, "stop");
				} else {
					sse({ role: "assistant", content: answer.text });
					sse({}, "stop");
				}
				finish(res, "chat", input);
				return;
			}
			if (prompt.includes("取消用例")) {
				res.once("close", () => {
					observations.interrupted++;
				});
				sse({ role: "assistant", content: "准备处理" });
				return;
			}
			if (prompt.includes("延续刚才的会话")) {
				const previous = messages.some((message) => message.role === "tool" && message.content.includes("核对库存清单"));
				sse({ role: "assistant", content: previous ? "沿用上一轮：核对库存清单。" : "缺少前一轮上下文。" });
				sse({}, "stop");
			} else if (prompt.includes("权限验收")) {
				const toolCount = messages
					.slice(messages.findLastIndex(({ role }) => role === "user") + 1)
					.filter(({ role }) => role === "tool").length;
				if (last.role !== "tool" || (prompt.includes("双次") && toolCount === 1)) {
					if (beforePermissionTool) await beforePermissionTool(prompt);
					if (prompt.includes("读取目录")) tool("list_workspace", { directory: "." });
					// 自动编辑下要批准的操作：一条无害的命令（每次编号不同，不命中本会话允许与审核缓存）。
					else if (prompt.includes("命令"))
						tool("run_command", { command: `node -e "console.log('权限验收 ${toolCount + 1}')"` });
					else if (prompt.includes("读取文本")) tool("read_text_file", { path: "notes.txt" });
					else
						tool("analyze_excel", {
							path: filename,
							sheet: "订单",
							groupColumn: "部门",
							valueColumn: "金额",
							createOutputs: !prompt.includes("只读汇总"),
						});
				} else {
					sse({ role: "assistant", content: `工具回执：${last.content}` });
					sse({}, "stop");
				}
			} else if (prompt.includes("notes.txt")) {
				if (last.role !== "tool") tool("read_text_file", { path: "notes.txt" });
				else {
					const known = last.content.includes("核对库存清单");
					sse({ role: "assistant", content: known ? "行动项：核对库存清单。" : "未读到约定的行动项。" });
					sse({}, "stop");
				}
			} else if (last.role !== "tool") tool("inspect_excel", { path: filename });
			else if (last.content.includes('"preview"'))
				tool("analyze_excel", {
					path: filename,
					sheet: "订单",
					groupColumn: "部门",
					valueColumn: "金额",
					createOutputs: true,
				});
			else {
				sse({ role: "assistant", content: "正在整理汇总结果…" });
				// 给实机验收留出可观察的流式执行阶段。
				await setTimeout(4500);
				if (res.destroyed) return;
				sse({ content: "\n\n分析完成。合计 500。" });
				sse({ content: "请查看分析报告和汇总工作簿。" });
				sse({}, "stop");
			}
			finish(res, "chat", input);
			return;
		} catch {
			if (!res.headersSent) res.writeHead(500);
			res.end();
		}
	};
	const server = tls ? createSecureServer(tls, handler) : createServer(handler);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	origin = `${tls ? "https" : "http"}://127.0.0.1:${server.address().port}`;
	return {
		baseUrl: `${origin}/compatible/v1`,
		port: server.address().port,
		modelId: model,
		observations,
		faults,
		close() {
			server.closeAllConnections();
			return new Promise((resolve) => server.close(resolve));
		},
	};
}

/** 按故障脚本应答一次对话请求。
 * @param fault 故障脚本中的一条
 * @param req 原始请求
 * @param res 原始响应
 * @param model 请求中的模型名
 * @param observations 调用记录
 * @returns 已完成应答时为 true；`hangMs` 只推迟响应头，返回 false 交回正常应答
 */
async function injectFault(fault, req, res, model, observations) {
	const sse = (delta, finish_reason = null) =>
		res.write(
			`data: ${JSON.stringify({
				id: "chatcmpl-flower-fault",
				object: "chat.completion.chunk",
				created: 1790000000,
				model,
				choices: [{ index: 0, delta, finish_reason }],
			})}\n\n`,
		);
	const stream = () => res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
	if (fault.hangMs) {
		await setTimeout(fault.hangMs);
		return res.destroyed;
	}
	if (fault.reset) {
		req.socket.destroy();
		return true;
	}
	if (fault.redirect) {
		res.writeHead(fault.redirect, { location: "/compatible/v1/redirected" }).end();
		return true;
	}
	if (fault.status) {
		const body = typeof fault.body === "string" || fault.body === undefined ? fault.body : JSON.stringify(fault.body);
		res.writeHead(fault.status, { "content-type": "application/json", ...fault.headers }).end(body);
		return true;
	}
	stream();
	if (fault.resetAfter !== undefined) {
		sse({ role: "assistant", content: fault.resetAfter });
		// 等这一片写出后再断开，客户端才能先收到正文。
		await setTimeout(50);
		req.socket.destroy();
		return true;
	}
	// 客户端中途断开（如用户停止）时计数，供验收核对连接已关闭。
	res.once("close", () => {
		if (!res.writableEnded) observations.interrupted++;
	});
	if (fault.silenceMs) {
		sse({ role: "assistant", content: fault.text ?? "静默之前的内容。" });
		await setTimeout(fault.silenceMs);
		if (res.destroyed) return true;
		sse({ content: "静默之后的内容。" });
	} else if (fault.slow) {
		for (let index = 0; index < fault.slow.chunks; index++) {
			if (index) await setTimeout(fault.slow.gapMs);
			if (res.destroyed) return true;
			sse(index ? { content: `片段${index + 1}。` } : { role: "assistant", content: "片段1。" });
		}
	}
	sse({}, "stop");
	res.end("data: [DONE]\n\n");
	return true;
}
