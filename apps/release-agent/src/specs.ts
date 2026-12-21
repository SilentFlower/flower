/**
 * 上线经验 spec:解析、多信号发现、确定性体检、门禁更新与无损归档
 *
 * spec 放在公司私有仓库的 `specs/` 下,主进程维护一份只有自己能写的 clone:
 * - 发现器融入 Flower Trellis 1.0 多信号打分(`triggers`/`jobs`/`paths(applies_to)`/`path`/`keywords(tags)`/
 *   `index.md` 摘要/`headings`/`body` + 中文 n-gram 重叠归约 + 非路由示例段屏蔽)与 `load_strategy(full/sections/outline)`;
 * - 体检器执行 100% 确定性规则(200/400 行与 10/20 KB 预算、断链、frontmatter/stage 校验、静态目录树、硬编码行号、
 *   未知项目/job、重复标题与未索引条目),并自动隔离 `specs/archive/`;
 * - agent 只能经受守卫的 `release_*_spec` 工具读写,写操作统一经过写前红线硬门禁、并发版本乐观锁与推送失败即时回滚。
 * 审批人、开关等配置不在这个仓库里,agent 改 spec 不会影响授权。
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, posix, relative } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** 合法的 agent 运行阶段 */
export const VALID_STAGES = ["analyze", "pre-merge", "pre-deploy", "observe", "retro"] as const;

/** agent 运行阶段 */
export type Stage = (typeof VALID_STAGES)[number];

/** 单文件体积预算(与 Flower Trellis 1.0 对齐) */
export const SPEC_LINT_BUDGET = Object.freeze({
	warnLines: 200,
	errorLines: 400,
	warnBytes: 10 * 1024,
	errorBytes: 20 * 1024,
});

/** 默认按需加载策略与检索常量 */
const FULL_FILE_MAX_BYTES = 10 * 1024;
const MAX_SECTION_LOAD_BYTES = 12 * 1024;
const MAX_SELECTED_SECTIONS = 2;
const MAX_BODY_CHARS = 8_000;
const MAX_SECTION_BODY_CHARS = 4_000;
const MIN_FIND_SCORE = 3;
const MIN_ANCHORED_BODY_HITS = 2;
const MIN_BODY_ONLY_HITS = 3;
const MIN_SECTION_BODY_HITS = 2;
const DEFAULT_READ_LIMIT_LINES = 200;
const MAX_READ_CHARS = 8_000;
/** 运行状态网页只读全文展示上限(远高于 20 KB 单文件红线,防止异常超大文件撑爆页面) */
const MAX_FULL_SPEC_BYTES = 64 * 1024;
const DEFAULT_FIND_LIMIT = 5;
const MAX_FIND_LIMIT = 20;

const TOKEN_RE = /[a-z0-9]+|[\u4e00-\u9fff]+/g;
const CJK_RE = /^[\u4e00-\u9fff]+$/;
const FENCE_RE = /^\s*(`{3,}|~{3,})/;
const HEADER_RE = /^(#{1,3})\s+(.+?)\s*#*$/;
const NUMBERED_HEADING_RE = /^(?:\d+(?:\.\d+)*|[ivxlcdm]+)[.)、:：\s-]+/i;
const MD_LINK_RE = /!?\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const BACKTICK_RE = /`([^`\n]+)`/g;
const ASCII_TREE_LINE_RE = /(?:├──|└──)/;
const HARDCODED_LINE_SUFFIX_RE = /:(\d+(?:-\d+)?)$/;
const PLACEHOLDER_CHARS_RE = /[*?<>{}$[\]]|\.\.\./;
const KNOWN_CODE_PATH_ROOTS = [
	"src/",
	"apps/",
	"packages/",
	"scripts/",
	"services/",
	"config/",
	"deploy/",
	"k8s/",
	"sql/",
	"docs/",
	"specs/",
	".gitlab/",
];

/** 屏蔽测试/正反例章节正文,防止示例里刻意写入的关键词反向召回整篇无关文档 */
const NON_ROUTING_BODY_HEADINGS = new Set([
	"tests required",
	"validation & error matrix",
	"validation and error matrix",
	"validation matrix",
	"good/base/bad cases",
	"wrong vs correct",
	"scenarios and examples",
	"反例与正例",
	"正反示例",
	"错误示例",
]);

/** 过滤高频通用泛词,避免单个泛词拉入无关 spec */
const WEAK_TOKENS = new Set([
	"action",
	"actions",
	"after",
	"and",
	"are",
	"before",
	"can",
	"change",
	"changes",
	"check",
	"code",
	"command",
	"commands",
	"commit",
	"config",
	"context",
	"current",
	"data",
	"default",
	"deploy",
	"doc",
	"docs",
	"edit",
	"file",
	"files",
	"flow",
	"for",
	"from",
	"guide",
	"guides",
	"help",
	"how",
	"index",
	"into",
	"job",
	"jobs",
	"list",
	"match",
	"md",
	"mode",
	"mr",
	"new",
	"normal",
	"not",
	"path",
	"paths",
	"prod",
	"project",
	"read",
	"reason",
	"release",
	"rule",
	"rules",
	"run",
	"sop",
	"spec",
	"specs",
	"src",
	"stage",
	"status",
	"step",
	"steps",
	"that",
	"the",
	"this",
	"update",
	"use",
	"using",
	"what",
	"when",
	"with",
	"一下",
	"一个",
	"一些",
	"这个",
	"那个",
	"怎么",
	"如何",
	"需要",
	"进行",
	"支持",
	"使用",
	"问题",
	"处理",
	"功能",
	"相关",
	"说明",
	"文档",
	"规范",
	"流程",
	"规则",
	"约束",
	"配置",
	"检查",
	"修改",
	"改动",
	"更新",
	"代码",
	"文件",
	"目录",
	"项目",
	"当前",
	"默认",
	"通用",
	"标准",
	"操作",
	"步骤",
	"方案",
	"上线",
	"发布",
	"查看",
	"确认",
]);

/** 一条已解析的 spec */
export interface Spec {
	/** 相对仓库根的路径,如 `specs/toolbox/base-digest.md` */
	path: string;
	title: string;
	stages: string[];
	projects: string[];
	jobs: string[];
	/** 兼容原有 `paths` 与 Trellis 1.0 `applies_to` */
	paths: string[];
	/** 兼容原有 `keywords` 与 Trellis 1.0 `tags` */
	keywords: string[];
	body: string;
	/** 可选:Trellis 1.0 规范类型(sop / spec / guide) */
	kind?: string | undefined;
	/** 可选:Trellis 1.0 显式高权触发词 */
	triggers?: string[] | undefined;
	/** 可选:Trellis 1.0 优先级(如 high) */
	priority?: string | undefined;
	/** 可选:Trellis 1.0 加载时机提示(如 before_action) */
	load?: string | undefined;
	/** 可选:完整原文(含 front matter,用于精确 1-based 行号与章节切片) */
	raw?: string | undefined;
	/** 可选:正文起始 1-based 行号 */
	bodyStartLine?: number | undefined;
	/** 可选:基于标准化原文的 12 位 SHA-256 版本标识,用于并发乐观锁 */
	revision?: string | undefined;
}

/** 静态阶段路由查询条件 */
export interface SpecQuery {
	/** 未指定时跨阶段匹配(用于人类对话或全量排查) */
	stage?: Stage | undefined;
	project: string;
	/** MR 改动的文件 */
	paths: string[];
	/** 相关 job(分析阶段为全部可选 job,之后为已选 job) */
	jobs: string[];
	/** MR 标题、描述或对话文本,用于关键词/触发词与正文打分 */
	text: string;
}

/** 主动检索查询条件(对应 `release_find_spec`) */
export interface SpecFindQuery {
	query?: string | undefined;
	stage?: Stage | undefined;
	project?: string | undefined;
	jobs?: string[] | undefined;
	paths?: string[] | undefined;
}

/** 推荐加载策略 */
export type SpecLoadStrategy = "full" | "sections" | "outline";

/** 命中的 Markdown 章节区间 */
export interface SpecSectionMatch {
	heading: string;
	startLine: number;
	endLine: number;
	score: number;
	confidence: "high" | "medium";
	bytes: number;
	text: string;
}

/** 单篇 spec 的多信号检索命中结果 */
export interface SpecMatch {
	spec: Spec;
	score: number;
	confidence: "high" | "medium";
	loadStrategy: SpecLoadStrategy;
	bytes: number;
	sections: SpecSectionMatch[];
	/** 文档全部 H1~H3 目录大纲(用于 outline 策略展示) */
	outline: Array<{ heading: string; startLine: number; endLine: number }>;
	reasons: string[];
}

/** 注入提示词前的路由条目(带实际生效的加载策略与切片内容) */
export interface RoutedSpec {
	spec: Spec;
	loadStrategy: SpecLoadStrategy;
	score: number;
	confidence: "high" | "medium";
	sections: SpecSectionMatch[];
	outline: Array<{ heading: string; startLine: number; endLine: number }>;
	reasons: string[];
}

/** 体检问题严重级别 */
export type SpecLintSeverity = "error" | "warn";

/** 确定性体检规则标识 */
export type SpecLintRule =
	| "frontmatter-error"
	| "invalid-stage"
	| "invalid-path"
	| "dead-link"
	| "size-budget"
	| "ascii-tree"
	| "hardcoded-line-ref"
	| "unknown-project"
	| "duplicate-title"
	| "unindexed-spec";

/** 可在任务流中无需人工裁决、安全原地修复的 5 条纯机械体检规则(刻意排除有路由歧义的 invalid-stage、不可改名的 invalid-path 与涉及语义取舍的规则) */
export const MECHANICAL_SPEC_LINT_RULES: ReadonlySet<SpecLintRule> = new Set([
	"frontmatter-error",
	"dead-link",
	"hardcoded-line-ref",
	"ascii-tree",
	"unindexed-spec",
]);

/** 单条体检发现 */
export interface SpecLintFinding {
	file: string;
	line: number;
	severity: SpecLintSeverity;
	rule: SpecLintRule;
	message: string;
}

/** 可在任务流中顺手清理的纯机械病灶执行计划 */
export interface MechanicalTidyPlan {
	/** 本轮允许原地修复的既有 spec 相对路径(最多 maxFiles 个) */
	targets: string[];
	/** 归属于已选 targets 的纯机械病灶明细 */
	findings: SpecLintFinding[];
	/** 因非法路径或同时存在非机械阻断 error 而跳过、需交人工处理的文件路径 */
	skippedFiles: string[];
}

/** 单篇活跃 spec 的体检统计 */
export interface SpecLintFileSummary {
	file: string;
	lines: number;
	bytes: number;
	errors: number;
	warnings: number;
}

/** 体检报告 */
export interface SpecLintReport {
	ok: boolean;
	scannedFiles: number;
	totalBytes: number;
	errors: number;
	warnings: number;
	files: SpecLintFileSummary[];
	findings: SpecLintFinding[];
}

/** 体检外部上下文(来自当前运行配置的可选受管项目集合) */
export interface SpecLintContext {
	projects?: readonly string[] | undefined;
}

/** 原始 spec 文件记录(包含可能解析失败的文件,供体检器扫描) */
export interface RawSpecFile {
	path: string;
	content: string;
}

/** 读取单篇 spec 的分页返回结果 */
export interface SpecReadResult {
	path: string;
	revision: string;
	totalLines: number;
	startLine: number;
	endLine: number;
	truncated: boolean;
	content: string;
}

/** 带门禁告警回显的提交结果 */
export interface SpecCommitResult {
	commit: string;
	revision: string;
	totalLines: number;
	warnings: SpecLintFinding[];
}

/** 无损归档结果 */
export interface SpecArchiveResult {
	commit: string;
	archivedTo: string;
	staleIndexLink: boolean;
}

/** 运行状态网页展示的活跃 spec 目录项(含 `specs/index.md`) */
export interface SpecCatalogItem {
	path: string;
	/** 相对 `specs/` 的一级分组(`index` 为索引页,`root` 为根目录文件,其余为目录名) */
	group: string;
	title: string;
	isIndex: boolean;
	kind?: string | undefined;
	priority?: string | undefined;
	load?: string | undefined;
	stages: string[];
	projects: string[];
	jobs: string[];
	paths: string[];
	keywords: string[];
	triggers: string[];
	lines: number;
	bytes: number;
	errors: number;
	warnings: number;
	revision: string;
	parseError?: string | undefined;
}

/** 运行状态网页展示的历史归档 spec 目录项(`specs/archive/`) */
export interface SpecArchivedItem {
	path: string;
	group: string;
	title: string;
	lines: number;
	bytes: number;
	revision: string;
}

/** `specs/` 目录总览与确定性健康度汇总 */
export interface SpecCatalog {
	updatedAt: number;
	commit?: string | undefined;
	syncError?: string | undefined;
	summary: {
		activeCount: number;
		archivedCount: number;
		totalBytes: number;
		errors: number;
		warnings: number;
	};
	items: SpecCatalogItem[];
	archived: SpecArchivedItem[];
	findings: SpecLintFinding[];
}

/** 单篇 spec 的只读全文详情 */
export interface SpecFileContent {
	path: string;
	group: string;
	title: string;
	isIndex: boolean;
	archived: boolean;
	revision: string;
	lines: number;
	bytes: number;
	truncated: boolean;
	raw: string;
	body: string;
	frontmatter?:
		| {
				kind?: string | undefined;
				priority?: string | undefined;
				load?: string | undefined;
				stages: string[];
				projects: string[];
				jobs: string[];
				paths: string[];
				keywords: string[];
				triggers: string[];
		  }
		| undefined;
	parseError?: string | undefined;
}

/** 内部 Markdown 章节解析结构 */
interface ParsedSection {
	heading: string;
	headingPath: string;
	routingHeading: string;
	level: number;
	startLine: number;
	endLine: number;
	text: string;
	sampleText: string;
}

/**
 * 标准化换行符并计算 spec 文件的 12 位确定性内容版本标识
 *
 * @param content 文件原文
 * @returns 12 位十六进制 SHA-256 摘要
 */
export function computeSpecRevision(content: string): string {
	const normalized = normalizeNewlines(content);
	return createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 12);
}

/**
 * 解析 Markdown 顶部扁平 front matter
 *
 * 兼容原有单行 `key: value`、`key: [a, b]` 与 Trellis 1.0 多行列表 `- item`,
 * 保持零外部 YAML 依赖。
 *
 * @param content 文件内容
 * @returns 字段键值、正文与 front matter 结束行号(1-based,无 front matter 时为 0)
 */
export function parseFrontMatter(content: string): {
	data: Record<string, string | string[]>;
	body: string;
	frontmatterEndLine: number;
} {
	const normalized = normalizeNewlines(content);
	const lines = normalized.split("\n");
	if (lines[0]?.trim() !== "---") return { data: {}, body: normalized, frontmatterEndLine: 0 };
	const endIndex = lines.findIndex((line, index) => index > 0 && index < 80 && line.trim() === "---");
	if (endIndex === -1) return { data: {}, body: normalized, frontmatterEndLine: 0 };

	const data: Record<string, string | string[]> = {};
	for (let i = 1; i < endIndex; i += 1) {
		const rawLine = lines[i] ?? "";
		const trimmed = rawLine.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const match = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(trimmed);
		if (!match?.[1]) continue;
		const key = match[1];
		const rawValue = stripInlineComment(match[2] ?? "");
		if (rawValue.startsWith("[") && rawValue.endsWith("]")) {
			data[key] = rawValue.slice(1, -1).split(",").map(unquote).filter(Boolean);
			continue;
		}
		if (rawValue) {
			data[key] = unquote(rawValue);
			continue;
		}
		// 值为空时检查紧随其后的多行 `- item` 列表
		const items: string[] = [];
		let cursor = i + 1;
		while (cursor < endIndex) {
			const itemMatch = /^\s*-\s+(.+)$/.exec(lines[cursor] ?? "");
			if (!itemMatch?.[1]) break;
			const cleaned = unquote(stripInlineComment(itemMatch[1]));
			if (cleaned) items.push(cleaned);
			cursor += 1;
		}
		if (items.length > 0) {
			data[key] = items;
			i = cursor - 1;
		}
	}

	const bodyLines = lines.slice(endIndex + 1);
	let leadingBlank = 0;
	while (leadingBlank < bodyLines.length && bodyLines[leadingBlank]?.trim() === "") leadingBlank += 1;
	const body = bodyLines.slice(leadingBlank).join("\n");
	return { data, body, frontmatterEndLine: endIndex + 1 };
}

/**
 * 解析一条 spec
 *
 * 兼容原有字段(`title`/`stages`/`projects`/`jobs`/`paths`/`keywords`)与 Trellis 1.0 扩展字段
 * (`kind`/`triggers`/`tags`/`applies_to`/`priority`/`load`)。
 *
 * @param path 相对仓库根的路径
 * @param content 文件内容
 * @returns 已解析的 spec
 * @throws 缺少 title 时抛错
 */
export function parseSpec(path: string, content: string): Spec {
	const normalized = normalizeNewlines(content);
	const { data, body, frontmatterEndLine } = parseFrontMatter(normalized);
	const title = typeof data.title === "string" ? data.title.trim() : "";
	if (!title) throw new Error(`spec ${path} 缺少 front matter 的 title`);
	const list = (key: string): string[] => {
		const value = data[key];
		if (value === undefined) return [];
		return Array.isArray(value) ? value : value ? [value] : [];
	};
	const str = (key: string): string | undefined => {
		const value = data[key];
		return typeof value === "string" && value.trim() ? value.trim() : undefined;
	};
	const paths = dedupeStrings([...list("paths"), ...list("applies_to")]);
	const keywords = dedupeStrings([...list("keywords"), ...list("tags")]);
	const triggers = dedupeStrings(list("triggers"));
	return {
		path,
		title,
		stages: dedupeStrings(list("stages")),
		projects: dedupeStrings(list("projects")),
		jobs: dedupeStrings(list("jobs")),
		paths,
		keywords,
		body,
		...(str("kind") ? { kind: str("kind") } : {}),
		...(triggers.length > 0 ? { triggers } : {}),
		...(str("priority") ? { priority: str("priority") } : {}),
		...(str("load") ? { load: str("load") } : {}),
		raw: normalized,
		bodyStartLine: frontmatterEndLine > 0 ? frontmatterEndLine + 1 : 1,
		revision: computeSpecRevision(normalized),
	};
}

/**
 * glob 转正则:支持 `**`、`*`、`?` 与无通配符目录前缀
 *
 * @param glob 路径通配模式
 * @returns 整串匹配的正则
 */
export function globToRegExp(glob: string): RegExp {
	const normalized = glob.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
	let pattern = "";
	for (let index = 0; index < normalized.length; index += 1) {
		const char = normalized[index] as string;
		if (char === "/" && normalized.slice(index) === "/**") {
			// `dir/**` 匹配目录自身及任意子路径,但不误匹配 `dir-other/...`
			pattern += "(?:/.*)?";
			index += 2;
			continue;
		}
		if (char === "*") {
			if (normalized[index + 1] === "*") {
				// `**/` 可以匹配零层目录
				const slash = normalized[index + 2] === "/";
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
 * 从 `specs/index.md` 的相对链接行采集每篇子 spec 的摘要文本,供多信号路由打分复用
 *
 * @param indexText `specs/index.md` 全文
 * @returns 相对仓库路径(`specs/...`)到描述列表的映射
 */
export function collectIndexDescriptions(indexText: string): Map<string, string[]> {
	const map = new Map<string, string[]>();
	if (!indexText.trim()) return map;
	for (const line of normalizeNewlines(indexText).split("\n")) {
		const links = [...line.matchAll(MD_LINK_RE)];
		if (links.length === 0) continue;
		const plain = line
			.replace(MD_LINK_RE, "$1")
			.replace(/[|`*_#>[\]()]/g, " ")
			.replace(/\s+/g, " ")
			.trim();
		if (!plain) continue;
		for (const match of links) {
			const target = resolveSpecLink("specs/index.md", match[2] ?? "");
			if (!target || target === "specs/index.md" || isArchivedSpecPath(target)) continue;
			const list = map.get(target) ?? [];
			list.push(plain);
			map.set(target, list);
		}
	}
	return map;
}

/**
 * 主动按需检索 spec(对齐 Flower Trellis 1.0 `ftl spec find` 多信号算法)
 *
 * 与自动阶段路由 `routeSpecs` 的区别:不强制保底塞入全部无条件通用经验,
 * 仅返回与本次查询条件有实质信号命中的候选并给出 `loadStrategy` 与章节行号区间。
 *
 * @param specs 全部活跃 spec
 * @param query 检索条件
 * @param options 索引文本与返回上限
 * @returns 按置信度与分数降序排列的命中列表
 */
export function findSpecs(
	specs: readonly Spec[],
	query: SpecFindQuery,
	options: { index?: string | undefined; limit?: number | undefined } = {},
): SpecMatch[] {
	const limit = Math.min(MAX_FIND_LIMIT, Math.max(1, options.limit ?? DEFAULT_FIND_LIMIT));
	const indexDescriptions = collectIndexDescriptions(options.index ?? "");
	const queryText = (query.query ?? "").trim();
	const queryTokens = normalizeSpecTokens(queryText);
	const jobs = (query.jobs ?? []).filter(Boolean);
	const paths = (query.paths ?? []).map((p) => p.replace(/\\/g, "/").replace(/^\.\//, "")).filter(Boolean);

	const matches: SpecMatch[] = [];
	for (const spec of specs) {
		if (isArchivedSpecPath(spec.path)) continue;
		if (query.stage && spec.stages.length > 0 && !spec.stages.includes(query.stage)) continue;
		if (query.project && spec.projects.length > 0 && !spec.projects.includes(query.project)) continue;
		const scored = scoreSpec({
			spec,
			queryText,
			queryTokens,
			jobs,
			paths,
			indexDescriptions,
			allowGeneralBaseline: false,
		});
		if (scored) matches.push(scored);
	}
	matches.sort(compareSpecMatches);
	return matches.slice(0, limit);
}

/**
 * 自动阶段路由:结合多信号打分与通用经验保底,生成带 `loadStrategy` 的提示词注入列表
 *
 * 规则:
 * - 声明了 `stages`/`projects` 而不匹配的直接排除,`specs/archive/` 始终排除;
 * - 显式限定了 `jobs`/`paths`/`triggers`/`keywords` 的经验需至少命中一项实质信号;
 * - 通用经验(未限定上述范围字段)保底纳入,确保基础发布约束稳定生效;
 * - 超出总字符预算或单篇超 10 KB 时降级为 `sections` 或 `outline`,避免单篇大文档把后续高价值 spec 全部挤出。
 *
 * @param specs 全部活跃 spec
 * @param query 阶段路由查询条件
 * @param options 总字符预算与 `specs/index.md` 原文
 * @returns 按相关度排序且控制好上下文体积的路由条目
 */
export function routeSpecMatches(
	specs: readonly Spec[],
	query: SpecQuery,
	options: { maxChars?: number | undefined; index?: string | undefined } = {},
): RoutedSpec[] {
	const maxChars = options.maxChars ?? 12_000;
	const indexDescriptions = collectIndexDescriptions(options.index ?? "");
	const queryText = query.text.trim();
	const queryTokens = normalizeSpecTokens(queryText);
	const paths = query.paths.map((p) => p.replace(/\\/g, "/").replace(/^\.\//, "")).filter(Boolean);

	const candidates: SpecMatch[] = [];
	for (const spec of specs) {
		if (isArchivedSpecPath(spec.path)) continue;
		if (query.stage && spec.stages.length > 0 && !spec.stages.includes(query.stage)) continue;
		if (query.project && spec.projects.length > 0 && !spec.projects.includes(query.project)) continue;
		const scored = scoreSpec({
			spec,
			queryText,
			queryTokens,
			jobs: query.jobs,
			paths,
			indexDescriptions,
			allowGeneralBaseline: true,
		});
		if (scored) candidates.push(scored);
	}
	candidates.sort(compareSpecMatches);

	const picked: RoutedSpec[] = [];
	let usedChars = 0;
	for (const match of candidates) {
		const rendered = estimateRoutedChars(match, match.loadStrategy);
		if (usedChars + rendered <= maxChars || picked.length === 0) {
			picked.push(toRoutedSpec(match, match.loadStrategy));
			usedChars += rendered;
			continue;
		}
		// 剩余预算放不下全文但还有命中章节时,先尝试按 sections 放入
		if (match.loadStrategy === "full" && match.sections.length > 0) {
			const sectionChars = estimateRoutedChars(match, "sections");
			if (usedChars + sectionChars <= maxChars) {
				picked.push(toRoutedSpec(match, "sections"));
				usedChars += sectionChars;
				continue;
			}
		}
		// 仍超预算时降级为紧凑 outline 保留线索(最多保留前 8 条大纲,避免无限增长)
		const outlineChars = estimateRoutedChars(match, "outline");
		if (picked.length < 12 && usedChars + outlineChars <= maxChars + 2_000) {
			picked.push(toRoutedSpec(match, "outline"));
			usedChars += outlineChars;
		}
	}
	return picked;
}

/**
 * 兼容旧签名的阶段路由入口,按相关度与预算返回命中的 `Spec[]`
 *
 * @param specs 全部 spec
 * @param query 查询条件
 * @param maxChars 正文总长度上限
 * @param index 可选 `specs/index.md` 全文
 * @returns 按相关度排序的 spec 列表
 */
export function routeSpecs(specs: Spec[], query: SpecQuery, maxChars = 12_000, index = ""): Spec[] {
	const routed = routeSpecMatches(specs, query, { maxChars, index });
	const picked: Spec[] = [];
	let total = 0;
	for (const item of routed) {
		if (total + item.spec.body.length > maxChars && picked.length > 0) break;
		picked.push(item.spec);
		total += item.spec.body.length;
	}
	return picked;
}

/**
 * 将主动检索结果格式化为紧凑 Markdown(供 `release_find_spec` 返回给模型)
 *
 * @param matches 检索命中列表
 * @param queryText 原始查询文本
 * @returns 结构化 Markdown 文本
 */
export function formatSpecFindMarkdown(matches: readonly SpecMatch[], queryText = ""): string {
	if (matches.length === 0) {
		return queryText
			? `未命中与「${queryText}」相关的活跃 spec;可放宽关键词或读取 specs/index.md 核对。`
			: "未命中相关活跃 spec;可提供更具体关键词、job 或文件路径重试。";
	}
	const lines = ["## Relevant Release Specs", ""];
	for (const item of matches) {
		const kind = item.spec.kind ?? "spec";
		lines.push(`- ${item.spec.path} (${item.spec.title})`);
		lines.push(
			`  kind: ${kind} | confidence: ${item.confidence} | score: ${item.score} | load_strategy: ${item.loadStrategy} | bytes: ${item.bytes}`,
		);
		for (const section of item.sections) {
			lines.push(
				`  section: lines ${section.startLine}-${section.endLine} | ${section.heading} | confidence=${section.confidence} | bytes=${section.bytes}`,
			);
		}
		if (item.reasons.length > 0) lines.push(`  reason: ${item.reasons.join("; ")}`);
		lines.push(`  action: ${actionForLoadStrategy(item.confidence, item.loadStrategy)}`);
	}
	return lines.join("\n");
}

/**
 * 确定性扫描全部活跃 spec 文件的健康状态(对齐 Flower Trellis 1.0 `ftl spec lint`)
 *
 * 自动跳过 `specs/archive/` 目录;对 `specs/index.md` 豁免 frontmatter `title`/`stages` 校验,
 * 但仍检查其相对断链与单文件体积预算。
 *
 * @param files 仓库 `specs/` 下所有 Markdown 文件(含可能格式损坏的文件)
 * @param context 可选运行配置上下文(用于核对未知 project / job)
 * @returns 体检报告
 */
export function lintSpecs(files: readonly RawSpecFile[], context: SpecLintContext = {}): SpecLintReport {
	const activeFiles = files.filter((file) => !isArchivedSpecPath(file.path));
	const knownFiles = new Set(files.map((file) => file.path));
	const findings: SpecLintFinding[] = [];
	const fileSummaries: SpecLintFileSummary[] = [];
	let totalBytes = 0;

	const titleOwners = new Map<string, string>();
	const indexFile = activeFiles.find((file) => file.path === "specs/index.md");
	const indexedTargets = indexFile ? collectIndexLinkedPaths(indexFile.content) : undefined;

	for (const file of activeFiles) {
		const normalized = normalizeNewlines(file.content);
		const fileBytes = Buffer.byteLength(normalized, "utf8");
		const fileLines = splitTextLines(normalized).length;
		totalBytes += fileBytes;
		const fileFindings = lintSingleSpecContent(file.path, file.content, knownFiles, context);
		if (!isValidSpecPath(file.path)) {
			fileFindings.push({
				file: file.path,
				line: 1,
				severity: "warn",
				rule: "invalid-path",
				message: "路径不符合 specs/ ASCII 命名规范(仅允许字母、数字、._-),只读网页与读取工具暂不支持打开,请重命名",
			});
		}

		if (file.path !== "specs/index.md") {
			// 检测重复标题(忽略大小写与多余空白)
			const { data } = parseFrontMatter(file.content);
			if (typeof data.title === "string" && data.title.trim()) {
				const key = data.title.trim().toLowerCase().replace(/\s+/g, " ");
				const prev = titleOwners.get(key);
				if (prev) {
					fileFindings.push({
						file: file.path,
						line: 1,
						severity: "warn",
						rule: "duplicate-title",
						message: `标题与 ${prev} 重复,建议合并或明确区分职责`,
					});
				} else {
					titleOwners.set(key, file.path);
				}
			}
			// 若存在 specs/index.md,提醒未入索引的活跃 spec
			if (indexedTargets && !indexedTargets.has(file.path)) {
				fileFindings.push({
					file: file.path,
					line: 1,
					severity: "warn",
					rule: "unindexed-spec",
					message: "未在 specs/index.md 中建立索引链接,可能降低人工与路由发现效率",
				});
			}
		}

		findings.push(...fileFindings);
		fileSummaries.push({
			file: file.path,
			lines: fileLines,
			bytes: fileBytes,
			errors: fileFindings.filter((item) => item.severity === "error").length,
			warnings: fileFindings.filter((item) => item.severity === "warn").length,
		});
	}

	const errors = findings.filter((item) => item.severity === "error").length;
	const warnings = findings.filter((item) => item.severity === "warn").length;
	return {
		ok: errors === 0,
		scannedFiles: activeFiles.length,
		totalBytes,
		errors,
		warnings,
		files: fileSummaries,
		findings,
	};
}

/**
 * 对单篇 spec 内容执行确定性体检(同时复用于全仓体检与写前门禁)
 *
 * @param filePath 相对仓库路径(如 `specs/platform/workflow-pending.md` 或 `specs/index.md`)
 * @param content 文件全文
 * @param knownFiles 仓库内现存的所有 `specs/` Markdown 文件路径集合(含本次拟写入路径)
 * @param context 可选受管项目列表
 * @returns 该文件的发现列表
 */
export function lintSingleSpecContent(
	filePath: string,
	content: string,
	knownFiles: ReadonlySet<string>,
	context: SpecLintContext = {},
): SpecLintFinding[] {
	const findings: SpecLintFinding[] = [];
	const normalized = normalizeNewlines(content);
	const lines = splitTextLines(normalized);
	const lineCount = lines.length;
	const bytes = Buffer.byteLength(normalized, "utf8");
	const isIndex = filePath === "specs/index.md";

	// 1. 体积预算检查(红线 error / 提醒线 warn)
	if (lineCount > SPEC_LINT_BUDGET.errorLines || bytes > SPEC_LINT_BUDGET.errorBytes) {
		findings.push({
			file: filePath,
			line: 1,
			severity: "error",
			rule: "size-budget",
			message: `超过单文件体积红线(${lineCount} 行 / ${(bytes / 1024).toFixed(1)} KB,红线 ${SPEC_LINT_BUDGET.errorLines} 行 / ${SPEC_LINT_BUDGET.errorBytes / 1024} KB),请拆解或原地精炼删除冗余案例`,
		});
	} else if (lineCount > SPEC_LINT_BUDGET.warnLines || bytes > SPEC_LINT_BUDGET.warnBytes) {
		findings.push({
			file: filePath,
			line: 1,
			severity: "warn",
			rule: "size-budget",
			message: `超过单文件体积提醒线(${lineCount} 行 / ${(bytes / 1024).toFixed(1)} KB,建议 ≤${SPEC_LINT_BUDGET.warnLines} 行 / ${SPEC_LINT_BUDGET.warnBytes / 1024} KB)`,
		});
	}

	// 2. frontmatter 与元数据合法性(specs/index.md 豁免 title/stages)
	const { data, frontmatterEndLine } = parseFrontMatter(normalized);
	if (!isIndex) {
		const title = typeof data.title === "string" ? data.title.trim() : "";
		if (!title) {
			findings.push({
				file: filePath,
				line: 1,
				severity: "error",
				rule: "frontmatter-error",
				message: "缺少合法的 front matter title",
			});
		}
		const validStageSet = new Set<string>(VALID_STAGES);
		const stages = toStringList(data.stages);
		for (const stage of stages) {
			if (!validStageSet.has(stage)) {
				findings.push({
					file: filePath,
					line: 1,
					severity: "error",
					rule: "invalid-stage",
					message: `非法阶段名 "${stage}",仅允许 ${VALID_STAGES.join(" / ")}`,
				});
			}
		}
		if (context.projects && context.projects.length > 0) {
			const knownProjects = new Set(context.projects);
			for (const project of toStringList(data.projects)) {
				if (!knownProjects.has(project)) {
					findings.push({
						file: filePath,
						line: 1,
						severity: "warn",
						rule: "unknown-project",
						message: `projects 中的 "${project}" 不在当前受管仓库配置内,请确认是否已更名或下线`,
					});
				}
			}
		}
	}

	// 3. 正文扫描:相对断链、静态 ASCII 目录树与硬编码源码行号引用
	let fenceChar: string | null = null;
	let fenceLength = 0;
	let asciiTreeLines = 0;
	let firstAsciiTreeLine = 0;

	for (let idx = 0; idx < lines.length; idx += 1) {
		const lineNo = idx + 1;
		if (frontmatterEndLine > 0 && lineNo <= frontmatterEndLine) continue;
		const line = lines[idx] ?? "";
		const fenceMatch = FENCE_RE.exec(line);
		if (fenceMatch?.[1]) {
			const marker = fenceMatch[1];
			if (fenceChar === null) {
				fenceChar = marker[0] ?? "`";
				fenceLength = marker.length;
			} else if (marker[0] === fenceChar && marker.length >= fenceLength) {
				fenceChar = null;
				fenceLength = 0;
			}
			continue;
		}
		if (ASCII_TREE_LINE_RE.test(line)) {
			asciiTreeLines += 1;
			if (firstAsciiTreeLine === 0) firstAsciiTreeLine = lineNo;
		}
		if (fenceChar !== null) continue;

		// 相对 Markdown 链接校验:先剥离行内代码片段,防止 `` `[示例](./foo.md)` `` 触发误报;
		// 越界目录对所有相对链接生效,目标存在性校验仅针对 Markdown 文档链接(不误拒仓库内的图片等非 .md 附件)
		const lineWithoutInlineCode = line.replace(BACKTICK_RE, "");
		for (const match of lineWithoutInlineCode.matchAll(MD_LINK_RE)) {
			const rawTarget = (match[2] ?? "").trim();
			if (!rawTarget || isExternalOrAnchorLink(rawTarget)) continue;
			const resolved = resolveSpecLink(filePath, rawTarget);
			if (!resolved) {
				findings.push({
					file: filePath,
					line: lineNo,
					severity: "error",
					rule: "dead-link",
					message: `相对链接越界 specs/ 目录:${rawTarget}`,
				});
				continue;
			}
			if (resolved.endsWith(".md") && !knownFiles.has(resolved)) {
				findings.push({
					file: filePath,
					line: lineNo,
					severity: "error",
					rule: "dead-link",
					message: `相对链接目标不存在:${rawTarget}(解析为 ${resolved})`,
				});
			}
		}

		// 反引号内硬编码源码行号引用校验
		for (const match of line.matchAll(BACKTICK_RE)) {
			const token = (match[1] ?? "").trim();
			if (!token || /\s/.test(token) || PLACEHOLDER_CHARS_RE.test(token)) continue;
			const strippedAnchor = token.split("#")[0] ?? "";
			const lineSuffix = HARDCODED_LINE_SUFFIX_RE.exec(strippedAnchor);
			if (!lineSuffix) continue;
			const pathOnly = strippedAnchor.slice(0, -lineSuffix[0].length);
			if (!looksLikeSourcePath(pathOnly)) continue;
			findings.push({
				file: filePath,
				line: lineNo,
				severity: "warn",
				rule: "hardcoded-line-ref",
				message: `硬编码源码行号引用(${token})极易随代码演进失真,建议改用符号名或职责边界`,
			});
		}
	}

	if (asciiTreeLines >= 3) {
		findings.push({
			file: filePath,
			line: firstAsciiTreeLine,
			severity: "warn",
			rule: "ascii-tree",
			message: `包含 ${asciiTreeLines} 行静态 ASCII 目录树,易过时腐烂,建议只保留关键职责边界`,
		});
	}

	return findings;
}

/**
 * 将体检报告格式化为紧凑中文摘要(供 `release_lint_specs` 返回与 `retro` 提示注入)
 *
 * @param report 体检报告
 * @param maxFindings 最多展示的问题明细条数
 * @returns 人类与模型可读的报告文本
 */
export function formatSpecLintReport(report: SpecLintReport, maxFindings = 30): string {
	const header = `Spec 体检结果: 扫描 ${report.scannedFiles} 篇(${(report.totalBytes / 1024).toFixed(1)} KB), ${report.errors} 处 error, ${report.warnings} 处 warn`;
	if (report.findings.length === 0) return `${header} — 全部健康。`;
	const lines = [header];
	const shown = report.findings.slice(0, maxFindings);
	for (const item of shown) {
		lines.push(`- [${item.severity}] ${item.file}:${item.line} (${item.rule}) ${item.message}`);
	}
	if (report.findings.length > maxFindings) {
		lines.push(`… 其余 ${report.findings.length - maxFindings} 条已省略`);
	}
	return lines.join("\n");
}

/**
 * 从确定性体检报告中筛选可安全原地修复的纯机械病灶目标
 *
 * 仅纳入 `MECHANICAL_SPEC_LINT_RULES` 内的 5 条无损规则,并过滤掉不可写或携带非机械阻断 error
 * (如超红线 `size-budget`、`invalid-stage`)的文件,避免无人值守清理误改语义或撞上写前门禁空转。
 *
 * @param report 全仓体检报告
 * @param maxFiles 单轮最多处理的目标文件数,默认 3
 * @returns 已选目标文件路径、对应病灶明细及因阻断错误跳过的文件列表
 */
export function extractMechanicalTidyTargets(report: SpecLintReport, maxFiles = 3): MechanicalTidyPlan {
	const limit = Math.max(0, Math.floor(maxFiles));
	const blockingFiles = new Set<string>();
	for (const file of report.files) {
		if (!isValidSpecPath(file.file)) blockingFiles.add(file.file);
	}
	for (const finding of report.findings) {
		if (finding.severity === "error" && !MECHANICAL_SPEC_LINT_RULES.has(finding.rule)) {
			blockingFiles.add(finding.file);
		}
	}

	const hasIndexFile = report.files.some((file) => file.file === "specs/index.md");
	const grouped = new Map<string, SpecLintFinding[]>();
	const skipped = new Set<string>();

	for (const finding of report.findings) {
		if (!MECHANICAL_SPEC_LINT_RULES.has(finding.rule)) continue;
		if (finding.rule === "unindexed-spec") {
			// unindexed-spec 需修改 specs/index.md;源路径非法或索引自身被阻断 error 卡住时跳过
			if (!isValidSpecPath(finding.file)) {
				skipped.add(finding.file);
				continue;
			}
			if (!hasIndexFile || blockingFiles.has("specs/index.md")) {
				skipped.add("specs/index.md");
				continue;
			}
			const list = grouped.get("specs/index.md") ?? [];
			list.push(finding);
			grouped.set("specs/index.md", list);
			continue;
		}
		if (blockingFiles.has(finding.file)) {
			skipped.add(finding.file);
			continue;
		}
		const list = grouped.get(finding.file) ?? [];
		list.push(finding);
		grouped.set(finding.file, list);
	}

	const orderedTargets = [...grouped.entries()]
		.sort(([pathA, findingsA], [pathB, findingsB]) => {
			const errorA = findingsA.some((item) => item.severity === "error") ? 0 : 1;
			const errorB = findingsB.some((item) => item.severity === "error") ? 0 : 1;
			if (errorA !== errorB) return errorA - errorB;
			return pathA.localeCompare(pathB);
		})
		.slice(0, limit);

	const targets = orderedTargets.map(([filePath]) => filePath);
	const findings = orderedTargets.flatMap(([, items]) => items);
	return {
		targets,
		findings,
		skippedFiles: [...skipped].sort((a, b) => a.localeCompare(b)),
	};
}

/**
 * 生成供 `retro` 与审批人对话 `facts` 注入的 1~2 行极简体检提示;无任何 error/warn 时返回 undefined
 *
 * @param report 体检报告
 * @returns 极简摘要或 undefined
 */
export function summarizeSpecHealthBanner(report: SpecLintReport): string | undefined {
	if (report.errors === 0 && report.warnings === 0) return undefined;
	const mechanicalPlan = extractMechanicalTidyTargets(report, report.files.length);
	const offendingFiles = dedupeStrings(report.findings.map((item) => item.file)).slice(0, 3);
	const sample = offendingFiles.length > 0 ? `(涉及 ${offendingFiles.join("、")})` : "";
	if (mechanicalPlan.findings.length > 0) {
		const mechTargets = mechanicalPlan.targets.slice(0, 3).join("、");
		return `Spec 体检提示:当前活跃 ${report.scannedFiles} 篇中存在 ${report.errors} 处 error、${report.warnings} 处 warn${sample},其中含 ${mechanicalPlan.findings.length} 处可无损修复的纯机械病灶(目标 ${mechTargets});可调 release_lint_specs 查看详情并顺手原地修复`;
	}
	return `Spec 体检提示:当前活跃 ${report.scannedFiles} 篇中存在 ${report.errors} 处 error、${report.warnings} 处 warn${sample};可调 release_lint_specs 查看详情并按需原地精炼或交审批人裁决`;
}

/** spec 仓库路径规则:只允许 specs/ 下的 .md */
const SPEC_PATH = /^specs\/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*\.md$/;

/**
 * 校验相对路径是否符合 spec 仓库路径约束(仅允许 `specs/` 下的 `.md`,拒绝目录穿越与隐藏路径)
 *
 * @param specPath 待校验路径
 * @returns 是否合法
 */
export function isValidSpecPath(specPath: string): boolean {
	return SPEC_PATH.test(specPath);
}

/**
 * 判断路径是否位于 `specs/archive/` 归档目录内
 *
 * @param specPath 相对仓库路径
 * @returns 是否为归档 spec
 */
export function isArchivedSpecPath(specPath: string): boolean {
	return specPath.startsWith("specs/archive/");
}

/**
 * 根据原始 spec 文件清单构建只读目录与健康度汇总
 *
 * @param files 仓库 `specs/` 下所有 Markdown 文件(含 `specs/index.md` 与 `specs/archive/`)
 * @param context 可选运行配置上下文(用于未知 project/job 体检)
 * @param meta 可选元信息(时间戳、短提交号、同步告警)
 * @returns 目录总览
 */
export function buildSpecCatalog(
	files: readonly RawSpecFile[],
	context: SpecLintContext = {},
	meta: { updatedAt?: number; commit?: string; syncError?: string } = {},
): SpecCatalog {
	const report = lintSpecs(files, context);
	const countsByFile = new Map(report.files.map((item) => [item.file, item]));
	const items: SpecCatalogItem[] = [];
	const archived: SpecArchivedItem[] = [];
	const findings: SpecLintFinding[] = [...report.findings];
	let warnings = report.warnings;

	for (const file of files) {
		if (!isValidSpecPath(file.path)) {
			// 活跃文件的 invalid-path 告警已由 lintSpecs 记录;归档文件在此补记诊断,避免前端出现点击 400 的死项
			if (isArchivedSpecPath(file.path)) {
				findings.push({
					file: file.path,
					line: 1,
					severity: "warn",
					rule: "invalid-path",
					message: "归档路径不符合 specs/ ASCII 命名规范(仅允许字母、数字、._-),暂不支持在线打开",
				});
				warnings += 1;
			}
			continue;
		}
		const normalized = normalizeNewlines(file.content);
		const lines = splitTextLines(normalized).length;
		const bytes = Buffer.byteLength(normalized, "utf8");
		const revision = computeSpecRevision(normalized);

		if (isArchivedSpecPath(file.path)) {
			archived.push({
				path: file.path,
				group: specGroupOf(file.path, true),
				title: fallbackSpecTitle(file.path, normalized),
				lines,
				bytes,
				revision,
			});
			continue;
		}

		const isIndex = file.path === "specs/index.md";
		const summary = countsByFile.get(file.path);
		if (isIndex) {
			items.push({
				path: file.path,
				group: "index",
				title: extractHeadingTitle(normalized) ?? "上线经验索引",
				isIndex: true,
				stages: [],
				projects: [],
				jobs: [],
				paths: [],
				keywords: [],
				triggers: [],
				lines,
				bytes,
				errors: summary?.errors ?? 0,
				warnings: summary?.warnings ?? 0,
				revision,
			});
			continue;
		}

		try {
			const parsed = parseSpec(file.path, normalized);
			items.push({
				path: file.path,
				group: specGroupOf(file.path, false),
				title: parsed.title,
				isIndex: false,
				...(parsed.kind ? { kind: parsed.kind } : {}),
				...(parsed.priority ? { priority: parsed.priority } : {}),
				...(parsed.load ? { load: parsed.load } : {}),
				stages: parsed.stages,
				projects: parsed.projects,
				jobs: parsed.jobs,
				paths: parsed.paths,
				keywords: parsed.keywords,
				triggers: parsed.triggers ?? [],
				lines,
				bytes,
				errors: summary?.errors ?? 0,
				warnings: summary?.warnings ?? 0,
				revision,
			});
		} catch (error) {
			items.push({
				path: file.path,
				group: specGroupOf(file.path, false),
				title: fallbackSpecTitle(file.path, normalized),
				isIndex: false,
				stages: [],
				projects: [],
				jobs: [],
				paths: [],
				keywords: [],
				triggers: [],
				lines,
				bytes,
				errors: summary?.errors ?? 0,
				warnings: summary?.warnings ?? 0,
				revision,
				parseError: error instanceof Error ? error.message : String(error),
			});
		}
	}

	items.sort(
		(a, b) =>
			specGroupRank(a.group) - specGroupRank(b.group) || a.group.localeCompare(b.group) || a.path.localeCompare(b.path),
	);
	archived.sort((a, b) => a.group.localeCompare(b.group) || a.path.localeCompare(b.path));

	return {
		updatedAt: meta.updatedAt ?? Date.now(),
		...(meta.commit ? { commit: meta.commit } : {}),
		...(meta.syncError ? { syncError: meta.syncError } : {}),
		summary: {
			activeCount: items.length,
			archivedCount: archived.length,
			totalBytes: report.totalBytes,
			errors: report.errors,
			warnings,
		},
		items,
		archived,
		findings,
	};
}

/**
 * 构建单篇 spec 的只读全文与元数据(带 64 KB 展示上限保护)
 *
 * @param specPath 相对仓库路径
 * @param rawContent 文件原文
 * @returns 只读全文详情
 */
export function buildSpecFileContent(specPath: string, rawContent: string): SpecFileContent {
	const normalized = normalizeNewlines(rawContent);
	const archived = isArchivedSpecPath(specPath);
	const isIndex = specPath === "specs/index.md";
	const revision = computeSpecRevision(normalized);
	const lines = splitTextLines(normalized).length;
	const bytes = Buffer.byteLength(normalized, "utf8");
	const rawSlice = truncateUtf8(normalized, MAX_FULL_SPEC_BYTES);

	if (isIndex) {
		return {
			path: specPath,
			group: "index",
			title: extractHeadingTitle(normalized) ?? "上线经验索引",
			isIndex: true,
			archived: false,
			revision,
			lines,
			bytes,
			truncated: rawSlice.truncated,
			raw: rawSlice.text,
			body: rawSlice.text,
		};
	}

	try {
		const parsed = parseSpec(specPath, normalized);
		const bodySlice = truncateUtf8(parsed.body, MAX_FULL_SPEC_BYTES);
		return {
			path: specPath,
			group: specGroupOf(specPath, archived),
			title: parsed.title,
			isIndex: false,
			archived,
			revision,
			lines,
			bytes,
			truncated: rawSlice.truncated || bodySlice.truncated,
			raw: rawSlice.text,
			body: bodySlice.text,
			frontmatter: {
				...(parsed.kind ? { kind: parsed.kind } : {}),
				...(parsed.priority ? { priority: parsed.priority } : {}),
				...(parsed.load ? { load: parsed.load } : {}),
				stages: parsed.stages,
				projects: parsed.projects,
				jobs: parsed.jobs,
				paths: parsed.paths,
				keywords: parsed.keywords,
				triggers: parsed.triggers ?? [],
			},
		};
	} catch (error) {
		const { body } = parseFrontMatter(normalized);
		const bodySlice = truncateUtf8(body.trim(), MAX_FULL_SPEC_BYTES);
		return {
			path: specPath,
			group: specGroupOf(specPath, archived),
			title: fallbackSpecTitle(specPath, normalized),
			isIndex: false,
			archived,
			revision,
			lines,
			bytes,
			truncated: rawSlice.truncated || bodySlice.truncated,
			raw: rawSlice.text,
			body: bodySlice.text,
			...(!archived ? { parseError: error instanceof Error ? error.message : String(error) } : {}),
		};
	}
}

/**
 * 主进程持有的 spec 仓库
 */
export class SpecRepo {
	/** 当写操作失败且现场回滚也异常时置 true,强制下次读取前重新 sync */
	private dirty = false;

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
	 * 本地 clone 只由本服务写入,远端是唯一事实来源,所以直接 reset + clean 到远端分支。
	 */
	async sync(): Promise<void> {
		if (!existsSync(join(this.dir, ".git"))) {
			await mkdir(dirname(this.dir), { recursive: true });
			await this.git(["clone", "-q", "--branch", this.branch, this.remoteUrl, this.dir], dirname(this.dir));
			this.dirty = false;
			return;
		}
		await this.git(["fetch", "-q", "origin", this.branch]);
		await this.git(["reset", "-q", "--hard", `origin/${this.branch}`]);
		await this.git(["clean", "-q", "-fd"]);
		this.dirty = false;
	}

	/**
	 * 确保本地工作区可读且未被上次失败污染
	 */
	private async ensureReadable(): Promise<void> {
		if (this.dirty || !existsSync(join(this.dir, ".git"))) {
			await this.sync();
		}
	}

	/**
	 * 写操作中途失败时立即把本地工作区回滚至上次同步的远端快照,避免污染紧随其后的只读查询
	 */
	private async rollbackToRemote(): Promise<void> {
		try {
			await this.git(["reset", "-q", "--hard", `origin/${this.branch}`]);
			await this.git(["clean", "-q", "-fd"]);
			this.dirty = false;
		} catch (error) {
			this.dirty = true;
			console.warn(
				"[release-agent] 回滚 spec 本地状态失败,已标记需重同步:",
				error instanceof Error ? error.message : error,
			);
		}
	}

	/**
	 * 读取全部活跃 spec 与索引(自动跳过 `specs/archive/`)
	 *
	 * @returns 解析成功的活跃 spec 与 `specs/index.md` 原文;格式坏掉的单条跳过并告警
	 */
	async load(): Promise<{ index: string; specs: Spec[] }> {
		await this.ensureReadable();
		const files = await this.readRawFiles();
		const specs: Spec[] = [];
		let index = "";
		for (const file of files) {
			if (isArchivedSpecPath(file.path)) continue;
			if (file.path === "specs/index.md") {
				index = file.content;
				continue;
			}
			try {
				specs.push(parseSpec(file.path, file.content));
			} catch (error) {
				console.warn("[release-agent] 跳过格式错误的 spec:", error instanceof Error ? error.message : error);
			}
		}
		return { index, specs };
	}

	/**
	 * 安全读取单篇 spec 原文(带 1-based 行号与截断保护;允许按显式路径只读查阅 `specs/archive/`)
	 *
	 * @param specPath 相对仓库路径(须在 `specs/` 下且以 `.md` 结尾)
	 * @param startLine 可选起始 1-based 行号,缺省 1
	 * @param endLine 可选结束 1-based 行号,缺省 `startLine + 199`
	 * @returns 分页读取结果;文件不存在返回 undefined
	 * @throws 路径非法时抛错
	 */
	async readSpec(specPath: string, startLine?: number, endLine?: number): Promise<SpecReadResult | undefined> {
		if (!SPEC_PATH.test(specPath)) throw new Error(`spec 路径必须是 specs/ 下的 .md 文件:${specPath}`);
		await this.ensureReadable();
		const file = join(this.dir, specPath);
		if (!existsSync(file)) return undefined;
		const raw = normalizeNewlines(await readFile(file, "utf8"));
		const revision = computeSpecRevision(raw);
		const allLines = splitTextLines(raw);
		const totalLines = Math.max(1, allLines.length);
		const from = Math.max(1, Math.min(totalLines, Number.isFinite(startLine) ? Math.floor(startLine as number) : 1));
		const defaultTo = Math.min(totalLines, from + DEFAULT_READ_LIMIT_LINES - 1);
		const requestedTo = Number.isFinite(endLine) ? Math.floor(endLine as number) : defaultTo;
		const to = Math.max(from, Math.min(totalLines, Math.min(requestedTo, from + DEFAULT_READ_LIMIT_LINES - 1)));

		const formatted: string[] = [];
		let charCount = 0;
		let actualEnd = from - 1;
		let truncatedByChars = false;
		for (let lineNo = from; lineNo <= to; lineNo += 1) {
			const rendered = `${lineNo}\t${allLines[lineNo - 1] ?? ""}`;
			if (formatted.length > 0 && charCount + rendered.length + 1 > MAX_READ_CHARS) {
				truncatedByChars = true;
				break;
			}
			formatted.push(rendered);
			charCount += rendered.length + 1;
			actualEnd = lineNo;
		}
		return {
			path: specPath,
			revision,
			totalLines,
			startLine: from,
			endLine: Math.max(from, actualEnd),
			truncated: truncatedByChars || actualEnd < totalLines,
			content: formatted.join("\n"),
		};
	}

	/**
	 * 对当前 spec 仓库执行确定性体检(自动跳过 `specs/archive/`)
	 *
	 * @param context 可选受管项目与 job 集合
	 * @returns 体检报告
	 */
	async lint(context: SpecLintContext = {}): Promise<SpecLintReport> {
		await this.ensureReadable();
		const files = await this.readRawFiles();
		return lintSpecs(files, context);
	}

	/**
	 * 读取 `specs/` 全量目录与体检汇总(供运行状态网页只读展示,含 `specs/index.md` 与 `specs/archive/`)
	 *
	 * @param context 可选受管项目与 job 集合
	 * @returns 目录总览
	 */
	async catalog(context: SpecLintContext = {}): Promise<SpecCatalog> {
		await this.ensureReadable();
		const files = await this.readRawFiles();
		const commit = await this.git(["rev-parse", "--short", "HEAD"])
			.then((out) => out.trim() || undefined)
			.catch(() => undefined);
		return buildSpecCatalog(files, context, { updatedAt: Date.now(), commit });
	}

	/**
	 * 只读读取单篇 spec 完整内容与元数据(支持显式查阅 `specs/archive/`,带 64 KB 展示上限)
	 *
	 * @param specPath 相对仓库路径(须在 `specs/` 下且以 `.md` 结尾)
	 * @returns 全文详情;文件不存在返回 undefined
	 * @throws 路径非法时抛错
	 */
	async readFullSpec(specPath: string): Promise<SpecFileContent | undefined> {
		if (!SPEC_PATH.test(specPath)) throw new Error(`spec 路径必须是 specs/ 下的 .md 文件:${specPath}`);
		await this.ensureReadable();
		const file = join(this.dir, specPath);
		let info: Awaited<ReturnType<typeof lstat>>;
		try {
			info = await lstat(file);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException | undefined)?.code;
			if (code === "ENOENT" || code === "ENOTDIR") return undefined;
			throw error;
		}
		if (!info.isFile()) return undefined;
		const content = await readFile(file, "utf8");
		return buildSpecFileContent(specPath, content);
	}

	/**
	 * 写入一条 spec 并推送(带写前红线硬门禁、并发版本乐观锁与失败即刻回滚)
	 *
	 * @param input 路径、全文、变更原因、可选乐观锁版本(`"none"` 表示仅允许新建)、可选推送前复核钩子与纯机械告警门禁开关
	 * @param context 可选配置上下文(用于未知 project / job 告警)
	 * @returns 提交 SHA、新内容版本与非阻断 warn 列表
	 * @throws 路径非法、版本冲突、命中红线 error 门禁、未消除纯机械病灶或推送前复核/推送失败时抛错
	 */
	async commitSpecWithReport(
		input: {
			path: string;
			content: string;
			reason: string;
			expectedRevision?: string | undefined;
			/** 紧邻 git push 前执行的同步复核钩子(用于热重载开关二次拦截,抛错自动触发 rollbackToRemote) */
			beforePush?: (() => void) | undefined;
			/** 为 true 时要求候选内容不得残留纯机械告警,且更新 specs/index.md 须实际消除断链或新增合法活跃索引 */
			rejectMechanicalWarnings?: boolean | undefined;
		},
		context: SpecLintContext = {},
	): Promise<SpecCommitResult> {
		if (!SPEC_PATH.test(input.path)) throw new Error(`spec 路径必须是 specs/ 下的 .md 文件:${input.path}`);
		if (isArchivedSpecPath(input.path)) {
			throw new Error(`禁止直接写入归档目录 ${input.path},请使用归档工具维护 specs/archive/`);
		}
		const normalizedContent = normalizeNewlines(input.content);
		const fileContent = normalizedContent.endsWith("\n") ? normalizedContent : `${normalizedContent}\n`;
		if (input.path !== "specs/index.md") parseSpec(input.path, fileContent);

		await this.sync();
		const file = join(this.dir, input.path);
		const exists = existsSync(file);
		const existingText = exists ? await readFile(file, "utf8") : undefined;
		const currentRevision = existingText !== undefined ? computeSpecRevision(existingText) : "none";
		if (input.expectedRevision !== undefined && input.expectedRevision !== currentRevision) {
			if (input.expectedRevision === "none") {
				throw new Error(
					`目标 spec ${input.path} 已存在(当前 rev=${currentRevision}),请先调用 release_read_spec 读取原文后再原地覆盖`,
				);
			}
			if (currentRevision === "none") {
				throw new Error(
					`目标 spec ${input.path} 在远端已不存在或已被归档(预期 rev=${input.expectedRevision}),请重新检索确认后再操作`,
				);
			}
			throw new Error(
				`目标 spec ${input.path} 已被其他提交更新(当前 rev=${currentRevision},预期 rev=${input.expectedRevision}),请先调用 release_read_spec 重新读取后再合并更新`,
			);
		}

		// 写前门禁校验:在落盘前用内存树检查断链、frontmatter/stage 与 400 行/20 KB 红线
		const existingFiles = await this.readRawFiles();
		const knownPaths = new Set(existingFiles.map((item) => item.path));
		knownPaths.add(input.path);
		const findings = lintSingleSpecContent(input.path, fileContent, knownPaths, context);
		const errors = findings.filter((item) => item.severity === "error");
		if (errors.length > 0) {
			throw new Error(
				`spec 写入门禁拒绝 ${input.path}:\n${errors.map((item) => `- [L${item.line} ${item.rule}] ${item.message}`).join("\n")}`,
			);
		}
		if (input.rejectMechanicalWarnings) {
			// 无人值守顺手清理必须基于同步后的现有原文确认病灶仍存在,且候选内容实际消除病灶不丢失有效索引
			const remainingMechanical = findings.filter((item) => MECHANICAL_SPEC_LINT_RULES.has(item.rule));
			if (remainingMechanical.length > 0) {
				throw new Error(
					`顺手清理写入门禁拒绝 ${input.path}:仍残留纯机械病灶(${remainingMechanical.map((item) => `L${item.line} ${item.rule}`).join("、")}),请修复后再提交`,
				);
			}
			if (existingText === undefined) {
				throw new Error(`顺手清理写入门禁拒绝 ${input.path}:目标文件不存在,禁止新建`);
			}
			const prevInternalMech = lintSingleSpecContent(input.path, existingText, knownPaths, context).filter((item) =>
				MECHANICAL_SPEC_LINT_RULES.has(item.rule),
			);
			if (input.path !== "specs/index.md") {
				if (prevInternalMech.length === 0) {
					throw new Error(`顺手清理写入门禁拒绝 ${input.path}:当前已无待修纯机械病灶,跳过无关覆写`);
				}
			} else {
				const activeValidSpecs = existingFiles
					.map((item) => item.path)
					.filter((p) => p !== "specs/index.md" && !isArchivedSpecPath(p) && isValidSpecPath(p));
				const activeValidSet = new Set(activeValidSpecs);
				const prevLinked = collectIndexLinkedPaths(existingText);
				const nextLinked = collectIndexLinkedPaths(fileContent);
				const droppedValid = [...prevLinked].filter((p) => activeValidSet.has(p) && !nextLinked.has(p));
				if (droppedValid.length > 0) {
					throw new Error(`顺手清理写入门禁拒绝 specs/index.md:不允许丢失既有有效活跃索引链接(${droppedValid.join("、")})`);
				}
				const prevUnindexed = activeValidSpecs.filter((p) => !prevLinked.has(p)).length;
				const nextUnindexed = activeValidSpecs.filter((p) => !nextLinked.has(p)).length;
				if (prevInternalMech.length === 0 && prevUnindexed === 0) {
					throw new Error("顺手清理写入门禁拒绝 specs/index.md:当前已无待修纯机械病灶或缺失索引,跳过无关覆写");
				}
				if (prevInternalMech.length === 0 && prevUnindexed > 0 && nextUnindexed >= prevUnindexed) {
					throw new Error("顺手清理写入门禁拒绝 specs/index.md:未减少未入索引的活跃 spec 数量");
				}
			}
		}

		// 追加检查:如果存在 specs/index.md 且新写的活跃 spec 尚未被索引,附带 warn 提示
		const warnings = findings.filter((item) => item.severity === "warn");
		if (input.path !== "specs/index.md") {
			const indexFile = existingFiles.find((item) => item.path === "specs/index.md");
			if (indexFile && !collectIndexLinkedPaths(indexFile.content).has(input.path)) {
				warnings.push({
					file: input.path,
					line: 1,
					severity: "warn",
					rule: "unindexed-spec",
					message: "尚未在 specs/index.md 中登记索引链接",
				});
			}
		}

		const totalLines = Math.max(1, splitTextLines(fileContent).length);
		try {
			await mkdir(dirname(file), { recursive: true });
			await writeFile(file, fileContent, "utf8");
			await this.git(["add", "--", input.path]);
			const status = await this.git(["status", "--porcelain", "--", input.path]);
			if (status.trim() === "") {
				const head = (await this.git(["rev-parse", "HEAD"])).trim();
				return { commit: head, revision: computeSpecRevision(fileContent), totalLines, warnings };
			}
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
			input.beforePush?.();
			await this.git(["push", "-q", "origin", `HEAD:${this.branch}`]);
			const commit = (await this.git(["rev-parse", "HEAD"])).trim();
			return { commit, revision: computeSpecRevision(fileContent), totalLines, warnings };
		} catch (error) {
			await this.rollbackToRemote();
			throw error;
		}
	}

	/**
	 * 写入一条 spec 并推送(兼容既有返回 commit SHA 的签名)
	 *
	 * @param input 路径、全文、变更原因与可选乐观锁版本
	 * @returns 新提交的 sha
	 */
	async commitSpec(input: {
		path: string;
		content: string;
		reason: string;
		expectedRevision?: string | undefined;
	}): Promise<string> {
		const result = await this.commitSpecWithReport(input);
		return result.commit;
	}

	/**
	 * 无损归档一条过时/被替代的活跃 spec 到 `specs/archive/`
	 *
	 * 使用 `git mv` 保留完整 Git 历史,归档目录自动退出日常路由与体检;
	 * 若归档目标已存在同名文件,自动追加 UTC 时间戳后缀避免覆盖旧归档。
	 *
	 * @param input 源路径、归档与替代原因及可选乐观锁版本
	 * @returns 提交 SHA、归档后路径与是否存在待清理的 `specs/index.md` 链接提示
	 */
	async archiveSpec(input: {
		path: string;
		reason: string;
		expectedRevision?: string | undefined;
	}): Promise<SpecArchiveResult> {
		if (!SPEC_PATH.test(input.path)) throw new Error(`spec 路径必须是 specs/ 下的 .md 文件:${input.path}`);
		if (input.path === "specs/index.md") throw new Error("禁止归档索引文件 specs/index.md");
		if (isArchivedSpecPath(input.path)) throw new Error(`spec 已在归档目录中:${input.path}`);
		if (!input.reason.trim()) throw new Error("归档 spec 必须写明原因或替代依据");

		await this.sync();
		const srcAbs = join(this.dir, input.path);
		if (!existsSync(srcAbs)) throw new Error(`待归档的 spec 不存在:${input.path}`);
		const currentRevision = computeSpecRevision(await readFile(srcAbs, "utf8"));
		if (input.expectedRevision !== undefined && input.expectedRevision !== currentRevision) {
			throw new Error(
				`目标 spec ${input.path} 已被其他提交更新(当前 rev=${currentRevision},预期 rev=${input.expectedRevision}),请先调用 release_read_spec 确认后再归档`,
			);
		}

		const relUnderSpecs = input.path.slice("specs/".length);
		let destPath = `specs/archive/${relUnderSpecs}`;
		if (existsSync(join(this.dir, destPath))) {
			const stamp = new Date()
				.toISOString()
				.replace(/[-:]/g, "")
				.replace(/\.\d+Z$/, "")
				.replace("T", "-");
			destPath = destPath.replace(/\.md$/, `-${stamp}.md`);
		}

		let staleIndexLink = false;
		const indexAbs = join(this.dir, "specs/index.md");
		if (existsSync(indexAbs)) {
			const indexContent = await readFile(indexAbs, "utf8");
			staleIndexLink = collectIndexLinkedPaths(indexContent).has(input.path);
		}

		try {
			await mkdir(dirname(join(this.dir, destPath)), { recursive: true });
			await this.git(["mv", "--", input.path, destPath]);
			await this.git([
				"-c",
				"user.name=release-agent",
				"-c",
				"user.email=release-agent@localhost",
				"commit",
				"-q",
				"-m",
				`spec(archive): ${input.reason.trim().slice(0, 110)}`,
			]);
			await this.git(["push", "-q", "origin", `HEAD:${this.branch}`]);
			const commit = (await this.git(["rev-parse", "HEAD"])).trim();
			return { commit, archivedTo: destPath, staleIndexLink };
		} catch (error) {
			await this.rollbackToRemote();
			throw error;
		}
	}

	private async readRawFiles(): Promise<RawSpecFile[]> {
		const root = join(this.dir, "specs");
		if (!existsSync(root)) return [];
		const absFiles = await listMarkdown(root);
		const result: RawSpecFile[] = [];
		for (const abs of absFiles) {
			const specPath = relative(this.dir, abs).split("\\").join("/");
			const content = await readFile(abs, "utf8");
			result.push({ path: specPath, content });
		}
		return result;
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

/**
 * 单篇 spec 多信号打分核心逻辑(移植并适配自 Flower Trellis 1.0 `spec-find.js`)
 */
function scoreSpec(input: {
	spec: Spec;
	queryText: string;
	queryTokens: readonly string[];
	jobs: readonly string[];
	paths: readonly string[];
	indexDescriptions: ReadonlyMap<string, string[]>;
	allowGeneralBaseline: boolean;
}): SpecMatch | undefined {
	const { spec, queryText, queryTokens, jobs, paths, indexDescriptions, allowGeneralBaseline } = input;
	const fullText = spec.raw ?? spec.body;
	const bodyStartLine = spec.bodyStartLine ?? 1;
	const sections = parseSections(fullText, bodyStartLine - 1);
	const outline = sections.map((s) => ({ heading: s.headingPath, startLine: s.startLine, endLine: s.endLine }));
	const queryLower = queryText.toLowerCase();

	let score = 0;
	const reasons: string[] = [];

	// 1. 显式 triggers 高权触发词(中文子串 + ASCII 词边界)
	const matchedTriggers: string[] = [];
	if (queryLower && spec.triggers && spec.triggers.length > 0) {
		for (const trigger of spec.triggers) {
			const lower = trigger.toLowerCase();
			if (lower && matchesTrigger(queryLower, lower)) matchedTriggers.push(trigger);
		}
		if (matchedTriggers.length > 0) {
			score += 8 * matchedTriggers.length;
			reasons.push(`matched triggers: ${matchedTriggers.slice(0, 5).join(", ")}`);
		}
	}

	// 2. 精确 job 命中
	const matchedJobs = spec.jobs.filter((job) => jobs.includes(job));
	if (matchedJobs.length > 0) {
		score += 7 * matchedJobs.length;
		reasons.push(`matched jobs: ${matchedJobs.slice(0, 4).join(", ")}`);
	}

	// 3. 文件路径 glob 命中(兼容 paths 与 applies_to)
	const matchedPaths: string[] = [];
	if (paths.length > 0 && spec.paths.length > 0) {
		let maxSpecificity = 0;
		for (const pattern of spec.paths) {
			const regex = globToRegExp(pattern);
			if (paths.some((file) => regex.test(file))) {
				matchedPaths.push(pattern);
				maxSpecificity = Math.max(maxSpecificity, globSpecificity(pattern));
			}
		}
		if (matchedPaths.length > 0) {
			score += 7 * matchedPaths.length + maxSpecificity;
			reasons.push(`matched paths: ${matchedPaths.slice(0, 4).join(", ")}`);
		}
	}

	// 4. 关键词 / tags 精确子串或 token 命中
	const matchedKeywords: string[] = [];
	if (queryLower && spec.keywords.length > 0) {
		for (const kw of spec.keywords) {
			const lower = kw.toLowerCase();
			if (lower && matchesTrigger(queryLower, lower)) matchedKeywords.push(kw);
		}
		if (matchedKeywords.length > 0) {
			score += 5 * matchedKeywords.length;
			reasons.push(`matched keywords: ${matchedKeywords.slice(0, 5).join(", ")}`);
		}
	}

	// 5. 文件路径名、标题、index.md 摘要、章节标题与正文 token 匹配
	const pathHits = significantHits(queryTokens, normalizeSpecTokens(spec.path));
	if (pathHits.length > 0) {
		score += 5 * pathHits.length;
		reasons.push(`matched path: ${pathHits.slice(0, 5).join(", ")}`);
	}

	const titleHits = significantHits(queryTokens, normalizeSpecTokens(spec.title));
	if (titleHits.length > 0) {
		score += 4 * titleHits.length;
		reasons.push(`matched title: ${titleHits.slice(0, 5).join(", ")}`);
	}

	const indexText = (indexDescriptions.get(spec.path) ?? []).join(" ");
	const indexHits = significantHits(queryTokens, normalizeSpecTokens(indexText));
	if (indexHits.length > 0) {
		score += 4 * indexHits.length;
		reasons.push(`matched index: ${indexHits.slice(0, 5).join(", ")}`);
	}

	const headingText = sections.map((s) => s.heading).join(" ");
	const headingHits = significantHits(queryTokens, normalizeSpecTokens(headingText));
	if (headingHits.length > 0) {
		score += 3 * headingHits.length;
		reasons.push(`matched headings: ${headingHits.slice(0, 5).join(", ")}`);
	}

	const hasAnchor =
		matchedTriggers.length > 0 ||
		matchedJobs.length > 0 ||
		matchedPaths.length > 0 ||
		matchedKeywords.length > 0 ||
		pathHits.length > 0 ||
		titleHits.length > 0 ||
		indexHits.length > 0 ||
		headingHits.length > 0;
	const bodyHits =
		queryTokens.length > 0
			? hasAnchor
				? prefixBodyHits(queryTokens, fullText, bodyStartLine - 1, sections)
				: bestBodyHits(queryTokens, fullText, bodyStartLine - 1, sections)
			: [];
	if (bodyHits.length > 0) {
		score += bodyHits.length;
		reasons.push(`matched body: ${bodyHits.slice(0, 5).join(", ")}`);
	}

	// 是否属于限定范围的专项 spec(任一显式范围或触发条件存在即不再视为无条件通用基线)
	const scoped =
		spec.jobs.length > 0 || spec.paths.length > 0 || (spec.triggers?.length ?? 0) > 0 || spec.keywords.length > 0;
	if (scoped) {
		// 限定了 job / 路径 / 触发词 / 关键词的专项经验,至少要命中实质锚点信号之一
		const hasStrongSignal =
			matchedJobs.length > 0 ||
			matchedPaths.length > 0 ||
			matchedTriggers.length > 0 ||
			matchedKeywords.length > 0 ||
			pathHits.length >= 2 ||
			titleHits.length >= 2;
		if (!hasStrongSignal) return undefined;
	}

	let confidence = classifyConfidence({
		matchedTriggers,
		matchedJobs,
		matchedPaths,
		matchedKeywords,
		pathHits,
		titleHits,
		headingHits,
		indexHits,
		bodyHits,
	});

	if (!confidence) {
		// 仅在自动阶段路由时,允许未限定 job/path 的通用经验以保底分纳入
		if (allowGeneralBaseline && !scoped) {
			confidence = "medium";
			score = Math.max(score, 1);
			reasons.push("general baseline");
		} else {
			return undefined;
		}
	}

	// 元数据加权仅在已有实质命中后生效,绝不无中生有
	const kindLower = (spec.kind ?? "").toLowerCase();
	const loadLower = (spec.load ?? "").toLowerCase();
	if (score > 1) {
		if (["sop", "procedure", "guide"].includes(kindLower)) score += 2;
		if (["before_action", "before-acting", "before_acting"].includes(loadLower)) score += 2;
		if ((spec.priority ?? "").toLowerCase() === "high") score += 2;
	}

	if (!allowGeneralBaseline && score < MIN_FIND_SCORE) return undefined;

	const loadPlan = buildLoadPlan(spec.body, sections, queryTokens);
	return {
		spec,
		score,
		confidence,
		loadStrategy: loadPlan.loadStrategy,
		bytes: loadPlan.bytes,
		sections: loadPlan.sections,
		outline,
		reasons,
	};
}

function classifyConfidence(signals: {
	matchedTriggers: string[];
	matchedJobs: string[];
	matchedPaths: string[];
	matchedKeywords: string[];
	pathHits: string[];
	titleHits: string[];
	headingHits: string[];
	indexHits: string[];
	bodyHits: string[];
}): "high" | "medium" | null {
	if (
		signals.matchedTriggers.length > 0 ||
		signals.matchedJobs.length > 0 ||
		signals.matchedPaths.length > 0 ||
		signals.matchedKeywords.length > 0
	) {
		return "high";
	}
	const anchorGroups = [signals.pathHits, signals.titleHits, signals.headingHits, signals.indexHits];
	const nonEmptyGroups = anchorGroups.filter((group) => group.length > 0).length;
	if (anchorGroups.some((group) => group.length >= 2)) return "high";
	if (nonEmptyGroups >= 2) return "high";
	if (nonEmptyGroups === 1 && signals.bodyHits.length >= MIN_ANCHORED_BODY_HITS) return "high";
	if (nonEmptyGroups === 1) return "medium";
	if (signals.bodyHits.length >= MIN_BODY_ONLY_HITS) return "medium";
	return null;
}

function compareSpecMatches(a: SpecMatch, b: SpecMatch): number {
	const confDiff = (a.confidence === "high" ? 0 : 1) - (b.confidence === "high" ? 0 : 1);
	if (confDiff !== 0) return confDiff;
	if (b.score !== a.score) return b.score - a.score;
	return a.spec.path.localeCompare(b.spec.path);
}

function toRoutedSpec(match: SpecMatch, loadStrategy: SpecLoadStrategy): RoutedSpec {
	return {
		spec: match.spec,
		loadStrategy,
		score: match.score,
		confidence: match.confidence,
		sections: match.sections,
		outline: match.outline,
		reasons: match.reasons,
	};
}

function estimateRoutedChars(match: SpecMatch, strategy: SpecLoadStrategy): number {
	if (strategy === "full") return match.spec.body.length;
	if (strategy === "sections" && match.sections.length > 0) {
		return match.sections.reduce((sum, s) => sum + s.text.length, 0) + 120;
	}
	return match.outline.reduce((sum, item) => sum + item.heading.length + 20, 120);
}

function actionForLoadStrategy(confidence: "high" | "medium", strategy: SpecLoadStrategy): string {
	if (confidence === "high") {
		if (strategy === "full") return "调用 release_read_spec 读取全文";
		if (strategy === "sections") return "优先用 release_read_spec 读取命中章节行号区间,按需展开";
		return "先看标题大纲,按需用 release_read_spec 读取目标章节";
	}
	if (strategy === "full") return "若与当前排查强相关,调用 release_read_spec 读取全文";
	if (strategy === "sections") return "若相关,读取命中章节行号区间";
	return "若相关,按需读取目标章节";
}

function parseSections(text: string, frontmatterEndLine: number): ParsedSection[] {
	const rawLines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
	if (rawLines.length === 0) return [];

	const headingStack = new Map<number, string>();
	const records: Array<{
		heading: string;
		headingPath: string;
		routingHeading: string;
		level: number;
		startLine: number;
	}> = [];
	let fenceChar: string | null = null;
	let fenceLength = 0;

	for (let idx = 0; idx < rawLines.length; idx += 1) {
		const lineNumber = idx + 1;
		if (frontmatterEndLine > 0 && lineNumber <= frontmatterEndLine) continue;
		const line = (rawLines[idx] ?? "").replace(/\r?\n$/, "");
		const fenceMatch = FENCE_RE.exec(line);
		if (fenceMatch?.[1]) {
			const marker = fenceMatch[1];
			if (fenceChar === null) {
				fenceChar = marker[0] ?? "`";
				fenceLength = marker.length;
			} else if (marker[0] === fenceChar && marker.length >= fenceLength) {
				fenceChar = null;
				fenceLength = 0;
			}
			continue;
		}
		if (fenceChar !== null) continue;

		const headerMatch = HEADER_RE.exec(line);
		if (!headerMatch?.[1] || !headerMatch[2]) continue;
		const level = headerMatch[1].length;
		const heading = headerMatch[2].trim();
		for (const existingLevel of [...headingStack.keys()]) {
			if (existingLevel >= level) headingStack.delete(existingLevel);
		}
		headingStack.set(level, heading);

		const sortedLevels = [...headingStack.keys()].sort((a, b) => a - b);
		const headingPath = sortedLevels
			.filter((l) => l <= level)
			.map((l) => headingStack.get(l) ?? "")
			.join(" > ");
		const routingParts = sortedLevels.filter((l) => l >= 2 && l <= level).map((l) => headingStack.get(l) ?? "");
		const routingHeading = routingParts.length > 0 ? routingParts.join(" > ") : heading;
		records.push({ heading, headingPath, routingHeading, level, startLine: lineNumber });
	}

	return records.map((rec, index) => {
		let endLine = rawLines.length;
		const sampleEndLine =
			index + 1 < records.length ? (records[index + 1]?.startLine ?? rawLines.length) - 1 : rawLines.length;
		for (let next = index + 1; next < records.length; next += 1) {
			const candidate = records[next];
			if (candidate && candidate.level <= rec.level) {
				endLine = candidate.startLine - 1;
				break;
			}
		}
		return {
			...rec,
			endLine,
			text: rawLines.slice(rec.startLine - 1, endLine).join(""),
			sampleText: rawLines.slice(rec.startLine, sampleEndLine).join(""),
		};
	});
}

function allowsBodyRouting(section: ParsedSection): boolean {
	const normalized = section.heading.trim().toLowerCase().replace(NUMBERED_HEADING_RE, "").trim();
	return !NON_ROUTING_BODY_HEADINGS.has(normalized);
}

function bestBodyHits(
	queryTokens: readonly string[],
	text: string,
	frontmatterEndLine: number,
	sections: readonly ParsedSection[],
): string[] {
	const samples =
		sections.length > 0
			? sections.filter(allowsBodyRouting).map((section) => section.sampleText.slice(0, MAX_SECTION_BODY_CHARS))
			: [(frontmatterEndLine > 0 ? text.split("\n").slice(frontmatterEndLine).join("\n") : text).slice(0, MAX_BODY_CHARS)];
	let best: string[] = [];
	for (const sample of samples) {
		const hits = significantHits(queryTokens, normalizeSpecTokens(sample));
		if (hits.length > best.length) best = hits;
	}
	return best;
}

function prefixBodyHits(
	queryTokens: readonly string[],
	text: string,
	frontmatterEndLine: number,
	sections: readonly ParsedSection[],
): string[] {
	const masked = text.split("\n");
	for (let i = 0; i < Math.min(frontmatterEndLine, masked.length); i += 1) masked[i] = "";
	for (const section of sections) {
		if (allowsBodyRouting(section)) continue;
		for (let lineIdx = section.startLine; lineIdx < section.endLine && lineIdx < masked.length; lineIdx += 1) {
			masked[lineIdx] = " ".repeat((masked[lineIdx] ?? "").length);
		}
	}
	return significantHits(queryTokens, normalizeSpecTokens(masked.join("\n").slice(0, MAX_BODY_CHARS)));
}

function scoreSection(
	section: ParsedSection,
	queryTokens: readonly string[],
): { match: SpecSectionMatch; level: number } | undefined {
	const headingHits = significantHits(queryTokens, normalizeSpecTokens(section.routingHeading));
	const bodySample = allowsBodyRouting(section) ? section.sampleText.slice(0, MAX_SECTION_BODY_CHARS) : "";
	const bodyHits = significantHits(queryTokens, normalizeSpecTokens(bodySample));

	let confidence: "high" | "medium" | undefined;
	if (headingHits.length >= 2 || (headingHits.length > 0 && bodyHits.length >= MIN_ANCHORED_BODY_HITS)) {
		confidence = "high";
	} else if (headingHits.length > 0 || bodyHits.length >= MIN_SECTION_BODY_HITS) {
		confidence = "medium";
	} else {
		return undefined;
	}
	return {
		match: {
			heading: section.headingPath,
			startLine: section.startLine,
			endLine: section.endLine,
			score: 4 * headingHits.length + bodyHits.length,
			confidence,
			bytes: Buffer.byteLength(section.text, "utf8"),
			text: section.text,
		},
		level: section.level,
	};
}

function buildLoadPlan(
	body: string,
	sections: readonly ParsedSection[],
	queryTokens: readonly string[],
): { loadStrategy: SpecLoadStrategy; sections: SpecSectionMatch[]; bytes: number } {
	const totalBytes = Buffer.byteLength(body, "utf8");
	const hasDetailed = sections.some((s) => s.level >= 2);
	const eligible = sections.filter((s) => !hasDetailed || s.level >= 2);
	const scored =
		queryTokens.length > 0
			? eligible
					.map((section) => scoreSection(section, queryTokens))
					.filter((item): item is { match: SpecSectionMatch; level: number } => item !== undefined)
					.sort((a, b) => {
						const confDiff = (a.match.confidence === "high" ? 0 : 1) - (b.match.confidence === "high" ? 0 : 1);
						if (confDiff !== 0) return confDiff;
						if (b.match.score !== a.match.score) return b.match.score - a.match.score;
						if (b.level !== a.level) return b.level - a.level;
						if (a.match.bytes !== b.match.bytes) return a.match.bytes - b.match.bytes;
						return a.match.startLine - b.match.startLine;
					})
			: [];

	const selected: SpecSectionMatch[] = [];
	let budgetUsed = 0;
	for (const { match } of scored) {
		if (selected.length >= MAX_SELECTED_SECTIONS) break;
		if (selected.some((existing) => !(existing.endLine < match.startLine || match.endLine < existing.startLine))) {
			continue;
		}
		if (selected.length > 0 && budgetUsed + match.bytes > MAX_SECTION_LOAD_BYTES) continue;
		if (match.bytes > MAX_SECTION_LOAD_BYTES && selected.length === 0) continue;
		selected.push(match);
		budgetUsed += match.bytes;
	}
	selected.sort((a, b) => a.startLine - b.startLine);

	if (totalBytes <= FULL_FILE_MAX_BYTES) {
		return { loadStrategy: "full", sections: selected, bytes: totalBytes };
	}
	if (selected.length > 0) {
		return { loadStrategy: "sections", sections: selected, bytes: totalBytes };
	}
	return { loadStrategy: "outline", sections: [], bytes: totalBytes };
}

/**
 * 中英文分词:英文/数字取词,中文连续片段生成整词 + 2-gram / 3-gram
 */
function normalizeSpecTokens(text: string): string[] {
	const raw = text.toLowerCase().match(TOKEN_RE) ?? [];
	const tokens: string[] = [];
	const seen = new Set<string>();
	const add = (tok: string) => {
		if (tok.length < 2 || seen.has(tok)) return;
		seen.add(tok);
		tokens.push(tok);
	};
	for (const seg of raw) {
		if (!CJK_RE.test(seg)) {
			add(seg);
			continue;
		}
		add(seg);
		if (seg.length <= 2) continue;
		for (let i = 0; i <= seg.length - 2; i += 1) add(seg.slice(i, i + 2));
		for (let i = 0; i <= seg.length - 3; i += 1) add(seg.slice(i, i + 3));
	}
	return tokens;
}

/** 去除被更长命中 token 包含的重叠中文 n-gram,避免重复计分 */
function compactOverlappingHits(hits: readonly string[]): string[] {
	const unique = dedupeStrings(hits).sort((a, b) => b.length - a.length || a.localeCompare(b));
	const kept: string[] = [];
	for (const token of unique) {
		if (CJK_RE.test(token) && kept.some((longer) => CJK_RE.test(longer) && longer.includes(token))) {
			continue;
		}
		kept.push(token);
	}
	return kept;
}

function significantHits(queryTokens: readonly string[], targetTokens: readonly string[]): string[] {
	if (queryTokens.length === 0 || targetTokens.length === 0) return [];
	const targetSet = new Set(targetTokens);
	const raw: string[] = [];
	for (const token of queryTokens) {
		if (WEAK_TOKENS.has(token)) continue;
		if (targetSet.has(token)) raw.push(token);
	}
	return compactOverlappingHits(raw);
}

/**
 * 显式触发词/关键词匹配:中文允许连续子串,ASCII 首尾要求词边界,防止 `tag` 误命中 `stage`
 */
function matchesTrigger(queryLower: string, triggerLower: string): boolean {
	if (!queryLower || !triggerLower) return false;
	const startsAscii = /^[a-z0-9]/.test(triggerLower);
	const endsAscii = /[a-z0-9]$/.test(triggerLower);
	if (!startsAscii && !endsAscii) return queryLower.includes(triggerLower);
	const prefix = startsAscii ? "(?<![a-z0-9])" : "";
	const suffix = endsAscii ? "(?![a-z0-9])" : "";
	return new RegExp(`${prefix}${escapeRegExp(triggerLower)}${suffix}`).test(queryLower);
}

function globSpecificity(pattern: string): number {
	const parts = pattern.replace(/\\/g, "/").replace(/^\.\//, "").split("/").filter(Boolean);
	let staticPrefix = 0;
	for (const part of parts) {
		if (/[*?]/.test(part)) break;
		staticPrefix += 1;
	}
	return Math.min(staticPrefix, 4);
}

function collectIndexLinkedPaths(indexContent: string): Set<string> {
	const targets = new Set<string>();
	for (const match of normalizeNewlines(indexContent).matchAll(MD_LINK_RE)) {
		const resolved = resolveSpecLink("specs/index.md", match[2] ?? "");
		if (resolved && resolved !== "specs/index.md") targets.add(resolved);
	}
	return targets;
}

function resolveSpecLink(fromFile: string, rawTarget: string): string | undefined {
	const cleaned = rawTarget.split("#")[0]?.split("?")[0]?.trim() ?? "";
	if (!cleaned || isExternalOrAnchorLink(cleaned)) return undefined;
	const normalized = cleaned.startsWith("/")
		? posix.normalize(cleaned.slice(1))
		: posix.normalize(posix.join(posix.dirname(fromFile), cleaned));
	if (normalized.startsWith("..") || !normalized.startsWith("specs/")) return undefined;
	return normalized;
}

function isExternalOrAnchorLink(target: string): boolean {
	return target.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//");
}

function looksLikeSourcePath(pathOnly: string): boolean {
	if (!pathOnly.includes("/")) return false;
	if (pathOnly.startsWith("http://") || pathOnly.startsWith("https://")) return false;
	if (KNOWN_CODE_PATH_ROOTS.some((prefix) => pathOnly.startsWith(prefix))) return true;
	return /\.[a-z0-9]{1,8}$/i.test(pathOnly);
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeNewlines(text: string): string {
	return text.replace(/\r\n/g, "\n");
}

/** 切分文本行并剥离单个末尾换行符产生的空尾段,避免恰好 400 行的标准换行文档被多计 1 行 */
function splitTextLines(normalized: string): string[] {
	if (!normalized) return [];
	const trimmed = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
	return trimmed.split("\n");
}

function stripInlineComment(raw: string): string {
	// 仅剥离未被引号包裹且前面有空白的 `#` 注释
	let quote: string | null = null;
	for (let i = 0; i < raw.length; i += 1) {
		const ch = raw[i];
		if (quote) {
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			continue;
		}
		if (ch === "#" && (i === 0 || /\s/.test(raw[i - 1] ?? ""))) {
			return raw.slice(0, i).trim();
		}
	}
	return raw.trim();
}

function toStringList(value: string | string[] | undefined): string[] {
	if (value === undefined) return [];
	return Array.isArray(value) ? value : value ? [value] : [];
}

function dedupeStrings(items: readonly string[]): string[] {
	const seen = new Set<string>();
	const result: string[] = [];
	for (const item of items) {
		if (!item || seen.has(item)) continue;
		seen.add(item);
		result.push(item);
	}
	return result;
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

function specGroupOf(specPath: string, archived: boolean): string {
	if (specPath === "specs/index.md") return "index";
	const rel = archived ? specPath.slice("specs/archive/".length) : specPath.slice("specs/".length);
	const slash = rel.indexOf("/");
	if (slash === -1) return archived ? "archive" : "root";
	return rel.slice(0, slash);
}

function specGroupRank(group: string): number {
	if (group === "index") return 0;
	if (group === "general") return 1;
	if (group === "root") return 2;
	return 3;
}

function extractHeadingTitle(normalized: string): string | undefined {
	for (const line of normalized.split("\n")) {
		const match = /^#\s+(.+?)\s*#*$/.exec(line.trim());
		if (match?.[1]) return match[1].trim();
	}
	return undefined;
}

function fallbackSpecTitle(specPath: string, normalized: string): string {
	const { data, body } = parseFrontMatter(normalized);
	if (typeof data.title === "string" && data.title.trim()) return data.title.trim();
	const heading = extractHeadingTitle(body);
	if (heading) return heading;
	const base = posix.basename(specPath, ".md");
	return base || specPath;
}

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return { text, truncated: false };
	let bytes = 0;
	let end = 0;
	for (const ch of text) {
		const size = Buffer.byteLength(ch, "utf8");
		if (bytes + size > maxBytes) break;
		bytes += size;
		end += ch.length;
	}
	return { text: text.slice(0, end), truncated: true };
}
