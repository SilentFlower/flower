/**
 * 上线 agent 专用的 GitLab 客户端
 *
 * `flower-tools-gitlab` 规范禁止 MR 评论以外的写工具,所以合并、点 job、改描述等写能力
 * 放在本应用内,只由主进程持有的机器人令牌调用,不暴露给沙箱。
 *
 * 写请求一律不自动重试:合并、点 job 都不是天然幂等的,网络异常后由调用方回读状态再决定。
 * 读请求遇网络错误或 5xx 重试一次。
 */

/** GitLab HTTP 错误,保留状态码供调用方区分 405/406/409 等语义 */
export class GitlabHttpError extends Error {
	override readonly name = "GitlabHttpError";

	/**
	 * @param status HTTP 状态码
	 * @param message 错误信息
	 */
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

/** MR 快照(只保留上线流程需要的字段) */
export interface MergeRequest {
	iid: number;
	title: string;
	description: string;
	authorId: number;
	authorName: string;
	sourceBranch: string;
	targetBranch: string;
	/** 源分支当前 HEAD */
	sha: string;
	state: "opened" | "closed" | "merged" | "locked";
	draft: boolean;
	detailedMergeStatus: string;
	labels: string[];
	webUrl: string;
	mergeCommitSha: string | undefined;
}

/** 流水线摘要 */
export interface Pipeline {
	id: number;
	sha: string;
	status: string;
}

/** job 摘要 */
export interface Job {
	id: number;
	name: string;
	stage: string;
	status: string;
}

/** 上线流程用到的 GitLab 能力 */
export interface ReleaseGitlab {
	getMergeRequest(project: string, iid: number): Promise<MergeRequest>;
	listMergeRequests(
		project: string,
		query: { state: "opened" | "merged"; targetBranch: string; labels?: string },
	): Promise<MergeRequest[]>;
	updateMergeRequest(
		project: string,
		iid: number,
		update: { description?: string; addLabels?: string[]; removeLabels?: string[] },
	): Promise<void>;
	/**
	 * 带 sha 合并;源分支 HEAD 与 sha 不一致时 GitLab 返回 409
	 * @returns 合并提交 sha
	 */
	mergeMergeRequest(project: string, iid: number, sha: string): Promise<string>;
	/** 按 id 倒序列出指定分支的顶层分支流水线(自动过滤源分支同名的 MR 流水线与子流水线) */
	listPipelines(project: string, ref: string): Promise<Pipeline[]>;
	/** 父流水线触发的第一条子流水线 id */
	getDownstreamPipelineId(project: string, pipelineId: number): Promise<number | undefined>;
	listPipelineJobs(project: string, pipelineId: number): Promise<Job[]>;
	playJob(project: string, jobId: number): Promise<Job>;
	/** 重试单个失败 job(写请求,不自动网络重试) */
	retryJob(project: string, jobId: number): Promise<Job>;
	/** 读取 job 日志末尾文本(用于识别打包阶段瞬态基础设施错误) */
	getJobTrace(project: string, jobId: number, maxChars?: number): Promise<string>;
	/** 标签不存在时创建 */
	ensureLabel(project: string, name: string, color: string): Promise<void>;
	addIssueLabels(project: string, iid: number, labels: string[]): Promise<void>;
	/** 在 MR 下发表机器人回复评论 */
	createMergeRequestNote(project: string, iid: number, body: string): Promise<void>;
}

type FetchLike = typeof fetch;

/** 非目标分支顶层流水线来源(GitLab 按 ref 查询时会把源分支同名的 MR 流水线一并返回) */
const NON_BRANCH_PIPELINE_SOURCES = new Set(["merge_request_event", "external_pull_request_event", "parent_pipeline"]);

/**
 * 创建 GitLab 客户端
 *
 * @param host 实例地址,如 `https://gitlab.example.com`
 * @param token 机器人令牌(Maintainer)
 * @param fetchImpl 可注入的 fetch,测试用
 * @returns 客户端
 */
export function createReleaseGitlab(host: string, token: string, fetchImpl: FetchLike = fetch): ReleaseGitlab {
	const base = `${host.replace(/\/+$/, "")}/api/v4`;

	async function request(method: string, path: string, body?: unknown): Promise<unknown> {
		const send = () =>
			fetchImpl(`${base}${path}`, {
				method,
				headers: { "PRIVATE-TOKEN": token, "Content-Type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
				signal: AbortSignal.timeout(15_000),
			});
		let response: Response;
		if (method === "GET") {
			try {
				response = await send();
				if (response.status >= 500) response = await send();
			} catch {
				response = await send();
			}
		} else {
			response = await send();
		}
		if (!response.ok) {
			const text = await response.text();
			throw new GitlabHttpError(
				response.status,
				`GitLab ${method} ${path} 失败:HTTP ${response.status} ${text.slice(0, 200)}`,
			);
		}
		if (response.status === 204) return undefined;
		return (await response.json()) as unknown;
	}

	async function requestText(path: string): Promise<string> {
		const send = () =>
			fetchImpl(`${base}${path}`, {
				method: "GET",
				headers: { "PRIVATE-TOKEN": token },
				signal: AbortSignal.timeout(15_000),
			});
		let response: Response;
		try {
			response = await send();
			if (response.status >= 500) response = await send();
		} catch {
			response = await send();
		}
		const text = await response.text();
		if (!response.ok) {
			throw new GitlabHttpError(response.status, `GitLab GET ${path} 失败:HTTP ${response.status} ${text.slice(0, 200)}`);
		}
		return text;
	}

	const projectPath = (project: string) => `/projects/${encodeURIComponent(project)}`;

	return {
		async getMergeRequest(project, iid) {
			return toMergeRequest(await request("GET", `${projectPath(project)}/merge_requests/${iid}`));
		},
		async listMergeRequests(project, query) {
			const params = new URLSearchParams({
				state: query.state,
				target_branch: query.targetBranch,
				per_page: "100",
				order_by: "updated_at",
			});
			if (query.labels) params.set("labels", query.labels);
			const data = await request("GET", `${projectPath(project)}/merge_requests?${params}`);
			return asArray(data, "merge_requests").map(toMergeRequest);
		},
		async updateMergeRequest(project, iid, update) {
			const body: Record<string, string> = {};
			if (update.description !== undefined) body.description = update.description;
			if (update.addLabels?.length) body.add_labels = update.addLabels.join(",");
			if (update.removeLabels?.length) body.remove_labels = update.removeLabels.join(",");
			if (Object.keys(body).length === 0) return;
			await request("PUT", `${projectPath(project)}/merge_requests/${iid}`, body);
		},
		async mergeMergeRequest(project, iid, sha) {
			const merged = toMergeRequest(await request("PUT", `${projectPath(project)}/merge_requests/${iid}/merge`, { sha }));
			if (!merged.mergeCommitSha) throw new Error(`MR !${iid} 合并响应缺少 merge_commit_sha`);
			return merged.mergeCommitSha;
		},
		async listPipelines(project, ref) {
			const params = new URLSearchParams({ ref, order_by: "id", sort: "desc", per_page: "50" });
			const data = await request("GET", `${projectPath(project)}/pipelines?${params}`);
			const pipelines: Pipeline[] = [];
			for (const item of asArray(data, "pipelines")) {
				const record = asRecord(item, "pipeline");
				// GitLab GET /pipelines?ref=<branch> 会附带源分支为该分支的 MR 流水线(ref 为 refs/merge-requests/<iid>/head,source 为 merge_request_event);
				// 不在查询参数里写死 source=push,避免漏掉 web/api/schedule 等合法分支流水线,改在结果侧按 ref 与 source 过滤
				if (record.ref !== undefined && record.ref !== ref) continue;
				if (typeof record.source === "string" && NON_BRANCH_PIPELINE_SOURCES.has(record.source)) continue;
				pipelines.push({
					id: asNumber(record.id, "pipeline.id"),
					sha: asString(record.sha, "pipeline.sha"),
					status: asString(record.status, "pipeline.status"),
				});
			}
			return pipelines;
		},
		async getDownstreamPipelineId(project, pipelineId) {
			const data = await request("GET", `${projectPath(project)}/pipelines/${pipelineId}/bridges`);
			for (const item of asArray(data, "bridges")) {
				const downstream = asRecord(item, "bridge").downstream_pipeline;
				if (typeof downstream === "object" && downstream !== null) {
					const id = (downstream as Record<string, unknown>).id;
					if (typeof id === "number") return id;
				}
			}
			return undefined;
		},
		async listPipelineJobs(project, pipelineId) {
			const data = await request("GET", `${projectPath(project)}/pipelines/${pipelineId}/jobs?per_page=100`);
			return asArray(data, "jobs").map(toJob);
		},
		async playJob(project, jobId) {
			return toJob(await request("POST", `${projectPath(project)}/jobs/${jobId}/play`));
		},
		async retryJob(project, jobId) {
			return toJob(await request("POST", `${projectPath(project)}/jobs/${jobId}/retry`));
		},
		async getJobTrace(project, jobId, maxChars = 65_536) {
			const text = await requestText(`${projectPath(project)}/jobs/${jobId}/trace`);
			return text.length > maxChars ? text.slice(-maxChars) : text;
		},
		async ensureLabel(project, name, color) {
			try {
				await request("POST", `${projectPath(project)}/labels`, { name, color });
			} catch (error) {
				// 409 表示标签已存在,正是期望状态
				if (error instanceof GitlabHttpError && error.status === 409) return;
				throw error;
			}
		},
		async addIssueLabels(project, iid, labels) {
			await request("PUT", `${projectPath(project)}/issues/${iid}`, { add_labels: labels.join(",") });
		},
		async createMergeRequestNote(project, iid, body) {
			await request("POST", `${projectPath(project)}/merge_requests/${iid}/notes`, { body });
		},
	};
}

function toMergeRequest(value: unknown): MergeRequest {
	const record = asRecord(value, "merge_request");
	const author = asRecord(record.author, "merge_request.author");
	const state = asString(record.state, "merge_request.state");
	if (state !== "opened" && state !== "closed" && state !== "merged" && state !== "locked") {
		throw new Error(`MR state 未知:${state}`);
	}
	return {
		iid: asNumber(record.iid, "merge_request.iid"),
		title: asString(record.title, "merge_request.title"),
		description: typeof record.description === "string" ? record.description : "",
		authorId: asNumber(author.id, "merge_request.author.id"),
		authorName: typeof author.name === "string" ? author.name : String(author.id),
		sourceBranch: asString(record.source_branch, "merge_request.source_branch"),
		targetBranch: asString(record.target_branch, "merge_request.target_branch"),
		sha: asString(record.sha, "merge_request.sha"),
		state,
		draft: record.draft === true,
		detailedMergeStatus: typeof record.detailed_merge_status === "string" ? record.detailed_merge_status : "unknown",
		labels: Array.isArray(record.labels) ? record.labels.filter((label) => typeof label === "string") : [],
		webUrl: asString(record.web_url, "merge_request.web_url"),
		mergeCommitSha: typeof record.merge_commit_sha === "string" ? record.merge_commit_sha : undefined,
	};
}

function toJob(value: unknown): Job {
	const record = asRecord(value, "job");
	return {
		id: asNumber(record.id, "job.id"),
		name: asString(record.name, "job.name"),
		stage: asString(record.stage, "job.stage"),
		status: asString(record.status, "job.status"),
	};
}

function asRecord(value: unknown, field: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error(`GitLab 响应 ${field} 不是对象`);
	}
	return value as Record<string, unknown>;
}

function asArray(value: unknown, field: string): unknown[] {
	if (!Array.isArray(value)) throw new Error(`GitLab 响应 ${field} 不是数组`);
	return value;
}

function asString(value: unknown, field: string): string {
	if (typeof value !== "string") throw new Error(`GitLab 响应 ${field} 不是字符串`);
	return value;
}

function asNumber(value: unknown, field: string): number {
	if (typeof value !== "number") throw new Error(`GitLab 响应 ${field} 不是数字`);
	return value;
}
