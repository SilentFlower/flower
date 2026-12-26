import { randomUUID } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { readJson, writeJson } from "./storage.mjs";

const workspacePattern = /^[a-f\d]{64}$/;
const rulePattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/;
const rulesPerWorkspace = 500;
const prefixLimit = 8;
const textLimit = 200;
// 完整命令与固定位置的上限与审批请求一致（命令 16000 字、路径 4096 字）。
const commandLimit = 16000;
const pathLimit = 4096;

const text = (value) => typeof value === "string" && value.length > 0 && value.length <= textLimit;

/**
 * 网站规则的主机名，规范化为 URL 的 host：小写、中文域名转 punycode、非默认端口带端口号。
 * @param {unknown} value 主机名
 * @returns {string | undefined} 规范化后的主机名，无效时为空
 */
export function webHost(value) {
	if (!text(value) || /[\s/?#@\\]/.test(value)) return undefined;
	return URL.parse(`http://${value}`)?.host || undefined;
}

/**
 * 软件规则的程序名，统一小写：Windows 是程序文件名，如 excel.exe；Mac 是应用名，如 microsoft excel、微信。
 * Windows 上没有 .exe 的名字永远对不上，存下来只会让人以为已经挡住了，所以不收。
 * @param {unknown} value 程序文件名或应用名
 * @param {boolean} [mac] 是不是 Mac，缺省按本机
 * @returns {string | undefined} 规范化后的名字，无效时为空
 */
export function appName(value, mac = process.platform === "darwin") {
	if (!text(value)) return undefined;
	const valid = mac ? /^[^/:\p{Cc}]{1,100}$/u : /^[^\\/:*?"<>|\p{Cc}]+\.exe$/iu;
	return valid.test(value.trim()) ? value.trim().toLowerCase() : undefined;
}

/**
 * 校验并规范化一条规则或会话允许项，只保留已知字段。
 * @param {object} input 待保存的规则
 * @returns {{ category: string, match: object, decision: string }} 规范化后的规则
 */
export function normalizeRule(input) {
	const { category, match, decision } = input ?? {};
	if (!["allow", "deny"].includes(decision)) throw new Error("无效的权限规则。");
	// 完整命令与固定位置只用于审批卡记住的允许：规则页按前缀添加拒绝，拒绝规则也只按前缀匹配。
	if (category === "command" && typeof match?.command === "string" && decision === "allow") {
		const { command } = match;
		if (command.trim() && command.length <= commandLimit && !command.includes("\0"))
			return { category, match: { command }, decision };
	}
	if (["read", "write"].includes(category) && typeof match?.path === "string" && decision === "allow") {
		const { path } = match;
		if (path.length <= pathLimit && isAbsolute(path) && !/\p{Cc}/u.test(path))
			return { category, match: { path }, decision };
	}
	if (category === "command" && Array.isArray(match?.prefix)) {
		const prefix = match.prefix;
		if (prefix.length > 0 && prefix.length <= prefixLimit && prefix.every(text))
			return { category, match: { prefix: [...prefix] }, decision };
	}
	if (category === "mcp" && text(match?.server) && text(match?.tool))
		return { category, match: { server: match.server, tool: match.tool }, decision };
	if (category === "write" && match?.scope === "workspace") return { category, match: { scope: "workspace" }, decision };
	if ((category === "web" || category === "browser") && webHost(match?.host))
		return { category, match: { host: webHost(match.host) }, decision };
	if (category === "computer" && appName(match?.app)) return { category, match: { app: appName(match.app) }, decision };
	throw new Error("无效的权限规则。");
}

const sameRule = (left, right) =>
	JSON.stringify([left.category, left.match, left.decision]) ===
	JSON.stringify([right.category, right.match, right.decision]);

function requireWorkspaceId(value) {
	if (typeof value !== "string" || !workspacePattern.test(value)) throw new Error("请选择已授权的工作区。");
}

/**
 * 按工作区保存「始终允许」与拒绝规则。文件损坏时读取抛错，由调用方降级为询问，不能当作没有拒绝规则。
 * @param {string} directory 资料目录
 * @returns 规则读写接口
 */
export function createPermissionRules(directory) {
	const location = join(directory, "permission-rules.json");
	let writes = Promise.resolve();

	async function read() {
		let stored;
		try {
			stored = await readJson(location);
		} catch {
			throw new Error("权限规则文件无法读取。");
		}
		if (stored === undefined) return {};
		if (
			stored?.schemaVersion !== 1 ||
			!stored.workspaces ||
			typeof stored.workspaces !== "object" ||
			Array.isArray(stored.workspaces)
		)
			throw new Error("权限规则文件格式无效。");
		const workspaces = {};
		for (const [workspaceId, rules] of Object.entries(stored.workspaces)) {
			requireWorkspaceId(workspaceId);
			if (!Array.isArray(rules) || rules.length > rulesPerWorkspace) throw new Error("权限规则文件格式无效。");
			workspaces[workspaceId] = rules.map((rule) => {
				if (!rulePattern.test(rule?.id) || !Number.isFinite(rule.createdAt)) throw new Error("权限规则文件格式无效。");
				return { id: rule.id, ...normalizeRule(rule), createdAt: rule.createdAt };
			});
		}
		return workspaces;
	}

	function modify(apply) {
		const next = writes.then(async () => {
			const workspaces = await read();
			const result = apply(workspaces);
			for (const [workspaceId, rules] of Object.entries(workspaces)) if (!rules.length) delete workspaces[workspaceId];
			await writeJson(location, { schemaVersion: 1, workspaces });
			return result;
		});
		writes = next.catch(() => {});
		return next;
	}

	return {
		/**
		 * 读取一个工作区的规则。
		 * @param {string} workspaceId 工作区编号
		 * @returns {Promise<object[]>} 规则列表
		 */
		async list(workspaceId) {
			requireWorkspaceId(workspaceId);
			return (await read())[workspaceId] ?? [];
		},
		/**
		 * 读取全部工作区的规则，供规则页按工作区展示。
		 * @returns {Promise<Record<string, object[]>>} 工作区编号到规则列表
		 */
		all: read,
		/**
		 * 添加规则；已有相同规则时返回原规则，不重复保存。
		 * @param {string} workspaceId 工作区编号
		 * @param {object} input 规则
		 * @returns {Promise<object>} 保存后的规则
		 */
		add(workspaceId, input) {
			requireWorkspaceId(workspaceId);
			const rule = normalizeRule(input);
			return modify((workspaces) => {
				workspaces[workspaceId] ??= [];
				const rules = workspaces[workspaceId];
				const existing = rules.find((item) => sameRule(item, rule));
				if (existing) return existing;
				if (rules.length >= rulesPerWorkspace) throw new Error("此工作区的权限规则已达到上限。");
				const saved = { id: randomUUID(), ...rule, createdAt: Date.now() };
				rules.push(saved);
				return saved;
			});
		},
		/**
		 * 删除规则。
		 * @param {string} workspaceId 工作区编号
		 * @param {string} id 规则编号
		 * @returns {Promise<boolean>} 是否删除了规则
		 */
		remove(workspaceId, id) {
			requireWorkspaceId(workspaceId);
			if (typeof id !== "string" || !rulePattern.test(id)) throw new Error("无效的权限规则。");
			return modify((workspaces) => {
				const rules = workspaces[workspaceId] ?? [];
				const index = rules.findIndex((rule) => rule.id === id);
				if (index < 0) return false;
				rules.splice(index, 1);
				return true;
			});
		},
	};
}
