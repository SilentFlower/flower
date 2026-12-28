import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { createDirectFolders, directId, folderName } from "../workbench/direct-chat.mjs";
import { fileTools } from "../workbench/file-tools.mjs";
import {
	checkRoot,
	ensureRoot,
	listWorkspaceEntries,
	unopened,
	workspaceFiles,
	workspaceTools,
} from "../workbench/workspace.mjs";
import { createEntry, searchWorkspace } from "../workbench/workspace-files.mjs";
import { gitChanges, gitRepositories, trackedFiles } from "../workbench/workspace-git.mjs";

const gone = (path) => assert.rejects(stat(path), { code: "ENOENT" });
async function fixture(t, options = {}) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "flower-direct-")));
	t.after(() => rm(root, { recursive: true, force: true }));
	const documents = join(root, "文档");
	await mkdir(documents);
	const state = { custom: undefined };
	const folders = createDirectFolders({
		documents: () => documents,
		product: "Flower",
		fallback: join(root, "资料", "对话文件"),
		custom: () => state.custom,
		platform: "linux",
		now: () => new Date(2026, 11, 28, 9),
		...options,
	});
	return { root, documents, folders, state };
}

test("文件夹名：去掉系统不允许的字符、保留名与首尾的点，太长的截断，空的用「对话」", () => {
	assert.equal(folderName("做一份 PPT：季度/总结?\n第二行"), "做一份 PPT：季度 总结 第二行");
	assert.equal(folderName("  ..隐藏.. "), "隐藏");
	for (const name of ["", "???", "CON", "nul.txt", "..", undefined])
		assert.equal(folderName(name), "对话", String(name));
	assert.equal([...folderName("长".repeat(100))].length, 40);
	assert.equal(folderName(`${"字".repeat(39)} 尾巴`), "字".repeat(39), "截断后不留尾空格");
});

test("定位置：放在文档 › 产品名 › 日期 › 对话名，不建出来；与登记过的、磁盘上的重名都加序号；草稿的暂定位置互不相同", async (t) => {
	const { documents, folders } = await fixture(t);
	const day = join(documents, "Flower", "2026-12-28");
	const { workspace, reason } = await folders.place("写周报", () => false);
	assert.deepEqual(workspace, { id: directId, direct: true, root: join(day, "写周报"), name: "写周报" });
	assert.equal(reason, undefined);
	assert.deepEqual(await readdir(documents), [], "试写也不留东西");
	const second = await folders.place("写周报", (root) => root === workspace.root);
	assert.equal(second.workspace.name, "写周报 2");
	await mkdir(join(day, "写周报 2"), { recursive: true });
	const third = await folders.place("写周报", (root) => root === workspace.root);
	assert.equal(third.workspace.name, "写周报 3");
	assert.notEqual(folders.draft().root, folders.draft().root);
});

test("位置用不了时改到应用资料目录并给出原因；自选的位置丢了也一样，找回来就恢复", async (t) => {
	const { root, documents, folders, state } = await fixture(t);
	state.custom = join(root, "我的文件");
	const lost = await folders.place("甲", () => false);
	assert.equal(lost.reason, "找不到这个文件夹");
	assert.equal(lost.workspace.root, join(root, "资料", "对话文件", "2026-12-28", "甲"));
	assert.deepEqual(await folders.info(), {
		path: join(root, "资料", "对话文件"),
		custom: true,
		reason: "找不到这个文件夹",
	});
	await mkdir(state.custom);
	assert.deepEqual(await folders.info(), { path: state.custom, custom: true });
	state.custom = undefined;
	await rename(documents, `${documents}-移走`);
	assert.equal((await folders.place("乙", () => false)).reason, "找不到这个文件夹");
	// 「文档」是链接（改过位置）时按真实位置放。
	await symlink(`${documents}-移走`, documents);
	assert.equal(
		(await folders.place("丙", () => false)).workspace.root,
		join(`${documents}-移走`, "Flower", "2026-12-28", "丙"),
	);
});

test("清理只删空的：有文件的对话、同一天别的对话、自选的位置都留着", async (t) => {
	const { root, documents, folders, state } = await fixture(t);
	const place = async (title) => (await folders.place(title, () => false)).workspace;
	const [empty, used] = [await place("空的"), await place("有文件")];
	await ensureRoot(empty);
	await ensureRoot(used);
	await writeFile(join(used.root, "报告.md"), "x");
	assert.equal(await folders.prune(used), false);
	assert.equal(await folders.prune(empty), true);
	assert.deepEqual(await readdir(join(documents, "Flower", "2026-12-28")), ["有文件"]);
	await rm(join(used.root, "报告.md"));
	assert.equal(await folders.prune(used), true);
	assert.deepEqual(await readdir(documents), []);
	state.custom = join(root, "Flower");
	await mkdir(state.custom);
	const own = await place("自选");
	await ensureRoot(own);
	await folders.prune(own);
	assert.deepEqual(await readdir(state.custom), []);
	// 只聊天、没建过文件夹的不往上清：空的日期文件夹可能是用户自己的。移到回收站后才连带清上级。
	const chat = await place("只聊天");
	await mkdir(dirname(chat.root));
	assert.equal(await folders.prune(chat), false);
	assert.deepEqual(await readdir(state.custom), ["2026-12-28"]);
	assert.equal(await folders.prune(chat, true), true);
	assert.deepEqual(await readdir(state.custom), []);
});

test("文件夹还没建立：列目录、搜索、清单与 Git 都是空的；写第一个文件时建出来；中间换成链接的不认", async (t) => {
	const { root, documents, folders } = await fixture(t);
	const { workspace } = await folders.place("新的", () => false);
	const space = { ...workspace, folders: [] };
	assert.equal(await checkRoot(space), space.root);
	assert.equal(await unopened(space), true);
	assert.deepEqual(await listWorkspaceEntries(space, "."), { entries: [], truncated: false });
	assert.deepEqual(await workspaceFiles(space), []);
	assert.deepEqual(await gitRepositories(space), { repositories: [], truncated: false });
	assert.deepEqual(await gitChanges(space), { repository: false });
	assert.equal(await trackedFiles(space), null);
	const found = await searchWorkspace(space, { query: "字" }, { home: root, names: async () => [] });
	assert.deepEqual([found.files, found.names], [[], []]);
	const tools = fileTools({
		workspace: space,
		home: root,
		approve: async () => "allow",
		resolveInput: async (path) => ({ workspace: space, path, label: path }),
		track: () => ({ prepare: async () => ({}), commit: async () => {}, discard: async () => {} }),
	});
	const run = (name, input) => tools.find((tool) => tool.name === name).execute("1", input);
	assert.match((await run("search_files", { pattern: "字" })).content[0].text, /没有/);
	assert.match((await run("find_files", { pattern: "*" })).content[0].text, /没有/);
	const list = workspaceTools(space, async () => "allow").find(({ name }) => name === "list_workspace");
	assert.equal((await list.execute("1", { directory: "." })).content[0].text, "这条对话还没有文件。");
	await gone(join(documents, "Flower"));

	await run("write_file", { path: "子目录/一.txt", content: "一" });
	assert.equal(await readFile(join(space.root, "子目录", "一.txt"), "utf8"), "一");
	assert.equal(await unopened(space), false);
	assert.deepEqual((await listWorkspaceEntries(space, ".")).entries, [{ name: "子目录", kind: "directory" }]);

	const { workspace: panel } = await folders.place("右栏新建", () => false);
	await createEntry(panel, ".", "空.txt", "file");
	assert.deepEqual(await readdir(panel.root), ["空.txt"]);

	const { workspace: moved } = await folders.place("换成链接", () => false);
	await rename(join(documents, "Flower"), join(root, "别处"));
	await symlink(join(root, "别处"), join(documents, "Flower"));
	await assert.rejects(checkRoot(moved), /位置已变化/);
	await assert.rejects(ensureRoot(moved), /位置已变化/);
	await assert.rejects(checkRoot(space), /位置已变化/);
});

test("第一个写入是报告：先建出对话文件夹，再独占新建产物目录", async (t) => {
	const { folders } = await fixture(t);
	const { workspace } = await folders.place("报告", () => false);
	const tool = workspaceTools({ ...workspace, folders: [] }, async () => "allow").find(
		({ name }) => name === "write_report",
	);
	await tool.execute("1", { markdown: "# 核对报告" });
	const [output] = await readdir(workspace.root);
	assert.match(output, /^Flower-分析-/);
	assert.deepEqual(await readdir(join(workspace.root, output)), ["核对报告.md"]);
});
