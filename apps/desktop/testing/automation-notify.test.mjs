import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { channelType, createNotifyChannels, noticeBody } from "../workbench/automation-notify.mjs";

/** 可用的 safeStorage 替身：密文是十六进制，磁盘上看不到原文。 */
const vault = {
	isEncryptionAvailable: () => true,
	getSelectedStorageBackend: () => "gnome_libsecret",
	encryptString: (text) => Buffer.from(`sealed:${Buffer.from(text).toString("hex")}`),
	decryptString: (buffer) => Buffer.from(buffer.toString().slice(7), "hex").toString(),
};

/**
 * 本机模拟的企业微信与飞书机器人：记录收到的请求体，按 reply 回应；飞书路径按算法独立校验签名。
 * /silent 只接受连接不回应。
 */
async function startHooks(t, secret = "feishu-secret") {
	const received = [];
	const hooks = { received, reply: undefined, status: 200 };
	const server = createServer((request, response) => {
		if (request.url === "/silent") return;
		let text = "";
		request.on("data", (chunk) => {
			text += chunk;
		});
		request.on("end", () => {
			const body = JSON.parse(text);
			received.push({ path: request.url, body });
			let reply = hooks.reply ?? (request.url.startsWith("/feishu") ? { code: 0, msg: "success" } : { errcode: 0 });
			if (!hooks.reply && request.url.startsWith("/feishu") && body.sign !== undefined) {
				const expected = createHmac("sha256", `${body.timestamp}\n${secret}`).digest("base64");
				if (body.sign !== expected) reply = { code: 19021, msg: "sign match fail" };
			}
			response.writeHead(hooks.status, { "content-type": "application/json" });
			response.end(typeof reply === "string" ? reply : JSON.stringify(reply));
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	// /silent 的连接一直挂着，先断开再关闭。
	t.after(() => {
		server.closeAllConnections();
		return new Promise((resolve) => server.close(resolve));
	});
	hooks.base = `http://127.0.0.1:${server.address().port}`;
	return hooks;
}

async function setup(t, options = {}) {
	const directory = await mkdtemp(join(tmpdir(), "flower-notify-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const path = join(directory, "notify-channels.json");
	const now = +new Date(2026, 11, 10, 9, 0);
	const channels = createNotifyChannels({ path, safeStorage: vault, fetch, clock: () => now, ...options });
	return { path, channels, now };
}

const notice = (extra) => ({
	title: "每日待办",
	status: "succeeded",
	workspace: "资料库",
	at: +new Date(2026, 11, 10, 9, 0),
	text: "## 待办\n- 核对合同",
	...extra,
});

test("渠道识别：企业微信与飞书的官方主机名", () => {
	assert.equal(channelType("https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc"), "wecom");
	assert.equal(channelType(" https://open.feishu.cn/open-apis/bot/v2/hook/xyz "), "feishu");
	assert.equal(channelType("https://open.larksuite.com/open-apis/bot/v2/hook/xyz"), "feishu");
	assert.equal(channelType("https://example.com/hook"), "");
	assert.equal(channelType("不是地址"), "");
});

test("保存与列表：磁盘上只有密文，列表打码，编辑时留空沿用，企业微信不存签名密钥", async (t) => {
	const hooks = await startHooks(t);
	const { path, channels } = await setup(t);
	const wecomUrl = `${hooks.base}/wecom/cgi-bin/webhook/send?key=abcd-1234`;
	const id = await channels.save(undefined, { name: " 运维群 ", type: "wecom", url: wecomUrl, secret: "ignored" });
	const feishu = await channels.save(undefined, {
		name: "日报群",
		type: "feishu",
		url: `${hooks.base}/feishu/open-apis/bot/v2/hook/token-9876`,
		secret: "feishu-secret",
	});
	assert.deepEqual(await channels.list(), [
		{ id, name: "运维群", type: "wecom", hint: "127.0.0.1 · ••••1234" },
		{ id: feishu, name: "日报群", type: "feishu", hint: "127.0.0.1 · ••••9876" },
	]);
	const disk = await readFile(path, "utf8");
	for (const secret of ["abcd-1234", "token-9876", "feishu-secret", "ignored"])
		assert.equal(disk.includes(secret), false);
	const stored = JSON.parse(disk).channels;
	assert.deepEqual(JSON.parse(vault.decryptString(Buffer.from(stored[0].sealed, "base64"))), { url: wecomUrl });

	// 只改名称：地址与密钥沿用，仍能推送，签名仍正确。
	await channels.save(id, { name: "运维群 2", type: "wecom", url: "" });
	await channels.save(feishu, { name: "日报群 2", type: "feishu", url: "", secret: "" });
	await channels.send(id, notice());
	await channels.send(feishu, notice());
	assert.deepEqual(
		hooks.received.map(({ path: route }) => route),
		["/wecom/cgi-bin/webhook/send?key=abcd-1234", "/feishu/open-apis/bot/v2/hook/token-9876"],
	);
	assert.equal(typeof hooks.received[1].body.sign, "string");
	assert.equal((await channels.list())[0].name, "运维群 2");

	// 测试消息：表单值优先，留空的沿用已保存值；不传表单时用已保存的渠道。
	await channels.test(feishu, { name: "x", type: "feishu", url: "", secret: "" });
	await channels.test(id);
	assert.equal(hooks.received.at(-2).body.card.header.title.content, "Flower 推送测试 · 测试");
	assert.equal(hooks.received.at(-2).body.card.header.template, "grey");
	assert.match(hooks.received.at(-1).body.markdown.content, /<font color="comment">测试<\/font>/);
	await assert.rejects(
		channels.test(feishu, { type: "feishu", url: "", secret: "wrong" }),
		/签名校验失败，请检查签名密钥。/,
	);

	await channels.remove(id);
	assert.deepEqual(
		(await channels.list()).map(({ id: key }) => key),
		[feishu],
	);
	await assert.rejects(channels.send(id, notice()), /推送渠道已删除。/);
	await assert.rejects(channels.remove(id), /推送渠道已删除。/);
	await assert.rejects(channels.save(id, { name: "a", type: "wecom", url: wecomUrl }), /推送渠道已删除。/);
});

test("保存的校验与系统凭据保护不可用", async (t) => {
	const { channels } = await setup(t);
	const reject = (input, message, id) => assert.rejects(channels.save(id, input), message, JSON.stringify(input));
	const url = "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=k";
	await reject({ name: " ", type: "wecom", url }, /请填写渠道名称（不超过 40 字）。/);
	await reject({ name: "名".repeat(41), type: "wecom", url }, /不超过 40 字/);
	await reject({ name: "a", type: "slack", url }, /请选择企业微信或飞书。/);
	await reject({ name: "a", type: "wecom", url: "" }, /请填写 Webhook 地址。/);
	await reject({ name: "a", type: "wecom", url: "不是地址" }, /请填写 Webhook 地址。/);
	await reject({ name: "a", type: "wecom", url: "http://example.com/hook" }, /必须以 https:\/\/ 开头。/);
	await reject({ name: "a", type: "wecom", url: "ftp://localhost/hook" }, /必须以 https:\/\/ 开头。/);
	await reject({ name: "a", type: "wecom", url: `https://a.com/${"x".repeat(2048)}` }, /地址或密钥太长。/);
	await reject({ name: "a", type: "feishu", url, secret: "s".repeat(257) }, /地址或密钥太长。/);
	assert.equal(
		typeof (await channels.save(undefined, { name: "a", type: "wecom", url: "http://localhost:9/x" })),
		"string",
	);
	for (const safeStorage of [{}, { ...vault, getSelectedStorageBackend: () => "basic_text" }]) {
		const locked = createNotifyChannels({ path: join(tmpdir(), "flower-notify-unused.json"), safeStorage, fetch });
		await assert.rejects(
			locked.save(undefined, { name: "a", type: "wecom", url }),
			/系统凭据保护不可用，无法保存推送地址。/,
		);
	}
});

test("消息格式：企业微信 markdown 与飞书卡片，超长时按码点截断并注明", () => {
	const now = +new Date(2026, 11, 10, 9, 30);
	const wecom = noticeBody("wecom", notice(), { now });
	assert.equal(
		wecom.markdown.content,
		'**每日待办** · <font color="info">已完成</font>\n> 工作区：资料库\n> 开始：12 月 10 日 09:00\n\n## 待办\n- 核对合同',
	);
	assert.equal(wecom.msgtype, "markdown");
	assert.match(
		noticeBody("wecom", notice({ status: "failed", text: "" }), { now }).markdown.content,
		/warning">失败.*\n\n没有回复内容。$/s,
	);

	const card = noticeBody("feishu", notice({ status: "interrupted" }), { now });
	assert.equal(card.msg_type, "interactive");
	assert.equal(card.sign, undefined);
	assert.deepEqual(card.card.header, { template: "red", title: { tag: "plain_text", content: "每日待办 · 已中断" } });
	assert.deepEqual(card.card.elements, [
		{ tag: "markdown", content: "**工作区**：资料库\n**开始**：12 月 10 日 09:00" },
		{ tag: "hr" },
		{ tag: "markdown", content: "## 待办\n- 核对合同" },
	]);
	assert.equal(noticeBody("feishu", notice(), { now }).card.header.template, "green");
	const signed = noticeBody("feishu", notice(), { now, secret: "s" });
	assert.equal(signed.timestamp, String(now / 1000));
	assert.equal(
		signed.sign,
		createHmac("sha256", `${now / 1000}\ns`)
			.update("")
			.digest("base64"),
	);

	// 中文与表情混排的长回复。
	const long = "汇报😀".repeat(5000);
	const cut = noticeBody("wecom", notice({ text: long }), { now }).markdown.content;
	assert(Buffer.byteLength(cut) <= 4096);
	assert(Buffer.byteLength(cut) > 4000);
	assert(cut.isWellFormed());
	assert(cut.endsWith("\n\n……内容过长，完整内容请在 Flower 中查看。"));
	const big = noticeBody("feishu", notice({ text: long }), { now, secret: "s" });
	const size = Buffer.byteLength(JSON.stringify(big));
	assert(size <= 20000 && size > 19900, String(size));
	assert(big.card.elements[2].content.isWellFormed());
	assert(big.card.elements[2].content.endsWith("完整内容请在 Flower 中查看。"));
});

test("错误翻译：平台错误码、HTTP 状态、无法识别的响应、超时与连不上，都不含 Key", async (t) => {
	const hooks = await startHooks(t);
	const { channels } = await setup(t, { timeout: 300 });
	const wecom = await channels.save(undefined, {
		name: "w",
		type: "wecom",
		url: `${hooks.base}/wecom?key=secret-key-1`,
	});
	const feishu = await channels.save(undefined, { name: "f", type: "feishu", url: `${hooks.base}/feishu/secret-key-2` });
	const cases = [
		[wecom, { errcode: 93000, errmsg: "invalid webhook url" }, /Webhook 地址无效，或机器人已被移出群。/],
		[wecom, { errcode: 45009, errmsg: "api freq out of limit" }, /企业微信每个机器人每分钟最多 20 条。/],
		[wecom, { errcode: 40035, errmsg: "invalid parameter" }, /^Error: 企业微信返回错误 40035：invalid parameter$/],
		[feishu, { code: 19021, msg: "sign match fail" }, /签名校验失败，请检查签名密钥。/],
		[feishu, { code: 19022, msg: "ip not allowed" }, /本机 IP 不在机器人的 IP 白名单内。/],
		[feishu, { code: 19024, msg: "Key Words Not Found" }, /消息不含机器人设置的关键词。/],
		[feishu, { code: 11232, msg: "frequency limited" }, /发送太频繁，请稍后再试。/],
		[feishu, { code: 9499, msg: "Bad Request" }, /^Error: 飞书返回错误 9499：Bad Request$/],
		[feishu, "<html>", /飞书返回了无法识别的响应。/],
	];
	for (const [id, reply, message] of cases) {
		hooks.reply = reply;
		await assert.rejects(channels.send(id, notice()), message, JSON.stringify(reply));
	}
	hooks.status = 500;
	await assert.rejects(channels.send(feishu, notice()), /^Error: 飞书返回 HTTP 500。$/);

	const silent = await channels.save(undefined, { name: "s", type: "wecom", url: `${hooks.base}/silent` });
	await assert.rejects(channels.send(silent, notice()), /推送超时：1 秒内没有响应。/);
	const closed = await channels.save(undefined, {
		name: "c",
		type: "wecom",
		url: "http://127.0.0.1:9/send?key=secret-key-3",
	});
	await assert.rejects(channels.send(closed, notice()), (error) => {
		assert.match(error.message, /^无法连接 127\.0\.0\.1：/);
		assert.equal(error.message.includes("secret-key-3"), false);
		return true;
	});
});

test("加密不可用时读不出已保存的渠道", async (t) => {
	const { path, channels } = await setup(t);
	const id = await channels.save(undefined, { name: "a", type: "wecom", url: "https://qyapi.weixin.qq.com/x?key=k" });
	const locked = createNotifyChannels({ path, safeStorage: {}, fetch });
	await assert.rejects(locked.send(id, notice()), /无法读取推送地址，请重新编辑这个渠道。/);
});
