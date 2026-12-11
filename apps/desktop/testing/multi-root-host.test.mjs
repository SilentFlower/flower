import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import Excel from "exceljs";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

const git = (path, ...args) => execFileSync("git", ["-C", path, ...args], { encoding: "utf8", windowsHide: true });

/** 轮询到条件成立，超时报错。 */
async function until(test, message = "等待超时") {
	const deadline = Date.now() + 30000;
	while (Date.now() < deadline) {
		const value = await test();
		if (value) return value;
		await delay(50);
	}
	throw new Error(message);
}

/** 等到本次请求的审批卡出现，超时报错而不是一直等。 */
async function approvalFor(api, requestId) {
	const deadline = Date.now() + 20000;
	while (Date.now() < deadline) {
		const { approval } = await api.state();
		if (approval?.requestId === requestId) return approval;
		await delay(30);
	}
	throw new Error("等待审批超时");
}

function textOf(message) {
	const content = message?.content;
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : "";
}

test("多目录工作区：真实 Main、preload 与 worker 下添加移除、权限、模型工具、右栏与 Git", {
	timeout: 90000,
}, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-multi-root-host-"));
	const main = join(root, "项目");
	const data = join(root, "数据");
	const table = join(data, "表.csv");
	await mkdir(main);
	await mkdir(join(data, "子目录"), { recursive: true });
	await mkdir(join(root, "家", ".ssh"), { recursive: true });
	await writeFile(join(main, "说明.md"), "主目录\n");
	await writeFile(table, "待办,数据\n");
	await writeFile(join(data, "FLOWER.md"), "附加目录里的约定不应生效\n");
	git(data, "init", "-qb", "qa");
	git(data, "config", "user.name", "Flower QA");
	git(data, "config", "user.email", "flower-qa@example.invalid");
	const book = new Excel.Workbook();
	book.addWorksheet("报价").getCell("A1").value = "名称";
	await book.xlsx.writeFile(join(data, "表.xlsx"));
	const prompts = [];
	const users = [];
	const results = [];
	const fixture = await startMockModel({
		attachmentReply(messages) {
			const system = messages.find(({ role }) => role === "system" || role === "developer");
			prompts.push(textOf(system));
			const user = messages.findLast(({ role }) => role === "user");
			users.push(textOf(user));
			if (messages.at(-1).role === "tool") {
				results.push(textOf(messages.at(-1)));
				return { text: "好了。" };
			}
			if (textOf(user).includes("改数据"))
				return { toolCall: { name: "edit_file", args: { path: table, edits: [{ oldText: "待办", newText: "已办" }] } } };
			if (textOf(user).includes("读数据")) return { toolCall: { name: "read_text_file", args: { path: table } } };
			if (textOf(user).includes("看表"))
				return { toolCall: { name: "inspect_excel", args: { path: join(data, "表.xlsx") } } };
			return { text: "收到。" };
		},
	});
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
	desktop.choose(main);
	const session = await api.chooseWorkspace();
	const space = (state) => state.workspaces.find(({ path }) => path === main);

	// 草稿中添加：工作区随之登记到侧栏。上下级重叠、主目录本身、凭据目录被拒。
	assert.equal(space(await api.state()), undefined);
	desktop.choose(data);
	const { id: folder } = await api.addWorkspaceFolder({ session });
	assert.deepEqual(space(await api.state()).folders, [{ id: folder, label: "数据", path: data }]);
	for (const [path, reason] of [
		[data, /已在工作区中/],
		[join(data, "子目录"), /在「数据」之内/],
		[main, /工作区的主目录/],
		[root, /包含主目录/],
	]) {
		desktop.choose(path);
		await assert.rejects(api.addWorkspaceFolder({ session }), reason);
	}
	desktop.choose(join(root, "家", ".ssh"));
	await assert.rejects(api.addWorkspaceFolder({ session }), /凭据目录/);
	await assert.rejects(api.addWorkspaceFolder({ workspaceId: "未登记" }), /请选择已授权的工作区/);
	const prefix = `:${folder}`;

	// 右栏：列出、预览、编辑保存、新建改名删除、搜索、@ 补全与加入对话都按带前缀的路径交给附加目录。
	const listed = await api.listWorkspaceEntries(session, prefix, 0);
	assert.deepEqual(listed.entries.map(({ name }) => name).sort(), ["FLOWER.md", "子目录", "表.csv", "表.xlsx"].sort());
	assert.equal((await api.previewWorkspaceFile(session, `${prefix}/表.csv`)).kind, "table");
	const opened = await api.readEditableFile(session, `${prefix}/表.csv`);
	await api.saveWorkspaceFile(session, `${prefix}/表.csv`, { ...opened, text: "待办,面板\n" });
	assert.equal(await readFile(table, "utf8"), "待办,面板\n");
	assert.deepEqual(await api.createWorkspaceEntry(session, prefix, "新建.txt", "file"), { path: `${prefix}/新建.txt` });
	assert.deepEqual(await api.renameWorkspaceEntry(session, `${prefix}/新建.txt`, "改名.txt"), {
		path: `${prefix}/改名.txt`,
	});
	assert.ok((await api.workspaceFiles(session, "改名")).includes(`${prefix}/改名.txt`));
	await api.trashWorkspaceEntry(session, `${prefix}/改名.txt`);
	assert.equal(desktop.trashedPaths.at(-1), join(data, "改名.txt"));
	await assert.rejects(api.renameWorkspaceEntry(session, prefix, "别名"), /不能重命名工作区本身/);
	const found = await api.searchWorkspace(session, { query: "待办" });
	assert.deepEqual(
		found.files.map(({ path }) => path),
		[`${prefix}/表.csv`],
	);
	await api.referenceFile(session, `${prefix}/表.csv`);
	assert.deepEqual(
		(await api.state()).draft.attachments.map(({ id }) => id),
		[`file:${prefix}/表.csv`],
	);
	// 路径菜单：附加目录本身没有重命名与删除，另有「从工作区移除」。
	const menu = api.showPathMenu(session, prefix, false, true);
	await delay(50);
	const labels = desktop.menus.at(-1).map((item) => item.label);
	assert.ok(labels.includes("新建文件") && labels.includes("从工作区移除"));
	assert.ok(!labels.includes("重命名") && !labels.includes("删除"));
	desktop.menus
		.at(-1)
		.find((item) => item.label === "从工作区移除")
		.click();
	assert.equal(await menu, "remove-folder");
	// Git 页：附加目录自身所在的仓库并入清单。
	const repositories = await api.gitRepositories(session);
	assert.deepEqual(
		repositories.repositories.map(({ path, kind, name }) => [path, kind, name]),
		[[prefix, "folder", "数据"]],
	);
	assert.ok((await api.gitChanges(session, prefix)).total >= 1);

	// 模型：首条消息带附加目录里的附件，附件说明给出绝对路径；系统提示列出附加目录，FLOWER.md 只读主目录。
	const first = await api.submit(session, "看看附件");
	await desktop.event((event) => event.requestId === first.requestId && event.type === "terminal", 30000);
	assert.ok(users.at(-1).includes(`附件：${table}`));
	assert.match(prompts.at(-1), /附加目录：以下目录与工作区同等对待/);
	assert.ok(prompts.at(-1).includes(`- 数据：${data}`));
	assert.doesNotMatch(prompts.at(-1), /附加目录里的约定/);

	// 自动编辑档：修改附加目录里的文件不询问；本轮改动显示「目录名/相对路径」并可在右栏打开。
	await api.setWriteMode(session, "auto");
	const edit = await api.submit(session, "改数据");
	assert.equal(
		(await desktop.event((event) => event.requestId === edit.requestId && event.type === "terminal", 30000)).status,
		"succeeded",
	);
	assert.equal(await readFile(table, "utf8"), "已办,面板\n");
	const changes = await api.turnChanges(session, edit.requestId);
	assert.deepEqual(
		changes.files.map(({ label, open, outside }) => [label, open, outside]),
		[["数据/表.csv", `${prefix}/表.csv`, undefined]],
	);

	// 请求批准档：审批卡显示「目录名/相对路径」，记住方式为工作区。
	await api.setWriteMode(session, "ask");
	await writeFile(table, "待办,数据\n");
	const asked = await api.submit(session, "改数据");
	let approval = await approvalFor(api, asked.requestId);
	assert.equal(approval.file, "数据/表.csv");
	assert.equal(approval.remember, "workspace");
	// 有任务在跑时不能移除附加目录。
	await assert.rejects(
		api.removeWorkspaceFolder(space(await api.state()).workspaceId, folder),
		/请等待此工作区中的任务结束/,
	);
	await api.decideApproval(approval.id, "deny");
	await desktop.event((event) => event.requestId === asked.requestId && event.type === "terminal", 30000);

	// 同一工作区新开的会话同样把附加目录当作工作区内：自动编辑档下修改不询问。
	const other = await api.manageSidebar("workspace", space(await api.state()).workspaceId, "create");
	await api.setWriteMode(other, "auto");
	await writeFile(table, "待办,数据\n");
	const second = await api.submit(other, "改数据");
	assert.equal(
		(await desktop.event((event) => event.requestId === second.requestId && event.type === "terminal", 30000)).status,
		"succeeded",
	);
	assert.equal(await readFile(table, "utf8"), "已办,数据\n");
	assert.ok(prompts.at(-1).includes(`- 数据：${data}`));

	// 分析工具：inspect_excel 以绝对路径读取附加目录里的工作簿。
	await api.selectSession(session);
	const inspect = await api.submit(session, "看表");
	assert.equal(
		(await desktop.event((event) => event.requestId === inspect.requestId && event.type === "terminal", 30000)).status,
		"succeeded",
	);
	assert.match(results.at(-1), /"name":"报价"/);

	// 自动化：同一工作区的计划在自动编辑档下修改附加目录里的文件，不询问。
	await writeFile(table, "待办,数据\n");
	const plan = await api.saveAutomation(undefined, {
		title: "整理数据",
		prompt: "改数据",
		frequency: "daily",
		time: "03:00",
		weekday: 0,
		writeMode: "auto",
		workspaceId: space(await api.state()).workspaceId,
	});
	const scheduled = await api.runAutomation(plan);
	const ran = await until(async () =>
		(await api.automationState()).runs.find(
			(run) => run.id === scheduled && !["queued", "starting", "running"].includes(run.status),
		),
	);
	assert.equal(ran.status, "succeeded");
	assert.equal(await readFile(table, "utf8"), "已办,数据\n");

	// 附加目录被换成同名的另一个目录：裁决按工作区外询问，审批卡显示绝对路径、记住方式为这个位置（读取与写入都如此）。
	await rename(data, join(root, "数据-原"));
	await mkdir(data);
	await writeFile(table, "待办,数据\n");
	await api.setWriteMode(session, "ask");
	for (const [text, category] of [
		["改数据", "write"],
		["读数据", "read"],
	]) {
		const pending = await api.submit(session, text);
		const card = await approvalFor(api, pending.requestId);
		assert.deepEqual([card.category, card.file, card.remember], [category, table, "path"]);
		await api.decideApproval(card.id, "deny");
		await desktop.event((event) => event.requestId === pending.requestId && event.type === "terminal", 30000);
	}
	await rm(data, { recursive: true });
	await rename(join(root, "数据-原"), data);

	// 重启后附加目录仍在。
	await desktop.restart();
	await desktop.state((state) => state.ready);
	assert.deepEqual(space(await api.state()).folders, [{ id: folder, label: "数据", path: data }]);

	// 目录被移走：右栏说明原因，@ 补全与搜索跳过它，模型修改改为按工作区外询问。
	await api.selectSession(session);
	await rename(data, join(root, "数据-旧"));
	await assert.rejects(api.listWorkspaceEntries(session, prefix, 0), /找不到这个目录/);
	assert.deepEqual(await api.workspaceFiles(session, "表"), []);
	await rename(join(root, "数据-旧"), data);

	// 移除后：文件仍在，右栏路径失效，模型修改按工作区外询问（「始终允许」只能记住这个位置）。
	await api.removeWorkspaceFolder(space(await api.state()).workspaceId, folder);
	assert.deepEqual(space(await api.state()).folders, []);
	assert.ok(await stat(table));
	await assert.rejects(api.listWorkspaceEntries(session, prefix, 0), /已不在工作区中/);
	await api.setWriteMode(session, "auto");
	await writeFile(table, "待办,数据\n");
	const outside = await api.submit(session, "改数据");
	approval = await approvalFor(api, outside.requestId);
	assert.equal(approval.file, table);
	assert.equal(approval.remember, "path");
	await api.decideApproval(approval.id, "deny");
	await desktop.event((event) => event.requestId === outside.requestId && event.type === "terminal", 30000);
	assert.doesNotMatch(prompts.at(-1), /附加目录/);
});
