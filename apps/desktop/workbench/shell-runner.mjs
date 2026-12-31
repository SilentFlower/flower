import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, open, rm } from "node:fs/promises";
import { dirname, join, win32 } from "node:path";
import { powershellEnv, powershellGuide, powershellHint, powershellScript } from "./powershell.mjs";
import { decodeMixed } from "./text-codec.mjs";
import { samePath } from "./workspace.mjs";

/** 前台命令的默认与最长超时，以及等待后台命令的默认时长（秒）。 */
export const commandTimeouts = Object.freeze({ default: 120, max: 600, wait: 300 });
const bufferLimit = 1024 * 1024;
const logLimit = 16 * 1024 * 1024;
const resultLimit = 30 * 1024;
const backgroundLimit = 8;
const keptLimit = 30;
const backgroundWait = 3000;
const outputInterval = 250;
// 终端颜色与标题控制序列：ESC 开头的 CSI、以 BEL 或 ESC \ 结尾的 OSC，以及两字符序列。
const esc = String.fromCharCode(27);
const bell = String.fromCharCode(7);
const ansi = new RegExp(`${esc}(?:\\[[0-?]*[ -/]*[@-~]|\\][^${bell}${esc}]*(?:${bell}|${esc}\\\\)|[@-Z\\\\-_])`, "g");
const wslRoot = /^\\\\(?:wsl\$|wsl\.localhost)\\([^\\]+)(.*)$/i;

/**
 * 把命令输出整理成模型可读的文字：去掉终端颜色控制符，回车改为换行。
 * @param {Buffer} bytes 原始输出
 * @param {boolean} [mixed] 输出里可能混有 GBK（Windows 本机命令）
 * @returns {string} 文字
 */
function plain(bytes, mixed = false) {
	return (mixed ? decodeMixed(bytes) : bytes.toString("utf8")).replace(ansi, "").replace(/\r\n?/g, "\n");
}

/**
 * 命令环境的说明，写入系统提示，让模型按对应语法书写命令。
 * @param {string} root 工作区根目录
 * @param {{platform?: string, powershell?: string}} [environment] 平台；PowerShell 7 的版本，没有时用系统自带的 5.1
 * @returns {string} 说明
 */
export function shellName(root, { platform = process.platform, powershell } = {}) {
	if (platform !== "win32") return "sh 兼容的登录 shell（zsh 或 bash）";
	const wsl = wslRoot.exec(root);
	return wsl ? `WSL（${wsl[1]}）中的 bash` : powershellGuide(powershell);
}

/**
 * 附加目录在命令环境中的写法：WSL 工作区里，同一发行版的目录用 Linux 路径，Windows 本机盘符目录用 /mnt/<盘符>/…；
 * 其他发行版与网络路径在该环境中无法直接访问。其余情况与工具路径相同。
 * @param {string} root 主目录
 * @param {string} folder 附加目录
 * @param {string} [platform] 平台
 * @returns {string | undefined} 命令中可用的路径，无法访问时为空
 */
export function commandPath(root, folder, platform = process.platform) {
	const main = platform === "win32" && wslRoot.exec(root);
	if (!main) return folder;
	const share = wslRoot.exec(folder);
	if (share) return share[1].toLowerCase() === main[1].toLowerCase() ? share[2].replaceAll("\\", "/") || "/" : undefined;
	const drive = /^([a-z]):\\(.*)$/i.exec(folder);
	if (!drive) return undefined;
	return `/mnt/${drive[1].toLowerCase()}/${drive[2].replaceAll("\\", "/")}`.replace(/\/+$/, "");
}

/**
 * 运行本机某个程序的命令写法，后面直接接参数：PowerShell 要用 & 调用带引号的路径；WSL 工作区里写它在 Linux 下的路径。
 * 路径一律用单引号，里面的 $ 等字符不会被展开。
 * @param {string} root 工作区根目录
 * @param {string} program 程序的本机绝对路径
 * @param {string} [platform] 平台
 * @returns {string | undefined} 命令开头，命令环境里访问不到这个程序时为空
 */
export function programCommand(root, program, platform = process.platform) {
	const path = commandPath(root, program, platform);
	if (!path) return undefined;
	return platform === "win32" && !wslRoot.test(root)
		? `& '${path.replaceAll("'", "''")}'`
		: `'${path.replaceAll("'", "'\\''")}'`;
}

/**
 * 命令环境里的工作区范围，供只读命令判定核对路径：Windows 本机工作区按 PowerShell 语法，其余按 posix shell；
 * 起始目录与工作区、附加目录都换成命令里的写法（WSL 用 Linux 路径），命令环境里访问不到的附加目录不计入。
 * @param {string} root 工作区根目录
 * @param {string[]} [folders] 附加目录
 * @param {string} [platform] 平台
 * @returns {{shell: "posix" | "powershell", cwd: string, roots: string[]}} 命令语法、起始目录与范围
 */
export function commandScope(root, folders = [], platform = process.platform) {
	const cwd = commandPath(root, root, platform);
	return {
		shell: platform === "win32" && !wslRoot.test(root) ? "powershell" : "posix",
		cwd,
		roots: [cwd, ...folders.map((folder) => commandPath(root, folder, platform))].filter(Boolean),
	};
}

/**
 * 按工作区选择命令的启动方式：Windows 本机工作区用 PowerShell 7，没有时用系统自带的 5.1；WSL 工作区在对应发行版的 Linux 路径执行，
 * 其余平台用登录 shell（zsh、bash 读取各自的登录配置，取得 Homebrew 等加入的 PATH）。
 * @param {string} root 工作区实际根目录
 * @param {string} command 命令
 * @param {object} [environment] 平台与环境变量，测试可替换；powershell 为找到的 PowerShell 7（见 findPowerShell）
 * @returns {{file: string, args: string[], cwd: string, env?: object}} 启动参数；env 为要另加的环境变量，只有 PowerShell 有
 */
export function shellLaunch(root, command, { platform = process.platform, env = process.env, powershell } = {}) {
	if (platform === "win32") {
		const system = win32.join(env.SystemRoot || "C:\\Windows", "System32");
		const wsl = wslRoot.exec(root);
		if (wsl) {
			// 有 bash 时用 bash 登录 shell，否则用 sh；命令作为位置参数传入，不经过 Windows 侧的引号转义。
			const script = 'if command -v bash >/dev/null 2>&1; then exec bash -lc "$1"; fi; exec sh -lc "$1"';
			return {
				file: win32.join(system, "wsl.exe"),
				args: [
					"--distribution",
					wsl[1],
					"--cd",
					wsl[2].replaceAll("\\", "/") || "/",
					"--exec",
					"sh",
					"-c",
					script,
					"sh",
					command,
				],
				cwd: system,
			};
		}
		return {
			file: powershell?.file ?? win32.join(system, "WindowsPowerShell", "v1.0", "powershell.exe"),
			args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", powershellScript(command, !powershell)],
			cwd: root,
			env: powershellEnv(env),
		};
	}
	const shell = /\/(?:ba|z)?sh$/.test(env.SHELL ?? "") ? env.SHELL : "/bin/sh";
	return { file: shell, args: ["-lc", command], cwd: root };
}

/**
 * 命令环境沿用终端面板的清理规则：去掉 Electron、Node 注入与 Flower 自用的变量。
 * @param {object} env 当前环境变量
 * @returns {object} 子进程环境变量
 */
function commandEnv(env) {
	return Object.fromEntries(
		Object.entries(env).filter(([key]) => !/^(?:ELECTRON_|NODE_OPTIONS$|NODE_PATH$|FLOWER_)/i.test(key)),
	);
}

/**
 * 一条命令的输出：内存保留最近 1 MiB（更早的部分丢弃并计数），同时写入最多 16 MiB 的日志文件供分页读取。
 */
class Output {
	/**
	 * @param {string} path 日志文件路径
	 * @param {Promise<void>} ready 上次运行的日志清理完成后才创建日志
	 * @param {boolean} mixed 输出里可能混有 GBK（Windows 本机命令）
	 */
	constructor(path, ready, mixed) {
		this.path = path;
		this.mixed = mixed;
		this.chunks = [];
		this.size = 0;
		this.total = 0;
		this.logged = 0;
		this.head = Buffer.alloc(0);
		this.writing = ready
			.then(() => mkdir(dirname(path), { recursive: true, mode: 0o700 }))
			.then(() => open(path, "wx", 0o600))
			.then((handle) => {
				this.handle = handle;
			})
			.catch(() => {});
	}

	/** @param {Buffer} chunk 新输出 */
	push(chunk) {
		this.total += chunk.length;
		if (this.head.length < resultLimit / 2)
			this.head = Buffer.concat([this.head, chunk.subarray(0, resultLimit / 2 - this.head.length)]);
		this.chunks.push(chunk);
		this.size += chunk.length;
		while (this.size - this.chunks[0].length >= bufferLimit) this.size -= this.chunks.shift().length;
		const room = logLimit - this.logged;
		if (room > 0) {
			const part = chunk.subarray(0, room);
			this.logged += part.length;
			this.writing = this.writing.then(() => this.handle?.write(part)).catch(() => {});
		}
	}

	/** @param {number} bytes 字节数 @returns {Buffer} 最后若干字节 */
	tail(bytes) {
		const all = Buffer.concat(this.chunks);
		return all.subarray(Math.max(0, all.length - bytes));
	}

	/**
	 * 从字节位置读取一段输出：仍在内存中的直接返回；已丢弃但写入了日志的从日志读取；两处都没有的跳到内存中最早的位置。
	 * @param {number} offset 起始字节位置
	 * @returns {Promise<{text: string, from: number, to: number, skipped: number}>} 输出与范围
	 */
	async read(offset) {
		const start = Math.min(Math.max(0, offset), this.total);
		const memory = this.total - this.size;
		if (start < memory && start < this.logged) {
			await this.writing;
			const length = Math.min(resultLimit, this.logged - start);
			const buffer = Buffer.alloc(length);
			// 另开读句柄：命令结束后写句柄已关闭，仍要能按位置读取日志。
			const file = await open(this.path, "r").catch(() => undefined);
			try {
				const { bytesRead } = (await file?.read(buffer, 0, length, start)) ?? { bytesRead: 0 };
				return { text: plain(buffer.subarray(0, bytesRead), this.mixed), from: start, to: start + bytesRead, skipped: 0 };
			} finally {
				await file?.close();
			}
		}
		const from = Math.max(start, memory);
		const all = Buffer.concat(this.chunks).subarray(from - memory);
		const part = all.subarray(0, resultLimit);
		return { text: plain(part, this.mixed), from, to: from + part.length, skipped: from - start };
	}

	/** @returns {string} 交给模型的输出：过长时保留首尾，中间注明省略量 */
	summary() {
		if (this.total <= resultLimit) return plain(Buffer.concat(this.chunks), this.mixed).replace(/\n+$/, "");
		const tail = this.tail(resultLimit / 2);
		const omitted = this.total - this.head.length - tail.length;
		return `${plain(this.head, this.mixed)}\n…（中间 ${Math.ceil(omitted / 1024)} KiB 已省略）…\n${plain(tail, this.mixed).replace(/\n+$/, "")}`;
	}

	async close() {
		await this.writing;
		await this.handle?.close().catch(() => {});
		this.handle = undefined;
	}
}

const statusNames = {
	running: "运行中",
	exited: "已结束",
	stopped: "已停止",
	"timed-out": "已超时",
	failed: "未能启动",
};

function seconds(ms) {
	return ms < 10000 ? `${(ms / 1000).toFixed(1)} 秒` : `${Math.round(ms / 1000)} 秒`;
}

/**
 * 在 Main 中运行模型的命令：前台等待结束（超时或取消时结束整个进程树），后台登记后返回，由会话删除或退出应用时收尾。
 * @param {object} options 运行依赖
 * @param {string} options.directory 资料目录，命令输出写在其下 command-output/<会话>/
 * @param {(job: object) => void} [options.onChange] 后台命令状态变化，用于刷新右栏与会话里的后台命令行
 * @param {(job: object, tail: string) => void} [options.onTail] 后台命令有新输出，最后几行
 * @param {(runId: string) => boolean} [options.urgent] 这次运行有没有等着送达的插话：有时只等片刻就把命令转到后台
 * @param {(job: object) => void} [options.onFinish] 命令真正结束时（前台与后台都是，后台命令要等它退出），用于审计事件
 * @param {Promise<{file: string, version: string} | undefined>} [options.powershell] 正在找的 PowerShell 7，没找到时用系统自带的 5.1
 * @param {object} [options.environment] 平台与环境变量，测试可替换
 * @returns {object} 运行、查询、停止与收尾操作
 */
export function createShellRunner({
	directory,
	onChange = () => {},
	onFinish = () => {},
	onTail = () => {},
	urgent = () => false,
	powershell,
	environment = {},
}) {
	const platform = environment.platform ?? process.platform;
	const env = environment.env ?? process.env;
	const jobs = new Map();
	const taskkill = win32.join(env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
	// 命令不跨重启存活，上次运行留下的日志已无法读取，启动时整体清理。
	const cleared = rm(join(directory, "command-output"), { recursive: true, force: true }).catch(() => {});
	// 正在等命令的工具调用（运行编号 → 让它交回的函数）。只登记主会话的运行，子代理的等待不受插话影响。
	const waits = new Map();

	/**
	 * 等命令结束。用户插话时提前交回，命令照常运行：插话要等这一步的工具都返回才能送到模型。
	 * @param {object} job 命令
	 * @param {string} [runId] 发起等待的主会话运行，子代理发起的不填
	 * @param {{limit?: number, signal?: AbortSignal}} [options] 最多等多少毫秒；取消信号
	 * @returns {Promise<"ended" | "yielded" | "late">} 命令结束、因插话交回，或到时、取消
	 */
	async function settle(job, runId, { limit, signal } = {}) {
		if (job.status !== "running") return "ended";
		const timers = [];
		let release;
		let stop;
		const early = new Promise((resolve) => {
			release = () => resolve("yielded");
			stop = () => resolve("late");
		});
		if (runId) {
			if (!waits.has(runId)) waits.set(runId, new Set());
			waits.get(runId).add(release);
			// 插话已经排入之后才开始的等待（同一条回复里后面的工具）收不到让出通知，这里补上。
			if (urgent(runId)) timers.push(setTimeout(release, backgroundWait));
		}
		if (limit !== undefined) timers.push(setTimeout(stop, limit));
		signal?.addEventListener("abort", stop, { once: true });
		try {
			return await Promise.race([job.done.then(() => "ended"), early]);
		} finally {
			for (const timer of timers) clearTimeout(timer);
			signal?.removeEventListener("abort", stop);
			waits.get(runId)?.delete(release);
			if (!waits.get(runId)?.size) waits.delete(runId);
		}
	}

	function killTree(job) {
		const { child } = job;
		if (!child?.pid || job.exit) return;
		if (platform === "win32") {
			spawn(taskkill, ["/T", "/F", "/PID", String(child.pid)], { windowsHide: true, stdio: "ignore" }).on(
				"error",
				() => {},
			);
			return;
		}
		for (const [signal, delay] of [
			["SIGTERM", 0],
			["SIGKILL", 2000],
		])
			setTimeout(() => {
				try {
					if (!job.exit || signal === "SIGKILL") process.kill(-child.pid, signal);
				} catch {}
			}, delay).unref();
	}

	function sessionJobs(session) {
		return [...jobs.values()].filter((job) => job.session === session);
	}

	// 主会话的模型放到后台、还没看到结果的命令。子代理的由子代理自己处理。
	const pendingNews = (job) => job.background && job.runId && !job.told;

	// 每个会话只保留最近的若干条已结束命令，连同日志文件一起清理更早的。结果还没交给模型的不清：
	// 跑了很久的后台命令按开始时间排在最前，刚结束就会被清掉。
	function prune(session) {
		const ended = sessionJobs(session).filter((job) => job.status !== "running" && !pendingNews(job));
		for (const job of ended.slice(0, Math.max(0, ended.length - keptLimit))) {
			jobs.delete(job.id);
			void job.output.close().then(() => rm(job.output.path, { force: true }));
		}
	}

	function start({ session, workspace, root, command, background, toolCallId, onOutput, user, runId }, seven) {
		if (
			background &&
			sessionJobs(session).filter((job) => job.background && job.status === "running").length >= backgroundLimit
		)
			throw new Error(`每个会话最多同时运行 ${backgroundLimit} 条后台命令，请先用 command_job 停止不再需要的。`);
		let id;
		do id = randomBytes(4).toString("hex");
		while (jobs.has(id));
		const launch = shellLaunch(root, command, { platform, env, powershell: seven });
		// 只有 PowerShell 另加环境变量：输出可能混有 GBK，写错时也要给提示。
		const native = Boolean(launch.env);
		const job = {
			id,
			session,
			workspaceId: workspace.id,
			root,
			command,
			background,
			toolCallId,
			...(native && { native }),
			...(runId && { runId }),
			status: "running",
			startedAt: Date.now(),
			// 发起的员工（企业要求登录时），随结束回调交回，供审计事件记在发起人名下。
			...(user && { user }),
			output: new Output(join(directory, "command-output", session, `${id}.log`), cleared, native),
		};
		jobs.set(id, job);
		let timer;
		job.onOutput = onOutput;
		const publish = () => {
			timer = undefined;
			const tail = plain(job.output.tail(2048), native).split("\n").slice(-6).join("\n").slice(-600);
			job.onOutput?.(tail);
			if (job.background) onTail(job, tail);
		};
		job.done = new Promise((resolve) => {
			const finish = (status, exitCode, error) => {
				if (job.exit) return;
				clearTimeout(timer);
				job.exit = true;
				job.status = job.stopping ?? status;
				job.exitCode = exitCode;
				job.error = error;
				job.endedAt = Date.now();
				void job.output.close();
				if (job.background) onChange(job);
				try {
					onFinish(job);
				} catch {
					// 审计事件出错不影响命令收尾。
				}
				prune(session);
				resolve(job);
			};
			try {
				job.child = spawn(launch.file, launch.args, {
					cwd: launch.cwd,
					env: { ...commandEnv(env), ...launch.env },
					stdio: ["ignore", "pipe", "pipe"],
					windowsHide: true,
					// POSIX 下单独成组，结束时向整组发信号，连同命令派生的子进程一起结束。
					detached: platform !== "win32",
				});
			} catch (error) {
				finish("failed", undefined, error.message);
				return;
			}
			const receive = (chunk) => {
				job.output.push(chunk);
				timer ??= setTimeout(publish, outputInterval);
			};
			job.child.stdout.on("data", receive);
			job.child.stderr.on("data", receive);
			job.child.on("error", (error) => finish("failed", undefined, error.message));
			job.child.on("close", (code, signal) => finish("exited", code ?? undefined, signal ?? undefined));
			// 命令留下的后台进程会占住输出管道，close 迟迟不来；进程本身退出后稍等片刻收尾。
			job.child.on("exit", (code, signal) =>
				setTimeout(() => finish("exited", code ?? undefined, signal ?? undefined), 300).unref(),
			);
		});
		if (background) onChange(job);
		return job;
	}

	/**
	 * 停止一条命令并等待它结束。
	 * @param {object} job 命令
	 * @param {string} status 结束后的状态：stopped 或 timed-out
	 * @returns {Promise<object>} 命令
	 */
	function halt(job, status) {
		if (job.status !== "running") return job.done;
		job.stopping = status;
		killTree(job);
		return job.done;
	}

	function describe(job) {
		if (job.status === "failed") return `未能启动 · 编号 ${job.id}：${job.error ?? "未知原因"}`;
		const spent = seconds((job.endedAt ?? Date.now()) - job.startedAt);
		if (job.status === "timed-out") return `已超时，已结束进程 · 用时 ${spent} · 编号 ${job.id}`;
		if (job.status === "stopped") return `已停止 · 用时 ${spent} · 编号 ${job.id}`;
		if (job.status === "running") return `运行中 · 已运行 ${spent} · 编号 ${job.id}`;
		return `退出码 ${job.exitCode ?? job.error ?? "未知"} · 用时 ${spent} · 编号 ${job.id}`;
	}

	/** 命令结束后的输出；按 Bash 习惯写错时在末尾附一句 PowerShell 的写法。@param {object} job 命令 @returns {string} 交给模型的文字 */
	function result(job) {
		const output = job.output.summary();
		const hint = job.native && powershellHint(job.command, output);
		return `${output || "（没有输出）"}${hint ? `\n提示：${hint}` : ""}`;
	}

	return {
		/**
		 * 运行一条已获批准的命令。
		 * @param {object} spec 会话（父会话）、工作区、实际根目录、命令、超时（秒）、是否后台、工具调用 ID、实时输出回调，
		 * 主会话的运行编号（子代理发起的不填），以及跑完后会不会自动接着做（follow）
		 * @param {AbortSignal} signal 本轮取消信号；只约束前台命令与后台命令启动后的等待
		 * @returns {Promise<{text: string, isError: boolean}>} 交给模型的结果
		 */
		async run(spec, signal) {
			const seven = await powershell;
			signal?.throwIfAborted();
			const job = start(spec, seven);
			if (spec.background) {
				await Promise.race([job.done, new Promise((resolve) => setTimeout(resolve, backgroundWait).unref())]);
				// 工具调用结束后不再推送实时输出，后续输出由模型或右栏按需读取。
				job.onOutput = undefined;
				const { text, to } = await job.output.read(0);
				if (job.status === "running")
					return {
						text: `已在后台运行 · 编号 ${job.id}\n${text.replace(/\n+$/, "") || "（暂无输出）"}\n用 command_job 等它结束（wait）、读取后续输出（offset=${to}）或停止。${spec.follow ? "没有别的事要做时可以直接结束这一轮，跑完会自动把结果交给你接着做。" : ""}`,
						isError: false,
					};
				job.told = true;
				return { text: `${describe(job)}\n${result(job)}`, isError: job.exitCode !== 0 };
			}
			// 超时跟着进程走，不跟着这次等待：转到后台后到点照样结束，免得连点之类的脚本一直跑下去。
			const timeout = setTimeout(() => void halt(job, "timed-out"), spec.timeout * 1000);
			void job.done.then(() => clearTimeout(timeout));
			const abort = () => void halt(job, "stopped");
			signal?.addEventListener("abort", abort, { once: true });
			let outcome;
			try {
				outcome = await settle(job, spec.runId);
			} finally {
				signal?.removeEventListener("abort", abort);
			}
			if (outcome === "yielded" && job.status === "running") {
				// 已经在运行，不再按「后台最多 8 条」拦，也不重新审批。
				job.background = true;
				job.onOutput = undefined;
				onChange(job);
				const { text, to } = await job.output.read(0);
				const left = Math.max(1, Math.round((job.startedAt + spec.timeout * 1000 - Date.now()) / 1000));
				return {
					text: `用户插话，命令已转到后台继续运行，没有中断 · 编号 ${job.id} · 最多再运行 ${left} 秒\n${text.replace(/\n+$/, "") || "（暂无输出）"}\n先看用户说了什么，再决定用 command_job 等它结束（wait）、读取后续输出（offset=${to}）或停止（stop）。`,
					isError: false,
				};
			}
			await job.done;
			job.told = true;
			const more =
				job.output.total > resultLimit
					? `\n（完整输出共 ${Math.ceil(job.output.total / 1024)} KiB，可用 command_job 按 offset 读取编号 ${job.id}。）`
					: "";
			return {
				text: `${describe(job)}\n${result(job)}${more}`,
				isError: job.status !== "exited" || job.exitCode !== 0,
			};
		},

		/**
		 * 查看、等待、读取或停止本会话的命令。
		 * @param {string} session 父会话
		 * @param {{action: string, id?: string, offset?: number, timeout?: number, runId?: string}} control 动作；
		 * timeout 为 wait 最多等多少秒，runId 为发起的主会话运行（插话时提前交回），子代理发起的不填
		 * @param {AbortSignal} [signal] 取消信号，只结束等待，不停止命令
		 * @returns {Promise<string>} 交给模型的结果
		 */
		async control(session, { action, id, offset = 0, timeout = commandTimeouts.wait, runId }, signal) {
			if (action === "list") {
				const own = sessionJobs(session);
				if (!own.length) return "本会话没有命令记录。";
				return own
					.map(
						(job) =>
							`${job.id} · ${job.background ? "后台" : "前台"} · ${statusNames[job.status]} · ${job.command.replace(/\s+/g, " ").slice(0, 120)}`,
					)
					.join("\n");
			}
			const job = jobs.get(id);
			if (!job || job.session !== session) throw new Error("本会话没有这个编号的命令，可用 command_job list 查看。");
			if (action === "stop") {
				if (job.status !== "running") return `编号 ${job.id} 已经结束：${describe(job)}`;
				job.told = true;
				await halt(job, "stopped");
				return `已停止编号 ${job.id}。`;
			}
			if (action !== "read" && action !== "wait") throw new Error("无效的动作。");
			const outcome = action === "wait" ? await settle(job, runId, { limit: timeout * 1000, signal }) : undefined;
			signal?.throwIfAborted();
			if (job.status !== "running") job.told = true;
			const { text, from, to, skipped } = await job.output.read(offset);
			const lines = [`${describe(job)} · 输出第 ${from}–${to} 字节，共 ${job.output.total} 字节`];
			if (outcome === "yielded") lines.unshift("用户插话，先不等了，命令还在运行。先看用户说了什么。");
			if (outcome === "late") lines.unshift(`等了 ${timeout} 秒还没结束，命令还在运行。`);
			if (skipped) lines.push(`（前 ${skipped} 字节已从缓冲中丢弃。）`);
			lines.push(text || "（暂无新输出）");
			if (to < job.output.total) lines.push(`（还有输出，继续读取请设置 offset 为 ${to}。）`);
			return lines.join("\n");
		},

		/**
		 * 右栏「后台任务」与会话输入框上方的后台命令行。
		 * @param {string} [session] 只要这个会话里正在运行的，缺省为全部
		 * @returns {object[]} 命令、状态、开始时间与最近一行输出
		 */
		rows(session) {
			return [...jobs.values()]
				.filter((job) => job.background && (!session || (job.session === session && job.status === "running")))
				.map((job) => ({
					id: job.id,
					kind: "shell",
					session: job.session,
					workspaceId: job.workspaceId,
					input: job.command.replace(/\s+/g, " ").slice(0, 240),
					result: plain(job.output.tail(1024), job.native).trim().split("\n").at(-1)?.slice(0, 240) ?? "",
					// 与自动化、子代理的状态同名，右栏按它显示文字。
					status:
						job.status === "exited"
							? job.exitCode === 0
								? "succeeded"
								: "failed"
							: job.status === "timed-out"
								? "timed_out"
								: job.status,
					at: job.startedAt,
				}));
		},

		/** @returns {number} 运行中的后台命令数，计入关闭确认 */
		running() {
			return [...jobs.values()].filter((job) => job.background && job.status === "running").length;
		},

		/**
		 * 从右栏停止一条后台命令。
		 * @param {string} session 所属会话
		 * @param {string} id 命令编号
		 * @returns {Promise<void>}
		 */
		async stop(session, id) {
			const job = jobs.get(id);
			if (!job || job.session !== session) throw new Error("命令已不存在，请刷新。");
			job.told = true;
			await halt(job, "stopped");
		},

		/** 让这次运行里正在等命令的工具先交回，命令转到后台继续。@param {string} runId 主会话的运行编号 @returns {void} */
		yield(runId) {
			for (const release of [...(waits.get(runId) ?? [])]) release();
		},

		/**
		 * 会话里已经结束、模型还不知道结果的后台命令。只看不标记，交给模型后再调 tell，提交失败时下次还能带上。
		 * @param {string} session 会话 ID
		 * @returns {{id: string, command: string, text: string}[]} 编号、命令与结果摘要（含最后几行输出）
		 */
		news(session) {
			return sessionJobs(session)
				.filter((job) => pendingNews(job) && job.status !== "running")
				.map((job) => ({
					id: job.id,
					command: job.command,
					text: `${describe(job)}\n${plain(job.output.tail(3000)).trim() || "（没有输出）"}`,
				}));
		},

		/** 这些结果已经随消息交给模型，不再给出。@param {string[]} ids 命令编号 @returns {void} */
		tell(ids) {
			for (const id of ids) if (jobs.has(id)) jobs.get(id).told = true;
		},

		/**
		 * 带着这些结果的那一轮没成功或被移除，模型其实不知道：下一条消息再带上，但不为它们自动开一轮（失败时会反复重来）。
		 * @param {string[]} ids 命令编号
		 * @returns {void}
		 */
		recall(ids) {
			for (const id of ids) if (jobs.has(id)) Object.assign(jobs.get(id), { told: false, quiet: true });
		},

		/** 会话里有没有值得自动接着做的结果：命令已经结束、模型还不知道，用户也没停下过。@param {string} session 会话 ID @returns {boolean} 有时为 true */
		hasNews: (session) => sessionJobs(session).some((job) => pendingNews(job) && !job.quiet && job.status !== "running"),

		/** 用户停止了这一轮：它留下的后台命令跑完后不再自动接着做，结果随下一条消息带上。@param {string} session 会话 ID @returns {void} */
		dismiss(session) {
			for (const job of sessionJobs(session)) job.quiet = true;
		},

		/** 这个目录里还有没有命令在跑，不论是哪个会话启动的。@param {string} root 工作区目录 @returns {boolean} 是否有 */
		runningIn: (root) => [...jobs.values()].some((job) => job.status === "running" && samePath(job.root, root)),

		/** 停下这个目录里的全部命令，等它们退出。@param {string} root 工作区目录 @returns {Promise<void>} 都已退出 */
		async stopIn(root) {
			await Promise.all([...jobs.values()].filter((job) => samePath(job.root, root)).map((job) => halt(job, "stopped")));
		},

		/**
		 * 删除会话时结束它的全部命令并删除输出文件。
		 * @param {string} session 会话 ID
		 * @returns {Promise<void>}
		 */
		async stopSession(session) {
			const own = sessionJobs(session);
			await Promise.all(own.map((job) => halt(job, "stopped")));
			for (const job of own) jobs.delete(job.id);
			await rm(join(directory, "command-output", session), { recursive: true, force: true }).catch(() => {});
		},

		/**
		 * 退出应用时同步结束全部运行中的命令，返回前进程树已结束。
		 * Windows 上 libuv 把子进程放进随主进程关闭的作业对象：主进程一退出，命令外壳与异步启动的 taskkill 都被结束，
		 * 外壳派生的进程（如开发服务器）却会留下，所以要在退出前同步结束整棵进程树。
		 */
		closeAll() {
			const live = [...jobs.values()].filter((job) => job.status === "running" && job.child?.pid && !job.exit);
			for (const job of live) job.stopping = "stopped";
			if (!live.length) return;
			if (platform === "win32") {
				const targets = live.flatMap(({ child }) => ["/PID", String(child.pid)]);
				spawnSync(taskkill, ["/T", "/F", ...targets], { windowsHide: true, stdio: "ignore", timeout: 5000 });
				return;
			}
			const signal = (name) => {
				for (const { child } of live)
					try {
						process.kill(-child.pid, name);
					} catch {}
			};
			const running = () =>
				live.some(({ child }) => {
					try {
						process.kill(-child.pid, 0);
						return true;
					} catch {
						return false;
					}
				});
			// 先让命令自行收尾，半秒后仍在运行的进程组直接结束；主线程上用 Atomics.wait 同步等待。
			signal("SIGTERM");
			const pause = new Int32Array(new SharedArrayBuffer(4));
			for (let waited = 0; waited < 500 && running(); waited += 50) Atomics.wait(pause, 0, 0, 50);
			signal("SIGKILL");
		},
	};
}
