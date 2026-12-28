// 右栏文件页的编辑、新建、改名、删除与全文搜索。都是用户本人的操作：不经模型的权限裁决，也不记入本轮改动账本。
// 路径一律是工作区相对路径，经 workspace.mjs 的校验拒绝越界与链接；编码与写入沿用模型文件工具的同一套规则。

import { createHash } from "node:crypto";
import { lstat, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { matchFiles, readChecked, replaceContent, searchScope, writableTarget } from "./file-tools.mjs";
import { decodeText, encodeText } from "./text-codec.mjs";
import {
	checkRoot,
	ensureRoot,
	joinWorkspacePath,
	panelTextLimit,
	rankPaths,
	unopened,
	workspaceDirectory,
	workspaceEntryPath,
	workspacePathLabel,
	workspaceRoots,
} from "./workspace.mjs";
import { wslLocation, wslRemove } from "./wsl-helper.mjs";

/** 可在右栏编辑的文件上限，与右栏文本预览相同。 */
export const editLimit = panelTextLimit;
const matchLimit = 500;
const snippetLimit = 300;
const nameLimit = 20;

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

/**
 * 校验新建或改名时输入的名称。规则与工作区路径校验相同，在所有平台上都套用 Windows 的限制，
 * 否则在这里建出的名称之后无法预览或打开。
 * @param {unknown} name 输入的名称
 * @returns {string} 去掉首尾空白的名称
 */
export function entryName(name) {
	return checkName(typeof name === "string" ? name.trim() : "");
}

/** 校验一段名称（不去空白）。@param {string} clean 名称 @returns {string} 原名称 */
function checkName(clean) {
	if (!clean) throw new Error("请输入名称。");
	if (clean.length > 255) throw new Error("名称最多 255 个字符。");
	if (/[\\/]/.test(clean)) throw new Error("名称不能包含 / 或 \\。");
	if (clean === "." || clean === "..") throw new Error("名称不能是 . 或 ..。");
	if (/[:*?"<>|]/.test(clean) || [...clean].some((character) => character.charCodeAt(0) < 32))
		throw new Error('名称不能包含 : * ? " < > | 或控制字符。');
	if (/[. ]$/.test(clean)) throw new Error("名称不能以点或空格结尾。");
	if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(clean)) throw new Error("这是 Windows 保留的名称，请换一个。");
	return clean;
}

/** 上级目录与名称拼成的工作区相对路径。 */
function childPath(directory, name) {
	const path = directory === "." ? name : `${directory}/${name}`;
	if (path.length > 1024) throw new Error("路径过长。");
	return path;
}

/**
 * 工作区内文件的本机路径：上级目录经工作区校验，文件本身可以不存在（保存时可能已被删除）。
 * @param {object} workspace 已批准工作区
 * @param {unknown} path 工作区相对路径
 * @returns {Promise<string>} 本机绝对路径
 */
async function filePath(workspace, path) {
	if (typeof path !== "string" || !path || path === "." || path.length > 1024) throw new Error("工作区路径无效");
	const cut = path.lastIndexOf("/");
	const directory = await workspaceDirectory(workspace, cut < 0 ? "." : path.slice(0, cut));
	// 已有文件的名称按原样校验，不去首尾空白。
	return join(directory, checkName(path.slice(cut + 1)));
}

/**
 * 读取要在右栏编辑的文本。
 * @param {object} workspace 已批准工作区
 * @param {string} path 工作区相对路径
 * @param {AbortSignal} [signal] 会话切换时取消
 * @returns {Promise<{text: string, hash: string, bom: string} | {readOnly: "large" | "binary" | "legacy"}>} 全文与打开时的摘要，不能编辑时给出原因
 */
export async function readEditable(workspace, path, signal) {
	const found = await writableTarget(await filePath(workspace, path));
	if (!found) throw new Error("文件不存在或已被移动");
	if (found.info.size > editLimit) return { readOnly: "large" };
	const bytes = await readChecked(found.actual, found.info, editLimit, signal);
	await checkRoot(workspace);
	const decoded = decodeText(bytes);
	if (!decoded) return { readOnly: "binary" };
	if (decoded.legacy) return { readOnly: "legacy" };
	return { text: decoded.text, hash: digest(bytes), bom: decoded.bom };
}

/**
 * 保存右栏编辑的文本。文件已被别处改动或删除时不写入，交由用户选择覆盖。
 * @param {object} workspace 已批准工作区
 * @param {string} path 工作区相对路径
 * @param {{text: string, hash: string, bom: string, force?: boolean}} input 新内容、打开时的摘要与编码；force 为覆盖
 * @param {AbortSignal} [signal] 取消信号
 * @param {(path: string, operation: string, bytes: Uint8Array) => Promise<{commit: () => void, release: () => void, unknown: () => void} | undefined>} [audit]
 *   受信扩展的写入裁决与快照（Main 的 auditSave）
 * @returns {Promise<{hash: string} | {conflict: "changed" | "missing"}>} 新摘要，或冲突原因
 */
export async function saveEditable(workspace, path, input, signal, audit) {
	const { text, hash, bom, force = false } = input ?? {};
	if (typeof text !== "string" || typeof hash !== "string" || !["", "utf8", "utf16le"].includes(bom))
		throw new Error("保存内容无效。");
	const bytes = encodeText(text, bom);
	if (bytes.length > editLimit) throw new Error("文件超过 1 MiB，不能在这里保存。");
	const target = await filePath(workspace, path).catch((error) => {
		throw /不存在|已被移动/.test(error.message) ? new Error("文件所在的文件夹已不存在。") : error;
	});
	const found = await writableTarget(target);
	if (!force) {
		if (!found) return { conflict: "missing" };
		// 打开后文件变大到超过上限，内容必然已不同。
		if (found.info.size > editLimit || digest(await readChecked(found.actual, found.info, editLimit, signal)) !== hash)
			return { conflict: "changed" };
	}
	signal?.throwIfAborted();
	// 受信扩展的写入裁决与快照：拒绝时抛出理由、文件不动；写成提交，没写放弃。
	const receipt = await audit?.(target, found ? "overwrite" : "create", bytes);
	try {
		// 等裁决的这段时间文件可能被别处改动：按打开时的摘要再核对一次，冲突时不写，交给用户选择覆盖。
		if (receipt && !force) {
			const latest = await writableTarget(target);
			const conflict = !latest
				? "missing"
				: latest.info.size > editLimit || digest(await readChecked(latest.actual, latest.info, editLimit, signal)) !== hash
					? "changed"
					: undefined;
			if (conflict) {
				receipt.release();
				return { conflict };
			}
		}
	} catch (error) {
		receipt?.release();
		throw error;
	}
	try {
		if (found) await replaceContent(target, bytes, found.info.mode);
		else await writeFile(target, bytes, { flag: "wx", flush: true });
	} catch (error) {
		// 覆盖失败时原文件不动；新建到一半失败时文件可能已经生成，按不确定提交。
		if (!found && error.code !== "EEXIST") receipt?.unknown();
		else receipt?.release();
		throw error;
	}
	receipt?.commit();
	return { hash: digest(bytes) };
}

/**
 * 在工作区目录下新建空文件或文件夹。
 * @param {object} workspace 已批准工作区
 * @param {string} directory 上级目录的工作区相对路径，根目录为 "."
 * @param {unknown} name 名称
 * @param {"file" | "directory"} kind 类型
 * @returns {Promise<{path: string}>} 新条目的工作区相对路径
 */
export async function createEntry(workspace, directory, name, kind) {
	if (kind !== "file" && kind !== "directory") throw new Error("类型无效。");
	if (directory === ".") await ensureRoot(workspace);
	const parent = await workspaceDirectory(workspace, directory);
	const clean = entryName(name);
	const path = childPath(directory, clean);
	try {
		if (kind === "file") await writeFile(join(parent, clean), "", { flag: "wx" });
		else await mkdir(join(parent, clean));
	} catch (error) {
		if (error.code === "EEXIST") throw new Error("已有同名的文件或文件夹。");
		throw error;
	}
	return { path };
}

/**
 * 在原目录内改名，不移动。
 * @param {object} workspace 已批准工作区
 * @param {string} path 工作区相对路径，不能是工作区本身
 * @param {unknown} name 新名称
 * @returns {Promise<{path: string}>} 改名后的工作区相对路径
 */
export async function renameEntry(workspace, path, name) {
	if (path === ".") throw new Error("不能重命名工作区本身。");
	const source = await workspaceEntryPath(workspace, path);
	const clean = entryName(name);
	const cut = path.lastIndexOf("/");
	const renamed = childPath(cut < 0 ? "." : path.slice(0, cut), clean);
	if (basename(source) === clean) return { path: renamed };
	const target = join(dirname(source), clean);
	const occupied = await lstat(target).catch(() => undefined);
	if (occupied) {
		// 不区分大小写的文件系统上只改大小写时，目标就是原条目本身。
		const own = await lstat(source);
		if (occupied.dev !== own.dev || occupied.ino !== own.ino) throw new Error("已有同名的文件或文件夹。");
	}
	await rename(source, target);
	return { path: renamed };
}

/**
 * 这个目录里的文件能不能移到回收站。Windows 的回收站不收「\\」开头的位置：WSL 与网络共享。
 * @param {object} workspace 已批准工作区
 * @returns {boolean} 一定不收时为假；为真时仍可能移不成，以 trashEntry 的结果为准
 */
export function recyclable(workspace) {
	return !workspace.root.startsWith("\\\\");
}

/**
 * 把文件或文件夹移到系统回收站。移不了时不改为永久删除，由界面再问用户一次。
 * @param {object} workspace 已批准工作区
 * @param {string} path 工作区相对路径，不能是工作区本身
 * @param {(path: string) => Promise<void>} trash 系统回收站操作（Electron shell.trashItem）
 * @returns {Promise<boolean>} 是否移到了回收站，为假时文件仍在原处
 */
export async function trashEntry(workspace, path, trash) {
	if (path === ".") throw new Error("不能删除工作区本身。");
	const actual = await workspaceEntryPath(workspace, path);
	try {
		await trash(actual);
		return true;
	} catch {
		return false;
	}
}

/**
 * 永久删除文件或文件夹，不能恢复。只在用户确认过「无法恢复」后调用。
 * @param {object} workspace 已批准工作区
 * @param {string} path 工作区相对路径，不能是工作区本身
 * @returns {Promise<boolean>} 删除后为真
 */
export async function deleteEntry(workspace, path) {
	if (path === ".") throw new Error("不能删除工作区本身。");
	const actual = await workspaceEntryPath(workspace, path);
	const wsl = wslLocation(actual);
	await (wsl ? wslRemove(wsl) : rm(actual, { recursive: true })).catch(() => {});
	// 以文件还在不在为准：删到一半失败、或 rm 没找到对应名称时都不能当作删掉了。
	const remains = await lstat(actual).then(
		() => true,
		({ code }) => code !== "ENOENT",
	);
	if (remains) throw new Error("没有删完，文件可能正在使用，或没有删除权限。请关闭使用它的程序后重试。");
	return true;
}

/**
 * 右栏全文搜索：内容匹配沿用模型 search_files 的遍历与跳过规则，另按 @ 补全的排序列出文件名匹配。
 * 依次搜索主目录与仍然有效的附加目录，共用匹配上限与时间预算；附加目录里的结果为带前缀的工作区路径。
 * @param {object} workspace 已批准工作区，附加目录在 folders 中
 * @param {{query: string, regex?: boolean, caseSensitive?: boolean, glob?: string}} input 搜索条件
 * @param {object} options 依赖
 * @param {string} options.home 用户主目录，跳过凭据位置
 * @param {AbortSignal} [options.signal] 新搜索开始或切换会话时取消
 * @param {() => Promise<string[]>} options.names 全部目录的工作区路径清单（与 @ 补全共用缓存）
 * @param {number} [options.searchTime] 时间上限（毫秒），测试可调低
 * @returns {Promise<{names: string[], files: {path: string, matches: {line: number, text: string, ranges: number[][]}[]}[], matches: number, truncated: boolean, timedOut: boolean}>} 结果
 */
export async function searchWorkspace(workspace, input, { home, signal, names, searchTime = 15000 }) {
	const { query, regex = false, caseSensitive = false, glob = "" } = input ?? {};
	if (typeof query !== "string" || !query || query.length > 1000) throw new Error("请输入要搜索的内容。");
	if (typeof regex !== "boolean" || typeof caseSensitive !== "boolean" || typeof glob !== "string" || glob.length > 200)
		throw new Error("搜索条件无效。");
	const flags = caseSensitive ? "" : "i";
	const pattern = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	try {
		new RegExp(pattern, flags);
	} catch (error) {
		throw new Error(`正则表达式无效：${error.message}`);
	}
	// 正则不按文件名匹配；关键字过长时 @ 补全的排序不接受，也不列文件名。
	// 文件清单（WSL 工作区要经 wsl.exe 调用 Git，几百毫秒）与正文搜索同时进行；正文搜索先失败时不留未处理的拒绝。
	const listing = regex || query.length > 200 ? undefined : names();
	listing?.catch(() => {});
	const scopes = [];
	for (const folder of workspaceRoots(workspace)) {
		// 主目录失效时照常报错；附加目录失效（移动、删除）时跳过，其余目录照常搜索。
		if (await unopened(folder)) continue;
		const root = folder === workspace ? await checkRoot(workspace) : await checkRoot(folder).catch(() => undefined);
		if (root) scopes.push([folder, await searchScope(folder, { actual: root, info: await stat(root) })]);
	}
	const budget = { scanned: 0, deadline: Date.now() + searchTime, truncated: false };
	const files = [];
	let matches = 0;
	let full = false;
	let timedOut = false;
	try {
		for (const [folder, scope] of scopes) {
			for await (const result of matchFiles({
				scope,
				pattern,
				flags,
				glob: glob.trim() || undefined,
				home,
				budget,
				signal,
				ranges: true,
				literal: regex ? undefined : query,
			})) {
				const entry = { path: joinWorkspacePath(workspace, folder, result.relative), matches: [] };
				for (const [order, line] of result.hits.entries()) {
					if (matches >= matchLimit) {
						full = true;
						break;
					}
					matches++;
					// 片段截到 300 字，命中范围随之截断。
					const ranges = result.ranges[order]
						.filter(([start]) => start < snippetLimit)
						.map(([start, end]) => [start, Math.min(end, snippetLimit)]);
					entry.matches.push({ line: line + 1, text: result.lines[line].slice(0, snippetLimit), ranges });
				}
				if (entry.matches.length) files.push(entry);
				if (full) break;
			}
			if (full) break;
		}
	} catch (error) {
		if (!error?.timedOut) throw error;
		timedOut = true;
	}
	signal?.throwIfAborted();
	const named = listing ? rankPaths(await listing, query, nameLimit, (path) => workspacePathLabel(workspace, path)) : [];
	return { names: named, files, matches, truncated: full || budget.truncated, timedOut };
}
