import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseDocument, stringify } from "yaml";
import { readBoundedText } from "./local-extensions.mjs";
import { helperText } from "./skills.mjs";
import { replaceFile, writeJson } from "./storage.mjs";
import { checkRoot, workspaceDirectory } from "./workspace.mjs";
import { wslBatch, wslEntries } from "./wsl-helper.mjs";

const textLimit = 256 * 1024;
const promptLimit = 16000;
const personalLimit = 100;
const projectLimit = 50;
/** 交给模型的角色上限：子代理工具的说明逐个列出角色，太多会挤占上下文。 */
const toolAgents = 30;
const indexLimit = 1024 * 1024;
const namePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const personalFile = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}\.md$/;
const places = new Set(["personal", "project", "builtin"]);
const readMessage = "子代理文件须为不超过 256 KiB 的普通 UTF-8 文本。";
// Claude Code 的工具名按类别换算成 Flower 的工具范围。
const writeTools = ["Edit", "Write", "MultiEdit", "NotebookEdit", "Bash"];
const webTools = ["WebFetch", "WebSearch"];
const timeouts = [10, 30, 60, 120];

/** 运行策略缺省值：与运行时缺省的同时运行上限、单批超时一致，允许后台。 */
export const defaultAgentRuntime = Object.freeze({ maxConcurrent: 4, timeoutMinutes: 30, background: true });

/**
 * 内置角色。说明以中文名开头，模型向用户提及时沿用，不写英文角色名；只有执行角色可以修改文件和运行命令。
 * 只读或可写、联网与 MCP 固定，用户只能停用、改模型、覆盖提示词。
 */
export const builtinAgents = Object.freeze([
	{
		name: "scout",
		label: "调研",
		description:
			"调研子代理（向用户提及时这样称呼）：只读，查找、搜索并读取工作区文件与对话附件，整理事实与来源，不修改文件、不运行命令",
		prompt:
			"你的角色是调研：查找、搜索并读取相关文件、工作表和附件，整理事实并列出来源。只读取，不修改文件、不运行命令。",
		scope: { write: false, web: true, mcp: true },
	},
	{
		name: "reviewer",
		label: "核对",
		description:
			"核对子代理（向用户提及时这样称呼）：只读，对照资料与代码核实数据和结论，列出差异、问题和依据，不修改文件、不运行命令",
		prompt: "你的角色是核对：对照资料逐项核实数据与结论，列出差异、问题及依据。只读取，不修改文件、不运行命令。",
		scope: { write: false, web: true, mcp: true },
	},
	{
		name: "worker",
		label: "执行",
		description:
			"执行子代理（向用户提及时这样称呼）：按任务完成工作，可以编辑文件、运行命令、生成报告或分析表，修改与命令经用户的权限设置审批",
		prompt: "你的角色是执行：按任务完成工作，需要时编辑文件、运行命令（如跑测试）或交付报告；修改与命令以用户批准为准。",
		scope: { write: true, web: true, mcp: true },
	},
]);

const collapse = (text) => text.replace(/\s+/gu, " ").trim();

function boundedText(text, limit) {
	return typeof text === "string" && Boolean(text.trim()) && text.length <= limit && !/[\p{Cc}\p{Cf}]/u.test(text);
}

/**
 * 提示词的口径：多行文字，去掉首尾空白后非空，不超过 16000 字，不含 \0。表单保存与读取记录共用，两边一致。
 * @param {unknown} text 提示词
 * @returns {boolean} 是否有效
 */
function validPrompt(text) {
	return typeof text === "string" && Boolean(text.trim()) && text.length <= promptLimit && !text.includes("\0");
}

function splitAgent(markdown) {
	const sections = /^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)([\s\S]*)$/u.exec(markdown);
	if (!sections) throw new Error("子代理文件须以 YAML 头部声明 name 和 description，并包含提示词正文。");
	let document;
	try {
		document = parseDocument(sections[1], { schema: "core", uniqueKeys: true, strict: true });
		if (document.errors.length || document.warnings.length) throw new Error();
	} catch {
		throw new Error("子代理文件的 YAML 头部无效。");
	}
	return { document, body: sections[2] };
}

function toolList(value, field) {
	if (value === undefined || value === null) return undefined;
	if (typeof value === "string")
		return value
			.split(",")
			.map((item) => item.trim())
			.filter(Boolean);
	if (Array.isArray(value) && value.every((item) => typeof item === "string"))
		return value.map((item) => item.trim()).filter(Boolean);
	throw new Error(`子代理文件的 ${field} 须为逗号分隔的文字或文字列表。`);
}

/**
 * 把 Claude Code 的 tools 与 disallowedTools 换算成工具范围。没写 tools 时视为全部工具；
 * disallowedTools 列了某一类中的任一工具时整类关闭，宁可少给也不多给。
 * @param {string[] | undefined} tools 允许的工具
 * @param {string[]} [disallowed] 禁用的工具
 * @returns {{ write: boolean, web: boolean, mcp: boolean }} 工具范围
 */
export function toolScope(tools, disallowed = []) {
	const has = (list, names) => list.some((name) => names.includes(name));
	const mcp = (list) => list.some((name) => name.startsWith("mcp__"));
	const scope = tools ? { write: has(tools, writeTools), web: has(tools, webTools), mcp: mcp(tools) } : undefined;
	return {
		write: (scope?.write ?? true) && !has(disallowed, writeTools),
		web: (scope?.web ?? true) && !has(disallowed, webTools),
		mcp: (scope?.mcp ?? true) && !mcp(disallowed),
	};
}

/**
 * 工具范围写回文件时的 tools：读取类总有，按范围加上写入、联网与 MCP。
 * @param {{ write: boolean, web: boolean, mcp: boolean }} scope 工具范围
 * @returns {string} 逗号分隔的 Claude Code 工具名
 */
export function toolsText(scope) {
	return [
		"Read",
		"Grep",
		"Glob",
		...(scope.write ? ["Edit", "Write", "Bash"] : []),
		...(scope.web ? webTools : []),
		...(scope.mcp ? ["mcp__*"] : []),
	].join(", ");
}

/**
 * 解析 Claude Code 格式的子代理文件：YAML 头取 name、description、tools、disallowedTools，正文为提示词；其余字段不认，原样留在文件里。
 * @param {string} markdown 文件全文
 * @returns {{ name: string, description: string, prompt: string, scope: object }} 角色内容
 */
export function parseAgent(markdown) {
	const { document, body } = splitAgent(markdown);
	const data = document.toJS();
	if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("子代理文件的 YAML 头部无效。");
	if (typeof data.name !== "string" || typeof data.description !== "string")
		throw new Error("子代理文件须声明文字类型的 name 和 description。");
	const name = data.name.trim();
	const description = collapse(data.description);
	if (!(name.length <= 64 && namePattern.test(name)))
		throw new Error("子代理名称只能用小写英文、数字和连字符，最多 64 个字符。");
	if (!boundedText(description, 1024)) throw new Error("子代理说明最多 1024 个字符，且不能为空。");
	const prompt = body.trim();
	if (!prompt || prompt.includes("\0")) throw new Error("子代理的提示词正文不能为空。");
	if (prompt.length > promptLimit) throw new Error(`子代理的提示词最多 ${promptLimit} 个字符。`);
	const scope = toolScope(toolList(data.tools, "tools"), toolList(data.disallowedTools, "disallowedTools"));
	return { name, description, prompt, scope };
}

function validModel(value) {
	return (
		typeof value?.serviceId === "string" &&
		Boolean(value.serviceId) &&
		value.serviceId.length <= 200 &&
		typeof value.modelId === "string" &&
		Boolean(value.modelId) &&
		value.modelId.length <= 200
	);
}

/**
 * 校验运行策略：同时运行 1～4、单批超时为 10、30、60、120 分钟之一、是否允许后台。
 * @param {unknown} value 设置
 * @returns {{ maxConcurrent: number, timeoutMinutes: number, background: boolean }} 运行策略
 */
export function agentRuntime(value) {
	const { maxConcurrent, timeoutMinutes, background } = value ?? {};
	if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 4)
		throw new Error("同时运行的子代理须为 1 到 4 个。");
	if (!timeouts.includes(timeoutMinutes)) throw new Error("单批超时只能选 10、30、60 或 120 分钟。");
	if (typeof background !== "boolean") throw new Error("请选择是否允许后台运行。");
	return { maxConcurrent, timeoutMinutes, background };
}

function validIndex(value) {
	if (value?.version !== 1 || !Array.isArray(value.personal) || value.personal.length > personalLimit) return false;
	const personal = value.personal.every(
		(entry) =>
			personalFile.test(entry?.file) &&
			(entry.origin === undefined || (typeof entry.origin.source === "string" && typeof entry.origin.path === "string")),
	);
	const settings =
		value.settings &&
		typeof value.settings === "object" &&
		Object.values(value.settings).every(
			(item) =>
				item &&
				typeof item === "object" &&
				(item.enabled === undefined || item.enabled === false) &&
				(item.model === undefined || validModel(item.model)) &&
				(item.prompt === undefined || validPrompt(item.prompt)),
		);
	if (!personal || !settings) return false;
	if (value.runtime === undefined) return true;
	try {
		agentRuntime(value.runtime);
		return true;
	} catch {
		return false;
	}
}

/**
 * 校验表单字段。内置角色只收提示词与模型；其余还要名称、说明与工具范围。
 * @param {object} input 表单字段
 * @param {boolean} builtin 是否为内置角色
 * @returns {object} 规范化后的字段；model 为 null 表示跟随主会话
 */
function formFields(input, builtin) {
	const prompt = typeof input?.prompt === "string" ? input.prompt.replace(/\r\n?/g, "\n").trim() : "";
	if (prompt.length > promptLimit) throw new Error(`提示词最多 ${promptLimit} 个字符。`);
	if (!validPrompt(prompt)) throw new Error("请填写提示词。");
	const model = input?.model ?? null;
	if (model !== null && !validModel(model)) throw new Error("请选择有效的模型。");
	const fields = { prompt, model: model && { serviceId: model.serviceId, modelId: model.modelId } };
	if (builtin) return fields;
	const name = typeof input?.name === "string" ? input.name.trim() : "";
	const description = typeof input?.description === "string" ? collapse(input.description) : "";
	if (!(name.length <= 64 && namePattern.test(name)))
		throw new Error("名称只能用小写英文、数字和连字符，最多 64 个字符。");
	if (!boundedText(description, 1024)) throw new Error("请填写说明，最多 1024 个字符。");
	const scope = input?.scope;
	if (typeof scope?.write !== "boolean" || typeof scope.web !== "boolean" || typeof scope.mcp !== "boolean")
		throw new Error("请选择工具范围。");
	return { ...fields, name, description, scope: { write: scope.write, web: scope.web, mcp: scope.mcp } };
}

function compose({ name, description, scope, prompt }) {
	return `---\n${stringify({ name, description, tools: toolsText(scope) }, { lineWidth: 0 })}---\n${prompt}\n`;
}

function sameScope(left, right) {
	return left.write === right.write && left.web === right.web && left.mcp === right.mcp;
}

async function readAgentText(file) {
	return readBoundedText(file, textLimit, readMessage, true);
}

/** 先写临时文件再替换，替换失败时原文件不变。 */
async function writeAgentFile(file, markdown) {
	if (Buffer.byteLength(markdown) > textLimit) throw new Error("子代理文件不能超过 256 KiB。");
	const temporary = `${file}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, markdown, { flag: "wx" });
		await replaceFile(temporary, file);
	} catch (error) {
		await rm(temporary, { force: true });
		throw error;
	}
}

function parseRef(ref) {
	const separator = typeof ref === "string" ? ref.indexOf(":") : -1;
	const place = separator > 0 ? ref.slice(0, separator) : "";
	const key = ref?.slice(separator + 1) ?? "";
	if (!places.has(place) || !key || key.length > 255) throw new Error("子代理引用无效。");
	return { place, key };
}

function publicAgent(entry) {
	return {
		kind: "agent",
		ref: `${entry.place}:${entry.key}`,
		name: entry.name,
		label: entry.label ?? entry.name,
		description: entry.description,
		place: entry.place,
		enabled: entry.enabled,
		scope: entry.scope,
		...(entry.model && { model: entry.model }),
		...(entry.promptOverridden && { promptOverridden: true }),
		...(entry.shadowedBy && { shadowedBy: entry.shadowedBy }),
		...(entry.origin && { origin: { source: entry.origin.source } }),
		...(entry.error && { error: entry.error }),
	};
}

/**
 * 管理子代理角色：个人角色存在 Flower 资料里，工作区 .claude/agents 每次实时读取，内置角色随应用提供。
 * 同名时依次为工作区、个人、内置，停用与无法读取的不参与覆盖。启停、模型与内置提示词的覆盖记在 Flower 里，不写进文件。
 * @param {object} options 依赖
 * @param {string} options.directory Flower 本机工作台资料目录
 * @returns 角色目录、写入操作与运行策略
 */
export function createAgents({ directory }) {
	const root = join(directory, "agents");
	const indexPath = join(root, "index.json");
	let writes = Promise.resolve();

	async function readIndex() {
		const text = await readBoundedText(indexPath, indexLimit, "子代理记录无法读取。", true);
		if (text === undefined) return { version: 1, personal: [], settings: {} };
		let value;
		try {
			value = JSON.parse(text);
		} catch {
			throw new Error("子代理记录无法读取。");
		}
		if (!validIndex(value)) throw new Error("子代理记录格式无效。");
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

	async function loadPersonal(stored) {
		const path = join(root, stored.file);
		const base = { place: "personal", key: stored.file, name: stored.file, description: "", path, origin: stored.origin };
		try {
			const text = await readAgentText(path);
			if (text === undefined) throw new Error("子代理文件已不存在。");
			return { ...base, ...parseAgent(text) };
		} catch (error) {
			return { ...base, scope: { write: false, web: false, mcp: false }, error: error.message };
		}
	}

	// 工作区 .claude/agents 的解析结果按工作区缓存，做法与技能相同：WSL 工作区重扫要好几秒，
	// 而点开会话、发消息、「@」都会读角色；签名（文件名与各文件的修改时间、大小）不变时复用。
	const projectCache = new Map();

	async function projectAgents(workspace) {
		let base;
		try {
			base = await workspaceDirectory(workspace, ".claude/agents");
		} catch {
			projectCache.delete(workspace.id);
			return [];
		}
		// WSL 工作区经助手一次列出文件名与修改时间、大小；助手不可用时逐个访问。
		const [top] = (await wslBatch("list", [base])) ?? [];
		const items = (top?.entries ? wslEntries(top) : await readdir(base, { withFileTypes: true }))
			.filter((item) => item.isFile() && item.name.endsWith(".md") && !item.name.startsWith("."))
			.sort((left, right) => left.name.localeCompare(right.name))
			.slice(0, projectLimit);
		const names = items.map(({ name }) => name);
		const stamps = top?.entries
			? items.map(({ mtimeMs, size }) => [mtimeMs, size])
			: await Promise.all(
					names.map((name) =>
						lstat(join(base, name)).then(
							({ mtimeMs, size }) => [mtimeMs, size],
							() => null,
						),
					),
				);
		// 先取签名再扫描：扫描期间文件又变了，下次读取时签名不同，会再扫一次。
		const signature = JSON.stringify([base, names, stamps]);
		let cached = projectCache.get(workspace.id);
		if (cached?.signature !== signature) {
			const files = names.map((name) => join(base, name));
			const contents = await wslBatch("read", files, { limit: textLimit });
			const entries = [];
			for (const [index, key] of names.entries()) {
				const entry = { place: "project", key, name: key.replace(/\.md$/, ""), description: "", path: files[index] };
				try {
					const text = contents ? helperText(contents[index], readMessage) : await readAgentText(files[index]);
					if (text === undefined) continue;
					entries.push({ ...entry, ...parseAgent(text) });
				} catch (error) {
					entries.push({ ...entry, scope: { write: false, web: false, mcp: false }, error: error.message });
				}
			}
			cached = { signature, entries };
			projectCache.set(workspace.id, cached);
		}
		return cached.entries.map((entry) => ({ ...entry }));
	}

	const settingKey = (entry, workspace) =>
		entry.place === "project" ? `project:${workspace.id}:${entry.key}` : `${entry.place}:${entry.key}`;

	/**
	 * 列出某个工作区可见的全部角色，标出启停、模型与被覆盖的条目。
	 * @param {object} [workspace] 已批准的工作区，缺省时只有个人与内置角色
	 * @param {object} [index] 已读取的记录
	 * @returns {Promise<object[]>} 内部条目，工作区在前、内置在后
	 */
	async function catalog(workspace, index) {
		index ??= await readIndex();
		if (workspace) await checkRoot(workspace);
		const entries = [
			...(workspace ? await projectAgents(workspace) : []),
			...(await Promise.all(index.personal.map(loadPersonal))),
			...builtinAgents.map((agent) => ({ place: "builtin", key: agent.name, ...agent })),
		];
		const winners = new Map();
		for (const entry of entries) {
			const setting = index.settings[settingKey(entry, workspace)];
			entry.enabled = setting?.enabled !== false;
			if (setting?.model) entry.model = setting.model;
			if (entry.place === "builtin" && setting?.prompt) {
				entry.prompt = setting.prompt;
				entry.promptOverridden = true;
			}
			if (entry.error || !entry.enabled) continue;
			const winner = winners.get(entry.name);
			if (winner) entry.shadowedBy = winner.place === "personal" ? "personal" : "workspace";
			else winners.set(entry.name, entry);
		}
		return entries;
	}

	const effective = (entries) =>
		entries.filter((entry) => !entry.error && entry.enabled && !entry.shadowedBy).slice(0, toolAgents);
	const roleView = ({ name, label, description, prompt, scope, model, place }) => ({
		name,
		label: label ?? name,
		description,
		prompt,
		scope,
		...(model && { model }),
		place,
	});

	async function find(workspace, ref, index) {
		const { place, key } = parseRef(ref);
		if (place === "project" && !workspace) throw new Error("请选择子代理所在的工作区。");
		const entry = (await catalog(workspace, index)).find((item) => item.place === place && item.key === key);
		if (!entry) throw new Error("子代理不存在或已移除。");
		return entry;
	}

	function personalConflict(entries, name, except) {
		if (entries.some((entry) => entry.place === "personal" && entry.key !== except && entry.name === name))
			throw new Error(`已有同名的个人子代理「${name}」。`);
	}

	function setSetting(index, key, change) {
		const next = { ...index.settings[key] };
		change(next);
		for (const field of Object.keys(next)) if (next[field] === undefined) delete next[field];
		if (Object.keys(next).length) index.settings[key] = next;
		else delete index.settings[key];
	}

	async function installPersonal(index, markdown, origin) {
		const parsed = parseAgent(markdown);
		personalConflict(await Promise.all(index.personal.map(loadPersonal)), parsed.name);
		if (index.personal.length >= personalLimit) throw new Error("已达到个人子代理数量上限。");
		const file = `${randomUUID()}.md`;
		await mkdir(root, { recursive: true });
		await writeAgentFile(join(root, file), markdown);
		index.personal.push({ file, ...(origin && { origin }) });
		return file;
	}

	async function refreshed(workspace, index, place, key) {
		const entry = (await catalog(workspace, index)).find((item) => item.place === place && item.key === key);
		return entry && publicAgent(entry);
	}

	return {
		/**
		 * 管理页列表：工作区、个人与内置角色，含停用、被覆盖与无法读取的条目，另附运行策略。
		 * @param {object} [workspace] 当前工作区
		 * @returns {Promise<{ agents: object[], runtime: object }>} 公开条目与运行策略
		 */
		async list(workspace) {
			const index = await readIndex();
			return {
				agents: (await catalog(workspace, index)).map(publicAgent),
				runtime: index.runtime ?? { ...defaultAgentRuntime },
			};
		},
		/**
		 * 角色详情：公开条目加提示词与文件位置；内置角色另带缺省提示词，供「恢复默认」对照。
		 * @param {object} [workspace] 当前工作区
		 * @param {string} ref 角色引用
		 * @returns {Promise<object>} 详情
		 */
		async detail(workspace, ref) {
			const entry = await find(workspace, ref);
			const builtin = builtinAgents.find(({ name }) => entry.place === "builtin" && name === entry.key);
			return {
				...publicAgent(entry),
				prompt: entry.prompt ?? "",
				...(builtin && { defaultPrompt: builtin.prompt }),
				location: entry.place === "builtin" ? "随 Flower 提供" : entry.path,
			};
		},
		/**
		 * 生效且启用的角色（最多 30 个），供子代理授权、「@」点名与工具说明。
		 * @param {object} [workspace] 当前工作区
		 * @param {{ readOnly?: boolean }} [options] readOnly 时只留只读角色（计划消息）
		 * @returns {Promise<object[]>} 名称、显示名、说明、提示词、工具范围、模型与来源
		 */
		async effective(workspace, options = {}) {
			return effective(await catalog(workspace))
				.filter(({ scope }) => !options.readOnly || !scope.write)
				.map(roleView);
		},
		/**
		 * 一次读取记录得到生效角色与运行策略，供 worker 每次授权使用。读历史、读子代理列表、读上下文用量都会授权，
		 * 分开读要多读一遍 index.json。
		 * @param {object} [workspace] 当前工作区
		 * @returns {Promise<{ roles: object[], runtime: object }>} 生效角色（与 effective 相同）与运行策略
		 */
		async current(workspace) {
			const index = await readIndex();
			return {
				roles: effective(await catalog(workspace, index)).map(roleView),
				runtime: index.runtime ?? { ...defaultAgentRuntime },
			};
		},
		/**
		 * 用表单字段新建角色。
		 * @param {"personal" | object} target 个人或已批准的工作区
		 * @param {object} input 名称、说明、提示词、工具范围与模型
		 * @returns {Promise<object>} 新角色的公开条目
		 */
		async create(target, input) {
			const fields = formFields(input, false);
			const markdown = compose(fields);
			return modify(async (index) => {
				let place;
				let key;
				if (target === "personal") {
					place = "personal";
					key = await installPersonal(index, markdown);
				} else {
					const rootPath = await checkRoot(target);
					if ((await projectAgents(target)).some((entry) => entry.name === fields.name))
						throw new Error(`工作区已有同名子代理「${fields.name}」。`);
					const parent = join(rootPath, ".claude", "agents");
					await mkdir(parent, { recursive: true });
					// 建好目录后再按工作区规则核对一次，拒绝指向工作区外的链接。
					const base = await workspaceDirectory(target, ".claude/agents");
					place = "project";
					key = `${fields.name}.md`;
					await writeFile(join(base, key), markdown, { flag: "wx" }).catch((error) => {
						if (error.code === "EEXIST") throw new Error(`「${key}」已存在，请换个名称。`);
						throw error;
					});
				}
				const entry = { place, key };
				if (fields.model) setSetting(index, settingKey(entry, target), (setting) => (setting.model = fields.model));
				return refreshed(target === "personal" ? undefined : target, index, place, key);
			});
		},
		/**
		 * 编辑角色。内置角色只改提示词覆盖与模型；其余改名称、说明、提示词、工具范围与模型，YAML 头里的其他字段保留。
		 * 工具范围有变化时按范围重写 tools 并去掉 disallowedTools，以 Flower 里选的范围为准。
		 * @param {object} [workspace] 当前工作区
		 * @param {string} ref 角色引用
		 * @param {object} input 表单字段
		 * @returns {Promise<object>} 更新后的公开条目
		 */
		update(workspace, ref, input) {
			return modify(async (index) => {
				const entry = await find(workspace, ref, index);
				const fields = formFields(input, entry.place === "builtin");
				const key = settingKey(entry, workspace);
				if (entry.place === "builtin") {
					const original = builtinAgents.find(({ name }) => name === entry.key)?.prompt;
					setSetting(index, key, (setting) => {
						setting.prompt = fields.prompt === original ? undefined : fields.prompt;
						setting.model = fields.model ?? undefined;
					});
					return refreshed(workspace, index, entry.place, entry.key);
				}
				const text = await readAgentText(entry.path);
				if (text === undefined) throw new Error("子代理文件已不存在。");
				if (entry.place === "personal")
					personalConflict(await Promise.all(index.personal.map(loadPersonal)), fields.name, entry.key);
				else if ((await projectAgents(workspace)).some((item) => item.key !== entry.key && item.name === fields.name))
					throw new Error(`工作区已有同名子代理「${fields.name}」。`);
				let markdown;
				try {
					const { document } = splitAgent(text);
					document.set("name", fields.name);
					document.set("description", fields.description);
					if (!entry.scope || entry.error || !sameScope(entry.scope, fields.scope)) {
						document.set("tools", toolsText(fields.scope));
						document.delete("disallowedTools");
					}
					markdown = `---\n${document.toString({ lineWidth: 0 })}---\n${fields.prompt}\n`;
				} catch {
					// 原文件头部无法解析时按表单内容重写。
					markdown = compose(fields);
				}
				await writeAgentFile(entry.path, markdown);
				setSetting(index, key, (setting) => (setting.model = fields.model ?? undefined));
				return refreshed(workspace, index, entry.place, entry.key);
			});
		},
		/**
		 * 启用或停用角色。停用记在 Flower 资料里，不改动文件。
		 * @param {object} [workspace] 当前工作区
		 * @param {string} ref 角色引用
		 * @param {boolean} enabled 目标状态
		 * @returns {Promise<object>} 更新后的公开条目
		 */
		async setEnabled(workspace, ref, enabled) {
			if (typeof enabled !== "boolean") throw new Error("无效的子代理状态。");
			return modify(async (index) => {
				const entry = await find(workspace, ref, index);
				setSetting(index, settingKey(entry, workspace), (setting) => (setting.enabled = enabled ? undefined : false));
				return refreshed(workspace, index, entry.place, entry.key);
			});
		},
		/**
		 * 删除个人角色；工作区 .claude/agents 与内置角色只能停用。
		 * @param {object} [workspace] 当前工作区
		 * @param {string} ref 角色引用
		 * @returns {Promise<void>} 删除完成
		 */
		remove(workspace, ref) {
			return modify(async (index) => {
				const entry = await find(workspace, ref, index);
				if (entry.place !== "personal")
					throw new Error("工作区 .claude/agents 与内置子代理不能在 Flower 里删除，可以停用。");
				index.personal = index.personal.filter(({ file }) => file !== entry.key);
				delete index.settings[settingKey(entry)];
				await rm(entry.path, { force: true });
			});
		},
		/**
		 * 把工作区角色复制为个人角色。
		 * @param {object} workspace 当前工作区
		 * @param {string} ref 角色引用
		 * @returns {Promise<object>} 新个人角色的公开条目
		 */
		copyToPersonal(workspace, ref) {
			return modify(async (index) => {
				const entry = await find(workspace, ref, index);
				if (entry.place !== "project") throw new Error("只能复制工作区子代理。");
				if (entry.error) throw new Error(entry.error);
				const text = await readAgentText(entry.path);
				if (text === undefined) throw new Error("子代理文件已不存在。");
				const file = await installPersonal(index, text);
				return refreshed(undefined, index, "personal", file);
			});
		},
		/**
		 * 从 Claude Code 同步一个 agent 文件：同一来源已同步过则覆盖，否则装为新的个人角色。
		 * @param {string} path 来源文件
		 * @param {string} source 来源展示名
		 * @returns {Promise<{ agent: object, updated: boolean }>} 同步结果
		 */
		syncFrom(path, source) {
			return modify(async (index) => {
				const text = await readAgentText(path);
				if (text === undefined) throw new Error(`来源已不存在：${path}`);
				const parsed = parseAgent(text);
				const previous = index.personal.find(({ origin }) => origin?.path === path);
				if (previous) {
					personalConflict(await Promise.all(index.personal.map(loadPersonal)), parsed.name, previous.file);
					await writeAgentFile(join(root, previous.file), text);
					return { agent: await refreshed(undefined, index, "personal", previous.file), updated: true };
				}
				const file = await installPersonal(index, text, { source, path });
				return { agent: await refreshed(undefined, index, "personal", file), updated: false };
			});
		},
		/**
		 * 已同步的来源与个人角色名，供同步预览判断状态。
		 * @returns {Promise<{ origins: Map<string, string>, personal: Set<string> }>} 来源路径到名称、个人角色名
		 */
		async syncState() {
			const index = await readIndex();
			const personal = await Promise.all(index.personal.map(loadPersonal));
			return {
				origins: new Map(personal.filter(({ origin }) => origin).map(({ origin, name }) => [origin.path, name])),
				personal: new Set(personal.filter(({ error }) => !error).map(({ name }) => name)),
			};
		},
		/**
		 * 保存运行策略，从下一次请求起生效。
		 * @param {object} input 同时运行上限、单批超时与是否允许后台
		 * @returns {Promise<object>} 保存后的运行策略
		 */
		async setRuntime(input) {
			const runtime = agentRuntime(input);
			return modify(async (index) => {
				index.runtime = runtime;
				return { ...runtime };
			});
		},
	};
}
