/**
 * 上线单快照的文件存储
 *
 * 概览只列打开的和上线中的 MR,上完线、被驳回的单不再出现。运行状态网页的历史与空闲页要在 30 天内
 * 仍能看到它们的标题、作者、最终状态和各时刻,所以面板每次写回都按 MR 存一份快照:
 * `<目录>/<仓库短哈希>-<iid>.json`,内容为 `{ project, updatedAt, release }`。写入先写临时文件再 rename。
 */

import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ReleaseOverview } from "./orchestrator.js";
import { projectHash } from "./session-store.js";

/** 一份上线单快照 */
export interface ArchivedRelease {
	/** 仓库路径 */
	project: string;
	/** 最后写入时间,ISO 时间 */
	updatedAt: string;
	release: ReleaseOverview;
}

/** 快照文件名:仓库短哈希加 iid */
const ARCHIVE_NAME = /^[0-9a-f]{8}-\d+\.json$/;

/**
 * 文件型上线单快照存储
 */
export class FileReleaseArchive {
	/**
	 * @param directory 存放快照的目录(主容器状态目录下)
	 */
	constructor(private readonly directory: string) {}

	/**
	 * 写入或覆盖一张 MR 的快照
	 *
	 * @param project 仓库路径
	 * @param release 概览里的上线单
	 * @param at 写入时间
	 */
	async save(project: string, release: ReleaseOverview, at = new Date()): Promise<void> {
		await mkdir(this.directory, { recursive: true });
		const target = join(this.directory, `${projectHash(project)}-${release.iid}.json`);
		const temporary = `${target}.${process.pid}.tmp`;
		const file: ArchivedRelease = { project, updatedAt: at.toISOString(), release };
		await writeFile(temporary, JSON.stringify(file), { mode: 0o600 });
		await rename(temporary, target);
	}

	/**
	 * 列出保留期内的快照,按最后写入时间倒序
	 *
	 * @param maxAgeMs 保留时长
	 * @param now 当前时间(毫秒)
	 * @returns 快照;读坏的文件跳过
	 */
	async list(maxAgeMs: number, now = Date.now()): Promise<ArchivedRelease[]> {
		const names = await readdir(this.directory).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return [] as string[];
			throw error;
		});
		const files: ArchivedRelease[] = [];
		for (const name of names.filter((item) => ARCHIVE_NAME.test(item))) {
			try {
				const file = JSON.parse(await readFile(join(this.directory, name), "utf8")) as ArchivedRelease;
				if (now - Date.parse(file.updatedAt) <= maxAgeMs) files.push(file);
			} catch {
				// 单个文件损坏不影响其它快照
			}
		}
		return files.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
	}

	/**
	 * 删除超过保留期的快照(按修改时间),顺带清掉中断留下的临时文件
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
}
