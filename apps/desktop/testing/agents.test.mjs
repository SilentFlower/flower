import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { agentRuntime, builtinAgents, createAgents, parseAgent } from "../workbench/agents.mjs";
import { claudeSkillSources } from "../workbench/skill-sources.mjs";
import { approveWorkspace } from "../workbench/workspace.mjs";

const agentFile = (name, description, extra = "", body = "按要求完成。\n") =>
	`---\nname: ${name}\ndescription: ${description}\n${extra}---\n${body}`;

async function setup(t) {
	const temporary = await mkdtemp(join(tmpdir(), "flower-agents-"));
	t.after(() => rm(temporary, { recursive: true, force: true, maxRetries: 3 }));
	const profile = join(temporary, "profile");
	const project = join(temporary, "project");
	await Promise.all([mkdir(profile), mkdir(project)]);
	return {
		temporary,
		profile,
		project,
		agents: createAgents({ directory: profile }),
		workspace: await approveWorkspace(project),
	};
}

/**
 * 按 0.1.14 留下的格式写入个人角色与设置：Flower 里已不能新建个人角色，但已有的要照常加载。
 * @param {string} profile 资料目录
 * @param {object[]} personal 个人角色 { file, text, origin? }
 * @param {object} [settings] index.json 的 settings
 * @returns {Promise<void>} 写入完成
 */
async function seedIndex(profile, personal, settings = {}) {
	const root = join(profile, "agents");
	await mkdir(root, { recursive: true });
	for (const { file, text } of personal) await writeFile(join(root, file), text);
	await writeFile(
		join(root, "index.json"),
		JSON.stringify({
			version: 1,
			personal: personal.map(({ file, origin }) => ({ file, ...(origin && { origin }) })),
			settings,
		}),
	);
}

test("解析 Claude Code 格式：工具范围按 tools 与 disallowedTools 换算，名称、说明与正文校验", () => {
	assert.deepEqual(parseAgent(agentFile("code-reviewer", "审查代码", "tools: Read, Grep, Glob\n")), {
		name: "code-reviewer",
		description: "审查代码",
		prompt: "按要求完成。",
		scope: { write: false, web: false, mcp: false },
	});
	// 没写 tools 为全部工具；数组写法与 mcp__ 前缀同样识别。
	assert.deepEqual(parseAgent(agentFile("all", "全部")).scope, { write: true, web: true, mcp: true });
	assert.deepEqual(parseAgent(agentFile("list", "数组", "tools:\n  - Read\n  - Bash\n  - mcp__github__get\n")).scope, {
		write: true,
		web: false,
		mcp: true,
	});
	assert.deepEqual(parseAgent(agentFile("deny", "禁用写入", "disallowedTools: Write, WebFetch\n")).scope, {
		write: false,
		web: false,
		mcp: true,
	});
	// 多行说明折叠为一行；其他 Claude Code 字段不影响解析。
	assert.equal(
		parseAgent(agentFile("multi", "|\n  第一行\n  第二行", "model: sonnet\ncolor: blue\n")).description,
		"第一行 第二行",
	);
	assert.throws(() => parseAgent(agentFile("Code Reviewer", "说明")), /小写英文、数字和连字符/);
	assert.throws(() => parseAgent(agentFile("empty", "说明", "", "\n")), /提示词正文不能为空/);
	assert.throws(() => parseAgent("没有头部"), /YAML 头部/);
	assert.throws(() => parseAgent(agentFile("bad", "说明", "tools: 3\n")), /tools 须为/);
	assert.throws(() => parseAgent(agentFile("long", "说明", "", "长".repeat(16001))), /最多 16000 个字符/);
});

test("内置、个人与工作区合并：工作区覆盖个人，停用与无法读取的不参与，模型与启停记在 Flower 里", async (t) => {
	const { profile, project, agents, workspace } = await setup(t);
	const initial = await agents.list(workspace);
	assert.deepEqual(
		initial.agents.map(({ ref, label, scope }) => [ref, label, scope.write]),
		builtinAgents.map(({ name, label, scope }) => [`builtin:${name}`, label, scope.write]),
	);
	assert.deepEqual(initial.runtime, { maxConcurrent: 4, timeoutMinutes: 30, background: true });

	// 0.1.14 建的个人角色（含从 Claude Code 同步来的）照常加载，模型记在 Flower 里。
	const model = { serviceId: "svc", modelId: "fast" };
	const file = "0f3a6b1e-2c4d-4e5f-8a9b-0c1d2e3f4a5b.md";
	await seedIndex(
		profile,
		[
			{
				file,
				text: agentFile("code-reviewer", "审查改动", "tools: Read, Grep, Glob, WebFetch, WebSearch\n", "逐项审查。\n"),
				origin: { source: "本机", path: "/home/user/.claude/agents/code-reviewer.md" },
			},
		],
		{ [`personal:${file}`]: { model } },
	);
	const created = (await agents.list(workspace)).agents.find(({ ref }) => ref === `personal:${file}`);
	assert.deepEqual([created.place, created.model, created.origin], ["personal", model, { source: "本机" }]);
	assert.deepEqual(created.scope, { write: false, web: true, mcp: false });

	// 工作区文件不经导入即生效，同名覆盖个人角色。
	await mkdir(join(project, ".claude", "agents"), { recursive: true });
	await writeFile(join(project, ".claude", "agents", "code-reviewer.md"), agentFile("code-reviewer", "工作区版本"));
	await writeFile(join(project, ".claude", "agents", "broken.md"), "坏文件");
	const merged = (await agents.list(workspace)).agents;
	const byRef = (ref) => merged.find((entry) => entry.ref === ref);
	assert.equal(byRef("project:code-reviewer.md").description, "工作区版本");
	assert.equal(byRef(created.ref).shadowedBy, "workspace");
	assert.match(byRef("project:broken.md").error, /YAML 头部/);
	const effective = await agents.effective(workspace);
	assert.deepEqual(
		effective.map(({ name, place }) => [name, place]),
		[
			["code-reviewer", "project"],
			["scout", "builtin"],
			["reviewer", "builtin"],
			["worker", "builtin"],
		],
	);
	assert.deepEqual(
		(await agents.effective(workspace, { readOnly: true })).map(({ name }) => name),
		["scout", "reviewer"],
	);
	// 没有工作区时只有个人与内置。
	assert.equal((await agents.effective()).find(({ name }) => name === "code-reviewer").description, "审查改动");

	// 停用工作区角色后个人角色重新生效；文件不变。
	await agents.setEnabled(workspace, "project:code-reviewer.md", false);
	const reviewer = (await agents.effective(workspace)).find(({ name }) => name === "code-reviewer");
	assert.deepEqual([reviewer.place, reviewer.model], ["personal", model]);
	assert.equal(
		await readFile(join(project, ".claude", "agents", "code-reviewer.md"), "utf8"),
		agentFile("code-reviewer", "工作区版本"),
	);

	// 内置角色：停用后不交给模型；改模型；0.1.14 留下的提示词覆盖照常生效，改模型时保留，恢复默认后还原。
	await agents.setEnabled(workspace, "builtin:reviewer", false);
	assert.ok(!(await agents.effective(workspace)).some(({ name }) => name === "reviewer"));
	// 覆盖的提示词是多行的：记录照样能读回，换行不能被当成非法字符。
	const lines = "只改测试。\n\n1. 先跑一遍\n2. 再改";
	const index = JSON.parse(await readFile(join(profile, "agents", "index.json"), "utf8"));
	index.settings["builtin:worker"] = { prompt: lines };
	await writeFile(join(profile, "agents", "index.json"), JSON.stringify(index));
	const worker = await agents.update(workspace, "builtin:worker", { model });
	assert.deepEqual([worker.promptOverridden, worker.model], [true, model]);
	assert.equal((await agents.effective(workspace)).find(({ name }) => name === "worker").prompt, lines);
	const detail = await agents.detail(workspace, "builtin:worker");
	assert.equal(detail.defaultPrompt, builtinAgents[2].prompt);
	// 表单不再收提示词：多传的 prompt 不会改写覆盖。
	await agents.update(workspace, "builtin:worker", { model, prompt: "改写" });
	assert.equal((await agents.effective(workspace)).find(({ name }) => name === "worker").prompt, lines);
	await assert.rejects(agents.update(workspace, "builtin:worker", { model, resetPrompt: "是" }), /是否恢复默认提示词/);
	await agents.update(workspace, "builtin:worker", { model, resetPrompt: true });
	const restored = (await agents.list(workspace)).agents.find(({ ref }) => ref === "builtin:worker");
	assert.deepEqual([restored.promptOverridden, restored.model], [undefined, model]);
	assert.equal(
		(await agents.effective(workspace)).find(({ name }) => name === "worker").prompt,
		builtinAgents[2].prompt,
	);
	await agents.update(workspace, "builtin:worker", { model: null });
	assert.equal((await agents.list(workspace)).agents.find(({ ref }) => ref === "builtin:worker").model, undefined);
	// 个人与工作区角色不能在 Flower 里编辑。
	await assert.rejects(agents.update(workspace, created.ref, { model: null }), /不能在 Flower 里编辑/);
	await assert.rejects(agents.update(workspace, "project:code-reviewer.md", { model: null }), /不能在 Flower 里编辑/);
	await assert.rejects(agents.remove(workspace, "builtin:worker"), /不能在 Flower 里删除/);
	await assert.rejects(agents.remove(workspace, "project:code-reviewer.md"), /不能在 Flower 里删除/);
	await agents.remove(workspace, created.ref);
	assert.ok(!(await agents.list(workspace)).agents.some(({ ref }) => ref === created.ref));
});

test("工作区角色按文件实时读取：修改时间与大小变化后重新读取，Flower 不改写文件", async (t) => {
	const { project, agents, workspace } = await setup(t);
	const folder = join(project, ".claude", "agents");
	await mkdir(folder, { recursive: true });
	const file = join(folder, "writer.md");
	const original = agentFile("writer", "写文档", "tools: Read, Edit, mcp__docs__search\nmodel: sonnet\ncolor: green\n");
	await writeFile(file, original);
	const writer = () => agents.effective(workspace).then((roles) => roles.find(({ name }) => name === "writer"));
	assert.deepEqual((await writer()).scope, { write: true, web: false, mcp: true });
	await agents.setEnabled(workspace, "project:writer.md", false);
	assert.equal(await writer(), undefined);
	await agents.setEnabled(workspace, "project:writer.md", true);
	assert.equal(await readFile(file, "utf8"), original);
	// 修改时间与大小变化后重新读取，缓存不返回旧内容。
	await writeFile(file, agentFile("writer", "写文档和说明", "tools: Read, Grep, Glob, WebFetch, WebSearch\n"));
	await utimes(file, new Date(), new Date(Date.now() + 5000));
	const updated = await writer();
	assert.deepEqual([updated.description, updated.scope], ["写文档和说明", { write: false, web: true, mcp: false }]);
});

test("运行策略校验与保存；从 Claude Code 只同步技能，不扫描 agent 文件", async (t) => {
	const { temporary, agents } = await setup(t);
	assert.throws(() => agentRuntime({ maxConcurrent: 5, timeoutMinutes: 30, background: true }), /1 到 4/);
	assert.throws(() => agentRuntime({ maxConcurrent: 2, timeoutMinutes: 45, background: true }), /10、30、60 或 120/);
	assert.deepEqual(await agents.setRuntime({ maxConcurrent: 1, timeoutMinutes: 10, background: false }), {
		maxConcurrent: 1,
		timeoutMinutes: 10,
		background: false,
	});
	const current = await agents.current();
	assert.deepEqual(current.runtime, { maxConcurrent: 1, timeoutMinutes: 10, background: false });
	assert.deepEqual(
		current.roles.map(({ name }) => name),
		(await agents.effective()).map(({ name }) => name),
	);

	const home = join(temporary, "home");
	await mkdir(join(home, ".claude", "agents"), { recursive: true });
	await mkdir(join(home, ".claude", "skills", "lint"), { recursive: true });
	await writeFile(join(home, ".claude", "agents", "researcher.md"), agentFile("researcher", "查资料"));
	const rows = await claudeSkillSources({ home, platform: "linux" });
	assert.deepEqual(
		rows.map(({ directory, file }) => [directory?.slice(home.length + 1), file]),
		[[join(".claude", "skills", "lint"), undefined]],
	);
});
