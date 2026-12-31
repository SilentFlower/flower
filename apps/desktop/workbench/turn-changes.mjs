import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { replaceContent, textFileLimit } from "./file-tools.mjs";
import { currentPath } from "./rename-migration.mjs";
import { readJson, writeJson } from "./storage.mjs";
import {
	checkRoot,
	folderTarget,
	inspectGeneratedOutputs,
	isGeneratedOutput,
	isWorkspacePath,
	joinWorkspacePath,
	undoGeneratedOutputs,
	validOutputReceipt,
	workspaceLabel,
} from "./workspace.mjs";

const uid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/;
/** 单个文件快照上限，超过的改动记为不可撤销。 */
export const snapshotLimit = 10 * 1024 * 1024;
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
// 同一请求里同一文件只有一条记录；Windows 本机路径不区分大小写。
const fileKey = (path) => digest(process.platform === "win32" && !/^\\\\wsl/i.test(path) ? path.toLowerCase() : path);

/**
 * 撤销恢复目录的根：与会话存储同在本机资料目录下（`<资料目录>/撤销恢复`），不放进工作区，
 * 免得 Git 与文件树把恢复副本当成新文件。每次撤销在其下建一个「时间-随机」子目录。
 * @param directory 本机工作台的会话存储目录（`<资料目录>/sessions`）
 * @returns 恢复目录的根
 */
export function recoveryRoot(directory) {
	return join(dirname(directory), "撤销恢复");
}

/**
 * 某个恢复路径所属的那次撤销的目录；不在恢复根下（旧记录在工作区内）时返回 undefined。
 * @param root 恢复目录的根
 * @param path 恢复副本的绝对路径
 * @returns 本次撤销的恢复目录
 */
function recoveryOf(root, path) {
	if (typeof path !== "string" || !isAbsolute(path)) return;
	// 不同盘符时 relative 返回绝对路径。
	const inner = relative(root, path);
	if (!inner || isAbsolute(inner) || inner.startsWith("..")) return;
	const [first, ...rest] = inner.split(sep);
	return rest.length ? join(root, first) : undefined;
}

/** 本次撤销的恢复目录名：本地时间加 8 位随机，按名称排序即按时间排序。@returns {string} 目录名 */
function recoveryName() {
	const now = new Date();
	const two = (value) => String(value).padStart(2, "0");
	const stamp = `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
	return `${stamp}-${randomUUID().slice(0, 8)}`;
}

function sessionLedger(directory, session) {
	if (typeof session !== "string" || !uid.test(session)) throw new Error("文件变更的会话无效。");
	return join(directory, "turn-changes", session);
}

function requestLedger(directory, session, requestId) {
	if (typeof requestId !== "string" || !uid.test(requestId)) throw new Error("文件变更的请求无效。");
	return join(sessionLedger(directory, session), requestId);
}

async function ledgerEntries(path) {
	try {
		return await readdir(path, { withFileTypes: true });
	} catch (error) {
		if (error.code === "ENOENT") return [];
		throw error;
	}
}

/**
 * 记录是不是这条对话写的：写入时的工作区就是现在的，或者是它移过来之前的那个文件夹。
 * @param {{workspaceId: string}} record 账本记录 @param {object} workspace 会话的工作区 @returns {boolean} 是否
 */
const recordedIn = (record, workspace) =>
	record.workspaceId === workspace.id || (workspace.from !== undefined && record.workspaceId === workspace.from.id);

async function recordedGroups(directory, workspace, session, requestId) {
	const folder = requestLedger(directory, session, requestId);
	const entries = await ledgerEntries(folder);
	const groups = [];
	for (const entry of entries) {
		if (!entry.isFile() || !entry.name.endsWith(".json") || !uid.test(entry.name.slice(0, -5))) continue;
		const path = join(folder, entry.name);
		const record = await readJson(path);
		if (!record) continue;
		if (
			!recordedIn(record, workspace) ||
			!validOutputReceipt(record.receipt) ||
			entry.name !== `${record.receipt.directory.slice("Flower-分析-".length)}.json`
		) {
			throw new Error("文件变更记录与当前工作区不符。");
		}
		groups.push({ path, record });
	}
	return groups;
}

/** 从实际工具回执提取产物路径，兼容无撤销证明的旧记录。
 * @param record 共享运行时返回的真实请求记录
 * @returns 本轮由写入工具报告的固定格式产物
 */
export function turnArtifacts(record) {
	const paths = new Set();
	for (const result of record.toolResults ?? []) {
		if (result.isError || !["analyze_excel", "write_report"].includes(result.toolName)) continue;
		for (const message of result.text ?? []) {
			try {
				const { artifacts } = JSON.parse(message);
				if (Array.isArray(artifacts)) for (const path of artifacts) if (isGeneratedOutput(path)) paths.add(path);
			} catch {}
		}
	}
	return [...paths];
}

/** 将工具独占创建的真实产物组绑定到单条请求。
 * @param directory 本机工作台的会话存储目录
 * @param workspace 运行时绑定的授权工作区
 * @param session 所属会话 ID
 * @param requestId 所属请求 ID
 * @param receipt 工作区写入回执
 * @returns 账本落盘完成的 Promise
 */
export async function recordTurnChanges(directory, workspace, session, requestId, receipt) {
	if (!validOutputReceipt(receipt)) throw new Error("无法验证本轮写入结果。");
	await checkRoot(workspace);
	const folder = requestLedger(directory, session, requestId);
	const key = receipt.directory.slice("Flower-分析-".length);
	// 每个工具独占一个产物目录，独立落盘，避免同一请求多个工具互相覆盖回执。
	await writeJson(join(folder, `${key}.json`), { workspaceId: workspace.id, receipt });
}

/** 列出某会话有实际写入账本的请求，供历史按需显示变更卡。
 * @param directory 本机工作台的会话存储目录
 * @param session 所属会话 ID
 * @returns 有写入账本的请求 ID 集合
 */
export async function recordedTurnChangeIds(directory, session) {
	const entries = await ledgerEntries(sessionLedger(directory, session));
	return new Set(entries.filter((entry) => entry.isDirectory() && uid.test(entry.name)).map(({ name }) => name));
}

/**
 * 编辑或写入工具改动文件前登记：同一请求第一次改这个文件时保存原内容快照，之后只更新改动后的摘要。
 * @param directory 本机工作台的会话存储目录
 * @param workspace 运行时绑定的授权工作区
 * @param session 所属会话 ID
 * @param requestId 所属请求 ID
 * @param change 目标绝对路径 path、展示路径 file 与原内容 before（新文件为空）
 * @returns 供 finishFileChange 与 discardFileChange 使用的登记项
 */
export async function beginFileChange(directory, workspace, session, requestId, { path, file, before }) {
	if (typeof path !== "string" || !isAbsolute(path) || typeof file !== "string") throw new Error("文件变更的路径无效。");
	const folder = requestLedger(directory, session, requestId);
	const key = fileKey(path);
	const recordPath = join(folder, "files", `${key}.json`);
	const saved = await readJson(recordPath);
	if (saved) {
		if (saved.workspaceId !== workspace.id || fileKey(saved.path) !== key)
			throw new Error("文件变更记录与当前工作区不符。");
		return { recordPath, record: saved, created: false };
	}
	const record = { kind: before ? "edit" : "create", workspaceId: workspace.id, path, file, createdAt: Date.now() };
	let snapshot;
	if (before && before.length <= snapshotLimit) {
		snapshot = join(folder, "snapshots", `${key}.bin`);
		await mkdir(dirname(snapshot), { recursive: true, mode: 0o700 });
		// 快照先于写入落盘，写入后崩溃也能恢复原内容。
		await writeFile(snapshot, before, { mode: 0o600, flush: true });
		record.before = { snapshot: `${key}.bin`, sha256: digest(before), size: before.length };
	} else if (before) record.before = { size: before.length };
	record.undoable = !before || Boolean(snapshot);
	await writeJson(recordPath, record);
	return { recordPath, record, created: true, snapshot };
}

/**
 * 写入成功后记录改动后的内容摘要，撤销时据此判断文件是否又被改过。
 * @param entry beginFileChange 的登记项
 * @param after 写入的内容
 * @returns 落盘完成的 Promise
 */
export async function finishFileChange(entry, after) {
	entry.record = { ...entry.record, after: { sha256: digest(after), size: after.length } };
	await writeJson(entry.recordPath, entry.record);
}

/**
 * 写入失败时撤回本次新建的登记，已有记录保持不变（原子替换失败时文件仍是上次的内容）。
 * @param entry beginFileChange 的登记项
 * @returns 清理完成的 Promise
 */
export async function discardFileChange(entry) {
	if (!entry.created) return;
	await rm(entry.recordPath, { force: true });
	if (entry.snapshot) await rm(entry.snapshot, { force: true });
}

async function fileRecords(folder, workspace) {
	const records = [];
	for (const entry of await ledgerEntries(join(folder, "files"))) {
		if (!entry.isFile() || !/^[a-f\d]{64}\.json$/.test(entry.name)) continue;
		const path = join(folder, "files", entry.name);
		const record = await readJson(path);
		if (!record) continue;
		if (
			!recordedIn(record, workspace) ||
			!["edit", "create"].includes(record.kind) ||
			typeof record.path !== "string" ||
			!isAbsolute(record.path) ||
			typeof record.file !== "string" ||
			entry.name !== `${fileKey(record.path)}.json` ||
			(record.before?.snapshot !== undefined && record.before.snapshot !== `${fileKey(record.path)}.bin`)
		) {
			throw new Error("文件变更记录与当前工作区不符。");
		}
		records.push({ path, record });
	}
	return records.sort((left, right) => left.record.createdAt - right.record.createdAt);
}

async function currentFile(path) {
	let info;
	try {
		info = await lstat(path);
	} catch (error) {
		if (error.code === "ENOENT" || error.code === "ENOTDIR") return { missing: true };
		throw error;
	}
	if (!info.isFile() || info.size > textFileLimit) return { info };
	return { info, bytes: await readFile(path) };
}

/**
 * 核对文件记录的当前状态：内容与改动后一致才可撤销；之后被手动修改的保留现状。
 * @param record 文件变更记录
 * @returns 状态，可撤销时带当前内容
 */
async function inspectFileChange(record) {
	const recoveryPath = record.recovery;
	if (record.undoneAt) return { status: "undone", recoveryPath };
	const current = await currentFile(record.path);
	const sha = current.bytes && digest(current.bytes);
	// 撤销做到一半中断（已登记恢复位置但未标记完成）：内容已回到原状即视为已撤销。
	if (recoveryPath && (record.kind === "create" ? current.missing : sha === record.before?.sha256))
		return { status: "undone", recoveryPath };
	if (current.missing) return { status: "missing" };
	if (!record.after || sha !== record.after.sha256) return { status: "changed" };
	if (!record.undoable) return { status: "irreversible" };
	return { status: "ready", current };
}

/**
 * 撤销一个文件：改动后的内容先存进恢复目录，修改的文件写回快照，新建的文件移入恢复目录。
 * @param folder 请求账本目录
 * @param record 文件变更记录
 * @param current 核对时读到的当前内容
 * @param recoveryPath 恢复副本的绝对路径
 * @returns 撤销后的状态
 */
async function undoFileChange(folder, record, current, recoveryPath) {
	const backup = recoveryPath;
	await mkdir(dirname(backup), { recursive: true, mode: 0o700 });
	try {
		if (record.kind === "create") {
			try {
				await rename(record.path, backup);
			} catch (error) {
				// 恢复目录在本机资料目录，工作区（含 WSL 工作区与工作区外的文件）可能在另一个磁盘上，无法直接移动。
				if (error.code !== "EXDEV") throw error;
				await writeFile(backup, current.bytes, { flag: "wx", mode: 0o600 });
				await rm(record.path);
			}
			return { status: "undone", recoveryPath };
		}
		const snapshot = await readFile(join(folder, "snapshots", record.before.snapshot));
		if (digest(snapshot) !== record.before.sha256) return { status: "changed" };
		await writeFile(backup, current.bytes, { flag: "wx", mode: 0o600 });
		// 保存恢复副本期间文件仍可能被改动，写回前再核对一次。
		const latest = await currentFile(record.path);
		if (!latest.bytes || digest(latest.bytes) !== record.after.sha256) return { status: "changed" };
		await replaceContent(record.path, snapshot, latest.info.mode);
		return { status: "undone", recoveryPath };
	} catch (error) {
		// 被其他程序占用（如开发服务器、编辑器）时保留现状，稍后可重试。
		if (["EACCES", "EBUSY", "EPERM"].includes(error.code)) return { status: "locked" };
		throw error;
	}
}

async function changeFiles(directory, workspace, session, requestId, artifacts, allowed) {
	const root = await checkRoot(workspace);
	const recoveries = recoveryRoot(directory);
	// 旧记录的恢复位置是工作区相对路径，分析产物组至今仍在工作区内，显示时都换成绝对路径。
	const located = (path, base = root) => path && (isAbsolute(path) ? path : join(base, ...path.split("/")));
	const groups = await recordedGroups(directory, workspace, session, requestId);
	const files = new Map();
	let undone = 0;
	for (const path of artifacts) if (isGeneratedOutput(path)) files.set(path, { path, status: "legacy" });
	for (const { path: ledgerPath, record } of groups) {
		const { receipt } = record;
		// 移到工作区之前生成的产物留在原来的文件夹，核对与撤销都在那里做。
		const home = record.workspaceId === workspace.id ? workspace : workspace.from;
		const confirmed = allowed === true || (allowed && receipt.files.every(({ path }) => allowed.has(path)));
		let result = await inspectGeneratedOutputs(home, receipt, record.recovery);
		if (confirmed && !record.undoneAt && result.status === "ready") {
			const recovery = `.flower-撤销-${randomUUID()}`;
			// 在移动前保存恢复位置，崩溃重启能区分已经移动和仍可重试的产物组。
			await writeJson(ledgerPath, { ...record, recovery });
			result = await undoGeneratedOutputs(home, receipt, recovery);
			if (result.moved) {
				undone += receipt.files.length;
				await writeJson(ledgerPath, { ...record, recovery, undoneAt: Date.now() });
			}
		}
		for (const { path } of receipt.files) {
			const recoveryPath = located(result.recoveryPath, home.root);
			const status = record.undoneAt ? "undone" : result.status;
			files.set(path, recoveryPath ? { path, status, recoveryPath } : { path, status });
		}
	}
	const folder = requestLedger(directory, session, requestId);
	// 本次撤销的文件共用一个恢复目录（在本机资料目录下），附加目录与工作区外的文件分别放在其中的「附加目录/目录名」与「工作区外」下。
	let recovery;
	const taken = new Set();
	for (const { path: ledgerPath, record } of await fileRecords(folder, workspace)) {
		let result = await inspectFileChange(record);
		// 资料目录改过名时，备用位置里的文件按现在的路径判断归属；账本与快照按原来的路径取名，record.path 不换。
		const place = currentPath(record.path);
		// 附加目录里的改动：账本记的是绝对路径，列表另给「目录名/相对路径」与右栏可打开的工作区路径。
		// 移到工作区之前的改动记的是原文件夹里的相对路径，同样按绝对路径重算，否则会打开工作区里的同名文件。
		const extra =
			folderTarget(workspace, place) ??
			(record.workspaceId !== workspace.id && isWorkspacePath(workspace, place)
				? { root: workspace, path: workspaceLabel(workspace, place) }
				: undefined);
		if (result.status === "ready" && (allowed === true || allowed?.has(record.file))) {
			if (!recovery) {
				recovery = join(recoveries, recoveryName());
				await mkdir(recovery, { recursive: true, mode: 0o700 });
			}
			let name = isWorkspacePath(workspace, place)
				? (extra?.path ?? record.file)
				: extra
					? `附加目录/${extra.root.label ?? extra.root.name}/${extra.path}`
					: `工作区外/${basename(place)}`;
			for (let index = 2; taken.has(name.toLowerCase()); index++)
				name = name.replace(/(?:-\d+)?(\.[^./]*)?$/, `-${index}$1`);
			taken.add(name.toLowerCase());
			const recoveryPath = join(recovery, ...name.split("/"));
			await writeJson(ledgerPath, { ...record, recovery: recoveryPath });
			result = await undoFileChange(folder, record, result.current, recoveryPath);
			if (result.status === "undone") {
				undone++;
				await writeJson(ledgerPath, { ...record, recovery: recoveryPath, undoneAt: Date.now() });
			} else await writeJson(ledgerPath, record);
		}
		const recoveryPath = currentPath(located(result.recoveryPath));
		const operation = recoveryOf(recoveries, recoveryPath);
		files.set(record.file, {
			path: record.file,
			...(extra && {
				label: workspaceLabel(workspace, place),
				open: joinWorkspacePath(workspace, extra.root, extra.path),
			}),
			kind: record.kind,
			status: result.status,
			...(recoveryPath && { recoveryPath }),
			// 本次撤销的恢复目录：界面据此提供「打开恢复位置」「复制路径」，Main 只认这里列出的目录。
			...(operation && { recovery: operation }),
			// 账本里是相对路径的，原来在已经去掉的文件夹里：写出完整位置，免得看成工作区里的同名文件。
			...(!isWorkspacePath(workspace, place) &&
				!extra && { outside: true, ...(!isAbsolute(record.file) && { label: place }) }),
		});
	}
	// 一个文件也没撤销时不留下空的恢复目录。
	if (recovery) await rmdir(recovery).catch(() => {});
	return { files: [...files.values()], undone };
}

/** 返回当前工作区与已核验请求相符的轻量变更预览。
 * @param directory 本机工作台的会话存储目录
 * @param workspace 当前会话授权工作区
 * @param session 所属会话 ID
 * @param requestId 所属请求 ID
 * @param artifacts 已校验的旧回执路径，用于兼容显示
 * @returns 每个产物相对路径、状态及可能的恢复目录
 */
export async function listTurnChanges(directory, workspace, session, requestId, artifacts = []) {
	return (await changeFiles(directory, workspace, session, requestId, artifacts)).files;
}

/** 撤销已由用户明确确认、可核验的当前请求产物。
 * @param directory 本机工作台的会话存储目录
 * @param workspace 当前会话授权工作区
 * @param session 所属会话 ID
 * @param requestId 所属请求 ID
 * @param artifacts 已校验的旧回执路径，用于兼容显示
 * @param allowedPaths 可选，用户在确认时实际看到的产物范围
 * @returns 完整变更预览及本次撤销的文件数量
 */
export async function undoTurnChanges(directory, workspace, session, requestId, artifacts = [], allowedPaths) {
	return changeFiles(
		directory,
		workspace,
		session,
		requestId,
		artifacts,
		allowedPaths === undefined || new Set(allowedPaths),
	);
}

/** 删除某请求的变更账本与写前快照。「重新回答」移除这一轮后调用：这一轮已不在会话中，账本无处再用，保留只会随重答累积。
 * @param directory 本机工作台的会话存储目录
 * @param session 所属会话 ID
 * @param requestId 所属请求 ID
 * @returns 删除完成的 Promise
 */
export async function discardTurnChanges(directory, session, requestId) {
	await rm(requestLedger(directory, session, requestId), { recursive: true, force: true, maxRetries: 2 });
}
