import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { basename, join, win32 } from "node:path";
import { parseAgent } from "./agents.mjs";
import { readBoundedText } from "./local-extensions.mjs";
import { readSkillSource } from "./skills.mjs";

const folderLimit = 200;

/**
 * 运行 wsl.exe，返回标准输出的原始字节。
 * @param {string[]} args 参数
 * @param {number} timeout 超时毫秒
 * @returns {Promise<Buffer>} 标准输出
 */
function runWsl(args, timeout) {
	const file = win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "wsl.exe");
	return new Promise((resolve, reject) => {
		execFile(file, args, { timeout, encoding: "buffer", windowsHide: true }, (error, stdout) =>
			error ? reject(error) : resolve(stdout),
		);
	});
}

const share = (distro, path) => win32.join("\\\\wsl.localhost", distro, ...path.split("/").filter(Boolean));

async function folders(directory) {
	const items = await readdir(directory, { withFileTypes: true }).catch(() => []);
	return items
		.filter((item) => item.isDirectory() && !item.name.startsWith("."))
		.map(({ name }) => join(directory, name))
		.sort()
		.slice(0, folderLimit);
}

async function agentFiles(directory) {
	const items = await readdir(directory, { withFileTypes: true }).catch(() => []);
	return items
		.filter((item) => item.isFile() && item.name.endsWith(".md") && !item.name.startsWith("."))
		.map(({ name }) => join(directory, name))
		.sort()
		.slice(0, folderLimit);
}

/**
 * 读取一个 Claude Code 主目录下的技能与子代理：用户级 ~/.claude/skills、~/.claude/agents，以及已装插件安装目录下的 skills、agents。
 * 技能行带 directory，子代理行带 file。
 * @param {string} home 主目录（本机路径或 WSL 共享路径）
 * @param {string} source 来源展示名
 * @param {(path: string) => string} [mapPath] 把插件记录里的路径换成本机可读的路径
 * @returns {Promise<object[]>} 来源行
 */
async function scanHome(home, source, mapPath = (path) => path) {
	const rows = (await folders(join(home, ".claude", "skills"))).map((directory) => ({ source, directory }));
	rows.push(...(await agentFiles(join(home, ".claude", "agents"))).map((file) => ({ source, file })));
	let installed;
	try {
		installed = JSON.parse(await readFile(join(home, ".claude", "plugins", "installed_plugins.json"), "utf8"));
	} catch {
		return rows;
	}
	// 第 2 版每个插件对应安装记录数组，第 1 版是单个对象。
	for (const [key, value] of Object.entries(installed?.plugins ?? {})) {
		for (const record of [value].flat()) {
			if (typeof record?.installPath !== "string") continue;
			const plugin = key.split("@")[0];
			for (const directory of await folders(join(mapPath(record.installPath), "skills")))
				rows.push({ source, plugin, directory });
			for (const file of await agentFiles(join(mapPath(record.installPath), "agents")))
				rows.push({ source, plugin, file });
		}
	}
	return rows;
}

function decodeList(bytes) {
	// wsl.exe --list 输出 UTF-16LE，开头可能有 BOM。
	const text = bytes.includes(0) ? bytes.toString("utf16le") : bytes.toString("utf8");
	return text
		.replace(/^\uFEFF/, "")
		.split(/\r?\n/)
		.map((line) => line.replaceAll("\0", "").trim())
		.filter(Boolean);
}

/**
 * 列出本机 Claude Code 的技能文件夹与子代理文件。Windows 上另外读取各 WSL 发行版主目录；某个发行版失败或超时只跳过它。
 * @param {object} options 依赖
 * @param {string} options.home 用户主目录
 * @param {string} [options.platform] 平台
 * @param {(args: string[], timeout: number) => Promise<Buffer>} [options.wsl] 运行 wsl.exe，测试可替换
 * @param {(distro: string, path: string) => string} [options.mapShare] WSL 路径到本机共享路径，测试可替换
 * @param {number} [options.timeout] 每次调用 wsl.exe 的超时毫秒
 * @returns {Promise<Array<{ source: string, plugin?: string, directory: string } | { source: string, error: string }>>} 来源行
 */
export async function claudeSkillSources({
	home,
	platform = process.platform,
	wsl = runWsl,
	mapShare = share,
	timeout = 10_000,
}) {
	const rows = await scanHome(home, platform === "win32" ? "Windows" : "本机");
	if (platform !== "win32") return rows;
	let distros;
	try {
		distros = decodeList(await wsl(["--list", "--quiet"], timeout));
	} catch {
		// 没有安装 WSL 时 wsl.exe 不存在或报错，只列 Windows 来源。
		return rows;
	}
	for (const distro of distros) {
		if (/^docker-desktop/i.test(distro)) continue;
		const source = `WSL（${distro}）`;
		try {
			const home = (await wsl(["-d", distro, "-e", "sh", "-c", 'printf %s "$HOME"'], timeout)).toString("utf8").trim();
			if (!home.startsWith("/")) throw new Error();
			rows.push(...(await scanHome(mapShare(distro, home), source, (path) => mapShare(distro, path))));
		} catch (error) {
			rows.push({ source, error: error?.killed ? "启动超时，已跳过。" : "无法读取，已跳过。" });
		}
	}
	return rows;
}

/**
 * 来源行的稳定编号：导入时 Main 重新扫描并按编号匹配，渲染层不能传入任意路径。
 * @param {string} path 来源技能文件夹或子代理文件
 * @returns {string} 编号
 */
export function sourceKey(path) {
	return createHash("sha256").update(path).digest("hex").slice(0, 32);
}

/**
 * 来源的展示名：插件技能写上插件名。
 * @param {{ source: string, plugin?: string }} row 来源行
 * @returns {string} 展示名
 */
export function sourceLabel({ source, plugin }) {
	return plugin ? `${source} · 插件 ${plugin}` : source;
}

/**
 * 同步预览：读每个来源的 SKILL.md，标出新技能、已同步、与个人技能同名或无法导入。
 * @param {object[]} rows claudeSkillSources 的结果
 * @param {{ origins: Map<string, string>, personal: Set<string> }} state 技能目录的同步状态
 * @returns {Promise<object[]>} 预览行
 */
export async function syncPreview(rows, { origins, personal }) {
	const items = [];
	for (const row of rows) {
		if (row.file) continue;
		if (row.error) {
			items.push({ source: row.source, status: "unavailable", error: row.error });
			continue;
		}
		const base = { key: sourceKey(row.directory), source: sourceLabel(row) };
		try {
			const { id, name, description } = await readSkillSource(row.directory);
			const status = origins.has(row.directory) ? "synced" : personal.has(id) ? "conflict" : "new";
			items.push({ ...base, name, description, status });
		} catch (error) {
			items.push({ ...base, name: basename(row.directory), description: "", status: "invalid", error: error.message });
		}
	}
	return items;
}

/**
 * 子代理的同步预览：读每个 agent 文件，标出新角色、已同步、与个人角色同名或无法导入。来源不可用的行已在技能预览里列出，这里跳过。
 * @param {object[]} rows claudeSkillSources 的结果
 * @param {{ origins: Map<string, string>, personal: Set<string> }} state 角色目录的同步状态
 * @returns {Promise<object[]>} 预览行，带 kind: "agent"
 */
export async function agentPreview(rows, { origins, personal }) {
	const items = [];
	for (const row of rows) {
		if (!row.file) continue;
		const base = { kind: "agent", key: sourceKey(row.file), source: sourceLabel(row) };
		try {
			const text = await readBoundedText(row.file, 256 * 1024, "子代理文件须为不超过 256 KiB 的普通 UTF-8 文本。");
			const { name, description } = parseAgent(text);
			const status = origins.has(row.file) ? "synced" : personal.has(name) ? "conflict" : "new";
			items.push({ ...base, name, description, status });
		} catch (error) {
			items.push({ ...base, name: basename(row.file, ".md"), description: "", status: "invalid", error: error.message });
		}
	}
	return items;
}
