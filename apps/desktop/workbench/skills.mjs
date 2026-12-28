import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDocument, stringify } from "yaml";
import { readBoundedText } from "./local-extensions.mjs";
import { replaceFile, writeJson } from "./storage.mjs";
import { checkRoot, workspaceDirectory } from "./workspace.mjs";
import { wslBatch, wslEntries } from "./wsl-helper.mjs";

const skillFile = "SKILL.md";
const textLimit = 256 * 1024;
const fileLimit = 2000;
const byteLimit = 50 * 1024 * 1024;
const storedLimit = 300;
const projectLimit = 100;
const listedFiles = 200;
const promptFiles = 50;
const toolSkills = 60;
const indexLimit = 2 * 1024 * 1024;
// 伙伴专属技能：每位伙伴 30 个，最多 30 位伙伴。
const partnerSkillLimit = 30;
const partnerIndexLimit = 30 * partnerSkillLimit;
const partnerUnreadable = "伙伴的专属技能记录无法读取。";
const partnerInvalid = "伙伴的专属技能记录格式无效。";
// 复制技能时跳过的缓存与版本库目录；链接一律跳过，避免把技能外的文件带进来。
const ignoredNames = new Set(["__pycache__", ".git", "node_modules", ".DS_Store"]);
const namePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const idPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const uuidPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/;
const workspacePattern = /^[a-f\d]{64}$/;
const wslRoot = /^\\\\(?:wsl\$|wsl\.localhost)\\/i;
const places = new Set(["personal", "stored", "project", "builtin", "partner", "plugin"]);
const readMessage = "技能文件须为不超过 256 KiB 的普通 UTF-8 文本。";
const defaultBuiltin = fileURLToPath(new URL("./skills/", import.meta.url));

function boundedText(text, limit) {
	return typeof text === "string" && Boolean(text.trim()) && text.length <= limit && !/[\p{Cc}\p{Cf}]/u.test(text);
}

const collapse = (text) => text.replace(/\s+/gu, " ").trim();

/**
 * 由技能名称得到标识：规范的小写英文名直接使用，其他名称取哈希，保证可用于工具参数与计划引用。
 * @param {string} name 技能名称
 * @returns {string} 技能标识
 */
export function skillId(name) {
	const candidate = name.toLowerCase().replace(/[\s_]+/gu, "-");
	return candidate.length <= 64 && namePattern.test(candidate)
		? candidate
		: `skill-${createHash("sha256").update(name.normalize("NFC")).digest("hex").slice(0, 20)}`;
}

function splitSkill(markdown) {
	const sections = /^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)([\s\S]*)$/u.exec(markdown);
	if (!sections) throw new Error("技能文件须以 YAML 头部声明 name 和 description，并包含 Markdown 正文。");
	let document;
	try {
		document = parseDocument(sections[1], { schema: "core", uniqueKeys: true, strict: true });
		if (document.errors.length || document.warnings.length) throw new Error();
	} catch {
		throw new Error("技能文件的 YAML 头部无效。");
	}
	return { document, body: sections[2] };
}

/**
 * 解析 SKILL.md：YAML 头只取 name 与 description 两项文字，其余字段原样留在文件里，不参与执行。
 * @param {string} markdown 文件全文
 * @returns {{ id: string, name: string, description: string, body: string }} 技能内容
 */
export function parseSkill(markdown) {
	const { document, body } = splitSkill(markdown);
	let name = document.get("name");
	let description = document.get("description");
	if (typeof name !== "string" || typeof description !== "string")
		throw new Error("技能文件须声明文字类型的 name 和 description。");
	name = name.trim();
	description = collapse(description);
	if (!boundedText(name, 64) || !boundedText(description, 1024))
		throw new Error("技能名称最多 64 个字符，说明最多 1024 个字符，且不能为空。");
	if (!body.trim() || body.includes("\0")) throw new Error("技能的 Markdown 正文不能为空。");
	return { id: skillId(name), name, description, body };
}

function compose(name, description, body) {
	return `---\n${stringify({ name, description }, { lineWidth: 0 })}---\n${body}`;
}

/**
 * 校验表单填写的技能字段。改名时名称须为小写英文、数字和连字符；保留原名时允许原有写法。
 * @param {object} input 表单字段
 * @param {string} [current] 编辑时的原名称
 * @returns {{ name: string, description: string, body: string }} 规范化后的字段
 */
function formFields(input, current) {
	const name = typeof input?.name === "string" ? input.name.trim() : "";
	const description = typeof input?.description === "string" ? collapse(input.description) : "";
	const body = typeof input?.body === "string" ? input.body.replace(/\r\n?/g, "\n") : "";
	if (name !== current && !(name.length <= 64 && namePattern.test(name)))
		throw new Error("名称只能用小写英文、数字和连字符，最多 64 个字符。");
	if (!boundedText(description, 1024)) throw new Error("请填写说明，最多 1024 个字符。");
	if (!body.trim() || body.includes("\0")) throw new Error("请填写技能正文。");
	if (Buffer.byteLength(compose(name, description, body)) > textLimit) throw new Error("技能正文不能超过 256 KiB。");
	return { name, description, body };
}

async function readSkillText(file) {
	return readBoundedText(file, textLimit, readMessage, true);
}

/**
 * 核对 WSL 助手读回的文本文件，规则与 readBoundedText 相同：不存在时为空，空文件、超限、链接与非 UTF-8 一律拒绝。
 * @param {{ data?: string, error?: string }} content 助手 read 的单项结果
 * @param {string} [message] 不符合要求时的说明，缺省为技能文件的说明
 * @returns {string | undefined} 文件全文
 */
export function helperText(content, message = readMessage) {
	if (content.error === "ENOENT") return undefined;
	const bytes = content.data && Buffer.from(content.data, "base64");
	if (!bytes?.length) throw new Error(message);
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		throw new Error(message);
	}
}

/**
 * 清点技能文件夹：超过 2000 个文件或 50 MiB 时整体拒绝；缓存目录、链接与特殊文件跳过并计数。
 * @param {string} source 技能文件夹
 * @param {string} name 技能名称，用于错误说明
 * @returns {Promise<{ files: string[], skipped: number }>} 相对路径清单与跳过数
 */
async function survey(source, name) {
	const files = [];
	let skipped = 0;
	let bytes = 0;
	const queue = [""];
	while (queue.length) {
		const folder = queue.shift();
		for (const item of await readdir(join(source, folder), { withFileTypes: true })) {
			const path = folder ? join(folder, item.name) : item.name;
			if (ignoredNames.has(item.name) || item.name.endsWith(".pyc") || item.isSymbolicLink()) {
				skipped++;
			} else if (item.isDirectory()) {
				queue.push(path);
			} else if (item.isFile()) {
				bytes += (await lstat(join(source, path))).size;
				files.push(path);
				if (files.length > fileLimit || bytes > byteLimit)
					throw new Error(`技能「${name}」超过 ${fileLimit} 个文件或 50 MiB，无法导入。`);
			} else skipped++;
		}
	}
	return { files, skipped };
}

/**
 * 在目标目录旁先写入临时文件夹，完成后改名到位；失败时删除临时文件夹，不留半个技能。
 * @param {string} parent 目标所在目录
 * @param {string} name 目标文件夹名
 * @param {(folder: string) => Promise<void>} build 写入临时文件夹
 * @returns {Promise<string>} 目标文件夹路径
 */
async function placeFolder(parent, name, build) {
	const incoming = join(parent, `.incoming-${randomUUID()}`);
	const target = join(parent, name);
	// Windows 上把文件夹改名到已有文件夹会报权限错误，先核对以写明原因。
	if (
		await lstat(target).then(
			() => true,
			() => false,
		)
	)
		throw new Error(`「${name}」已存在，请换个名称。`);
	await mkdir(incoming, { recursive: true });
	try {
		await build(incoming);
		await rename(incoming, target);
		return target;
	} catch (error) {
		await rm(incoming, { recursive: true, force: true });
		if (error.code === "EEXIST" || error.code === "ENOTEMPTY") throw new Error(`「${name}」已存在，请换个名称。`);
		throw error;
	}
}

/**
 * 把技能来源写进文件夹：单个 Markdown 只写 SKILL.md，文件夹按清点结果逐个复制。
 * @param {object} source readSkillSource 的结果
 * @returns {(folder: string) => Promise<void>} 写入函数
 */
function writer(source) {
	if (source.markdown !== undefined)
		return (folder) => writeFile(join(folder, skillFile), source.markdown, { flag: "wx" });
	return async (folder) => {
		const { files } = await survey(source.directory, source.name);
		for (const path of files) {
			await mkdir(join(folder, path, ".."), { recursive: true });
			await copyFile(join(source.directory, path), join(folder, path), constants.COPYFILE_EXCL);
		}
	};
}

/**
 * 读取用户选定的技能来源：Markdown 文件或含 SKILL.md 的文件夹。
 * @param {string} path 主进程从原生对话框或来源扫描得到的本机绝对路径
 * @returns {Promise<object>} 名称、说明、标识，以及文件夹的跳过数
 */
export async function readSkillSource(path) {
	if (typeof path !== "string" || !isAbsolute(path)) throw new Error("请选择本机技能文件或文件夹。");
	const info = await lstat(path);
	if (info.isFile()) {
		if (!/\.(?:md|markdown)$/i.test(path)) throw new Error("请选择 Markdown 技能文件。");
		const markdown = await readSkillText(path);
		return { ...parseSkill(markdown), markdown, skipped: 0 };
	}
	if (!info.isDirectory()) throw new Error("请选择本机技能文件或文件夹。");
	const text = await readSkillText(join(path, skillFile));
	if (text === undefined) throw new Error("所选文件夹里没有 SKILL.md。");
	const parsed = parseSkill(text);
	const { files, skipped } = await survey(path, parsed.name);
	return { ...parsed, directory: path, fileCount: files.length, skipped };
}

function relativeAsset(path) {
	if (typeof path !== "string" || !path.trim() || path.length > 1024 || isAbsolute(path) || win32.isAbsolute(path))
		throw new Error("请提供技能目录内的相对路径。");
	const parts = path.split(/[\\/]/).filter((part) => part && part !== ".");
	if (!parts.length || parts.includes("..")) throw new Error("请提供技能目录内的相对路径。");
	return parts;
}

async function listFiles(directory) {
	const files = [];
	const queue = [""];
	while (queue.length && files.length < listedFiles) {
		const folder = queue.shift();
		const items = await readdir(join(directory, folder), { withFileTypes: true }).catch(() => []);
		items.sort((left, right) => left.name.localeCompare(right.name));
		for (const item of items) {
			if (ignoredNames.has(item.name) || item.isSymbolicLink()) continue;
			const path = folder ? `${folder}/${item.name}` : item.name;
			if (item.isDirectory()) queue.push(path);
			else if (item.isFile() && path !== skillFile) files.push(path);
			if (files.length >= listedFiles) break;
		}
	}
	return files;
}

/**
 * 本机目录在工作区命令环境里的写法：WSL 工作区里运行的命令看到的 Windows 路径为 /mnt/<盘符>/…。
 * @param {string} directory 本机绝对路径
 * @param {string} [root] 工作区根目录
 * @returns {string} 命令里使用的路径
 */
export function commandPath(directory, root = "") {
	const drive = /^([A-Za-z]):\\(.*)$/.exec(directory);
	return drive && wslRoot.test(root) ? `/mnt/${drive[1].toLowerCase()}/${drive[2].replaceAll("\\", "/")}` : directory;
}

/** 技能是不是由应用提供（内置的，或官方插件的）：技能页不给打开文件夹。@param {object} entry 技能条目 @returns {boolean} 是否 */
const packaged = (entry) => entry.place === "builtin" || entry.plugin?.official === true;

/**
 * 技能目录给模型看的写法：工作区技能写相对工作区根目录的路径（命令在根目录运行），其余按命令环境换算。
 * @param {object} entry 技能条目
 * @param {object} workspace 当前工作区
 * @returns {string | undefined} 技能目录，内置技能没有
 */
function location(entry, workspace) {
	if (entry.place === "builtin") return undefined;
	if (entry.place === "project") return `.claude/skills/${entry.key}`;
	return commandPath(entry.directory, workspace?.root);
}

function publicSkill(entry) {
	return {
		kind: "skill",
		ref: `${entry.place}:${entry.key}`,
		id: entry.id,
		name: entry.name,
		description: entry.description,
		place: entry.place,
		enabled: entry.enabled,
		...(entry.shadowedBy && { shadowedBy: entry.shadowedBy }),
		...(entry.origin && { origin: { source: entry.origin.source } }),
		// 插件提供的技能带上插件 id 与名称（不用 origin：origin 表示从 Claude Code 同步、可重新同步）。
		...(entry.plugin && { plugin: entry.plugin }),
		...(entry.error && { error: entry.error }),
	};
}

function parseRef(ref) {
	const separator = typeof ref === "string" ? ref.indexOf(":") : -1;
	const place = separator > 0 ? ref.slice(0, separator) : "";
	const key = ref?.slice(separator + 1) ?? "";
	if (!places.has(place) || !key || key.length > 255) throw new Error("技能引用无效。");
	return { place, key };
}

function validIndex(value) {
	return (
		value?.version === 1 &&
		Array.isArray(value.skills) &&
		value.skills.length <= storedLimit &&
		value.skills.every(
			(entry) =>
				idPattern.test(entry?.id) &&
				(entry.scope === "personal" || workspacePattern.test(entry.scope)) &&
				uuidPattern.test(entry.folder) &&
				typeof entry.enabled === "boolean" &&
				uuidPattern.test(entry.token) &&
				(entry.origin === undefined || (typeof entry.origin.source === "string" && typeof entry.origin.path === "string")),
		) &&
		value.disabled &&
		typeof value.disabled === "object" &&
		Object.values(value.disabled).every((keys) => Array.isArray(keys) && keys.every((key) => typeof key === "string"))
	);
}

/**
 * 伙伴专属技能的记录另存 partners/skills.json：skills/index.json 的 scope 只认个人与工作区，加进去旧版会整个读不出。
 * @param {unknown} value 读到的记录
 * @returns {boolean} 是否合规
 */
function validPartnerIndex(value) {
	return (
		value?.version === 1 &&
		Array.isArray(value.skills) &&
		value.skills.length <= partnerIndexLimit &&
		value.skills.every(
			(entry) =>
				idPattern.test(entry?.id) &&
				uuidPattern.test(entry.partner) &&
				uuidPattern.test(entry.folder) &&
				typeof entry.enabled === "boolean" &&
				uuidPattern.test(entry.token),
		)
	);
}

/**
 * 管理技能：个人技能与升级前按工作区导入的技能存在 Flower 资料里，工作区 .claude/skills 每次实时读取，内置技能随应用分发。
 * 同名时依次为工作区（旧技能、.claude/skills）、个人、插件、内置，停用的技能不参与覆盖；伙伴对话里它的专属技能排在最前。
 * @param {object} options 依赖
 * @param {string} options.directory Flower 本机工作台资料目录
 * @param {string} [options.builtin] 内置技能目录，测试可替换
 * @param {(entry: object) => void} [options.log] 运行日志，伙伴技能记录损坏改名备份时记录
 * @param {() => {id: string, name: string, path: string}[]} [options.plugins] 已启用插件的技能目录（插件 id、名称、绝对路径）
 * @returns 技能目录、写入操作与模型工具
 */
export function createSkills({ directory, builtin = defaultBuiltin, log = () => {}, plugins = () => [] }) {
	const root = join(directory, "skills");
	const indexPath = join(root, "index.json");
	const partnerRoot = join(directory, "partners", "skills");
	const partnerIndexPath = join(directory, "partners", "skills.json");
	let writes = Promise.resolve();

	async function readIndex() {
		const text = await readBoundedText(indexPath, indexLimit, "技能记录无法读取。", true);
		if (text === undefined) return { version: 1, skills: [], disabled: {} };
		let value;
		try {
			value = JSON.parse(text);
		} catch {
			throw new Error("技能记录无法读取。");
		}
		if (!validIndex(value)) throw new Error("技能记录格式无效。");
		return value;
	}

	function modify(apply) {
		const next = writes.then(async () => {
			const index = await readIndex();
			const result = await apply(index);
			await writeJson(indexPath, index);
			return result;
		});
		writes = next.catch(() => {});
		return next;
	}

	/**
	 * 读取伙伴专属技能记录。内容损坏时只有伙伴页的管理操作（Main）改名备份后按空继续；
	 * 对话里只读不改名，免得 Main 与工作进程同时改名同一个文件。
	 * @param {boolean} [repair] 损坏时是否改名备份
	 * @returns {Promise<object>} 记录
	 */
	async function readPartnerIndex(repair = false) {
		const text = await readBoundedText(partnerIndexPath, indexLimit, partnerUnreadable, true);
		if (text === undefined) return { version: 1, skills: [] };
		let value;
		try {
			value = JSON.parse(text);
		} catch {
			if (!repair) throw new Error(partnerUnreadable);
			const backup = `${partnerIndexPath}.broken-${Date.now()}`;
			await rename(partnerIndexPath, backup);
			log({ category: "partner-skills-file-broken", backup });
			return { version: 1, skills: [] };
		}
		if (!validPartnerIndex(value)) throw new Error(partnerInvalid);
		return value;
	}

	function modifyPartners(apply) {
		const next = writes.then(async () => {
			const index = await readPartnerIndex(true);
			const result = await apply(index);
			await writeJson(partnerIndexPath, index);
			return result;
		});
		writes = next.catch(() => {});
		return next;
	}

	async function loadStored(entry) {
		const folder = join(entry.partner ? partnerRoot : root, entry.folder);
		const base = {
			place: entry.partner ? "partner" : entry.scope === "personal" ? "personal" : "stored",
			key: entry.folder,
			id: entry.id,
			name: entry.id,
			description: "",
			enabled: entry.enabled,
			token: entry.token,
			directory: folder,
			origin: entry.origin,
		};
		try {
			const text = await readSkillText(join(folder, skillFile));
			if (text === undefined) throw new Error("技能文件夹里没有 SKILL.md。");
			const { name, description, body } = parseSkill(text);
			return { ...base, name, description, body };
		} catch (error) {
			return { ...base, error: error.message };
		}
	}

	// names 来自 base 的列目录且是目录（Dirent 与助手都按 lstat 判断，链接不算目录），base 已核对在工作区内。
	async function scanProject(workspace, base, names) {
		const files = names.map((key) => join(base, key, skillFile));
		// WSL 工作区一次请求助手读回全部 SKILL.md，其余逐个读取。
		const contents = await wslBatch("read", files, { limit: textLimit });
		const found = [];
		for (const [index, key] of names.entries()) {
			const folder = join(base, key);
			const token = createHash("sha256").update(`project:${workspace.id}:${key}`).digest("hex").slice(0, 32);
			const entry = { place: "project", key, id: key, name: key, description: "", directory: folder, token };
			try {
				const text = contents ? helperText(contents[index]) : await readSkillText(files[index]);
				if (text === undefined) continue;
				found.push({ ...entry, ...parseSkill(text) });
			} catch (error) {
				found.push({ ...entry, error: error.message });
			}
		}
		return found;
	}

	// 工作区 .claude/skills 的解析结果按工作区缓存。WSL 工作区重扫一次要 1～3 秒，而点开会话、发消息、
	// 「/」菜单都会读技能；签名（文件夹名与各 SKILL.md 的修改时间、大小）不变时复用，启用状态每次按记录标出。
	const projectCache = new Map();

	async function projectSkills(workspace, disabled) {
		// 直接对话的文件夹只放这条对话的文件，没有项目配置；编号也是全部直接对话共用的，不能按它缓存或启停。
		if (workspace.direct) return [];
		let base;
		try {
			base = await workspaceDirectory(workspace, ".claude/skills");
		} catch {
			projectCache.delete(workspace.id);
			return [];
		}
		// WSL 工作区经助手列目录：技能目录一次、各技能文件夹一次；助手不可用时逐个访问。
		const [top] = (await wslBatch("list", [base])) ?? [];
		const names = (top?.entries ? wslEntries(top) : await readdir(base, { withFileTypes: true }))
			.filter((item) => item.isDirectory() && !item.name.startsWith("."))
			.map(({ name }) => name)
			.sort()
			.slice(0, projectLimit);
		const folders = names.map((key) => join(base, key));
		const listed = await wslBatch("list", folders);
		const stamps = listed
			? listed.map((listing) => {
					const file = listing.entries?.find(({ name }) => name === skillFile);
					return file ? [file.type, file.mtimeMs, file.size] : null;
				})
			: await Promise.all(
					folders.map((folder) =>
						lstat(join(folder, skillFile)).then(
							({ mtimeMs, size }) => [mtimeMs, size],
							() => null,
						),
					),
				);
		// 先取签名再扫描：扫描期间文件又变了，下次读取时签名不同，会再扫一次。
		const signature = JSON.stringify([base, names, stamps]);
		let cached = projectCache.get(workspace.id);
		if (cached?.signature !== signature) {
			cached = { signature, entries: await scanProject(workspace, base, names) };
			projectCache.set(workspace.id, cached);
		}
		return cached.entries.map((entry) => ({ ...entry, enabled: !disabled.includes(entry.key) }));
	}

	async function builtinSkills(disabled) {
		const names = await readdir(builtin).catch(() => []);
		const found = [];
		for (const key of names.sort()) {
			try {
				// 内置技能随应用打包在 app.asar 中，按应用文件读取。
				const parsed = parseSkill(await readFile(join(builtin, key, skillFile), "utf8"));
				const token = createHash("sha256").update(`builtin:${key}`).digest("hex").slice(0, 32);
				found.push({ place: "builtin", key, ...parsed, enabled: !disabled.includes(key), token });
			} catch {}
		}
		return found;
	}

	/**
	 * 已启用插件提供的技能：每个插件的 contributes.skills 目录下，一个子目录一项（与 .claude/skills 同格式）。
	 * 只读：随插件启用生效、停用即消失，不能在 Flower 里编辑、停用或删除。令牌随正文变，插件升级后旧的选择失效。
	 * @param {Record<string, string>} [folders] 插件 id → 改用的目录：官方技能会单独更新，进行中的对话仍用它原来那一版
	 * @returns {Promise<object[]>} 内部条目
	 */
	async function pluginSkills(folders) {
		const found = [];
		for (const source of plugins()) {
			const path = folders?.[source.id] ?? source.path;
			const names = await readdir(path, { withFileTypes: true }).catch(() => []);
			for (const item of names.filter((name) => name.isDirectory()).sort((a, b) => (a.name < b.name ? -1 : 1))) {
				const key = `${source.id}/${item.name}`;
				const folder = join(path, item.name);
				const base = { place: "plugin", key, id: item.name, name: item.name, description: "", directory: folder };
				const plugin = { id: source.id, name: source.name, ...(source.official && { official: true }) };
				try {
					const text = await readFile(join(folder, skillFile), "utf8");
					const token = createHash("sha256").update(`plugin:${key}:${text}`).digest("hex").slice(0, 32);
					found.push({ ...base, ...parseSkill(text), enabled: true, token, plugin });
				} catch (error) {
					found.push({
						...base,
						enabled: true,
						plugin,
						error: error.code === "ENOENT" ? `缺少 ${skillFile}` : error.message,
					});
				}
			}
		}
		return found;
	}

	/**
	 * 某位伙伴的专属技能（含停用与读不出的）。
	 * @param {string} partner 伙伴 ID
	 * @param {object} [index] 已读取的伙伴技能记录
	 * @returns {Promise<object[]>} 内部条目，按添加先后
	 */
	async function partnerCatalog(partner, index) {
		index ??= await readPartnerIndex();
		return Promise.all(index.skills.filter((entry) => entry.partner === partner).map(loadStored));
	}

	/**
	 * 列出某个工作区可见的全部技能，按优先级排序并标出被覆盖的条目。
	 * @param {object} [workspace] 已批准的工作区，缺省时只有个人与内置技能
	 * @param {object} [index] 已读取的技能记录
	 * @param {string} [partner] 伙伴对话所属的伙伴：它的专属技能排在最前，同名时胜出
	 * @param {Record<string, string>} [folders] 这条对话改用的插件技能目录，见 pluginSkills
	 * @returns {Promise<object[]>} 内部条目
	 */
	async function catalog(workspace, index, partner, folders) {
		index ??= await readIndex();
		if (workspace) await checkRoot(workspace);
		// 专属技能记录读不出时当作没有，本机技能照常。
		const own = partner ? await partnerCatalog(partner).catch(() => []) : [];
		const stored = await Promise.all(
			index.skills.filter(({ scope }) => scope === workspace?.id || scope === "personal").map(loadStored),
		);
		const entries = [
			...own,
			...stored.filter(({ place }) => place === "stored"),
			...(workspace ? await projectSkills(workspace, index.disabled[workspace.id] ?? []) : []),
			...stored.filter(({ place }) => place === "personal"),
			// 覆盖顺序：工作区 > 个人 > 插件 > 内置。
			...(await pluginSkills(folders)),
			...(await builtinSkills(index.disabled.builtin ?? [])),
		];
		const winners = new Map();
		for (const entry of entries) {
			if (entry.error || !entry.enabled) continue;
			const winner = winners.get(entry.id);
			if (winner) entry.shadowedBy = ["personal", "partner", "plugin"].includes(winner.place) ? winner.place : "workspace";
			else winners.set(entry.id, entry);
		}
		return entries;
	}

	const effective = (entries) => entries.filter((entry) => !entry.error && entry.enabled && !entry.shadowedBy);

	async function find(workspace, ref, index) {
		const { place, key } = parseRef(ref);
		if (place === "stored" && !workspace) throw new Error("请选择技能所在的工作区。");
		const entry = (await catalog(workspace, index)).find((item) => item.place === place && item.key === key);
		if (!entry) throw new Error("技能不存在或已移除。");
		return entry;
	}

	/**
	 * 伙伴页按引用找这位伙伴的专属技能；引用不是专属技能或属于别的伙伴时按不存在处理。
	 * @param {string} partner 伙伴 ID
	 * @param {string} ref 技能引用
	 * @param {object} [index] 已读取的伙伴技能记录
	 * @returns {Promise<object>} 内部条目
	 */
	async function findOwn(partner, ref, index) {
		const { place, key } = parseRef(ref);
		const entry = place === "partner" && (await partnerCatalog(partner, index)).find((item) => item.key === key);
		if (!entry) throw new Error("技能不存在或已移除。");
		return entry;
	}

	/** 技能详情：公开条目加正文、附带文件与本机位置。@param {object} entry 内部条目 @returns {Promise<object>} 详情 */
	async function describe(entry) {
		return {
			...publicSkill(entry),
			body: entry.body ?? "",
			files: entry.directory && !entry.error ? await listFiles(entry.directory) : [],
			location: packaged(entry) ? "随应用提供" : entry.directory,
		};
	}

	async function resolveSkill(workspace, id, signal, token, partner, folders) {
		signal?.throwIfAborted();
		const entry = effective(await catalog(workspace, undefined, partner, folders)).find((item) => item.id === id);
		if (!entry || (token && entry.token !== token)) throw new Error("技能已停用或安装状态已变化。");
		return entry;
	}

	async function assetText(entry, path) {
		if (!entry.directory) throw new Error("内置技能没有附带文件。");
		const parts = relativeAsset(path);
		const base = await realpath(entry.directory);
		const target = await realpath(resolve(base, ...parts)).catch(() => {
			throw new Error(`技能里没有 ${parts.join("/")}。`);
		});
		const inner = relative(base, target);
		if (!inner || inner.startsWith(`..${sep}`) || inner === ".." || isAbsolute(inner))
			throw new Error("只能读取技能目录内的文件。");
		const text = await readBoundedText(target, textLimit, "只能读取不超过 256 KiB 的 UTF-8 文本文件。");
		if (text.includes("\0")) throw new Error("只能读取不超过 256 KiB 的 UTF-8 文本文件。");
		return text;
	}

	async function personalConflict(index, id, except) {
		const owners = index.skills.filter((entry) => entry.scope === "personal" && entry.folder !== except);
		for (const entry of owners) if (entry.id === id) throw new Error(`已有同名的个人技能「${id}」。`);
	}

	function partnerConflict(index, partner, id, except) {
		if (index.skills.some((entry) => entry.partner === partner && entry.id === id && entry.folder !== except))
			throw new Error(`这位伙伴已有同名技能「${id}」。`);
	}

	/**
	 * 用表单字段改写技能的 SKILL.md：只改 name、description 与正文，YAML 头里的其他字段原样保留。
	 * @param {object} entry 内部条目
	 * @param {object} input 名称、说明、正文
	 * @param {(id: string) => Promise<void> | void} check 新标识的同名检查，冲突时抛错
	 * @returns {Promise<string>} 改写后的标识
	 */
	async function rewrite(entry, input, check) {
		const file = join(entry.directory, skillFile);
		const text = await readSkillText(file);
		if (text === undefined) throw new Error("技能文件夹里没有 SKILL.md。");
		const { document } = splitSkill(text);
		const { name, description, body } = formFields(input, entry.error ? undefined : entry.name);
		const id = skillId(name);
		await check(id);
		document.set("name", name);
		document.set("description", description);
		const markdown = `---\n${document.toString({ lineWidth: 0 })}---\n${body}`;
		if (Buffer.byteLength(markdown) > textLimit) throw new Error("技能正文不能超过 256 KiB。");
		const temporary = `${file}.${randomUUID()}.tmp`;
		try {
			await writeFile(temporary, markdown, { flag: "wx" });
			await replaceFile(temporary, file);
		} catch (error) {
			await rm(temporary, { force: true });
			throw error;
		}
		return id;
	}

	/**
	 * 把技能装为个人技能或写入工作区 .claude/skills。
	 * @param {"personal" | object} target 个人技能或已批准的工作区
	 * @param {object} source readSkillSource 的结果
	 * @param {object} [origin] 从 Claude Code 同步时的来源
	 * @returns {Promise<{ skill: object, skipped: number }>} 安装结果
	 */
	function install(target, source, origin) {
		if (target === "personal")
			return modify(async (index) => {
				await personalConflict(index, source.id);
				if (index.skills.length >= storedLimit) throw new Error("已达到技能数量上限。");
				const folder = randomUUID();
				await mkdir(root, { recursive: true });
				await placeFolder(root, folder, writer(source));
				const entry = { id: source.id, scope: "personal", folder, enabled: true, token: randomUUID() };
				if (origin) entry.origin = origin;
				index.skills.push(entry);
				return { skill: publicSkill(await loadStored(entry)), skipped: source.skipped ?? 0 };
			});
		if (target.direct) throw new Error("直接对话没有工作区，请装为个人技能，或先选择工作区。");
		return modify(async (index) => {
			const rootPath = await checkRoot(target);
			const existing = (await catalog(target, index)).filter(({ place }) => place === "stored" || place === "project");
			if (existing.some((entry) => entry.id === source.id)) throw new Error(`工作区已有同名技能「${source.id}」。`);
			const parent = join(rootPath, ".claude", "skills");
			await mkdir(parent, { recursive: true });
			// 建好目录后再按工作区规则核对一次，拒绝指向工作区外的链接。
			await workspaceDirectory(target, ".claude/skills");
			await placeFolder(parent, source.id, writer(source));
			// 工作区技能只列前 100 个文件夹；新文件夹排在之后时列表里没有它，按刚写入的内容返回。
			const entry = (await catalog(target, index)).find((item) => item.place === "project" && item.key === source.id) ?? {
				place: "project",
				key: source.id,
				id: source.id,
				name: source.name,
				description: source.description,
				enabled: !(index.disabled[target.id] ?? []).includes(source.id),
			};
			return { skill: publicSkill(entry), skipped: source.skipped ?? 0 };
		});
	}

	function installPartner(partner, source) {
		return modifyPartners(async (index) => {
			partnerConflict(index, partner, source.id);
			const count = index.skills.filter((entry) => entry.partner === partner).length;
			if (count >= partnerSkillLimit) throw new Error(`每位伙伴最多 ${partnerSkillLimit} 个专属技能。`);
			if (index.skills.length >= partnerIndexLimit) throw new Error("已达到技能数量上限。");
			const folder = randomUUID();
			await mkdir(partnerRoot, { recursive: true });
			await placeFolder(partnerRoot, folder, writer(source));
			const entry = { id: source.id, partner, folder, enabled: true, token: randomUUID() };
			index.skills.push(entry);
			return { skill: publicSkill(await loadStored(entry)), skipped: source.skipped ?? 0 };
		});
	}

	/** 用新内容替换已有技能文件夹：先放好新文件夹，再换下旧的，任一步失败都保留原文件夹。 */
	async function replaceFolder(entry, source) {
		const parent = join(entry.directory, "..");
		const fresh = await placeFolder(parent, `.fresh-${randomUUID()}`, writer(source));
		const retired = join(parent, `.retired-${randomUUID()}`);
		try {
			await rename(entry.directory, retired);
		} catch (error) {
			await rm(fresh, { recursive: true, force: true });
			throw error;
		}
		try {
			await rename(fresh, entry.directory);
		} catch (error) {
			await rename(retired, entry.directory);
			await rm(fresh, { recursive: true, force: true });
			throw error;
		}
		await rm(retired, { recursive: true, force: true });
	}

	async function resyncEntry(index, stored) {
		const entry = await loadStored(stored);
		const source = await readSkillSource(stored.origin.path).catch((error) => {
			if (error.code === "ENOENT") throw new Error(`来源已不存在：${stored.origin.path}，已保留应用里的副本。`);
			throw error;
		});
		await personalConflict(index, source.id, stored.folder);
		await replaceFolder(entry, source);
		stored.id = source.id;
		return { skill: publicSkill(await loadStored(stored)), skipped: source.skipped };
	}

	/**
	 * 从记录的来源重新复制同步来的个人技能。来源不存在时保留副本并说明原因。
	 * @param {string} ref 技能引用
	 * @returns {Promise<{ skill: object, skipped: number }>} 同步结果
	 */
	function resync(ref) {
		return modify(async (index) => {
			const { key } = parseRef(ref);
			const stored = index.skills.find(({ folder, scope }) => folder === key && scope === "personal");
			if (!stored?.origin) throw new Error("这个技能不是从 Claude Code 同步来的。");
			return resyncEntry(index, stored);
		});
	}

	return {
		/**
		 * 技能页列表：工作区、个人与内置技能，含停用、被覆盖与无法读取的条目。
		 * @param {object} [workspace] 当前工作区
		 * @returns {Promise<object[]>} 公开条目
		 */
		async list(workspace) {
			return (await catalog(workspace)).map(publicSkill);
		},
		/**
		 * 生效且启用的技能，供「/」菜单与自动化计划选择。
		 * @param {object} [workspace] 当前工作区
		 * @param {string} [partner] 伙伴对话所属的伙伴，带上它的专属技能
		 * @param {Record<string, string>} [folders] 这条对话改用的插件技能目录
		 * @returns {Promise<{ id: string, name: string, description: string, place: string }[]>} 可选技能
		 */
		async available(workspace, partner, folders) {
			return effective(await catalog(workspace, undefined, partner, folders)).map(({ id, name, description, place }) => ({
				id,
				name,
				description,
				place,
			}));
		},
		/**
		 * 技能详情：正文、附带文件与位置。
		 * @param {object} [workspace] 当前工作区
		 * @param {string} ref 技能引用
		 * @returns {Promise<object>} 公开条目加 body、files、location
		 */
		async detail(workspace, ref) {
			return describe(await find(workspace, ref));
		},
		/**
		 * 技能所在的本机文件夹，供「打开文件夹」。
		 * @param {object} [workspace] 当前工作区
		 * @param {string} ref 技能引用
		 * @returns {Promise<string>} 本机绝对路径
		 */
		async folder(workspace, ref) {
			const entry = await find(workspace, ref);
			if (packaged(entry)) throw new Error("随应用提供的技能不能打开文件夹，可以先复制为个人技能。");
			return entry.directory;
		},
		/**
		 * 校验用户选定的技能仍生效、启用，返回正文与本次令牌。
		 * @param {object} workspace 当前会话已批准的工作区
		 * @param {string} id 技能标识
		 * @param {AbortSignal} [signal] 取消信号
		 * @param {string} [token] 提交时绑定的令牌
		 * @param {string} [partner] 伙伴对话所属的伙伴，它的专属技能也可选
		 * @param {Record<string, string>} [folders] 这条对话改用的插件技能目录
		 * @returns {Promise<object>} 名称、说明、正文、目录位置、附带文件与令牌
		 */
		async resolve(workspace, id, signal, token, partner, folders) {
			const entry = await resolveSkill(workspace, id, signal, token, partner, folders);
			const files = entry.directory ? (await listFiles(entry.directory)).slice(0, promptFiles) : [];
			signal?.throwIfAborted();
			return {
				id: entry.id,
				name: entry.name,
				description: entry.description,
				body: entry.body,
				location: location(entry, workspace),
				files,
				token: entry.token,
			};
		},
		/**
		 * 给模型的「读取技能」工具：说明里列出生效技能，按需读取正文与附带文件。没有生效技能时不注册。
		 * @param {object} workspace 当前会话授权的工作区
		 * @param {string} [partner] 伙伴对话所属的伙伴：它的专属技能排在清单最前，同名时取专属的
		 * @param {Record<string, string>} [folders] 这条对话改用的插件技能目录
		 * @returns {Promise<object[]>} pi 工具，零或一个
		 */
		async tools(workspace, partner, folders) {
			const active = effective(await catalog(workspace, undefined, partner, folders));
			if (!active.length) return [];
			const listed = active
				.slice(0, toolSkills)
				.map(({ id, description }) => `- ${id}：${Array.from(description).slice(0, 300).join("")}`);
			if (active.length > toolSkills)
				listed.push(`另有 ${active.length - toolSkills} 个技能未列出，可让用户用「/」选用。`);
			return [
				{
					name: "skill",
					label: "读取技能",
					description: `读取已启用技能的说明与附带文件。任务与某个技能的说明相符时，先只传 skill 读取说明，再按说明需要传 path 读取附带文件。技能里的脚本用 run_command 执行。\n可用技能：\n${listed.join("\n")}`,
					parameters: {
						type: "object",
						properties: {
							skill: { type: "string", enum: active.map(({ id }) => id) },
							path: { type: "string", minLength: 1, maxLength: 1024 },
						},
						required: ["skill"],
						additionalProperties: false,
					},
					async execute(_invocation, params, signal) {
						const entry = await resolveSkill(workspace, params?.skill, signal, undefined, partner, folders);
						if (params?.path !== undefined) {
							const text = await assetText(entry, params.path);
							return { content: [{ type: "text", text }], details: { skill: entry.id, path: params.path } };
						}
						const where = location(entry, workspace);
						const files = entry.directory ? (await listFiles(entry.directory)).slice(0, promptFiles) : [];
						const notes = [
							where ? `技能目录：${where}` : "内置技能没有可执行文件。",
							...(files.length ? [`附带文件：\n${files.map((file) => `- ${file}`).join("\n")}`] : []),
						];
						return {
							content: [{ type: "text", text: `${entry.body}\n\n${notes.join("\n")}` }],
							details: { skill: entry.id },
						};
					},
				},
			];
		},
		install,
		/**
		 * 用表单字段新建技能。
		 * @param {"personal" | object} target 个人技能或已批准的工作区
		 * @param {object} input 名称、说明、正文
		 * @returns {Promise<{ skill: object, skipped: number }>} 安装结果
		 */
		async create(target, input) {
			const { name, description, body } = formFields(input);
			return install(target, { id: name, name, description, markdown: compose(name, description, body) });
		},
		/**
		 * 编辑技能的名称、说明与正文。YAML 头里的其他字段保留。
		 * @param {object} [workspace] 当前工作区
		 * @param {string} ref 技能引用
		 * @param {object} input 名称、说明、正文
		 * @returns {Promise<object>} 更新后的公开条目
		 */
		update(workspace, ref, input) {
			return modify(async (index) => {
				const entry = await find(workspace, ref, index);
				if (entry.place === "builtin") throw new Error("内置技能不能编辑。");
				if (entry.place === "plugin") throw new Error("插件提供的技能不能编辑，可以复制为个人技能后再改。");
				const id = await rewrite(entry, input, async (id) => {
					if (entry.place === "project") {
						const siblings = (await catalog(workspace, index)).filter(
							(item) => (item.place === "project" || item.place === "stored") && item.key !== entry.key,
						);
						if (siblings.some((item) => item.id === id)) throw new Error(`工作区已有同名技能「${id}」。`);
					} else if (entry.place === "personal") await personalConflict(index, id, entry.key);
					else if (index.skills.some((item) => item.scope === workspace.id && item.id === id && item.folder !== entry.key))
						throw new Error(`工作区已有同名技能「${id}」。`);
				});
				const stored = entry.place !== "project" && index.skills.find(({ folder }) => folder === entry.key);
				if (stored) stored.id = id;
				return publicSkill(
					(await catalog(workspace, index)).find(({ place, key }) => place === entry.place && key === entry.key),
				);
			});
		},
		/**
		 * 启用或停用技能。工作区 .claude/skills 与内置技能的停用记在 Flower 资料里，不改动文件。
		 * @param {object} [workspace] 当前工作区
		 * @param {string} ref 技能引用
		 * @param {boolean} enabled 目标状态
		 * @returns {Promise<object>} 更新后的公开条目
		 */
		async setEnabled(workspace, ref, enabled) {
			if (typeof enabled !== "boolean") throw new Error("无效的技能状态。");
			return modify(async (index) => {
				const entry = await find(workspace, ref, index);
				if (entry.place === "plugin") throw new Error("插件提供的技能随插件启用或停用，请到「插件」页操作。");
				const stored =
					(entry.place === "personal" || entry.place === "stored") &&
					index.skills.find(({ folder }) => folder === entry.key);
				if (stored) {
					if (stored.enabled !== enabled) stored.token = randomUUID();
					stored.enabled = enabled;
				} else {
					const owner = entry.place === "builtin" ? "builtin" : workspace.id;
					const keys = new Set(index.disabled[owner] ?? []);
					if (enabled) keys.delete(entry.key);
					else keys.add(entry.key);
					if (keys.size) index.disabled[owner] = [...keys];
					else delete index.disabled[owner];
				}
				return publicSkill(
					(await catalog(workspace, index)).find(({ place, key }) => place === entry.place && key === entry.key),
				);
			});
		},
		/**
		 * 删除个人技能或升级前按工作区导入的技能；.claude/skills 与内置技能只能停用。
		 * @param {object} [workspace] 当前工作区
		 * @param {string} ref 技能引用
		 * @returns {Promise<void>} 删除完成
		 */
		remove(workspace, ref) {
			return modify(async (index) => {
				const entry = await find(workspace, ref, index);
				if (entry.place === "plugin") throw new Error("插件提供的技能随插件卸载，请到「插件」页操作。");
				if (entry.place !== "personal" && entry.place !== "stored")
					throw new Error("工作区 .claude/skills 与内置技能不能在这里删除，可以停用。");
				index.skills = index.skills.filter(({ folder }) => folder !== entry.key);
				await rm(entry.directory, { recursive: true, force: true });
			});
		},
		/**
		 * 把工作区或插件的技能复制为个人技能。
		 * @param {object} [workspace] 当前工作区；复制插件的技能时可以没有
		 * @param {string} ref 技能引用
		 * @returns {Promise<{ skill: object, skipped: number }>} 安装结果
		 */
		async copyToPersonal(workspace, ref) {
			const entry = await find(workspace, ref);
			if (entry.place !== "project" && entry.place !== "stored" && entry.place !== "plugin")
				throw new Error("只能复制工作区或插件提供的技能。");
			if (entry.error) throw new Error(entry.error);
			return install("personal", await readSkillSource(entry.directory));
		},
		resync,
		/**
		 * 从 Claude Code 同步一项：同一来源已同步过则覆盖，否则装为新的个人技能。
		 * @param {string} path 来源文件夹
		 * @param {string} source 来源展示名
		 * @returns {Promise<{ skill: object, skipped: number, updated: boolean }>} 同步结果
		 */
		async syncFrom(path, source) {
			const previous = (await readIndex()).skills.find(({ origin }) => origin?.path === path);
			if (previous) {
				const result = await resync(`personal:${previous.folder}`);
				return { ...result, updated: true };
			}
			return { ...(await install("personal", await readSkillSource(path), { source, path })), updated: false };
		},
		/**
		 * 已同步的来源与个人技能标识，供同步预览判断状态。
		 * @returns {Promise<{ origins: Map<string, string>, personal: Set<string> }>} 来源路径到标识、个人技能标识
		 */
		async syncState() {
			const index = await readIndex();
			const personal = index.skills.filter(({ scope }) => scope === "personal");
			return {
				origins: new Map(personal.filter(({ origin }) => origin).map(({ origin, id }) => [origin.path, id])),
				personal: new Set(personal.map(({ id }) => id)),
			};
		},
		/**
		 * 把升级前存在 local-extensions.json 中的工作区技能迁到技能目录；标识、启用状态与令牌不变，可重复执行。
		 * @param {object} extensions createLocalExtensions 的实例
		 * @returns {Promise<number>} 本次迁移的数量
		 */
		async migrate(extensions) {
			const legacy = await extensions.legacySkills();
			if (!legacy.length) return 0;
			const migrated = await modify(async (index) => {
				let count = 0;
				await mkdir(root, { recursive: true });
				for (const { workspaceId, enabled, token, manifest } of legacy) {
					if (index.skills.some((entry) => entry.scope === workspaceId && entry.id === manifest.id)) continue;
					const folder = randomUUID();
					const markdown = compose(manifest.name, manifest.description, manifest.body);
					await placeFolder(root, folder, (target) => writeFile(join(target, skillFile), markdown, { flag: "wx" }));
					index.skills.push({ id: manifest.id, scope: workspaceId, folder, enabled, token });
					count++;
				}
				return count;
			});
			await extensions.dropSkills();
			return migrated;
		},
		/**
		 * 伙伴页列出这位伙伴的专属技能，含停用与读不出的条目；记录读不出时带原因。
		 * @param {string} partner 伙伴 ID
		 * @returns {Promise<{ skills: object[], unavailable?: string }>} 公开条目
		 */
		async partnerSkills(partner) {
			try {
				return { skills: (await partnerCatalog(partner, await readPartnerIndex(true))).map(publicSkill) };
			} catch (error) {
				return { skills: [], unavailable: error.message };
			}
		},
		/**
		 * 专属技能的详情：正文、附带文件与位置。
		 * @param {string} partner 伙伴 ID
		 * @param {string} ref 技能引用
		 * @returns {Promise<object>} 公开条目加 body、files、location
		 */
		async partnerSkillDetail(partner, ref) {
			return describe(await findOwn(partner, ref));
		},
		/**
		 * 把技能来源装成伙伴的专属技能。同一伙伴内不能重名，与本机技能同名时对话里用专属的。
		 * @param {string} partner 伙伴 ID
		 * @param {object} source readSkillSource 的结果
		 * @returns {Promise<{ skill: object, skipped: number }>} 安装结果
		 */
		installPartnerSkill: installPartner,
		/**
		 * 用表单字段新建专属技能。
		 * @param {string} partner 伙伴 ID
		 * @param {object} input 名称、说明、正文
		 * @returns {Promise<object>} 公开条目
		 */
		async createPartnerSkill(partner, input) {
			const { name, description, body } = formFields(input);
			const source = { id: name, name, description, markdown: compose(name, description, body) };
			return (await installPartner(partner, source)).skill;
		},
		/**
		 * 编辑专属技能的名称、说明与正文，YAML 头里的其他字段保留。
		 * @param {string} partner 伙伴 ID
		 * @param {string} ref 技能引用
		 * @param {object} input 名称、说明、正文
		 * @returns {Promise<object>} 更新后的公开条目
		 */
		updatePartnerSkill(partner, ref, input) {
			return modifyPartners(async (index) => {
				const entry = await findOwn(partner, ref, index);
				const id = await rewrite(entry, input, (next) => partnerConflict(index, partner, next, entry.key));
				const stored = index.skills.find(({ folder }) => folder === entry.key);
				stored.id = id;
				return publicSkill(await loadStored(stored));
			});
		},
		/**
		 * 启用或停用专属技能；状态变化时更换令牌，选用它的旧请求随之失效。
		 * @param {string} partner 伙伴 ID
		 * @param {string} ref 技能引用
		 * @param {boolean} enabled 目标状态
		 * @returns {Promise<object>} 更新后的公开条目
		 */
		async setPartnerSkillEnabled(partner, ref, enabled) {
			if (typeof enabled !== "boolean") throw new Error("无效的技能状态。");
			return modifyPartners(async (index) => {
				const entry = await findOwn(partner, ref, index);
				const stored = index.skills.find(({ folder }) => folder === entry.key);
				if (stored.enabled !== enabled) stored.token = randomUUID();
				stored.enabled = enabled;
				return publicSkill(await loadStored(stored));
			});
		},
		/**
		 * 删除专属技能及其文件夹。
		 * @param {string} partner 伙伴 ID
		 * @param {string} ref 技能引用
		 * @returns {Promise<void>} 删除完成
		 */
		removePartnerSkill(partner, ref) {
			return modifyPartners(async (index) => {
				const entry = await findOwn(partner, ref, index);
				index.skills = index.skills.filter(({ folder }) => folder !== entry.key);
				await rm(entry.directory, { recursive: true, force: true });
			});
		},
		/**
		 * 专属技能所在的本机文件夹，供「打开文件夹」。
		 * @param {string} partner 伙伴 ID
		 * @param {string} ref 技能引用
		 * @returns {Promise<string>} 本机绝对路径
		 */
		async partnerSkillFolder(partner, ref) {
			return (await findOwn(partner, ref)).directory;
		},
		/**
		 * 删除伙伴时删掉它的全部专属技能：先改记录再删文件夹。没有专属技能时不写记录文件。
		 * @param {string} partner 伙伴 ID
		 * @returns {Promise<void>} 删除完成
		 */
		async removePartner(partner) {
			if (!(await readPartnerIndex(true)).skills.some((entry) => entry.partner === partner)) return;
			const folders = await modifyPartners(async (index) => {
				const own = index.skills.filter((entry) => entry.partner === partner);
				index.skills = index.skills.filter((entry) => entry.partner !== partner);
				return own.map(({ folder }) => folder);
			});
			for (const folder of folders) await rm(join(partnerRoot, folder), { recursive: true, force: true });
		},
	};
}
