import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileTools } from "../workbench/file-tools.mjs";
import { commandPath } from "../workbench/shell-runner.mjs";
import {
	beginFileChange,
	discardFileChange,
	finishFileChange,
	listTurnChanges,
	undoTurnChanges,
} from "../workbench/turn-changes.mjs";
import {
	approveFolder,
	approveWorkspace,
	folderLimit,
	folderTarget,
	joinWorkspacePath,
	labelFolders,
	previewWorkspaceFile,
	rankPaths,
	splitWorkspacePath,
	workspaceLabel,
	workspacePathLabel,
	workspaceRootOf,
} from "../workbench/workspace.mjs";
import { searchWorkspace } from "../workbench/workspace-files.mjs";

/** 主目录「项目」加两个附加目录：同名的「资料」（加上级目录名区分）与「数据」。 */
async function roots(t) {
	const base = await mkdtemp(join(tmpdir(), "flower-roots-"));
	t.after(() => rm(base, { recursive: true, force: true }));
	for (const path of ["项目", "甲/资料", "乙/资料", "数据"]) await mkdir(join(base, path), { recursive: true });
	const main = await approveWorkspace(join(base, "项目"));
	const folders = [await approveWorkspace(join(base, "甲/资料")), await approveWorkspace(join(base, "数据"))];
	return { base, main, workspace: { ...main, folders: labelFolders(main, folders) } };
}

test("工作区路径：拆分与拼接、所属目录、显示名，带前缀的路径交给主目录的函数会被拒绝", async (t) => {
	const { base, main, workspace } = await roots(t);
	const [docs, data] = workspace.folders;
	assert.equal(docs.label, "资料");
	assert.equal(data.label, "数据");
	// 与主目录或其他附加目录同名时加上级目录名。
	const twin = labelFolders(main, [docs, await approveWorkspace(join(base, "乙/资料"))]);
	assert.deepEqual(
		twin.map(({ label }) => label),
		["甲/资料", "乙/资料"],
	);

	assert.deepEqual(splitWorkspacePath(workspace, "src/a.js"), { root: workspace, path: "src/a.js" });
	assert.deepEqual(splitWorkspacePath(workspace, `:${docs.id}`), { root: docs, path: "." });
	assert.deepEqual(splitWorkspacePath(workspace, `:${docs.id}/报价/表.xlsx`), { root: docs, path: "报价/表.xlsx" });
	assert.throws(() => splitWorkspacePath(workspace, `:${"0".repeat(64)}/a.txt`), /已不在工作区中/);
	assert.throws(() => splitWorkspacePath(workspace, ":abc/a.txt"), /已不在工作区中/);
	assert.equal(joinWorkspacePath(workspace, workspace, "src/a.js"), "src/a.js");
	assert.equal(joinWorkspacePath(workspace, docs, "."), `:${docs.id}`);
	assert.equal(joinWorkspacePath(workspace, docs, "报价/表.xlsx"), `:${docs.id}/报价/表.xlsx`);
	assert.equal(workspacePathLabel(workspace, `:${docs.id}/报价/表.xlsx`), "资料/报价/表.xlsx");
	assert.equal(workspacePathLabel(workspace, `:${docs.id}`), "资料");
	assert.equal(workspacePathLabel(workspace, "src/a.js"), "src/a.js");

	assert.equal(workspaceRootOf(workspace, join(base, "项目", "a.txt")), workspace);
	assert.equal(workspaceRootOf(workspace, join(base, "数据")), data);
	assert.equal(workspaceRootOf(workspace, join(base, "乙/资料/a.txt")), undefined);
	assert.equal(workspaceRootOf(workspace, "相对/路径"), undefined);
	assert.equal(workspaceLabel(workspace, join(base, "项目", "src", "a.js")), "src/a.js");
	assert.equal(workspaceLabel(workspace, join(base, "数据", "表.csv")), "数据/表.csv");
	assert.equal(workspaceLabel(workspace, join(base, "数据")), "数据");
	assert.equal(workspaceLabel(workspace, join(base, "外部.txt")), join(base, "外部.txt"));
	assert.deepEqual(folderTarget(workspace, join(base, "数据", "表.csv")), { root: data, path: "表.csv" });
	assert.equal(folderTarget(workspace, join(base, "项目", "a.txt")), undefined);

	// 前缀路径直接交给主目录的函数：「:」不是合法的相对路径，读不到任何文件。
	await writeFile(join(base, "数据", "表.csv"), "a,b\n");
	await assert.rejects(previewWorkspaceFile(main, `:${data.id}/表.csv`), /只接受工作区内的相对路径/);
	assert.equal((await previewWorkspaceFile(data, "表.csv")).kind, "table");

	// 排序按显示路径匹配，目录 ID 不参与。
	const files = ["src/a.js", `:${data.id}/表.csv`];
	assert.deepEqual(
		rankPaths(files, "数据", 10, (path) => workspacePathLabel(workspace, path)),
		[`:${data.id}/表.csv`],
	);
	assert.deepEqual(
		rankPaths(files, data.id.slice(0, 6), 10, (path) => workspacePathLabel(workspace, path)),
		[],
	);
});

test("添加附加目录：重复、上下级重叠、凭据目录、磁盘根与数量上限被拒", async (t) => {
	const { base, workspace } = await roots(t);
	await mkdir(join(base, "项目", "子目录"));
	await mkdir(join(base, "数据", "子目录"));
	await mkdir(join(base, "家", ".ssh"), { recursive: true });
	await mkdir(join(base, "新目录"));
	await assert.rejects(approveFolder(workspace, join(base, "项目")), /工作区的主目录/);
	await assert.rejects(approveFolder(workspace, join(base, "数据")), /已在工作区中/);
	await assert.rejects(approveFolder(workspace, join(base, "项目", "子目录")), /在主目录之内/);
	await assert.rejects(approveFolder(workspace, join(base, "数据", "子目录")), /在「数据」之内/);
	await assert.rejects(approveFolder(workspace, base), /包含主目录/);
	await assert.rejects(approveFolder(workspace, join(base, "家", ".ssh"), join(base, "家")), /凭据目录/);
	await assert.rejects(approveFolder(workspace, "/"), /请选一个具体的工作目录/);
	await assert.rejects(approveFolder(workspace, join(base, "不存在")), { code: "ENOENT" });
	const added = await approveFolder(workspace, join(base, "新目录"));
	assert.equal(added.name, "新目录");
	const full = { ...workspace, folders: Array.from({ length: folderLimit }, () => added) };
	await assert.rejects(approveFolder(full, join(base, "新目录")), /最多添加 10 个目录/);
});

test("命令环境中的附加目录路径：WSL 与 Windows 混用", () => {
	const wsl = "\\\\wsl.localhost\\Ubuntu\\home\\me\\project";
	assert.equal(commandPath(wsl, "\\\\wsl.localhost\\Ubuntu\\home\\me\\docs", "win32"), "/home/me/docs");
	assert.equal(commandPath(wsl, "\\\\wsl$\\ubuntu\\srv", "win32"), "/srv");
	assert.equal(commandPath(wsl, "D:\\资料\\报价", "win32"), "/mnt/d/资料/报价");
	assert.equal(commandPath(wsl, "\\\\wsl.localhost\\Debian\\data", "win32"), undefined);
	assert.equal(commandPath(wsl, "\\\\server\\share\\docs", "win32"), undefined);
	assert.equal(
		commandPath("D:\\project", "\\\\wsl.localhost\\Ubuntu\\docs", "win32"),
		"\\\\wsl.localhost\\Ubuntu\\docs",
	);
	assert.equal(commandPath("/home/me/project", "/home/me/docs", "linux"), "/home/me/docs");
});

test("模型文件工具：附加目录按工作区内读取，无起点的搜索覆盖全部目录，目录失效后按工作区外询问", async (t) => {
	const { base, workspace } = await roots(t);
	const [docs, data] = workspace.folders;
	await writeFile(join(base, "项目", "说明.md"), "待办：主目录\n");
	await mkdir(join(base, "数据", "build"));
	await writeFile(join(base, "数据", ".gitignore"), "build/\n");
	await writeFile(join(base, "数据", "表.csv"), "待办,数据\n");
	await writeFile(join(base, "数据", "build", "产物.txt"), "待办：忽略\n");
	await writeFile(join(base, "甲", "资料", "备注.txt"), "待办：资料\n");
	await writeFile(join(base, "外部.txt"), "外部\n");
	const requests = [];
	const sessions = join(base, "sessions");
	const session = randomUUID();
	const request = randomUUID();
	const tools = fileTools({
		workspace,
		home: join(base, "家"),
		approve: async (input) => {
			requests.push(input);
			return "allow";
		},
		resolveInput: async (path) => ({ workspace, path, label: path }),
		track: () => ({
			prepare: (change) => beginFileChange(sessions, workspace, session, request, change),
			commit: finishFileChange,
			discard: discardFileChange,
		}),
	});
	const run = async (name, params) =>
		(await tools.find((item) => item.name === name).execute("call", params)).content[0].text;

	assert.match(await run("read_text_file", { path: join(base, "数据", "表.csv") }), /待办,数据/);
	assert.deepEqual(requests, []);
	// 搜索结果：主目录内为相对路径，附加目录内为绝对路径（模型可直接再用），附加目录的 .gitignore 生效。
	const found = await run("search_files", { pattern: "待办" });
	assert.match(found, /^共 3 处匹配，位于 3 个文件：/);
	assert.match(found, /\n说明\.md:1: 待办：主目录/);
	assert.ok(found.includes(`${join(base, "数据", "表.csv")}:1: 待办,数据`));
	assert.ok(found.includes(`${join(base, "甲", "资料", "备注.txt")}:1: 待办：资料`));
	assert.doesNotMatch(found, /忽略/);
	const listed = await run("find_files", { pattern: "*.txt" });
	assert.ok(listed.split("\n").includes(join(base, "甲", "资料", "备注.txt")));
	// 给了起点时只搜这一处。
	assert.doesNotMatch(await run("search_files", { pattern: "待办", path: "." }), /资料/);

	// 写入照常经审批（由 Main 按工作区内裁决），本轮改动按附加目录列出并可撤销。
	await run("edit_file", {
		path: join(base, "数据", "表.csv"),
		edits: [{ oldText: "待办,数据", newText: "已办,数据" }],
	});
	assert.deepEqual(
		requests.map(({ category, path }) => [category, path]),
		[["write", join(base, "数据", "表.csv")]],
	);
	const [change] = await listTurnChanges(sessions, workspace, session, request);
	assert.equal(change.label, "数据/表.csv");
	assert.equal(change.open, `:${data.id}/表.csv`);
	assert.equal(change.outside, undefined);
	const undone = await undoTurnChanges(sessions, workspace, session, request, [], [change.path]);
	assert.equal(undone.undone, 1);
	assert.equal(await readFile(join(base, "数据", "表.csv"), "utf8"), "待办,数据\n");
	assert.match(undone.files[0].recoveryPath.replaceAll("\\", "/"), /\/附加目录\/数据\/表\.csv$/);
	// 没有附加目录时，同一文件按工作区外列出。
	const [outside] = await listTurnChanges(sessions, { ...workspace, folders: [] }, session, request);
	assert.equal(outside.outside, true);

	// 附加目录被移走、原位置换成另一个目录：读取改为请求批准，搜索跳过它。旧目录仍在，新目录不会复用它的 inode。
	await rename(join(base, "甲", "资料"), join(base, "甲", "旧资料"));
	await mkdir(join(base, "甲", "资料"));
	await writeFile(join(base, "甲", "资料", "备注.txt"), "新目录\n");
	assert.notEqual((await stat(join(base, "甲", "资料"))).ino, docs.ino);
	requests.length = 0;
	await run("read_text_file", { path: join(base, "甲", "资料", "备注.txt") });
	assert.deepEqual(
		requests.map(({ category }) => category),
		["read"],
	);
	assert.doesNotMatch(await run("search_files", { pattern: "新目录" }), /备注/);
});

test("右栏搜索：依次搜索各目录，附加目录的结果带前缀，失效的目录跳过", async (t) => {
	const { base, workspace } = await roots(t);
	const [docs, data] = workspace.folders;
	await writeFile(join(base, "项目", "待办.md"), "待办一\n");
	await writeFile(join(base, "数据", "清单.txt"), "待办二\n");
	await writeFile(join(base, "甲", "资料", "待办清单.txt"), "待办三\n");
	const names = async () => ["待办.md", `:${data.id}/清单.txt`, `:${docs.id}/待办清单.txt`];
	const found = await searchWorkspace(workspace, { query: "待办" }, { home: join(base, "家"), names });
	assert.deepEqual(
		found.files.map(({ path }) => path),
		["待办.md", `:${docs.id}/待办清单.txt`, `:${data.id}/清单.txt`],
	);
	assert.equal(found.matches, 3);
	assert.deepEqual(found.names, ["待办.md", `:${docs.id}/待办清单.txt`]);
	await rm(join(base, "数据"), { recursive: true });
	const after = await searchWorkspace(workspace, { query: "待办" }, { home: join(base, "家"), names });
	assert.deepEqual(
		after.files.map(({ path }) => path),
		["待办.md", `:${docs.id}/待办清单.txt`],
	);
});
