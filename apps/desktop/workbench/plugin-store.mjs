/**
 * 用户插件的存储与安装（主进程）：每次安装一个独立目录 plugins/<id>/<install>/，plugins.json 是唯一入口。
 * 安装分三步：prepare 解包校验到暂存目录 → commit 改名落盘并记下旧安装 previous → 页面激活成功后 finalize 删旧版、
 * 失败则 rollback 恢复旧版。启用状态不在这里，由页面插件内核的停用名单负责。设计见任务 12-22-desktop-plugin-install。
 */
import { randomBytes, randomUUID } from "node:crypto";
import { createWriteStream, watch } from "node:fs";
import { lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import yauzl from "yauzl";
import {
	compareVersions,
	foldedConflict,
	manifestLimit,
	manifestName,
	packageLimits,
	parseManifest,
	pluginIdPattern,
	validPackagePath,
} from "./plugin-manifest.mjs";
import { readJson, writeJson } from "./storage.mjs";

const openZip = promisify(yauzl.open);
const installPattern = /^[a-f0-9]{12}$/;
const indexName = "plugins.json";
// 插件 id 不能以点开头，标记文件不会与插件目录重名。
const markerName = ".loading";
const stagingTtl = 10 * 60 * 1000;
const mimeTypes = {
	".js": "text/javascript",
	".mjs": "text/javascript",
	".css": "text/css",
	".json": "application/json",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".avif": "image/avif",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".ttf": "font/ttf",
	".otf": "font/otf",
};

/** 插件包本身的问题（与读写文件出错区分开，原因可以直接给用户看）。 */
class PackageError extends Error {}

function nextEntry(zip) {
	return new Promise((resolveEntry, rejectEntry) => {
		const cleanup = () => {
			zip.off("entry", entry);
			zip.off("end", end);
			zip.off("error", error);
		};
		const entry = (value) => {
			cleanup();
			resolveEntry(value);
		};
		const end = () => {
			cleanup();
			resolveEntry(undefined);
		};
		const error = (value) => {
			cleanup();
			rejectEntry(value);
		};
		zip.on("entry", entry);
		zip.on("end", end);
		zip.on("error", error);
		zip.readEntry();
	});
}

function openEntry(zip, entry) {
	return new Promise((resolveStream, rejectStream) => {
		zip.openReadStream(entry, (error, stream) => (error ? rejectStream(error) : resolveStream(stream)));
	});
}

/**
 * 读出压缩包目录并逐项校验，得到要解出的文件清单。
 * 允许整包多套一层文件夹（在资源管理器里对文件夹「压缩」得到的包），清单不在根目录时去掉这一层。
 * @param {object} zip yauzl 打开的压缩包 @returns {Promise<{path: string, entry: object}[]>} 去掉外层后的文件
 */
async function packagePlan(zip) {
	if (zip.entryCount > packageLimits.files * 2) throw new PackageError("插件包里的文件太多");
	const items = [];
	for (let entry = await nextEntry(zip); entry; entry = await nextEntry(zip)) {
		const directory = entry.fileName.endsWith("/");
		const path = directory ? entry.fileName.slice(0, -1) : entry.fileName;
		const type = (entry.externalFileAttributes >>> 16) & 0o170000;
		if (
			!validPackagePath(path) ||
			(type !== 0 && type !== (directory ? 0o040000 : 0o100000)) ||
			// 0x400 是 Windows 的重解析点（链接）属性。
			entry.externalFileAttributes & 0x400 ||
			entry.generalPurposeBitFlag & 1 ||
			![0, 8].includes(entry.compressionMethod) ||
			entry.uncompressedSize > packageLimits.file ||
			(directory && entry.uncompressedSize !== 0)
		)
			throw new PackageError(`插件包里的「${entry.fileName}」路径不安全、是链接、加了密或超过单文件上限`);
		if (!directory) items.push({ path, entry });
	}
	let prefix = "";
	if (!items.some(({ path }) => path === manifestName)) {
		const tops = new Set(items.map(({ path }) => path.split("/")[0]));
		const [top] = tops;
		if (tops.size !== 1 || !items.some(({ path }) => path === `${top}/${manifestName}`))
			throw new PackageError(`插件包根目录里没有 ${manifestName}`);
		prefix = `${top}/`;
	}
	let total = 0;
	const files = items.map(({ path, entry }) => {
		total += entry.uncompressedSize;
		return { path: path.slice(prefix.length), entry };
	});
	// Windows 路径不分大小写：按折叠后的路径找重名，也找文件与目录同名的冲突（打包工具用同一条规则）。
	const conflict = foldedConflict(files.map(({ path }) => path));
	if (conflict) throw new PackageError(`插件包里的「${conflict}」与其他文件重名（不区分大小写）`);
	if (files.length > packageLimits.files) throw new PackageError(`插件包里的文件超过 ${packageLimits.files} 个`);
	if (total > packageLimits.total) throw new PackageError("插件包解压后超过 50 MB");
	return files;
}

/** 列出目录里的普通文件（相对路径用 /），遇到链接或超出文件数即报错。@param {string} root 目录 @returns {Promise<Set<string>>} 相对路径 */
async function listFiles(root) {
	const files = new Set();
	const walk = async (directory, prefix) => {
		for (const entry of await readdir(directory, { withFileTypes: true })) {
			const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
			if (entry.isSymbolicLink()) throw new PackageError(`「${relative}」是链接，插件里不能有链接`);
			if (entry.isDirectory()) await walk(join(directory, entry.name), relative);
			else if (entry.isFile()) files.add(relative);
			if (files.size > packageLimits.files) throw new PackageError(`插件里的文件超过 ${packageLimits.files} 个`);
		}
	};
	await walk(root, "");
	return files;
}

/**
 * 读出并校验目录里的清单。
 * @param {string} root 插件目录 @param {Iterable<string>} builtins 内置插件 id @param {Set<string>} [files] 已知的文件清单
 * @param {boolean} [trusted] 是否随安装包提供
 * @returns {Promise<object>} 清单
 */
async function readManifest(root, builtins, files, trusted = false) {
	const known = files ?? (await listFiles(root));
	const path = join(root, manifestName);
	const info = await stat(path);
	if (info.size > manifestLimit) throw new PackageError(`${manifestName} 超过 ${manifestLimit / 1024} KB`);
	try {
		return parseManifest(await readFile(path, "utf8"), {
			has: (file) => known.has(file),
			hasDir: (folder) => [...known].some((file) => file.startsWith(`${folder}/`)),
			builtins,
			trusted,
		});
	} catch (error) {
		throw new PackageError(error.message);
	}
}

/** 包内一个路径是否是普通文件且沿途没有链接。@param {string} root 插件目录 @param {string} relative 包内路径 @returns {Promise<boolean>} 是否可用 */
async function regularFile(root, relative) {
	let current = root;
	let info;
	for (const part of relative.split("/")) {
		current = join(current, part);
		info = await lstat(current).catch(() => undefined);
		if (!info || info.isSymbolicLink()) return false;
	}
	return info.isFile();
}

/**
 * 读出并校验开发文件夹里的清单。开发文件夹可能带着依赖与构建产物，不整目录遍历，只检查清单引用的文件。
 * @param {string} path 开发文件夹 @param {Iterable<string>} builtins 内置插件 id @returns {Promise<object>} 清单
 */
async function readDevManifest(path, builtins) {
	const info = await stat(path).catch(() => undefined);
	if (!info?.isDirectory()) throw new PackageError("找不到文件夹");
	if (!(await regularFile(path, manifestName))) throw new PackageError(`文件夹里没有 ${manifestName}`);
	const text = await readFile(join(path, manifestName), "utf8");
	let raw;
	try {
		raw = JSON.parse(text);
	} catch {
		// 交给清单校验给出统一的原因。
	}
	const themes = Array.isArray(raw?.themes) ? raw.themes : [];
	const servers = raw?.contributes?.mcpServers;
	const referenced = [
		raw?.renderer,
		...(Array.isArray(raw?.styles) ? raw.styles : []),
		...themes.map((theme) => theme?.css),
		...(servers && typeof servers === "object" ? Object.values(servers).map((server) => server?.command) : []),
	];
	const present = new Set();
	for (const file of referenced)
		if (typeof file === "string" && validPackagePath(file) && (await regularFile(path, file))) present.add(file);
	// 技能与子代理目录：开发文件夹只查清单引用的目录在不在，不整目录遍历。
	const folders = new Set();
	for (const folder of [raw?.contributes?.skills, raw?.contributes?.agents]) {
		const clean = typeof folder === "string" ? folder.replace(/\/$/, "") : "";
		if (clean && validPackagePath(clean) && (await stat(join(path, clean)).catch(() => undefined))?.isDirectory())
			folders.add(clean);
	}
	try {
		return parseManifest(text, { has: (file) => present.has(file), hasDir: (folder) => folders.has(folder), builtins });
	} catch (error) {
		throw new PackageError(error.message);
	}
}

/**
 * 安装确认框要如实列出的能力：技能与子代理（按目录里实际的内容）、MCP 服务（远程地址或本机命令）、模型服务商、配置项与网络地址。
 * @param {string} root 插件目录（暂存目录或开发文件夹） @param {object} manifest 已校验的清单
 * @returns {Promise<object>} 只含有内容的项
 */
async function contributionsOf(root, manifest) {
	const { contributes = {}, network = [] } = manifest;
	const entries = (folder) =>
		folder ? readdir(join(root, ...folder.split("/")), { withFileTypes: true }).catch(() => []) : [];
	const skills = [];
	for (const entry of await entries(contributes.skills))
		if (entry.isDirectory() && (await regularFile(join(root, contributes.skills), `${entry.name}/SKILL.md`)))
			skills.push(entry.name);
	const agents = (await entries(contributes.agents))
		.filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
		.map((entry) => entry.name.slice(0, -3));
	const servers = Object.entries(contributes.mcpServers ?? {}).map(([name, server]) =>
		server.url
			? { name, url: new URL(server.url).origin }
			: { name, command: ["node", ...(server.command === "node" ? [] : [server.command]), ...server.args].join(" ") },
	);
	const result = {
		skills: skills.sort(),
		agents: agents.sort(),
		mcpServers: servers,
		models: (contributes.models ?? []).map((item) => item.name),
		settings: (contributes.settings ?? []).map((item) => item.label),
		network: [...network],
	};
	return Object.fromEntries(Object.entries(result).filter(([, value]) => value.length));
}

/**
 * 读出随安装包提供的扩展（受信扩展）：目录里的每个子目录是一个扩展，目录名须等于清单 id。
 * 不复制、不改写，只校验清单与包内文件（链接、文件数与大小同插件包限额）；单个扩展出错只记原因，不影响其他扩展。
 * @param {string | undefined} directory 扩展目录（安装包的 resources/extensions），不存在时没有扩展
 * @param {Iterable<string>} builtins 内置插件 id，扩展不能重名
 * @returns {Promise<{id: string, path: string, manifest?: object, error?: string}[]>} 按 id 排列的扩展
 */
export async function readBundledExtensions(directory, builtins) {
	if (!directory) return [];
	// 每个扩展都要核对一遍是否与内置插件重名：传进来的可能是只能遍历一次的迭代器。
	const reserved = [...builtins];
	const names = await readdir(directory, { withFileTypes: true }).catch((error) => {
		if (error.code === "ENOENT") return [];
		throw error;
	});
	const entries = [];
	for (const item of names.sort((a, b) => (a.name < b.name ? -1 : 1))) {
		if (!item.isDirectory()) continue;
		const path = join(directory, item.name);
		const entry = { id: item.name, path };
		try {
			if (!pluginIdPattern.test(item.name)) throw new PackageError(`扩展目录名「${item.name}」不是合法的插件 id`);
			const files = await listFiles(path);
			let total = 0;
			for (const file of files) {
				const { size } = await stat(join(path, ...file.split("/")));
				total += size;
				if (size > packageLimits.file) throw new PackageError(`「${file}」超过 ${packageLimits.file / 1024 ** 2} MB`);
			}
			if (total > packageLimits.total) throw new PackageError(`扩展超过 ${packageLimits.total / 1024 ** 2} MB`);
			entry.manifest = await readManifest(path, reserved, files, true);
			if (entry.manifest.id !== item.name) throw new PackageError(`清单里的 id「${entry.manifest.id}」与目录名不一致`);
		} catch (error) {
			entry.manifest = undefined;
			entry.error =
				error instanceof PackageError
					? error.message
					: error.code === "ENOENT"
						? `缺少 ${manifestName}`
						: "扩展文件读取失败";
		}
		entries.push(entry);
	}
	return entries;
}

/**
 * 创建插件存储。
 * @param {object} options 选项
 * @param {string} options.directory 本机资料目录（local-workbench）
 * @param {Iterable<string>} [options.builtins] 内置插件 id，外部插件不能重名
 * @param {(entry: object) => void} [options.log] 运行日志
 * @param {(plugin: object) => void} [options.onChange] 开发中的插件文件有变化（已去抖）时调用，参数是新的插件信息
 * @param {boolean} [options.allowInstall] 企业策略是否允许员工装插件：为假时不能安装与加载开发中的插件，
 *   已装的用户插件不列出、不生效、协议不读（文件留在磁盘上），只剩随安装包提供的扩展
 * @returns {object} 插件存储
 */
export function createPluginStore({
	directory,
	builtins = [],
	log = () => {},
	onChange = () => {},
	allowInstall = true,
}) {
	const root = join(directory, "plugins");
	const indexPath = join(root, indexName);
	const markerPath = join(root, markerName);
	const reserved = [...builtins];
	// 随安装包提供的扩展（start 时交来）：只读列出与经协议读取，不能卸载，用户插件不能占用它们的 id。
	const shipped = new Map();
	// id → { id, version, install, installedAt, manifest?, error?, previous?: { version, install, manifest } }
	const installed = new Map();
	// 开发中的插件：id → { id, path, stamp, manifest?, error?, watcher?, debounce? }，文件留在原文件夹，不复制。
	const developing = new Map();
	// 停用的外部插件（已安装与开发中）。主进程据此决定插件的技能、子代理、MCP 与工具是否生效；
	// migrated 为真表示页面旧的停用名单已交过来（升级后首次启动前，外部能力不发布）。
	let disabled = new Set();
	let migrated = false;
	// 提交了但页面还没确认激活结果的安装（只在内存）：新装的确认前不算生效，升级的确认前仍按旧版本算。
	const unconfirmed = new Set();
	const pending = new Map();
	let queue = Promise.resolve();
	// 入口文件暂时读不了（如被其他进程占用）时的原因：本次不加载、不清理、不改写，免得误删已装插件。
	let blocked;
	const folder = (id, install) => join(root, id, install);
	const forbidden = "企业策略不允许安装插件";

	/** 写操作串行执行，免得两次安装或卸载交错改写入口文件。@param {() => Promise<unknown>} task 写操作 @returns {Promise<unknown>} 结果 */
	function serial(task) {
		const guarded = () => {
			if (blocked) throw new Error(blocked);
			return task();
		};
		const run = queue.then(guarded, guarded);
		queue = run.catch(() => {});
		return run;
	}

	/**
	 * 写入口文件。启停、迁移、升级确认与回滚先把候选值交来写，写成功后才改内存：写盘期间主进程读到的能力仍是原状态。
	 * @param {{installed?: Map<string, object>, disabled?: Set<string>, migrated?: boolean}} [candidate] 待写入的安装记录、停用名单与迁移标记
	 * @returns {Promise<void>}
	 */
	function save({
		installed: nextInstalled = installed,
		disabled: nextDisabled = disabled,
		migrated: nextMigrated = migrated,
	} = {}) {
		return writeJson(indexPath, {
			installed: [...nextInstalled.values()].map(({ id, version, install, installedAt, previous }) => ({
				id,
				version,
				install,
				installedAt,
				...(previous && { previous: { version: previous.version, install: previous.install } }),
			})),
			dev: [...developing.values()].map(({ id, path }) => ({ id, path })),
			disabled: [...nextDisabled].sort(),
			migrated: nextMigrated,
		});
	}

	// 开发中插件的地址标识每次重载都换，浏览器才会重新执行改过的代码。
	const devStamp = () => `dev-${randomBytes(4).toString("hex")}`;

	/** 重读开发文件夹的清单并换新标识；id 被改掉时按出错处理（要移除后重新加载）。@param {object} entry 开发中的插件 */
	async function reread(entry) {
		try {
			const manifest = await readDevManifest(entry.path, reserved);
			if (manifest.id !== entry.id) throw new PackageError(`清单里的 id 改成了「${manifest.id}」，请移除后重新加载`);
			entry.manifest = manifest;
			entry.error = undefined;
		} catch (error) {
			entry.manifest = undefined;
			entry.error = error instanceof PackageError ? error.message : "插件文件读取失败";
		}
		entry.stamp = devStamp();
	}

	/**
	 * 监视开发文件夹：依赖目录与点开头的文件不算；300 毫秒去抖后重读并通知页面。
	 * 文件夹不在或监视出错（被删除、改名、网络盘断开）时每 2 秒查一次（单次定时，不重叠）：
	 * 只在刚失去监视与重新监视上时各通知一次，一直建不起来时不反复重载；插件被移除后不再重试。
	 * @param {object} entry 开发中的插件
	 */
	function observe(entry) {
		const active = () => developing.get(entry.id) === entry;
		const changed = () => {
			clearTimeout(entry.debounce);
			entry.debounce = setTimeout(async () => {
				if (!active()) return;
				await reread(entry);
				if (active()) onChange(view(entry));
			}, 300);
		};
		const attach = () => {
			try {
				entry.watcher = watch(entry.path, { recursive: true }, (_event, name) => {
					const file = String(name ?? "").replaceAll("\\", "/");
					if (/(^|\/)(node_modules|\.[^/]*)(\/|$)/.test(file)) return;
					changed();
				});
				entry.watcher.on("error", () => {
					entry.watcher?.close();
					entry.watcher = undefined;
					changed();
					retry();
				});
				return true;
			} catch (error) {
				log({ category: "plugin-watch-failed", message: String(error?.message ?? error) });
				return false;
			}
		};
		const retry = () => {
			if (entry.retry || !active()) return;
			entry.retry = setTimeout(async () => {
				const folder = await stat(entry.path).catch(() => undefined);
				entry.retry = undefined;
				// 查文件夹期间插件可能已被移除，或又排上了别的重试。
				if (!active() || entry.retry || entry.watcher) return;
				if (folder?.isDirectory() && attach()) changed();
				else retry();
			}, 2000);
			entry.retry.unref?.();
		};
		if (!attach()) retry();
	}

	/** 停止监视开发文件夹。@param {object} entry 开发中的插件 */
	function forsake(entry) {
		clearTimeout(entry.debounce);
		clearTimeout(entry.retry);
		entry.retry = undefined;
		entry.watcher?.close();
		entry.watcher = undefined;
	}

	/** 尽力删除目录；Windows 下被占用删不掉的留给下次启动清理。@param {string} path 目录 */
	async function remove(path) {
		try {
			await rm(path, { recursive: true, force: true, maxRetries: 3 });
		} catch (error) {
			log({ category: "plugin-remove-failed", message: String(error?.message ?? error) });
		}
	}

	/** 给页面的插件信息。@param {object} entry 安装或开发记录 @returns {object} 页面用的插件信息 */
	function view({ id, version, install, manifest, error, path, stamp }) {
		return {
			id,
			name: manifest?.name ?? id,
			version: version ?? manifest?.version ?? "",
			stamp: path ? stamp : install,
			enabled: !disabled.has(id),
			...(path && { dev: true, path }),
			...(manifest ? { manifest } : { error }),
		};
	}

	/** 随安装包提供的扩展：地址标识随版本号变，升级后页面用新地址。主进程入口不交给页面。@param {object} entry 扩展 @returns {object} 页面用的信息 */
	function bundledView({ id, manifest, error }) {
		const { main: _main, ...shown } = manifest ?? {};
		return {
			id,
			name: manifest?.name ?? id,
			version: manifest?.version ?? "",
			stamp: `bundled-${manifest?.version ?? "0"}`,
			bundled: true,
			enabled: true,
			...(manifest ? { manifest: shown } : { error }),
		};
	}

	/** 放弃一次暂存的安装。@param {string} token prepare 返回的 token @returns {Promise<void>} */
	async function cancel(token) {
		const item = pending.get(token);
		if (!item) return;
		pending.delete(token);
		clearTimeout(item.timer);
		if (item.staging) await remove(item.staging);
	}

	/** 删除暂存目录、不被任何记录引用的安装目录与残留的临时文件。 */
	async function cleanup() {
		const staged = new Set([...pending.values()].map(({ staging }) => staging).filter(Boolean));
		for (const name of await readdir(root)) {
			const path = join(root, name);
			if (name === indexName || name === markerName || name === `${indexName}.bad`) continue;
			if (name.startsWith(".staging-") ? staged.has(path) : false) continue;
			const entry = installed.get(name);
			if (!entry) {
				await remove(path);
				continue;
			}
			for (const install of await readdir(path))
				if (install !== entry.install && install !== entry.previous?.install) await remove(join(path, install));
		}
	}

	/** 移除开发中的插件记录并停止监视（调用方已在串行队列里）。@param {string} id 插件 id @returns {Promise<boolean>} 是否加载过 */
	async function dropDev(id) {
		const entry = developing.get(id);
		if (!entry) return false;
		// 与卸载已安装的插件一样清掉停用记录，同一文件夹再加载或装同 id 的插件是启用的。
		const next = new Set(disabled);
		next.delete(id);
		developing.delete(id);
		try {
			await save({ disabled: next });
		} catch (error) {
			developing.set(id, entry);
			throw error;
		}
		disabled = next;
		forsake(entry);
		return true;
	}

	return Object.freeze({
		root,

		/**
		 * 启动时读入口文件：恢复没确认完的升级、读各插件清单、清理残留，并判定是否安全启动。
		 * @param {{id: string, path: string, manifest?: object, error?: string}[]} [bundled] 随安装包提供的扩展（readBundledExtensions 的结果），
		 *   先于用户插件登记，同 id 的用户插件按重名出错
		 * @returns {Promise<{safe: boolean, notices: string[]}>} safe 为真表示上次启动加载插件时卡死或崩溃
		 */
		async start(bundled = []) {
			for (const entry of bundled) {
				reserved.push(entry.id);
				shipped.set(entry.id, entry);
			}
			await mkdir(root, { recursive: true, mode: 0o700 });
			let safe = false;
			try {
				await lstat(markerPath);
				safe = true;
				await rm(markerPath, { force: true });
			} catch (error) {
				if (error.code !== "ENOENT") log({ category: "plugin-marker-failed", message: String(error?.message ?? error) });
			}
			let index;
			try {
				index = await readJson(indexPath);
			} catch (error) {
				if (!(error instanceof SyntaxError)) {
					// 读文件出错（不是内容坏了）：保留全部安装目录，本次不加载也不改写，重启后再读。
					log({ category: "plugin-index-unreadable", message: String(error?.message ?? error) });
					blocked = "插件记录暂时读不了，本次没有加载外部插件，请重启 Flower 后再试";
					return { safe, notices: [`${blocked}。`] };
				}
				// 入口文件内容坏了：留一份给排查，按没有插件启动（安装目录随后被当作残留清理）。
				log({ category: "plugin-index-invalid", message: String(error?.message ?? error) });
				await rename(indexPath, `${indexPath}.bad`).catch(() => {});
			}
			let changed = false;
			disabled = new Set(Array.isArray(index?.disabled) ? index.disabled.filter((id) => pluginIdPattern.test(id)) : []);
			migrated = index?.migrated === true;
			const recovered = new Map();
			for (const raw of Array.isArray(index?.installed) ? index.installed : []) {
				if (!pluginIdPattern.test(raw?.id) || !installPattern.test(raw?.install) || installed.has(raw.id)) {
					changed = true;
					continue;
				}
				let entry = {
					id: raw.id,
					version: String(raw.version),
					install: raw.install,
					installedAt: Number(raw.installedAt) || 0,
				};
				// 升级没确认完（激活结果没回来就退出了）：新版本没验证过，恢复旧版本。
				if (installPattern.test(raw.previous?.install)) {
					recovered.set(raw.id, String(raw.previous.version));
					entry = { ...entry, version: String(raw.previous.version), install: raw.previous.install };
					changed = true;
				}
				installed.set(entry.id, entry);
			}
			for (const entry of [...installed.values()]) {
				try {
					entry.manifest = await readManifest(folder(entry.id, entry.install), reserved);
					if (entry.manifest.id !== entry.id) throw new PackageError("清单里的 id 与安装记录不一致");
				} catch (error) {
					if (error.code === "ENOENT" && !(await stat(folder(entry.id, entry.install)).catch(() => undefined))) {
						installed.delete(entry.id);
						changed = true;
					} else
						entry.error =
							error instanceof PackageError
								? error.message
								: error.code === "ENOENT"
									? `缺少 ${manifestName}`
									: "插件文件读取失败";
				}
			}
			// 开发中插件的记录先读进来，下面写回入口文件时才不会把它们丢掉。
			for (const raw of Array.isArray(index?.dev) ? index.dev : []) {
				if (
					!pluginIdPattern.test(raw?.id) ||
					typeof raw.path !== "string" ||
					installed.has(raw.id) ||
					developing.has(raw.id)
				)
					continue;
				const entry = { id: raw.id, path: raw.path };
				await reread(entry);
				developing.set(entry.id, entry);
				observe(entry);
			}
			if (changed)
				await save().catch((error) => log({ category: "plugin-index-failed", message: String(error?.message ?? error) }));
			await cleanup().catch((error) =>
				log({ category: "plugin-cleanup-failed", message: String(error?.message ?? error) }),
			);
			const notices = [...recovered]
				.filter(([id]) => installed.has(id))
				.map(([id, version]) => `上次升级「${installed.get(id).manifest?.name ?? id}」没有完成，已保留 ${version}。`);
			return { safe, notices };
		},

		/** 随安装包提供的扩展在前（按 id），其后是已安装与开发中的插件（按 id）。@returns {object[]} 页面用的插件信息 */
		list() {
			return [
				...[...shipped.values()].map(bundledView),
				...(allowInstall
					? [...installed.values(), ...developing.values()].sort((a, b) => (a.id < b.id ? -1 : 1)).map(view)
					: []),
			];
		},

		/**
		 * 协议请求对应的插件目录：stamp 是当前或升级中旧安装的标识时取对应目录，其余（如首帧快照里的旧地址）取当前安装。
		 * @param {string} id 插件 id @param {string} stamp 地址里的安装标识 @returns {string | undefined} 目录
		 */
		resolve(id, stamp) {
			if (shipped.has(id)) return shipped.get(id).manifest ? shipped.get(id).path : undefined;
			if (!allowInstall) return undefined;
			const entry = installed.get(id);
			if (!entry) return developing.get(id)?.path;
			return folder(id, entry.previous && stamp === entry.previous.install ? entry.previous.install : entry.install);
		},

		/**
		 * 解包并校验插件包，暂存等用户确认。
		 * @param {string} file .flower-plugin 文件
		 * @returns {Promise<object>} 确认框要显示的摘要与 token
		 */
		async prepare(file) {
			if (!allowInstall) throw new Error(forbidden);
			if (blocked) throw new Error(blocked);
			const info = await stat(file).catch(() => undefined);
			if (!info?.isFile()) throw new Error("找不到这个插件包");
			if (info.size > packageLimits.total) throw new Error("插件包超过 50 MB");
			await mkdir(root, { recursive: true, mode: 0o700 });
			const staging = join(root, `.staging-${randomUUID()}`);
			let zip;
			try {
				zip = await openZip(file, { lazyEntries: true, autoClose: false, strictFileNames: true, validateEntrySizes: true });
				const plan = await packagePlan(zip);
				for (const { path, entry } of plan) {
					const target = join(staging, ...path.split("/"));
					await mkdir(dirname(target), { recursive: true });
					await pipeline(await openEntry(zip, entry), createWriteStream(target, { flags: "wx", mode: 0o600 }));
				}
				const manifest = await readManifest(staging, reserved, new Set(plan.map(({ path }) => path)));
				const current = installed.get(manifest.id);
				if (current?.previous) throw new PackageError("这个插件正在升级，请稍后再试");
				if (developing.has(manifest.id))
					throw new PackageError(`已加载同 id 的开发中插件（${developing.get(manifest.id).path}），先移除再安装`);
				const order = current && compareVersions(manifest.version, current.version);
				const token = randomUUID();
				const timer = setTimeout(() => void cancel(token), stagingTtl);
				timer.unref?.();
				pending.set(token, { staging, manifest, timer });
				return {
					token,
					id: manifest.id,
					name: manifest.name,
					version: manifest.version,
					...(manifest.description && { description: manifest.description }),
					...(manifest.publisher && { publisher: manifest.publisher }),
					code: Boolean(manifest.renderer),
					styles: manifest.styles.length,
					themes: manifest.themes.length,
					contributes: await contributionsOf(staging, manifest),
					change: !current ? "install" : order > 0 ? "upgrade" : order < 0 ? "downgrade" : "reinstall",
					...(current && { current: current.version }),
				};
			} catch (error) {
				await remove(staging);
				if (error instanceof PackageError) throw new Error(error.message);
				// yauzl 在读目录时就拒绝越界与绝对路径，这类原因单独说明。
				if (/invalid relative path|absolute path|invalid characters in fileName/.test(error?.message))
					throw new Error("插件包里有不安全的路径（越出包目录或绝对路径）");
				if (error?.code) throw new Error(`无法读取插件包：${error.message}`);
				throw new Error("插件包已损坏或不是 zip 格式");
			} finally {
				zip?.close();
			}
		},

		cancel,

		/**
		 * 校验开发文件夹，等用户确认后再加载（与安装同一个确认与提交流程，文件不复制）。
		 * @param {string} path 开发文件夹 @returns {Promise<object>} 确认框要显示的摘要与 token
		 */
		async prepareDev(path) {
			if (!allowInstall) throw new Error(forbidden);
			if (blocked) throw new Error(blocked);
			let manifest;
			try {
				manifest = await readDevManifest(path, reserved);
			} catch (error) {
				throw new Error(error instanceof PackageError ? error.message : `无法读取文件夹：${error.message}`);
			}
			const current = installed.get(manifest.id);
			if (current)
				throw new Error(`已安装同 id 的插件「${current.manifest?.name ?? manifest.id}」，先卸载再加载开发中的版本`);
			if (developing.has(manifest.id)) throw new Error(`已加载同 id 的开发中插件（${developing.get(manifest.id).path}）`);
			const token = randomUUID();
			const timer = setTimeout(() => void cancel(token), stagingTtl);
			timer.unref?.();
			pending.set(token, { path, manifest, timer });
			return {
				token,
				id: manifest.id,
				name: manifest.name,
				version: manifest.version,
				...(manifest.description && { description: manifest.description }),
				...(manifest.publisher && { publisher: manifest.publisher }),
				code: Boolean(manifest.renderer),
				styles: manifest.styles.length,
				themes: manifest.themes.length,
				contributes: await contributionsOf(path, manifest),
				change: "develop",
				path,
			};
		},

		/**
		 * 落盘：暂存目录改名为新的安装目录，入口文件记新安装，原安装挪进 previous（旧目录此时不删）。
		 * @param {string} token prepare 返回的 token @returns {Promise<object>} 新安装的插件信息
		 */
		commit(token) {
			return serial(async () => {
				const item = pending.get(token);
				if (!item) throw new Error("这次安装已过期，请重新选择插件包");
				pending.delete(token);
				clearTimeout(item.timer);
				const { manifest } = item;
				if (item.path) {
					if (installed.has(manifest.id) || developing.has(manifest.id)) throw new Error("同 id 的插件已经在用");
					const entry = { id: manifest.id, path: item.path, stamp: devStamp(), manifest };
					developing.set(entry.id, entry);
					try {
						await save();
					} catch (error) {
						developing.delete(entry.id);
						throw new Error(`加载失败：${error.message}`);
					}
					observe(entry);
					return view(entry);
				}
				const current = installed.get(manifest.id);
				if (current?.previous || developing.has(manifest.id)) {
					await remove(item.staging);
					throw new Error(current?.previous ? "这个插件正在升级，请稍后再试" : "已加载同 id 的开发中插件，先移除再安装");
				}
				const install = randomBytes(6).toString("hex");
				const target = folder(manifest.id, install);
				// 失败时要删的目录：新装的连插件目录一起删，升级的只删新安装目录。
				const created = current ? target : join(root, manifest.id);
				try {
					await mkdir(join(root, manifest.id), { recursive: true, mode: 0o700 });
					await rename(item.staging, target);
				} catch (error) {
					await remove(item.staging);
					if (!current) await remove(created);
					throw new Error(`安装失败：${error.message}`);
				}
				const next = {
					id: manifest.id,
					version: manifest.version,
					install,
					installedAt: Date.now(),
					manifest,
					...(current && { previous: { version: current.version, install: current.install, manifest: current.manifest } }),
				};
				// 先记未确认再放进已安装：写盘期间读到的生效插件里不会出现这个新装的。
				unconfirmed.add(manifest.id);
				installed.set(manifest.id, next);
				try {
					await save();
				} catch (error) {
					if (current) installed.set(manifest.id, current);
					else installed.delete(manifest.id);
					unconfirmed.delete(manifest.id);
					await remove(created);
					throw new Error(`安装失败：${error.message}`);
				}
				return view(next);
			});
		},

		/** 新安装激活成功：去掉 previous，再删旧目录（先改入口文件，免得启动时恢复到已删的旧版）。@param {string} id 插件 id @returns {Promise<void>} */
		finalize(id) {
			return serial(async () => {
				unconfirmed.delete(id);
				const entry = installed.get(id);
				if (!entry?.previous) return;
				const { previous, ...rest } = entry;
				const next = new Map(installed).set(id, rest);
				await save({ installed: next });
				installed.set(id, rest);
				if (previous.install !== rest.install) await remove(folder(id, previous.install));
			});
		},

		/**
		 * 新安装激活失败：恢复为 previous（新装的则去掉记录），删新目录。
		 * @param {string} id 插件 id @returns {Promise<object | undefined>} 恢复后的插件信息，新装的为空
		 */
		rollback(id) {
			return serial(async () => {
				if (developing.has(id)) {
					await dropDev(id);
					return undefined;
				}
				const entry = installed.get(id);
				if (!entry) {
					unconfirmed.delete(id);
					return undefined;
				}
				const restored = entry.previous && {
					id,
					version: entry.previous.version,
					install: entry.previous.install,
					installedAt: entry.installedAt,
					manifest: entry.previous.manifest,
				};
				// 写成功后才换记录、去掉未确认标记：恢复写不进去时这个激活失败的新装仍不发布。
				const next = new Map(installed);
				if (restored) next.set(id, restored);
				else next.delete(id);
				await save({ installed: next });
				if (restored) installed.set(id, restored);
				else installed.delete(id);
				unconfirmed.delete(id);
				await remove(restored ? folder(id, entry.install) : join(root, id));
				return restored && view(restored);
			});
		},

		/** 卸载：先改入口文件，再尽力删除目录。@param {string} id 插件 id @returns {Promise<boolean>} 是否装过 */
		uninstall(id) {
			return serial(async () => {
				// 开发中的插件只移除记录，不动它的文件夹。
				if (developing.has(id)) return dropDev(id);
				const entry = installed.get(id);
				if (!entry) return false;
				installed.delete(id);
				const wasDisabled = disabled.delete(id);
				try {
					await save();
				} catch (error) {
					installed.set(id, entry);
					if (wasDisabled) disabled.add(id);
					throw error;
				}
				await remove(join(root, id));
				return true;
			});
		},

		/**
		 * 启用或停用外部插件（已安装或开发中；随安装包提供的扩展不能停用）。写盘成功后才生效。
		 * @param {string} id 插件 id @param {boolean} enabled 是否启用 @returns {Promise<boolean>} 是否有变化
		 */
		setEnabled(id, enabled) {
			return serial(async () => {
				if (shipped.has(id) || !(installed.has(id) || developing.has(id))) return false;
				if (enabled !== disabled.has(id)) return false;
				const next = new Set(disabled);
				if (enabled) next.delete(id);
				else next.add(id);
				await save({ disabled: next });
				disabled = next;
				return true;
			});
		},

		/**
		 * 页面旧的停用名单（升级前存在页面本机存储里）一次性交给主进程；已迁移过时忽略。
		 * @param {string[]} ids 旧名单里的插件 id @returns {Promise<boolean>} 是否迁移了这一次
		 */
		migrateDisabled(ids) {
			return serial(async () => {
				if (migrated) return false;
				const next = new Set(disabled);
				for (const id of Array.isArray(ids) ? ids : []) if (installed.has(id) || developing.has(id)) next.add(id);
				await save({ disabled: next, migrated: true });
				disabled = next;
				migrated = true;
				return true;
			});
		},

		/** 页面旧的停用名单是否已经交过来。@returns {boolean} 已迁移 */
		migrated: () => migrated,

		/**
		 * 当前生效、清单有效的插件（随安装包提供的、已安装与开发中且启用的），供主进程合并它们的能力。
		 * 升级中的插件仍按旧版本算，确认（finalize）后才换成新版本。stamp 是这份代码的标识（安装、开发重载、随包版本各不同），
		 * 插件 MCP 连接的指纹带上它：同样的命令与地址换了代码也要重连，审批前后的版本核对才对得上。
		 * @returns {{id: string, name: string, path: string, manifest: object, stamp: string, bundled?: boolean}[]} 插件
		 */
		active() {
			const items = [];
			for (const entry of shipped.values())
				if (entry.manifest)
					items.push({
						id: entry.id,
						name: entry.manifest.name,
						path: entry.path,
						manifest: entry.manifest,
						stamp: `bundled-${entry.manifest.version}`,
						bundled: true,
					});
			if (!allowInstall) return items;
			for (const entry of installed.values()) {
				if (disabled.has(entry.id) || (unconfirmed.has(entry.id) && !entry.previous)) continue;
				const current = entry.previous ?? entry;
				if (current.manifest)
					items.push({
						id: entry.id,
						name: current.manifest.name,
						path: folder(entry.id, current.install),
						manifest: current.manifest,
						stamp: current.install,
					});
			}
			for (const entry of developing.values())
				if (!disabled.has(entry.id) && entry.manifest)
					items.push({
						id: entry.id,
						name: entry.manifest.name,
						path: entry.path,
						manifest: entry.manifest,
						stamp: entry.stamp,
					});
			return items;
		},

		/** 停止监视全部开发文件夹（退出时调用）。@returns {void} */
		close() {
			for (const entry of developing.values()) forsake(entry);
		},

		/** 页面开始或结束加载外部插件：开始时写标记，结束时删除；启动时还在说明上次加载中途卡死或崩溃。@param {boolean} on 是否开始 @returns {Promise<void>} */
		async loading(on) {
			if (on) await writeFile(markerPath, "");
			else await rm(markerPath, { force: true });
		},
	});
}

/**
 * 处理 flower-plugin://<id>/<stamp>/<path> 请求：只读已安装插件目录里的普通文件，拒绝越界与链接，按扩展名定类型。
 * @param {{resolve: (id: string, stamp: string) => string | undefined}} store 插件存储
 * @param {string} url 请求地址
 * @returns {Promise<Response>} 文件内容或 404
 */
export async function servePluginFile(store, url) {
	const missing = () => new Response("", { status: 404 });
	let parsed;
	try {
		parsed = new URL(url);
	} catch {
		return missing();
	}
	let segments;
	try {
		segments = parsed.pathname.split("/").slice(1).map(decodeURIComponent);
	} catch {
		return missing();
	}
	const [stamp, ...parts] = segments;
	const path = parts.join("/");
	const base = stamp ? store.resolve(parsed.hostname, stamp) : undefined;
	const type = mimeTypes[extname(path).toLowerCase()];
	// 解码后的段里不能再有 /（编码过的斜杠会绕过逐段的链接检查）。
	if (!base || !type || parts.some((part) => part.includes("/")) || !validPackagePath(path)) return missing();
	try {
		let current = base;
		let info;
		for (const part of parts) {
			current = join(current, part);
			info = await lstat(current);
			if (info.isSymbolicLink()) return missing();
		}
		if (!info.isFile() || info.size > packageLimits.file) return missing();
		return new Response(await readFile(current), {
			headers: {
				"Content-Type": type,
				"Cache-Control": "no-store",
				"X-Content-Type-Options": "nosniff",
				// 页面是 file:// 来源，跨源加载 ES 模块需要这一项。
				"Access-Control-Allow-Origin": "*",
			},
		});
	} catch {
		return missing();
	}
}
