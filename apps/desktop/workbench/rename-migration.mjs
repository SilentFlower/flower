/**
 * 过渡用：企业改过资料目录名或产品名后，把已装电脑上的资料接过来。策略不写 product.formerUserDataNames 与
 * product.formerNames 就什么都不做；没有企业再用时，连同这两个字段一起删掉。
 * 资料目录那一段要确认没人还在用改名前的版本才能删：没有它，直接升上来的人会看到空白的应用。
 */
import {
	closeSync,
	lstatSync,
	openSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, sep } from "node:path";

const windows = process.platform === "win32";
/** Windows 的路径不分大小写。@param {string} path 路径 @returns {string} 比较用的写法 */
const fold = (path) => (windows ? path.toLowerCase() : path);
// 改名到建好联接之间断电时，凭它知道新目录才是完整的那一份；内容是旧目录名。
const markerName = "renaming";

/** 这个位置上是什么。@param {string} path 路径 @returns {"directory" | "other" | undefined} 真实目录、链接或文件、什么都没有 */
function kindOf(path) {
	const info = lstatSync(path, { throwIfNoEntry: false });
	return info && (info.isDirectory() ? "directory" : "other");
}

/**
 * 有没有应用正开着这份资料。Windows 看单实例锁文件能不能以写方式打开（开着时被独占）；
 * Mac 改名不会被占用拦住，看锁记着的进程还在不在。
 * @param {string} path 资料目录 @returns {boolean} 开着为 true
 */
function inUse(path) {
	try {
		if (windows) {
			closeSync(openSync(join(path, "lockfile"), "r+"));
			return false;
		}
		process.kill(Number(/-(\d+)$/.exec(readlinkSync(join(path, "SingletonLock")))?.[1]), 0);
		return true;
	} catch (error) {
		return windows ? error.code !== "ENOENT" : error.code === "EPERM";
	}
}

/** 改名，被杀毒软件等短暂占用时重试两次。@param {string} from 原路径 @param {string} to 新路径 @returns {void} */
function renamePatiently(from, to) {
	for (let left = 2; ; left--) {
		try {
			return renameSync(from, to);
		} catch (error) {
			if (!left) throw error;
			// 建窗口之前同步等一下，这时还没有别的事可做。
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
		}
	}
}

/** 在旧位置建一个指向新目录的联接：装回的旧版、聊天原文里写过的旧路径都靠它。@param {string} profile 新目录 @param {string} former 旧位置 @returns {void} */
function link(profile, former) {
	symlinkSync(profile, former, "junction");
}

/** 清掉标记。清不掉（正被安全软件占用）没有关系，下次打开再清，不能因此打不开应用。@param {string} path 资料目录 @returns {void} */
function clearMarker(path) {
	try {
		rmSync(join(path, markerName), { force: true });
	} catch {}
}

const reasonOf = (error) => error.code ?? String(error);

/**
 * 接着做上次断在中间的改名。带标记的新目录是完整的那一份；旧位置期间又被旧版建出来的目录换个名字留着，不合并也不删。
 * @param {string} profile 新目录 @returns {{profile: string, problem?: string}} 同 migrateProfile
 */
function resume(profile) {
	try {
		const former = join(dirname(profile), readFileSync(join(profile, markerName), "utf8"));
		if (kindOf(former) === "directory") {
			// 旧版正开着它自己建的那份：这次也用那份，单实例锁会唤起它的窗口；用新目录的话两边会同时各写各的。
			if (inUse(former)) return { profile: former, problem: "旧版还开着，下次再接着换" };
			renamePatiently(former, `${former}-old-${Date.now()}`);
		}
		if (!kindOf(former)) link(profile, former);
	} catch (error) {
		return { profile, problem: reasonOf(error) };
	}
	clearMarker(profile);
	return { profile };
}

/**
 * 把旧名字的资料目录改成新名字，旧位置留联接。要在 Electron 用到资料目录之前调用。
 * 任何一步不成都退回能用的那一份，这次照常打开，下次再试；不复制、不合并、不删资料，也不抛错。
 * @param {string} profile 现在的资料目录 @param {readonly string[]} formers 以前的资料目录，最近的在前
 * @returns {{profile: string, problem?: string}} 这次要用的资料目录，以及没换成的原因（记日志）
 */
export function migrateProfile(profile, formers) {
	if (kindOf(profile)) {
		if (kindOf(join(profile, markerName))) return resume(profile);
		return formers.some((path) => kindOf(path) === "directory")
			? { profile, problem: "新旧资料目录都在，用新的，旧的没有动" }
			: { profile };
	}
	const former = formers.find((path) => kindOf(path) === "directory");
	if (!former) return { profile };
	// 旧版还开着：这次仍用旧目录，单实例锁会照常唤起它的窗口。
	if (inUse(former)) return { profile: former, problem: "旧版还开着" };
	try {
		writeFileSync(join(former, markerName), basename(former));
		renamePatiently(former, profile);
	} catch (error) {
		clearMarker(former);
		return { profile: former, problem: reasonOf(error) };
	}
	try {
		link(profile, former);
	} catch (error) {
		// 没有联接时旧版会另建一份空资料，两边从此分开，所以改回去；改不回去就用新的，标记留着下次补联接。
		try {
			renamePatiently(profile, former);
		} catch {
			return { profile, problem: reasonOf(error) };
		}
		clearMarker(former);
		return { profile: former, problem: reasonOf(error) };
	}
	clearMarker(profile);
	return { profile };
}

// 同一份资料的其他写法与现在的写法，启动时定下。
let aliases = [];
let current = "";

/** 记下资料目录现在与以前的位置，供 currentPath 换算。@param {string} profile 正在用的资料目录 @param {readonly string[]} others 其他名字的位置 @returns {void} */
export function useProfileAliases(profile, others) {
	current = profile;
	aliases = others.filter((path) => path !== profile);
}

/**
 * 以前记下的、在旧资料目录里的绝对路径换成现在的写法；别的路径原样返回。读取时换、不改写文件：
 * 装回旧版期间又会写进旧路径，改写一次总会漏。
 * @template T @param {T} path 路径 @returns {T | string} 现在的路径
 */
export function currentPath(path) {
	if (typeof path !== "string") return path;
	const alias = aliases.find((root) => fold(path).startsWith(fold(root + sep)));
	return alias ? current + path.slice(alias.length) : path;
}

/**
 * 换掉记录里各层 root 字段（会话、侧边追问、群聊的文件夹与来历）的旧资料目录：「文档」写不了时，对话的文件夹放在资料目录里。
 * @template T @param {T} value 从资料文件读出的内容 @returns {T} 换好的内容，不改原对象
 */
export function currentRoots(value) {
	if (!aliases.length || !value || typeof value !== "object") return value;
	if (Array.isArray(value)) return value.map(currentRoots);
	return Object.fromEntries(
		Object.entries(value).map(([key, item]) => [key, key === "root" ? currentPath(item) : currentRoots(item)]),
	);
}

/**
 * 用量统计里旧产品名的服务并进现在的名字，同一天两个名字都有时各数字相加。
 * @param {{days: Record<string, Record<string, Record<string, number>>>}} data 用量统计，直接改 @param {readonly string[]} formers 以前的产品名
 * @param {string} name 现在的产品名 @returns {object} 同一个对象
 */
export function mergeRenamedUsage(data, formers, name) {
	for (const day of Object.values(data.days))
		for (const [key, entry] of Object.entries(day)) {
			const [service, ...rest] = key.split("\u0000");
			if (!formers.includes(service)) continue;
			const renamed = [name, ...rest].join("\u0000");
			const total = day[renamed];
			if (total) for (const [field, amount] of Object.entries(entry)) total[field] = (total[field] ?? 0) + amount;
			else day[renamed] = entry;
			delete day[key];
		}
	return data;
}

/**
 * 装回某个旧版之前，让它平常打开时用的资料目录名指向现在的资料，并给出这次该传给它的写法。
 * 改名后才装的员工从没有过旧目录，不先建好联接，装回后看到的是空白的应用。
 * 写法也要是它自己的：Windows 按这个字符串找已经开着的窗口，不同时员工再点图标没有反应。
 * @param {string} resources 那个版本的 resources 目录 @param {string} profile 正在用的资料目录
 * @returns {string} 资料目录 @throws 联接建不成，或那个名字下已经是另一份资料：装回后看到的不是现在的对话，所以不能装回
 */
export function profileForReturn(resources, profile) {
	const real = realpathSync(profile);
	let name;
	try {
		name = JSON.parse(readFileSync(join(resources, "enterprise.json"), "utf8")).product.userDataName;
	} catch {
		// 开源版没有策略，也没有改过名。
		return real;
	}
	const named = join(dirname(real), name);
	// 只管策略写明的那几个名字：用 --user-data-dir 另指的资料目录旁边不留东西。
	if (!aliases.some((path) => fold(path) === fold(named))) return real;
	if (!kindOf(named)) link(real, named);
	if (realpathSync(named) !== real) throw new Error("旧版的资料目录里是另一份资料，不能装回。");
	return named;
}
