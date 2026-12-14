import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { agentRuntime, builtinAgents, createAgents, parseAgent, toolScope, toolsText } from "../workbench/agents.mjs";
import { agentPreview, claudeSkillSources, sourceKey } from "../workbench/skill-sources.mjs";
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
		project,
		agents: createAgents({ directory: profile }),
		workspace: await approveWorkspace(project),
	};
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
	// 写回的 tools 再读回得到同一范围。
	for (const scope of [
		{ write: false, web: false, mcp: false },
		{ write: true, web: true, mcp: true },
		{ write: false, web: true, mcp: false },
	])
		assert.deepEqual(toolScope(toolsText(scope).split(", ")), scope);
});

test("内置、个人与工作区合并：工作区覆盖个人，停用与无法读取的不参与，模型与启停记在 Flower 里", async (t) => {
	const { project, agents, workspace } = await setup(t);
	const initial = await agents.list(workspace);
	assert.deepEqual(
		initial.agents.map(({ ref, label, scope }) => [ref, label, scope.write]),
		builtinAgents.map(({ name, label, scope }) => [`builtin:${name}`, label, scope.write]),
	);
	assert.deepEqual(initial.runtime, { maxConcurrent: 4, timeoutMinutes: 30, background: true });

	const model = { serviceId: "svc", modelId: "fast" };
	const created = await agents.create("personal", {
		name: "code-reviewer",
		description: "审查改动",
		prompt: "逐项审查。",
		scope: { write: false, web: true, mcp: false },
		model,
	});
	assert.equal(created.place, "personal");
	assert.deepEqual(created.model, model);
	await assert.rejects(
		agents.create("personal", { name: "code-reviewer", description: "重名", prompt: "x", scope: created.scope }),
		/已有同名的个人子代理/,
	);
	await assert.rejects(
		agents.create("personal", { name: "审查", description: "说明", prompt: "x", scope: created.scope }),
		/小写英文/,
	);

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

	// 内置角色：停用后不交给模型；改提示词与模型，恢复默认后还原；改回原文等同恢复。
	await agents.setEnabled(workspace, "builtin:reviewer", false);
	assert.ok(!(await agents.effective(workspace)).some(({ name }) => name === "reviewer"));
	// 覆盖的提示词是多行的：记录照样能读回，换行不能被当成非法字符。
	const lines = "只改测试。\n\n1. 先跑一遍\n2. 再改";
	const worker = await agents.update(workspace, "builtin:worker", { prompt: lines, model });
	assert.deepEqual([worker.promptOverridden, worker.model], [true, model]);
	assert.equal((await agents.effective(workspace)).find(({ name }) => name === "worker").prompt, lines);
	assert.equal((await agents.list(workspace)).agents.find(({ ref }) => ref === "builtin:worker").promptOverridden, true);
	const detail = await agents.detail(workspace, "builtin:worker");
	assert.equal(detail.defaultPrompt, builtinAgents[2].prompt);
	// 「恢复默认」把缺省提示词填回表单后保存，与缺省相同即不再记为覆盖。
	await agents.update(workspace, "builtin:worker", { prompt: builtinAgents[2].prompt, model });
	assert.equal(
		(await agents.effective(workspace)).find(({ name }) => name === "worker").prompt,
		builtinAgents[2].prompt,
	);
	await agents.update(workspace, "builtin:worker", { prompt: builtinAgents[2].prompt, model: null });
	assert.equal((await agents.list(workspace)).agents.find(({ ref }) => ref === "builtin:worker").model, undefined);
	await assert.rejects(agents.remove(workspace, "builtin:worker"), /不能在 Flower 里删除/);
	await assert.rejects(agents.remove(workspace, "project:code-reviewer.md"), /不能在 Flower 里删除/);
	await agents.remove(workspace, created.ref);
	assert.ok(!(await agents.list(workspace)).agents.some(({ ref }) => ref === created.ref));
});

test("编辑保留未知字段，范围变化才重写 tools；新建到工作区与复制为个人", async (t) => {
	const { project, agents, workspace } = await setup(t);
	const folder = join(project, ".claude", "agents");
	await mkdir(folder, { recursive: true });
	const file = join(folder, "writer.md");
	await writeFile(
		file,
		agentFile("writer", "写文档", "tools: Read, Edit, mcp__docs__search\nmodel: sonnet\ncolor: green\n"),
	);
	const input = {
		name: "writer",
		description: "写文档和说明",
		prompt: "只写 docs 目录。",
		scope: { write: true, web: false, mcp: true },
		model: null,
	};
	await agents.update(workspace, "project:writer.md", input);
	let text = await readFile(file, "utf8");
	assert.match(text, /tools: Read, Edit, mcp__docs__search/);
	assert.match(text, /model: sonnet\ncolor: green/);
	assert.match(text, /description: 写文档和说明/);
	assert.ok(text.endsWith("---\n只写 docs 目录。\n"));
	// 修改时间与大小变化后重新读取，缓存不返回旧内容。
	await utimes(file, new Date(), new Date(Date.now() + 5000));
	await agents.update(workspace, "project:writer.md", { ...input, scope: { write: false, web: true, mcp: false } });
	text = await readFile(file, "utf8");
	assert.match(text, /tools: Read, Grep, Glob, WebFetch, WebSearch/);
	assert.deepEqual((await agents.effective(workspace)).find(({ name }) => name === "writer").scope, {
		write: false,
		web: true,
		mcp: false,
	});

	const made = await agents.create(workspace, { ...input, name: "planner", description: "排计划" });
	assert.equal(made.ref, "project:planner.md");
	assert.deepEqual(parseAgent(await readFile(join(folder, "planner.md"), "utf8")).scope, input.scope);
	await assert.rejects(agents.create(workspace, { ...input, name: "planner" }), /工作区已有同名子代理/);
	const copied = await agents.copyToPersonal(workspace, "project:planner.md");
	assert.equal(copied.place, "personal");
	assert.equal(copied.shadowedBy, undefined);
	assert.equal((await agents.list(workspace)).agents.find(({ ref }) => ref === copied.ref).shadowedBy, "workspace");
});

test("运行策略校验与保存；从 Claude Code 同步 agent 文件", async (t) => {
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
	const folder = join(home, ".claude", "agents");
	await mkdir(folder, { recursive: true });
	await writeFile(join(folder, "researcher.md"), agentFile("researcher", "查资料", "tools: Read, Grep, WebSearch\n"));
	await writeFile(join(folder, "taken.md"), agentFile("taken", "同名"));
	await writeFile(join(folder, "bad.md"), "坏文件");
	await writeFile(join(folder, "notes.txt"), "不是 agent");
	await agents.create("personal", {
		name: "taken",
		description: "已有",
		prompt: "x",
		scope: { write: false, web: false, mcp: false },
	});
	const rows = await claudeSkillSources({ home, platform: "linux" });
	assert.deepEqual(
		rows.filter(({ file }) => file).map(({ file }) => file.slice(folder.length + 1)),
		["bad.md", "researcher.md", "taken.md"],
	);
	const researcher = join(folder, "researcher.md");
	let preview = await agentPreview(rows, await agents.syncState());
	const status = (name) => preview.find((row) => row.name === name);
	assert.deepEqual([status("researcher").status, status("researcher").key], ["new", sourceKey(researcher)]);
	assert.equal(status("taken").status, "conflict");
	assert.equal(status("bad").status, "invalid");

	const first = await agents.syncFrom(researcher, "本机");
	assert.equal(first.updated, false);
	assert.deepEqual(first.agent.scope, { write: false, web: true, mcp: false });
	assert.deepEqual(first.agent.origin, { source: "本机" });
	preview = await agentPreview(rows, await agents.syncState());
	assert.equal(status("researcher").status, "synced");
	await writeFile(researcher, agentFile("researcher", "查资料（新版）", "tools: Read\n"));
	const second = await agents.syncFrom(researcher, "本机");
	assert.deepEqual(
		[second.updated, second.agent.description, second.agent.ref],
		[true, "查资料（新版）", first.agent.ref],
	);
});
