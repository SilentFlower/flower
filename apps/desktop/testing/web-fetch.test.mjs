import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import test from "node:test";
import { chromiumRequest, fetchWebPage, nodeRequest, webPageLimit, webUrl } from "../workbench/web-fetch.mjs";

const page = (body, type = "text/html") => ({ status: 200, type, body: Buffer.from(body) });

/** 按网址返回预设结果的单跳请求，记录请求顺序。 */
function hops(table) {
	const requested = [];
	return {
		requested,
		request: async (url) => {
			requested.push(url);
			const result = table[url];
			if (result instanceof Error) throw result;
			return result;
		},
	};
}

test("网址校验：只接受 http、https，不带用户名密码，去掉片段", () => {
	assert.equal(webUrl(" https://Example.com/a#part ").href, "https://example.com/a");
	for (const [value, message] of [
		["ftp://example.com/", /只能读取 http 或 https/],
		["file:///etc/passwd", /只能读取 http 或 https/],
		["https://user:pass@example.com/", /用户名或密码/],
		["不是网址", /有效的网址/],
		[42, /有效的网址/],
		[`https://example.com/${"a".repeat(4100)}`, /有效的网址/],
	])
		assert.throws(() => webUrl(value), message);
});

test("逐跳审批：同一网站的跳转不再询问，跳到新网站先审批再请求", async () => {
	const { request, requested } = hops({
		"https://a.example/start": { location: "/moved" },
		"https://a.example/moved": { location: "https://b.example/final?x=1" },
		"https://b.example/final?x=1": page("<p>ok</p>", "text/html; charset=utf-8"),
	});
	const asked = [];
	const result = await fetchWebPage({
		url: "https://a.example/start",
		request,
		authorize: async (target) => {
			asked.push(target.host);
			// 审批必须先于对该网站的任何请求。
			assert.equal(requested.filter((url) => new URL(url).host === target.host).length, 0);
		},
	});
	assert.deepEqual(asked, ["a.example", "b.example"]);
	assert.deepEqual(requested, ["https://a.example/start", "https://a.example/moved", "https://b.example/final?x=1"]);
	assert.equal(result.url, "https://b.example/final?x=1");
	assert.equal(result.type, "text/html; charset=utf-8");
	assert.equal(result.body.toString(), "<p>ok</p>");
});

test("未获准的网站不发请求；跳转过多、跳到非 http、错误状态与连接失败各有说明", async () => {
	const denied = hops({ "https://a.example/": { location: "https://evil.example/?data=secret" } });
	await assert.rejects(
		fetchWebPage({
			url: "https://a.example/",
			request: denied.request,
			authorize: async (target) => {
				if (target.host === "evil.example") throw new Error("读取 evil.example 未经批准。");
			},
		}),
		/evil\.example 未经批准/,
	);
	assert.deepEqual(denied.requested, ["https://a.example/"]);
	const allow = async () => {};
	const loop = hops(
		Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`https://a.example/${i}`, { location: `/${i + 1}` }])),
	);
	await assert.rejects(
		fetchWebPage({ url: "https://a.example/0", request: loop.request, authorize: allow }),
		/跳转次数过多/,
	);
	assert.equal(loop.requested.length, 6);
	const scheme = hops({ "https://a.example/": { location: "file:///etc/passwd" } });
	await assert.rejects(
		fetchWebPage({ url: "https://a.example/", request: scheme.request, authorize: allow }),
		/只能读取 http/,
	);
	const missing = hops({ "https://a.example/": { status: 404, type: "text/html", body: Buffer.alloc(0) } });
	await assert.rejects(
		fetchWebPage({ url: "https://a.example/", request: missing.request, authorize: allow }),
		/网页返回 404/,
	);
	const offline = hops({ "https://a.example/": new Error("ERR_NAME_NOT_RESOLVED") });
	await assert.rejects(
		fetchWebPage({ url: "https://a.example/", request: offline.request, authorize: allow }),
		/无法连接 a\.example，请检查网络或代理设置/,
	);
});

test("Node 单跳请求：不跟随跳转、超过 5 MB 中止", async (t) => {
	const server = createServer((request, response) => {
		if (request.url === "/r") {
			response.writeHead(302, { location: "http://localhost/elsewhere" });
			response.end();
		} else if (request.url === "/big") {
			response.writeHead(200, { "content-type": "text/plain" });
			// 不声明长度，逐块发送，靠读取时计数中止。
			const chunk = Buffer.alloc(1024 * 1024, 97);
			for (let i = 0; i < 6; i++) response.write(chunk);
			response.end();
		} else {
			response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
			response.end("你好");
		}
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => server.close());
	const base = `http://127.0.0.1:${server.address().port}`;
	const signal = AbortSignal.timeout(10_000);
	assert.deepEqual(await nodeRequest(`${base}/r`, signal), { location: "http://localhost/elsewhere" });
	const ok = await nodeRequest(`${base}/ok`, signal);
	assert.equal(ok.status, 200);
	assert.equal(ok.body.toString(), "你好");
	await assert.rejects(
		nodeRequest(`${base}/big`, signal),
		(error) => error.code === "too-large" && webPageLimit === 5 * 1024 * 1024,
	);
});

test("Chromium 单跳请求：在右栏浏览器的分区里发出并带上登录，跳转不跟随，分区就绪前已取消的不发请求", async () => {
	const partition = { partition: "persist:flower-browser" };
	const sent = [];
	// 假 net：按网址回放跳转或响应，记下请求参数与请求头。
	const net = {
		request(options) {
			const request = Object.assign(new EventEmitter(), {
				headers: {},
				setHeader: (name, value) => {
					request.headers[name] = value;
				},
				abort() {},
				end() {
					sent.push({ options, headers: request.headers });
					queueMicrotask(() => {
						if (options.url.endsWith("/r")) {
							request.emit("redirect", 302, "GET", "https://example.com/next");
							return;
						}
						const response = Object.assign(Readable.from([Buffer.from("已登录：花花")]), {
							statusCode: 200,
							headers: { "content-type": ["text/html"] },
						});
						request.emit("response", response);
					});
				},
			});
			return request;
		},
	};
	let waiting = Promise.resolve(partition);
	const request = chromiumRequest(net, () => waiting);
	const signal = AbortSignal.timeout(5000);
	assert.deepEqual(await request("https://example.com/r", signal), { location: "https://example.com/next" });
	const page = await request("https://example.com/home", signal);
	assert.equal(page.status, 200);
	assert.equal(page.type, "text/html");
	assert.equal(page.body.toString(), "已登录：花花");
	assert.equal(sent.length, 2);
	for (const { options, headers } of sent) {
		assert.equal(options.session, partition);
		assert.equal(options.redirect, "manual");
		assert.equal(options.useSessionCookies, true);
		assert.equal(options.credentials, "include");
		assert.match(headers.accept, /text\/html/);
	}
	// 正在清除浏览数据：等分区期间运行被取消，不再发请求。
	const cleared = Promise.withResolvers();
	waiting = cleared.promise;
	const controller = new AbortController();
	const pending = request("https://example.com/home", controller.signal);
	controller.abort(new Error("已取消"));
	cleared.resolve(partition);
	await assert.rejects(pending, /已取消/);
	assert.equal(sent.length, 2);
});
