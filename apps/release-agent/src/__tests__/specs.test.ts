/**
 * specs.ts 单元测试
 *
 * 覆盖:front matter 解析、glob、发现器的排除与打分(AC9 的"命中的 MR 会加载"),
 * 以及 SpecRepo 用本地裸仓库验证提交推送与路径校验。
 */

import { execSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { globToRegExp, parseFrontMatter, parseSpec, routeSpecs, type Spec, SpecRepo } from "../specs.js";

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
	it("解析扁平字段和数组", () => {
		const { data, body } = parseFrontMatter(toolboxSpec);
		expect(data.title).toBe("toolbox 底座过期需先重发底座");
		expect(data.jobs).toEqual(["deploy-submit-toolbox"]);
		expect(body.trim()).toBe("底座摘要校验标黄时先重发底座。");
	});

	it("缺少 title 时报错", () => {
		expect(() => parseSpec("specs/a.md", "---\nstages: [analyze]\n---\n正文")).toThrow("title");
	});
});

describe("globToRegExp", () => {
	it("支持 ** 和 *", () => {
		expect(globToRegExp("toolbox/**").test("toolbox/a/b.py")).toBe(true);
		expect(globToRegExp("**/application-prod.yml").test("app/src/main/resources/application-prod.yml")).toBe(true);
		expect(globToRegExp("**/application-prod.yml").test("application-prod.yml")).toBe(true);
		expect(globToRegExp("src/*.ts").test("src/a/b.ts")).toBe(false);
	});
});

describe("routeSpecs", () => {
	const specs: Spec[] = [
		parseSpec("specs/toolbox.md", toolboxSpec),
		parseSpec(
			"specs/config.md",
			"---\ntitle: 配置开关走 application-prod.yml\npaths: [**/application-prod.yml]\n---\n正文",
		),
		parseSpec("specs/general.md", "---\ntitle: 通用经验\n---\n正文"),
		parseSpec("specs/other.md", "---\ntitle: 别的仓库\nprojects: [g/other]\n---\n正文"),
	];

	it("按阶段、仓库、job 命中并排序", () => {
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
});

describe("SpecRepo", () => {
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

	it("提交 spec 并推送到远端,之后能加载", async () => {
		const repo = new SpecRepo(join(root, "clone"), remote, "main", "token");
		await repo.sync();
		const commit = await repo.commitSpec({ path: "specs/toolbox.md", content: toolboxSpec, reason: "记录底座经验" });
		expect(execSync(`git --git-dir ${remote} rev-parse main`, { encoding: "utf8" }).trim()).toBe(commit);
		const loaded = await repo.load();
		expect(loaded.specs.map((spec) => spec.title)).toEqual(["toolbox 底座过期需先重发底座"]);
	});

	it("拒绝 specs/ 以外的路径和缺 title 的内容", async () => {
		const repo = new SpecRepo(join(root, "clone"), remote, "main", "token");
		await expect(repo.commitSpec({ path: "config/release-agent.json", content: "{}", reason: "x" })).rejects.toThrow(
			"specs/",
		);
		await expect(repo.commitSpec({ path: "specs/../x.md", content: toolboxSpec, reason: "x" })).rejects.toThrow("specs/");
		await expect(repo.commitSpec({ path: "specs/bad.md", content: "没有 front matter", reason: "x" })).rejects.toThrow(
			"title",
		);
	});
});
