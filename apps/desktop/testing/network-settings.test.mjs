import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { normalizeProxy, proxyConfig, readProxySetting } from "../workbench/network-settings.mjs";

test("手动代理地址规范化为 http://主机:端口，IPv6 带方括号，缺省端口按 80", () => {
	assert.deepEqual(normalizeProxy({ mode: "manual", url: " http://127.0.0.1:7890/ " }), {
		mode: "manual",
		url: "http://127.0.0.1:7890",
	});
	assert.deepEqual(normalizeProxy({ mode: "manual", url: "http://[::1]:8080" }), {
		mode: "manual",
		url: "http://[::1]:8080",
	});
	assert.deepEqual(normalizeProxy({ mode: "manual", url: "http://proxy.corp.example" }), {
		mode: "manual",
		url: "http://proxy.corp.example",
	});
	assert.deepEqual(normalizeProxy({ mode: "system" }), { mode: "system" });
	assert.deepEqual(normalizeProxy({ mode: "direct", url: "" }), { mode: "direct" });
	// 切到跟随系统或不使用代理时保留上次的手动地址；不合规的地址直接丢弃。
	assert.deepEqual(normalizeProxy({ mode: "direct", url: "http://127.0.0.1:7890" }), {
		mode: "direct",
		url: "http://127.0.0.1:7890",
	});
	assert.deepEqual(normalizeProxy({ mode: "system", url: "socks5://127.0.0.1:1080" }), { mode: "system" });
});

test("不合规的代理设置给出具体原因", () => {
	const cases = [
		[{ mode: "auto" }, /无效的代理设置/],
		[{}, /无效的代理设置/],
		[{ mode: "manual", url: "" }, /http:\/\/主机:端口/],
		[{ mode: "manual", url: "127.0.0.1:7890" }, /只支持 HTTP 代理地址|http:\/\/主机:端口/],
		[{ mode: "manual", url: "https://proxy.example:443" }, /只支持 HTTP 代理地址/],
		[{ mode: "manual", url: "socks5://127.0.0.1:1080" }, /只支持 HTTP 代理地址/],
		[{ mode: "manual", url: "http://user:secret@proxy.example:8080" }, /暂不支持需要用户名密码的代理/],
		[{ mode: "manual", url: "http://proxy.example:8080/path" }, /http:\/\/主机:端口/],
		[{ mode: "manual", url: "http://proxy.example:8080/?a=1" }, /http:\/\/主机:端口/],
		[{ mode: "manual", url: "http://proxy.example:8080/#x" }, /http:\/\/主机:端口/],
		[{ mode: "manual", url: `http://${"a".repeat(2048)}` }, /http:\/\/主机:端口/],
	];
	for (const [input, pattern] of cases) assert.throws(() => normalizeProxy(input), pattern, JSON.stringify(input));
});

test("代理设置映射为 Electron 配置", () => {
	assert.deepEqual(proxyConfig({ mode: "system" }), { mode: "system" });
	assert.deepEqual(proxyConfig({ mode: "direct", url: "http://127.0.0.1:7890" }), { mode: "direct" });
	assert.deepEqual(proxyConfig({ mode: "manual", url: "http://127.0.0.1:7890" }), {
		mode: "fixed_servers",
		proxyRules: "http://127.0.0.1:7890",
	});
	assert.deepEqual(proxyConfig(undefined), { mode: "system" });
});

test("读取保存的代理设置，文件缺失、损坏或内容不合规时跟随系统", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-network-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const path = join(root, "network.json");
	assert.deepEqual(readProxySetting(path), { mode: "system" });
	await writeFile(path, "{");
	assert.deepEqual(readProxySetting(path), { mode: "system" });
	await writeFile(path, JSON.stringify({ proxy: { mode: "manual", url: "https://bad.example" } }));
	assert.deepEqual(readProxySetting(path), { mode: "system" });
	await writeFile(path, JSON.stringify({ proxy: { mode: "manual", url: "http://127.0.0.1:7890" } }));
	assert.deepEqual(readProxySetting(path), { mode: "manual", url: "http://127.0.0.1:7890" });
});
