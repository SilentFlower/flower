import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import Excel from "exceljs";
import { useProfileAliases } from "../workbench/rename-migration.mjs";
import {
	beginFileChange,
	finishFileChange,
	listTurnChanges,
	recordedTurnChangeIds,
	recordTurnChanges,
	turnArtifacts,
	undoTurnChanges,
} from "../workbench/turn-changes.mjs";
import {
	approveWorkspace,
	earlierCount,
	earlierPrefix,
	earlierRefs,
	labelFolders,
	workspaceTools,
} from "../workbench/workspace.mjs";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

async function fixture(t) {
	const root = await mkdtemp(join(tmpdir(), "flower-turn-changes-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const directory = join(root, "sessions");
	const location = join(root, "工作区");
	await mkdir(location);
	const workspace = await approveWorkspace(location);
	const session = randomUUID();
	const request = randomUUID();
	const args = [directory, workspace, session, request];
	const tools = (approval = () => "allow") =>
		workspaceTools(workspace, approval, undefined, () => (receipt) => recordTurnChanges(...args, receipt));
	return { root, workspace, args, tools, session, request };
}

test("无 Git 工作区撤销真实产物，重启回读，其他请求和旧资料均不能借用证明", async (t) => {
	const { workspace, args, tools, session, request } = await fixture(t);
	const report = tools().find(({ name }) => name === "write_report");
	const independent = "原有文件不可撤销";
	await writeFile(join(workspace.root, "核对报告.md"), independent);
	const markdown = "# 本轮报告\n\n未编辑的内容。";
	const result = await report.execute("write", { markdown });
	const [path] = JSON.parse(result.content[0].text).artifacts;
	assert.deepEqual(Object.keys(JSON.parse(result.content[0].text)), ["artifacts"]);
	assert.equal(await readFile(join(workspace.root, path), "utf8"), markdown);
	assert.deepEqual([...(await recordedTurnChangeIds(args[0], session))], [request]);
	assert.deepEqual(await listTurnChanges(...args), [{ path, status: "ready" }]);
	assert.deepEqual(await listTurnChanges(args[0], workspace, session, randomUUID(), [path]), [
		{ path, status: "legacy" },
	]);
	assert.deepEqual(await undoTurnChanges(args[0], workspace, randomUUID(), request), { files: [], undone: 0 });
	await assert.rejects(undoTurnChanges(args[0], workspace, "../other-session", request), /会话无效/);
	const saved = await undoTurnChanges(...args);
	assert.equal(saved.undone, 1);
	assert.equal(saved.files[0].status, "undone");
	await assert.rejects(readFile(join(workspace.root, path)), { code: "ENOENT" });
	// 分析产物组整组原子移动，恢复目录仍在工作区内，显示为绝对路径。
	assert.equal(dirname(dirname(saved.files[0].recoveryPath)), workspace.root);
	assert.match(saved.files[0].recoveryPath, /[\\/]\.flower-撤销-[\da-f-]{36}[\\/]文件$/);
	assert.equal(await readFile(join(saved.files[0].recoveryPath, "核对报告.md"), "utf8"), markdown);
	assert.equal(await readFile(join(workspace.root, "核对报告.md"), "utf8"), independent);
	assert.deepEqual(await listTurnChanges(...args), saved.files);
	assert.deepEqual(await undoTurnChanges(...args), { files: saved.files, undone: 0 });
	const ledger = join(args[0], "turn-changes", session, request);
	const [receipt] = await readdir(ledger);
	const recorded = JSON.parse(await readFile(join(ledger, receipt), "utf8"));
	// 模拟整组移动后进程来不及标记完成，重启仍可定位已保存的恢复目录。
	await writeFile(join(ledger, receipt), JSON.stringify({ ...recorded, undoneAt: undefined }));
	assert.deepEqual(await listTurnChanges(...args), saved.files);
	assert.equal((await undoTurnChanges(...args)).undone, 0);
	await writeFile(join(ledger, receipt), JSON.stringify(recorded));
	await rm(dirname(saved.files[0].recoveryPath), { recursive: true });
	assert.deepEqual(await listTurnChanges(...args), [{ path, status: "undone" }]);
});

test("工作簿产物成组保护编辑和额外文件，并保留本轮的其他可撤销产物", async (t) => {
	const { workspace, args, tools } = await fixture(t);
	const book = new Excel.Workbook();
	book.addWorksheet("明细").addRows([
		["地区", "金额"],
		["华东", 37],
	]);
	await book.xlsx.writeFile(join(workspace.root, "原始数据.xlsx"));
	const analyze = tools().find(({ name }) => name === "analyze_excel");
	const options = {
		path: "原始数据.xlsx",
		sheet: "明细",
		groupColumn: "地区",
		valueColumn: "金额",
		createOutputs: true,
	};
	const result = await analyze.execute("analysis", options);
	const [report, workbook] = JSON.parse(result.content[0].text).artifacts;
	const reportTool = tools().find(({ name }) => name === "write_report");
	const [separate] = JSON.parse(
		(await reportTool.execute("report", { markdown: "备用报告" })).content[0].text,
	).artifacts;
	const workbookBytes = await readFile(join(workspace.root, workbook));
	await writeFile(join(workspace.root, report), "用户稍后编辑");
	await writeFile(join(workspace.root, dirname(report), "用户附注.txt"), "业务备注");
	const preview = Object.fromEntries((await listTurnChanges(...args)).map(({ path, status }) => [path, status]));
	assert.deepEqual(preview, { [report]: "changed", [workbook]: "changed", [separate]: "ready" });
	assert.equal((await undoTurnChanges(...args, [], [report])).undone, 0);
	const resultUndo = await undoTurnChanges(...args);
	assert.equal(resultUndo.undone, 1);
	assert.equal(await readFile(join(workspace.root, report), "utf8"), "用户稍后编辑");
	assert.equal(await readFile(join(workspace.root, dirname(report), "用户附注.txt"), "utf8"), "业务备注");
	assert.deepEqual(await readFile(join(workspace.root, workbook)), workbookBytes);
	assert.deepEqual(
		turnArtifacts({
			toolResults: [
				{ toolName: "read_text_file", text: [result.content[0].text] },
				{ toolName: "analyze_excel", isError: true, text: [result.content[0].text] },
				{ toolName: "write_report", text: [JSON.stringify({ artifacts: ["../外部.md", separate, separate] })] },
			],
		}),
		[separate],
	);
});

test("写入拒绝与同名目录不留账本，原目录被替换或链接到外部时不撤销", async (t) => {
	const { root, workspace, args, tools, session } = await fixture(t);
	const write = (decide) => tools(decide).find(({ name }) => name === "write_report");
	await assert.rejects(write(() => "read").execute("read", { markdown: "无权限" }), /只读/);
	let existing;
	await assert.rejects(
		write(async ({ directory }) => {
			existing = join(workspace.root, directory);
			await mkdir(existing);
			return "allow";
		}).execute("existing", { markdown: "已有目录" }),
		{ code: "EEXIST" },
	);
	assert.deepEqual(await readdir(existing), []);
	assert.equal((await recordedTurnChangeIds(args[0], session)).size, 0);
	const result = await write().execute("report", { markdown: "原内容" });
	const [path] = JSON.parse(result.content[0].text).artifacts;
	const folder = join(workspace.root, dirname(path));
	const moved = join(root, "其他用户数据");
	await rename(folder, moved);
	await symlink(moved, folder, process.platform === "win32" ? "junction" : "dir");
	assert.deepEqual(await undoTurnChanges(...args), { files: [{ path, status: "changed" }], undone: 0 });
	assert.equal(await readFile(join(moved, "核对报告.md"), "utf8"), "原内容");
});

test("真实 worker 写后失败仍可从账本回读，Main 按所选会话、权限和原生确认裁决撤销", { timeout: 30000 }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-turn-worker-"));
	const workspaceDirectory = join(root, "工作区");
	await mkdir(workspaceDirectory);
	let desktop;
	const model = await startMockModel({
		attachmentReply(messages) {
			// 在确认工具结果已送回后故意截断下一次流，模拟写入之后的模型中断。
			if (messages.at(-1).role === "tool") throw new Error("受控模型中断");
			return { toolCall: { name: "write_report", args: { markdown: "# 正式产物\n\n来源依据" } } };
		},
	});
	t.after(async () => {
		await desktop?.close();
		await model.close();
		await rm(root, { recursive: true, force: true });
	});
	desktop = await launchDesktop(root);
	const { api } = desktop;
	await desktop.state(({ ready }) => ready);
	await api.saveModel({ serviceId: "", name: "回环模型", baseUrl: model.baseUrl, modelId: "local-test", apiKey: "" });
	desktop.choose(workspaceDirectory);
	const session = await api.chooseWorkspace();
	const { requestId } = await api.submit(session, "生成核对报告");
	const terminal = await desktop.event((event) => event.requestId === requestId && event.type === "terminal");
	assert.equal(terminal.status, "failed");
	const [record] = await api.history(session);
	assert.equal(record.hasTurnChanges, true);
	assert.equal(record.artifacts.length, 1);
	const workspace = await approveWorkspace(workspaceDirectory);
	const directory = join(root, "profile", "local-workbench", "sessions");
	const [change] = await listTurnChanges(directory, workspace, session, requestId);
	assert.deepEqual(change, { path: record.artifacts[0], status: "ready" });
	await desktop.restart();
	await desktop.state(({ ready }) => ready);
	assert.equal((await desktop.api.history(session))[0].hasTurnChanges, true);
	const current = desktop.api;
	await assert.rejects(() => current.turnChanges(session, randomUUID()), /消息不属于/);
	await current.selectSession("");
	await assert.rejects(() => current.turnChanges(session, requestId), /当前|会话/);
	await current.selectSession(session);
	await current.setWriteMode(session, "read");
	assert.equal((await current.turnChanges(session, requestId)).canUndo, false);
	await assert.rejects(() => current.undoTurnChanges(session, requestId), /只读/);
	assert.equal(desktop.prompts.length, 0);
	await current.setWriteMode(session, "auto");
	assert.equal((await current.turnChanges(session, requestId)).canUndo, true);
	assert.equal(await readFile(join(workspace.root, change.path), "utf8"), "# 正式产物\n\n来源依据");
	// 确认在变更卡片内完成，Main 不再弹系统对话框。
	assert.equal((await current.undoTurnChanges(session, requestId)).undone, 1);
	assert.equal(desktop.prompts.length, 0);
	// 分析产物组的恢复目录仍在工作区内，不能经恢复位置接口打开。
	const [undone] = (await current.turnChanges(session, requestId)).files;
	await assert.rejects(() => current.turnRecovery(session, requestId, undone.recoveryPath, "open"), /恢复位置无效/);
	assert.equal((await current.turnChanges(session, requestId)).files[0].status, "undone");
	await assert.rejects(readFile(join(workspace.root, change.path)), { code: "ENOENT" });
});

test("移到工作区的对话：原来的文件夹在工作区里面时，改动卡与产物仍指原来的文件，撤销不碰工作区里的同名文件", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-moved-changes-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const project = join(root, "项目");
	const old = join(project, "对话", "周报");
	await mkdir(old, { recursive: true });
	const directory = join(root, "sessions");
	const [session, request] = [randomUUID(), randomUUID()];
	const from = { id: "d".repeat(64), direct: true, root: old, name: "周报" };
	const own = await approveWorkspace(old);

	// 移动前：在原来的文件夹里写了一个文件，生成了一份报告。
	const entry = await beginFileChange(directory, from, session, request, {
		path: join(old, "报告.md"),
		file: "报告.md",
	});
	await writeFile(join(old, "报告.md"), "原来的");
	await finishFileChange(entry, Buffer.from("原来的"));
	const tools = workspaceTools(
		from,
		() => "allow",
		undefined,
		() => (receipt) => recordTurnChanges(directory, from, session, request, receipt),
	);
	const report = tools.find(({ name }) => name === "write_report");
	await report.execute("call", { markdown: "# 核对\n\n内容" });

	// 移动后：工作区根下有同名文件。
	await writeFile(join(project, "报告.md"), "工作区的");
	const target = await approveWorkspace(project);
	const inside = { ...target, from: { ...from, at: Date.now() + 1, folder: own }, folders: [] };
	assert.equal(earlierPrefix(inside), "对话/周报/");
	assert.deepEqual(earlierRefs(inside, [{ id: "file:报告.md", name: "报告.md" }]), [
		{ id: "file:对话/周报/报告.md", name: "报告.md" },
	]);
	const files = await listTurnChanges(directory, inside, session, request);
	const [document, change] = [files.find(({ kind }) => !kind), files.find(({ kind }) => kind)];
	assert.deepEqual([change.open, change.label, change.status], ["对话/周报/报告.md", "对话/周报/报告.md", "ready"]);
	assert.match(document.path, /^Flower-分析-/);
	assert.equal(document.status, "ready");
	const { undone } = await undoTurnChanges(directory, inside, session, request);
	assert.equal(undone, 2);
	await assert.rejects(readFile(join(old, "报告.md")), { code: "ENOENT" });
	await assert.rejects(readFile(join(old, ...document.path.split("/"))), { code: "ENOENT" });
	assert.equal(await readFile(join(project, "报告.md"), "utf8"), "工作区的");

	// 原来的文件夹在别处：作为附加目录打开；去掉以后明确说找不到。
	const elsewhere = await mkdtemp(join(root, "别处-"));
	const other = await approveWorkspace(elsewhere);
	const apart = { ...other, from: inside.from, folders: labelFolders(other, [own]) };
	assert.equal(earlierPrefix(apart), `:${own.id}/`);
	assert.throws(
		() => earlierRefs({ ...apart, folders: [] }, [{ id: "file:报告.md", name: "报告.md" }]),
		/报告\.md.*找不到/,
	);
	const kept = [
		{ id: "asset:1", name: "图" },
		{ id: `file::${own.id}/甲.txt`, name: "甲.txt" },
	];
	assert.deepEqual(earlierRefs(apart, kept), kept);

	// 加过的目录后来就是工作区本身，或在工作区里面：不再单独列出，附件换成工作区里的路径。
	const added = { ...inside, from: { ...inside.from, folders: [{ ...target }, own] } };
	assert.deepEqual(
		earlierRefs(added, [
			{ id: `file::${target.id}/报告.md`, name: "报告.md" },
			{ id: `file::${own.id}/子/甲.txt`, name: "甲.txt" },
		]).map(({ id }) => id),
		["file:报告.md", "file:对话/周报/子/甲.txt"],
	);
	assert.throws(() => earlierRefs(added, [{ id: `file::${"e".repeat(64)}/乙.txt`, name: "乙.txt" }]), /乙\.txt.*找不到/);
});

test("移动前有几轮：看时刻也看最后一轮的编号；没跑起来的、最后一轮被重新回答的都算得对", () => {
	const from = { at: 100, last: "c" };
	const row = (requestId, startedAt, endedAt) => ({ requestId, startedAt, endedAt });
	assert.equal(earlierCount([row("a", 1), row("b", 2)], undefined), 0);
	assert.equal(earlierCount([row("a", 1), row("b"), row("c"), row("d", 120)], from), 3, "最后一轮没跑起来");
	assert.equal(earlierCount([row("a", 1), row("b", 2), row("e", 120)], from), 2, "最后一轮已被重新回答换掉");
	assert.equal(earlierCount([row("a", 120)], { at: 100 }), 0);
	assert.equal(earlierCount([], from), 0);
});

test("资料目录改过名：以前撤销留下的恢复位置照样列出、能打开，账本文件不改写", async (t) => {
	const { root, workspace, args } = await fixture(t);
	t.after(() => useProfileAliases("", []));
	// 会话目录是「资料目录/sessions」，恢复目录在它旁边。
	const file = join(workspace.root, "说明.md");
	const entry = await beginFileChange(...args, { path: file, file: "说明.md" });
	await writeFile(file, "AI 写的");
	await finishFileChange(entry, Buffer.from("AI 写的"));
	const [undone] = (await undoTurnChanges(...args)).files;
	assert.equal(undone.status, "undone");

	const moved = `${root}-改名后`;
	const profile = join(moved, "资料");
	t.after(() => rm(moved, { recursive: true, force: true }));
	await mkdir(profile, { recursive: true });
	for (const name of ["sessions", "撤销恢复"]) await rename(join(root, name), join(profile, name));
	const now = [join(profile, "sessions"), ...args.slice(1)];
	assert.equal((await listTurnChanges(...now))[0].recovery, undefined, "不换算时认不出恢复位置");
	const ledger = entry.recordPath.replace(root, profile);
	const before = await readFile(ledger, "utf8");
	useProfileAliases(profile, [root]);
	const [listed] = await listTurnChanges(...now);
	assert.equal(listed.recovery, undone.recovery.replace(root, profile));
	assert.equal(await readFile(listed.recoveryPath, "utf8"), "AI 写的");
	assert.equal(await readFile(ledger, "utf8"), before);
});

test("资料目录改过名：备用位置里的旧改动仍算工作区里的文件，还能撤销", async (t) => {
	const { root, workspace, args } = await fixture(t);
	t.after(() => useProfileAliases("", []));
	const file = join(workspace.root, "说明.md");
	const entry = await beginFileChange(...args, { path: file, file: "说明.md" });
	await writeFile(file, "AI 写的");
	await finishFileChange(entry, Buffer.from("AI 写的"));
	const moved = `${root}-改名后`;
	t.after(() => rm(moved, { recursive: true, force: true }));
	await rename(root, moved);
	await symlink(moved, root, "junction");
	useProfileAliases(moved, [root]);
	const now = [join(moved, "sessions"), { ...workspace, root: join(moved, "工作区") }, ...args.slice(2)];
	const [listed] = await listTurnChanges(...now);
	assert.equal(listed.status, "ready");
	assert.equal(listed.outside, undefined);
	const { files, undone } = await undoTurnChanges(...now);
	assert.equal(undone, 1);
	assert.equal(await readFile(files[0].recoveryPath, "utf8"), "AI 写的");
	assert.ok(files[0].recoveryPath.startsWith(join(moved, "撤销恢复")));
});
