/**
 * 钉钉企业内部应用:互动卡片投放、应用机器人群消息与 Stream 卡片回调
 *
 * 卡片按钮的点击走 Stream 长连接回传:由本服务用应用密钥主动连接钉钉,不需要对外暴露回调地址,
 * 回调里的点击人由钉钉给出,外部无法伪造。HTTP 回调没有可校验的签名,批准上线这类操作不用它。
 */

import { randomUUID } from "node:crypto";
import type { ReleaseConfig } from "./config.js";
import type { Notifier } from "./notify.js";

const API = "https://api.dingtalk.com";
const GATEWAY_URL = `${API}/v1.0/gateway/connections/open`;
/** 卡片回传请求的 Stream topic */
export const CARD_CALLBACK_TOPIC = "/v1.0/card/instances/callback";
/** 应用机器人接收群/单聊消息的 Stream topic */
export const BOT_MESSAGE_TOPIC = "/v1.0/im/bot/messages/get";

type FetchLike = typeof fetch;

/** 企业内部应用凭据 */
export interface DingtalkAppCredentials {
	clientId: string;
	clientSecret: string;
}

/** 一张要投放到群里的卡片 */
export interface CardDelivery {
	/** 卡片唯一标识,回调时原样带回 */
	outTrackId: string;
	cardTemplateId: string;
	openConversationId: string;
	robotCode: string;
	/** 卡片公有数据,值必须是字符串 */
	cardParamMap: Record<string, string>;
	/** 要 @ 的人:钉钉 userId → 显示名 */
	atUserIds: Record<string, string>;
}

/** 卡片投放、更新与群消息能力(共用一个 accessToken) */
export interface CardApi {
	deliver(card: CardDelivery): Promise<void>;
	/** 按 outTrackId 更新卡片公有数据(只更新给出的键) */
	update(outTrackId: string, cardParamMap: Record<string, string>): Promise<void>;
	/** 以应用机器人身份往群里发 Markdown;该接口不支持 @ 人 */
	sendGroupMarkdown(message: GroupMarkdown): Promise<void>;
	/** 以应用机器人身份往群里发内置 StandardCard 通知卡片(只展示,无按钮),能真正 @ 人 */
	sendNoticeCard(card: NoticeCard): Promise<void>;
}

/** 一张通知卡片 */
export interface NoticeCard {
	robotCode: string;
	openConversationId: string;
	/** 卡片唯一 ID,最长 64 字符 */
	cardBizId: string;
	title: string;
	markdown: string;
	/** 要 @ 的人,最多 30 个 */
	atUsers: Array<{ userId: string; nickName: string }>;
}

/** 一条应用机器人群消息 */
export interface GroupMarkdown {
	robotCode: string;
	openConversationId: string;
	title: string;
	text: string;
}

/** 一次卡片按钮点击 */
export interface CardAction {
	/** Stream 消息 id,钉钉重推时不变,用于去重 */
	messageId: string;
	/** 点击人的钉钉 userId */
	userId: string;
	outTrackId: string;
	/** 按钮回传参数 action,如 agree / reject */
	action: string | undefined;
}

/** 点击处理结果:返回 status 时更新卡片公有数据,否则卡片不变 */
export interface CardActionResult {
	status?: string;
}

/** 经 Stream 接收的一条应用机器人消息(@上线助手 或私聊机器人) */
export interface BotMessage {
	/** Stream 消息 id(优先用消息体里的 msgId),用于去重 */
	messageId: string;
	/** 发送者钉钉 staffId(对应 config.members[].dingtalkUserId) */
	senderStaffId: string;
	/** 发送者昵称 */
	senderNick: string;
	/** 会话 ID(群聊时对应 openConversationId) */
	conversationId: string;
	/** 会话类型:"1" 单聊,"2" 群聊 */
	conversationType: string;
	/** 消息纯文本内容 */
	text: string;
	/** 机器人编码 */
	robotCode?: string;
}

/**
 * 创建卡片投放客户端
 *
 * accessToken 缓存到过期前一分钟,避免每张卡片都换一次令牌。
 *
 * @param credentials 应用凭据
 * @param fetchImpl 可注入的 fetch,测试用
 * @returns 卡片投放能力
 */
export function createCardApi(credentials: DingtalkAppCredentials, fetchImpl: FetchLike = fetch): CardApi {
	let token: { value: string; expiresAt: number } | undefined;

	const accessToken = async (): Promise<string> => {
		if (token && Date.now() < token.expiresAt) return token.value;
		const data = await postJson(fetchImpl, `${API}/v1.0/oauth2/accessToken`, {
			appKey: credentials.clientId,
			appSecret: credentials.clientSecret,
		});
		const value = data.accessToken;
		const expireIn = typeof data.expireIn === "number" ? data.expireIn : 7200;
		if (typeof value !== "string" || value === "") throw new Error("钉钉应用换取 accessToken 失败:响应缺少 accessToken");
		token = { value, expiresAt: Date.now() + (expireIn - 60) * 1000 };
		return value;
	};

	return {
		async deliver(card) {
			const data = await postJson(
				fetchImpl,
				`${API}/v1.0/card/instances/createAndDeliver`,
				{
					cardTemplateId: card.cardTemplateId,
					outTrackId: card.outTrackId,
					// 只有 createAndDeliver 投放且 callbackType=STREAM 的卡片,点击才会推到 Stream 连接
					callbackType: "STREAM",
					openSpaceId: `dtv1.card//IM_GROUP.${card.openConversationId}`,
					userIdType: 1,
					cardData: { cardParamMap: card.cardParamMap },
					imGroupOpenSpaceModel: { supportForward: false },
					imGroupOpenDeliverModel: { robotCode: card.robotCode, atUserIds: card.atUserIds },
				},
				{ "x-acs-dingtalk-access-token": await accessToken() },
			);
			const results = Array.isArray(record(data.result)?.deliverResults)
				? (record(data.result)?.deliverResults as unknown[])
				: [];
			const failed = results.map(record).find((item) => item && item.success === false);
			if (failed) throw new Error(`钉钉卡片投放失败:${String(failed.errorMsg ?? "未知原因")}`);
		},
		async update(outTrackId, cardParamMap) {
			await postJson(
				fetchImpl,
				`${API}/v1.0/card/instances`,
				{ outTrackId, cardData: { cardParamMap }, cardUpdateOptions: { updateCardDataByKey: true } },
				{ "x-acs-dingtalk-access-token": await accessToken() },
				"PUT",
			);
		},
		async sendGroupMarkdown(message) {
			await postJson(
				fetchImpl,
				`${API}/v1.0/robot/groupMessages/send`,
				{
					robotCode: message.robotCode,
					openConversationId: message.openConversationId,
					msgKey: "sampleMarkdown",
					// msgParam 是 JSON 字符串,不是对象
					msgParam: JSON.stringify({ title: message.title, text: message.text }),
				},
				{ "x-acs-dingtalk-access-token": await accessToken() },
			);
		},
		async sendNoticeCard(card) {
			await postJson(
				fetchImpl,
				`${API}/v1.0/im/v1.0/robot/interactiveCards/send`,
				{
					// 钉钉内置模板,不用在卡片平台建模板;cardData 是 JSON 字符串
					cardTemplateId: "StandardCard",
					openConversationId: card.openConversationId,
					cardBizId: card.cardBizId,
					robotCode: card.robotCode,
					cardData: JSON.stringify({
						config: { autoLayout: true, enableForward: true },
						header: { title: { type: "text", text: card.title }, logo: "@lALPDfJ6V_FPDmvNAfTNAfQ" },
						contents: [{ type: "markdown", text: card.markdown, id: "markdown_notice" }],
					}),
					sendOptions: { atUserListJson: JSON.stringify(card.atUsers.slice(0, 30)), atAll: false },
					pullStrategy: false,
				},
				{ "x-acs-dingtalk-access-token": await accessToken() },
			);
		},
	};
}

/**
 * 创建应用机器人群通知
 *
 * 应用机器人的群消息接口不能 @ 人,正文里给自定义机器人准备的 `@userId` 会显示成一串数字,
 * 这里按整段 `@userId` 换成 `@名字`(整段匹配,避免一个 userId 是另一个的前缀时换错),让被提醒的人一眼能看到自己。
 * 需要对方处理的通知(`actionable`)改发内置 StandardCard 卡片,才能真正 @ 到人;卡片发送失败时退回文字,保证通知不丢。
 *
 * @param api 钉钉应用接口
 * @param config 读取当前配置:群取 dingtalkApp,名字取 members(热重读后立即生效)
 * @returns 群通知发送器
 */
export function createAppNotifier(
	api: CardApi,
	config: () => Pick<ReleaseConfig, "dingtalkApp" | "members">,
): Notifier {
	return {
		async send(message) {
			const { dingtalkApp, members } = config();
			if (!dingtalkApp) throw new Error("未配置 dingtalkApp,无法用应用机器人发群消息");
			const names = new Map(Object.values(members).map((member) => [member.dingtalkUserId, member.name]));
			const text = message.text.replace(/@([^\s@]+)/g, (mention, id: string) =>
				message.atUserIds.includes(id) && names.has(id) ? `@${names.get(id)}` : mention,
			);
			if (message.actionable && message.atUserIds.length > 0) {
				try {
					await api.sendNoticeCard({
						robotCode: dingtalkApp.robotCode,
						openConversationId: dingtalkApp.openConversationId,
						cardBizId: `ra-notice-${randomUUID()}`,
						title: message.title,
						// 卡片头已经是标题,正文去掉重复的 ### 标题行
						markdown: text.replace(/^### [^\n]*\n+/, ""),
						atUsers: message.atUserIds.map((userId) => ({ userId, nickName: names.get(userId) ?? userId })),
					});
					return;
				} catch (error) {
					console.warn("[release-agent] 通知卡片发送失败,改发文字:", error instanceof Error ? error.message : error);
				}
			}
			await api.sendGroupMarkdown({
				robotCode: dingtalkApp.robotCode,
				openConversationId: dingtalkApp.openConversationId,
				title: message.title,
				text,
			});
		},
	};
}

/** Stream 连接所需的 WebSocket 最小接口 */
export interface SocketLike {
	send(data: string): void;
	close(): void;
	onmessage: ((event: { data: unknown }) => void) | null;
	onclose: (() => void) | null;
	onerror: ((event: unknown) => void) | null;
}

/** Stream 连接选项 */
export interface CardStreamOptions {
	fetchImpl?: FetchLike;
	/** 创建 WebSocket;默认用 Node 22 内置的全局 WebSocket */
	openSocket?: (url: string) => SocketLike;
	/** 断线后重连等待(毫秒) */
	reconnectMs?: number;
	/** 处理经同一条 Stream 连接收到的应用机器人消息(@上线助手) */
	onMessage?: (message: BotMessage) => Promise<void>;
}

/**
 * 启动钉钉 Stream 长连接(卡片回调 + 可选的机器人群消息接收)
 *
 * 一个 Client ID 同一时间只能有一个 Stream 连接,与服务单副本部署一致。断线后自动重连。
 *
 * @param credentials 应用凭据
 * @param onAction 处理一次按钮点击
 * @param options 可注入的 fetch / WebSocket 及机器人消息回调
 * @returns stop 用于关闭连接、停止重连
 */
export function startCardStream(
	credentials: DingtalkAppCredentials,
	onAction: (action: CardAction) => Promise<CardActionResult>,
	options: CardStreamOptions = {},
): { stop(): void } {
	const fetchImpl = options.fetchImpl ?? fetch;
	const openSocket =
		options.openSocket ??
		((url: string) => new (globalThis as unknown as { WebSocket: new (url: string) => SocketLike }).WebSocket(url));
	const reconnectMs = options.reconnectMs ?? 5_000;
	let stopped = false;
	let socket: SocketLike | undefined;

	const subscriptions = [
		{ type: "CALLBACK", topic: CARD_CALLBACK_TOPIC },
		...(options.onMessage ? [{ type: "CALLBACK", topic: BOT_MESSAGE_TOPIC }] : []),
	];

	const connect = async () => {
		if (stopped) return;
		try {
			const data = await postJson(fetchImpl, GATEWAY_URL, {
				clientId: credentials.clientId,
				clientSecret: credentials.clientSecret,
				subscriptions,
				ua: "flower-release-agent",
			});
			if (typeof data.endpoint !== "string" || typeof data.ticket !== "string") {
				throw new Error("Stream 网关响应缺少 endpoint 或 ticket");
			}
			const current = openSocket(`${data.endpoint}?ticket=${encodeURIComponent(data.ticket)}`);
			socket = current;
			current.onmessage = (event) => {
				void handleStreamFrame(String(event.data), onAction, (frame) => current.send(frame), options.onMessage).then(
					(outcome) => {
						if (outcome === "close") current.close();
					},
				);
			};
			current.onerror = (error) =>
				console.warn("[release-agent] 钉钉 Stream 连接出错:", error instanceof Error ? error.message : error);
			current.onclose = () => {
				if (socket === current) socket = undefined;
				if (!stopped) setTimeout(() => void connect(), reconnectMs).unref?.();
			};
			console.log("[release-agent] 钉钉 Stream 已连接");
		} catch (error) {
			console.warn("[release-agent] 钉钉 Stream 连接失败,稍后重试:", error instanceof Error ? error.message : error);
			setTimeout(() => void connect(), reconnectMs).unref?.();
		}
	};
	void connect();
	return {
		stop() {
			stopped = true;
			socket?.close();
		},
	};
}

/**
 * 处理一帧 Stream 下行消息
 *
 * - SYSTEM ping / disconnect:按协议原样回执;disconnect 回执后关闭连接,由 onclose 重连;
 * - CALLBACK 卡片回调:解析点击人、卡片和按钮参数,交给处理函数,把结果作为卡片更新回执;
 * - CALLBACK 机器人消息:先立刻回执 200 OK(避免大模型处理超时触发钉钉 60s 重推),再异步交给 onMessage。
 * 未回执的消息钉钉约 60 秒后会重推,所以处理失败也要回执,避免同一次点击反复触发。
 *
 * @param raw 下行帧原文
 * @param onAction 处理一次按钮点击
 * @param send 发送上行帧
 * @param onMessage 可选的机器人消息处理函数
 * @returns 需要关闭连接时返回 "close"
 */
export async function handleStreamFrame(
	raw: string,
	onAction: (action: CardAction) => Promise<CardActionResult>,
	send: (frame: string) => void,
	onMessage?: (message: BotMessage) => Promise<void>,
): Promise<"close" | undefined> {
	let frame: Record<string, unknown> | undefined;
	try {
		frame = record(JSON.parse(raw));
	} catch {
		return undefined;
	}
	const headers = record(frame?.headers);
	if (!frame || !headers) return undefined;
	const topic = headers.topic;
	if (frame.type === "SYSTEM") {
		send(JSON.stringify({ code: 200, headers, message: "OK", data: frame.data }));
		return topic === "disconnect" ? "close" : undefined;
	}
	if (frame.type !== "CALLBACK") return undefined;
	const messageId = typeof headers.messageId === "string" ? headers.messageId : "";

	if (topic === BOT_MESSAGE_TOPIC) {
		// 机器人消息触发模型推理往往需要数十秒,先立即回执 200 防止钉钉重推
		send(
			JSON.stringify({
				code: 200,
				headers: { contentType: "application/json", messageId },
				message: "OK",
				data: "{}",
			}),
		);
		if (!onMessage) return undefined;
		try {
			const data = record(JSON.parse(String(frame.data)));
			const message = data ? parseBotMessage(data, messageId) : undefined;
			if (message) {
				void onMessage(message).catch((error: unknown) =>
					console.error("[release-agent] 处理钉钉机器人消息失败:", error instanceof Error ? error.message : error),
				);
			}
		} catch (error) {
			console.error("[release-agent] 解析钉钉机器人消息失败:", error instanceof Error ? error.message : error);
		}
		return undefined;
	}

	if (topic !== CARD_CALLBACK_TOPIC) return undefined;
	let result: CardActionResult = {};
	try {
		const data = record(JSON.parse(String(frame.data)));
		const content = record(typeof data?.content === "string" ? JSON.parse(data.content) : data?.content);
		const params = record(record(content?.cardPrivateData)?.params);
		if (data && typeof data.userId === "string" && typeof data.outTrackId === "string") {
			result = await onAction({
				messageId,
				userId: data.userId,
				outTrackId: data.outTrackId,
				action: typeof params?.action === "string" ? params.action : undefined,
			});
		}
	} catch (error) {
		console.error("[release-agent] 处理卡片点击失败:", error instanceof Error ? error.message : error);
	}
	const response =
		result.status === undefined
			? {}
			: { cardUpdateOptions: { updateCardDataByKey: true }, cardData: { cardParamMap: { status: result.status } } };
	send(
		JSON.stringify({
			code: 200,
			headers: { contentType: "application/json", messageId },
			message: "OK",
			data: JSON.stringify({ response }),
		}),
	);
	return undefined;
}

/** 从钉钉 Stream 机器人消息体中提取纯文本与发送者身份 */
function parseBotMessage(data: Record<string, unknown>, fallbackMessageId: string): BotMessage | undefined {
	const senderStaffId = typeof data.senderStaffId === "string" ? data.senderStaffId : "";
	const conversationId = typeof data.conversationId === "string" ? data.conversationId : "";
	if (!senderStaffId || !conversationId) return undefined;
	let text = "";
	const textObj = record(data.text);
	if (typeof textObj?.content === "string") {
		text = textObj.content;
	} else {
		const rich = record(data.content)?.richText;
		if (Array.isArray(rich)) {
			text = rich.map((part) => (typeof record(part)?.text === "string" ? (record(part)?.text as string) : "")).join("");
		}
	}
	return {
		messageId: typeof data.msgId === "string" && data.msgId ? data.msgId : fallbackMessageId,
		senderStaffId,
		senderNick: typeof data.senderNick === "string" ? data.senderNick : senderStaffId,
		conversationId,
		conversationType: typeof data.conversationType === "string" ? data.conversationType : "2",
		text: text.trim(),
		...(typeof data.robotCode === "string" ? { robotCode: data.robotCode } : {}),
	};
}

async function postJson(
	fetchImpl: FetchLike,
	url: string,
	body: unknown,
	headers: Record<string, string> = {},
	method = "POST",
): Promise<Record<string, unknown>> {
	const response = await fetchImpl(url, {
		method,
		headers: { "Content-Type": "application/json", Accept: "application/json", ...headers },
		body: JSON.stringify(body),
		signal: AbortSignal.timeout(15_000),
	});
	const text = await response.text();
	if (!response.ok)
		throw new Error(`钉钉接口 ${new URL(url).pathname} 返回 HTTP ${response.status}:${text.slice(0, 200)}`);
	return record(JSON.parse(text)) ?? {};
}

function record(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}
