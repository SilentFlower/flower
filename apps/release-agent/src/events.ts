/**
 * GitLab MR 与评论 Webhook 事件解析,以及人类对话唤醒与 MR 编号解析
 */

/** 上线流程关心的 MR 事件字段 */
export interface MergeRequestEvent {
	project: string;
	iid: number;
	action: string;
	targetBranch: string;
	actorId: number;
	/** 本次推了新提交(update 事件带 oldrev) */
	newCommits: boolean;
	/** 本次改了描述时的新描述 */
	changedDescription: string | undefined;
	/** 本次改了描述时的旧描述 */
	previousDescription: string | undefined;
}

/** GitLab MR 评论事件字段(忽略系统自动评论) */
export interface NoteEvent {
	project: string;
	iid: number;
	targetBranch: string;
	actorId: number;
	noteId: number;
	body: string;
	url: string | undefined;
}

/** 从钉钉等自由文本中解析出的 MR 引用 */
export interface MrReference {
	/** 仓库全路径或短名提示(如 `g/sprite` 或 `sprite`);未指明时为 undefined */
	repoHint?: string;
	iid: number;
}

/**
 * 解析 MR 事件
 *
 * @param payload Webhook 请求体
 * @returns 事件;不是 MR 事件或字段缺失时返回 undefined
 */
export function parseMergeRequestEvent(payload: unknown): MergeRequestEvent | undefined {
	const root = record(payload);
	if (!root || root.object_kind !== "merge_request") return undefined;
	const project = record(root.project);
	const attributes = record(root.object_attributes);
	const user = record(root.user);
	if (!project || !attributes || !user) return undefined;
	const path = project.path_with_namespace;
	const iid = attributes.iid;
	const targetBranch = attributes.target_branch;
	const actorId = user.id;
	if (
		typeof path !== "string" ||
		typeof iid !== "number" ||
		typeof targetBranch !== "string" ||
		typeof actorId !== "number"
	) {
		return undefined;
	}
	const description = record(record(root.changes)?.description);
	return {
		project: path,
		iid,
		action: typeof attributes.action === "string" ? attributes.action : "",
		targetBranch,
		actorId,
		newCommits: typeof attributes.oldrev === "string" && attributes.oldrev !== "",
		changedDescription: typeof description?.current === "string" ? description.current : undefined,
		previousDescription: typeof description?.previous === "string" ? description.previous : undefined,
	};
}

/**
 * 解析 GitLab MR 评论(Note Hook)事件
 *
 * 只接收非系统生成的 MergeRequest 评论,避免标签变动、分配人等系统评论误触发。
 *
 * @param payload Webhook 请求体
 * @returns 评论事件;不是 MR 人工评论或字段缺失时返回 undefined
 */
export function parseNoteEvent(payload: unknown): NoteEvent | undefined {
	const root = record(payload);
	if (!root || root.object_kind !== "note") return undefined;
	const project = record(root.project);
	const attributes = record(root.object_attributes);
	const mr = record(root.merge_request);
	const user = record(root.user);
	if (!project || !attributes || !mr || !user) return undefined;
	if (attributes.noteable_type !== "MergeRequest" || attributes.system === true) return undefined;
	const path = project.path_with_namespace;
	const iid = mr.iid;
	const targetBranch = mr.target_branch;
	const actorId = user.id;
	const noteId = attributes.id;
	const body = attributes.note;
	if (
		typeof path !== "string" ||
		typeof iid !== "number" ||
		typeof targetBranch !== "string" ||
		typeof actorId !== "number" ||
		typeof noteId !== "number" ||
		typeof body !== "string"
	) {
		return undefined;
	}
	return {
		project: path,
		iid,
		targetBranch,
		actorId,
		noteId,
		body,
		url: typeof attributes.url === "string" ? attributes.url : undefined,
	};
}

/**
 * 判断 GitLab MR 评论是否显式唤醒上线助手,并提取去掉唤醒前缀后的正文
 *
 * 支持行首斜杠命令(`/ra`、`/release-agent`)以及非邮箱语境下的 `@上线助手`、`@release-agent`、
 * `@<botUsername>`。未命中唤醒词返回 undefined,避免普通 Code Review 评论误触发。
 *
 * @param body 评论原文
 * @param botUsername 可选的机器人 GitLab 用户名
 * @returns 去掉唤醒词后的正文;未唤醒时返回 undefined
 */
export function extractCommandMention(body: string, botUsername?: string): string | undefined {
	const trimmed = body.trim();
	if (!trimmed) return undefined;
	const slash = /^\/(?:ra|release-agent)(?=\s|$)([\s\S]*)$/i.exec(trimmed);
	if (slash) return (slash[1] ?? "").trim();

	const names = ["上线助手", "release-agent"];
	if (botUsername?.trim()) names.push(botUsername.trim().replace(/^@+/, ""));
	const escaped = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
	// 前面不能紧跟字母/数字/下划线,避免命中邮箱地址(如 foo@release-agent.com)
	const mention = new RegExp(`(^|[^\\w.])@(?:${escaped.join("|")})(?=$|[\\s,，:：;；!！?？])`, "i");
	if (!mention.test(trimmed)) return undefined;
	return trimmed
		.replace(new RegExp(`(^|[^\\w.])@(?:${escaped.join("|")})(?=$|[\\s,，:：;；!！?？])`, "gi"), "$1")
		.replace(/^[\s,，:：;；]+/, "")
		.trim();
}

/**
 * 从自由文本中解析 MR 引用(GitLab 链接、`<仓库>!<iid>`、`!<iid>` 或 `MR <iid>`)
 *
 * @param text 用户消息正文
 * @returns 解析到的 MR 引用;未出现明确引用时返回 undefined
 */
export function parseMrReference(text: string): MrReference | undefined {
	const urlMatch = /https?:\/\/[^/\s]+\/([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)\/-\/merge_requests\/(\d+)/i.exec(text);
	if (urlMatch) {
		return { repoHint: urlMatch[1], iid: Number(urlMatch[2]) };
	}
	const qualified = /(?:^|[\s(（[【])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)!(\d+)\b/.exec(text);
	if (qualified) {
		return { repoHint: qualified[1], iid: Number(qualified[2]) };
	}
	const bareBang = /(?:^|[^A-Za-z0-9_.-])!(\d+)\b/.exec(text);
	if (bareBang) {
		return { iid: Number(bareBang[1]) };
	}
	const mrWord = /\bmr\s*[!#]?(\d+)\b/i.exec(text);
	if (mrWord) {
		return { iid: Number(mrWord[1]) };
	}
	return undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}
