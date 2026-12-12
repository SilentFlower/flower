/**
 * dingtalk-app.ts 单元测试
 *
 * 覆盖:换取并缓存 accessToken、createAndDeliver 请求体(群场域、STREAM 回调、@人)、投放失败抛错、更新卡片;
 * 应用机器人群通知:请求体、@userId 换成名字、需要处理的通知发 StandardCard 并 @、卡片失败退回文字、接口报错与未配置时抛错;
 * Stream 帧处理:ping 回执、disconnect 关闭、卡片回调解析与回执、处理失败也要回执。
 */

import { describe, expect, it, vi } from "vitest";
import {
	BOT_MESSAGE_TOPIC,
	type BotMessage,
	CARD_CALLBACK_TOPIC,
	type CardAction,
	createAppNotifier,
	createCardApi,
	handleStreamFrame,
	startCardStream,
} from "../dingtalk-app.js";

/** 记录请求并按地址返回固定响应的 fetch */
function fakeFetch(responses: Record<string, unknown>) {
	const calls: Array<{ url: string; method: string; headers: Record<string, string>; body: Record<string, unknown> }> =
		[];
	const impl = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		calls.push({
			url,
			method: init?.method ?? "GET",
			headers: (init?.headers ?? {}) as Record<string, string>,
			body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
		});
		const path = new URL(url).pathname;
		return new Response(JSON.stringify(responses[path] ?? {}), { status: 200 });
	}) as typeof fetch;
	return { calls, impl };
}

const credentials = { clientId: "app-id", clientSecret: "app-secret" };
const delivery = {
	outTrackId: "ra-abc-1-confirm-3",
	cardTemplateId: "tpl.schema",
	openConversationId: "cid123==",
	robotCode: "robot",
	cardParamMap: { title: "标题", status: "" },
	atUserIds: { "ding-author": "作者" },
};

describe("卡片投放", () => {
	it("先换 accessToken 再投放到群,令牌在有效期内复用", async () => {
		const { calls, impl } = fakeFetch({
			"/v1.0/oauth2/accessToken": { accessToken: "tok", expireIn: 7200 },
			"/v1.0/card/instances/createAndDeliver": { success: true, result: { deliverResults: [{ success: true }] } },
		});
		const api = createCardApi(credentials, impl);
		await api.deliver(delivery);
		await api.deliver({ ...delivery, outTrackId: "ra-abc-1-confirm-4" });

		expect(calls.filter((call) => call.url.endsWith("/oauth2/accessToken"))).toHaveLength(1);
		expect(calls[0]?.body).toEqual({ appKey: "app-id", appSecret: "app-secret" });
		const send = calls[1];
		expect(send?.headers["x-acs-dingtalk-access-token"]).toBe("tok");
		expect(send?.body).toMatchObject({
			cardTemplateId: "tpl.schema",
			outTrackId: "ra-abc-1-confirm-3",
			callbackType: "STREAM",
			openSpaceId: "dtv1.card//IM_GROUP.cid123==",
			cardData: { cardParamMap: { title: "标题", status: "" } },
			imGroupOpenDeliverModel: { robotCode: "robot", atUserIds: { "ding-author": "作者" } },
		});
	});

	it("投放结果里有失败项时抛错", async () => {
		const { impl } = fakeFetch({
			"/v1.0/oauth2/accessToken": { accessToken: "tok", expireIn: 7200 },
			"/v1.0/card/instances/createAndDeliver": {
				success: true,
				result: { deliverResults: [{ success: false, errorMsg: "机器人不在群里" }] },
			},
		});
		await expect(createCardApi(credentials, impl).deliver(delivery)).rejects.toThrow("机器人不在群里");
	});

	it("按 outTrackId 只更新给出的卡片数据", async () => {
		const { calls, impl } = fakeFetch({ "/v1.0/oauth2/accessToken": { accessToken: "tok", expireIn: 7200 } });
		await createCardApi(credentials, impl).update("ra-abc-1-confirm-3", { status: "agree" });
		const update = calls.at(-1);
		expect(update?.method).toBe("PUT");
		expect(update?.url).toBe("https://api.dingtalk.com/v1.0/card/instances");
		expect(update?.body).toEqual({
			outTrackId: "ra-abc-1-confirm-3",
			cardData: { cardParamMap: { status: "agree" } },
			cardUpdateOptions: { updateCardDataByKey: true },
		});
	});
});

describe("应用机器人群通知", () => {
	const config = {
		dingtalkApp: { robotCode: "robot", cardTemplateId: "tpl", openConversationId: "cid123==" },
		members: { "4": { name: "张三", dingtalkUserId: "123" }, "5": { name: "李四", dingtalkUserId: "1234" } },
	};

	it("以 sampleMarkdown 发到群,正文里的 @userId 整段换成 @名字", async () => {
		const { calls, impl } = fakeFetch({
			"/v1.0/oauth2/accessToken": { accessToken: "tok", expireIn: 7200 },
			"/v1.0/robot/groupMessages/send": { processQueryKey: "q1" },
		});
		await createAppNotifier(createCardApi(credentials, impl), () => config).send({
			title: "⏸️ 上线已推迟 g/r!1",
			// 123 是 1234 的前缀,按整段替换才不会把 @1234 换成 @张三4;不在 atUserIds 里或不在名单里的保持原样
			text: "### ⏸️ 上线已推迟\n\n- 联系 a@example.com\n\n@1234 @123 @999",
			atUserIds: ["123", "1234", "999"],
		});
		const send = calls.at(-1);
		expect(send?.url).toBe("https://api.dingtalk.com/v1.0/robot/groupMessages/send");
		expect(send?.headers["x-acs-dingtalk-access-token"]).toBe("tok");
		expect(send?.body).toEqual({
			robotCode: "robot",
			openConversationId: "cid123==",
			msgKey: "sampleMarkdown",
			msgParam: JSON.stringify({
				title: "⏸️ 上线已推迟 g/r!1",
				text: "### ⏸️ 上线已推迟\n\n- 联系 a@example.com\n\n@李四 @张三 @999",
			}),
		});
	});

	it("需要对方处理的通知发内置 StandardCard 卡片并真正 @ 到人", async () => {
		const { calls, impl } = fakeFetch({
			"/v1.0/oauth2/accessToken": { accessToken: "tok", expireIn: 7200 },
			"/v1.0/im/v1.0/robot/interactiveCards/send": { processQueryKey: "q1" },
		});
		await createAppNotifier(createCardApi(credentials, impl), () => config).send({
			title: "⏸️ 上线已推迟 g/r!1",
			text: "### ⏸️ 上线已推迟\n\n- 缺生产 DDL\n\n@123",
			atUserIds: ["123", "999"],
			actionable: true,
		});
		const send = calls.at(-1);
		expect(send?.url).toBe("https://api.dingtalk.com/v1.0/im/v1.0/robot/interactiveCards/send");
		expect(send?.body).toMatchObject({
			cardTemplateId: "StandardCard",
			openConversationId: "cid123==",
			robotCode: "robot",
			sendOptions: {
				atUserListJson: JSON.stringify([
					{ userId: "123", nickName: "张三" },
					{ userId: "999", nickName: "999" },
				]),
				atAll: false,
			},
		});
		expect(String(send?.body.cardBizId)).toMatch(/^ra-notice-/);
		expect(JSON.parse(String(send?.body.cardData))).toEqual({
			config: { autoLayout: true, enableForward: true },
			header: { title: { type: "text", text: "⏸️ 上线已推迟 g/r!1" }, logo: "@lALPDfJ6V_FPDmvNAfTNAfQ" },
			contents: [{ type: "markdown", text: "- 缺生产 DDL\n\n@张三", id: "markdown_notice" }],
		});
		expect(calls.some((call) => call.url.endsWith("/robot/groupMessages/send"))).toBe(false);
	});

	it("卡片发送失败时退回文字;不需要处理或没有要 @ 的人时直接发文字", async () => {
		const urls: string[] = [];
		const impl = (async (input: string | URL | Request) => {
			const url = String(input);
			urls.push(new URL(url).pathname);
			if (url.endsWith("/oauth2/accessToken")) {
				return new Response(JSON.stringify({ accessToken: "tok", expireIn: 7200 }), { status: 200 });
			}
			if (url.endsWith("/interactiveCards/send")) return new Response('{"code":"param.error"}', { status: 400 });
			return new Response("{}", { status: 200 });
		}) as typeof fetch;
		const notifier = createAppNotifier(createCardApi(credentials, impl), () => config);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		await notifier.send({ title: "t", text: "t", atUserIds: ["123"], actionable: true });
		warn.mockRestore();
		expect(urls.slice(1)).toEqual(["/v1.0/im/v1.0/robot/interactiveCards/send", "/v1.0/robot/groupMessages/send"]);

		urls.length = 0;
		await notifier.send({ title: "t", text: "t", atUserIds: ["123"] });
		await notifier.send({ title: "t", text: "t", atUserIds: [], actionable: true });
		expect(urls).toEqual(["/v1.0/robot/groupMessages/send", "/v1.0/robot/groupMessages/send"]);
	});

	it("接口报错时抛错,由调用方写「群通知发送失败」", async () => {
		const impl = (async (input: string | URL | Request) =>
			String(input).endsWith("/oauth2/accessToken")
				? new Response(JSON.stringify({ accessToken: "tok", expireIn: 7200 }), { status: 200 })
				: new Response('{"code":"robot.notexist"}', { status: 400 })) as typeof fetch;
		await expect(
			createAppNotifier(createCardApi(credentials, impl), () => config).send({ title: "t", text: "t", atUserIds: [] }),
		).rejects.toThrow("HTTP 400");
	});

	it("配置里没有 dingtalkApp 时抛错", async () => {
		const { impl } = fakeFetch({});
		await expect(
			createAppNotifier(createCardApi(credentials, impl), () => ({ ...config, dingtalkApp: undefined })).send({
				title: "t",
				text: "t",
				atUserIds: [],
			}),
		).rejects.toThrow("未配置 dingtalkApp");
	});
});

describe("Stream 帧", () => {
	const callbackFrame = (content: unknown) =>
		JSON.stringify({
			specVersion: "1.0",
			type: "CALLBACK",
			headers: { topic: CARD_CALLBACK_TOPIC, messageId: "msg-1", contentType: "application/json" },
			data: JSON.stringify({
				type: "actionCallback",
				outTrackId: "ra-abc-1-confirm-3",
				userId: "ding-author",
				corpId: "corp",
				content: JSON.stringify(content),
			}),
		});

	it("ping 原样回执,disconnect 回执后要求关闭连接", async () => {
		const sent: string[] = [];
		const ping = JSON.stringify({ type: "SYSTEM", headers: { topic: "ping", messageId: "p1" }, data: '{"opaque":"x"}' });
		expect(
			await handleStreamFrame(
				ping,
				async () => ({}),
				(frame) => sent.push(frame),
			),
		).toBeUndefined();
		expect(JSON.parse(sent[0] as string)).toEqual({
			code: 200,
			headers: { topic: "ping", messageId: "p1" },
			message: "OK",
			data: '{"opaque":"x"}',
		});
		const disconnect = JSON.stringify({ type: "SYSTEM", headers: { topic: "disconnect", messageId: "d1" }, data: "" });
		expect(
			await handleStreamFrame(
				disconnect,
				async () => ({}),
				(frame) => sent.push(frame),
			),
		).toBe("close");
	});

	it("卡片回调解析点击人和按钮参数,处理成功时回执里更新卡片状态", async () => {
		const sent: string[] = [];
		const actions: CardAction[] = [];
		await handleStreamFrame(
			callbackFrame({ cardPrivateData: { actionIds: ["1"], params: { action: "agree" } } }),
			async (action) => {
				actions.push(action);
				return { status: "agree" };
			},
			(frame) => sent.push(frame),
		);
		expect(actions).toEqual([
			{ messageId: "msg-1", userId: "ding-author", outTrackId: "ra-abc-1-confirm-3", action: "agree" },
		]);
		const ack = JSON.parse(sent[0] as string);
		expect(ack).toMatchObject({ code: 200, headers: { messageId: "msg-1" }, message: "OK" });
		expect(JSON.parse(ack.data)).toEqual({
			response: { cardUpdateOptions: { updateCardDataByKey: true }, cardData: { cardParamMap: { status: "agree" } } },
		});
	});

	it("处理失败也回执,卡片不变,避免钉钉重推后反复触发", async () => {
		const sent: string[] = [];
		await handleStreamFrame(
			callbackFrame({ cardPrivateData: { params: { action: "agree" } } }),
			async () => {
				throw new Error("GitLab 不可用");
			},
			(frame) => sent.push(frame),
		);
		expect(JSON.parse(JSON.parse(sent[0] as string).data)).toEqual({ response: {} });
	});

	it("机器人群消息先立即回执 200 再异步交给 onMessage,支持纯文本与富文本", async () => {
		const sent: string[] = [];
		const messages: BotMessage[] = [];
		let releaseHandler!: () => void;
		const gate = new Promise<void>((resolve) => {
			releaseHandler = resolve;
		});
		const botFrame = JSON.stringify({
			type: "CALLBACK",
			headers: { topic: BOT_MESSAGE_TOPIC, messageId: "hdr-1", contentType: "application/json" },
			data: JSON.stringify({
				msgId: "bot-msg-1",
				senderStaffId: "619639481",
				senderNick: "赵维豪",
				conversationId: "cid123==",
				conversationType: "2",
				robotCode: "robot",
				text: { content: " !12 帮我放行 " },
			}),
		});
		await handleStreamFrame(
			botFrame,
			async () => ({}),
			(frame) => sent.push(frame),
			async (msg) => {
				messages.push(msg);
				await gate;
			},
		);
		// 未等 onMessage 结束就已经发送 200 OK 回执,避免钉钉 60s 重推
		expect(sent).toHaveLength(1);
		expect(JSON.parse(sent[0] as string)).toMatchObject({ code: 200, headers: { messageId: "hdr-1" }, message: "OK" });
		expect(messages).toEqual([
			{
				messageId: "bot-msg-1",
				senderStaffId: "619639481",
				senderNick: "赵维豪",
				conversationId: "cid123==",
				conversationType: "2",
				robotCode: "robot",
				text: "!12 帮我放行",
			},
		]);
		releaseHandler();

		const richFrame = JSON.stringify({
			type: "CALLBACK",
			headers: { topic: BOT_MESSAGE_TOPIC, messageId: "hdr-2", contentType: "application/json" },
			data: JSON.stringify({
				msgId: "bot-msg-2",
				senderStaffId: "632004185",
				senderNick: "刘英轲",
				conversationId: "cid123==",
				conversationType: "2",
				content: { richText: [{ text: "sprite!9 " }, { text: "日志报错了" }] },
			}),
		});
		await handleStreamFrame(
			richFrame,
			async () => ({}),
			(frame) => sent.push(frame),
			async (msg) => {
				messages.push(msg);
			},
		);
		expect(messages.at(-1)?.text).toBe("sprite!9 日志报错了");
	});

	it("startCardStream 传入 onMessage 时同连接订阅卡片回调与机器人消息两个 topic", async () => {
		const { calls, impl } = fakeFetch({
			"/v1.0/gateway/connections/open": { endpoint: "wss://stream.example.com", ticket: "t1" },
		});
		const stream = startCardStream(credentials, async () => ({}), {
			fetchImpl: impl,
			openSocket: () => ({ send() {}, close() {}, onmessage: null, onclose: null, onerror: null }),
			onMessage: async () => {},
		});
		await new Promise((r) => setTimeout(r, 10));
		stream.stop();
		expect(calls[0]?.body.subscriptions).toEqual([
			{ type: "CALLBACK", topic: CARD_CALLBACK_TOPIC },
			{ type: "CALLBACK", topic: BOT_MESSAGE_TOPIC },
		]);
	});
});
