/**
 * 会话快照的文件存储
 *
 * 共享运行时(@flower-ai/agent-runtime)每次提交都整份保存会话快照。这里一个会话一个文件
 * `<目录>/<sessionId>.json`,内容为 `{ meta, snapshot }`:meta 是本服务登记的仓库、MR、阶段,
 * 供运行状态网页按 MR 归组。写入先写临时文件再 rename,进程中途退出也不会留下半个文件。
 * 文件里有 agent 看到的完整上下文(MR 描述、查询结果),只放主容器状态目录,网页只展示打码摘要。
 */

import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SessionScope, SessionSnapshot, SessionStore, StoredSessionSnapshot } from "@flower-ai/agent-runtime";

/** 本服务给每次阶段运行登记的会话信息 */
export interface SessionMeta {
	sessionId: string;
	project: string;
	iid: number;
	/** 阶段:analyze / pre-merge / pre-deploy / observe / retro */
	stage: string;
	/** 开始时刻,ISO 时间 */
	startedAt: string;
}

/** 落盘的文件内容 */
interface SessionFile {
	meta: SessionMeta;
	snapshot: StoredSessionSnapshot;
}

/** 会话 ID 只允许字母、数字和 `-._`,防止拼出目录外的路径 */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** sessionIdOf 生成的格式:仓库短哈希、iid、阶段、北京时间、随机后缀 */
const SESSION_NAME = /^([0-9a-f]{8})-(\d+)-([a-z-]+)-(\d{14})-[0-9a-f]{4}$/;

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

	/**
	 * @param directory 存放会话文件的目录(主容器状态目录下)
	 */
	constructor(private readonly directory: string) {}

	/**
	 * 登记一次阶段运行的会话信息;第一次保存快照时一起落盘
	 *
	 * @param meta 会话信息
	 * @throws 会话 ID 不合法时抛错
	 */
	begin(meta: SessionMeta): void {
		this.assertId(meta.sessionId);
		this.pending.set(meta.sessionId, meta);
	}

	async load(scope: SessionScope): Promise<StoredSessionSnapshot | undefined> {
		return (await this.read(scope.sessionId))?.snapshot;
	}

	async save(scope: SessionScope, snapshot: SessionSnapshot): Promise<void> {
		const { sessionId } = scope;
		this.assertId(sessionId);
		const meta = this.pending.get(sessionId) ?? (await this.read(sessionId))?.meta;
		if (!meta) throw new Error(`会话 ${sessionId} 未登记`);
		await mkdir(this.directory, { recursive: true });
		const target = this.path(sessionId);
		const temporary = `${target}.${process.pid}.tmp`;
		await writeFile(temporary, JSON.stringify({ meta, snapshot } satisfies SessionFile), { mode: 0o600 });
		await rename(temporary, target);
		this.pending.delete(sessionId);
	}

	/**
	 * 读取一个会话的信息和快照
	 *
	 * @param sessionId 会话 ID
	 * @returns 不存在或 ID 不合法时返回 undefined
	 */
	async read(sessionId: string): Promise<SessionFile | undefined> {
		if (!SESSION_ID.test(sessionId)) return undefined;
		try {
			return JSON.parse(await readFile(this.path(sessionId), "utf8")) as SessionFile;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}
	}

	/**
	 * 列出会话,按开始时间倒序
	 *
	 * 先按文件名(会话 ID)筛选、排序,只解析要返回的那一页;不符合 sessionIdOf 格式的文件跳过。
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
		const candidates = names
			.map((name) => (name.endsWith(".json") ? SESSION_NAME.exec(name.slice(0, -".json".length)) : null))
			.filter((match): match is RegExpExecArray => match !== null)
			.filter((match) => hash === undefined || match[1] === hash)
			.filter((match) => filter.iid === undefined || Number(match[2]) === filter.iid)
			.filter((match) => filter.stage === undefined || match[3] === filter.stage)
			.sort((a, b) => (b[4] as string).localeCompare(a[4] as string))
			.slice(offset, offset + limit);
		const files: SessionFile[] = [];
		for (const match of candidates) {
			const file = await this.read(match[0]).catch(() => undefined);
			if (file) files.push(file);
		}
		return files;
	}

	/**
	 * 列出全部会话 ID,按开始时间倒序;不解析文件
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
	 * 删除超过保留期的会话文件(按修改时间),顺带清掉中断留下的临时文件
	 *
	 * @param maxAgeMs 保留时长
	 * @param now 当前时间(毫秒)
	 * @returns 删除的文件数
	 */
	async prune(maxAgeMs: number, now = Date.now()): Promise<number> {
		const names = await readdir(this.directory).catch(() => [] as string[]);
		let removed = 0;
		for (const name of names) {
			if (!name.endsWith(".json") && !name.endsWith(".tmp")) continue;
			const path = join(this.directory, name);
			const info = await stat(path).catch(() => undefined);
			if (!info || now - info.mtimeMs <= maxAgeMs) continue;
			await rm(path, { force: true });
			removed++;
		}
		return removed;
	}

	private path(sessionId: string): string {
		return join(this.directory, `${sessionId}.json`);
	}

	private assertId(sessionId: string): void {
		if (!SESSION_ID.test(sessionId)) throw new Error(`会话 ID 不合法:${sessionId}`);
	}
}
