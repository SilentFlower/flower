import assert from "node:assert/strict";
import test from "node:test";
import { createKnownLinks, isPrivateHost } from "../workbench/known-links.mjs";

test("用户写的网址直接认，去掉句末标点与锚点；只说域名时只认它的首页；会话之间互不相通", () => {
	const links = createKnownLinks();
	links.said("a", "看看（https://shop.test/list?id=3#top），再打开 docs.example.com 和 http://localhost:3000/admin。");
	assert.equal(links.known("a", "https://shop.test/list?id=3#top"), true);
	assert.equal(links.known("a", "https://shop.test/list?id=3"), true);
	assert.equal(links.known("a", "http://localhost:3000/admin"), true, "用户亲口给的本机地址");
	assert.equal(links.known("a", "https://docs.example.com/"), true);
	assert.equal(links.known("a", "https://www.docs.example.com/"), true);
	for (const other of [
		"https://shop.test/list?id=4",
		"https://shop.test/list?id=3&d=secret",
		"https://shop.test/list?id=3#secret",
		"https://docs.example.com/logout",
		"https://docs.example.com/?d=secret",
		"https://docs.example.com.evil.test/",
		"https://user:pw@docs.example.com/",
		"http://docs.example.com/",
		// 给了完整网址只认那一个，不连带放行首页。
		"https://shop.test/",
		"https://www.shop.test/",
	])
		assert.equal(links.known("a", other), false, other);
	assert.equal(links.known("b", "https://docs.example.com/"), false);
});

test("文件名、路径与邮箱不当成用户点名的网站", () => {
	const links = createKnownLinks();
	links.said("a", "读 README.md、AGENTS.md 和 scripts/run.sh，发给 me@corp.com，再看 src/app.io/x 与 foo.com/admin");
	for (const host of ["readme.md", "agents.md", "run.sh", "corp.com", "app.io", "foo.com"])
		assert.equal(links.known("a", `https://${host}/`), false, host);
});

test("搜索结果直接认，本机与内网地址除外", () => {
	const links = createKnownLinks();
	links.found("a", [
		"https://news.test/1?from=s",
		"http://192.168.1.1/reboot",
		"http://127.0.0.1/",
		"ftp://x.test/",
		null,
	]);
	assert.equal(links.known("a", "https://news.test/1?from=s"), true);
	assert.equal(links.known("a", "http://192.168.1.1/reboot"), false);
	assert.equal(links.known("a", "http://127.0.0.1/"), false);
	for (const host of [
		"localhost",
		"10.0.0.8",
		"172.16.0.1",
		"100.64.0.1",
		"169.254.169.254",
		"[::1]",
		"[fd00::1]",
		"nas.local",
		"router",
	])
		assert.equal(isPrivateHost(host), true, host);
	for (const host of ["example.com", "172.32.0.1", "8.8.8.8", "10.example.com", "[2606:4700::1111]"])
		assert.equal(isPrivateHost(host), false, host);
	// 十进制、八进制等写法由 URL 规整后再判断。
	links.found("a", ["http://2130706433/"]);
	assert.equal(links.known("a", "http://127.0.0.1/"), false);
});

test("读过的网页只认同站链接，相对地址与 &amp; 换成实际网址", () => {
	const links = createKnownLinks();
	links.page(
		"a",
		"https://shop.test/list/",
		`<a href="item?id=1&amp;p=2">一</a><a href='/about'>二</a><a href="https://evil.test/x">三</a><a href="http://shop.test/plain">四</a>`,
	);
	assert.equal(links.known("a", "https://shop.test/list/item?id=1&p=2"), true);
	assert.equal(links.known("a", "https://shop.test/about"), true);
	assert.equal(links.known("a", "https://evil.test/x"), false);
	assert.equal(links.known("a", "http://shop.test/plain"), false);
});

test("常用搜索引擎：首页与只带搜索词、翻页的结果页直接认；别的参数、过长的词与别的路径不认", () => {
	const links = createKnownLinks();
	for (const url of [
		"https://cn.bing.com/",
		"https://cn.bing.com/search?q=%E4%BB%8A%E6%97%A5%E6%96%B0%E9%97%BB",
		"https://www.bing.com/search?q=a&first=11",
		"https://www.baidu.com/s?wd=a&pn=10",
	])
		assert.equal(links.known("a", url), true, url);
	for (const url of [
		"http://cn.bing.com/search?q=a",
		"https://cn.bing.com/search?q=a&form=secret",
		"https://cn.bing.com/search?q=a&first=c2VjcmV0",
		"https://cn.bing.com/search?q=a&q=b",
		`https://cn.bing.com/search?q=${"x".repeat(201)}`,
		"https://www.baidu.com/link?url=abc",
		"https://cn.bing.com.evil.test/search?q=a",
	])
		assert.equal(links.known("a", url), false, url);
});
