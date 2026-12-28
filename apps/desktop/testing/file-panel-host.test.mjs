import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

function textOf(message) {
	const content = message?.content;
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : "";
}

/** 模型在「编辑文件」时改 notes.txt，拿到工具结果后结束。 */
function reply(messages) {
	const last = messages.at(-1);
	if (last.role === "tool") return { text: "已改好。" };
	if (textOf(messages.findLast(({ role }) => role === "user")).includes("编辑文件"))
		return {
			toolCall: { name: "edit_file", args: { path: "notes.txt", edits: [{ oldText: "原文", newText: "模型改过" }] } },
		};
	return { text: "好的。" };
}

test("右栏文件操作：真实 Main 与 preload 下编辑、冲突、新建改名删除、搜索与关闭确认", { timeout: 60000 }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-file-panel-host-"));
	const workspace = join(root, "工作区");
	const other = join(root, "另一工作区");
	await mkdir(join(workspace, "src"), { recursive: true });
	await mkdir(other);
	await writeFile(join(workspace, "notes.txt"), "原文\n");
	await writeFile(join(workspace, "src", "app.js"), "// 待办：拆分\n");
	await writeFile(join(other, "外部.txt"), "外部");
	const fixture = await startMockModel({ attachmentReply: reply });
	const desktop = await launchDesktop(root);
	t.after(async () => {
		await desktop.close();
		await fixture.close();
		await rm(root, { recursive: true, force: true });
	});
	const { api } = desktop;
	await desktop.state((state) => state.ready);
	await api.saveModel({
		serviceId: "",
		name: "回环夹具",
		baseUrl: fixture.baseUrl,
		modelId: fixture.modelId,
		apiKey: "",
	});
	desktop.choose(workspace);
	const session = await api.chooseWorkspace();

	// 只读档：面板操作不经模型的权限裁决，照常可用。
	await api.setWriteMode(session, "read");
	const opened = await api.readEditableFile(session, "notes.txt");
	assert.equal(opened.text, "原文\n");
	const saved = await api.saveWorkspaceFile(session, "notes.txt", { ...opened, text: "我的修改\n" });
	assert.match(saved.hash, /^[a-f\d]{64}$/);
	assert.equal(await readFile(join(workspace, "notes.txt"), "utf8"), "我的修改\n");

	// 新建后 @ 补全立即能找到（清单缓存随之失效）。
	assert.deepEqual(await api.workspaceFiles(session, "计划"), []);
	assert.deepEqual(await api.createWorkspaceEntry(session, ".", "计划.md", "file"), { path: "计划.md" });
	assert.deepEqual(await api.workspaceFiles(session, "计划"), ["计划.md"]);
	assert.deepEqual(await api.renameWorkspaceEntry(session, "计划.md", "方案.md"), { path: "方案.md" });
	assert.deepEqual(await api.workspaceFiles(session, "计划"), []);
	assert.deepEqual(await api.workspaceFiles(session, "方案"), ["方案.md"]);
	assert.equal(await api.workspaceEntryRecyclable(session, "方案.md"), true);
	assert.equal(await api.trashWorkspaceEntry(session, "方案.md"), true);
	assert.equal(desktop.trashedPaths.length, 1);
	await assert.rejects(stat(join(workspace, "方案.md")), /ENOENT/);
	assert.deepEqual(await api.workspaceFiles(session, "方案"), []);
	// 永久删除不经过回收站，只在界面确认过后传入。
	await api.createWorkspaceEntry(session, ".", "临时.md", "file");
	assert.equal(await api.trashWorkspaceEntry(session, "临时.md", true), true);
	assert.equal(desktop.trashedPaths.length, 1);
	await assert.rejects(stat(join(workspace, "临时.md")), /ENOENT/);
	assert.deepEqual(await api.workspaceFiles(session, "临时"), []);

	// 搜索：内容命中带范围，文件名与 @ 补全同序。
	const found = await api.searchWorkspace(session, { query: "待办" });
	assert.deepEqual(found.files, [
		{ path: "src/app.js", matches: [{ line: 1, text: "// 待办：拆分", ranges: [[3, 5]] }] },
	]);

	// 模型 edit_file 改过之后，面板以旧摘要保存得到冲突；本轮改动只有模型改的文件。
	await api.setWriteMode(session, "full");
	const before = await api.readEditableFile(session, "notes.txt");
	await writeFile(join(workspace, "notes.txt"), "原文\n");
	const reread = await api.readEditableFile(session, "notes.txt");
	const { requestId } = await api.submit(session, "编辑文件");
	assert.equal(
		(await desktop.event((event) => event.requestId === requestId && event.type === "terminal", 30000)).status,
		"succeeded",
	);
	assert.equal(await readFile(join(workspace, "notes.txt"), "utf8"), "模型改过\n");
	assert.notEqual(before.hash, reread.hash);
	assert.deepEqual(await api.saveWorkspaceFile(session, "notes.txt", { ...reread, text: "面板的修改\n" }), {
		conflict: "changed",
	});
	await api.createWorkspaceEntry(session, ".", "面板新建.txt", "file");
	const listed = await api.turnChanges(session, requestId);
	assert.deepEqual(
		listed.files.map(({ path }) => path),
		["notes.txt"],
	);

	// 路径菜单：带 edit 时追加新建、重命名与删除，选择交回渲染层；工作区根没有重命名与删除。
	const menu = api.showPathMenu(session, "src", false, true);
	await delay(50);
	const items = desktop.menus.at(-1);
	assert.deepEqual(
		items
			.filter((item) => item.label)
			.map((item) => item.label)
			.slice(-4),
		["新建文件", "新建文件夹", "重命名", "删除"],
	);
	items.find((item) => item.label === "重命名").click();
	assert.equal(await menu, "rename");
	const rootMenu = api.showPathMenu(session, ".", false, true);
	await delay(50);
	const rootLabels = desktop.menus.at(-1).map((item) => item.label);
	assert.ok(rootLabels.includes("新建文件"));
	assert.ok(!rootLabels.includes("重命名") && !rootLabels.includes("删除"));
	desktop.menus
		.at(-1)
		.find((item) => item.label === "新建文件夹")
		.click();
	assert.equal(await rootMenu, "new-folder");
	// 文件行同样有新建（渲染层放在它所在的目录）、重命名与删除。
	const fileMenu = api.showPathMenu(session, "notes.txt", false, true);
	await delay(50);
	assert.deepEqual(
		desktop.menus
			.at(-1)
			.filter((item) => item.label)
			.map((item) => item.label)
			.slice(-4),
		["新建文件", "新建文件夹", "重命名", "删除"],
	);
	desktop.menus
		.at(-1)
		.find((item) => item.label === "新建文件")
		.click();
	assert.equal(await fileMenu, "new-file");
	const plain = api.showPathMenu(session, "notes.txt", false);
	await delay(50);
	assert.ok(!desktop.menus.at(-1).some((item) => item.label === "删除"));
	desktop.menus
		.at(-1)
		.find((item) => item.label === "复制路径")
		.click();
	void plain;

	// 只认当前会话、只接受工作区内的相对路径。
	desktop.choose(other);
	const second = await api.chooseWorkspace();
	await assert.rejects(api.readEditableFile(session, "notes.txt"), /只能读取当前会话的工作区/);
	await assert.rejects(
		api.saveWorkspaceFile(second, "../工作区/notes.txt", { ...reread, force: true }),
		/工作区路径无效/,
	);
	await assert.rejects(api.createWorkspaceEntry(second, "..", "x.txt", "file"), /工作区路径无效/);
	await assert.rejects(api.trashWorkspaceEntry(second, "."), /不能删除工作区本身/);

	// 关闭确认：有未保存的修改时提到文件名；清除后不再询问。
	await api.setUnsavedEdit("外部.txt");
	desktop.confirm(1);
	desktop.requestClose();
	await desktop.state(() => desktop.prompts.length > 0);
	assert.equal(desktop.prompts.at(-1).message, "「外部.txt」有未保存的修改");
	assert.equal(desktop.prompts.at(-1).detail, "关闭后修改会丢失。");
	await api.setUnsavedEdit("");
	const count = desktop.prompts.length;
	desktop.requestClose();
	await delay(50);
	assert.equal(desktop.prompts.length, count);
});
