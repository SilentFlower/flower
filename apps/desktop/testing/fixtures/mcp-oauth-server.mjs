// 本地模拟的 OAuth 授权服务器 + Streamable HTTP MCP 服务，只供 testing/mcp-oauth.test.mjs 使用。
import { once } from "node:events";
import { createServer } from "node:http";
import { createServer as createSecureServer } from "node:https";

/**
 * 启动模拟服务。访问令牌 `at-1` 由授权码换得，`at-2` 由刷新令牌换得；`expire()` 让当前访问令牌失效。
 * @param {{expiresIn?: number, host?: string, tls?: {key: Buffer, cert: Buffer}}} [options] 颁发令牌时声明的有效秒数
 * （只影响客户端记录的到期时间）；对外主机名，缺省 127.0.0.1，验收代理时用只能经代理解析的名称，元数据中的各端点随之
 * 使用该名称；TLS 证书，非回环主机名须用 HTTPS（OAuth 客户端拒绝向非 HTTPS 的令牌端点发送凭据）
 * @returns {Promise<object>} 地址、观测记录与关闭函数
 */
export async function startOAuthMcpServer({ expiresIn = 3600, host = "127.0.0.1", tls } = {}) {
	const observed = { registrations: 0, codes: 0, refreshes: 0, calls: [] };
	let valid = new Set();
	let origin;
	const json = (res, status, body, headers = {}) => {
		res.writeHead(status, { "content-type": "application/json", ...headers });
		res.end(JSON.stringify(body));
	};
	const body = async (req) => {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		return Buffer.concat(chunks).toString("utf8");
	};
	const handler = async (req, res) => {
		const url = new URL(req.url, origin);
		if (url.pathname.startsWith("/.well-known/oauth-protected-resource"))
			return json(res, 200, { resource: `${origin}/mcp`, authorization_servers: [origin] });
		if (url.pathname === "/.well-known/oauth-authorization-server")
			return json(res, 200, {
				issuer: origin,
				authorization_endpoint: `${origin}/authorize`,
				token_endpoint: `${origin}/token`,
				registration_endpoint: `${origin}/register`,
				response_types_supported: ["code"],
				grant_types_supported: ["authorization_code", "refresh_token"],
				code_challenge_methods_supported: ["S256"],
				token_endpoint_auth_methods_supported: ["none"],
			});
		if (url.pathname === "/register" && req.method === "POST") {
			observed.registrations++;
			const metadata = JSON.parse(await body(req));
			return json(res, 201, { ...metadata, client_id: "flower-test-client", token_endpoint_auth_method: "none" });
		}
		if (url.pathname === "/authorize") {
			// 模拟用户在浏览器里同意，带授权码跳回回环地址。
			const redirect = new URL(url.searchParams.get("redirect_uri"));
			redirect.searchParams.set("code", "code-1");
			redirect.searchParams.set("state", url.searchParams.get("state"));
			res.writeHead(302, { location: redirect.href });
			return res.end();
		}
		if (url.pathname === "/token" && req.method === "POST") {
			const form = new URLSearchParams(await body(req));
			if (form.get("grant_type") === "authorization_code" && form.get("code") === "code-1") {
				observed.codes++;
				valid = new Set(["at-1"]);
				return json(res, 200, { access_token: "at-1", token_type: "Bearer", expires_in: expiresIn, refresh_token: "rt-1" });
			}
			if (form.get("grant_type") === "refresh_token" && form.get("refresh_token") === "rt-1") {
				observed.refreshes++;
				valid = new Set(["at-2"]);
				return json(res, 200, { access_token: "at-2", token_type: "Bearer", expires_in: expiresIn, refresh_token: "rt-1" });
			}
			return json(res, 400, { error: "invalid_grant" });
		}
		if (url.pathname === "/mcp") {
			if (req.method !== "POST") {
				res.writeHead(405);
				return res.end();
			}
			const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
			if (!valid.has(token))
				return json(
					res,
					401,
					{ error: "invalid_token" },
					{
						"www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
					},
				);
			const message = JSON.parse(await body(req));
			if (message.id === undefined) {
				res.writeHead(202);
				return res.end();
			}
			if (message.method === "initialize")
				return json(res, 200, {
					jsonrpc: "2.0",
					id: message.id,
					result: {
						protocolVersion: message.params.protocolVersion,
						capabilities: { tools: {} },
						serverInfo: { name: "remote", version: "1" },
					},
				});
			if (message.method === "tools/list")
				return json(res, 200, {
					jsonrpc: "2.0",
					id: message.id,
					result: {
						tools: [{ name: "whoami", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } }],
					},
				});
			if (message.method === "tools/call") {
				observed.calls.push(token);
				return json(res, 200, {
					jsonrpc: "2.0",
					id: message.id,
					result: { content: [{ type: "text", text: `令牌 ${token}` }] },
				});
			}
			return json(res, 200, { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "未知方法" } });
		}
		res.writeHead(404);
		res.end();
	};
	const server = tls ? createSecureServer(tls, handler) : createServer(handler);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	origin = `${tls ? "https" : "http"}://${host}:${server.address().port}`;
	return {
		url: `${origin}/mcp`,
		observed,
		expire: () => {
			valid = new Set();
		},
		close: () => new Promise((resolve) => server.close(resolve)),
	};
}
