/**
 * 群通知:消息拼装与钉钉自定义机器人发送
 *
 * 配置了钉钉应用时由 dingtalk-app.ts 的应用机器人发送(不能 @,正文写名字);只在没有应用时用群机器人
 * Webhook 加签名发 Markdown,`at.atUserIds` 精确 @。
 * 不使用 dws 用户授权,避免维护会轮转的令牌(PRD R5)。
 * Webhook 本身不去重:调用方在 MR 状态里记录已发送的通知键,崩溃窗口内最多重复一条。
 */

import { createHmac } from "node:crypto";

/** 一条群消息 */
export interface RobotMessage {
	title: string;
	/** Markdown 正文;被 @ 的人需要在正文里出现 `@userId` 才会高亮 */
	text: string;
	atUserIds: string[];
	/** 需要被 @ 的人去处理(推迟、拦截、驳回、失败):应用机器人改发卡片才能真正 @ 到人 */
	actionable?: boolean;
}

/** 需要对方处理、要真正 @ 到人的通知类型(本人 2026-12-11 定) */
const ACTIONABLE_KINDS: ReadonlySet<string> = new Set(["rejected", "failed", "blocked", "deferred"]);

/** 通知发送器 */
export interface Notifier {
	send(message: RobotMessage): Promise<void>;
}

type FetchLike = typeof fetch;

/**
 * 计算钉钉加签参数
 *
 * @param secret 机器人加签密钥
 * @param timestamp 毫秒时间戳
 * @returns URL 编码后的签名
 */
export function robotSign(secret: string, timestamp: number): string {
	const digest = createHmac("sha256", secret).update(`${timestamp}\n${secret}`).digest("base64");
	return encodeURIComponent(digest);
}

/**
 * 创建钉钉群机器人发送器
 *
 * @param webhook 机器人 Webhook 地址(含 access_token)
 * @param secret 加签密钥
 * @param fetchImpl 可注入的 fetch,测试用
 * @returns 发送器
 */
export function createRobotNotifier(webhook: string, secret: string, fetchImpl: FetchLike = fetch): Notifier {
	return {
		async send(message) {
			const timestamp = Date.now();
			const url = `${webhook}&timestamp=${timestamp}&sign=${robotSign(secret, timestamp)}`;
			const response = await fetchImpl(url, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					msgtype: "markdown",
					markdown: { title: message.title, text: message.text },
					at: { atUserIds: message.atUserIds, isAtAll: false },
				}),
				signal: AbortSignal.timeout(10_000),
			});
			const data = (await response.json()) as { errcode?: number; errmsg?: string };
			if (!response.ok || data.errcode !== 0) {
				throw new Error(`钉钉机器人发送失败:HTTP ${response.status} errcode=${data.errcode} ${data.errmsg ?? ""}`);
			}
		},
	};
}

/**
 * 选择群通知方式
 *
 * 配置了钉钉应用时群通知全部走应用机器人(与卡片同一个机器人);自定义机器人 Webhook 只作为没有应用时的退路。
 *
 * @param app 应用机器人发送器;未配置钉钉应用时为 undefined
 * @param robot 自定义机器人 Webhook 与加签密钥;未配置时为 undefined
 * @param fetchImpl 可注入的 fetch,测试用
 * @returns 群通知发送器
 * @throws 两种方式都没有配置时抛错(启动期 fail-fast)
 */
export function selectNotifier(
	app: Notifier | undefined,
	robot: { webhook: string; secret: string } | undefined,
	fetchImpl: FetchLike = fetch,
): Notifier {
	if (app) return app;
	if (robot) return createRobotNotifier(robot.webhook, robot.secret, fetchImpl);
	throw new Error(
		"群通知未配置:需要 DINGTALK_APP_CLIENT_ID/DINGTALK_APP_CLIENT_SECRET,或 DINGTALK_ROBOT_WEBHOOK/DINGTALK_ROBOT_SECRET",
	);
}

/** 拼消息需要的 MR 信息 */
export interface MessageContext {
	project: string;
	iid: number;
	title: string;
	webUrl: string;
	authorName: string;
	/** 对应 MR 在值班台上的直达链接;未配置 statusUrl 时缺省 */
	statusUrl?: string | undefined;
	/** 当前该谁处理或无需处理的说明;给出时紧跟在 MR 信息下方突出展示 */
	owner?: string | undefined;
}

/**
 * 拼出指定 MR 在运行状态网页上的直达地址
 *
 * 与前端 `ui/assets/data.js` 的 `#mr/<短仓库名>_<iid>` 键保持一致;未配置状态页地址时返回 undefined。
 *
 * @param statusUrl 状态页根地址
 * @param project 仓库路径,如 `group/repo`
 * @param iid MR 编号
 * @returns 直达链接;未配置时为 undefined
 */
export function mrStatusUrl(statusUrl: string | undefined, project: string, iid: number): string | undefined {
	const base = statusUrl?.replace(/\/+$/, "");
	if (!base) return undefined;
	const short = project.split("/").pop() || project;
	return `${base}/#mr/${short}_${iid}`;
}

/**
 * 拼装群消息
 *
 * @param kind 消息类型
 * @param context MR 信息
 * @param detail 附加内容(job、检查结论、诊断等,每项一行)
 * @param at 要 @ 的钉钉 userId
 * @returns 群消息
 */
export function buildMessage(
	kind: "confirm" | "approval" | "rejected" | "done" | "failed" | "blocked" | "deferred" | "spec" | "rollout",
	context: MessageContext,
	detail: string[],
	at: string[],
): RobotMessage {
	const heading: Record<typeof kind, string> = {
		confirm: "🟡 上线待确认",
		approval: "🟠 上线待审批",
		rejected: "⚪ 上线已驳回",
		done: "✅ 已上线",
		failed: "❌ 上线失败",
		blocked: "⛔ 上线已拦截",
		deferred: "⏸️ 上线已推迟",
		spec: "📚 上线经验已更新",
		rollout: "🔁 发布卡住已自动处理",
	};
	const mention = at.map((id) => `@${id}`).join(" ");
	const links = context.statusUrl
		? `[打开 MR](${context.webUrl}) · [查看值班台](${context.statusUrl})`
		: `[打开 MR](${context.webUrl})`;
	const ownerLabel = kind === "done" || kind === "spec" ? "处理说明" : "待处理";
	const lines = [
		`### ${heading[kind]}`,
		`**${context.project}!${context.iid}** ${context.title}`,
		`提单人:${context.authorName}`,
		...(context.owner ? [`**${ownerLabel}**:${context.owner}`] : []),
		...detail.map((line) => `- ${line}`),
		links,
	];
	if (mention) lines.push(mention);
	return {
		title: `${heading[kind]} ${context.project}!${context.iid}`,
		text: lines.join("\n\n"),
		atUserIds: at,
		actionable: ACTIONABLE_KINDS.has(kind),
	};
}

/**
 * 拼装同批多个 MR 的汇总群消息
 *
 * 一批只发一条,避免同一次上线在群里刷多条结果。
 *
 * @param kind 消息类型
 * @param project 仓库路径
 * @param mrs 批内 MR,按合并顺序
 * @param detail 附加内容(job、诊断、发布后动作等,每项一行)
 * @param at 要 @ 的钉钉 userId
 * @param owner 当前该谁处理或无需处理的说明
 * @returns 群消息
 */
export function buildBatchMessage(
	kind: "done" | "failed" | "deferred",
	project: string,
	mrs: MessageContext[],
	detail: string[],
	at: string[],
	owner?: string,
): RobotMessage {
	const heading = { done: "✅ 已上线", failed: "❌ 上线失败", deferred: "⏸️ 上线已推迟" }[kind];
	const mention = at.map((id) => `@${id}`).join(" ");
	const ownerLabel = kind === "done" ? "处理说明" : "待处理";
	const lines = [
		`### ${heading}(同批 ${mrs.length} 个 MR)`,
		`**${project}**`,
		...(owner ? [`**${ownerLabel}**:${owner}`] : []),
		...mrs.map(
			(mr) =>
				`- [!${mr.iid} ${mr.title}](${mr.webUrl})${mr.statusUrl ? ` · [值班台](${mr.statusUrl})` : ""} · 提单人:${mr.authorName}`,
		),
		...detail.map((line) => `- ${line}`),
	];
	if (mention) lines.push(mention);
	return {
		title: `${heading} ${project} ${mrs.map((mr) => `!${mr.iid}`).join("、")}`,
		text: lines.join("\n\n"),
		atUserIds: at,
		actionable: ACTIONABLE_KINDS.has(kind),
	};
}
