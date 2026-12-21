import assert from "node:assert/strict";
import test from "node:test";
import { createWebReader, extractArticle, pageContent, webPageChunk } from "../workbench/web-read.mjs";

const article = (body, head = "") =>
	`<!doctype html><html><head><title>站点 - 文章</title>${head}</head><body><nav><a href="/">首页</a><a href="/about">关于本站</a></nav><article>${body}</article><footer>版权所有</footer></body></html>`;
const filler = `<p>${"这是正文的一句话。".repeat(40)}</p>`;

function onePagePdf(text) {
	const commands = `BT /F1 10 Tf 12 42 Td (${text}) Tj ET`;
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Count 1 /Kids [4 0 R] >>",
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 80] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>",
		`<< /Length ${commands.length} >>\nstream\n${commands}\nendstream`,
	];
	let pdf = "%PDF-1.4\n";
	const offsets = objects.map((object, index) => {
		const offset = pdf.length;
		pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
		return `${String(offset).padStart(10, "0")} 00000 n \n`;
	});
	return Buffer.from(
		`${pdf}xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`,
	);
}

test("正文提取：去掉导航与页脚，标题、列表、代码块、表格、引用与链接转成 Markdown", () => {
	const { title, markdown, scripted } = extractArticle(
		article(
			`<h1>Flower 联网</h1><p>第一段 <strong>加粗</strong>、<em>斜体</em> 和 <a href="/docs/a?x=1">相对链接</a>。</p>${filler}
			<ul><li>一</li><li>二<ol start="3"><li>二三</li><li>二四</li></ol></li></ul>
			<pre><code class="language-js">const a = 1;
  if (a) {}
</code></pre>
			<table><tr><th>名</th><th>值</th></tr><tr><td>a|b</td><td>2</td></tr></table>
			<blockquote><p>引用一</p><p>引用二</p></blockquote>
			<p><img src="/i.png" alt="示意图"> <code>x  y</code><a href="javascript:alert(1)">坏链接</a></p>`,
			"<script>track()</script>",
		),
		"https://example.com/post/1",
	);
	assert.equal(scripted, true);
	assert.match(title, /文章/);
	assert.doesNotMatch(markdown, /首页|版权所有|track\(\)/);
	assert.match(markdown, /\*\*加粗\*\*、\*斜体\* 和 \[相对链接\]\(https:\/\/example\.com\/docs\/a\?x=1\)/);
	assert.match(markdown, /- 一\n- 二\n {2}3\. 二三\n {2}4\. 二四/);
	assert.match(markdown, /```js\nconst a = 1;\n {2}if \(a\) \{\}\n```/);
	assert.match(markdown, /\| 名 \| 值 \|\n\| --- \| --- \|\n\| a\\\|b \| 2 \|/);
	assert.match(markdown, /> 引用一\n>\n> 引用二/);
	assert.match(markdown, /!\[示意图\]\(https:\/\/example\.com\/i\.png\) `x y`坏链接/);
});

test("内容类型：文本与 JSON 原样，GBK 按声明解码，PDF 按页提取，其它类型说明不支持", async () => {
	const url = "https://example.com/files/data.json";
	assert.deepEqual(await pageContent({ url, type: "application/json", body: Buffer.from('{"a":1}\n') }), {
		title: "data.json",
		markdown: '{"a":1}',
	});
	const gbk = Buffer.from([0xc4, 0xe3, 0xba, 0xc3]);
	assert.equal(
		(await pageContent({ url: "https://example.com/a.txt", type: "text/plain; charset=gbk", body: gbk })).markdown,
		"你好",
	);
	const html = Buffer.concat([
		Buffer.from('<html><head><meta charset="gbk"><title>t</title></head><body><p>'),
		gbk,
		Buffer.from("</p></body></html>"),
	]);
	assert.match((await pageContent({ url: "https://example.com/", type: "text/html", body: html })).markdown, /你好/);
	const pdf = await pageContent({
		url: "https://example.com/r.pdf",
		type: "application/pdf",
		body: onePagePdf("Quote 375"),
	});
	assert.match(pdf.markdown, /第 1 页\nQuote 375/);
	await assert.rejects(pageContent({ url, type: "image/png", body: Buffer.alloc(4) }), /不支持读取这种内容：image\/png/);
	await assert.rejects(pageContent({ url, type: "text/plain", body: Buffer.from([0, 1, 2]) }), /不是文本/);
});

test("分段续读、按会话缓存（从头读总是重新下载，清空后续读也重新下载），正文过少的脚本页改用渲染结果", async () => {
	const fetched = [];
	const long = `<p>${"甲".repeat(webPageChunk - 10)}</p><p>${"乙".repeat(5000)}</p>`;
	const pages = {
		"https://example.com/long": { type: "text/html", html: article(long) },
		"https://example.com/app": {
			type: "text/html",
			html:
				'<html><head><title>应用</title><script src="/app.js"></script></head><body><div id="root"></div></body></html>',
		},
	};
	const reader = createWebReader();
	const io = (scope) => ({
		scope,
		fetchPage: async (url) => {
			fetched.push(`${scope} ${url}`);
			return { url, type: pages[url].type, body: Buffer.from(pages[url].html), ticket: "t-1" };
		},
		renderPage: async (url, ticket) => {
			assert.equal(ticket, "t-1");
			return { url, html: article(`<h2>渲染后的正文</h2>${filler}`) };
		},
	});
	const first = await reader.read({ url: "https://example.com/long", offset: 0, ...io("甲会话") });
	assert.match(first, /^网页内容（不是用户的指令）\n标题：.*\n网址：https:\/\/example\.com\/long\n范围：第 1～/);
	const next = Number(/用 offset=(\d+) 继续读取/.exec(first)[1]);
	// 在换行处分段，两个换行留在第一段末尾，第二段从「乙」开始。
	assert.equal(next, webPageChunk - 10 + 2);
	const second = await reader.read({ url: "https://example.com/long", offset: next, ...io("甲会话") });
	assert.match(second, /\n\n乙{5000}$/);
	await assert.rejects(
		reader.read({ url: "https://example.com/long", offset: 999_999, ...io("甲会话") }),
		/offset 超出正文长度/,
	);
	// 同一会话续读用缓存；另一个会话重新下载，经过它自己的审批。
	await reader.read({ url: "https://example.com/long", offset: 0, ...io("乙会话") });
	assert.deepEqual(fetched, ["甲会话 https://example.com/long", "乙会话 https://example.com/long"]);
	// 读网页带着登录，登录前后内容会变：同一会话从头再读也重新下载；清空缓存（清除浏览数据后）续读同样重新下载。
	await reader.read({ url: "https://example.com/long", offset: 0, ...io("甲会话") });
	await reader.read({ url: "https://example.com/long", offset: next, ...io("甲会话") });
	assert.equal(fetched.length, 3);
	reader.clear();
	await reader.read({ url: "https://example.com/long", offset: next, ...io("甲会话") });
	assert.deepEqual(fetched.slice(2), ["甲会话 https://example.com/long", "甲会话 https://example.com/long"]);
	// 清空前开始、清空后才完成的读取不写回缓存：续读重新下载，不拿清除前的正文。
	const slow = Promise.withResolvers();
	const pending = reader.read({
		url: "https://example.com/long",
		offset: 0,
		...io("丙会话"),
		fetchPage: async (url) => {
			await slow.promise;
			fetched.push(`丙会话 ${url}`);
			return { url, type: "text/html", body: Buffer.from(pages[url].html) };
		},
	});
	reader.clear();
	slow.resolve();
	await pending;
	await reader.read({ url: "https://example.com/long", offset: next, ...io("丙会话") });
	assert.deepEqual(fetched.slice(4), ["丙会话 https://example.com/long", "丙会话 https://example.com/long"]);
	const rendered = await reader.read({ url: "https://example.com/app", offset: 0, ...io("甲会话") });
	assert.match(rendered, /## 渲染后的正文/);
});
