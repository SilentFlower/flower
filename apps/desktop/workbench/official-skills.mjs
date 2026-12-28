/**
 * 官方插件的技能单独更新：线上每个渠道一个签名过的文件，里面直接带各版技能的全部内容；应用自带一份配套测过的。
 * 只有说明与脚本这类文字，引擎与 Python 仍跟应用走。文件的写法与核对规则也给发布脚本（scripts/skills-feed.mjs）用。
 */
import { verify } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fetchText } from "./desktop-update.mjs";
import { newerVersion, versionPattern } from "./desktop-version.mjs";
import { parseSkill } from "./skills.mjs";
import { writeJson } from "./storage.mjs";

/** 线上文件的字节上限。 */
export const feedLimit = 2 * 1024 * 1024;
const releaseFile = "release.json";
const limits = { files: 64, file: 256 * 1024, total: 1024 * 1024 };
const segment = /^[\w-][\w.-]*(?<!\.)$/;
const tracks = ["stable", "beta"];
const checkTimeout = 30_000;

/** 线上文件名。@param {string} plugin 官方插件 id @param {string} track 渠道 @returns {string} 文件名 */
export const feedName = (plugin, track) => `${plugin}-skills${track === "beta" ? "-beta" : ""}.json`;

/**
 * 核对一版技能：版本号、最低应用版本、需要的组件与每个文件。
 * @param {object} release 一版 @returns {object} 只留认识的字段；不合规时抛错
 */
export function checkRelease({ version, minApp, needs = {}, files } = {}) {
	for (const value of [version, minApp, ...Object.values(needs)])
		if (typeof value !== "string" || !versionPattern.test(value)) throw new Error("技能的版本号或最低版本无效。");
	const entries = Object.entries(files ?? {});
	if (!entries.length || entries.length > limits.files) throw new Error(`一版技能要有 1～${limits.files} 个文件。`);
	const names = new Set();
	let total = 0;
	for (const [path, text] of entries) {
		const parts = path.split("/");
		if (parts.length < 2 || !parts.every((part) => segment.test(part))) throw new Error(`技能文件的路径无效：${path}`);
		// Windows 与 Mac 的文件名不分大小写，两个只差大小写的会互相覆盖。
		if (names.has(path.toLowerCase())) throw new Error(`技能文件重名：${path}`);
		names.add(path.toLowerCase());
		const size = typeof text === "string" && !text.includes("\0") ? Buffer.byteLength(text) : Infinity;
		total += size;
		if (size > limits.file || total > limits.total) throw new Error(`技能文件要是不太大的文字文件：${path}`);
	}
	for (const skill of new Set(entries.map(([path]) => path.split("/")[0]))) {
		if (typeof files[`${skill}/SKILL.md`] !== "string") throw new Error(`技能「${skill}」缺少 SKILL.md。`);
		parseSkill(files[`${skill}/SKILL.md`]);
	}
	return { version, minApp, needs, files };
}

/**
 * 读出签名过的线上文件：先验签，再核对是不是要的那个插件与渠道。渠道写在签名内容里，测试版的文件放到稳定地址也不认。
 * @param {string} text 文件内容 @param {{publicKey: object, plugin: string, track: string}} expected 公钥与期望的归属
 * @returns {{plugin: string, track: string, serial: number, versions: object[], payload: string, signature: string}} 内容；各版还没逐个核对
 */
export function readFeed(text, { publicKey, plugin, track }) {
	let feed;
	let envelope;
	try {
		envelope = JSON.parse(text);
		const signed = Buffer.from(envelope.payload, "utf8");
		if (verify(null, signed, publicKey, Buffer.from(envelope.signature, "base64"))) feed = JSON.parse(envelope.payload);
	} catch {
		// 与签名不对一样处理。
	}
	if (!feed) throw new Error("技能清单损坏或签名不对，没有采用。");
	const { serial, versions } = feed;
	if (feed.plugin !== plugin || feed.track !== track || !Number.isSafeInteger(serial) || !Array.isArray(versions))
		throw new Error("技能清单不是给这个插件或渠道的，没有采用。");
	return { plugin, track, serial, versions, payload: envelope.payload, signature: envelope.signature };
}

/** 目录里的全部文件。@param {string} root 目录 @returns {Record<string, string>} 以 / 分隔的相对路径 → 文字 */
function readFiles(root, prefix = "") {
	const files = {};
	for (const item of readdirSync(join(root, prefix), { withFileTypes: true })) {
		const path = prefix ? `${prefix}/${item.name}` : item.name;
		if (item.isDirectory()) Object.assign(files, readFiles(root, path));
		else files[path] = readFileSync(join(root, path), "utf8");
	}
	return files;
}

/**
 * 读一份技能源目录：release.json 写版本，其余子目录各是一个技能。
 * @param {string} root 目录 @returns {{version: string, minApp: string, needs: object, files: Record<string, string>}} 一版技能
 */
export function readSource(root) {
	const { [releaseFile]: release, ...files } = readFiles(root);
	return checkRelease({ ...JSON.parse(release), files });
}

/**
 * 管理一个官方插件的技能版本。
 * @param {object} options 选项
 * @param {string} options.plugin 官方插件 id
 * @param {string} options.bundled 应用自带的技能源目录，可在 app.asar 里
 * @param {string} options.directory 存线上文件与各版技能的目录
 * @param {string} options.appVersion 应用版本
 * @param {Record<string, string>} options.components 这版应用带的组件版本
 * @param {object} [options.publicKey] 验签用的公钥；没有时只用自带的
 * @param {{id: string, url: URL}} options.source 下载来源，同官方插件的组件
 * @param {Function} [options.fetcher] 网络请求
 * @param {() => string} options.track 当前更新渠道
 * @param {() => boolean} options.enabled 技能此刻是否提供给 AI；没有时不检查
 * @param {() => void} options.changed 状态变化时调用
 * @param {(entry: {category: string, message: string}) => void} [options.log] 记录失败原因
 * @param {number} [options.timeout] 一次检查的时间上限（毫秒），测试可调低
 * @returns {{state: Function, check: Function, resolve: Function}} 操作入口
 */
export function createSkillUpdates({
	plugin,
	bundled,
	directory,
	appVersion,
	components,
	publicKey,
	source,
	fetcher = fetch,
	track,
	enabled,
	changed,
	log = () => {},
	timeout = checkTimeout,
}) {
	const own = readSource(bundled);
	const feeds = {};
	const problems = {};
	let active;
	// 新对话会用的那一版；换渠道、收到新清单后重算，不在每次推送状态时读磁盘。
	let current;

	const report = (message) => log({ category: "skill-update-failed", message: `${plugin}：${message}` });
	if (publicKey)
		for (const name of tracks) {
			try {
				// 本机存的也重新验签：文件可能写坏或被改过。
				feeds[name] = readFeed(readFileSync(join(directory, feedName(plugin, name)), "utf8"), {
					publicKey,
					plugin,
					track: name,
				});
			} catch (error) {
				if (error.code !== "ENOENT") report(error.message);
			}
		}

	const listed = () => tracks.flatMap((name) => feeds[name]?.versions ?? []);
	/** 作废的版本。两个渠道里任一处作废都算：换渠道、或某个下载源还没同步撤回时，知道有问题的版本不能再回来。@returns {Set<string>} 版本号 */
	const withdrawn = () => new Set(listed().flatMap((entry) => (entry?.revoked ? entry.version : [])));

	/**
	 * 现在能用的各版，新的在前。
	 * @param {object[]} entries 从哪些线上版本里找 @returns {object[]} 各版；自带版作废时不在内
	 */
	function usable(entries) {
		const revoked = withdrawn();
		const online = entries.flatMap((entry) => {
			try {
				return entry.revoked ? [] : [checkRelease(entry)];
			} catch {
				// 以后加了新写法的版本，这版应用读不懂就跳过，不影响别的。
				return [];
			}
		});
		const supported = ({ version, minApp, needs }) =>
			version !== own.version &&
			!newerVersion(minApp, appVersion) &&
			Object.entries(needs).every(([id, lowest]) => components[id] && !newerVersion(lowest, components[id]));
		return [own, ...online.filter(supported)]
			.filter(({ version }) => !revoked.has(version))
			.sort((left, right) => (newerVersion(left.version, right.version) ? -1 : 1));
	}

	const folderOf = (version) => join(directory, `${plugin}-${version}`);

	/**
	 * 把一版技能写成真实文件夹：已有且逐字相同就直接用，缺了、多了或被改过就改对。
	 * 「内容相同」就是写完的标志，中途退出下次会补上，不用临时目录与改名。
	 * @param {object} release 一版 @returns {string | undefined} 文件夹，写不了时为空
	 */
	function place({ version, files }) {
		const root = folderOf(version);
		const present = () => {
			try {
				return readFiles(root);
			} catch {
				return {};
			}
		};
		const same = (found) =>
			Object.keys(found).length === Object.keys(files).length &&
			Object.entries(files).every(([path, text]) => found[path] === text);
		const found = present();
		if (same(found)) return root;
		try {
			rmSync(root, { recursive: true, force: true, maxRetries: 3 });
			for (const [path, text] of Object.entries(files)) {
				const target = join(root, ...path.split("/"));
				mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
				writeFileSync(target, text);
			}
			if (same(present())) {
				if (Object.keys(found).length) report(`${version} 在本机的文件缺了或被改过，已按签名过的内容改回。`);
				return root;
			}
			report(`${version} 写到本机后内容不对，可能被安全软件拦下了。`);
		} catch (error) {
			report(`${version} 写不到本机：${error.message}`);
		}
		return undefined;
	}

	/**
	 * 一条对话该用哪一版。
	 * @param {string} [kept] 它之前用的版本；还能用就不换，没有或不能用了给最新的
	 * @returns {{version: string, path: string}} 版本与技能所在目录
	 */
	function resolve(kept) {
		const releases = usable(feeds[track()]?.versions ?? []);
		// 已有的对话在两个渠道里找：换了渠道、新渠道还没取到时，也不能把它换掉。
		const before = kept && usable(listed()).find(({ version }) => version === kept);
		for (const release of before ? [before, ...releases] : releases) {
			const path = place(release);
			if (path) return { version: release.version, path };
		}
		// 都作废了或写不了资料目录：直接读应用里的。
		return { version: own.version, path: place(own) ?? bundled };
	}

	function latest() {
		const name = track();
		if (current?.track !== name) current = { track: name, version: resolve().version };
		return current.version;
	}

	/** 清掉用不着的旧版本。只在启动时做：运行中的对话可能还在读。@returns {void} */
	function prune() {
		const revoked = withdrawn();
		const kept = new Set(
			[own, ...listed()].filter((entry) => !revoked.has(entry?.version)).map((entry) => entry?.version),
		);
		let names = [];
		try {
			names = readdirSync(directory);
		} catch {
			// 还没用过。
		}
		for (const name of names) {
			const version = name.startsWith(`${plugin}-`) ? name.slice(plugin.length + 1) : "";
			if (!versionPattern.test(version) || kept.has(version)) continue;
			try {
				rmSync(folderOf(version), { recursive: true, force: true });
			} catch {
				// 删不掉的留到下次。
			}
		}
	}
	prune();

	const state = () => ({
		version: latest(),
		online: Boolean(publicKey),
		...(active && { checking: true }),
		...(problems[track()] && { error: problems[track()] }),
	});

	/** 取一次线上文件并收下。@param {string} name 渠道 @param {AbortSignal} signal 取消信号 @returns {Promise<void>} 完成 */
	async function receive(name, signal) {
		const url = new URL(feedName(plugin, name), source.url);
		const limited = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
		const origin = { ...source, url, optional: true, offline: "连不上下载地址，继续用本机已有的技能。" };
		const text = await fetchText(origin, url, feedLimit, limited, fetcher);
		signal.throwIfAborted();
		// 还没发布过，或发布器正在换文件。
		if (text === undefined) return;
		const feed = readFeed(text, { publicKey, plugin, track: name });
		const held = feeds[name];
		if (held && (feed.serial < held.serial || (feed.serial === held.serial && feed.payload !== held.payload)))
			throw new Error("下载地址给的是旧清单，没有采用。");
		if (feed.payload === held?.payload) return;
		const { payload, signature } = feed;
		await writeJson(join(directory, feedName(plugin, name)), { payload, signature });
		feeds[name] = feed;
		current = undefined;
	}

	/**
	 * 检查线上有没有更合适的版本；只影响之后的新对话。同一渠道同时只检查一次，停用或换了渠道时停下之前的。
	 * @returns {Promise<object>} 检查后的状态，失败原因在 error 里
	 */
	async function check() {
		const name = track();
		const wanted = Boolean(publicKey) && enabled();
		if (active && (!wanted || active.track !== name)) active.controller.abort();
		if (!wanted) return state();
		if (active?.track === name && !active.controller.signal.aborted) return active.done;
		const controller = new AbortController();
		const task = { track: name, controller };
		active = task;
		task.done = (async () => {
			try {
				await receive(name, controller.signal);
				delete problems[name];
			} catch (error) {
				if (!controller.signal.aborted) {
					problems[name] = /\p{Script=Han}/u.test(error.message) ? error.message : "没能检查技能更新，请稍后重试。";
					report(error.message);
				}
			} finally {
				if (active === task) active = undefined;
			}
			changed();
			return state();
		})();
		changed();
		return task.done;
	}

	return { state, check, resolve };
}
