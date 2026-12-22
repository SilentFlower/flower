/**
 * 用户插件的存储与安装（主进程）：每次安装一个独立目录 plugins/<id>/<install>/，plugins.json 是唯一入口。
 * 安装分三步：prepare 解包校验到暂存目录 → commit 改名落盘并记下旧安装 previous → 页面激活成功后 finalize 删旧版、
 * 失败则 rollback 恢复旧版。启用状态不在这里，由页面插件内核的停用名单负责。设计见任务 12-22-desktop-plugin-install。
 */
import { randomBytes, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import yauzl from "yauzl";
import {
	compareVersions,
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
	// Windows 路径不分大小写：按折叠后的路径找重名，也找文件与目录同名的冲突。
	const folded = new Map();
	let total = 0;
	const files = items.map(({ path, entry }) => {
		const relative = path.slice(prefix.length);
		const parts = relative.split("/");
		for (let index = 0; index < parts.length; index++) {
			const key = parts
				.slice(0, index + 1)
				.join("/")
				.normalize("NFC")
				.toUpperCase();
			const kind = index === parts.length - 1 ? "file" : "directory";
			const existing = folded.get(key);
			if (existing && (existing !== kind || kind === "file"))
				throw new PackageError(`插件包里的「${relative}」与其他文件重名（不区分大小写）`);
			folded.set(key, kind);
		}
		total += entry.uncompressedSize;
		return { path: relative, entry };
	});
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
 * @returns {Promise<object>} 清单
 */
async function readManifest(root, builtins, files) {
	const known = files ?? (await listFiles(root));
	const path = join(root, manifestName);
	const info = await stat(path);
	if (info.size > manifestLimit) throw new PackageError(`${manifestName} 超过 ${manifestLimit / 1024} KB`);
	try {
		return parseManifest(await readFile(path, "utf8"), { has: (file) => known.has(file), builtins });
	} catch (error) {
		throw new PackageError(error.message);
	}
}

/**
 * 创建插件存储。
 * @param {object} options 选项
 * @param {string} options.directory 本机资料目录（local-workbench）
 * @param {Iterable<string>} [options.builtins] 内置插件 id，外部插件不能重名
 * @param {(entry: object) => void} [options.log] 运行日志
 * @returns {object} 插件存储
 */
export function createPluginStore({ directory, builtins = [], log = () => {} }) {
	const root = join(directory, "plugins");
	const indexPath = join(root, indexName);
	const markerPath = join(root, markerName);
	const reserved = [...builtins];
	// id → { id, version, install, installedAt, manifest?, error?, previous?: { version, install, manifest } }
	const installed = new Map();
	const pending = new Map();
	let queue = Promise.resolve();
	// 入口文件暂时读不了（如被其他进程占用）时的原因：本次不加载、不清理、不改写，免得误删已装插件。
	let blocked;
	const folder = (id, install) => join(root, id, install);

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

	function save() {
		return writeJson(indexPath, {
			installed: [...installed.values()].map(({ id, version, install, installedAt, previous }) => ({
				id,
				version,
				install,
				installedAt,
				...(previous && { previous: { version: previous.version, install: previous.install } }),
			})),
		});
	}

	/** 尽力删除目录；Windows 下被占用删不掉的留给下次启动清理。@param {string} path 目录 */
	async function remove(path) {
		try {
			await rm(path, { recursive: true, force: true, maxRetries: 3 });
		} catch (error) {
			log({ category: "plugin-remove-failed", message: String(error?.message ?? error) });
		}
	}

	/** 给页面的插件信息。@param {object} entry 安装记录 @returns {object} 页面用的插件信息 */
	function view({ id, version, install, manifest, error }) {
		return { id, name: manifest?.name ?? id, version, stamp: install, ...(manifest ? { manifest } : { error }) };
	}

	/** 放弃一次暂存的安装。@param {string} token prepare 返回的 token @returns {Promise<void>} */
	async function cancel(token) {
		const item = pending.get(token);
		if (!item) return;
		pending.delete(token);
		clearTimeout(item.timer);
		await remove(item.staging);
	}

	/** 删除暂存目录、不被任何记录引用的安装目录与残留的临时文件。 */
	async function cleanup() {
		const staged = new Set([...pending.values()].map(({ staging }) => staging));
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

	return Object.freeze({
		root,

		/**
		 * 启动时读入口文件：恢复没确认完的升级、读各插件清单、清理残留，并判定是否安全启动。
		 * @returns {Promise<{safe: boolean, notices: string[]}>} safe 为真表示上次启动加载插件时卡死或崩溃
		 */
		async start() {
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

		/** 已安装的插件（按 id 排列）。@returns {object[]} 页面用的插件信息 */
		list() {
			return [...installed.values()].sort((a, b) => (a.id < b.id ? -1 : 1)).map(view);
		},

		/**
		 * 协议请求对应的插件目录：stamp 是当前或升级中旧安装的标识时取对应目录，其余（如首帧快照里的旧地址）取当前安装。
		 * @param {string} id 插件 id @param {string} stamp 地址里的安装标识 @returns {string | undefined} 目录
		 */
		resolve(id, stamp) {
			const entry = installed.get(id);
			if (!entry) return undefined;
			return folder(id, entry.previous && stamp === entry.previous.install ? entry.previous.install : entry.install);
		},

		/**
		 * 解包并校验插件包，暂存等用户确认。
		 * @param {string} file .flower-plugin 文件
		 * @returns {Promise<object>} 确认框要显示的摘要与 token
		 */
		async prepare(file) {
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
				const current = installed.get(manifest.id);
				if (current?.previous) {
					await remove(item.staging);
					throw new Error("这个插件正在升级，请稍后再试");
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
				installed.set(manifest.id, next);
				try {
					await save();
				} catch (error) {
					if (current) installed.set(manifest.id, current);
					else installed.delete(manifest.id);
					await remove(created);
					throw new Error(`安装失败：${error.message}`);
				}
				return view(next);
			});
		},

		/** 新安装激活成功：去掉 previous，再删旧目录（先改入口文件，免得启动时恢复到已删的旧版）。@param {string} id 插件 id @returns {Promise<void>} */
		finalize(id) {
			return serial(async () => {
				const entry = installed.get(id);
				if (!entry?.previous) return;
				const { previous, ...rest } = entry;
				installed.set(id, rest);
				try {
					await save();
				} catch (error) {
					installed.set(id, entry);
					throw error;
				}
				if (previous.install !== rest.install) await remove(folder(id, previous.install));
			});
		},

		/**
		 * 新安装激活失败：恢复为 previous（新装的则去掉记录），删新目录。
		 * @param {string} id 插件 id @returns {Promise<object | undefined>} 恢复后的插件信息，新装的为空
		 */
		rollback(id) {
			return serial(async () => {
				const entry = installed.get(id);
				if (!entry) return undefined;
				const restored = entry.previous && {
					id,
					version: entry.previous.version,
					install: entry.previous.install,
					installedAt: entry.installedAt,
					manifest: entry.previous.manifest,
				};
				if (restored) installed.set(id, restored);
				else installed.delete(id);
				try {
					await save();
				} catch (error) {
					installed.set(id, entry);
					throw error;
				}
				await remove(restored ? folder(id, entry.install) : join(root, id));
				return restored && view(restored);
			});
		},

		/** 卸载：先改入口文件，再尽力删除目录。@param {string} id 插件 id @returns {Promise<boolean>} 是否装过 */
		uninstall(id) {
			return serial(async () => {
				const entry = installed.get(id);
				if (!entry) return false;
				installed.delete(id);
				try {
					await save();
				} catch (error) {
					installed.set(id, entry);
					throw error;
				}
				await remove(join(root, id));
				return true;
			});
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
