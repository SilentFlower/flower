/**
 * 更新日志：把 release-notes/<版本>.txt 的写法解析成分组条目，并按更新渠道合并。
 * 应用、打包脚本与发布脚本（scripts/changelog.mjs）共用，不要另写一份解析。
 *
 * 写法：第一行可写日期（2026-12-28）；「新功能」「改进」「修复」「仅测试版」单独成行作分组标题，其后每行一条「短标题：说明」。
 * 「仅测试版」写只影响测试版用户的改动，合并成稳定版日志时略去。
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { newerVersion, parseLabel, sameRelease, versionLabel, versionPattern } from "./desktop-version.mjs";
import { writeJson } from "./storage.mjs";

const product = "Flower Desktop";
const betaOnly = "仅测试版";
/** 没有分组标题的旧写法归到这一组。 */
const plainGroup = "更新";
const groupOrder = ["新功能", "改进", "修复", plainGroup, betaOnly];
const headings = new Set(["新功能", "改进", "修复", betaOnly]);
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
/** 线上日志文件的上限，读取与生成都按它核对。 */
export const changelogLimit = 1024 * 1024;
/** 更新清单里说明的上限：0.1.30 及以前的应用只显示这么多，清单本身也限 32 KB。 */
export const notesLimit = 4000;

/** 新版本在前。@param {{version: string}} a @param {{version: string}} b @returns {number} 排序值 */
const newestFirst = (a, b) => (newerVersion(a.version, b.version) ? -1 : newerVersion(b.version, a.version) ? 1 : 0);

/**
 * 解析一个版本的说明。
 * @param {string} text release-notes 文件的内容，或更新清单里的 notes
 * @returns {{date?: string, groups: {title: string, items: {title?: string, text: string}[]}[]}} 日期与按固定顺序排列的分组
 */
export function parseNotes(text) {
	const lines = text
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	const date = datePattern.test(lines[0] ?? "") ? lines.shift() : undefined;
	const groups = new Map();
	let heading;
	for (const line of lines) {
		if (headings.has(line)) {
			heading = line;
			continue;
		}
		const group = heading ?? (line.startsWith("修复") ? "修复" : plainGroup);
		const [, title, body] = /^([^：:]{1,16})[：:]\s*(.+)$/.exec(line) ?? [];
		if (!groups.has(group)) groups.set(group, []);
		groups.get(group).push(title ? { title, text: body } : { text: line });
	}
	return {
		...(date && { date }),
		groups: groupOrder.filter((title) => groups.has(title)).map((title) => ({ title, items: groups.get(title) })),
	};
}

/**
 * 合并几个版本的改动：同类放在一起，新版本的在前。
 * @param {{notes: string}[]} entries 新版本在前的日志项
 * @param {boolean} [beta] 是否保留「仅测试版」
 * @returns {{title: string, items: {title?: string, text: string}[]}[]} 分组
 */
function mergeGroups(entries, beta = false) {
	const parsed = entries.flatMap(({ notes }) => parseNotes(notes).groups);
	return groupOrder
		.filter((title) => beta || title !== betaOnly)
		.map((title) => ({ title, items: parsed.filter((group) => group.title === title).flatMap(({ items }) => items) }))
		.filter(({ items }) => items.length);
}

/**
 * 合并后的说明文字，写进稳定版更新清单。超过上限时按整行截断：旧版应用没有日志弹窗，只看得到这一段。
 * @param {{notes: string}[]} entries 新版本在前的日志项
 * @returns {string} 不超过 notesLimit 的文字
 */
export function mergeNotes(entries) {
	const lines = mergeGroups(entries).flatMap(({ title, items }) => [
		...(title === plainGroup ? [] : [title]),
		...items.map((item) => (item.title ? `${item.title}：${item.text}` : item.text)),
	]);
	const more = "其余改动见更新后的更新日志。";
	if (lines.join("\n").length <= notesLimit) return lines.join("\n");
	while (lines.length && [...lines, more].join("\n").length > notesLimit) lines.pop();
	return [...lines, more].join("\n");
}

/**
 * 核对日志文件并取出各版本，新版本在前。
 * @param {unknown} data flower-desktop-changelog.json 的内容
 * @returns {{version: string, date?: string, stable?: boolean, notes: string}[]} 日志项；stable 为假表示还没发过稳定版
 */
export function changelogEntries(data) {
	if (data?.product !== product || !Array.isArray(data.versions) || data.versions.length > 2000)
		throw new Error("更新日志的格式不对。");
	const seen = new Set();
	const entries = data.versions.map(({ version, date, stable, notes } = {}) => {
		if (
			typeof version !== "string" ||
			!versionPattern.test(version) ||
			seen.has(version) ||
			typeof notes !== "string" ||
			(date !== undefined && !datePattern.test(date)) ||
			(stable !== undefined && typeof stable !== "boolean")
		)
			throw new Error("更新日志的内容不对。");
		seen.add(version);
		return { version, ...(date && { date }), ...(stable !== undefined && { stable }), notes };
	});
	return entries.sort(newestFirst);
}

/** 日志文件的内容。@param {object[]} entries 日志项 @returns {string} JSON 文字 */
export const changelogText = (entries) =>
	`${JSON.stringify({ product, versions: [...entries].sort(newestFirst) }, null, "\t")}\n`;

/**
 * 登记一个版本；已有时更新说明，但发过稳定版的记录不会改回去（重跑旧标签时）。
 * 同一个号转过稳定版以后不收别的包：转正用的是测试过的那个包，再收一个就会有两个不同的包都叫 1.0.0。
 * @param {object[]} entries 现有日志项
 * @param {{version: string, notes: string, stable: boolean}} entry 新版本，日期取自说明第一行
 * @returns {object[]} 新的日志项
 */
export function addEntry(entries, { version, notes, stable }) {
	if (entries.some((entry) => entry.stable && entry.version !== version && sameRelease(entry.version, version)))
		throw new Error(`${versionLabel(version, true)} 已经转过稳定版，测试版要用更高的号。`);
	const known = entries.find((entry) => entry.version === version);
	const { date } = parseNotes(notes);
	const added = { version, ...(date && { date }), stable: stable || known?.stable === true, notes: notes.trim() };
	return [...entries.filter((entry) => entry !== known), added].sort(newestFirst);
}

/**
 * 把一个测试版登记为稳定版。只能转这个号最新的那个测试版：否则用着更新的测试版的人换回稳定版后收不到它。
 * 转过以后这个号不再登记别的包（见 addEntry），重跑已经转过的不受影响。
 * @param {object[]} entries 现有日志项
 * @param {string} version 要转正的版本
 * @returns {{entries: object[], notes: string}} 新的日志项，与上一个稳定版以来合并的说明（只由版本号与日志决定，重跑结果相同）
 */
export function promoteEntry(entries, version) {
	const target = entries.find((entry) => entry.version === version);
	if (!target) throw new Error(`更新日志里没有 ${versionLabel(version, false)}，请先发布到测试版。`);
	const [latest] = entries.filter((entry) => sameRelease(entry.version, version)).sort(newestFirst);
	if (!target.stable && latest !== target)
		throw new Error(`最新的测试版是 ${versionLabel(latest.version, false)}，不能转 ${versionLabel(version, false)}。`);
	const previous = [...entries]
		.sort(newestFirst)
		.find((entry) => entry.stable !== false && newerVersion(version, entry.version));
	const covered = entries.filter(
		(entry) => !newerVersion(entry.version, version) && (!previous || newerVersion(entry.version, previous.version)),
	);
	return {
		entries: entries.map((entry) => (entry === target ? { ...entry, stable: true } : entry)),
		notes: mergeNotes(covered.sort(newestFirst)),
	};
}

/**
 * 随应用带的日志与线上的合在一起，同一版本以线上为准（线上才知道有没有发过稳定版）。
 * @param {object[]} bundled 随应用带的 @param {object[]} online 线上的
 * @returns {object[]} 日志项，新版本在前
 */
export function combineEntries(bundled, online) {
	const versions = new Set(online.map(({ version }) => version));
	return [...online, ...bundled.filter(({ version }) => !versions.has(version))].sort(newestFirst);
}

/**
 * 界面要显示的日志。测试版渠道每一版一项；稳定版渠道只列发过稳定版的版本，中间没转正的改动并进它后面的那个稳定版。
 * @param {object} options 选项
 * @param {object[]} options.entries 日志项
 * @param {string} options.current 当前版本
 * @param {{version: string, notes: string}} [options.target] 可更新到的版本与清单里的说明；日志里还没有它时用清单的
 * @param {"stable" | "beta"} options.track 更新渠道
 * @returns {{pending?: {from: string, to: string, groups: object[], releases: object[]}, history: object[]}}
 *   pending 为从当前版本更新会得到的改动，history 为当前与以前的版本；每个版本为 { version, label, date?, beta, groups }，label 与 from、to 是给人看的写法
 */
export function changelogView({ entries, current, target, track }) {
	const beta = track === "beta";
	let known = entries;
	if (target && !entries.some(({ version }) => version === target.version)) {
		// 稳定版清单里的说明已经合并过上一个稳定版之后的改动，本机日志里的那几个测试版不能再并一次；更早的仍要列出。
		const previous = entries.find(({ version, stable }) => stable !== false && newerVersion(target.version, version));
		const floor = previous && newerVersion(previous.version, current) ? previous.version : current;
		known = combineEntries(
			[{ ...target, stable: !beta }],
			beta ? entries : entries.filter(({ version }) => !newerVersion(version, floor)),
		);
	}
	const label = (version) => versionLabel(version, known.find((entry) => entry.version === version)?.stable);
	/** 只取条件内的版本，把没列出的并进比它新的下一个。 */
	const releases = (included) => {
		const list = [];
		for (const entry of known.filter(included)) {
			if (beta || entry.stable !== false || entry.version === current || !list.length) list.push([entry]);
			else list.at(-1).push(entry);
		}
		return list.map((sources) => ({
			version: sources[0].version,
			label: label(sources[0].version),
			...(sources[0].date && { date: sources[0].date }),
			beta: sources[0].stable === false,
			groups: mergeGroups(sources, beta),
		}));
	};
	const pending =
		target && newerVersion(target.version, current)
			? ({ version }) => newerVersion(version, current) && !newerVersion(version, target.version)
			: undefined;
	return {
		...(pending && {
			pending: {
				from: label(current),
				to: label(target.version),
				groups: mergeGroups(known.filter(pending), beta),
				releases: releases(pending),
			},
		}),
		history: releases(({ version }) => !newerVersion(version, current)),
	};
}

/**
 * 从 release-notes 目录读出各版本的说明。
 * @param {string} directory 目录，每个版本一个「<版本>.txt」，版本写成 0.2.0-beta.1 这样（见 parseLabel）
 * @param {string} [through] 只取不高于它的版本
 * @returns {{version: string, date?: string, notes: string}[]} 日志项，新版本在前；不含有没有发过稳定版
 */
export function readNotes(directory, through) {
	return readdirSync(directory)
		.flatMap((name) => {
			const version = name.endsWith(".txt") && parseLabel(name.slice(0, -4));
			if (!version) return [];
			const notes = readFileSync(join(directory, name), "utf8").trim();
			const { date } = parseNotes(notes);
			return [{ version, ...(date && { date }), notes }];
		})
		.filter(({ version }) => through === undefined || !newerVersion(version, through))
		.sort(newestFirst);
}

/**
 * 本机的更新日志：随应用带的一份断网也能看，线上的取回后缓存到本机。
 * @param {object} options 选项
 * @param {string} options.bundled 随应用带的日志文件（打包时由 release-notes 生成）
 * @param {string} options.notes 没有随包文件时（开发环境）改读的 release-notes 目录
 * @param {string} options.cache 线上日志的缓存文件
 * @returns {{entries: () => object[], revision: () => number, latest: (current?: string) => {stable?: string, beta?: string, behind?: true}, isBeta: (version: string) => boolean, label: (version: string, stable?: boolean) => string, update: (data: unknown) => Promise<void>}}
 *   entries 为合并后的日志项；revision 为本次运行收下线上日志的次数，页面据此重取；latest 为线上日志里两个渠道各自最新的版本，给人看的写法，给了 current 时另用 behind 说明稳定版比它低；isBeta 为这个版本是否还没发过稳定版，线上日志里没有它时算不是；label 为给人看的写法，线上日志里没有它时按 stable；update 收下线上内容，格式不对时报错且保留原有的
 */
export function createChangelog({ bundled, notes, cache }) {
	const read = (load) => {
		try {
			return load();
		} catch {
			return [];
		}
	};
	const file = (path) => () => changelogEntries(JSON.parse(readFileSync(path, "utf8")));
	let own = read(file(bundled));
	if (!own.length) own = read(() => readNotes(notes));
	let online = read(file(cache));
	let revision = 0;
	const recorded = (version) => online.find((entry) => entry.version === version)?.stable;
	const label = (version, stable) => versionLabel(version, recorded(version) ?? stable);
	return {
		entries: () => combineEntries(own, online),
		revision: () => revision,
		latest(current) {
			const released = online.find(({ stable }) => stable !== false);
			return {
				stable: released && label(released.version),
				beta: online[0] && label(online[0].version),
				...(released && current && newerVersion(current, released.version) && { behind: true }),
			};
		},
		isBeta: (version) => recorded(version) === false,
		label,
		async update(data) {
			online = changelogEntries(data);
			revision++;
			await writeJson(cache, { product, versions: online });
		},
	};
}
