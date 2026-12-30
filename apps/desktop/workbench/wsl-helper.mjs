import { execFile, spawn } from "node:child_process";
import { access, opendir } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

const run = promisify(execFile);
const startTimeout = 15_000;
const cooldown = 60_000;
const outputLimit = 2000;
// 启动脚本：按 uname -m 选架构，用 wslpath 把安装目录里的程序换成 Linux 路径，不假定 Windows 盘挂在 /mnt。
const launchScript = [
	'case "$(uname -m)" in x86_64|amd64) p=$1 ;; aarch64|arm64) p=$2 ;; *) echo "$(uname -m)" >&2; exit 90 ;; esac',
	'l=$(wslpath -u "$p" 2>/dev/null) || exit 91',
	'[ -f "$l" ] || exit 92',
	'exec "$l"',
].join("\n");
// 启动脚本与 sh 的退出码对应的原因和改法，诊断页原样显示。
const exitReasons = new Map([
	[90, "这个发行版的处理器架构不受支持，WSL 助手只支持 x86_64 与 arm64。"],
	[
		91,
		"发行版里无法换算 Windows 路径，可能在 /etc/wsl.conf 关闭了 Windows 盘自动挂载（[automount] enabled=false）。打开后执行 wsl --shutdown 重启 WSL。",
	],
	[92, "发行版里看不到应用的安装目录，Windows 盘没有挂载或挂载位置不对。请检查 /etc/wsl.conf 的 [automount]。"],
	[
		126,
		"Windows 盘以 noexec 挂载，助手无法运行。请去掉 /etc/wsl.conf 中 [automount] options 的 noexec，再执行 wsl --shutdown 重启 WSL。",
	],
]);

/**
 * 某个目录里两个架构的助手程序。
 * @param {string} directory 安装包的 resources/wsl，或开发环境的 wsl-helper/bin
 * @returns {{ amd64: string, arm64: string }} 程序路径
 */
export const wslBinaries = (directory) => ({
	amd64: join(directory, "flower-wsl-amd64"),
	arm64: join(directory, "flower-wsl-arm64"),
});

/**
 * WSL 助手不可用：没有程序、发行版启动失败、超时或已退出。调用方据此退回逐个访问。
 */
export class WslUnavailable extends Error {}

/** wsl.exe 的位置。@returns {string} 本机绝对路径 */
export const wslExe = () => join(process.env.SystemRoot ?? "C:\\Windows", "System32", "wsl.exe");

/**
 * 列出本机已安装的 WSL 发行版。不是 Windows、没装 WSL 或调用失败时为空。
 * @returns {Promise<string[]>} 发行版名称
 */
export async function wslDistros() {
	if (process.platform !== "win32") return [];
	try {
		const { stdout } = await run(wslExe(), ["--list", "--quiet"], {
			encoding: "buffer",
			timeout: 10_000,
			windowsHide: true,
		});
		// wsl.exe 的列表输出为 UTF-16LE；没有发行版时输出的是提示文字，按发行版名称的字符集过滤掉。
		return stdout
			.toString("utf16le")
			.split(/\r?\n/)
			.map((line) => line.replaceAll("\0", "").trim())
			.filter((line) => /^[\w.-]+$/.test(line));
	} catch {
		return [];
	}
}

/**
 * WSL 发行版中默认用户的主目录，换成 Windows 访问路径；查不到时为发行版根目录。发行版停止时要先启动，可能需要几秒。
 * @param {string} distro 已安装的发行版名称
 * @returns {Promise<string>} 如 \\wsl.localhost\Ubuntu\home\me
 */
export async function wslHome(distro) {
	const root = `\\\\wsl.localhost\\${distro}`;
	try {
		const { stdout } = await run(wslExe(), ["--distribution", distro, "--exec", "printenv", "HOME"], {
			timeout: 30_000,
			windowsHide: true,
		});
		const home = stdout.trim();
		if (/^\/[^\0\r\n]*$/.test(home)) return root + home.replaceAll("/", "\\");
	} catch {
		// 发行版启动失败或没有 HOME 时，从发行版根目录开始选。
	}
	return `${root}\\`;
}

/**
 * 把 WSL 共享路径拆成发行版与 Linux 路径。
 * @param {string} path 本机绝对路径，如 \\wsl.localhost\Ubuntu\home\me\repo
 * @returns {{ distro: string, linux: string } | undefined} 不是 Windows 或不在 WSL 里时为空
 */
export function wslLocation(path) {
	if (process.platform !== "win32" || typeof path !== "string") return;
	const match = /^\\\\(?:wsl\.localhost|wsl\$)\\([^\\]+)(.*)$/i.exec(path);
	if (match) return { distro: match[1], linux: match[2].replaceAll("\\", "/") || "/" };
}

/**
 * 在 WSL 里永久删除文件或文件夹。从 Windows 一侧逐个删会卡在断掉的软链接上，只删掉一半；rm 只删链接本身，不会删到链接指向的内容。
 * @param {{ distro: string, linux: string }} location wslLocation 的结果
 * @returns {Promise<void>}
 */
export async function wslRemove({ distro, linux }) {
	// --exec 不经 shell，名称里的空格、$ 与引号原样传入。大文件夹要删几分钟。
	await run(wslExe(), ["--distribution", distro, "--exec", "rm", "-rf", "--", linux], {
		timeout: 10 * 60_000,
		windowsHide: true,
	});
}

function launchHelper(distro, binaries) {
	return spawn(
		wslExe(),
		["--distribution", distro, "--exec", "/bin/sh", "-c", launchScript, "sh", binaries.amd64, binaries.arm64],
		// WSL_UTF8 让 wsl.exe 自身的错误提示也输出 UTF-8，便于写进诊断原因。
		{ windowsHide: true, env: { ...process.env, WSL_UTF8: "1" } },
	);
}

function failureReason(exit, output) {
	if (exit.error?.code === "ENOENT") return "没有找到 wsl.exe，请确认已安装 WSL。";
	const known = exitReasons.get(exit.code);
	if (known) return known;
	const detail = output.replace(/\s+/g, " ").trim().slice(0, 300);
	return detail ? `发行版无法启动 WSL 助手：${detail}` : `发行版无法启动 WSL 助手（退出码 ${exit.code ?? "未知"}）。`;
}

/**
 * 创建按发行版管理的 WSL 助手：第一次请求时启动，15 秒内握手；启动失败后 60 秒内直接视为不可用，不反复拉起发行版。
 * @param {object} options 依赖
 * @param {{ amd64: string, arm64: string }} options.binaries 两个架构的助手程序（Windows 路径）
 * @param {(distro: string, binaries: object) => import("node:child_process").ChildProcess} [options.spawn] 启动进程，测试可替换
 * @param {number} [options.start] 握手超时（毫秒）
 * @param {(path: string) => ({ distro: string, linux: string } | undefined)} [options.location] 路径换算，测试可替换
 * @returns {{ location: Function, request: Function, batch: Function, status: Function, close: Function }} 助手集合
 */
export function createWslHelpers({
	binaries,
	spawn: launch = launchHelper,
	start = startTimeout,
	location = wslLocation,
}) {
	const states = new Map();
	let closed = false;

	async function boot(state) {
		try {
			await Promise.all([binaries.amd64, binaries.arm64].map((file) => access(file)));
		} catch {
			throw new WslUnavailable("没有找到 WSL 助手程序，安装包可能不完整，请重新安装应用。");
		}
		const child = launch(state.distro, binaries);
		const pending = new Map();
		let sequence = 0;
		let output = "";
		const note = (text) => {
			output = (output + text).slice(-outputLimit);
		};
		const helper = {
			child,
			send(op, args, signal) {
				return new Promise((resolve, reject) => {
					if (signal?.aborted) return reject(signal.reason);
					const id = ++sequence;
					const abort = () => {
						pending.delete(id);
						reject(signal.reason);
					};
					signal?.addEventListener("abort", abort, { once: true });
					pending.set(id, {
						resolve,
						reject,
						done: () => signal?.removeEventListener("abort", abort),
					});
					child.stdin.write(`${JSON.stringify({ ...args, id, op })}\n`);
				});
			},
		};
		createInterface({ input: child.stdout, crlfDelay: Number.POSITIVE_INFINITY }).on("line", (line) => {
			let message;
			try {
				message = JSON.parse(line);
			} catch {
				// wsl.exe 自身的错误提示写在标准输出，记下来作为失败原因。
				note(`${line}\n`);
				return;
			}
			const waiter = pending.get(message.id);
			if (!waiter) return;
			pending.delete(message.id);
			waiter.done();
			if (message.error) waiter.reject(new Error(`WSL 助手拒绝了请求：${message.error}`));
			else waiter.resolve(message.result);
		});
		child.stderr.on("data", note);
		// 写入已退出进程的管道会报 EPIPE，由退出处理统一收尾。
		child.stdin.on("error", () => {});
		const exited = new Promise((resolve) => {
			child.once("error", (error) => resolve({ error }));
			child.once("exit", (code) => resolve({ code }));
		});
		const drained = new Promise((resolve) => child.once("close", resolve));
		void exited.then(() => {
			for (const waiter of pending.values()) {
				waiter.done();
				waiter.reject(new WslUnavailable("WSL 助手已退出。"));
			}
			pending.clear();
			if (state.helper === helper) state.helper = undefined;
		});
		let timer;
		const outcome = await Promise.race([
			helper.send("hello", {}).then(
				(value) => ({ value }),
				() => ({}),
			),
			new Promise((resolve) => {
				timer = setTimeout(() => resolve({ timeout: true }), start);
			}),
		]);
		clearTimeout(timer);
		if (outcome.value) return { helper, ...outcome.value };
		child.kill();
		const exit = await exited;
		// 进程退出时输出可能还没读完，而 wsl.exe 的错误提示就在输出里。别的进程还占着管道时不会读完，最多等半秒。
		if (!outcome.timeout && !exit.error)
			await Promise.race([drained, new Promise((resolve) => setTimeout(resolve, 500))]);
		throw new WslUnavailable(
			outcome.timeout
				? `WSL 助手 ${Math.ceil(start / 1000)} 秒内没有响应，发行版可能启动过慢或卡住。`
				: failureReason(exit, output),
		);
	}

	async function ready(distro) {
		if (closed) throw new WslUnavailable("WSL 助手已关闭。");
		const key = distro.toLowerCase();
		if (!states.has(key)) states.set(key, { distro });
		const state = states.get(key);
		if (state.helper) return state.helper;
		if (state.failure && Date.now() - state.failure.at < cooldown) throw new WslUnavailable(state.failure.reason);
		state.starting ??= boot(state)
			.then(
				({ helper, version, arch }) => {
					Object.assign(state, { helper, version, arch, failure: undefined });
					return helper;
				},
				(error) => {
					state.failure = { reason: error instanceof WslUnavailable ? error.message : String(error), at: Date.now() };
					throw new WslUnavailable(state.failure.reason);
				},
			)
			.finally(() => {
				state.starting = undefined;
			});
		return state.starting;
	}

	return {
		/** 路径换算，与批量操作使用的相同。 */
		location,
		/**
		 * 向某个发行版的助手发一个请求，必要时先启动。运行中退出（如空闲退出恰好撞上新请求）时重新启动并重试一次。
		 * @param {string} distro 发行版名称
		 * @param {string} op 操作：hello、list、read、resolve
		 * @param {object} args 请求参数
		 * @param {AbortSignal} [signal] 取消信号
		 * @returns {Promise<any>} 助手返回的 result
		 */
		async request(distro, op, args, signal) {
			for (let attempt = 0; ; attempt++) {
				const helper = await ready(distro);
				try {
					return await helper.send(op, args, signal);
				} catch (error) {
					if (!(error instanceof WslUnavailable) || attempt) throw error;
				}
			}
		},
		/**
		 * 批量操作同一个 WSL 发行版里的路径。
		 * @param {string} op list、read 或 resolve
		 * @param {string[]} paths 本机绝对路径
		 * @param {object} [extra] 其他参数，如 read 的 limit
		 * @param {AbortSignal} [signal] 取消信号
		 * @returns {Promise<object[] | undefined>} 与 paths 一一对应的结果；路径不都在同一个发行版、助手不可用或出错时为空，调用方逐个访问
		 */
		async batch(op, paths, extra, signal) {
			const places = paths.map(location);
			const distro = places[0]?.distro.toLowerCase();
			if (!distro || places.some((place) => place?.distro.toLowerCase() !== distro)) return;
			try {
				return await this.request(places[0].distro, op, { ...extra, paths: places.map(({ linux }) => linux) }, signal);
			} catch (error) {
				if (signal?.aborted) throw error;
			}
		},
		/**
		 * 各发行版助手的状态：ready 运行中；starting 正在启动；idle 未启动或空闲退出（用过时带版本）；failed 最近一次启动失败。
		 * @returns {{ distro: string, state: string, version?: string, arch?: string, reason?: string }[]} 状态
		 */
		status() {
			return [...states.values()].map(({ distro, helper, starting, version, arch, failure }) => ({
				distro,
				state: helper ? "ready" : starting ? "starting" : failure ? "failed" : "idle",
				...(version && { version, arch }),
				...(failure && { reason: failure.reason }),
			}));
		},
		/** 关闭全部助手进程，之后的请求视为不可用。 */
		close() {
			closed = true;
			for (const state of states.values()) state.helper?.child.kill();
		},
	};
}

let shared;

/**
 * 设置本进程共用的 WSL 助手：Main 与 worker 启动时各调用一次，传空值时停用。
 * @param {object} [options] createWslHelpers 的参数
 * @returns {object | undefined} 助手集合
 */
export function configureWslHelpers(options) {
	shared?.close();
	shared = options ? createWslHelpers(options) : undefined;
	return shared;
}

/** 本进程共用的 WSL 助手。@returns {object | undefined} 未设置时为空 */
export const wslHelpers = () => shared;

/**
 * 用本进程的 WSL 助手批量执行只读操作。
 * @param {string} op list、read 或 resolve
 * @param {string[]} paths 本机绝对路径
 * @param {object} [extra] 其他参数
 * @param {AbortSignal} [signal] 取消信号
 * @returns {Promise<object[] | undefined>} 与 paths 一一对应的结果；不适用或不可用时为空，调用方逐个访问
 */
export async function wslBatch(op, paths, extra, signal) {
	if (!shared || !paths.length) return;
	return shared.batch(op, paths, extra, signal);
}

/**
 * 把助手列出的目录条目包装成与 fs.Dirent 相同的判断方法，现有遍历代码原样复用。
 * @param {{ entries: { name: string, type: string, size: number, mtimeMs: number }[] }} listing 某个目录的 list 结果
 * @returns {object[]} 带 isFile、isDirectory、isSymbolicLink 的条目
 */
export function wslEntries(listing) {
	return listing.entries.map(({ name, type, size, mtimeMs }) => ({
		name,
		size,
		mtimeMs,
		isFile: () => type === "file",
		isDirectory: () => type === "directory",
		isSymbolicLink: () => type === "symlink",
	}));
}

/**
 * 依次给出一层目录的条目：都在同一个 WSL 发行版且助手可用时一次请求列完，否则逐个 opendir（用到时才打开，与原来一样）。
 * @param {string[]} directories 本机绝对路径
 * @param {AbortSignal} [signal] 取消信号
 * @returns {AsyncGenerator<Iterable<object> | AsyncIterable<object> | undefined>} 每个目录的条目，打不开时为空
 */
export async function* listDirectories(directories, signal) {
	const listed = await wslBatch("list", directories, {}, signal);
	for (const [index, directory] of directories.entries()) {
		if (listed) yield listed[index].entries ? wslEntries(listed[index]) : undefined;
		else yield await opendir(directory).catch(() => undefined);
	}
}
