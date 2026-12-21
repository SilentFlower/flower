/**
 * specs.ts 单元测试
 *
 * 覆盖:
 * - front matter 解析(扁平单行 + 多行列表 + Trellis 1.0 扩展字段);
 * - 多信号发现 `findSpecs` / `routeSpecMatches` / `routeSpecs`(`triggers` 词边界、CJK n-gram、
 *   `specs/index.md` 摘要采集、`applies_to`/`tags` 别名、非路由示例段屏蔽、`specs/archive/` 排除与 `loadStrategy`);
 * - 确定性体检 `lintSpecs`(体积预算 200/400 行与 10/20 KB、断链、非法 stage、静态目录树、硬编码行号、
 *   未知项目/job、重复标题、未索引条目与 `specs/index.md` 豁免规则);
 * - `SpecRepo` 真实 git 裸仓行为:分页读取、写前红线门禁与 warn 回显、并发版本乐观锁、无损归档(含同名防覆盖与索引断链提示)、
 *   以及推送失败后即时回滚不污染后续读取。
 */

import { execSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildSpecCatalog,
	buildSpecFileContent,
	collectIndexDescriptions,
	computeSpecRevision,
	extractMechanicalTidyTargets,
	findSpecs,
	formatSpecFindMarkdown,
	formatSpecLintReport,
	globToRegExp,
	isValidSpecPath,
	lintSpecs,
	MECHANICAL_SPEC_LINT_RULES,
	parseFrontMatter,
	parseSpec,
	routeSpecMatches,
	routeSpecs,
	type Spec,
	SpecRepo,
	summarizeSpecHealthBanner,
} from "../specs.js";

const toolboxSpec = `---
title: toolbox 底座过期需先重发底座
stages: [pre-deploy]
projects: [g/sprite]
jobs: [deploy-submit-toolbox]
keywords: [底座]
---
底座摘要校验标黄时先重发底座。
`;

describe("front matter", () => {
	it("解析扁平字段、数组与多行列表及 Trellis 1.0 扩展字段", () => {
		const content = `---
title: workflow 滚动发布卡 Pending 处理
kind: sop # 专项 SOP
priority: high
load: before_action
stages: [observe, retro]
projects:
  - g/platform
jobs: [deploy-submit-workflow]
applies_to: [apps/workflow/**]
triggers:
  - 滚动发布
  - tag
tags: [Pending, OOM]
---
## 触发条件
新 Pod 调度失败。
`;
		const { data, body, frontmatterEndLine } = parseFrontMatter(content);
		expect(data.title).toBe("workflow 滚动发布卡 Pending 处理");
		expect(data.kind).toBe("sop");
		expect(data.projects).toEqual(["g/platform"]);
		expect(data.triggers).toEqual(["滚动发布", "tag"]);
		expect(frontmatterEndLine).toBe(15);
		expect(body.trim()).toContain("## 触发条件");

		const parsed = parseSpec("specs/platform/workflow.md", content);
		expect(parsed.paths).toEqual(["apps/workflow/**"]);
		expect(parsed.keywords).toEqual(["Pending", "OOM"]);
		expect(parsed.triggers).toEqual(["滚动发布", "tag"]);
		expect(parsed.kind).toBe("sop");
		expect(parsed.priority).toBe("high");
		expect(parsed.revision).toBe(computeSpecRevision(content));
	});

	it("缺少 title 时报错", () => {
		expect(() => parseSpec("specs/a.md", "---\nstages: [analyze]\n---\n正文")).toThrow("title");
	});
});

describe("globToRegExp", () => {
	it("支持 ** 和 *,且 dir/** 不误匹配 dir-other", () => {
		expect(globToRegExp("toolbox/**").test("toolbox/a/b.py")).toBe(true);
		expect(globToRegExp("toolbox/**").test("toolbox-other/a.py")).toBe(false);
		expect(globToRegExp("**/application-prod.yml").test("app/src/main/resources/application-prod.yml")).toBe(true);
		expect(globToRegExp("**/application-prod.yml").test("application-prod.yml")).toBe(true);
		expect(globToRegExp("src/*.ts").test("src/a/b.ts")).toBe(false);
	});
});

describe("routeSpecs / findSpecs / loadStrategy", () => {
	const specs: Spec[] = [
		parseSpec("specs/toolbox.md", toolboxSpec),
		parseSpec(
			"specs/config.md",
			"---\ntitle: 配置开关走 application-prod.yml\napplies_to: [**/application-prod.yml]\n---\n正文",
		),
		parseSpec("specs/general.md", "---\ntitle: 通用经验\n---\n正文"),
		parseSpec("specs/other.md", "---\ntitle: 别的仓库\nprojects: [g/other]\n---\n正文"),
		parseSpec("specs/archive/old.md", "---\ntitle: 已归档旧底座\nkeywords: [底座]\n---\n旧内容"),
	];

	it("按阶段、仓库、job 命中并排序,自动跳过 specs/archive/", () => {
		const picked = routeSpecs(specs, {
			stage: "pre-deploy",
			project: "g/sprite",
			paths: [],
			jobs: ["deploy-submit-toolbox"],
			text: "",
		});
		expect(picked.map((spec) => spec.path)).toEqual(["specs/toolbox.md", "specs/general.md"]);
	});

	it("路径命中时加载配置类经验,阶段不符的排除", () => {
		const picked = routeSpecs(specs, {
			stage: "analyze",
			project: "g/sprite",
			paths: ["svc/src/main/resources/application-prod.yml"],
			jobs: ["deploy-submit-web"],
			text: "",
		});
		expect(picked.map((spec) => spec.path)).toEqual(["specs/config.md", "specs/general.md"]);
	});

	it("关键词命中也会纳入限定了 job 的经验", () => {
		const picked = routeSpecs(specs, {
			stage: "pre-deploy",
			project: "g/sprite",
			paths: [],
			jobs: [],
			text: "需要重发底座",
		});
		expect(picked.map((spec) => spec.path)).toContain("specs/toolbox.md");
	});

	it("triggers 严格执行 ASCII 词边界(tag 不误命中 stage)且未命中时不走 general baseline 误注入", () => {
		const tagSpec = parseSpec(
			"specs/tag-rule.md",
			"---\ntitle: 镜像打标规则\nkind: sop\ntriggers: [tag, 发版前校验]\n---\n核对镜像标签。",
		);
		const kwOnlySpec = parseSpec(
			"specs/kw-only.md",
			"---\ntitle: 仅关键词专项\nkeywords: [特殊开关]\n---\n核对特殊开关。",
		);
		expect(findSpecs([tagSpec], { query: "stage build failed" })).toHaveLength(0);
		// 自动阶段路由同样不得将未命中的 triggers/keywords 专项塞入 general baseline
		expect(
			routeSpecMatches([tagSpec, kwOnlySpec], {
				stage: "analyze",
				project: "g/sprite",
				paths: [],
				jobs: [],
				text: "stage build failed",
			}),
		).toHaveLength(0);
		const hitAscii = findSpecs([tagSpec], { query: "镜像 tag 不一致" });
		expect(hitAscii).toHaveLength(1);
		expect(hitAscii[0]?.confidence).toBe("high");
		const hitCn = findSpecs([tagSpec], { query: "发版前校验怎么看" });
		expect(hitCn).toHaveLength(1);
		expect(formatSpecFindMarkdown(hitCn, "发版前校验")).toContain("specs/tag-rule.md");
	});

	it("采集 specs/index.md 摘要参与打分,并屏蔽非路由示例章节防止误召回", () => {
		const indexMd = "# 索引\n- [慢退出与内存调度](./platform/slow-drain.md) — 优雅停机排空与集群内存调度\n";
		expect(collectIndexDescriptions(indexMd).get("specs/platform/slow-drain.md")).toBeDefined();

		const slowDrain = parseSpec(
			"specs/platform/slow-drain.md",
			`---
title: 工作流排空指南
---
## 处理步骤
观察 Pod 退出进度。

## 错误示例
如果报错出现 unicorn_magic_error_code 不要误判。
`,
		);
		// 仅出现在「错误示例」正文的词不应触发无锚点召回
		expect(findSpecs([slowDrain], { query: "unicorn_magic_error_code" })).toHaveLength(0);
		// 出现在 specs/index.md 描述中的关键词应命中
		const hits = findSpecs([slowDrain], { query: "优雅停机排空 集群内存" }, { index: indexMd });
		expect(hits).toHaveLength(1);
		expect(hits[0]?.reasons.some((r) => r.includes("matched index"))).toBe(true);
	});

	it("超 10 KB 大文档按命中章节降级为 sections 或 outline,不挤爆上下文", () => {
		const filler = "普通占位说明文字用于构造大文档体积边界测试。\n".repeat(260);
		const largeBody = `## 通用背景\n${filler}\n## 密钥空白符校验\n发现 401 验签失败时检查 Secret 末尾换行符与空白字符。\n\n## 其他章节\n${filler}`;
		const largeSpec = parseSpec("specs/general/large-manual.md", `---\ntitle: 生产排障长手册\n---\n${largeBody}`);
		const smallSpec = parseSpec("specs/general/small.md", "---\ntitle: 通用基线\n---\n精炼规则。");

		const sectionHits = findSpecs([largeSpec], { query: "密钥空白符 401 验签" });
		expect(sectionHits).toHaveLength(1);
		expect(sectionHits[0]?.loadStrategy).toBe("sections");
		expect(sectionHits[0]?.sections[0]?.heading).toContain("密钥空白符校验");

		const routed = routeSpecMatches([largeSpec, smallSpec], {
			stage: "observe",
			project: "g/p",
			paths: [],
			jobs: [],
			text: "排查 401 验签 密钥空白符",
		});
		expect(routed.find((r) => r.spec.path === "specs/general/large-manual.md")?.loadStrategy).toBe("sections");
		expect(routed.find((r) => r.spec.path === "specs/general/small.md")?.loadStrategy).toBe("full");

		const outlineRouted = routeSpecMatches(
			[largeSpec],
			{ stage: "observe", project: "g/p", paths: [], jobs: [], text: "" },
			{ maxChars: 12_000 },
		);
		expect(outlineRouted[0]?.loadStrategy).toBe("outline");
		expect(outlineRouted[0]?.outline.length).toBeGreaterThanOrEqual(2);
	});
});

describe("lintSpecs 确定性体检", () => {
	it("覆盖体积预算(含恰好 400 行末尾换行边界)、断链(跳过行内代码与非 .md 附件)、非法 stage、静态目录树、硬编码行号、未知项目、重复标题、未索引条目与 index.md 豁免", () => {
		const exact400 = `---\ntitle: 恰好四百行\n---\n${"正文\n".repeat(397)}`; // 3 行 front matter + 397 行正文 = 400 行(含末尾 \n)
		const oversizedErr = `---\ntitle: 超红线文档\n---\n${"超红线正文内容。\n".repeat(398)}`; // 3 + 398 = 401 行
		const report = lintSpecs(
			[
				{
					path: "specs/index.md",
					content: ["# 上线经验索引", "- [正常文档](./ok.md)", "- [已删文档](./missing.md)"].join("\n"),
				},
				{
					path: "specs/ok.md",
					content: [
						"---",
						"title: 正常文档",
						"stages: [analyze, bad-stage]",
						"projects: [g/retired]",
						"---",
						"引用源码 `src/orchestrator.ts:120-145`。",
						"行内代码示例 `[demo](./not-real.md)` 与相对图片附件 ![arch](./arch.png) 不应误报断链。",
						"├── a",
						"├── b",
						"└── c",
					].join("\n"),
				},
				{
					path: "specs/exact-400.md",
					content: exact400,
				},
				{
					path: "specs/err-size.md",
					content: oversizedErr,
				},
				{
					path: "specs/dup.md",
					content: "---\ntitle: 正常文档\n---\n重复标题测试\n",
				},
				{
					path: "specs/broken-fm.md",
					content: "没有 front matter 的坏文件",
				},
				{
					path: "specs/archive/legacy.md",
					content: "归档区里的坏文件应被自动跳过",
				},
			],
			{ projects: ["g/active"] },
		);

		expect(report.ok).toBe(false);
		expect(report.scannedFiles).toBe(6);
		expect(report.files.find((f) => f.file === "specs/exact-400.md")?.lines).toBe(400);
		const rules = new Set(report.findings.map((f) => `${f.file}:${f.severity}:${f.rule}`));
		// specs/index.md 豁免 frontmatter-error,但保留 dead-link 检查
		expect(rules.has("specs/index.md:error:frontmatter-error")).toBe(false);
		expect(rules.has("specs/index.md:error:dead-link")).toBe(true);
		// ok.md 中的行内代码链接与 PNG 附件不应触发 dead-link
		expect(rules.has("specs/ok.md:error:dead-link")).toBe(false);
		expect(rules.has("specs/ok.md:error:invalid-stage")).toBe(true);
		expect(rules.has("specs/ok.md:warn:unknown-project")).toBe(true);
		expect(rules.has("specs/ok.md:warn:hardcoded-line-ref")).toBe(true);
		expect(rules.has("specs/ok.md:warn:ascii-tree")).toBe(true);
		// 恰好 400 行(含末尾换行)仅触发 warn,不触发 error
		expect(rules.has("specs/exact-400.md:warn:size-budget")).toBe(true);
		expect(rules.has("specs/exact-400.md:error:size-budget")).toBe(false);
		// 401 行触发 error
		expect(rules.has("specs/err-size.md:error:size-budget")).toBe(true);
		expect(rules.has("specs/dup.md:warn:duplicate-title")).toBe(true);
		expect(rules.has("specs/dup.md:warn:unindexed-spec")).toBe(true);
		expect(rules.has("specs/broken-fm.md:error:frontmatter-error")).toBe(true);
		expect(report.findings.some((f) => f.file.startsWith("specs/archive/"))).toBe(false);

		expect(formatSpecLintReport(report)).toContain("error");
		expect(summarizeSpecHealthBanner(report)).toContain("Spec 体检提示");
	});

	it("全仓健康时 summarizeSpecHealthBanner 返回 undefined", () => {
		const report = lintSpecs([
			{ path: "specs/index.md", content: "# 索引\n- [经验](./a.md)\n" },
			{ path: "specs/a.md", content: "---\ntitle: 经验\nstages: [analyze]\n---\n正文\n" },
		]);
		expect(report.ok).toBe(true);
		expect(report.errors).toBe(0);
		expect(report.warnings).toBe(0);
		expect(summarizeSpecHealthBanner(report)).toBeUndefined();
	});
});

describe("SpecRepo (真实 git 裸仓)", () => {
	let root: string;
	let remote: string;

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "release-agent-specs-"));
		remote = join(root, "remote.git");
		const seed = join(root, "seed");
		execSync(`git init -q --bare -b main ${remote}`);
		execSync(`git init -q -b main ${seed}`);
		const git = (command: string) => execSync(`git -c user.name=t -c user.email=t@t ${command}`, { cwd: seed });
		git("commit -q --allow-empty -m init");
		git(`push -q ${remote} main`);
	});

	afterAll(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("提交 spec、分页读取、写前门禁与 specs/index.md 豁免均生效", async () => {
		const repo = new SpecRepo(join(root, "clone-1"), remote, "main", "token");
		await repo.sync();
		const commit = await repo.commitSpec({ path: "specs/toolbox.md", content: toolboxSpec, reason: "记录底座经验" });
		expect(execSync(`git --git-dir ${remote} rev-parse main`, { encoding: "utf8" }).trim()).toBe(commit);
		const loaded = await repo.load();
		expect(loaded.specs.map((spec) => spec.title)).toEqual(["toolbox 底座过期需先重发底座"]);

		// 分页读取返回 1-based 行号与 revision
		const read = await repo.readSpec("specs/toolbox.md", 1, 3);
		expect(read?.startLine).toBe(1);
		expect(read?.endLine).toBe(3);
		expect(read?.truncated).toBe(true);
		expect(read?.content).toContain("1\t---");
		expect(read?.revision).toBe(loaded.specs[0]?.revision);

		// 允许无 frontmatter 的 specs/index.md 合法更新(链接到存在的 specs/toolbox.md)
		const idxRes = await repo.commitSpecWithReport({
			path: "specs/index.md",
			content: "# 索引\n- [底座](./toolbox.md)\n",
			reason: "初始化索引",
		});
		expect(idxRes.commit).toBeTruthy();

		// 拒绝断链、超 400 行红线、非法 stage 与直写 archive/
		await expect(
			repo.commitSpec({
				path: "specs/index.md",
				content: "# 索引\n- [不存在](./nope.md)\n",
				reason: "断链测试",
			}),
		).rejects.toThrow("dead-link");
		await expect(
			repo.commitSpec({
				path: "specs/huge.md",
				content: `---\ntitle: 超大\n---\n${"行\n".repeat(405)}`,
				reason: "超红线",
			}),
		).rejects.toThrow("size-budget");
		await expect(
			repo.commitSpec({
				path: "specs/bad-stage.md",
				content: "---\ntitle: 错阶段\nstages: [unknown]\n---\n正文\n",
				reason: "非法阶段",
			}),
		).rejects.toThrow("invalid-stage");
		await expect(
			repo.commitSpec({ path: "specs/archive/x.md", content: toolboxSpec, reason: "禁直写归档" }),
		).rejects.toThrow("归档目录");

		// 超过 200 行但未超 400 行允许提交并返回 warn
		const warnRes = await repo.commitSpecWithReport({
			path: "specs/long-warn.md",
			content: `---\ntitle: 偏长经验\n---\n${"提示正文。\n".repeat(205)}`,
			reason: "触发提醒线",
		});
		expect(warnRes.warnings.some((w) => w.rule === "size-budget")).toBe(true);
		expect(warnRes.warnings.some((w) => w.rule === "unindexed-spec")).toBe(true);
	});

	it("拒绝 specs/ 以外的路径和缺 title 的内容", async () => {
		const repo = new SpecRepo(join(root, "clone-1"), remote, "main", "token");
		await expect(repo.commitSpec({ path: "config/release-agent.json", content: "{}", reason: "x" })).rejects.toThrow(
			"specs/",
		);
		await expect(repo.commitSpec({ path: "specs/../x.md", content: toolboxSpec, reason: "x" })).rejects.toThrow("specs/");
		await expect(repo.commitSpec({ path: "specs/bad.md", content: "没有 front matter", reason: "x" })).rejects.toThrow(
			"title",
		);
	});

	it("并发版本乐观锁拦截覆盖竞态,归档后拒绝复活,且无损归档支持同名防覆盖与索引断链提示", async () => {
		const repoA = new SpecRepo(join(root, "clone-a"), remote, "main", "token");
		const repoB = new SpecRepo(join(root, "clone-b"), remote, "main", "token");
		await repoA.sync();
		await repoB.sync();

		// 两个会话基于同一版本读取 specs/toolbox.md
		const revBeforeA = (await repoA.readSpec("specs/toolbox.md"))?.revision;
		const revBeforeB = (await repoB.readSpec("specs/toolbox.md"))?.revision;
		expect(revBeforeA).toBe(revBeforeB);

		// A 先提交成功
		const updatedA = `${toolboxSpec}\n补充 A 的新规则。\n`;
		const resA = await repoA.commitSpecWithReport({
			path: "specs/toolbox.md",
			content: updatedA,
			reason: "A 更新",
			expectedRevision: revBeforeA,
		});
		expect(resA.revision).not.toBe(revBeforeA);

		// B 拿旧版本提交被拒
		await expect(
			repoB.commitSpecWithReport({
				path: "specs/toolbox.md",
				content: `${toolboxSpec}\nB 的旧基线覆盖。\n`,
				reason: "B 盲覆",
				expectedRevision: revBeforeB,
			}),
		).rejects.toThrow("已被其他提交更新");

		// 新建文件传 expectedRevision="none" 时若已存在亦被拒
		await expect(
			repoB.commitSpecWithReport({
				path: "specs/toolbox.md",
				content: toolboxSpec,
				reason: "重复新建",
				expectedRevision: "none",
			}),
		).rejects.toThrow("已存在");

		// A 归档 specs/toolbox.md,因 specs/index.md 仍链接它应返回 staleIndexLink=true
		const archived = await repoA.archiveSpec({
			path: "specs/toolbox.md",
			reason: "底座检查已下沉进代码守卫",
			expectedRevision: resA.revision,
		});
		expect(archived.archivedTo).toBe("specs/archive/toolbox.md");
		expect(archived.staleIndexLink).toBe(true);

		// 归档后活跃列表与体检均不再包含它,但只读 readSpec 可按显式归档路径查阅历史
		const loadedAfter = await repoA.load();
		expect(loadedAfter.specs.some((s) => s.path === "specs/toolbox.md")).toBe(false);
		expect(loadedAfter.specs.some((s) => s.path === "specs/archive/toolbox.md")).toBe(false);
		expect((await repoA.readSpec("specs/archive/toolbox.md"))?.content).toContain("补充 A 的新规则");

		// B 基于旧 revision 更新已归档文件时被拒绝(防止复活已归档文档)
		await expect(
			repoB.commitSpecWithReport({
				path: "specs/toolbox.md",
				content: toolboxSpec,
				reason: "并发复活测试",
				expectedRevision: resA.revision,
			}),
		).rejects.toThrow("已被归档");

		// 同名文件重建后再归档:自动加时间戳后缀,不覆盖第一次归档文件
		const recreated = await repoA.commitSpecWithReport({
			path: "specs/toolbox.md",
			content: toolboxSpec,
			reason: "重建同名",
			expectedRevision: "none",
		});
		const archived2 = await repoA.archiveSpec({
			path: "specs/toolbox.md",
			reason: "二次归档防覆盖测试",
			expectedRevision: recreated.revision,
		});
		expect(archived2.archivedTo).toMatch(/^specs\/archive\/toolbox-\d{8}-\d{6}\.md$/);
		expect(await repoA.readSpec("specs/archive/toolbox.md")).toBeDefined();
		expect(await repoA.readSpec(archived2.archivedTo)).toBeDefined();
	});

	it("推送失败时在返回前即刻回滚本地工作区,紧随其后的只读查询绝不读到脏提交", async () => {
		const repo = new SpecRepo(join(root, "clone-rollback"), remote, "main", "token");
		await repo.sync();
		const target = await repo.commitSpecWithReport({
			path: "specs/rollback-case.md",
			content: "---\ntitle: 远端真值\n---\n远端原文。\n",
			reason: "准备回滚测试",
			expectedRevision: "none",
		});

		// 在裸仓安装临时 pre-receive hook 拒绝本次 push
		const hookPath = join(remote, "hooks", "pre-receive");
		writeFileSync(hookPath, "#!/bin/sh\necho 'simulated push failure' >&2\nexit 1\n", "utf8");
		chmodSync(hookPath, 0o755);
		try {
			await expect(
				repo.archiveSpec({
					path: "specs/rollback-case.md",
					reason: "模拟 push 失败的归档",
					expectedRevision: target.revision,
				}),
			).rejects.toThrow();

			// 不调用 sync(),紧随其后直接 load() 与 readSpec() 必须仍看到远端活跃文件,而非未推送的归档态
			const afterLoad = await repo.load();
			expect(afterLoad.specs.some((s) => s.path === "specs/rollback-case.md")).toBe(true);
			const afterRead = await repo.readSpec("specs/rollback-case.md");
			expect(afterRead?.content).toContain("远端原文");
			expect(await repo.readSpec("specs/archive/rollback-case.md")).toBeUndefined();
		} finally {
			rmSync(hookPath, { force: true });
		}
	});

	it("catalog 与 readFullSpec 只读输出目录分组、归档清单、体检计数与全文(含 64 KB 截断与路径校验)", async () => {
		expect(isValidSpecPath("specs/platform/workflow-pending.md")).toBe(true);
		expect(isValidSpecPath("specs/archive/old.md")).toBe(true);
		expect(isValidSpecPath("specs/../etc/passwd.md")).toBe(false);
		expect(isValidSpecPath("README.md")).toBe(false);

		const catalog = buildSpecCatalog(
			[
				{
					path: "specs/index.md",
					content: "# 上线经验索引\n- [基线](./general/base.md)\n- [工作流](./platform/wf.md)\n",
				},
				{
					path: "specs/platform/wf.md",
					content:
						"---\ntitle: 工作流慢退出\nkind: sop\nstages: [observe]\njobs: [deploy-submit-wf]\ntriggers: [Pending]\n---\n## 步骤\n核对副本。\n",
				},
				{
					path: "specs/general/base.md",
					content: "---\ntitle: 通用基线\nstages: [analyze]\n---\n## 规则\n每次都加载。\n",
				},
				{
					path: "specs/broken/bad.md",
					content: "---\nstages: [unknown_stage]\n---\n缺标题。\n",
				},
				{
					path: "specs/上线检查.md",
					content: "---\ntitle: 中文文件名\nstages: [analyze]\n---\n不符合 ASCII 路径规范。\n",
				},
				{
					path: "specs/archive/sprite/old-rule.md",
					content: "---\ntitle: 旧规则\nstages: [analyze]\n---\n已归档正文。\n",
				},
			],
			{ projects: ["digital-ai-projects/xhgj-ai-platform"] },
			{ updatedAt: 1700000000000, commit: "abc1234" },
		);

		expect(catalog.commit).toBe("abc1234");
		expect(catalog.summary.activeCount).toBe(4);
		expect(catalog.summary.archivedCount).toBe(1);
		expect(catalog.summary.errors).toBeGreaterThan(0);
		// 不合规路径不进入可点击目录,但在 findings 明确产出 invalid-path 诊断
		expect(catalog.items.some((item) => item.path === "specs/上线检查.md")).toBe(false);
		expect(catalog.findings.some((f) => f.file === "specs/上线检查.md" && f.rule === "invalid-path")).toBe(true);
		// 排序: index -> general -> 其它字母序
		expect(catalog.items.map((item) => item.path)).toEqual([
			"specs/index.md",
			"specs/general/base.md",
			"specs/broken/bad.md",
			"specs/platform/wf.md",
		]);
		expect(catalog.items[0]?.isIndex).toBe(true);
		expect(catalog.items[2]?.parseError).toContain("title");
		expect(catalog.items[3]?.triggers).toEqual(["Pending"]);
		expect(catalog.archived).toHaveLength(1);
		expect(catalog.archived[0]).toMatchObject({
			path: "specs/archive/sprite/old-rule.md",
			group: "sprite",
			title: "旧规则",
		});

		const huge = `---\ntitle: 超大文档\nstages: [analyze]\n---\n${"甲".repeat(30_000)}\n`;
		const hugeFile = buildSpecFileContent("specs/huge.md", huge);
		expect(hugeFile.truncated).toBe(true);
		expect(Buffer.byteLength(hugeFile.raw, "utf8")).toBeLessThanOrEqual(64 * 1024);

		// 独立裸仓自包含验证:不依赖前序用例状态,单独按名称运行也能通过
		const isolatedRoot = mkdtempSync(join(tmpdir(), "ra-specs-catalog-"));
		try {
			const isolatedRemote = join(isolatedRoot, "remote.git");
			execSync(`git init --bare -b main "${isolatedRemote}"`, { stdio: "ignore" });
			const seed = join(isolatedRoot, "seed");
			execSync(`git clone -q "${isolatedRemote}" "${seed}"`, { stdio: "ignore" });
			execSync('git -c user.name=t -c user.email=t@t commit --allow-empty -q -m "init"', { cwd: seed });
			execSync("git push -q origin HEAD:main", { cwd: seed });

			const repo = new SpecRepo(join(isolatedRoot, "clone-catalog"), isolatedRemote, "main", "token");
			await repo.sync();
			const created = await repo.commitSpecWithReport({
				path: "specs/sample.md",
				content: "---\ntitle: 独立归档样例\nstages: [observe]\n---\n归档样例正文。\n",
				reason: "新增样例",
				expectedRevision: "none",
			});
			await repo.commitSpecWithReport({
				path: "specs/index.md",
				content: "# 独立索引\n- [规则](./sample.md)\n",
				reason: "初始化索引",
				expectedRevision: "none",
			});
			await repo.archiveSpec({
				path: "specs/sample.md",
				reason: "验证归档目录读取",
				expectedRevision: created.revision,
			});

			const liveCatalog = await repo.catalog();
			expect(liveCatalog.commit).toMatch(/^[0-9a-f]{7,}$/);
			expect(liveCatalog.items.some((item) => item.path === "specs/index.md")).toBe(true);
			expect(liveCatalog.archived.some((item) => item.path === "specs/archive/sample.md")).toBe(true);

			const archivedFull = await repo.readFullSpec("specs/archive/sample.md");
			expect(archivedFull).toMatchObject({
				path: "specs/archive/sample.md",
				archived: true,
				isIndex: false,
				truncated: false,
			});
			expect(archivedFull?.raw).toContain("归档样例正文");
			expect(await repo.readFullSpec("specs/not-exists.md")).toBeUndefined();
			await expect(repo.readFullSpec("../secrets.md")).rejects.toThrow("specs/");
		} finally {
			rmSync(isolatedRoot, { recursive: true, force: true });
		}
	});
});

describe("纯机械病灶筛选与体检提示(extractMechanicalTidyTargets / summarizeSpecHealthBanner)", () => {
	it("仅纳入 5 条无损纯机械规则,排除 invalid-stage 与其它非机械规则,并跳过携带阻断 error 或非法路径的文件", () => {
		expect([...MECHANICAL_SPEC_LINT_RULES].sort()).toEqual([
			"ascii-tree",
			"dead-link",
			"frontmatter-error",
			"hardcoded-line-ref",
			"unindexed-spec",
		]);

		const oversizedWithLineRef = [
			"---",
			"title: 超红线且含行号",
			"stages: [observe]",
			"---",
			"参考 `src/orchestrator.ts:120`",
			...Array.from({ length: 405 }, (_, idx) => `第 ${idx + 1} 行内容`),
		].join("\n");

		const report = lintSpecs(
			[
				{
					path: "specs/index.md",
					content: [
						"# 索引",
						"- [坏链接](./a-dead-link.md)",
						"- [行号](./b-line-ref.md)",
						"- [目录树](./c-tree.md)",
						"- [非法阶段](./d-invalid-stage.md)",
						"- [超红线](./e-oversized.md)",
						"- [未知项目](./f-unknown-project.md)",
						"- [重复标题1](./g-dup-1.md)",
						"- [重复标题2](./g-dup-2.md)",
					].join("\n"),
				},
				{
					path: "specs/a-dead-link.md",
					content: "---\ntitle: 断链样例\nstages: [analyze]\n---\n见 [缺失](./missing.md)\n",
				},
				{
					path: "specs/b-line-ref.md",
					content: "---\ntitle: 行号样例\nstages: [observe]\n---\n看 `apps/release-agent/src/specs.ts:42-50`\n",
				},
				{
					path: "specs/c-tree.md",
					content: "---\ntitle: 目录树样例\nstages: [observe]\n---\n├── a/\n├── b/\n└── c/\n",
				},
				{
					path: "specs/d-invalid-stage.md",
					content: "---\ntitle: 非法阶段且含行号\nstages: [deploy]\n---\n看 `apps/release-agent/src/specs.ts:10`\n",
				},
				{
					path: "specs/e-oversized.md",
					content: oversizedWithLineRef,
				},
				{
					path: "specs/f-unknown-project.md",
					content: "---\ntitle: 未知项目\nstages: [analyze]\nprojects: [g/decommissioned]\n---\n仅未知项目告警。\n",
				},
				{
					path: "specs/g-dup-1.md",
					content: "---\ntitle: 同名标题\nstages: [analyze]\n---\n正文 1\n",
				},
				{
					path: "specs/g-dup-2.md",
					content: "---\ntitle: 同名标题\nstages: [analyze]\n---\n正文 2\n",
				},
				{
					path: "specs/h-unindexed.md",
					content: "---\ntitle: 未入索引\nstages: [observe]\n---\n尚未加入索引。\n",
				},
				{
					path: "specs/中文路径.md",
					content: "---\ntitle: 非法路径\nstages: [observe]\n---\n含行号 `src/a.ts:10`\n",
				},
			],
			{ projects: ["g/active"] },
		);

		// 限量 maxFiles=3: 含 error 的 specs/a-dead-link.md 排第一,随后按字典序取 b-line-ref、c-tree
		const capped = extractMechanicalTidyTargets(report, 3);
		expect(capped.targets).toEqual(["specs/a-dead-link.md", "specs/b-line-ref.md", "specs/c-tree.md"]);
		expect(capped.findings.every((item) => capped.targets.includes(item.file))).toBe(true);
		expect(capped.skippedFiles).toEqual(["specs/d-invalid-stage.md", "specs/e-oversized.md", "specs/中文路径.md"]);

		// 放宽上限时 unindexed-spec 映射到 specs/index.md,且绝不纳入 invalid-stage/unknown-project/duplicate-title/size-budget
		const full = extractMechanicalTidyTargets(report, 10);
		expect(full.targets).toEqual(["specs/a-dead-link.md", "specs/b-line-ref.md", "specs/c-tree.md", "specs/index.md"]);
		expect(full.findings.some((item) => item.rule === "unindexed-spec" && item.file === "specs/h-unindexed.md")).toBe(
			true,
		);
		expect(full.findings.some((item) => item.file === "specs/中文路径.md")).toBe(false);

		const banner = summarizeSpecHealthBanner(report);
		expect(banner).toContain("纯机械病灶");
		expect(banner).toContain("specs/a-dead-link.md");
	});

	it("specs/index.md 自身超过红线时跳过 unindexed-spec,纯非机械问题时不产出机械清理目标", () => {
		const bigIndex = ["# 索引", ...Array.from({ length: 405 }, (_, i) => `说明行 ${i}`)].join("\n");
		const report = lintSpecs(
			[
				{ path: "specs/index.md", content: bigIndex },
				{ path: "specs/only-non-mech.md", content: "---\ntitle: 非机械项\nstages: [deploy]\n---\n正文\n" },
			],
			{ projects: ["g/active"] },
		);
		const plan = extractMechanicalTidyTargets(report, 3);
		expect(plan.targets).toEqual([]);
		expect(plan.skippedFiles).toContain("specs/index.md");
		const banner = summarizeSpecHealthBanner(report);
		expect(banner).toBeDefined();
		expect(banner).not.toContain("纯机械病灶");
	});

	it("rejectMechanicalWarnings 拒绝覆盖已健康文件,且修 specs/index.md 断链时禁止丢失既有有效活跃链接", async () => {
		const isolatedRoot = mkdtempSync(join(tmpdir(), "ra-specs-mech-gate-"));
		try {
			const isolatedRemote = join(isolatedRoot, "remote.git");
			execSync(`git init --bare -b main "${isolatedRemote}"`, { stdio: "ignore" });
			const seed = join(isolatedRoot, "seed");
			execSync(`git clone -q "${isolatedRemote}" "${seed}"`, { stdio: "ignore" });
			execSync('git -c user.name=t -c user.email=t@t commit --allow-empty -q -m "init"', { cwd: seed });
			execSync("git push -q origin HEAD:main", { cwd: seed });

			const repo = new SpecRepo(join(isolatedRoot, "clone"), isolatedRemote, "main", "token");
			await repo.sync();
			const healthy = await repo.commitSpecWithReport({
				path: "specs/healthy.md",
				content: "---\ntitle: 健康规范\nstages: [observe]\n---\n已无机械病灶。\n",
				reason: "初始化健康规范",
				expectedRevision: "none",
			});
			// 已健康文件在 rejectMechanicalWarnings 下拒绝无关覆写
			await expect(
				repo.commitSpecWithReport({
					path: "specs/healthy.md",
					content: "---\ntitle: 健康规范\nstages: [observe]\n---\n无关改写。\n",
					reason: "测试健康文件保护",
					expectedRevision: healthy.revision,
					rejectMechanicalWarnings: true,
				}),
			).rejects.toThrow("当前已无待修纯机械病灶");

			// 通过 seed 写入同时含断链与有效链接的 specs/index.md
			execSync("git pull --rebase -q origin main", { cwd: seed });
			writeFileSync(
				join(seed, "specs", "index.md"),
				"# 索引\n- [健康规范](./healthy.md)\n- [已失效](./missing.md)\n",
				"utf8",
			);
			execSync("git add .", { cwd: seed });
			execSync('git -c user.name=t -c user.email=t@t commit -q -m "broken index"', { cwd: seed });
			execSync("git push -q origin HEAD:main", { cwd: seed });
			await repo.sync();
			const idxBefore = await repo.readSpec("specs/index.md");
			expect(idxBefore).toBeDefined();

			// 仅删断链但同时漏掉 ./healthy.md → 被门禁拒绝
			await expect(
				repo.commitSpecWithReport({
					path: "specs/index.md",
					content: "# 索引\n",
					reason: "误删有效索引测试",
					expectedRevision: idxBefore?.revision,
					rejectMechanicalWarnings: true,
				}),
			).rejects.toThrow("不允许丢失既有有效活跃索引链接");

			// 保留 ./healthy.md 并删掉 ./missing.md → 顺利提交
			const fixed = await repo.commitSpecWithReport({
				path: "specs/index.md",
				content: "# 索引\n- [健康规范](./healthy.md)\n",
				reason: "仅清理失效断链",
				expectedRevision: idxBefore?.revision,
				rejectMechanicalWarnings: true,
			});
			expect(fixed.commit).toMatch(/^[0-9a-f]{7,}$/);
		} finally {
			rmSync(isolatedRoot, { recursive: true, force: true });
		}
	});
});
