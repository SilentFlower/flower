/**
 * 官方插件：由 Flower 提供、要另外下载大文件才能用的能力（如 Office 文档）。安装包里只有清单，文件在启用时下载。
 * 一个官方插件要用一个或几个组件，多个插件可以共用同一个组件；组件内容由清单里的 SHA-256 锁定。
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { mkdir, open, readdir, rm, statfs } from "node:fs/promises";
import { basename, join } from "node:path";
import { releaseFetch } from "./desktop-update.mjs";
import { downloadFile } from "./download.mjs";
import { replaceFile } from "./storage.mjs";

/** 官方插件 id → 它要用的组件。id 带 flower- 前缀，免得与用户、企业已有的插件重名：重名时对方的插件会加载失败。 */
export const officialPlugins = Object.freeze({ "flower-office": Object.freeze(["office-view", "python"]) });
/** 开源版的组件发行地址，企业版可用策略 components.baseUrl 换成自己的。 */
export const componentRoot = "https://github.com/SilentFlower/flower/releases/download/flower-desktop-components/";

const downloadTimeout = 30 * 60 * 1000;
const extractTimeout = 5 * 60 * 1000;
const noticeInterval = 500;
const stagingPrefix = ".staging-";

/**
 * 用系统自带的 tar 解开组件，保住 Mac 上的软链接与可执行权限。
 * 压缩包从标准输入给、目标目录用工作目录给，不经过命令行参数：Windows 的 tar 按系统代码页读参数，资料目录里有生僻字时会找不到。
 * @param {string} archive 已核对摘要的压缩包
 * @param {string} folder 空的目标目录
 * @param {AbortSignal} signal 取消信号
 * @returns {Promise<void>} 解开完成
 */
async function extract(archive, folder, signal) {
	const program =
		process.platform === "win32"
			? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
			: process.platform === "darwin"
				? "/usr/bin/tar"
				: "tar";
	const handle = await open(archive, "r");
	try {
		await new Promise((resolve, reject) => {
			const child = spawn(program, ["-xzf", "-"], {
				cwd: folder,
				stdio: [handle.fd, "ignore", "ignore"],
				windowsHide: true,
				timeout: extractTimeout,
				signal,
			});
			child.once("error", () => reject(new Error("系统自带的解压程序用不了，没有装好组件。")));
			child.once("close", (code) => (code === 0 ? resolve() : reject(new Error("组件解压失败，请重试。"))));
		});
	} finally {
		await handle.close();
	}
}

/**
 * 管理官方插件要用的组件：按启用情况逐个下载、解开、清理。
 * @param {object} options 选项
 * @param {string} options.directory 组件目录
 * @param {Record<string, {version: string, files: Record<string, {name: string, size: number, sha256: string, disk: number, check: Record<string, number>}>}>} options.catalog
 *   组件清单：各平台的压缩包名、大小、摘要、解开后占用的字节数，以及使用前核对大小的关键文件
 * @param {{id: string, url: URL}} options.source 下载来源，跳转规则同应用更新（releaseFetch）
 * @param {Function} [options.fetcher] 网络请求
 * @param {string[]} [options.disabled] 企业策略停用的插件
 * @param {(id: string) => boolean} options.enabled 插件此刻是否启用
 * @param {() => void} options.changed 状态变化时调用
 * @param {(entry: {category: string, message: string}) => void} [options.log] 记录失败原因
 * @param {string} [options.platform] 平台，如 win32-x64
 * @param {number} [options.timeout] 一个组件的下载时间上限（毫秒），测试可调低
 * @returns {object} state、sync、retry、remove、paths 与 close
 */
export function createOfficialPlugins({
	directory,
	catalog,
	source,
	fetcher = fetch,
	disabled = [],
	enabled,
	changed,
	log = () => {},
	platform = `${process.platform}-${process.arch}`,
	timeout = downloadTimeout,
}) {
	const origin = {
		...source,
		offline: "连不上下载地址，请检查网络后重试。",
		missing: "下载地址上没有这个文件，请稍后重试或更新应用。",
	};
	const components = new Map();
	for (const [id, { version, files }] of Object.entries(catalog)) {
		const file = files[platform];
		if (file)
			components.set(id, {
				id,
				version,
				...file,
				folder: join(directory, `${id}-${version}`),
				state: "absent",
				received: 0,
			});
	}
	/** 这台电脑能用的官方插件：每个组件都有对应平台的文件，且企业没有停用。 */
	const available = Object.keys(officialPlugins).filter(
		(id) => !disabled.includes(id) && officialPlugins[id].every((component) => components.has(component)),
	);
	const partsOf = (id) => officialPlugins[id].map((component) => components.get(component));
	const needed = () => new Set(available.filter(enabled).flatMap((id) => officialPlugins[id]));
	let active;
	let closed = false;
	let noticed = 0;

	/** 关键文件都在且大小对得上才算装好：杀毒软件可能事后删掉其中的程序。@param {string} folder 目录 @param {object} component 组件 @returns {boolean} 是否完整 */
	function complete(folder, { check }) {
		return Object.entries(check).every(([path, size]) => {
			const info = statSync(join(folder, ...path.split("/")), { throwIfNoEntry: false });
			return info?.isFile() && info.size === size;
		});
	}

	/** 按磁盘上的实际情况更新没在处理中的组件，没下完的记下已有多少。@returns {void} */
	function refresh() {
		for (const component of components.values()) {
			if (active?.component === component) continue;
			if (complete(component.folder, component)) component.state = "ready";
			else if (component.state === "ready") component.state = "absent";
			const partial = statSync(join(directory, `${component.name}.part`), { throwIfNoEntry: false });
			component.received = partial?.size ?? 0;
		}
	}

	/** 清掉中断时留下的临时目录与旧版本；删不掉（还在使用）的留到下次。只在没有安装进行时调用。@returns {Promise<void>} 完成 */
	async function prune() {
		const names = await readdir(directory).catch(() => []);
		for (const entry of names) {
			// 组件名后面紧跟版本号的才是它的：另一个组件的名字可能以这个名字开头。
			const owner = [...components.values()].find(
				({ id }) => entry.startsWith(`${id}-`) && /^\d/.test(entry.slice(id.length + 1)),
			);
			const current = owner && [owner.folder, owner.name, `${owner.name}.part`].some((path) => basename(path) === entry);
			if (entry.startsWith(stagingPrefix) || (owner && !current))
				await rm(join(directory, entry), { recursive: true, force: true }).catch(() => {});
		}
	}

	/** 下载并装好一个组件；改名是唯一的完成点，之前任何一步失败都不留半个目录。@param {object} component 组件 @param {AbortSignal} signal 取消信号 @returns {Promise<void>} 完成 */
	async function install(component, signal) {
		await mkdir(directory, { recursive: true, mode: 0o700 });
		const { bavail, bsize } = await statfs(directory);
		const wanted = component.size + component.disk;
		if (bavail * bsize < wanted) throw new Error(`磁盘空间不够，需要约 ${Math.ceil(wanted / 1024 / 1024)} MB。`);
		// 时限也要管住网络请求：连接不断、数据不来时，不会一直停在下载中。
		const limited = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
		const archive = await downloadFile({
			path: join(directory, component.name),
			size: component.size,
			digest: component.sha256,
			request: async (offset) => {
				const response = await releaseFetch(origin, new URL(component.name, origin.url), limited, fetcher, offset);
				if (!response) throw new Error(origin.missing);
				return response;
			},
			signal: limited,
			progress(received) {
				component.received = received;
				// 进度随整份工作台状态推送，不必每个数据块都推。
				if (Date.now() - noticed < noticeInterval) return;
				noticed = Date.now();
				changed();
			},
			label: "组件",
		});
		component.state = "installing";
		changed();
		const staging = join(directory, `${stagingPrefix}${randomUUID()}`);
		try {
			await mkdir(staging, { mode: 0o700 });
			await extract(archive, staging, signal);
			if (!complete(staging, component)) throw new Error("组件内容不完整，可能被安全软件拦下了，请重试。");
			await rm(component.folder, { recursive: true, force: true, maxRetries: 5 });
			await replaceFile(staging, component.folder);
		} finally {
			await rm(staging, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
		}
		await rm(archive, { force: true });
		await prune();
	}

	/** 逐个处理还缺的组件，一次一个：同时下载只会互相抢带宽。@returns {Promise<void>} 没有要处理的为止 */
	async function pump() {
		await cleaned;
		while (!active && !closed) {
			const wanted = needed();
			const component = [...components.values()].find(({ id, state }) => wanted.has(id) && state === "absent");
			if (!component) return;
			const controller = new AbortController();
			const { promise: done, resolve: finish } = Promise.withResolvers();
			active = { component, controller, done };
			component.state = "downloading";
			delete component.error;
			changed();
			try {
				await install(component, controller.signal);
				component.state = "ready";
			} catch (error) {
				// 停用时主动停下的不算失败，下次启用从断开处继续。
				component.state = controller.signal.aborted ? "absent" : "failed";
				if (!controller.signal.aborted) {
					component.error = error.syscall
						? "写不了应用资料目录，请检查磁盘空间和权限。"
						: /\p{Script=Han}/u.test(error.message)
							? error.message
							: "下载没有完成，重试会从断开处继续。";
					log({ category: "component-failed", message: `${component.id}：${error.message}` });
				}
			} finally {
				active = undefined;
				refresh();
				finish();
			}
			if (!closed) changed();
		}
	}

	/** 照现在的启用情况开始或停下下载。@returns {void} */
	function sync() {
		refresh();
		if (active && !needed().has(active.component.id)) active.controller.abort();
		void pump();
	}

	refresh();
	const cleaned = prune();
	return {
		/**
		 * 各官方插件的状态，给「插件」页显示；这台电脑用不了的不列。
		 * @returns {Record<string, {available: true, enabled: boolean, status: "absent" | "downloading" | "installing" | "ready" | "failed", size: number, received: number, disk: number, versions: Record<string, string>, error?: string}>}
		 *   size 与 received 为全部组件的下载字节数（含没下完的），disk 为已装好的组件占用的字节数，versions 为这版应用要用的各组件版本
		 */
		state() {
			const sum = (items, value) => items.reduce((total, item) => total + value(item), 0);
			return Object.fromEntries(
				available.map((id) => {
					const parts = partsOf(id);
					const failed = parts.find(({ state }) => state === "failed");
					const on = enabled(id);
					const status = parts.every(({ state }) => state === "ready")
						? "ready"
						: !on
							? "absent"
							: failed
								? "failed"
								: parts.some(({ state }) => state === "installing")
									? "installing"
									: "downloading";
					return [
						id,
						{
							available: true,
							enabled: on,
							status,
							size: sum(parts, ({ size }) => size),
							received: sum(parts, ({ state, size, received }) => (["ready", "installing"].includes(state) ? size : received)),
							disk: sum(parts, ({ state, disk }) => (state === "ready" ? disk : 0)),
							versions: Object.fromEntries(parts.map(({ id: name, version }) => [name, version])),
							...(status === "failed" && { error: failed.error }),
						},
					];
				}),
			);
		},

		/** 启动后与启停切换后调用。 */
		sync,

		/**
		 * 重新下载失败的组件。
		 * @param {string} id 插件 id
		 * @returns {void}
		 */
		retry(id) {
			if (!available.includes(id)) throw new Error("没有这个官方插件。");
			for (const component of partsOf(id)) if (component.state === "failed") component.state = "absent";
			sync();
		},

		/**
		 * 删除插件已下载的文件；别的启用中的插件还要用的组件保留。
		 * @param {string} id 插件 id
		 * @returns {Promise<void>} 删除完成
		 */
		async remove(id) {
			if (!available.includes(id)) throw new Error("没有这个官方插件。");
			if (enabled(id)) throw new Error("请先停用，再删除下载的文件。");
			const wanted = needed();
			for (const component of partsOf(id)) {
				if (wanted.has(component.id)) continue;
				// 刚停用时下载可能还在收尾，等它放开文件。
				if (active?.component === component) await active.done;
				try {
					await rm(component.folder, { recursive: true, force: true, maxRetries: 5 });
				} catch {
					throw new Error("文件正在使用，没有删完。请等正在进行的任务结束后再试。");
				} finally {
					refresh();
				}
				await rm(join(directory, component.name), { force: true });
				await rm(join(directory, `${component.name}.part`), { force: true });
			}
			refresh();
			changed();
		},

		/**
		 * 插件的组件目录，每次使用前重新核对。
		 * @param {string} id 插件 id
		 * @returns {Record<string, string> | undefined} 组件 id → 目录；没启用或没装好时为空
		 */
		paths(id) {
			if (!available.includes(id) || !enabled(id)) return undefined;
			refresh();
			const parts = partsOf(id);
			if (parts.some(({ state }) => state !== "ready")) return undefined;
			return Object.fromEntries(parts.map((component) => [component.id, component.folder]));
		},

		/** 退出时停下下载，已收到的部分留着下次继续。@returns {Promise<void> | undefined} 正在进行的下载放开文件后完成，没有时为空 */
		close() {
			closed = true;
			active?.controller.abort();
			return active?.done;
		},
	};
}
