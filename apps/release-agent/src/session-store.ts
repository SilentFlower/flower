/**
 * 会话快照的文件存储
 *
 * 共享运行时(@flower-ai/agent-runtime)每次提交都整份保存会话快照。这里一个主会话一个文件
 * `<目录>/<sessionId>.json`,内容为 `{ meta, snapshot }`:meta 是本服务登记的仓库、MR、阶段与每次请求信息,
 * 供运行状态网页按 MR 归组与按阶段切片。子代理会话(scope.parent 存在)落盘在
 * `<目录>/subagents/<childId>.json`,写入先写临时文件再 rename,进程中途退出也不会留下半个文件。
 * 文件里有 agent 看到的完整上下文(MR 描述、查询结果),只放主容器状态目录,网页只展示打码摘要。
 */

import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
	SessionScope,
	SessionSnapshot,
	SessionStore,
	StoredSessionSnapshot,
	SubagentLink,
} from "@flower-ai/agent-runtime";

/** 主会话中单次请求的归属信息(区分自动阶段与人类对话纠偏) */
export interface RequestMeta {
	/** 阶段:analyze / pre-merge / pre-deploy / observe / retro / chat */
	stage: string;
	/** 触发来源 */
	trigger?: "stage" | "gitlab_note" | "dingtalk_bot";
	/** 经系统核验的发言人姓名(仅人类对话请求有) */
	actor?: string;
	/** 经系统核验的发言人角色 */
	role?: "approver" | "author" | "confirmer" | "member";
	/** 请求开始时刻,ISO 时间 */
	startedAt: string;
}

/** 本服务给主会话登记的会话信息 */
export interface SessionMeta {
	sessionId: string;
	project: string;
	iid: number;
	/** 阶段:单 MR 主协调持久会话为 release,多 MR 合批独立会话为 batch,历史单阶段会话为 analyze / pre-merge / pre-deploy / observe / retro */
	stage: string;
	/** 最近一次请求的阶段 */
	latestStage?: string;
	/** 合批 ID(仅多 MR 独立 batch 会话写入,用于按 (project, batchId, batchIids) 精确恢复) */
	batchId?: string;
	/** 合批时参与本会话的 MR 编号 */
	batchIids?: number[];
	/** 请求 ID → 本次请求归属(阶段、触发来源与核验操作者) */
	requests?: Record<string, RequestMeta>;
	/** 开始时刻,ISO 时间 */
	startedAt: string;
}

/** 落盘的主会话文件内容 */
export interface SessionFile {
	meta: SessionMeta;
	snapshot: StoredSessionSnapshot;
}

/** 子代理会话的元信息 */
export interface SubagentSessionMeta {
	sessionId: string;
	parent: SubagentLink;
	project: string;
	iid: number;
	role: string;
	startedAt: string;
}

/** 落盘的子代理会话文件内容 */
export interface SubagentSessionFile {
	meta: SubagentSessionMeta;
	snapshot: StoredSessionSnapshot;
}

/** 会话 ID 只允许字母、数字和 `-._`,防止拼出目录外的路径 */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** sessionIdOf 生成的格式:仓库短哈希、iid、阶段、北京时间、随机后缀 */
const SESSION_NAME = /^([0-9a-f]{8})-(\d+)-([a-z-]+)-(\d{14})-[0-9a-f]{4}$/;
/** 子会话存放子目录名 */
const SUBAGENTS_DIR = "subagents";

/**
 * 生成会话 ID:`<仓库短哈希>-<iid>-<阶段>-<北京时间 yyyyMMddHHmmss>-<4 位随机>`
 *
 * 文件名即会话 ID,列会话时按文件名就能筛出某张 MR、按时间排序,不用逐个解析文件。
 *
 * @param project 仓库路径
 * @param iid MR 号
 * @param stage 阶段
 * @param at 开始时间
 * @returns 会话 ID
 */
export function sessionIdOf(project: string, iid: number, stage: string, at: Date): string {
	const stamp = new Date(at.getTime() + 8 * 3_600_000).toISOString().replace(/\D/g, "").slice(0, 14);
	return `${projectHash(project)}-${iid}-${stage}-${stamp}-${randomBytes(2).toString("hex")}`;
}

/** 仓库路径的短哈希 */
export function projectHash(project: string): string {
	return createHash("sha1").update(project).digest("hex").slice(0, 8);
}

/**
 * 文件型会话存储
 */
export class FileSessionStore implements SessionStore {
	/** 已登记、还没写过文件的会话信息 */
	private readonly pending = new Map<string, SessionMeta>();
	/** 尚未随快照落盘的请求元信息:sessionId → (requestId → RequestMeta) */
	private readonly pendingRequests = new Map<string, Map<string, RequestMeta>>();
	/** 尚未随快照落盘的合批元信息:sessionId → { batchId, batchIids } */
	private readonly pendingBatch = new Map<string, { batchId?: string; batchIids?: number[] }>();

	/**
	 * @param directory 存放会话文件的目录(主容器状态目录下)
	 */
	constructor(private readonly directory: string) {}

	/**
	 * 登记一次会话信息;第一次保存快照时一起落盘
	 *
	 * @param meta 会话信息
	 * @throws 会话 ID 不合法时抛错
	 */
	begin(meta: SessionMeta): void {
		this.assertId(meta.sessionId);
		this.pending.set(meta.sessionId, meta);
	}

	/**
	 * 为持久主会话登记一条请求的阶段与来源信息;随下一次快照提交落盘
	 *
	 * @param sessionId 主会话 ID
	 * @param requestId 运行时分配的请求 ID
	 * @param requestMeta 本次请求的阶段、触发来源与操作者信息
	 * @param batch 可选的合批信息(兼容直接传 MR 列表或 `{ batchId, batchIids }`)
	 */
	recordRequest(
		sessionId: string,
		requestId: string,
		requestMeta: RequestMeta,
		batch?: number[] | { batchId?: string; batchIids?: number[] },
	): void {
		this.assertId(sessionId);
		let map = this.pendingRequests.get(sessionId);
		if (!map) {
			map = new Map();
			this.pendingRequests.set(sessionId, map);
		}
		map.set(requestId, requestMeta);
		const normalized = Array.isArray(batch) ? { batchIids: batch } : batch;
		const batchIids = normalized?.batchIids && normalized.batchIids.length > 0 ? [...normalized.batchIids] : undefined;
		const batchId = normalized?.batchId;
		if (batchId || batchIids) {
			const prev = this.pendingBatch.get(sessionId);
			this.pendingBatch.set(sessionId, {
				...((batchId ?? prev?.batchId) ? { batchId: batchId ?? prev?.batchId } : {}),
				...((batchIids ?? prev?.batchIids) ? { batchIids: batchIids ?? prev?.batchIids } : {}),
			});
		}
	}

	async load(scope: SessionScope): Promise<StoredSessionSnapshot | undefined> {
		if (scope.parent) {
			return (await this.readSubagentFile(scope.sessionId))?.snapshot;
		}
		return (await this.read(scope.sessionId))?.snapshot;
	}

	async save(scope: SessionScope, snapshot: SessionSnapshot): Promise<void> {
		if (scope.parent) {
			await this.saveSubagent(scope.sessionId, scope.parent, snapshot);
			return;
		}
		const { sessionId } = scope;
		this.assertId(sessionId);
		const existing = this.pending.get(sessionId) ?? (await this.read(sessionId))?.meta;
		if (!existing) throw new Error(`会话 ${sessionId} 未登记`);
		const meta = this.mergePendingMeta(sessionId, existing);
		await mkdir(this.directory, { recursive: true });
		const target = this.path(sessionId);
		const temporary = `${target}.${process.pid}.tmp`;
		await writeFile(temporary, JSON.stringify({ meta, snapshot } satisfies SessionFile), { mode: 0o600 });
		await rename(temporary, target);
		this.pending.delete(sessionId);
		this.pendingRequests.delete(sessionId);
		this.pendingBatch.delete(sessionId);
	}

	/**
	 * 读取一个主会话的信息和快照
	 *
	 * @param sessionId 会话 ID
	 * @returns 不存在或 ID 不合法时返回 undefined
	 */
	async read(sessionId: string): Promise<SessionFile | undefined> {
		if (!SESSION_ID.test(sessionId)) return undefined;
		try {
			const file = JSON.parse(await readFile(this.path(sessionId), "utf8")) as SessionFile;
			return { ...file, meta: this.mergePendingMeta(sessionId, file.meta) };
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}
	}

	/**
	 * 按父会话校验归属后读取一个子代理会话的信息和快照
	 *
	 * 必须同时核对 parentSessionId 与子会话记录里的 parent.sessionId,防止猜测 childId 跨会话串读。
	 *
	 * @param parentSessionId 父会话 ID
	 * @param childId 子会话 ID
	 * @returns 归属匹配时返回子会话文件,否则返回 undefined
	 */
	async readSubagent(parentSessionId: string, childId: string): Promise<SubagentSessionFile | undefined> {
		if (!SESSION_ID.test(parentSessionId) || !SESSION_ID.test(childId)) return undefined;
		const file = await this.readSubagentFile(childId);
		if (!file || file.meta.parent.sessionId !== parentSessionId) return undefined;
		return file;
	}

	/**
	 * 读取主会话文件的修改时间(毫秒),供状态页判断持久会话是否更新
	 *
	 * @param sessionId 会话 ID
	 * @returns 文件 mtimeMs;不存在或 ID 不合法时返回 undefined
	 */
	async stat(sessionId: string): Promise<number | undefined> {
		if (!SESSION_ID.test(sessionId)) return undefined;
		const info = await stat(this.path(sessionId)).catch(() => undefined);
		return info?.mtimeMs;
	}

	/**
	 * 按完整 `(project, batchId, batchIids)` 三元组查找已落盘的独立合批会话
	 *
	 * 只扫描同仓库的 `*-batch-*.json` 文件并按开始时间倒序核对完整元数据,避免短哈希碰撞或成员变更误复用旧会话。
	 *
	 * @param project 仓库路径
	 * @param batchId 合批 ID
	 * @param batchIids 合批成员 MR 列表(需顺序一致)
	 * @returns 精确匹配的合批会话文件;不存在时返回 undefined
	 */
	async findBatchSession(project: string, batchId: string, batchIids: number[]): Promise<SessionFile | undefined> {
		if (!batchId || batchIids.length < 2) return undefined;
		const names = await readdir(this.directory).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return [] as string[];
			throw error;
		});
		const hash = projectHash(project);
		const candidates = names
			.map((name) => (name.endsWith(".json") ? SESSION_NAME.exec(name.slice(0, -".json".length)) : null))
			.filter((match): match is RegExpExecArray => match !== null)
			.filter((match) => match[1] === hash && match[3] === "batch")
			.sort((a, b) => (b[4] as string).localeCompare(a[4] as string));
		for (const match of candidates) {
			const file = await this.read(match[0]).catch(() => undefined);
			if (
				file &&
				file.meta.project === project &&
				file.meta.stage === "batch" &&
				file.meta.batchId === batchId &&
				sameNumberList(file.meta.batchIids, batchIids)
			) {
				return file;
			}
		}
		return undefined;
	}

	/**
	 * 列出会话,按开始时间倒序
	 *
	 * 先按文件名(会话 ID)筛选、排序,只解析需要返回的文件;不符合 sessionIdOf 格式的文件跳过。
	 * 当按 `iid` 筛选时,同时纳入包含该 MR 的独立合批会话(`stage === "batch"` 且 `batchIids` 命中),
	 * 不跨 MR 返回其它 MR 的个人 `release` 会话。
	 * 当按 `stage` 筛选时,持久主会话(`release`)与合批会话(`batch`)会按其经历过的请求阶段匹配。
	 *
	 * @param filter 只看某个仓库、某张 MR(要同时给仓库)或某个阶段
	 * @param limit 最多返回条数
	 * @param offset 跳过前多少条(分页翻看历史)
	 * @returns 会话信息与快照
	 */
	async list(
		filter: { project?: string; iid?: number; stage?: string } = {},
		limit = 50,
		offset = 0,
	): Promise<SessionFile[]> {
		const names = await readdir(this.directory).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return [] as string[];
			throw error;
		});
		const hash = filter.project === undefined ? undefined : projectHash(filter.project);
		const baseMatches = names
			.map((name) => (name.endsWith(".json") ? SESSION_NAME.exec(name.slice(0, -".json".length)) : null))
			.filter((match): match is RegExpExecArray => match !== null)
			.filter((match) => hash === undefined || match[1] === hash)
			.filter((match) => filter.iid === undefined || Number(match[2]) === filter.iid || match[3] === "batch")
			.sort((a, b) => (b[4] as string).localeCompare(a[4] as string));

		if (filter.stage === undefined && filter.iid === undefined && filter.project === undefined) {
			const files: SessionFile[] = [];
			for (const match of baseMatches.slice(offset, offset + limit)) {
				const file = await this.read(match[0]).catch(() => undefined);
				if (file) files.push(file);
			}
			return files;
		}

		const files: SessionFile[] = [];
		let matched = 0;
		for (const match of baseMatches) {
			const fileStage = match[3] as string;
			// 历史单阶段文件直接按文件名阶段排除,只有阶段命中或持久会话(release / batch)才读文件核对 requests
			if (filter.stage !== undefined && fileStage !== filter.stage && fileStage !== "release" && fileStage !== "batch") {
				continue;
			}
			const file = await this.read(match[0]).catch(() => undefined);
			if (!file) continue;
			if (filter.project !== undefined && file.meta.project !== filter.project) continue;
			if (
				filter.iid !== undefined &&
				file.meta.iid !== filter.iid &&
				!(file.meta.stage === "batch" && (file.meta.batchIids?.includes(filter.iid) ?? false))
			) {
				continue;
			}
			if (filter.stage !== undefined && !matchesStage(file.meta, filter.stage)) continue;
			if (matched >= offset) files.push(file);
			matched++;
			if (files.length >= limit) break;
		}
		return files;
	}

	/**
	 * 列出全部主会话 ID,按开始时间倒序;不解析文件
	 *
	 * @returns 符合 sessionIdOf 格式的会话 ID
	 */
	async ids(): Promise<string[]> {
		const names = await readdir(this.directory).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return [] as string[];
			throw error;
		});
		return names
			.map((name) => (name.endsWith(".json") ? SESSION_NAME.exec(name.slice(0, -".json".length)) : null))
			.filter((match): match is RegExpExecArray => match !== null)
			.sort((a, b) => (b[4] as string).localeCompare(a[4] as string))
			.map((match) => match[0]);
	}

	/**
	 * 删除超过保留期的会话文件与子代理会话文件(按修改时间),顺带清掉中断留下的临时文件
	 *
	 * @param maxAgeMs 保留时长
	 * @param now 当前时间(毫秒)
	 * @returns 删除的文件数
	 */
	async prune(maxAgeMs: number, now = Date.now()): Promise<number> {
		let removed = 0;
		for (const dir of [this.directory, join(this.directory, SUBAGENTS_DIR)]) {
			const names = await readdir(dir).catch(() => [] as string[]);
			for (const name of names) {
				if (!name.endsWith(".json") && !name.endsWith(".tmp")) continue;
				const path = join(dir, name);
				const info = await stat(path).catch(() => undefined);
				if (!info || now - info.mtimeMs <= maxAgeMs) continue;
				await rm(path, { force: true });
				removed++;
			}
		}
		return removed;
	}

	/** 保存子代理会话快照;首次保存时自动从父会话继承项目与 MR 编号 */
	private async saveSubagent(childId: string, parent: SubagentLink, snapshot: SessionSnapshot): Promise<void> {
		this.assertId(childId);
		this.assertId(parent.sessionId);
		const existing = (await this.readSubagentFile(childId))?.meta;
		let meta = existing;
		if (!meta) {
			const parentMeta = this.pending.get(parent.sessionId) ?? (await this.read(parent.sessionId))?.meta;
			meta = {
				sessionId: childId,
				parent,
				project: parentMeta?.project ?? snapshot.workspaceId,
				iid: parentMeta?.iid ?? 0,
				role: parent.role,
				startedAt: new Date(snapshot.requests[0]?.startedAt ?? Date.now()).toISOString(),
			};
		}
		const dir = join(this.directory, SUBAGENTS_DIR);
		await mkdir(dir, { recursive: true });
		const target = this.subagentPath(childId);
		const temporary = `${target}.${process.pid}.tmp`;
		await writeFile(temporary, JSON.stringify({ meta, snapshot } satisfies SubagentSessionFile), { mode: 0o600 });
		await rename(temporary, target);
	}

	private async readSubagentFile(childId: string): Promise<SubagentSessionFile | undefined> {
		if (!SESSION_ID.test(childId)) return undefined;
		try {
			return JSON.parse(await readFile(this.subagentPath(childId), "utf8")) as SubagentSessionFile;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}
	}

	private mergePendingMeta(sessionId: string, base: SessionMeta): SessionMeta {
		const pendingReq = this.pendingRequests.get(sessionId);
		const pendingBatch = this.pendingBatch.get(sessionId);
		if (!pendingReq?.size && !pendingBatch) return base;
		const requests: Record<string, RequestMeta> = { ...base.requests };
		let latestStage = base.latestStage;
		if (pendingReq) {
			for (const [id, item] of pendingReq) {
				requests[id] = item;
				latestStage = item.stage;
			}
		}
		return {
			...base,
			...(latestStage ? { latestStage } : {}),
			...(pendingBatch?.batchId ? { batchId: pendingBatch.batchId } : {}),
			...(pendingBatch?.batchIids ? { batchIids: pendingBatch.batchIids } : {}),
			...(Object.keys(requests).length > 0 ? { requests } : {}),
		};
	}

	private path(sessionId: string): string {
		return join(this.directory, `${sessionId}.json`);
	}

	private subagentPath(childId: string): string {
		return join(this.directory, SUBAGENTS_DIR, `${childId}.json`);
	}

	private assertId(sessionId: string): void {
		if (!SESSION_ID.test(sessionId)) throw new Error(`会话 ID 不合法:${sessionId}`);
	}
}

/** 判断两个数字列表是否长度与顺序完全一致 */
function sameNumberList(a: readonly number[] | undefined, b: readonly number[]): boolean {
	if (!a || a.length !== b.length) return false;
	return a.every((value, index) => value === b[index]);
}

/** 判断主会话元信息是否命中指定阶段 */
function matchesStage(meta: SessionMeta, stage: string): boolean {
	if (meta.stage === stage || meta.latestStage === stage) return true;
	return Object.values(meta.requests ?? {}).some((entry) => entry.stage === stage);
}
