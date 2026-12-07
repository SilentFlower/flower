// 只供 Windows 验收使用的回环 HTTP 代理：普通请求按绝对地址转发，HTTPS 经 CONNECT 建隧道。
// `*.flower.test` 解析到 127.0.0.1，这类主机只有经过本代理才能连通，可据此确认请求确实走了代理。
import { once } from "node:events";
import { createServer, request } from "node:http";
import { connect } from "node:net";

const resolveHost = (host) => (host.endsWith(".flower.test") ? "127.0.0.1" : host);

/**
 * 启动回环 HTTP 代理。
 * @returns {Promise<{url: string, observed: {method: string, host: string, path?: string}[], close: () => Promise<void>}>}
 * 代理地址（http://127.0.0.1:端口）、经过的请求记录与关闭函数
 */
export async function startHttpProxy() {
	const observed = [];
	const sockets = new Set();
	const server = createServer((req, res) => {
		let target;
		try {
			target = new URL(req.url);
		} catch {
			res.writeHead(400).end();
			return;
		}
		observed.push({ method: req.method, host: target.host, path: target.pathname });
		const upstream = request(
			{
				host: resolveHost(target.hostname),
				port: target.port || 80,
				method: req.method,
				path: `${target.pathname}${target.search}`,
				headers: { ...req.headers, host: target.host },
			},
			(response) => {
				res.writeHead(response.statusCode ?? 502, response.headers);
				response.pipe(res);
			},
		);
		upstream.on("error", () => {
			if (!res.headersSent) res.writeHead(502);
			res.end();
		});
		req.pipe(upstream);
	});
	server.on("connect", (req, socket, head) => {
		const [host, port = "443"] = req.url.split(/:(?=\d+$)/);
		observed.push({ method: "CONNECT", host: req.url });
		const upstream = connect(Number(port), resolveHost(host), () => {
			socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			if (head.length) upstream.write(head);
			upstream.pipe(socket);
			socket.pipe(upstream);
		});
		const close = () => {
			upstream.destroy();
			socket.destroy();
		};
		upstream.on("error", () => {
			if (!socket.destroyed) socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
		});
		socket.on("error", close);
	});
	server.on("connection", (socket) => {
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return {
		url: `http://127.0.0.1:${server.address().port}`,
		observed,
		close() {
			for (const socket of sockets) socket.destroy();
			return new Promise((resolve) => server.close(resolve));
		},
	};
}
