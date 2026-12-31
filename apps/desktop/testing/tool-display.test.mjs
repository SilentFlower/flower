import assert from "node:assert/strict";
import test from "node:test";
import { describeToolCall, shortPath } from "../workbench/tool-display.mjs";

const asset = `attachment:${"a".repeat(64)}`;
const names = (id) => (id === `asset:${"a".repeat(64)}` ? "预算.xlsx" : undefined);

test("工具目标取路径参数，附件编号显示为附件名", () => {
	assert.equal(describeToolCall("read_text_file", { path: "资料\\说明.txt" }, names), "资料/说明.txt");
	assert.equal(describeToolCall("inspect_excel", { path: asset }, names), "预算.xlsx");
	assert.equal(describeToolCall("inspect_excel", { path: `attachment:${"b".repeat(64)}` }, names), "对话附件");
	assert.equal(describeToolCall("analyze_excel", { path: "orders.xlsx", sheet: " 明细 " }, names), "orders.xlsx · 明细");
	assert.equal(describeToolCall("list_workspace", { directory: "." }, names), "工作区");
	assert.equal(describeToolCall("list_workspace", { directory: "报表/2026" }, names), "报表/2026");
	assert.equal(
		describeToolCall("write_report", { markdown: "很长的正文".repeat(1000), input: asset }, names),
		"预算.xlsx",
	);
	assert.equal(describeToolCall("write_report", { markdown: "正文" }, names), undefined);
	assert.equal(describeToolCall("unknown_tool", { path: "" }, names), undefined);
	assert.equal(describeToolCall("read_text_file", null, names), undefined);
});

test("子代理工具写明派发数量或标题，控制动作写明操作", () => {
	assert.equal(describeToolCall("subagent", { tasks: [{}, {}] }, names), "派出 2 个子代理");
	assert.equal(describeToolCall("subagent", { agent: "scout", title: " 读行动项 " }, names), "派出子代理：读行动项");
	assert.equal(describeToolCall("subagent", { agent: "worker" }, names), "派出子代理：worker");
	assert.equal(describeToolCall("subagent", { action: "wait" }, names), "等待子代理");
	assert.equal(describeToolCall("subagent", { action: "unknown" }, names), undefined);
});

test("命令、搜索与命令管理写明内容；命令保留换行，带模型写的一句说明", () => {
	assert.deepEqual(
		describeToolCall("run_command", { command: " cd src\nnpm test ", description: " 跑一遍\n单测 " }, names),
		{ target: "cd src\nnpm test", label: "跑一遍 单测" },
	);
	assert.deepEqual(
		describeToolCall("run_command", { command: "npm run dev", background: true, description: "" }, names),
		{
			target: "后台：npm run dev",
		},
	);
	const long = describeToolCall("run_command", { command: "x".repeat(2000), background: true }, names).target;
	assert.ok(Array.from(long).length <= 1000 && long.endsWith("…"), "不超过运行时保留的 1000 字，截断时看得出");
	assert.equal(describeToolCall("run_command", { description: "只有说明" }, names), undefined);
	const wordy = describeToolCall("run_command", { command: "ls", description: "长".repeat(200) }, names);
	assert.equal(wordy.label, "长".repeat(60));
	assert.equal(
		describeToolCall("search_files", { pattern: "TODO", path: "src", glob: "*.ts" }, names),
		"TODO · src · *.ts",
	);
	assert.equal(describeToolCall("find_files", { pattern: "*.md" }, names), "*.md");
	assert.equal(describeToolCall("command_job", { action: "read", id: "1a2b3c4d" }, names), "读取命令输出 1a2b3c4d");
	assert.equal(describeToolCall("command_job", { action: "stop", id: "1a2b3c4d" }, names), "停止命令 1a2b3c4d");
	assert.equal(describeToolCall("command_job", { action: "list" }, names), "查看命令");
	assert.equal(describeToolCall("edit_file", { path: "src/a.ts", edits: [] }, names), "src/a.ts");
});

test("长路径保留末尾文件名", () => {
	const path = `${"目录/".repeat(60)}结果.md`;
	const short = shortPath(path);
	assert.equal(Array.from(short).length, 120);
	assert.ok(short.startsWith("…"));
	assert.ok(short.endsWith("/结果.md"));
	assert.equal(shortPath("a/b.md"), "a/b.md");
});

test("记忆工具写明操作，内容截到 40 字", () => {
	const names = () => undefined;
	assert.equal(describeToolCall("memory", { action: "save", text: "金额/日期用全称" }, names), "记住 · 金额/日期用全称");
	assert.equal(
		describeToolCall("memory", { action: "save", text: "字".repeat(50) }, names),
		`记住 · ${"字".repeat(40)}`,
	);
	assert.equal(
		describeToolCall("memory", { action: "update", entry: "w2", text: "日期写全" }, names),
		"更新记忆 w2 · 日期写全",
	);
	assert.equal(describeToolCall("memory", { action: "forget", entry: "g1" }, names), "忘记 g1");
	assert.equal(describeToolCall("memory", { action: "search", query: "预算表" }, names), "搜索记忆 · 预算表");
	assert.equal(describeToolCall("memory", { action: "read", conversation: "x" }, names), "读取以前的会话");
});

test("参考资料工具写明搜索的关键词，或读取的资料与位置", () => {
	assert.equal(describeToolCall("knowledge", { query: "退货 政策" }), "搜索资料 · 退货 政策");
	assert.equal(describeToolCall("knowledge", { query: "字".repeat(50) }), `搜索资料 · ${"字".repeat(40)}`);
	assert.equal(describeToolCall("knowledge", { document: "手册.pdf" }), "手册.pdf");
	assert.equal(describeToolCall("knowledge", { document: "手册.pdf", offset: 1200 }), "手册.pdf · 位置 1200");
	assert.equal(describeToolCall("knowledge", {}), undefined);
});

test("交给伙伴写明伙伴的名字与交代的事首行", () => {
	assert.equal(
		describeToolCall("ask_partner", { partner: "执行", task: "把 a.txt 改成 B\n改完告诉我" }),
		"执行：把 a.txt 改成 B",
	);
	assert.equal(describeToolCall("ask_partner", { partner: "执行", task: "字".repeat(70) }), `执行：${"字".repeat(60)}`);
	assert.equal(describeToolCall("ask_partner", { partner: "执行" }), "执行");
	assert.equal(describeToolCall("ask_partner", { task: "改" }), undefined);
});
