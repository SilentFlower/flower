import { execFile } from "node:child_process";
import { lstat, readdir, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import {
	checkRoot,
	panelTextLimit,
	previewWorkspaceFile,
	readWorkspaceBounded,
	samePath,
	unopened,
	workspaceDirectory,
} from "./workspace.mjs";

const execute = promisify(execFile);
const limit = 400;
const labels = { M: "修改", A: "新增", D: "删除", T: "类型变化", U: "冲突", "?": "未跟踪" };
// 仓库发现的上限：最多列出的仓库数，与工作区不在仓库中时向下遍历的层数、目录数。
const repositoryLimit = 20;
const walkDepth = 3;
const walkDirectories = 2000;
const gitStateLocks = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer"];
// 联网操作只允许这几种传输协议；本地路径、file 与 ext 等会在本机运行对方仓库的程序。
const networkProtocols = "https:http:ssh:git";
const networkTimeout = 300000;
// 拉取、推送与切换分支时额外关闭：递归子模块、后台整理仓库、推送签名与自动储藏，都可能运行仓库之外的程序或改动用户数据。
const syncOverrides = [
	"-c",
	"submodule.recurse=false",
	"-c",
	"gc.auto=0",
	"-c",
	"maintenance.auto=false",
	"-c",
	"push.gpgSign=false",
	"-c",
	"merge.autoStash=false",
];
// 仓库级配置中会让 Git 联网或快进时运行程序的项。Agent 能写 .git/config，这些项只认用户级和系统级配置。
// gpg.*program：仓库配置 merge.verifySignatures 时，快进会调用它校验上游提交的签名。
const programKeys =
	"^(core\\.(sshcommand|gitproxy|askpass|alternaterefscommand)|credential\\..*helper|remote\\..*\\.(uploadpack|receivepack)|gpg\\.(.*\\.)?program)$";
const branchLimit = 2000;

/**
 * 准备在工作区或其中一个仓库目录下运行 Git。
 * @param workspace 工作区身份 @param signal 取消信号
 * @param repo 工作区内的相对目录，"" 为工作区自身；经 workspaceDirectory 拒绝越界、链接与非目录
 * @param options network 为真时允许 https、http、ssh、git 协议，超时放宽到 5 分钟
 */
async function repository(workspace, signal, repo = "", { network = false, filters = true } = {}) {
	const protocols = network ? networkProtocols : "";
	if (typeof repo !== "string" || repo.length > 1024) throw new Error("无效的仓库位置。");
	const root = repo ? await workspaceDirectory(workspace, repo) : await checkRoot(workspace);
	const share = process.platform === "win32" && /^\\\\(?:wsl\$|wsl\.localhost)\\([^\\]+)(.*)$/i.exec(root);
	const path = share ? share[2].replaceAll("\\", "/") || "/" : root;
	const executable = share ? join(process.env.SystemRoot, "System32", "wsl.exe") : "git";
	const prefix = share
		? [
				"--distribution",
				share[1],
				"--exec",
				"/usr/bin/env",
				"LC_ALL=C",
				"GIT_TERMINAL_PROMPT=0",
				`GIT_ALLOW_PROTOCOL=${protocols}`,
				"/usr/bin/git",
			]
		: [];
	const args = [
		"--no-pager",
		"--no-optional-locks",
		"--no-replace-objects",
		"--literal-pathspecs",
		"-C",
		path,
		"-c",
		"core.fsmonitor=false",
		"-c",
		"core.hooksPath=/dev/null",
		"-c",
		"color.ui=false",
		"-c",
		"core.quotepath=false",
	];
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
	const filterOverrides = [];
	/**
	 * 运行一条 Git 命令。失败时抛出的错误带 output（stderr）、stdout 与 timedOut，供联网操作分类。
	 * cancellable 为假时不接取消信号：快进等本机改写一旦开始就让它完成，避免 Windows 上强制结束后留下锁文件。
	 */
	async function run(command, { optional = false, write = false, cancellable = true } = {}) {
		if (cancellable) signal?.throwIfAborted();
		try {
			const overrides = command[0] === "config" ? [] : filterOverrides;
			const result = await execute(executable, [...prefix, ...args, ...overrides, ...command], {
				env: { ...env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: protocols },
				signal: cancellable ? signal : undefined,
				windowsHide: true,
				timeout: network ? networkTimeout : 12000,
				maxBuffer: 3 * 1024 * 1024,
			});
			return result.stdout;
		} catch (error) {
			if (cancellable) signal?.throwIfAborted();
			const fail = (text) =>
				Object.assign(new Error(text), {
					output: error.stderr ?? "",
					stdout: error.stdout ?? "",
					timedOut: Boolean(error.killed),
				});
			if (error.code === "ENOENT") throw fail("找不到 Git，请安装 Git 后刷新。");
			if (error.stderr?.includes("not a git repository")) {
				if (write) throw fail("当前工作区的 Git 仓库已变化，请刷新后重试。");
				return null;
			}
			if (error.code === 1 && (optional || command[0] === "config") && !error.stderr) return "";
			if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw fail("变更内容过大，请在 Git 客户端查看。");
			if (write) {
				if (/Author identity unknown|unable to auto-detect email address/.test(error.stderr ?? ""))
					throw fail("请先为这个仓库配置 Git 提交姓名和邮箱。");
				if (command[0] === "update-ref") throw fail("Git 分支已变化或暂时被锁定，请刷新后重试。");
				throw fail("Git 操作失败，请刷新并检查仓库状态和写入权限。");
			}
			throw fail("Git 读取失败，请检查该目录的 Git 安装、仓库状态和访问权限。");
		}
	}
	// 暂存也会读取仓库配置的外部过滤器。工作台操作只处理本机文件，避免隐式运行仓库脚本。
	// 只列文件名的命令不读文件内容、不会调用过滤器，可以省去这次读取（WSL 工作区每条 Git 命令都要启动一次 wsl.exe）。
	const configured = filters
		? await run(["config", "--null", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|smudge|process|required)$"])
		: "";
	for (const key of new Set((configured || "").split("\0").filter(Boolean)))
		filterOverrides.push("-c", `${key}=${key.endsWith(".required") ? "false" : ""}`);
	return {
		run,
		repo,
		root,
		localPath: (output) => (share ? `\\\\wsl.localhost\\${share[1]}${output.replaceAll("/", "\\")}` : output),
	};
}

/** 列出工作区内已跟踪与未被忽略的文件，供回复中的文件名查找使用。
 * @param workspace 工作区身份 @param signal 取消读取信号 @returns 以 / 分隔的相对路径，不在 Git 仓库中时为 null
 */
export async function trackedFiles(workspace, signal) {
	if (await unopened(workspace)) return null;
	const { run } = await repository(workspace, signal, "", { filters: false });
	const output = await run(["ls-files", "--cached", "--others", "--exclude-standard", "-z"]);
	return output === null ? null : output.split("\0").filter(Boolean);
}

/** 查看当前已授权目录（或其中一个仓库）的工作区和暂存区变更。
 * @param workspace 工作区身份 @param signal 取消读取信号 @param repo 工作区内的仓库目录，"" 为工作区自身
 * @returns 分支、上游与领先落后数，以及按来源分开的文件
 */
export async function gitChanges(workspace, signal, repo = "") {
	if (await unopened(workspace)) return { repository: false };
	const target = await repository(workspace, signal, repo);
	const prefix = await gitScope(target, workspace, Boolean(repo));
	if (prefix === undefined) return { repository: false };
	const result = await changes(target.run, prefix);
	await checkRoot(workspace);
	return result;
}

async function changes(run, prefix) {
	const output = await run([
		"status",
		"--porcelain=v1",
		"--branch",
		"-z",
		"--no-renames",
		"--ignore-submodules=all",
		"--untracked-files=all",
		"--",
		".",
	]);
	const [header, ...records] = (output ?? "").split("\0");
	const entries = [];
	let total = 0;
	for (const line of records) {
		if (line.length < 4 || !line.slice(3).startsWith(prefix)) continue;
		const path = line.slice(3 + prefix.length);
		// 以 / 结尾的未跟踪项是工作区里另一个仓库，在「子模块与其他仓库」中单独列出。
		if (path.endsWith("/")) continue;
		const conflict = /^(DD|AU|UD|UA|DU|AA|UU)/.test(line);
		for (const [code, group] of conflict
			? [["U", "working"]]
			: [
					[line[0], "staged"],
					[line[1], "working"],
				]) {
			if (code === " " || (code === "?" && group === "staged")) continue;
			if (++total <= limit) entries.push({ path, group, code, label: labels[code] ?? "变更" });
		}
	}
	// 头部形如「## main...origin/main [ahead 2, behind 1]」；领先落后相对于上次拉取的上游，不联网。
	const head = header.replace(/^## (?:No commits yet on |Initial commit on )?/, "");
	const [branch, tracking = ""] = head.split("...");
	return {
		repository: true,
		branch: branch.split(" [")[0],
		upstream: tracking.split(" ")[0] || null,
		ahead: Number(/ahead (\d+)/.exec(tracking)?.[1] ?? 0),
		behind: Number(/behind (\d+)/.exec(tracking)?.[1] ?? 0),
		entries,
		total,
	};
}

async function gitScope(repository, workspace, required = true) {
	const { run, localPath, repo, root: chosen } = repository;
	const scope = await run(["rev-parse", "--show-prefix"]);
	if (scope === null && !required) return undefined;
	const top = await run(["rev-parse", "--show-toplevel"]);
	if (scope === null || top === null)
		throw new Error(repo ? "这个目录不是独立的 Git 仓库。" : "当前工作区没有 Git 仓库。");
	const prefix = scope.replace(/\r?\n$/, "");
	const topPath = localPath(top.replace(/\r?\n$/, ""));
	if (repo) {
		// 子仓库必须就是所选目录本身，不能借父仓库的子目录去操作父仓库。
		const [found, selected] = await Promise.all([stat(topPath), stat(chosen)]);
		if (prefix || found.dev !== selected.dev || found.ino !== selected.ino)
			throw new Error("这个目录不是独立的 Git 仓库。");
		await checkRoot(workspace);
		return "";
	}
	// Git 配置或 .git 指针能指定另一个工作树。Git 找到的范围必须与用户所选目录身份一致。
	const root = resolve(topPath, prefix);
	await checkRoot(workspace);
	// 直接对话按路径认，checkRoot 比不出换了位置，直接比字面。
	const own = workspace.direct
		? samePath(root, workspace.root)
		: await checkRoot({ ...workspace, root }).then(
				() => true,
				() => false,
			);
	if (!own) throw new Error("Git 工作树与已授权的工作区不一致。");
	return prefix;
}

/** 列出工作区相关的仓库：工作区所在的仓库、它的子模块与工作区里的其他仓库；工作区不在仓库中时向下有界查找。
 * @param workspace 工作区身份 @param signal 取消读取信号
 * @returns 仓库清单（相对工作区的目录、类型、分支、领先落后、变更数、子模块是否有新提交）与是否截断
 */
export async function gitRepositories(workspace, signal) {
	if (await unopened(workspace)) return { repositories: [], truncated: false };
	const own = await repository(workspace, signal);
	const prefix = await gitScope(own, workspace, false);
	const found = [];
	let truncated = false;
	const add = (entry) => {
		if (found.length >= repositoryLimit) truncated = true;
		else found.push(entry);
	};
	// 已初始化的子模块与独立仓库目录下都有 .git（目录或指针文件）；经 workspaceDirectory 拒绝链接与越界。
	const hasGit = async (path) => {
		try {
			await lstat(join(await workspaceDirectory(workspace, path), ".git"));
			return true;
		} catch {
			return false;
		}
	};
	const summaries = [];
	if (prefix !== undefined) {
		summaries.push({ path: "", kind: "workspace", summary: await changes(own.run, prefix) });
		// ls-files 的路径相对当前目录；模式 160000 的条目是子模块。
		const staged = (await own.run(["ls-files", "--stage", "-z", "--", "."])) ?? "";
		const modules = new Set();
		for (const record of staged.split("\0")) {
			if (!record.startsWith("160000 ")) continue;
			const path = record.slice(record.indexOf("\t") + 1);
			if (await hasGit(path)) {
				modules.add(path);
				add({ path, kind: "submodule" });
			}
		}
		// porcelain v2 的子模块状态「S<C><M><U>」：C 表示子模块指向的提交与父仓库记录不同。
		const detail = (await own.run(["status", "--porcelain=v2", "-z", "--ignore-submodules=none", "--", "."])) ?? "";
		const moved = new Set();
		for (const record of detail.split("\0")) {
			const fields = record.split(" ");
			if (fields[0] !== "1" || fields[2]?.[1] !== "C") continue;
			const path = fields.slice(8).join(" ");
			if (path.startsWith(prefix)) moved.add(path.slice(prefix.length));
		}
		for (const entry of found) entry.moved = moved.has(entry.path);
		// 未登记为子模块的仓库在父仓库中显示为一个以 / 结尾的未跟踪目录；normal 模式会把它并进上级目录，须用 all。
		const status =
			(await own.run(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=all", "--", "."])) ??
			"";
		for (const line of status.split("\0")) {
			if (!line.startsWith("?? ") || !line.endsWith("/") || !line.slice(3).startsWith(prefix)) continue;
			const path = line.slice(3 + prefix.length, -1);
			if (!modules.has(path) && (await hasGit(path))) add({ path, kind: "nested" });
		}
	} else {
		// 工作区本身不在仓库中：逐层查找，跳过隐藏目录、node_modules 与链接，遇到仓库不再深入。
		const root = await workspaceDirectory(workspace, ".");
		let level = [""];
		let visited = 0;
		for (let depth = 1; depth <= walkDepth && level.length && !truncated; depth++) {
			const next = [];
			for (const parent of level) {
				signal?.throwIfAborted();
				const items = await readdir(join(root, ...parent.split("/").filter(Boolean)), { withFileTypes: true }).catch(
					() => [],
				);
				for (const item of items.sort((a, b) => a.name.localeCompare(b.name))) {
					if (!item.isDirectory() || item.name.startsWith(".") || item.name === "node_modules") continue;
					if (++visited > walkDirectories) {
						truncated = true;
						break;
					}
					const path = parent ? `${parent}/${item.name}` : item.name;
					if (await hasGit(path)) add({ path, kind: "nested" });
					else next.push(path);
				}
			}
			level = next;
		}
	}
	for (const entry of found) {
		try {
			const target = await repository(workspace, signal, entry.path);
			await gitScope(target, workspace);
			summaries.push({ ...entry, summary: await changes(target.run, "") });
		} catch (error) {
			signal?.throwIfAborted();
			// 读不了的目录（如 .git 损坏）不列出，不影响其他仓库。
			if (error?.message === "工作区位置已变化，请重新选择") throw error;
		}
	}
	await checkRoot(workspace);
	return {
		repositories: summaries.map(({ path, kind, moved = false, summary }) => ({
			path,
			kind,
			name: path || workspace.name,
			branch: summary.branch,
			upstream: summary.upstream,
			ahead: summary.ahead,
			behind: summary.behind,
			changes: summary.total,
			moved,
		})),
		truncated,
	};
}

/** 读取当前变更列表中某一文件在指定区域的改动前后全文，供差异编辑器对照。
 * @param workspace 工作区身份 @param path 相对仓库目录的文件名 @param group 暂存区或工作区
 * @param signal 取消信号 @param repo 工作区内的仓库目录，"" 为工作区自身
 * @returns { original, modified, path }；未跟踪的非文本文件为 { preview }；超过 1 MiB 为 { tooLarge }；二进制为 { binary }
 */
export async function gitDifference(workspace, path, group, signal, repo = "") {
	const target = await repository(workspace, signal, repo);
	const prefix = await gitScope(target, workspace);
	const state = await changes(target.run, prefix);
	const entry = state.entries.find((item) => item.path === path && item.group === group);
	if (!entry) throw new Error("这项变更已更新，请返回列表刷新。");
	const relative = [repo, path].filter(Boolean).join("/");
	if (entry.code === "?") {
		const preview = await previewWorkspaceFile(workspace, relative, signal, { textBytes: panelTextLimit });
		if (preview.kind !== "text" && preview.kind !== "markdown") return { preview };
		if (preview.truncated) return { tooLarge: true };
		return { original: "", modified: preview.text, path };
	}
	const { run } = target;
	// 按对象哈希读取，路径不存在（新增或删除）时为空；ls-tree 与 ls-files 的路径都相对当前目录。
	const blob = async (listing) => {
		const record = ((await run(listing)) ?? "").split("\0")[0];
		const hash = /^\d+ (?:blob )?([0-9a-f]{40,64})/.exec(record)?.[1];
		if (!hash) return "";
		if (Number(await run(["cat-file", "-s", hash])) > panelTextLimit) return null;
		return run(["cat-file", "blob", hash]);
	};
	const head = await run(["rev-parse", "--verify", "--quiet", "HEAD"], { optional: true });
	const index = () => blob(["ls-files", "--stage", "-z", "--", path]);
	let original;
	let modified;
	if (group === "staged") {
		original = head?.trim() ? await blob(["ls-tree", "-z", "HEAD", "--", path]) : "";
		modified = await index();
	} else {
		original = await index();
		if (entry.code === "D") modified = "";
		else {
			const bytes = await readWorkspaceBounded(workspace, relative, panelTextLimit, signal);
			modified = bytes === null ? null : bytes.toString("utf8");
		}
	}
	await checkRoot(workspace);
	if (original === null || modified === null) return { tooLarge: true };
	if (original.includes("\0") || modified.includes("\0")) return { binary: true };
	return { original, modified, path };
}

/** 暂存或取消暂存当前授权工作区（或其中一个仓库）中明确选中的单个文件。
 * @param workspace 工作区身份 @param path 相对文件名 @param action stage 或 unstage @param signal 会话变更取消信号
 * @param repo 工作区内的仓库目录，"" 为工作区自身
 * @returns 操作后的工作区变更
 */
export async function updateGitStage(workspace, path, action, signal, repo = "") {
	if (typeof path !== "string" || !path || path.endsWith("/") || !["stage", "unstage"].includes(action))
		throw new Error("无效的 Git 文件操作。");
	const target = await repository(workspace, signal, repo);
	const { run } = target;
	const prefix = await gitScope(target, workspace);
	const status = await changes(run, prefix);
	const group = action === "stage" ? "working" : "staged";
	const entry = status.entries?.find((item) => item.path === path && item.group === group);
	if (!entry) throw new Error("这项变更已更新，请返回列表刷新。");
	if (action === "stage") {
		if (entry.code !== "D") {
			const [, , filter] = ((await run(["check-attr", "-z", "filter", "--", path])) ?? "").split("\0");
			if (filter && !["unspecified", "unset", "set"].includes(filter)) {
				const required = await run(["config", "--type=bool", "--get", `filter.${filter}.required`], { optional: true });
				// LFS 等必要过滤器负责生成仓库格式。跳过会把原始文件误写入 Git 对象。
				if (required?.trim() === "true") throw new Error("此文件需要仓库的 Git 过滤器，请在 Git 客户端暂存。");
			}
		}
		await checkRoot(workspace);
		// update-index 按文件更新。旧文件路径刚被换成目录时，不能把整个目录一起暂存。
		await run(["update-index", "--add", "--remove", "--", path], { write: true });
	} else {
		const head = await run(["rev-parse", "--verify", "--quiet", "HEAD"], { optional: true });
		const command = head
			? ["restore", "--staged", "--no-recurse-submodules", "--", path]
			: ["update-index", "--force-remove", "--", path];
		await checkRoot(workspace);
		await run(command, { write: true });
	}
	const result = await changes(run, prefix);
	await checkRoot(workspace);
	return result;
}

/** 仓库是否停在合并、变基、拣选或还原的中途。@param gitDirectory 本机可访问的 Git 目录 @returns 对应的状态文件名，没有时为 undefined */
async function pendingOperation(gitDirectory) {
	const found = await Promise.all(
		gitStateLocks.map((name) =>
			lstat(join(gitDirectory, name)).then(
				() => name,
				(error) => {
					if (error.code !== "ENOENT") throw new Error("无法核对当前仓库的 Git 操作状态。");
				},
			),
		),
	);
	return found.find(Boolean);
}

async function commitSnapshot(repository, workspace, signal) {
	const { run, localPath } = repository;
	const prefix = await gitScope(repository, workspace);
	const gitDirectory = (await run(["rev-parse", "--absolute-git-dir"])).replace(/\r?\n$/, "");
	const interrupted = await pendingOperation(localPath(gitDirectory));
	signal?.throwIfAborted();
	if (interrupted) throw new Error("仓库正在合并、变基或应用提交，请先完成当前 Git 操作。");
	const ref = (await run(["symbolic-ref", "--quiet", "HEAD"], { optional: true })).trim();
	if (!ref.startsWith("refs/heads/")) throw new Error("请切换到一个本地分支后再提交。");
	const head = (await run(["rev-parse", "--verify", "--quiet", ref], { optional: true })).trim();
	const tree = (await run(["write-tree"], { write: true })).trim();
	// 比较整棵暂存树，避免当前目录的 Git 状态隐藏仓库内其他目录的暂存文件。
	const diff = head
		? [
				"diff-tree",
				"--no-commit-id",
				"--name-only",
				"--no-renames",
				"--no-relative",
				"--ignore-submodules=none",
				"-r",
				"-z",
				head,
				tree,
			]
		: ["ls-tree", "--full-tree", "--name-only", "-r", "-z", tree];
	const paths = (await run(diff)).split("\0").filter(Boolean);
	if (!paths.length) throw new Error("暂存区没有可以提交的变更。");
	if (paths.some((path) => !path.startsWith(prefix)))
		throw new Error("暂存区含工作区之外的文件。请在仓库根目录检查后提交。");
	return {
		branch: ref.slice("refs/heads/".length),
		paths: paths.slice(0, limit).map((path) => path.slice(prefix.length)),
		total: paths.length,
		head,
		tree,
		ref,
	};
}

/** 取得确认框所使用的分支与完整暂存树快照。
 * @param workspace 工作区身份 @param signal 会话变更取消信号 @param repo 工作区内的仓库目录，"" 为工作区自身
 * @returns 已校验的提交计划
 */
export async function gitCommitPreview(workspace, signal, repo = "") {
	const preview = await commitSnapshot(await repository(workspace, signal, repo), workspace, signal);
	await checkRoot(workspace);
	return preview;
}

/** 仅提交用户已确认的暂存树，用引用的旧值检测其他 Git 操作造成的并发变更。
 * @param workspace 工作区身份 @param message 用户填写的提交说明 @param expected Host 持有的已确认计划
 * @param signal 会话变更取消信号 @param repo 工作区内的仓库目录，"" 为工作区自身 @returns 新提交哈希和对应分支
 */
export async function commitGitChanges(workspace, message, expected, signal, repo = "") {
	if (typeof message !== "string" || !message.trim() || message.length > 4000 || message.includes("\0"))
		throw new Error("请输入 1 至 4000 字的提交说明。");
	const target = await repository(workspace, signal, repo);
	const { run } = target;
	const { branch, ref, head, tree } = await commitSnapshot(target, workspace, signal);
	if (ref !== expected?.ref || head !== expected.head || tree !== expected.tree)
		throw new Error("暂存区或分支在确认期间发生变化，请刷新后重试。");
	await checkRoot(workspace);
	// 直接使用已校验的树创建对象，提交严格对应确认的内容，即使其他 Git 程序随后更新了暂存区。
	const text = message.trim();
	const commit = (
		await run(["commit-tree", tree, ...(head ? ["-p", head] : []), "--no-gpg-sign", "-m", text], { write: true })
	).trim();
	if ((await run(["symbolic-ref", "--quiet", "HEAD"], { optional: true })).trim() !== ref)
		throw new Error("当前 Git 分支已变化，请刷新后重试。");
	await checkRoot(workspace);
	await run(
		["update-ref", "-m", `commit (Flower Desktop): ${text.split("\n", 1)[0].slice(0, 160)}`, ref, commit, head],
		{
			write: true,
		},
	);
	return { commit, branch };
}

const failureTexts = {
	auth: "远程拒绝了登录。请先在终端里执行一次 git fetch 完成登录，Git 页会沿用保存的凭据。",
	missing: "远程找不到这个仓库，或你没有访问权限。",
	network: "连不上远程。请检查网络；Git 使用自己的代理设置（http.proxy）。",
	protocol: "Git 页只能连接 https、http、ssh 或 git 地址的远程，请在终端里操作。",
	diverged: "本地和远程各有新提交，无法直接快进。请在终端里合并或变基。",
	dirty: "未提交的改动会被覆盖。请先提交，或在终端里储藏后再拉取。",
	behind: "远程有你本地没有的提交，请先拉取。",
	timeout: "Git 5 分钟没有完成。若需要输入口令或确认主机指纹，请在终端里执行一次。",
	cancelled: "已取消。",
};
// 按 LC_ALL=C 下的英文输出分类；登录失败常伴随「Could not read from remote repository」，须排在连接失败之前。
const failurePatterns = [
	[
		"auth",
		/Authentication failed|could not read (?:Username|Password)|terminal prompts disabled|Permission denied \(publickey|Host key verification failed|returned error: 40[13]|HTTP Basic: Access denied/i,
	],
	["protocol", /transport '[^']*' not allowed/i],
	["missing", /Repository not found|repository '[^']*' not found|does not appear to be a git repository|not exported/i],
	[
		"network",
		/Could not resolve host|Failed to connect|Connection refused|Connection timed out|Connection reset|unable to connect|unable to access|Could not read from remote repository/i,
	],
	["diverged", /Not possible to fast-forward|diverging/i],
	["dirty", /would be overwritten/i],
];

/** 去掉文字中 URL 里的账号和密码。@param {string} text 原文 @returns {string} 如 https://github.com/a.git */
export function redact(text) {
	return String(text ?? "").replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, "$1");
}

/**
 * 把联网 Git 命令的失败转成界面可读的结果。不是 Git 命令本身的错误（如工作区已变化）原样抛出。
 * @param error run() 抛出的错误 @param signal 本次操作的取消信号
 * @returns {{ ok: false, reason: string, message: string, output: string }} 原因、中文提示与最后 20 行 Git 输出（已去掉账号密码）
 */
export function remoteFailure(error, signal) {
	if (signal?.aborted || error?.name === "AbortError")
		return { ok: false, reason: "cancelled", message: failureTexts.cancelled, output: "" };
	if (!error || !("output" in error)) throw error;
	const output = redact(error.output).trim().split(/\r?\n/).slice(-20).join("\n");
	const reason = error.timedOut ? "timeout" : failurePatterns.find(([, pattern]) => pattern.test(error.output))?.[0];
	return { ok: false, reason: reason ?? "failed", message: failureTexts[reason] ?? error.message, output };
}

/** 远程地址是否指向本机目录：file:// 或不带协议、也不是 [user@]host:path 形式的路径。 */
function localAddress(url) {
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return /^file:/i.test(url);
	const colon = url.indexOf(":");
	const slash = url.search(/[\\/]/);
	return colon < 0 || (slash >= 0 && slash < colon) || /^[A-Za-z]:[\\/]/.test(url);
}

async function gitPaths({ run, localPath, root }) {
	const [top, gitDirectory, common] = (
		(await run(["rev-parse", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"])) ?? ""
	)
		.split(/\r?\n/)
		.map((line) => line.trim());
	// --git-common-dir 可能相对当前目录。
	const absolute = (path) => (/^(?:\/|[A-Za-z]:[\\/])/.test(path) ? localPath(path) : join(root, path));
	return { top: localPath(top), gitDirectory: localPath(gitDirectory), common: absolute(common) };
}

/** 工作区或某个提交的根 .gitattributes 是否交给 LFS 过滤器；revision 为 "" 时查暂存区，并查仓库是否已有 LFS 对象目录。 */
async function usesLfs(run, paths, revision = "") {
	if (
		!revision &&
		(await lstat(join(paths.common, "lfs")).then(
			() => true,
			() => false,
		))
	)
		return true;
	const hash = (
		(await run(["rev-parse", "--verify", "--quiet", `${revision}:.gitattributes`], { optional: true })) ?? ""
	).trim();
	return Boolean(hash) && /filter=lfs/.test((await run(["cat-file", "blob", hash])) ?? "");
}

/** 推送前钩子的位置（相对仓库根），没有时为 null。husky 9 的 .husky/_ 下全是转发脚本，用户写的检查在 .husky/pre-push。 */
async function pushHook(target, paths) {
	let directory = join(paths.common, "hooks");
	const lines = ((await target.run(["config", "--show-scope", "--get-all", "core.hooksPath"])) ?? "")
		.split(/\r?\n/)
		.filter(Boolean);
	// command 范围是本模块用 -c 设的 /dev/null，取用户与仓库自己的设置。
	const own = lines.filter((line) => !line.startsWith("command\t")).pop();
	if (own) {
		const value = own.slice(own.indexOf("\t") + 1);
		if (value.startsWith("~")) return null;
		directory = /^(?:\/|[A-Za-z]:[\\/])/.test(value) ? target.localPath(value) : join(paths.top, value);
	}
	const file =
		basename(directory) === "_" && basename(dirname(directory)) === ".husky"
			? join(dirname(directory), "pre-push")
			: join(directory, "pre-push");
	if (
		!(await stat(file).then(
			(entry) => entry.isFile(),
			() => false,
		))
	)
		return null;
	const shown = relative(paths.top, file);
	return shown.startsWith("..") || isAbsolute(shown) ? file : shown.replaceAll("\\", "/");
}

async function syncState(target) {
	const { run } = target;
	const paths = await gitPaths(target);
	const [symbolic, head, remoteList, scoped, hook, operation, lfs] = await Promise.all([
		run(["symbolic-ref", "--quiet", "--short", "HEAD"], { optional: true }),
		run(["rev-parse", "--verify", "--quiet", "HEAD"], { optional: true }),
		run(["remote"]),
		run(["config", "--show-scope", "--get-regexp", programKeys]).catch((error) => {
			// Git 2.26 起才有 --show-scope，无法区分配置来自哪一级。
			if (/show-scope/.test(error.output ?? "")) return null;
			throw error;
		}),
		pushHook(target, paths).catch(() => null),
		pendingOperation(paths.gitDirectory),
		usesLfs(run, paths),
	]);
	const branch = (symbolic ?? "").trim() || null;
	const remotes = (remoteList ?? "").split(/\r?\n/).filter(Boolean);
	let upstream = null;
	let upstreamRemote = null;
	let merge = null;
	let explicitPush = "";
	let ahead = 0;
	let behind = 0;
	if (branch) {
		const fields = (
			(await run([
				"for-each-ref",
				"--format=%(upstream:short)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream:track,nobracket)%00%(push:remotename)",
				`refs/heads/${branch}`,
			])) ?? ""
		)
			.replace(/\r?\n$/, "")
			.split("\0");
		upstream = fields[0] || null;
		upstreamRemote = fields[1] || null;
		merge = fields[2] || null;
		ahead = Number(/ahead (\d+)/.exec(fields[3] ?? "")?.[1] ?? 0);
		behind = Number(/behind (\d+)/.exec(fields[3] ?? "")?.[1] ?? 0);
		explicitPush = fields[4] ?? "";
	}
	// 推送目标：分支或仓库指定的推送远程，其次是上游所在远程，再其次是 origin 或唯一的远程。
	const remote =
		explicitPush ||
		upstreamRemote ||
		(remotes.includes("origin") ? "origin" : remotes.length === 1 ? remotes[0] : "") ||
		null;
	const addresses = await Promise.all(
		[
			[upstreamRemote, false],
			[remote, true],
		]
			.filter(([name]) => name && remotes.includes(name))
			.map(([name, push]) => run(["remote", "get-url", "--all", ...(push ? ["--push"] : []), name])),
	);
	const localRemote =
		upstreamRemote === "." ||
		remote === "." ||
		addresses.some((text) => (text ?? "").split(/\r?\n/).filter(Boolean).some(localAddress));
	const outdated = scoped === null;
	const program =
		(scoped ?? "")
			.split(/\r?\n/)
			.map((line) => line.split("\t"))
			.find(([scope]) => scope === "local" || scope === "worktree")?.[1]
			?.split(" ")[0] ?? null;
	const lfsText = "这个仓库使用 Git LFS，Git 页不能拉取、推送或切换分支，请在终端里操作。";
	const noRemote = "这个仓库没有远程。";
	// 没有 origin、远程又不止一个时无法确定推送目标，不替用户选。
	const unknownTarget = "这个分支没有上游，仓库有多个远程。请在终端里推送一次并设上游（git push -u <远程> <分支>）。";
	const operationText = "仓库正在合并、变基或应用提交，请先在终端里完成。";
	// 远程操作共同的前提，按用户最先要处理的顺序排列。
	const network =
		(!branch && "当前不在分支上，请先切换到一个分支。") ||
		(operation && operationText) ||
		(lfs && lfsText) ||
		(outdated && "Git 版本过旧（需要 2.26 以上），请在终端里拉取和推送。") ||
		(program && `仓库的 Git 配置指定了会运行的程序（${program}），请在终端里拉取和推送。`) ||
		(localRemote && "远程是本机目录，Git 页不连接这类远程，请在终端里操作。") ||
		"";
	return {
		branch,
		head: (head ?? "").trim() || null,
		upstream,
		upstreamRemote,
		merge,
		remote,
		remotes: remotes.length,
		ahead,
		behind,
		operation: operation ?? null,
		lfs,
		program,
		outdated,
		localRemote,
		hook,
		blocked: {
			pull:
				network ||
				(!upstream && (!remotes.length ? noRemote : remote ? "这个分支还没有上游，先推送一次。" : unknownTarget)) ||
				"",
			push: network || (!remote && (remotes.length ? unknownTarget : noRemote)) || "",
			switch: (operation && operationText) || (lfs && lfsText) || "",
		},
	};
}

/** 读取 Git 页同步行所需的分支、上游、领先落后与可否拉取、推送、切换分支。
 * @param workspace 工作区身份 @param signal 取消读取信号 @param repo 工作区内的仓库目录，"" 为工作区自身
 * @returns 分支与上游、推送远程、推送前钩子，以及 blocked.pull / push / switch 的停用原因（可用时为空串）
 */
export async function gitSync(workspace, signal, repo = "") {
	const target = await repository(workspace, signal, repo);
	await gitScope(target, workspace);
	const state = await syncState(target);
	await checkRoot(workspace);
	return state;
}

async function remoteNames(run) {
	// 远程名可以含 /，按长度从长到短匹配远程分支的前缀。
	return ((await run(["remote"])) ?? "")
		.split(/\r?\n/)
		.filter(Boolean)
		.sort((left, right) => right.length - left.length);
}

/** 列出本地分支与远程分支，按最近提交时间排序；远程分支只列本地没有同名分支的。
 * @param workspace 工作区身份 @param signal 取消读取信号 @param repo 工作区内的仓库目录
 * @returns { current, local: [{ name, upstream }], remote: [{ name, remote, branch }], truncated }
 */
export async function gitBranches(workspace, signal, repo = "") {
	const target = await repository(workspace, signal, repo);
	await gitScope(target, workspace);
	const { run } = target;
	const [current, refs, remotes] = await Promise.all([
		run(["symbolic-ref", "--quiet", "--short", "HEAD"], { optional: true }),
		run([
			"for-each-ref",
			"--sort=-committerdate",
			"--format=%(refname)%00%(symref)%00%(upstream:short)",
			"refs/heads",
			"refs/remotes",
		]),
		remoteNames(run),
	]);
	const local = [];
	const remote = [];
	for (const line of (refs ?? "").split(/\r?\n/)) {
		const [ref, symbolic, upstream] = line.split("\0");
		if (ref?.startsWith("refs/heads/")) local.push({ name: ref.slice(11), upstream: upstream || null });
		else if (ref?.startsWith("refs/remotes/") && !symbolic) {
			const name = ref.slice(13);
			const owner = remotes.find((item) => name.startsWith(`${item}/`)) ?? name.split("/")[0];
			remote.push({ name, remote: owner, branch: name.slice(owner.length + 1) });
		}
	}
	const names = new Set(local.map(({ name }) => name));
	const remoteOnly = remote.filter(({ branch }) => branch && !names.has(branch));
	await checkRoot(workspace);
	return {
		current: (current ?? "").trim() || null,
		local: local.slice(0, branchLimit),
		remote: remoteOnly.slice(0, branchLimit),
		truncated: local.length > branchLimit || remoteOnly.length > branchLimit,
	};
}

/** 切换到本地分支、从远程分支建同名本地分支并跟踪，或从当前位置新建分支。
 * @param workspace 工作区身份 @param choice { kind: "local"|"remote"|"create", name }，remote 的 name 形如 origin/x
 * @param signal 会话变更取消信号 @param repo 工作区内的仓库目录 @returns { branch } 切换后的分支
 */
export async function switchGitBranch(workspace, choice, signal, repo = "") {
	const { kind, name } = choice ?? {};
	if (
		!["local", "remote", "create"].includes(kind) ||
		typeof name !== "string" ||
		!name ||
		name.length > 255 ||
		name.includes("\0") ||
		name.startsWith("-")
	)
		throw new Error("无效的分支。");
	const target = await repository(workspace, signal, repo);
	await gitScope(target, workspace);
	const { run } = target;
	const state = await syncState(target);
	if (state.blocked.switch) throw new Error(state.blocked.switch);
	const exists = async (ref) =>
		Boolean(((await run(["rev-parse", "--verify", "--quiet", ref], { optional: true })) ?? "").trim());
	const paths = await gitPaths(target);
	let branch = name;
	let command;
	if (kind === "create") {
		// --branch 会把 @{-1} 之类展开成已有分支名，结果必须与输入一致。
		const checked = await run(["check-ref-format", "--branch", name]).catch(() => null);
		if (checked?.trim() !== name)
			throw new Error("分支名称不合法：不能含空格和 ~ ^ : ? * [ \\，不能以 / 或 . 开头结尾，也不能含 .. 或 @{。");
		if (await exists(`refs/heads/${name}`)) throw new Error(`已有名为 ${name} 的分支。`);
		command = ["switch", "--no-guess", "--no-recurse-submodules", "-c", name];
	} else {
		const ref = kind === "local" ? `refs/heads/${name}` : `refs/remotes/${name}`;
		if (!(await exists(ref))) throw new Error("这个分支已不存在，请刷新后重试。");
		if (await usesLfs(run, paths, ref)) throw new Error("目标分支使用 Git LFS，Git 页不能切换到它，请在终端里操作。");
		if (kind === "local") command = ["switch", "--no-guess", "--no-recurse-submodules", name];
		else {
			const owner = (await remoteNames(run)).find((item) => name.startsWith(`${item}/`)) ?? name.split("/")[0];
			branch = name.slice(owner.length + 1);
			if (!branch) throw new Error("无效的分支。");
			if (await exists(`refs/heads/${branch}`)) throw new Error("本地已有同名分支，请从本地分支切换。");
			command = ["switch", "--no-guess", "--no-recurse-submodules", "-c", branch, "--track", ref];
		}
	}
	await checkRoot(workspace);
	try {
		await run([...syncOverrides, ...command], { write: true, cancellable: false });
	} catch (error) {
		if (/would be overwritten/.test(error.output ?? ""))
			throw new Error("切换会覆盖未提交的改动。请先提交，或在终端里储藏后再切换。");
		throw error;
	}
	await checkRoot(workspace);
	return { branch };
}

/**
 * 获取上游所在的远程，再把当前分支快进到上游。分叉时不合并也不变基，仓库保持原样。
 * @param workspace 工作区身份 @param signal 取消信号 @param repo 工作区内的仓库目录
 * @param options ready 在获取之后、改写工作区之前调用，抛错即放弃快进（Main 用来再核对 Agent 是否在运行）
 * @returns { ok: true, status: "updated"|"current", commits, files } 或 remoteFailure 的结果
 */
export async function pullGit(workspace, signal, repo = "", { ready } = {}) {
	const target = await repository(workspace, signal, repo, { network: true });
	await gitScope(target, workspace);
	const { run } = target;
	const state = await syncState(target);
	if (state.blocked.pull) throw new Error(state.blocked.pull);
	try {
		await run([...syncOverrides, "fetch", "--no-recurse-submodules", state.upstreamRemote], { write: true });
	} catch (error) {
		return remoteFailure(error, signal);
	}
	const upstream = ((await run(["rev-parse", "--verify", "--quiet", "@{upstream}"], { optional: true })) ?? "").trim();
	if (!upstream) throw new Error(`远程已没有 ${state.upstream} 分支。`);
	const counts = state.head
		? (await run(["rev-list", "--left-right", "--count", `${state.head}...${upstream}`])).trim().split(/\s+/)
		: ["0", (await run(["rev-list", "--count", upstream])).trim()];
	const [ahead, behind] = counts.map(Number);
	if (!behind) return { ok: true, status: "current", commits: 0, files: 0 };
	if (ahead) return { ok: false, reason: "diverged", message: failureTexts.diverged, output: "" };
	if (await usesLfs(run, await gitPaths(target), upstream))
		throw new Error("远程的新提交使用了 Git LFS，Git 页不能拉取，请在终端里操作。");
	signal?.throwIfAborted();
	ready?.();
	await checkRoot(workspace);
	try {
		await run([...syncOverrides, "merge", "--ff-only", "--no-stat", "--no-edit", upstream], {
			write: true,
			cancellable: false,
		});
	} catch (error) {
		return remoteFailure(error);
	}
	const summary = state.head
		? await run(["diff", "--shortstat", "--no-ext-diff", "--no-textconv", state.head, upstream], { cancellable: false })
		: "";
	await checkRoot(workspace);
	return {
		ok: true,
		status: "updated",
		commits: behind,
		files: Number(/(\d+) files? changed/.exec(summary ?? "")?.[1] ?? 0),
	};
}

async function pushPlan(target) {
	const { run } = target;
	const state = await syncState(target);
	if (state.blocked.push) throw new Error(state.blocked.push);
	if (!state.head) throw new Error("这个分支还没有提交。");
	const { branch, remote } = state;
	// 推到上游所在远程时沿用上游的分支名；推到别的远程时用同名分支。
	const destination = remote === state.upstreamRemote && state.merge ? state.merge : `refs/heads/${branch}`;
	const tracking = `refs/remotes/${remote}/${destination.replace(/^refs\/heads\//, "")}`;
	const known = ((await run(["rev-parse", "--verify", "--quiet", tracking], { optional: true })) ?? "").trim();
	const range = known ? [`${known}..${state.head}`] : [state.head, "--not", `--remotes=${remote}`];
	const [count, subjects, urls] = await Promise.all([
		run(["rev-list", "--count", ...range]),
		run(["log", "--no-show-signature", "--format=%s", "-n", "8", ...range, "--"]),
		run(["remote", "get-url", "--push", "--all", remote]),
	]);
	const total = Number(count.trim());
	const setUpstream = !state.upstream;
	if (!total && !setUpstream) throw new Error("没有需要推送的提交。");
	return {
		remote,
		url: urls.split(/\r?\n/).filter(Boolean).map(redact).join("、"),
		branch,
		destination,
		setUpstream,
		total,
		subjects: subjects ? subjects.replace(/\r?\n$/, "").split(/\r?\n/) : [],
		hook: state.hook,
		head: state.head,
	};
}

/** 推送确认框所需的计划：远程与地址（已去掉账号密码）、目标分支、提交数与前 8 个提交标题、推送前钩子。
 * @param workspace 工作区身份 @param signal 取消信号 @param repo 工作区内的仓库目录
 * @returns { remote, url, branch, destination, setUpstream, total, subjects, hook, head }
 */
export async function gitPushPreview(workspace, signal, repo = "") {
	const target = await repository(workspace, signal, repo);
	await gitScope(target, workspace);
	const plan = await pushPlan(target);
	await checkRoot(workspace);
	return plan;
}

/**
 * 推送用户已确认的提交。推送的是确认时的提交哈希，确认后分支又有新提交时拒绝；不运行钩子，不强制推送。
 * @param workspace 工作区身份 @param expected gitPushPreview 的结果 @param signal 取消信号 @param repo 工作区内的仓库目录
 * @returns { ok: true, remote, destination, total, setUpstream } 或 remoteFailure 的结果；远程领先为 reason "behind"
 */
export async function pushGit(workspace, expected, signal, repo = "") {
	const target = await repository(workspace, signal, repo, { network: true });
	await gitScope(target, workspace);
	const { run } = target;
	const plan = await pushPlan(target);
	if (["head", "branch", "remote", "destination", "setUpstream"].some((key) => plan[key] !== expected?.[key]))
		throw new Error("分支在确认期间发生变化，请刷新后重试。");
	await checkRoot(workspace);
	try {
		await run(
			[
				...syncOverrides,
				"push",
				"--porcelain",
				"--no-verify",
				"--no-recurse-submodules",
				plan.remote,
				`${plan.head}:${plan.destination}`,
			],
			{ write: true },
		);
	} catch (error) {
		const failure = remoteFailure(error, signal);
		// --porcelain 在标准输出逐个引用写结果，以 ! 开头的是被拒绝的引用。
		const line = String(error.stdout ?? "")
			.split(/\r?\n/)
			.find((text) => text.startsWith("!"));
		if (failure.reason === "cancelled" || !line) return failure;
		if (/\[remote rejected\]/.test(line)) {
			const detail = /\(([^)]*)\)\s*$/.exec(line)?.[1];
			return { ...failure, reason: "rejected", message: `远程拒绝了这次推送${detail ? `（${detail}）` : ""}。` };
		}
		if (/\[rejected\]/.test(line)) return { ...failure, reason: "behind", message: failureTexts.behind };
		return failure;
	}
	// 推送的是提交哈希，--set-upstream 不生效，按它的做法写入上游配置。
	if (plan.setUpstream) {
		await run(["config", `branch.${plan.branch}.remote`, plan.remote], { write: true, cancellable: false });
		await run(["config", `branch.${plan.branch}.merge`, plan.destination], { write: true, cancellable: false });
	}
	await checkRoot(workspace);
	return {
		ok: true,
		remote: plan.remote,
		destination: plan.destination,
		total: plan.total,
		setUpstream: plan.setUpstream,
	};
}
