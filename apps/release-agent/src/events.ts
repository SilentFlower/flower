/**
 * GitLab MR Webhook 事件解析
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

function record(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}
