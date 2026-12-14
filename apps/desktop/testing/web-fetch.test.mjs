import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { fetchWebPage, nodeRequest, webPageLimit, webUrl } from "../workbench/web-fetch.mjs";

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
