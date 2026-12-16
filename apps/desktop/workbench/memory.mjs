import { createHash, randomUUID } from "node:crypto";
import { readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { readJson, writeJson } from "./storage.mjs";

const workspacePattern = /^[a-f\d]{64}$/;
// g 全局偏好、w 工作区偏好、p 伙伴的笔记。
const entryPattern = /^[gwp][1-9]\d{0,5}$/;
const partnerPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/;
// 每轮都带入的内容按合计字数封顶，条数上限管不住总长（PRD D4）。
const entryLimit = 200;
const scopeLimit = 1200;
const profileLimits = { name: 20, role: 40, about: 500 };
const profileLabels = { name: "称呼", role: "岗位", about: "补充说明" };
// 伙伴自己记笔记，条数会比偏好多，按合计字数封顶。
export const notesLimit = 2000;
// 改动或删掉笔记前留的旧版本，每位伙伴最多留这么多，超出丢最早的。
const versionLimit = 20;
const versionReasons = new Set(["tidy", "clear", "edit", "delete", "restore"]);
export const summaryLimit = 2000;
const summariesPerWorkspace = 200;
// 自动归纳的偏好不占手动额度，另按条数封顶；满了新的替换最早的一条（PRD D4）。
export const autoLimit = 5;
// 删掉的自动归纳只记指纹，用来不再归纳回来；先进先出。
const dismissedLimit = 100;
const sessionPattern = /^[a-f\d-]{36}$/;
const fingerprintPattern = /^[a-f\d]{16}$/;

// 只认已知的凭据形态与「密码/密钥 = 值」写法，挡住误存，不能识别所有秘密。
const sensitivePattern =
	/(\b(?:sk|ghp|gho|github_pat|glpat|xox[abp])[-_][A-Za-z0-9_-]{8,}|\bAKIA[A-Z0-9]{16}\b|\bBearer\s+\S{8,}|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+|(?:api[_ -]?key|secret|password|passwd|access[_ -]?token|token|cookie|密码|密钥|口令|令牌|验证码)\s*[:：=]\s*\S+)/gi;

const chars = (value) => [...value].length;
const fold = (value) => value.replace(/\s+/g, " ").trim().toLocaleLowerCase();
const squash = (value) => value.replace(/\s+/g, " ").trim();
const fingerprint = (value) => createHash("sha256").update(fold(value)).digest("hex").slice(0, 16);

/**
 * 判断文字是否像密码、密钥或令牌。
 * @param {string} value 待检查的文字
 * @returns {boolean} 命中凭据形态时为真
 */
export function looksSensitive(value) {
	return new RegExp(sensitivePattern.source, "i").test(value);
}

/**
 * 把凭据形态的片段替换为「[已打码]」，用于摘要的输入与输出。
 * @param {string} value 原文
 * @returns {string} 打码后的文字
 */
export function redact(value) {
	return value.replace(sensitivePattern, "[已打码]");
}

function requirePartnerId(value) {
	if (typeof value !== "string" || !partnerPattern.test(value)) throw new Error("这位伙伴已删除。");
}

/**
 * 校验一条伙伴笔记：去首尾空白，非空、不超过 200 字、不像凭据。
 * @param {unknown} value 笔记文字
 * @returns {string} 规范化后的文字
 */
export function noteText(value) {
	const text = typeof value === "string" ? value.trim() : "";
	if (!text) throw new Error("笔记不能为空。");
	if (chars(text) > entryLimit) throw new Error(`每条笔记最多 ${entryLimit} 字。`);
	if (looksSensitive(text)) throw new Error("内容像是密码、密钥或令牌，不能保存到记忆。");
	return text;
}

function requireWorkspaceId(value) {
	if (typeof value !== "string" || !workspacePattern.test(value)) throw new Error("请选择已授权的工作区。");
}

/**
 * 校验一条偏好的文字：去首尾空白，非空、不超过 200 字、不像凭据。
 * @param {unknown} value 偏好文字
 * @returns {string} 规范化后的文字
 */
export function preferenceText(value) {
	const text = typeof value === "string" ? value.trim() : "";
	if (!text) throw new Error("偏好不能为空。");
	if (chars(text) > entryLimit) throw new Error(`每条偏好最多 ${entryLimit} 字。`);
	if (looksSensitive(text)) throw new Error("内容像是密码、密钥或令牌，不能保存到记忆。");
	return text;
}

/**
 * 校验个人资料：三个字段都是字符串，按字段限长，不像凭据。
 * @param {unknown} input { name, role, about }
 * @returns {{name: string, role: string, about: string}} 规范化后的资料
 */
export function profileFrom(input) {
	const profile = {};
	for (const [key, limit] of Object.entries(profileLimits)) {
		const value = input?.[key] ?? "";
		if (typeof value !== "string") throw new Error("无效的个人资料。");
		const text = value.trim();
		if (chars(text) > limit) throw new Error(`${profileLabels[key]}最多 ${limit} 字。`);
		if (looksSensitive(text)) throw new Error("内容像是密码、密钥或令牌，不能保存到记忆。");
		profile[key] = text;
	}
	return profile;
}

/**
 * 校验整理用模型的引用；空值表示跟随当前模型。
 * @param {unknown} value { serviceId, modelId } 或 null
 * @returns {{serviceId: string, modelId: string} | undefined} 规范化后的引用
 */
export function modelRef(value) {
	if (value === null || value === undefined) return undefined;
	const valid = (text) => typeof text === "string" && text.length > 0 && text.length <= 200;
	if (!valid(value.serviceId) || !valid(value.modelId)) throw new Error("请选择模型库里的模型。");
	return { serviceId: value.serviceId, modelId: value.modelId };
}

const emptyScope = () => ({ next: 1, entries: [] });
const emptyProfile = () => ({ name: "", role: "", about: "" });

/** 读取时逐项校验，坏条目丢弃，不让一处损坏拖垮整份记忆。 */
function scopeFrom(value, prefix) {
	const scope = emptyScope();
	if (!value || typeof value !== "object") return scope;
	const seen = new Set();
	for (const item of Array.isArray(value.entries) ? value.entries : []) {
		if (!entryPattern.test(item?.entry) || !item.entry.startsWith(prefix) || seen.has(item.entry)) continue;
		if (typeof item.text !== "string" || !item.text.trim() || chars(item.text) > entryLimit) continue;
		seen.add(item.entry);
		const auto = prefix === "w" ? autoFrom(item.auto) : undefined;
		scope.entries.push({
			entry: item.entry,
			text: item.text,
			updatedAt: Number.isFinite(item.updatedAt) ? item.updatedAt : 0,
			...(auto && { auto }),
		});
	}
	const used = Math.max(0, ...scope.entries.map(({ entry }) => Number(entry.slice(1))));
	scope.next = Number.isInteger(value.next) && value.next > used ? value.next : used + 1;
	if (Number.isFinite(value.clearedAt)) scope.clearedAt = value.clearedAt;
	const dismissed =
		prefix === "w" && Array.isArray(value.dismissed)
			? value.dismissed.filter((item) => typeof item === "string" && fingerprintPattern.test(item)).slice(-dismissedLimit)
			: [];
	if (dismissed.length) scope.dismissed = dismissed;
	return scope;
}

/** 自动归纳的来源：引文、来源会话与归纳时间；不合规时按手动偏好读。 */
function autoFrom(value) {
	if (!value || typeof value !== "object") return undefined;
	const { quote, session, at } = value;
	if (typeof quote !== "string" || !quote.trim() || chars(quote) > entryLimit) return undefined;
	if (typeof session !== "string" || !sessionPattern.test(session) || !Number.isFinite(at)) return undefined;
	return { quote, session, at };
}

function summaryFrom(value) {
	if (!value || typeof value !== "object" || typeof value.content !== "string" || !Number.isFinite(value.updatedAt))
		return undefined;
	const through = value.through;
	if (!through || typeof through.requestId !== "string" || !Number.isFinite(through.endedAt)) return undefined;
	return {
		title: typeof value.title === "string" ? value.title.slice(0, 200) : "",
		content: value.content.slice(0, summaryLimit),
		through: { requestId: through.requestId, endedAt: through.endedAt },
		updatedAt: value.updatedAt,
	};
}

const total = (entries) => entries.reduce((sum, { text }) => sum + chars(text), 0);
// 手动偏好的合计额度只算手动记的条目，自动归纳另按条数封顶。
const manual = (entries) => entries.filter((item) => !item.auto);
const overLimit = (scope) =>
	`${scope === "global" ? "全局" : "本工作区"}偏好合计最多 ${scopeLimit} 字，请合并或删除旧条目。`;

/** 读盘时逐位伙伴校验笔记，坏条目丢弃；另记整理与改动的时间。 */
function notesFrom(value) {
	const notes = {};
	if (!value || typeof value !== "object") return notes;
	for (const [id, stored] of Object.entries(value)) {
		if (!partnerPattern.test(id)) continue;
		const scope = scopeFrom(stored, "p");
		if (Number.isFinite(stored?.tidiedAt)) scope.tidiedAt = stored.tidiedAt;
		if (Number.isFinite(stored?.changedAt)) scope.changedAt = stored.changedAt;
		notes[id] = scope;
	}
	return notes;
}

/** 读盘时逐位伙伴校验笔记的旧版本，坏版本丢弃，不让一处损坏拖垮整份历史。 */
function historyFrom(value) {
	const history = {};
	if (!value || typeof value !== "object") return history;
	for (const [id, stored] of Object.entries(value)) {
		if (!partnerPattern.test(id) || !Array.isArray(stored)) continue;
		const versions = [];
		for (const item of stored) {
			// 版本 ID 与伙伴 ID 一样是 UUID。
			if (typeof item?.id !== "string" || !partnerPattern.test(item.id)) continue;
			if (!Number.isFinite(item.at) || !versionReasons.has(item.reason)) continue;
			const { entries } = scopeFrom(item, "p");
			if (!entries.length) continue;
			const entry = typeof item.entry === "string" && entryPattern.test(item.entry) && item.entry.startsWith("p");
			versions.push({ id: item.id, at: item.at, reason: item.reason, ...(entry && { entry: item.entry }), entries });
		}
		if (versions.length) history[id] = versions.slice(0, versionLimit);
	}
	return history;
}

/**
 * 记忆存储：开关、起点、整理模型、个人资料、偏好与累计放在 memory.json，伙伴笔记放在 memory-partners.json，会话摘要按工作区分文件。
 * 只有 Main 写入；读写都经同一条串行链，原子替换。
 * @param {string} directory 资料目录（local-workbench）
 * @param {{now?: () => number, log?: (entry: object) => void}} [options] 时钟与日志
 * @returns 记忆读写接口
 */
export function createMemory(directory, { now = Date.now, log = () => {} } = {}) {
	const location = join(directory, "memory.json");
	const summaryDirectory = join(directory, "memory-summaries");
	const summaryPath = (workspaceId) => join(summaryDirectory, `${workspaceId}.json`);
	// 伙伴笔记另存一份：memory.json 由已知键重建，旧版读到新键会在下次写盘时丢掉。
	const notesLocation = join(directory, "memory-partners.json");
	let data;
	// 各位伙伴的笔记 { next, entries, tidiedAt?, changedAt?, clearedAt? }。
	let notes = {};
	const summaryCache = new Map();
	let writes = Promise.resolve();
	// 退出后排队中的读写一律跳过：资料目录可能正被清理（测试）或进程即将结束。
	let closed = false;
	// memory.json 读不出（如 Windows 上被短暂占用）或格式未知时为真：本次按关闭处理且不写盘，免得缺省值覆盖已保存的内容。
	let unavailable = false;
	const unavailableText = "记忆文件暂时无法读取，为免覆盖已保存的内容，本次不带入记忆，也不能修改；重启 Flower 后再试。";
	// memory-partners.json 读不出或格式未知时为真：只停用伙伴笔记，偏好与摘要照常。
	let notesUnavailable = false;
	const notesUnavailableText = "伙伴笔记暂时无法读取，本次不能修改；重启 Flower 后再试。";
	// 笔记的旧版本也另存：笔记文件同样按已知字段重建，放进去会在回退旧版后被旧版写盘丢掉。
	const historyLocation = join(directory, "memory-partner-history.json");
	// 各位伙伴的旧版本 [{ id, at, reason, entry?, entries }]，最新的在前。
	let history = {};
	// 本次笔记修改是否新留了版本，决定要不要写历史文件。
	let historyChanged = false;
	// 历史文件读不出或格式未知时为真：会丢内容的改动（编辑、删除、清空、恢复、整理）一律暂停，新增照常。
	let historyUnavailable = false;
	const historyUnavailableText = "笔记的版本历史暂时无法读取，为免改动后找不回，本次不能修改；重启 Flower 后再试。";

	/**
	 * 读取记忆文件：不存在时为空；内容损坏时改名备份后按空处理；其余读取错误抛出，调用方不得写回。
	 * @param {string} path 文件路径
	 * @param {string} file 日志里的文件类别
	 * @returns {Promise<unknown>} 已保存的 JSON
	 */
	async function readStored(path, file) {
		try {
			return await readJson(path);
		} catch (error) {
			if (!(error instanceof SyntaxError)) throw error;
			// 损坏的原文件保留备查，之后按空记忆继续；不改名就会在下次写入时被覆盖。
			const backup = `${path}.broken-${now()}`;
			await rename(path, backup);
			log({ category: "memory-file-broken", file, backup });
			return undefined;
		}
	}

	const scopeOf = (scope, workspaceId) => {
		if (scope === "global") return data.global;
		requireWorkspaceId(workspaceId);
		data.workspaces[workspaceId] ??= emptyScope();
		return data.workspaces[workspaceId];
	};

	async function persist() {
		const workspaces = {};
		// 条目删光的工作区也保留编号计数，删除过的编号重启后不复用。
		for (const [id, scope] of Object.entries(data.workspaces))
			if (scope.entries.length || scope.clearedAt || scope.next > 1 || scope.dismissed) workspaces[id] = scope;
		await writeJson(location, { schemaVersion: 1, ...data, workspaces });
	}

	const settings = () => ({
		enabled: data.enabled,
		since: data.since,
		model: data.model,
		autoLearn: data.autoLearn !== false,
		clearedAt: data.clearedAt ?? 0,
		stats: { ...data.stats },
	});

	function serial(apply) {
		const next = writes.then(() => {
			if (closed) throw new Error("记忆已关闭。");
			return apply();
		});
		writes = next.catch(() => {});
		return next;
	}

	function modify(apply) {
		return serial(async () => {
			if (unavailable) throw new Error(unavailableText);
			const before = structuredClone(data);
			try {
				const result = await apply();
				await persist();
				return result;
			} catch (error) {
				data = before;
				throw error;
			}
		});
	}

	const writeHistory = () => writeJson(historyLocation, { schemaVersion: 1, partners: history });

	/**
	 * 串行修改伙伴笔记并落盘，失败时笔记与版本历史都回到修改前。
	 * 先写历史再写笔记：笔记写失败时多出的版本与当前内容相同，无害；反过来会丢掉改动前的版本。
	 */
	function modifyNotes(apply) {
		return serial(async () => {
			if (notesUnavailable) throw new Error(notesUnavailableText);
			const before = structuredClone(notes);
			// 历史只整体替换、不原地修改（见 remember），浅拷贝就能回滚。
			const historyBefore = { ...history };
			historyChanged = false;
			try {
				const result = await apply();
				// 历史文件读不出时不写，免得覆盖已保存的版本。
				if (historyChanged && !historyUnavailable) await writeHistory();
				await writeJson(notesLocation, { schemaVersion: 1, partners: notes });
				return result;
			} catch (error) {
				notes = before;
				history = historyBefore;
				throw error;
			}
		});
	}

	/**
	 * 改动或删掉已有笔记之前，把这位伙伴当时的全部笔记存成一个旧版本。
	 * 没有笔记时不存；与最近一版编号和文字都相同时不重复存（整理除外：「撤销整理」要靠最近一版是整理前）。
	 * @param {string} partner 伙伴 ID
	 * @param {"tidy"|"clear"|"edit"|"delete"|"restore"} reason 改动原因
	 * @param {string} [entry] 编辑或删除的编号
	 */
	function remember(partner, reason, entry) {
		const entries = notes[partner]?.entries ?? [];
		if (!entries.length) return;
		if (historyUnavailable) throw new Error(historyUnavailableText);
		const versions = history[partner] ?? [];
		const latest = versions[0]?.entries;
		const same =
			latest?.length === entries.length &&
			latest.every((item, index) => item.entry === entries[index].entry && item.text === entries[index].text);
		if (same && reason !== "tidy") return;
		const version = { id: randomUUID(), at: now(), reason, ...(entry && { entry }), entries: structuredClone(entries) };
		history = { ...history, [partner]: [version, ...versions].slice(0, versionLimit) };
		historyChanged = true;
	}

	const noteScope = (partner) => {
		requirePartnerId(partner);
		notes[partner] ??= emptyScope();
		return notes[partner];
	};

	async function readSummaries(workspaceId) {
		if (summaryCache.has(workspaceId)) return summaryCache.get(workspaceId);
		const summaries = {};
		let stored;
		try {
			stored = await readStored(summaryPath(workspaceId), "summaries");
		} catch (error) {
			// 读不出时不缓存空结果并抛出：按空处理再写入会覆盖其余摘要。
			log({ category: "memory-read-failed", file: "summaries", message: error.message });
			throw new Error("会话摘要暂时无法读取，请稍后再试。");
		}
		if (stored?.schemaVersion === 1 && stored.summaries && typeof stored.summaries === "object")
			for (const [session, value] of Object.entries(stored.summaries)) {
				const summary = summaryFrom(value);
				if (summary) summaries[session] = summary;
			}
		summaryCache.set(workspaceId, summaries);
		return summaries;
	}

	async function writeSummaries(workspaceId, summaries) {
		summaryCache.set(workspaceId, summaries);
		if (Object.keys(summaries).length) await writeJson(summaryPath(workspaceId), { schemaVersion: 1, summaries });
		else await rm(summaryPath(workspaceId), { force: true });
	}

	async function summaryWorkspaces() {
		try {
			return (await readdir(summaryDirectory))
				.filter((name) => name.endsWith(".json"))
				.map((name) => name.slice(0, -5))
				.filter((id) => workspacePattern.test(id));
		} catch (error) {
			if (error.code === "ENOENT") return [];
			throw error;
		}
	}

	return {
		/** 退出时调用：之后排队的读写不再执行。 */
		close() {
			closed = true;
		},
		/**
		 * 读取 memory.json：不存在时按缺省开启并记下起点；内容损坏时备份原文件后按空记忆开始；
		 * 读不出或格式未知（如更新版本写的）时本次按关闭处理且不写盘。
		 * @returns {Promise<void>}
		 */
		load() {
			return serial(async () => {
				let stored;
				unavailable = false;
				try {
					stored = await readStored(location, "memory");
				} catch (error) {
					unavailable = true;
					log({ category: "memory-read-failed", file: "memory", message: error.message });
				}
				const valid = stored?.schemaVersion === 1;
				if (stored !== undefined && !valid) {
					unavailable = true;
					log({ category: "memory-read-failed", file: "memory", message: "未知的文件格式" });
				}
				const workspaces = {};
				if (valid && stored.workspaces && typeof stored.workspaces === "object")
					for (const [id, scope] of Object.entries(stored.workspaces))
						if (workspacePattern.test(id)) workspaces[id] = scopeFrom(scope, "w");
				let profile = emptyProfile();
				try {
					profile = profileFrom(stored?.profile);
				} catch {}
				let model;
				try {
					model = modelRef(stored?.model);
				} catch {}
				data = {
					enabled: unavailable ? false : valid ? stored.enabled !== false : true,
					since: valid && Number.isFinite(stored.since) ? stored.since : now(),
					...(model && { model }),
					// 只记关掉的；全部清空的时间本版起单独记，整理旧会话时不早于它。
					...(valid && stored.autoLearn === false && { autoLearn: false }),
					...(valid && Number.isFinite(stored.clearedAt) && { clearedAt: stored.clearedAt }),
					profile,
					global: scopeFrom(stored?.global, "g"),
					workspaces,
					stats: {
						calls: Number.isInteger(stored?.stats?.calls) ? stored.stats.calls : 0,
						tokens: Number.isFinite(stored?.stats?.tokens) ? stored.stats.tokens : 0,
					},
				};
				// 首次加载就落盘，起点从升级这一刻算，之后重启不会前移（D2：不回溯旧会话）。
				if (stored === undefined && !unavailable) await persist();
				notesUnavailable = false;
				let storedNotes;
				try {
					storedNotes = await readStored(notesLocation, "partners");
				} catch (error) {
					notesUnavailable = true;
					log({ category: "memory-read-failed", file: "partners", message: error.message });
				}
				if (storedNotes !== undefined && storedNotes?.schemaVersion !== 1) {
					notesUnavailable = true;
					log({ category: "memory-read-failed", file: "partners", message: "未知的文件格式" });
				}
				notes = notesUnavailable ? {} : notesFrom(storedNotes?.partners);
				historyUnavailable = false;
				let storedHistory;
				try {
					storedHistory = await readStored(historyLocation, "history");
				} catch (error) {
					historyUnavailable = true;
					log({ category: "memory-read-failed", file: "history", message: error.message });
				}
				if (storedHistory !== undefined && storedHistory?.schemaVersion !== 1) {
					historyUnavailable = true;
					log({ category: "memory-read-failed", file: "history", message: "未知的文件格式" });
				}
				history = historyUnavailable ? {} : historyFrom(storedHistory?.partners);
				// 历史读不出时删伙伴、全部清空都改不到历史文件，读回时补删：全部清空之前的版本，以及笔记里已没有记录的伙伴
				// （删伙伴连笔记记录一起删，全部清空保留笔记记录）。笔记文件缺失、损坏或读不出时不按笔记记录筛：历史可能是找回笔记的唯一来源。
				const clearedAt = data.clearedAt ?? 0;
				const notesKnown = storedNotes !== undefined && !notesUnavailable;
				let pruned = false;
				for (const [id, versions] of Object.entries(history)) {
					const kept = versions.filter(({ at }) => at > clearedAt);
					if (kept.length === versions.length && (!notesKnown || notes[id])) continue;
					pruned = true;
					if (kept.length && (!notesKnown || notes[id])) history[id] = kept;
					else delete history[id];
				}
				if (pruned)
					await writeHistory().catch((error) =>
						log({ category: "memory-write-failed", file: "history", message: error.message }),
					);
			});
		},
		/**
		 * 当前设置：开关、起点、整理模型、自动归纳开关、全部清空的时间（没有时为 0）与累计。
		 * @returns {{enabled: boolean, since: number, model?: object, autoLearn: boolean, clearedAt: number, stats: {calls: number, tokens: number}}}
		 */
		settings,
		/**
		 * 某个工作区的清空时间；没有清空过时为 0。
		 * @param {string} workspaceId 工作区编号
		 * @returns {number} 清空时间
		 */
		clearedAt(workspaceId) {
			return data.workspaces[workspaceId]?.clearedAt ?? 0;
		},
		/**
		 * 交给 worker 的视图：关闭时只有开关；开启时含资料、全部偏好与有内容的伙伴笔记（只有编号与文字，自动归纳另标 auto）。
		 * @returns {object} 提示词视图
		 */
		view() {
			if (!data.enabled) return { enabled: false };
			// 引文与来源会话只给记忆页，不进提示词。
			const entries = (scope) =>
				scope.entries.map(({ entry, text, auto }) => ({ entry, text, ...(auto && { auto: true }) }));
			const workspaces = {};
			for (const [id, scope] of Object.entries(data.workspaces)) if (scope.entries.length) workspaces[id] = entries(scope);
			const partners = {};
			for (const [id, scope] of Object.entries(notes)) if (scope.entries.length) partners[id] = entries(scope);
			// 没有伙伴笔记时不带这个键，视图与之前相同。
			return {
				enabled: true,
				profile: { ...data.profile },
				global: entries(data.global),
				workspaces,
				...(Object.keys(partners).length && { partners }),
			};
		},
		/**
		 * 某个工作区会带入的偏好条数与是否有个人资料，供上下文详情显示。
		 * @param {string} workspaceId 工作区编号
		 * @returns {{profile: boolean, preferences: number} | undefined} 关闭或没有可带入的内容时为空
		 */
		applied(workspaceId) {
			if (!data.enabled) return undefined;
			const profile = Object.values(data.profile).some(Boolean);
			const preferences = data.global.entries.length + (data.workspaces[workspaceId]?.entries.length ?? 0);
			return profile || preferences ? { profile, preferences } : undefined;
		},
		/**
		 * 记忆页的完整状态：设置、资料、各范围偏好与各工作区的摘要（不含墓碑）。
		 * @returns {Promise<object>} 状态
		 */
		state() {
			return serial(async () => {
				const summaries = {};
				for (const workspaceId of await summaryWorkspaces()) {
					// 某个工作区的摘要读不出时只跳过它，不影响记忆页其余内容。
					const stored = await readSummaries(workspaceId).catch(() => undefined);
					if (!stored) continue;
					const list = Object.entries(stored)
						.filter(([, summary]) => summary.content)
						.map(([session, { title, content, updatedAt }]) => ({ session, title, content, updatedAt }))
						.sort((left, right) => right.updatedAt - left.updatedAt);
					if (list.length) summaries[workspaceId] = list;
				}
				const workspaces = {};
				for (const [id, scope] of Object.entries(data.workspaces))
					if (scope.entries.length) workspaces[id] = structuredClone(scope.entries);
				return {
					...settings(),
					profile: { ...data.profile },
					global: structuredClone(data.global.entries),
					workspaces,
					summaries,
					limits: { entry: entryLimit, scope: scopeLimit, profile: { ...profileLimits } },
					...(unavailable && { unavailable: unavailableText }),
				};
			});
		},
		/**
		 * 打开或关闭记忆；重新打开时起点改为现在，关掉期间的对话不整理。
		 * @param {boolean} enabled 是否开启
		 * @returns {Promise<void>}
		 */
		async setEnabled(enabled) {
			if (typeof enabled !== "boolean") throw new Error("无效的记忆开关。");
			return modify(() => {
				if (enabled && !data.enabled) data.since = now();
				data.enabled = enabled;
			});
		},
		/**
		 * 设置整理用模型；null 为跟随当前模型。
		 * @param {{serviceId: string, modelId: string} | null} value 模型引用
		 * @returns {Promise<void>}
		 */
		async setModel(value) {
			const model = modelRef(value);
			return modify(() => {
				if (model) data.model = model;
				else delete data.model;
			});
		},
		/**
		 * 保存个人资料。
		 * @param {{name?: string, role?: string, about?: string}} input 资料
		 * @returns {Promise<object>} 保存后的资料
		 */
		async saveProfile(input) {
			const profile = profileFrom(input);
			return modify(() => {
				data.profile = profile;
				return { ...profile };
			});
		},
		/**
		 * 新增或编辑一条偏好。同范围内容相同时：新增返回已有条目并标 existing，编辑报错。
		 * 编辑一条自动归纳后它变成手动偏好，按手动额度校验。
		 * @param {{scope: "global" | "workspace", workspaceId?: string, entry?: string, text: string}} input 偏好
		 * @returns {Promise<{entry: string, scope: string, text: string, existing?: true, left: number}>} 保存结果与本范围剩余的手动字数
		 */
		async savePreference({ scope, workspaceId, entry, text }) {
			if (scope !== "global" && scope !== "workspace") throw new Error("无效的偏好范围。");
			const value = preferenceText(text);
			return modify(() => {
				const target = scopeOf(scope, workspaceId);
				const old = entry === undefined ? undefined : target.entries.find((item) => item.entry === entry);
				if (entry !== undefined && !old) throw new Error("这条偏好已不存在。");
				const duplicate = target.entries.find((item) => item !== old && fold(item.text) === fold(value));
				const left = () => scopeLimit - total(manual(target.entries));
				if (duplicate) {
					if (old) throw new Error("已有相同的偏好。");
					return { entry: duplicate.entry, scope, text: duplicate.text, existing: true, left: left() };
				}
				const others = manual(target.entries).filter((item) => item !== old);
				if (total(others) + chars(value) > scopeLimit) throw new Error(overLimit(scope));
				const saved = {
					entry: old?.entry ?? `${scope === "global" ? "g" : "w"}${target.next++}`,
					text: value,
					updatedAt: now(),
				};
				if (old) target.entries[target.entries.indexOf(old)] = saved;
				else target.entries.push(saved);
				return { entry: saved.entry, scope, text: value, left: left() };
			});
		},
		/**
		 * 删除一条偏好；编号删除后不复用。删的是自动归纳时记下内容与引文的指纹，同样的话以后不再归纳回来。
		 * @param {{scope: "global" | "workspace", workspaceId?: string, entry: string}} input 条目
		 * @returns {Promise<{entry: string, text: string}>} 被删除的条目
		 */
		async deletePreference({ scope, workspaceId, entry }) {
			if (scope !== "global" && scope !== "workspace") throw new Error("无效的偏好范围。");
			return modify(() => {
				const target = scopeOf(scope, workspaceId);
				const index = target.entries.findIndex((item) => item.entry === entry);
				if (index < 0) throw new Error("这条偏好已不存在。");
				const [removed] = target.entries.splice(index, 1);
				if (removed.auto) {
					const marks = [fingerprint(removed.text), fingerprint(removed.auto.quote)];
					target.dismissed = [...(target.dismissed ?? []).filter((mark) => !marks.includes(mark)), ...marks].slice(
						-dismissedLimit,
					);
				}
				return { entry: removed.entry, text: removed.text };
			});
		},
		/**
		 * 把一条自动归纳转为手动偏好：去掉来源，开始占手动偏好的额度。
		 * @param {{workspaceId: string, entry: string}} input 条目
		 * @returns {Promise<{entry: string, text: string}>} 转换后的条目
		 */
		async keepPreference({ workspaceId, entry }) {
			return modify(() => {
				const target = scopeOf("workspace", workspaceId);
				const item = target.entries.find((candidate) => candidate.entry === entry);
				if (!item) throw new Error("这条偏好已不存在。");
				if (!item.auto) return { entry: item.entry, text: item.text };
				if (total(manual(target.entries)) + chars(item.text) > scopeLimit) throw new Error(overLimit("workspace"));
				delete item.auto;
				item.updatedAt = now();
				return { entry: item.entry, text: item.text };
			});
		},
		/**
		 * 打开或关闭自动归纳偏好；关掉后已归纳的条目保留并照常带入。
		 * @param {boolean} enabled 是否开启
		 * @returns {Promise<void>}
		 */
		async setAutoLearn(enabled) {
			if (typeof enabled !== "boolean") throw new Error("无效的自动归纳开关。");
			return modify(() => {
				if (enabled) delete data.autoLearn;
				else data.autoLearn = false;
			});
		},
		/**
		 * 写入自动归纳的偏好，逐条核对：引文须出自这批用户原话，内容合规、不像凭据、不与已有偏好重复、不是用户删过的；
		 * replaces 只能指本工作区的自动归纳（原位替换、编号不变）。已满 5 条时替换归纳最早的一条。
		 * 整理期间关掉记忆或自动归纳、清空过时整批丢弃。
		 * @param {{workspaceId: string, session: string, inputs: string[], items: {text: string, quote: string, replaces?: string}[], startedAt: number}} input
		 *   工作区、来源会话、这次整理涉及的用户原话、模型归纳的条目与整理开始的时间
		 * @returns {Promise<{added: object[], replaced: object[], dropped: {text: string, reason: string}[], skipped?: string}>} 写入结果
		 */
		async learn({ workspaceId, session, inputs, items, startedAt }) {
			requireWorkspaceId(workspaceId);
			return modify(() => {
				const result = { added: [], replaced: [], dropped: [] };
				const target = data.workspaces[workspaceId];
				if (
					!data.enabled ||
					data.autoLearn === false ||
					data.since > startedAt ||
					(data.clearedAt ?? 0) > startedAt ||
					(target?.clearedAt ?? 0) > startedAt
				)
					return { ...result, skipped: "changed" };
				const scope = scopeOf("workspace", workspaceId);
				const said = inputs.map(squash);
				const at = now();
				for (const item of items) {
					const drop = (reason) => result.dropped.push({ text: String(item.text), reason });
					let text;
					try {
						text = preferenceText(item.text);
					} catch {
						drop("invalid");
						continue;
					}
					const quote = squash(String(item.quote ?? ""));
					if (!quote || !said.some((input) => input.includes(quote))) drop("quote");
					else if (looksSensitive(quote)) drop("sensitive");
					else if ([...scope.entries, ...data.global.entries].some((entry) => fold(entry.text) === fold(text)))
						drop("duplicate");
					else if (scope.dismissed?.some((mark) => mark === fingerprint(text) || mark === fingerprint(quote)))
						drop("dismissed");
					else {
						const old = item.replaces && scope.entries.find((entry) => entry.entry === item.replaces);
						if (item.replaces && !old?.auto) {
							drop("replaces");
							continue;
						}
						const saved = { entry: old?.entry, text, updatedAt: at, auto: { quote, session, at } };
						if (old) {
							scope.entries[scope.entries.indexOf(old)] = saved;
							result.replaced.push(saved);
							continue;
						}
						const autos = scope.entries.filter((entry) => entry.auto);
						if (autos.length >= autoLimit) {
							const oldest = autos.reduce((first, entry) => (entry.auto.at < first.auto.at ? entry : first));
							scope.entries.splice(scope.entries.indexOf(oldest), 1);
						}
						saved.entry = `w${scope.next++}`;
						scope.entries.push(saved);
						result.added.push(saved);
					}
				}
				return result;
			});
		},
		/**
		 * 清空：按工作区删偏好与摘要并记下清空时间；全部清空还删资料并把起点改为现在。
		 * @param {{workspaceId?: string, all?: boolean}} input 范围
		 * @returns {Promise<void>}
		 */
		async clear({ workspaceId, all } = {}) {
			if (!all) requireWorkspaceId(workspaceId);
			return modify(async () => {
				if (all) {
					const at = now();
					data.profile = emptyProfile();
					data.global = { ...emptyScope(), next: data.global.next };
					// 保留各工作区的编号计数，清空前用过的编号不复用。
					data.workspaces = Object.fromEntries(
						Object.entries(data.workspaces).map(([id, scope]) => [id, { next: scope.next, entries: [] }]),
					);
					data.since = at;
					data.clearedAt = at;
					for (const id of await summaryWorkspaces()) await writeSummaries(id, {});
					summaryCache.clear();
					// 伙伴笔记一并清空，保留编号计数；笔记文件读不出时无法改写，留给重启后再清。
					if (!notesUnavailable && Object.keys(notes).length) {
						notes = Object.fromEntries(
							Object.entries(notes).map(([id, scope]) => [
								id,
								{ next: scope.next, entries: [], clearedAt: at, changedAt: at },
							]),
						);
						await writeJson(notesLocation, { schemaVersion: 1, partners: notes });
					}
					// 笔记的旧版本一并删掉；历史文件读不出时改不到，记一笔，读回时按全部清空的时间补删。
					if (historyUnavailable) log({ category: "memory-history-skipped", reason: "clear-all" });
					else if (Object.keys(history).length) {
						history = {};
						await writeHistory();
					}
					return;
				}
				const target = scopeOf("workspace", workspaceId);
				data.workspaces[workspaceId] = { next: target.next, entries: [], clearedAt: now() };
				await writeSummaries(workspaceId, {});
			});
		},
		/**
		 * 某位伙伴的笔记，供伙伴页与整理使用。
		 * 最近一版是整理前、且整理后笔记没再改过时带 tidy：恢复那一版即撤销整理。
		 * @param {string} partner 伙伴 ID
		 * @returns {{entries: {entry: string, text: string, updatedAt: number}[], chars: number, limit: number, tidiedAt?: number, tidy?: {version: string, before: number, after: number}, unavailable?: string}} 笔记
		 */
		notes(partner) {
			requirePartnerId(partner);
			const scope = notes[partner];
			const latest = history[partner]?.[0];
			// 整理只记 tidiedAt、不改 changedAt；之后任何新增、编辑、删除、清空、恢复都会把 changedAt 推到整理之后。
			const tidy =
				latest?.reason === "tidy" && scope && (scope.changedAt ?? 0) < latest.at
					? { version: latest.id, before: latest.entries.length, after: scope.entries.length }
					: undefined;
			return {
				entries: structuredClone(scope?.entries ?? []),
				chars: total(scope?.entries ?? []),
				limit: notesLimit,
				...(scope?.tidiedAt && { tidiedAt: scope.tidiedAt }),
				...(tidy && { tidy }),
				...(notesUnavailable && { unavailable: notesUnavailableText }),
			};
		},
		/**
		 * 某位伙伴笔记的旧版本，最新的在前，供伙伴页的版本历史使用。
		 * @param {string} partner 伙伴 ID
		 * @returns {{versions: {id: string, at: number, reason: string, entry?: string, entries: {entry: string, text: string}[]}[], unavailable?: string}} 旧版本
		 */
		noteVersions(partner) {
			requirePartnerId(partner);
			return {
				versions: (history[partner] ?? []).map(({ id, at, reason, entry, entries }) => ({
					id,
					at,
					reason,
					...(entry && { entry }),
					entries: entries.map((item) => ({ entry: item.entry, text: item.text })),
				})),
				...(historyUnavailable && { unavailable: historyUnavailableText }),
			};
		},
		/**
		 * 把伙伴的笔记恢复到某个旧版本，编号沿用当时的编号；恢复前的笔记先存成一个版本，恢复本身也能撤回。
		 * @param {{partner: string, version: string}} input 伙伴与版本 ID
		 * @returns {Promise<void>}
		 */
		async restoreNotes({ partner, version }) {
			return modifyNotes(() => {
				if (historyUnavailable) throw new Error(historyUnavailableText);
				const target = noteScope(partner);
				const saved = history[partner]?.find((item) => item.id === version);
				if (!saved) throw new Error("这个版本已不存在。");
				remember(partner, "restore");
				target.entries = structuredClone(saved.entries);
				// 编号只增不减，版本里的编号都小于 next；读坏的计数也不让它回退到已用过的编号。
				const used = Math.max(...saved.entries.map(({ entry }) => Number(entry.slice(1))));
				target.next = Math.max(target.next, used + 1);
				target.changedAt = now();
			});
		},
		/**
		 * 新增或编辑一条伙伴笔记。内容相同时：新增返回已有条目并标 existing，编辑报错。
		 * @param {{partner: string, entry?: string, text: string}} input 笔记
		 * @returns {Promise<{entry: string, text: string, existing?: true, left: number}>} 保存结果与剩余字数
		 */
		async saveNote({ partner, entry, text }) {
			const value = noteText(text);
			return modifyNotes(() => {
				const target = noteScope(partner);
				const old = entry === undefined ? undefined : target.entries.find((item) => item.entry === entry);
				if (entry !== undefined && !old) throw new Error("这条笔记已不存在。");
				const duplicate = target.entries.find((item) => item !== old && fold(item.text) === fold(value));
				const left = () => notesLimit - total(target.entries);
				if (duplicate) {
					if (old) throw new Error("已有相同的笔记。");
					return { entry: duplicate.entry, text: duplicate.text, existing: true, left: left() };
				}
				if (total(target.entries.filter((item) => item !== old)) + chars(value) > notesLimit)
					throw new Error(`这位伙伴的笔记合计最多 ${notesLimit} 字，请合并或删除旧笔记。`);
				// 只有编辑会丢掉原文，新增不留版本。
				if (old && old.text !== value) remember(partner, "edit", entry);
				const saved = { entry: old?.entry ?? `p${target.next++}`, text: value, updatedAt: now() };
				if (old) target.entries[target.entries.indexOf(old)] = saved;
				else target.entries.push(saved);
				target.changedAt = saved.updatedAt;
				return { entry: saved.entry, text: value, left: left() };
			});
		},
		/**
		 * 删除一条伙伴笔记；编号删除后不复用。
		 * @param {{partner: string, entry: string}} input 条目
		 * @returns {Promise<{entry: string, text: string}>} 被删除的条目
		 */
		async deleteNote({ partner, entry }) {
			return modifyNotes(() => {
				const target = noteScope(partner);
				const index = target.entries.findIndex((item) => item.entry === entry);
				if (index < 0) throw new Error("这条笔记已不存在。");
				remember(partner, "delete", entry);
				const [removed] = target.entries.splice(index, 1);
				target.changedAt = now();
				return { entry: removed.entry, text: removed.text };
			});
		},
		/**
		 * 清空某位伙伴的笔记，保留编号计数。
		 * @param {string} partner 伙伴 ID
		 * @returns {Promise<void>}
		 */
		async clearNotes(partner) {
			return modifyNotes(() => {
				const target = noteScope(partner);
				remember(partner, "clear");
				const at = now();
				notes[partner] = { next: target.next, entries: [], clearedAt: at, changedAt: at };
			});
		},
		/**
		 * 写回整理结果：只合并、删去，不新增。整理开始后笔记被改过、结果条数或字数变多、有不合规的条目时丢弃结果；
		 * 无论是否写回都记下整理时间，当天不再重试。原文不变的条目保留编号，其余用新编号。
		 * 写回前把整理前的笔记存成一个版本，供「撤销整理」；版本历史读不出时丢弃结果（reason 为 history）；结果与原来相同时不留版本。
		 * @param {string} partner 伙伴 ID
		 * @param {unknown} texts 整理后的笔记文字
		 * @param {number} startedAt 本次整理开始的时间
		 * @returns {Promise<{replaced: boolean, reason?: string}>} 是否写回与丢弃原因
		 */
		async replaceNotes(partner, texts, startedAt) {
			return modifyNotes(() => {
				const target = notes[partner];
				if (!target || !data.enabled || unavailable) return { replaced: false, reason: "unavailable" };
				target.tidiedAt = now();
				if ((target.changedAt ?? 0) >= startedAt) return { replaced: false, reason: "changed" };
				let next;
				try {
					if (!Array.isArray(texts)) throw new Error();
					next = texts.map(noteText);
				} catch {
					return { replaced: false, reason: "invalid" };
				}
				if (new Set(next.map(fold)).size !== next.length) return { replaced: false, reason: "duplicate" };
				const length = next.reduce((sum, text) => sum + chars(text), 0);
				if (next.length > target.entries.length || length > total(target.entries) || length > notesLimit)
					return { replaced: false, reason: "grew" };
				// 留不下整理前的版本就不整理，免得合并坏了找不回。
				if (historyUnavailable) return { replaced: false, reason: "history" };
				const unchanged =
					next.length === target.entries.length && next.every((text, index) => text === target.entries[index].text);
				if (!unchanged) remember(partner, "tidy");
				const kept = new Map(target.entries.map((item) => [fold(item.text), item]));
				target.entries = next.map(
					(text) => kept.get(fold(text)) ?? { entry: `p${target.next++}`, text, updatedAt: target.tidiedAt },
				);
				return { replaced: true };
			});
		},
		/**
		 * 删除伙伴时删掉它的笔记与旧版本。
		 * @param {string} partner 伙伴 ID
		 * @returns {Promise<void>}
		 */
		async removePartner(partner) {
			requirePartnerId(partner);
			// 历史文件读不出时改不到，记一笔；读回时按笔记里已没有它的记录补删。
			if (historyUnavailable) log({ category: "memory-history-skipped", reason: "remove-partner" });
			if (!notes[partner] && !history[partner]) return;
			return modifyNotes(() => {
				delete notes[partner];
				if (!history[partner]) return;
				const { [partner]: _, ...rest } = history;
				history = rest;
				historyChanged = true;
			});
		},
		/**
		 * 累加一次整理的调用与 tokens。
		 * @param {number} tokens 本次用量
		 * @returns {Promise<void>}
		 */
		recordCall(tokens) {
			return modify(() => {
				data.stats.calls += 1;
				data.stats.tokens += Number.isFinite(tokens) && tokens > 0 ? tokens : 0;
			});
		},
		/**
		 * 读取某个会话的摘要记录（含墓碑）。
		 * @param {string} workspaceId 工作区编号
		 * @param {string} session 会话编号
		 * @returns {Promise<object | undefined>} 摘要记录
		 */
		async summary(workspaceId, session) {
			requireWorkspaceId(workspaceId);
			return serial(async () => structuredClone((await readSummaries(workspaceId))[session]));
		},
		/**
		 * 某个工作区全部有内容的摘要，按更新时间从新到旧。
		 * @param {string} workspaceId 工作区编号
		 * @returns {Promise<{session: string, title: string, content: string, updatedAt: number}[]>} 摘要
		 */
		async summaries(workspaceId) {
			requireWorkspaceId(workspaceId);
			return serial(async () =>
				Object.entries(await readSummaries(workspaceId))
					.filter(([, summary]) => summary.content)
					.map(([session, { title, content, updatedAt }]) => ({ session, title, content, updatedAt }))
					.sort((left, right) => right.updatedAt - left.updatedAt),
			);
		},
		/**
		 * 写回一条摘要。生成期间被关闭、清空，或该会话的摘要在开始后被删除、更新时丢弃结果。
		 * 超过每个工作区 200 条时，把最旧的转成只记位置的墓碑。
		 * @param {string} workspaceId 工作区编号
		 * @param {string} session 会话编号
		 * @param {{title: string, content: string, through: {requestId: string, endedAt: number}}} record 摘要
		 * @param {number} startedAt 本次整理开始的时间
		 * @returns {Promise<boolean>} 是否写入
		 */
		async putSummary(workspaceId, session, record, startedAt) {
			requireWorkspaceId(workspaceId);
			return serial(async () => {
				if (
					unavailable ||
					!data.enabled ||
					data.since > startedAt ||
					(data.workspaces[workspaceId]?.clearedAt ?? 0) > startedAt
				)
					return false;
				const summaries = { ...(await readSummaries(workspaceId)) };
				if ((summaries[session]?.updatedAt ?? 0) > startedAt) return false;
				const saved = summaryFrom({ ...record, content: redact(record.content), updatedAt: now() });
				if (!saved) return false;
				summaries[session] = saved;
				const live = Object.entries(summaries)
					.filter(([, item]) => item.content)
					.sort(([, left], [, right]) => left.updatedAt - right.updatedAt);
				for (const [id, item] of live.slice(0, Math.max(0, live.length - summariesPerWorkspace)))
					summaries[id] = { ...item, title: "", content: "" };
				await writeSummaries(workspaceId, summaries);
				return true;
			});
		},
		/**
		 * 删除一条摘要，留下只记位置的墓碑：该会话有新消息前不会重新生成。
		 * @param {string} workspaceId 工作区编号
		 * @param {string} session 会话编号
		 * @returns {Promise<boolean>} 是否删除了摘要
		 */
		async deleteSummary(workspaceId, session) {
			requireWorkspaceId(workspaceId);
			return serial(async () => {
				const summaries = { ...(await readSummaries(workspaceId)) };
				const old = summaries[session];
				if (!old?.content) return false;
				summaries[session] = { ...old, title: "", content: "", updatedAt: Math.max(now(), old.updatedAt + 1) };
				await writeSummaries(workspaceId, summaries);
				return true;
			});
		},
		/**
		 * 会话删除后，连墓碑一起删掉它们的摘要。
		 * @param {string[]} sessions 会话编号
		 * @returns {Promise<void>}
		 */
		removeSessions(sessions) {
			const ids = new Set(sessions);
			if (!ids.size) return Promise.resolve();
			return serial(async () => {
				for (const workspaceId of await summaryWorkspaces()) {
					// 读不出的摘要文件跳过，不阻塞会话文件的清理；残留的摘要在会话不存在时不会被搜到。
					const summaries = await readSummaries(workspaceId).catch(() => undefined);
					if (!summaries || !Object.keys(summaries).some((id) => ids.has(id))) continue;
					await writeSummaries(workspaceId, Object.fromEntries(Object.entries(summaries).filter(([id]) => !ids.has(id))));
				}
			});
		},
	};
}
