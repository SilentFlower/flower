/**
 * 上线经验 spec:解析、发现、更新
 *
 * spec 放在公司私有仓库的 `specs/` 下,主进程维护一份只有自己能写的 clone:
 * - 发现器在主进程里按阶段、仓库、job、改动路径和关键词打分,只把相关条目交给 agent;
 * - agent 只能经 `release_update_spec` 工具改 spec,由主进程校验路径与格式后提交推送。
 * 审批人、开关等配置不在这个仓库里,agent 改 spec 不会影响授权。
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** agent 运行阶段 */
export type Stage = "analyze" | "pre-merge" | "pre-deploy" | "observe" | "retro";

/** 一条 spec */
export interface Spec {
	/** 相对仓库根的路径,如 `specs/toolbox/base-digest.md` */
	path: string;
	title: string;
	stages: string[];
	projects: string[];
	jobs: string[];
	paths: string[];
	keywords: string[];
	body: string;
}

/** 发现器查询条件 */
export interface SpecQuery {
	stage: Stage;
	project: string;
	/** MR 改动的文件 */
	paths: string[];
	/** 相关 job(分析阶段为全部可选 job,之后为已选 job) */
	jobs: string[];
	/** MR 标题与描述,用于关键词命中 */
	text: string;
}

/**
 * 解析 front matter
 *
 * 只支持扁平的 `key: value` 与 `key: [a, b]`,值里不要出现逗号;
 * 这是刻意的最小格式,避免为 spec 引入 YAML 依赖。
 *
 * @param content 文件内容
 * @returns 字段与正文;没有 front matter 时 data 为空
 */
export function parseFrontMatter(content: string): { data: Record<string, string | string[]>; body: string } {
	const normalized = content.replace(/\r\n/g, "\n");
	if (!normalized.startsWith("---\n")) return { data: {}, body: normalized };
	const end = normalized.indexOf("\n---", 4);
	if (end === -1) return { data: {}, body: normalized };
	const data: Record<string, string | string[]> = {};
	for (const line of normalized.slice(4, end).split("\n")) {
		const match = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line.trim());
		if (!match?.[1]) continue;
		const raw = (match[2] ?? "").trim();
		data[match[1]] =
			raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1).split(",").map(unquote).filter(Boolean) : unquote(raw);
	}
	return { data, body: normalized.slice(end + 4).replace(/^\n+/, "") };
}

/**
 * 解析一条 spec
 *
 * @param path 相对仓库根的路径
 * @param content 文件内容
 * @returns spec
 * @throws 缺少 title 时抛错
 */
export function parseSpec(path: string, content: string): Spec {
	const { data, body } = parseFrontMatter(content);
	const title = typeof data.title === "string" ? data.title : "";
	if (!title) throw new Error(`spec ${path} 缺少 front matter 的 title`);
	const list = (key: string) => {
		const value = data[key];
		if (value === undefined) return [];
		return Array.isArray(value) ? value : [value];
	};
	return {
		path,
		title,
		stages: list("stages"),
		projects: list("projects"),
		jobs: list("jobs"),
		paths: list("paths"),
		keywords: list("keywords"),
		body,
	};
}

/**
 * glob 转正则:支持 `**`、`*`、`?`
 *
 * @param glob 路径通配
 * @returns 整串匹配的正则
 */
export function globToRegExp(glob: string): RegExp {
	let pattern = "";
	for (let index = 0; index < glob.length; index++) {
		const char = glob[index] as string;
		if (char === "*") {
			if (glob[index + 1] === "*") {
				// `**/` 可以匹配零层目录
				const slash = glob[index + 2] === "/";
				pattern += slash ? "(?:.*/)?" : ".*";
				index += slash ? 2 : 1;
			} else {
				pattern += "[^/]*";
			}
		} else if (char === "?") {
			pattern += "[^/]";
		} else {
			pattern += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
		}
	}
	return new RegExp(`^${pattern}$`);
}

/**
 * 发现与本次上线相关的 spec
 *
 * 规则:
 * - 声明了 stages / projects 而不匹配的直接排除;
 * - 声明了 jobs 或 paths 的,至少命中其一或命中关键词才纳入;两者都没声明的视为通用经验;
 * - 命中 job、路径各加 3 分,每个关键词加 1 分,通用经验保底 1 分;按分数取前若干条,总长度受限。
 *
 * @param specs 全部 spec
 * @param query 查询条件
 * @param maxChars 正文总长度上限
 * @returns 按相关度排序的 spec
 */
export function routeSpecs(specs: Spec[], query: SpecQuery, maxChars = 12_000): Spec[] {
	const scored: Array<{ spec: Spec; score: number }> = [];
	for (const spec of specs) {
		if (spec.stages.length > 0 && !spec.stages.includes(query.stage)) continue;
		if (spec.projects.length > 0 && !spec.projects.includes(query.project)) continue;
		const jobHit = spec.jobs.some((job) => query.jobs.includes(job));
		const pathHit =
			spec.paths.length > 0 &&
			spec.paths.some((glob) => {
				const regex = globToRegExp(glob);
				return query.paths.some((path) => regex.test(path));
			});
		const keywordHits = spec.keywords.filter((keyword) => query.text.includes(keyword)).length;
		const scoped = spec.jobs.length > 0 || spec.paths.length > 0;
		if (scoped && !jobHit && !pathHit && keywordHits === 0) continue;
		const score = (jobHit ? 3 : 0) + (pathHit ? 3 : 0) + keywordHits + (scoped ? 0 : 1);
		scored.push({ spec, score });
	}
	scored.sort((a, b) => b.score - a.score || a.spec.path.localeCompare(b.spec.path));
	const picked: Spec[] = [];
	let total = 0;
	for (const { spec } of scored) {
		if (total + spec.body.length > maxChars && picked.length > 0) break;
		picked.push(spec);
		total += spec.body.length;
	}
	return picked;
}

/** spec 仓库路径规则:只允许 specs/ 下的 .md */
const SPEC_PATH = /^specs\/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*\.md$/;

/**
 * 主进程持有的 spec 仓库
 */
export class SpecRepo {
	/**
	 * @param dir 本地 clone 目录(只在主容器)
	 * @param remoteUrl 私有仓库 https 地址
	 * @param branch 分支
	 * @param token 机器人令牌,经环境变量传给 git,不出现在命令参数里
	 */
	constructor(
		private readonly dir: string,
		private readonly remoteUrl: string,
		private readonly branch: string,
		private readonly token: string,
	) {}

	/**
	 * 与远端对齐
	 *
	 * 本地 clone 只由本服务写入,远端是唯一事实来源,所以直接 reset 到远端分支。
	 */
	async sync(): Promise<void> {
		if (!existsSync(join(this.dir, ".git"))) {
			await mkdir(dirname(this.dir), { recursive: true });
			await this.git(["clone", "-q", "--branch", this.branch, this.remoteUrl, this.dir], dirname(this.dir));
			return;
		}
		await this.git(["fetch", "-q", "origin", this.branch]);
		await this.git(["reset", "-q", "--hard", `origin/${this.branch}`]);
	}

	/**
	 * 读取全部 spec 与索引
	 *
	 * @returns 解析成功的 spec;格式坏掉的单条跳过并告警,不影响其它条目
	 */
	async load(): Promise<{ index: string; specs: Spec[] }> {
		const root = join(this.dir, "specs");
		if (!existsSync(root)) return { index: "", specs: [] };
		const files = await listMarkdown(root);
		const specs: Spec[] = [];
		let index = "";
		for (const file of files) {
			const path = relative(this.dir, file).split("\\").join("/");
			const content = await readFile(file, "utf8");
			if (path === "specs/index.md") {
				index = content;
				continue;
			}
			try {
				specs.push(parseSpec(path, content));
			} catch (error) {
				console.warn("[release-agent] 跳过格式错误的 spec:", error instanceof Error ? error.message : error);
			}
		}
		return { index, specs };
	}

	/**
	 * 写入一条 spec 并推送
	 *
	 * @param input 路径、全文、变更原因
	 * @returns 新提交的 sha
	 * @throws 路径不在 specs/ 下、格式不合法或推送失败时抛错
	 */
	async commitSpec(input: { path: string; content: string; reason: string }): Promise<string> {
		if (!SPEC_PATH.test(input.path)) throw new Error(`spec 路径必须是 specs/ 下的 .md 文件:${input.path}`);
		if (input.path !== "specs/index.md") parseSpec(input.path, input.content);
		await this.sync();
		const file = join(this.dir, input.path);
		await mkdir(dirname(file), { recursive: true });
		await writeFile(file, input.content.endsWith("\n") ? input.content : `${input.content}\n`, "utf8");
		await this.git(["add", "--", input.path]);
		const status = await this.git(["status", "--porcelain", "--", input.path]);
		if (status.trim() === "") return (await this.git(["rev-parse", "HEAD"])).trim();
		await this.git([
			"-c",
			"user.name=release-agent",
			"-c",
			"user.email=release-agent@localhost",
			"commit",
			"-q",
			"-m",
			`spec: ${input.reason.slice(0, 120)}`,
		]);
		await this.git(["push", "-q", "origin", `HEAD:${this.branch}`]);
		return (await this.git(["rev-parse", "HEAD"])).trim();
	}

	private async git(args: string[], cwd = this.dir): Promise<string> {
		const basic = Buffer.from(`oauth2:${this.token}`).toString("base64");
		const { stdout } = await execFileAsync("git", args, {
			cwd,
			env: {
				...process.env,
				// 用环境变量注入请求头,令牌不进命令行参数,ps 里看不到
				GIT_CONFIG_COUNT: "1",
				GIT_CONFIG_KEY_0: "http.extraHeader",
				GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
				GIT_TERMINAL_PROMPT: "0",
			},
			timeout: 120_000,
		});
		return stdout;
	}
}

async function listMarkdown(dir: string): Promise<string[]> {
	const entries = await readdir(dir, { withFileTypes: true });
	const files: string[] = [];
	for (const entry of entries) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) files.push(...(await listMarkdown(path)));
		else if (entry.isFile() && entry.name.endsWith(".md")) files.push(path);
	}
	return files.sort();
}

function unquote(value: string): string {
	const trimmed = value.trim();
	if (
		trimmed.length >= 2 &&
		((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
	) {
		return trimmed.slice(1, -1);
	}
	return trimmed;
}
