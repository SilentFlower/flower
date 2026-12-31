import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { migrateWriteMode, permissionModes } from "./permissions.mjs";
import { currentRoots } from "./rename-migration.mjs";
import { placeholderTitle } from "./session-title.mjs";
import { readJson, writeJson } from "./storage.mjs";
import { recordId } from "./workspace.mjs";

const idPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/;
const writeModes = new Set(permissionModes);
const intentDirectory = (directory) => join(directory, ".first-send");

function markerPath(directory, id) {
	if (typeof id !== "string" || !idPattern.test(id)) throw new Error("草稿标识无效。");
	return join(intentDirectory(directory), `${id}.json`);
}

async function directoryInfo(path) {
	const info = await lstat(path).catch((error) => {
		if (error.code !== "ENOENT") throw error;
	});
	if (info && !info.isDirectory()) throw new Error("本机草稿目录位置已变化。");
	return info;
}

/** 登记临时附件归属或首发意图，供两次原子写入之间的恢复使用。
 * @param {string} directory 本机会话目录
 * @param {object} owner 草稿的本机归属
 * @returns {Promise<void>} 只落盘目录、权限、所属伙伴与直接对话的附加目录
 */
export async function saveFirstIntent(directory, { id, workspace, writeMode, partner, folders }) {
	await directoryInfo(directory);
	await directoryInfo(intentDirectory(directory));
	await writeJson(markerPath(directory, id), {
		id,
		workspace,
		writeMode,
		...(partner && { partner }),
		// 直接对话的附加目录记在会话上，恢复时要一起带回来。
		...(folders && { folders }),
	});
}

/** 从实际落盘快照核对首条请求是否已被运行时接受。
 * @param {string} directory 本机会话目录
 * @param {object} owner 草稿的本机归属
 * @returns {Promise<object | undefined>} 已接受的第一条请求
 */
export async function acceptedFirst(directory, { id, workspace }) {
	if (!idPattern.test(id)) throw new Error("草稿标识无效。");
	const file = join(directory, `${id}.json`);
	const info = await lstat(file).catch((error) => {
		if (error.code !== "ENOENT") throw error;
	});
	if (!info) return;
	if (!info.isFile()) throw new Error("首发记录位置已变化。");
	const snapshot = await readJson(file);
	const first = snapshot?.requests?.[0];
	if (
		snapshot?.version !== 1 ||
		snapshot.workspaceId !== recordId(workspace) ||
		first?.workspaceId !== recordId(workspace) ||
		!idPattern.test(first.requestId) ||
		typeof first.input !== "string"
	) {
		throw new Error("首发记录与草稿不匹配。");
	}
	return first;
}

/** 清除已处理的首发意图，放弃草稿时同时回收其私有附件。
 * @param {string} directory 本机会话目录
 * @param {string} id 草稿 UUID
 * @param {boolean} discard 此草稿未首发且可归还附件副本
 * @returns {Promise<void>} 本地清理完成
 */
export async function finishFirstIntent(directory, id, discard = false) {
	const marker = markerPath(directory, id);
	if (!(await directoryInfo(directory)) || !(await directoryInfo(intentDirectory(directory)))) return;
	if (discard) {
		const assets = join(directory, "attachment-assets");
		if (await directoryInfo(assets)) await rm(join(assets, id), { recursive: true, force: true, maxRetries: 2 });
	}
	await rm(marker, { force: true });
}

/** 启动时还原已经接收的首发，回收仅登记过临时附件的草稿。
 * @param {string} directory 本机会话目录
 * @param {Set<string>} known 当前数据库已登记或待删除的 UUID
 * @returns {Promise<object[]>} 尚未进入工作台索引的会话
 */
export async function recoverFirstSessions(directory, known) {
	if (!(await directoryInfo(directory)) || !(await directoryInfo(intentDirectory(directory)))) return [];
	const recovered = [];
	for (const entry of await readdir(intentDirectory(directory), { withFileTypes: true })) {
		const id = entry.name.slice(0, -5);
		if (!entry.isFile() || !entry.name.endsWith(".json") || !idPattern.test(id)) continue;
		try {
			if (known.has(id)) {
				await finishFirstIntent(directory, id);
				continue;
			}
			const marker = currentRoots(await readJson(markerPath(directory, id)));
			// 已删除的「请求批准」读为自动编辑。
			if (marker) marker.writeMode = migrateWriteMode(marker.writeMode);
			if (
				marker?.id !== id ||
				typeof marker.workspace?.root !== "string" ||
				typeof marker.workspace.id !== "string" ||
				!writeModes.has(marker.writeMode)
			)
				continue;
			const first = await acceptedFirst(directory, marker);
			// 伙伴编号不合规时按普通会话恢复，不丢掉已被接受的首条。
			const { partner, ...owner } = marker;
			if (first)
				recovered.push({
					...owner,
					...(idPattern.test(partner) && { partner }),
					title: placeholderTitle(first.input) || "新会话",
				});
			else await finishFirstIntent(directory, id, true);
		} catch {
			// 保留暂不可读的意图与附件，下次打开时仍可恢复。
		}
	}
	return recovered;
}
