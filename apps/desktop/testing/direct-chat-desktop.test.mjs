import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { directId } from "../workbench/direct-chat.mjs";
import { saveFirstIntent } from "../workbench/first-session.mjs";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

const textOf = ({ content }) =>
	typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join("");
const gone = (path) => assert.rejects(access(path), { code: "ENOENT" });
async function until(check, label) {
	for (let tries = 0; tries < 300; tries++) {
		const found = await check();
		if (found) return found;
		await delay(20);
	}
	throw new Error(`等不到：${label}`);
}

/** 进程还在不在。@param {number} pid 进程号 @returns {boolean} 是否 */
function alive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** 从最后一轮分叉，或改写最后一问重新发送。@returns {Promise<string>} 新会话 */
async function forked(api, session, mode = "fork", input = "") {
	const { requestId } = (await api.history(session)).at(-1);
	const { revision } = await api.sessionRevisionPreview(session, requestId, mode);
	return (await api.applySessionRevision(session, requestId, mode, revision, input, [])).id;
}

/**
 * 全新资料目录，只配好模型，不选工作区。消息里「写：文件名=内容」写文件，「跑：命令」运行命令，「读：路径」读文件，
 * 「交给伙伴名：任务」交给伙伴，「后台：命令」在后台运行，其余直接回答。
 */
async function setup(t) {
	const root = await mkdtemp(join(tmpdir(), "flower-direct-chat-"));
	const systems = [];
	const fixture = await startMockModel({
		attachmentReply(messages) {
			const last = messages.at(-1);
			systems.push(textOf(messages.find(({ role }) => role === "system" || role === "developer") ?? { content: "" }));
			if (last.role === "tool") return { text: `结果：${textOf(last)}` };
			const prompt = textOf(messages.findLast(({ role }) => role === "user"));
			const [, partner, task] = /交给([^：]+)：(.+)$/m.exec(prompt) ?? [];
			if (partner) return { toolCall: { name: "ask_partner", args: { partner, task } } };
			const service = /后台：(.+)$/m.exec(prompt)?.[1];
			if (service) return { toolCall: { name: "run_command", args: { command: service, background: true } } };
			const [, name, content] = /写：([^=]+)=(.*)$/m.exec(prompt) ?? [];
			if (name) return { toolCall: { name: "write_file", args: { path: name, content } } };
			const command = /跑：(.+)$/m.exec(prompt)?.[1];
			if (command) return { toolCall: { name: "run_command", args: { command } } };
			const path = /读：(.+)$/m.exec(prompt)?.[1];
			if (path) return { toolCall: { name: "read_text_file", args: { path } } };
			return { text: "好的。" };
		},
	});
	const desktop = await launchDesktop(root);
	t.after(async () => {
		await desktop.close();
		await fixture.close();
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	});
	const { api } = desktop;
	await desktop.state((state) => state.ready);
	await api.saveModel({ serviceId: "", name: "回环", baseUrl: fixture.baseUrl, modelId: fixture.modelId, apiKey: "" });
	const ask = async (id, text) => {
		const { requestId } = await api.submit(id, text);
		const { status } = await desktop.event((event) => event.requestId === requestId && event.type === "terminal", 30000);
		assert.equal(status, "succeeded", text);
		return (await api.history(id)).find((row) => row.requestId === requestId).text;
	};
	const documents = join(root, "文档");
	const session = async (id) => (await api.state()).sessions.find((entry) => entry.id === id);
	return { root, documents, desktop, api, ask, session, systems, profile: join(root, "profile", "local-workbench") };
}

test("全新安装：打开就能打字发送，没有选文件夹的窗口；只聊天不留文件夹；写出的文件按对话分开，重启后还能打开", {
	timeout: 90_000,
}, async (t) => {
	const { documents, desktop, api, ask, session, systems, profile } = await setup(t);
	const home = await api.state();
	assert.equal(home.draft.direct, true, "打开就停在直接对话的草稿");
	assert.equal(home.workspaces[0].direct, true);
	const first = home.selected;
	assert.equal(await ask(first, "你好"), "好的。");
	assert.match(systems.at(-1), /没有选工作区的直接对话/);
	assert.equal((await session(first)).workspace, "对话");
	await delay(50);
	assert.deepEqual(await readdir(documents), [], "只聊天不留文件夹");
	await assert.rejects(api.openDirectSessionFolder(first), /还没有文件/);

	// 两条说法相同、写同名文件的对话互不覆盖。
	const second = await api.newSession(first);
	assert.equal((await api.state()).draft.direct, true, "新对话沿用直接对话");
	await ask(second, "写：计划.txt=甲");
	const third = await api.newSession(second);
	await ask(third, "写：计划.txt=甲");
	const [a, b] = [await session(second), await session(third)];
	assert.notEqual(a.path, b.path);
	assert.equal(basename(b.path), `${basename(a.path)} 2`);
	assert.equal(await readFile(join(a.path, "计划.txt"), "utf8"), "甲");
	assert.equal(a.workspaceId, b.workspaceId, "侧栏同在「对话」一组");

	// 只看不写的命令建出的空文件夹，结束后清掉。
	const fourth = await api.newSession(third);
	await api.setWriteMode(fourth, "full");
	assert.match(await ask(fourth, "跑：pwd"), /文档/);
	const { path } = await session(fourth);
	await until(
		() =>
			access(path).then(
				() => false,
				() => true,
			),
		"空文件夹清掉",
	);

	await desktop.restart();
	await desktop.state((state) => state.ready);
	await api.selectSession(second);
	await api.openDirectSessionFolder(second);
	assert.equal(desktop.openedPaths.at(-1), a.path);
	assert.deepEqual(
		(await api.listWorkspaceEntries(second, ".", 0)).entries.map(({ name }) => name),
		["计划.txt"],
	);
	const stored = JSON.parse(await readFile(join(profile, "workbench.json"), "utf8"));
	assert.equal(stored.workspaces.filter(({ workspace }) => workspace.direct).length, 1);
	// 「对话」一组固定存在。
	for (const operation of ["delete", "rename"])
		await assert.rejects(
			api.manageSidebar("workspace", directId, operation, operation === "delete" ? 4 : "改名"),
			/无效/,
		);
});

test("中途加文件夹：下一条就能读，不串到别的对话；分叉后各自保留，移除时一起移除；重启后还在", {
	timeout: 90_000,
}, async (t) => {
	const { root, desktop, api, ask, session, systems } = await setup(t);
	const data = join(root, "数据");
	await mkdir(data);
	await writeFile(join(data, "表.txt"), "内容-哨兵");
	const first = (await api.state()).selected;
	await ask(first, "你好");
	desktop.choose(data);
	const { id } = await api.addWorkspaceFolder({ session: first });
	assert.match(await ask(first, `读：${join(data, "表.txt")}`), /内容-哨兵/);
	assert.match(systems.at(-1), new RegExp(`附加目录[\\s\\S]*${data}`));
	assert.deepEqual((await session(first)).folders, [{ id, label: "数据", path: data }]);

	const other = await api.newSession(first);
	assert.deepEqual((await api.state()).draft.folders, []);
	await api.selectSession(first);
	const fork = await forked(api, first);
	assert.equal((await session(fork)).path, (await session(first)).path);
	await desktop.restart();
	await desktop.state((state) => state.ready);
	for (const entry of [first, fork]) assert.equal((await session(entry)).folders[0].id, id);
	await api.selectSession(fork);
	await api.removeWorkspaceFolder(directId, id, fork);
	assert.deepEqual([(await session(first)).folders, (await session(fork)).folders], [[], []]);
	await assert.rejects(api.addWorkspaceFolder({ workspaceId: directId }), /已授权的工作区/);
	assert.ok(other);
});

test("删除对话：文件缺省留着；勾选后移到回收站，只在这个文件夹没变、没有别的对话在用时才给选", {
	timeout: 90_000,
}, async (t) => {
	const { root, desktop, api, ask, session } = await setup(t);
	const first = (await api.state()).selected;
	await ask(first, "写：甲.txt=甲");
	const { path } = await session(first);
	const folder = () => api.directSessionFolder(first);
	await until(async () => (await folder()).recyclable, "记下文件夹身份");
	// 分叉出来的与它共用文件夹时不能移走。
	const fork = await forked(api, first);
	assert.deepEqual(await folder(), { path, exists: true, recyclable: false });
	await api.manageSidebar("session", fork, "delete", { trash: true });
	assert.equal(await readFile(join(path, "甲.txt"), "utf8"), "甲", "共用时勾选也不移");
	assert.equal((await folder()).recyclable, true);
	// 用户自己把它选作别的对话的附加目录、或换成了另一个文件夹，也不移。
	await api.selectSession(first);
	const second = await api.newSession(first);
	desktop.choose(path);
	const added = await api.addWorkspaceFolder({ session: second });
	assert.equal((await folder()).recyclable, false);
	await api.removeWorkspaceFolder(directId, added.id, second);
	await api.manageSidebar("session", first, "delete", { trash: true });
	await gone(path);
	assert.deepEqual(desktop.trashedPaths.at(-1), path);

	await ask(second, "写：乙.txt=乙");
	const kept = (await session(second)).path;
	await api.manageSidebar("session", second, "delete");
	assert.equal(await readFile(join(kept, "乙.txt"), "utf8"), "乙");
	assert.equal((await api.state()).draft.direct, true, "删光了停在新对话");
	assert.ok(root);
});

test("沿用上次的选择：选过工作区后新对话还在工作区；伙伴、自动化与群聊不选工作区也能用，各用自己的文件夹", {
	timeout: 90_000,
}, async (t) => {
	const { root, documents, desktop, api, ask, session, profile } = await setup(t);
	// 伙伴：没有任何工作区时直接开对话。
	const partner = await api.savePartner({
		name: "小助手",
		intro: "",
		persona: "",
		writeMode: "auto",
		model: null,
		avatar: { preset: "a01" },
	});
	const opened = await api.openPartnerChat(partner.id, { fresh: true });
	assert.equal((await api.state()).draft.direct, true);
	await ask(opened.session, "写：笔记.txt=伙伴");
	assert.equal((await session(opened.session)).partner.id, partner.id);

	// 自动化：每次运行各用一个文件夹。
	const plan = await api.saveAutomation(undefined, {
		title: "日报",
		prompt: "写：日报.txt=今天",
		frequency: "daily",
		time: "03:00",
		weekday: 0,
		writeMode: "auto",
		workspaceId: directId,
	});
	for (let run = 1; run <= 2; run++) {
		await api.runAutomation(plan);
		await until(async () => {
			const { runs } = await api.automationState();
			return runs.filter((entry) => entry.plan === plan && entry.status === "succeeded").length === run;
		}, `第 ${run} 次运行`);
	}
	const [day] = await readdir(join(documents, "Flower Desktop"));
	assert.deepEqual(
		(await readdir(join(documents, "Flower Desktop", day))).filter((name) => name.startsWith("日报")).sort(),
		["日报", "日报 2"],
	);

	// 群聊：全群一个文件夹，名字用群名。
	const other = await api.savePartner({
		name: "二号",
		intro: "",
		persona: "",
		writeMode: "auto",
		model: null,
		avatar: { preset: "a02" },
	});
	const group = await api.saveGroup({
		name: "评审群",
		members: [partner.id, other.id],
		leader: partner.id,
		workspaceId: directId,
	});
	await api.selectGroup(group.id ?? group);
	const view = (await api.state()).group;
	assert.equal(basename(view.path), "评审群");
	assert.equal(view.workspaceId, directId);

	// 选过工作区后，新对话沿用工作区；工作区的对话、分组与以前一样。
	const workspace = join(root, "项目");
	await mkdir(workspace);
	desktop.choose(workspace);
	const own = await api.chooseWorkspace();
	await ask(own, "写：说明.txt=工作区");
	assert.equal(await readFile(join(workspace, "说明.txt"), "utf8"), "工作区");
	const next = await api.newSession(own);
	assert.equal((await api.state()).draft.path, workspace);
	await ask(next, "你好");
	const stored = JSON.parse(await readFile(join(profile, "workbench.json"), "utf8"));
	assert.equal(stored.homeWorkspace, (await session(next)).workspaceId);
	await gone(join(workspace, "Flower Desktop"));
});

test("位置：可以改、能恢复默认，只影响新对话；用不了时换到应用资料目录并说明；不能选某条对话自己的文件夹", {
	timeout: 90_000,
}, async (t) => {
	const { root, documents, desktop, api, ask, session, profile } = await setup(t);
	const standard = join(documents, "Flower Desktop");
	assert.deepEqual(await api.directFolder(), { path: standard, custom: false });
	const first = (await api.state()).selected;
	await ask(first, "写：甲.txt=甲");
	const own = join(root, "我的文件");
	await mkdir(own);
	desktop.choose(own);
	assert.deepEqual(await api.chooseDirectFolder(), { path: own, custom: true });
	const second = await api.newSession(first);
	await ask(second, "写：乙.txt=乙");
	assert.ok((await session(second)).path.startsWith(own));
	assert.ok((await session(first)).path.startsWith(standard), "已有的不动");
	desktop.choose((await session(first)).path);
	await assert.rejects(api.chooseDirectFolder(), /某条对话自己的文件夹/);

	await rm(own, { recursive: true });
	const third = await api.newSession(second);
	await ask(third, "写：丙.txt=丙");
	const { path } = await session(third);
	assert.ok(path.startsWith(join(profile, "对话文件")));
	const notice = desktop.updates.find(({ kind, text }) => kind === "notice" && /想放文件的位置用不了/.test(text));
	assert.ok(notice.text.includes(path), "说明实际放在哪里");
	assert.deepEqual(await api.resetDirectFolder(), { path: standard, custom: false });
});

test("编辑重发与意外退出后恢复：文件夹与附加目录都跟着走，草稿里加的也在；@ 列出的文件各看各的", {
	timeout: 90_000,
}, async (t) => {
	const { root, desktop, api, ask, session, profile } = await setup(t);
	const data = join(root, "数据");
	await mkdir(data);
	await writeFile(join(data, "表.txt"), "内容-哨兵");
	// 还没发送时就加上文件夹，第一条消息就能读到。
	const first = (await api.state()).selected;
	desktop.choose(data);
	const { id } = await api.addWorkspaceFolder({ session: first });
	assert.deepEqual((await api.state()).draft.folders, [{ id, label: "数据", path: data }]);
	assert.match(await ask(first, `读：${join(data, "表.txt")}`), /内容-哨兵/);
	await ask(first, "写：甲.txt=甲");
	const { path, folders } = await session(first);

	const edited = await forked(api, first, "edit", "写：改.txt=改");
	await desktop.event((event) => event.sessionId === edited && event.type === "terminal", 30000);
	assert.deepEqual([(await session(edited)).path, (await session(edited)).folders], [path, folders]);
	assert.deepEqual((await readdir(path)).sort(), ["改.txt", "甲.txt"].sort());

	// 编号相同、文件夹不同：刚列过一条的，马上换另一条不能拿到上一条的清单。
	const second = await api.newSession(edited);
	await ask(second, "写：乙.txt=乙");
	const mine = async (entry) => {
		await api.selectSession(entry);
		return (await api.workspaceFiles(entry, "txt")).filter((name) => !name.includes("数据")).sort();
	};
	assert.deepEqual(await mine(second), ["乙.txt"]);
	assert.deepEqual(
		(await mine(first)).filter((name) => /[甲乙改]/.test(name)),
		["改.txt", "甲.txt"].sort(),
	);
	assert.deepEqual(await mine(second), ["乙.txt"]);

	// 首条消息已被接收、侧栏还没存下时退出：恢复后仍是原来的文件夹与附加目录。
	await desktop.close();
	const store = join(profile, "workbench.json");
	const stored = JSON.parse(await readFile(store, "utf8"));
	await saveFirstIntent(
		join(profile, "sessions"),
		stored.sessions.find((entry) => entry.id === first),
	);
	stored.sessions = stored.sessions.filter((entry) => entry.id !== first);
	await writeFile(store, JSON.stringify({ ...stored, selected: "" }));
	await desktop.launch();
	await desktop.state((state) => state.ready);
	assert.equal((await api.state()).selected, first, "停在恢复出来的对话，不是新草稿");
	assert.deepEqual([(await session(first)).path, (await session(first)).folders], [path, folders]);
});

test("删除对话前先停下伙伴留在后台的命令；文件夹被换成别的就不移走", { timeout: 90_000 }, async (t) => {
	const { desktop, api, ask, session } = await setup(t);
	const helper = {
		intro: "",
		persona: "",
		writeMode: "full",
		model: null,
		avatar: { preset: "a01" },
	};
	await api.savePartner({ ...helper, name: "执行" });
	const first = (await api.state()).selected;
	await api.setWriteMode(first, "full");
	await ask(first, "写：甲.txt=甲");
	await ask(first, "交给执行：后台：echo $$ > 进程.txt; exec sleep 60");
	const { path } = await session(first);
	const pid = Number(
		await until(
			() =>
				readFile(join(path, "进程.txt"), "utf8").then(
					(text) => text.trim(),
					() => "",
				),
			"后台命令启动",
		),
	);
	assert.equal(alive(pid), true);
	assert.equal((await api.directSessionFolder(first)).exists, true);
	await api.manageSidebar("session", first, "delete");
	await until(() => !alive(pid), "后台命令停下");
	assert.equal(await readFile(join(path, "甲.txt"), "utf8"), "甲");

	const second = (await api.state()).selected;
	await ask(second, "写：乙.txt=乙");
	const own = (await session(second)).path;
	await until(async () => (await api.directSessionFolder(second)).recyclable, "记下文件夹身份");
	// 移走以后又聊了一轮才放上同名的另一个：原来记下的身份不能被它顶替。
	await rename(own, `${own}-移开`);
	await ask(second, "还在吗");
	await delay(100);
	await mkdir(own);
	await writeFile(join(own, "别人的.txt"), "别动");
	await ask(second, "再聊一句");
	await delay(100);
	assert.deepEqual(await api.directSessionFolder(second), { path: own, exists: true, recyclable: false });
	await api.manageSidebar("session", second, "delete", { trash: true });
	assert.equal(await readFile(join(own, "别人的.txt"), "utf8"), "别动");
	assert.deepEqual(desktop.trashedPaths, []);
});

test("草稿里先建文件：发出后还是那个文件夹，与别的对话不重合；没存下的附加目录不生效", {
	timeout: 90_000,
}, async (t) => {
	const { root, desktop, api, ask, session, profile } = await setup(t);
	const first = (await api.state()).selected;
	await api.createWorkspaceEntry(first, ".", "提纲.md", "file");
	const { path } = (await api.state()).draft;
	assert.deepEqual(await readdir(path), ["提纲.md"]);
	await ask(first, "写：正文.md=正文");
	assert.equal((await session(first)).path, path);
	assert.deepEqual((await readdir(path)).sort(), ["提纲.md", "正文.md"].sort());

	const second = await api.newSession(first);
	await api.createWorkspaceEntry(second, ".", "另一份.md", "file");
	await ask(second, "你好");
	const third = await api.newSession(second);
	const taken = (await api.state()).sessions.map((entry) => entry.path);
	assert.equal(taken.includes((await api.state()).draft.path), false, "草稿的暂定位置不与别的对话重合");
	assert.deepEqual((await api.listWorkspaceEntries(third, ".", 0)).entries, []);

	// 磁盘写不进时：提示失败，草稿里也不留下这个目录。
	const data = join(root, "数据");
	await mkdir(data);
	const store = join(profile, "workbench.json");
	const kept = await readFile(store);
	await rm(store);
	await mkdir(join(store, "占住"), { recursive: true });
	desktop.choose(data);
	await assert.rejects(api.addWorkspaceFolder({ session: third }));
	assert.deepEqual((await api.state()).draft.folders, []);
	const pushed = () => desktop.updates.findLast(({ kind }) => kind === "state")?.state.draft.folders;
	await until(() => pushed()?.length === 0, "界面也收到还原后的清单");
	await rm(store, { recursive: true });
	await writeFile(store, kept);
});

test("删群聊、移除群所在的工作区时，停下成员留在后台的命令", { timeout: 90_000 }, async (t) => {
	const { root, desktop, api } = await setup(t);
	const members = [];
	for (const [name, writeMode] of [
		["执行", "full"],
		["旁听", "read"],
	])
		members.push(
			await api.savePartner({ name, intro: "", persona: "", writeMode, model: null, avatar: { preset: "a01" } }),
		);
	/** 建群并让成员启动一条后台命令。@returns {Promise<{id: string, pid: number}>} 群与进程号 */
	const serve = async (workspaceId, name) => {
		const { id } = await api.saveGroup({
			name,
			members: members.map((member) => member.id),
			autoDivide: false,
			workspaceId,
		});
		await api.selectGroup(id);
		const { path } = (await api.state()).group;
		await api.sendGroup(id, "@执行 后台：echo $$ > 进程.txt; exec sleep 60");
		const file = join(path, "进程.txt");
		const pid = Number(
			await until(
				() =>
					readFile(file, "utf8").then(
						(text) => text.trim(),
						() => "",
					),
				"后台命令启动",
			),
		);
		await desktop.state((state) => state.group?.id === id && state.group.running === false);
		assert.equal(alive(pid), true);
		return { id, pid };
	};
	const direct = await serve(directId, "值班群");
	await api.removeGroup(direct.id);
	await until(() => !alive(direct.pid), "删群后命令停下");

	const project = join(root, "项目");
	await mkdir(project);
	desktop.choose(project);
	const workspaceId = await api.pickGroupWorkspace();
	const own = await serve(workspaceId, "项目群");
	await api.manageSidebar("workspace", workspaceId, "delete", 0);
	await until(() => !alive(own.pid), "移除工作区后命令停下");
});

test("移到工作区：同一条对话接着在工作区里做；原来的文件只归它用，历史、附件与撤销都不会碰到工作区里的同名文件；重启、分叉照常", {
	timeout: 120_000,
}, async (t) => {
	const { root, desktop, api, ask, session, systems, profile } = await setup(t);
	const project = join(root, "项目");
	const data = join(root, "数据");
	for (const path of [project, data]) await mkdir(path);
	for (const name of ["报告.txt", "附件.txt"]) await writeFile(join(project, name), `工作区的${name}`);
	await writeFile(join(data, "表.txt"), "数据-哨兵");

	const first = (await api.state()).selected;
	// 文件夹按第一句话命名，不能含「写：」，否则模拟模型会把附件说明里的路径当成指令。
	await ask(first, "起草一份报告");
	await ask(first, "写：报告.txt=原来的报告");
	const { path } = await session(first);
	await writeFile(join(path, "附件.txt"), "原来的附件");
	desktop.choose(data);
	const extra = await api.addWorkspaceFolder({ session: first });
	await api.referenceFile(first, "附件.txt");
	await ask(first, "看看附件");

	// 选文件夹时取消，什么都不变。
	desktop.choose(undefined);
	assert.equal(await api.moveSession(first, {}), undefined);
	assert.equal((await session(first)).direct, true);
	desktop.choose(project);
	assert.equal(await api.moveSession(first, {}), "项目");
	const moved = await session(first);
	assert.equal(moved.path, project);
	assert.equal(moved.direct, undefined);
	const [own, added] = moved.folders;
	assert.deepEqual([own.path, added.path, added.id], [path, data, extra.id]);
	assert.deepEqual(moved.moved, { path, prefix: `:${own.id}/` });
	const space = (await api.state()).workspaces.find(({ workspaceId }) => workspaceId === moved.workspaceId);
	assert.deepEqual([space.workspace, space.folders], ["项目", []], "工作区上没有多出这条对话的文件夹");
	await assert.rejects(api.moveSession(first, { workspaceId: moved.workspaceId }), /已经在工作区里/);

	// 历史分得清哪几轮在原来的文件夹。
	const rows = await api.history(first);
	assert.deepEqual(
		rows.map(({ earlier }) => earlier),
		[true, true, true],
	);
	const [change] = (await api.turnChanges(first, rows[1].requestId)).files;
	assert.deepEqual([change.path, change.open, change.status], ["报告.txt", `:${own.id}/报告.txt`, "ready"]);
	const sent = rows[2].attachments[0];
	assert.match((await api.previewAttachment(first, rows[2].requestId, sent.id)).text, /原来的附件/);
	assert.deepEqual(await api.resolveReplyPaths(first, [`:${own.id}/报告.txt`, "报告.txt", `:${own.id}/没有.txt`]), [
		{ path: `:${own.id}/报告.txt` },
		{ path: "报告.txt" },
		{},
	]);

	// 编辑重发、重新回答移动前的那一轮：给模型的还是原来那份附件。
	const messages = async (id) =>
		(await readFile(join(profile, "sessions", `${id}.json`), "utf8")).split('"messages"').at(-1);
	const edited = await forked(api, first, "edit", "换个问法");
	await until(async () => (await api.history(edited)).at(-1)?.status === "succeeded", "编辑重发答完");
	assert.match(await messages(edited), /原来的附件/);
	assert.doesNotMatch(await messages(edited), /工作区的附件/);
	await api.manageSidebar("session", edited, "delete");
	await api.selectSession(first);
	const again = await api.regenerateTurn(first, rows[2].requestId);
	await desktop.event((event) => event.requestId === again.record.requestId && event.type === "terminal", 30000);
	assert.match(await messages(first), /原来的附件/);
	assert.doesNotMatch(await messages(first), /工作区的附件/);

	// 接着聊：相对路径与命令都在工作区里，原来的文件按绝对路径直接能写，不询问。
	assert.match(await ask(first, "读：报告.txt"), /工作区的报告/);
	assert.match(systems.at(-1), /原来没有选工作区/);
	assert.match(systems.at(-1), new RegExp(`附加目录[\\s\\S]*${path}[\\s\\S]*${data}`));
	await ask(first, `写：${join(path, "补充.txt")}=补充`);
	assert.equal(await readFile(join(path, "补充.txt"), "utf8"), "补充");
	await ask(first, "写：新稿.txt=新稿");
	assert.equal(await readFile(join(project, "新稿.txt"), "utf8"), "新稿");
	assert.equal((await api.history(first)).at(-1).earlier, undefined);

	// 撤销移动前写的文件，工作区里的同名文件不动。
	await api.undoTurnChanges(first, rows[1].requestId, ["报告.txt"]);
	await gone(join(path, "报告.txt"));
	assert.equal(await readFile(join(project, "报告.txt"), "utf8"), "工作区的报告.txt");

	// 侧边追问、分叉、重启都还能用；从它新建的对话不带原来的文件夹。
	await api.openSideChat(first);
	const fresh = await api.newSession(first);
	const { draft } = await api.state();
	assert.deepEqual([draft.path, draft.folders, draft.moved], [project, undefined, undefined]);
	await ask(fresh, "你好");
	assert.doesNotMatch(systems.at(-1), /附加目录/);
	await api.selectSession(first);
	const fork = await forked(api, first);
	assert.deepEqual((await session(fork)).moved, moved.moved);
	await desktop.restart();
	await desktop.state((state) => state.ready);
	await api.selectSession(first);
	assert.equal((await session(first)).path, project);
	assert.equal((await api.history(first))[0].earlier, true);
	assert.deepEqual(await api.sideChatHistory(first), []);
	assert.match(await ask(first, `读：${join(data, "表.txt")}`), /数据-哨兵/);
	await api.selectSession(fork);
	assert.match(await ask(fork, "读：报告.txt"), /工作区的报告/);

	// 删除时照样说明原来的文件夹；它自己带着的目录可以单独去掉。
	await api.manageSidebar("session", fork, "delete");
	assert.deepEqual(await api.directSessionFolder(first), { path, exists: true, recyclable: true });
	await api.selectSession(first);
	await api.removeWorkspaceFolder(moved.workspaceId, own.id, first);
	assert.deepEqual(
		(await session(first)).folders.map(({ id }) => id),
		[extra.id],
	);
	const shown = (await api.history(first))[2];
	await assert.rejects(api.previewAttachment(first, shown.requestId, shown.attachments[0].id), /已不在工作区/);
	const [outside] = (await api.turnChanges(first, rows[1].requestId)).files;
	assert.equal(outside.open, undefined, "去掉以后不会改去打开工作区里的同名文件");
	assert.deepEqual([outside.outside, outside.label], [true, join(path, "报告.txt")], "写出完整位置");
	await api.manageSidebar("session", first, "delete", { trash: true });
	await gone(path);
	assert.equal(await readFile(join(project, "新稿.txt"), "utf8"), "新稿");
});

test("移到工作区：还在忙时不能移；没存下就完全保持原样；同名的新对话不会用到它原来的文件夹；只聊过天的不多出文件夹", {
	timeout: 90_000,
}, async (t) => {
	const { root, desktop, api, ask, session, profile } = await setup(t);
	const project = join(root, "项目");
	await mkdir(project);
	const first = (await api.state()).selected;
	await api.setWriteMode(first, "full");
	await ask(first, "写：稿.txt=甲");
	const { path } = await session(first);
	await ask(first, "后台：sleep 60");
	desktop.choose(project);
	await assert.rejects(api.moveSession(first, {}), /后台命令/);
	assert.equal((await session(first)).direct, true);
	const command = (await api.backgroundTasks()).find(({ kind }) => kind === "shell");
	await api.stopShellJob(first, command.id);

	const store = join(profile, "workbench.json");
	const kept = await readFile(store);
	await rm(store);
	await mkdir(join(store, "占住"), { recursive: true });
	desktop.choose(project);
	await assert.rejects(api.moveSession(first, {}));
	assert.deepEqual([(await session(first)).path, (await session(first)).direct], [path, true]);
	assert.equal((await api.state()).workspaces.length, 1, "也不登记工作区");
	await rm(store, { recursive: true });
	await writeFile(store, kept);
	assert.match(await ask(first, "读：稿.txt"), /甲/);

	// 移走后把原来的文件夹删掉，说法相同的新对话也不会落到同一个位置。
	desktop.choose(project);
	await api.moveSession(first, {});
	await rm(path, { recursive: true });
	await api.selectSession(first);
	const { workspaces } = await api.state();
	const second = await api.manageSidebar("workspace", workspaces[0].workspaceId, "create");
	await ask(second, "写：稿.txt=甲");
	assert.notEqual((await session(second)).path, path);

	// 原来的文件夹读不到时不移，不能当成没有文件。
	const { path: blocked } = await session(second);
	await rename(blocked, `${blocked}-拔掉`);
	await symlink(project, blocked, process.platform === "win32" ? "junction" : "dir");
	await assert.rejects(api.moveSession(second, { workspaceId: (await session(first)).workspaceId }), /读不到/);
	assert.deepEqual([(await session(second)).path, (await session(second)).direct], [blocked, true]);
	// 以前有过、现在不见的照样记着，放回来接着能用。
	await rm(blocked);
	await api.moveSession(second, { workspaceId: (await session(first)).workspaceId });
	assert.deepEqual(
		(await session(second)).folders.map((folder) => folder.path),
		[blocked],
	);
	await rename(`${blocked}-拔掉`, blocked);
	await api.selectSession(second);
	const [{ requestId: wrote }] = await api.history(second);
	const [{ open }] = (await api.turnChanges(second, wrote)).files;
	assert.equal((await api.previewWorkspaceFile(second, open)).text, "甲");

	const third = await api.manageSidebar("workspace", workspaces[0].workspaceId, "create");
	await ask(third, "你好");
	assert.equal(await api.moveSession(third, { workspaceId: (await session(first)).workspaceId }), "项目");
	assert.deepEqual((await session(third)).folders, []);
	assert.match(await ask(third, "写：你好.txt=好"), /结果/);
	assert.equal(await readFile(join(project, "你好.txt"), "utf8"), "好");
});

test("移到它自己加过的文件夹：重新回答照样读到那份附件；附件所在的目录移除后，重新回答在动旧回答之前就报错", {
	timeout: 60_000,
}, async (t) => {
	const { root, desktop, api, ask, session, profile } = await setup(t);
	const [data, spare] = [join(root, "数据"), join(root, "备用")];
	for (const path of [data, spare]) await mkdir(path);
	await writeFile(join(data, "表.txt"), "数据-哨兵");
	await writeFile(join(spare, "单.txt"), "备用-哨兵");
	const id = (await api.state()).selected;
	await ask(id, "你好");
	desktop.choose(data);
	const own = await api.addWorkspaceFolder({ session: id });
	desktop.choose(spare);
	const extra = await api.addWorkspaceFolder({ session: id });
	await api.referenceFile(id, `:${own.id}/表.txt`);
	await ask(id, "看看表");
	await api.referenceFile(id, `:${own.id}/表.txt`);
	desktop.choose(data);
	assert.equal(await api.moveSession(id, {}), "数据");
	const moved = await session(id);
	assert.deepEqual([moved.path, moved.folders.map(({ path }) => path)], [data, [spare]]);
	assert.deepEqual(
		moved.attachments.map(({ id: ref }) => ref),
		["file:表.txt"],
		"还没发出的附件也换算好",
	);
	const record = join(profile, "sessions", `${id}.json`);
	const before = (await api.history(id)).at(-1);
	assert.match((await api.previewAttachment(id, before.requestId, before.attachments[0].id)).text, /数据-哨兵/);
	const again = await api.regenerateTurn(id, before.requestId);
	const done = await desktop.event(
		(event) => event.requestId === again.record.requestId && event.type === "terminal",
		30000,
	);
	assert.equal(done.status, "succeeded");
	assert.match((await readFile(record, "utf8")).split('"messages"').at(-1), /数据-哨兵/);

	await api.referenceFile(id, `:${extra.id}/单.txt`);
	await ask(id, "看看单");
	const last = (await api.history(id)).at(-1);
	await rename(spare, `${spare}-拔掉`);
	await assert.rejects(api.regenerateTurn(id, last.requestId), /读不到附件「单\.txt」/);
	await rename(`${spare}-拔掉`, spare);
	await api.removeWorkspaceFolder(moved.workspaceId, extra.id, id);
	await assert.rejects(api.regenerateTurn(id, last.requestId), /已不在工作区/);
	assert.deepEqual((await api.history(id)).at(-1), last, "旧回答还在");
});
