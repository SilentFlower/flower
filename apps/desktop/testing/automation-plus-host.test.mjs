import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

/** 可用的 safeStorage 替身。 */
const vault = {
	isEncryptionAvailable: () => true,
	getSelectedStorageBackend: () => "gnome_libsecret",
	encryptString: (text) => Buffer.from(`sealed:${Buffer.from(text).toString("hex")}`),
	decryptString: (buffer) => Buffer.from(buffer.toString().slice(7), "hex").toString(),
};

async function until(check, label = "等待操作收尾超时。") {
	for (let i = 0; i < 300; i++) {
		const result = await check();
		if (result) return result;
		await delay(30);
	}
	throw new Error(label);
}

/** 本机模拟的群机器人：记录请求，企业微信与飞书都回应成功。 */
async function startHooks(t) {
	const received = [];
	const server = createServer((request, response) => {
		let text = "";
		request.on("data", (chunk) => {
			text += chunk;
		});
		request.on("end", () => {
			received.push({ path: request.url, body: JSON.parse(text) });
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify(request.url.startsWith("/feishu") ? { code: 0 } : { errcode: 0 }));
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise((resolve) => server.close(resolve)));
	return { received, base: `http://127.0.0.1:${server.address().port}` };
}

const plan = {
	title: "巡检",
	prompt: "检查工作区",
	frequency: "daily",
	time: "03:00",
	weekday: 0,
	writeMode: "read",
};

test("自动化成功后自动归档且不提醒，失败照常提醒；按计划推送，渠道删除后记下推送失败", {
	timeout: 60000,
}, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-automation-plus-"));
	const workspace = join(root, "验收工作区");
	await mkdir(workspace);
	const hooks = await startHooks(t);
	const fixture = await startMockModel({ attachmentReply: () => ({ text: "巡检完成：全部通过。" }) });
	let desktop = await launchDesktop(root, { safeStorage: vault });
	t.after(async () => {
		await desktop.close();
		await fixture.close();
		await rm(root, { recursive: true, force: true });
	});
	await desktop.state((state) => state.ready);
	await desktop.api.saveModel({
		serviceId: "",
		name: "本机回环",
		baseUrl: fixture.baseUrl,
		modelId: fixture.modelId,
		apiKey: "",
	});
	desktop.choose(workspace);
	const home = await desktop.api.chooseWorkspace();
	const workspaceId = (await desktop.api.state()).draft.workspaceId;
	const wecom = await desktop.api.saveNotifyChannel(undefined, {
		name: "运维群",
		type: "wecom",
		url: `${hooks.base}/wecom?key=key-0001`,
	});
	const feishu = await desktop.api.saveNotifyChannel(undefined, {
		name: "日报群",
		type: "feishu",
		url: `${hooks.base}/feishu/hook/token-0002`,
		secret: "s",
	});
	const always = await desktop.api.saveAutomation(undefined, {
		...plan,
		workspaceId,
		notify: { channel: wecom, when: "always" },
	});
	const failures = await desktop.api.saveAutomation(undefined, {
		...plan,
		workspaceId,
		title: "仅失败时推送",
		notify: { channel: feishu, when: "failure" },
	});
	assert.deepEqual(
		(await desktop.api.notifyChannels()).map(({ name, hint, plans }) => [name, hint, plans]),
		[
			["运维群", "127.0.0.1 · ••••0001", 1],
			["日报群", "127.0.0.1 · ••••0002", 1],
		],
	);
	await assert.rejects(
		desktop.api.saveAutomation(undefined, { ...plan, workspaceId, notify: { channel: "missing", when: "always" } }),
		/推送渠道已删除，请重新选择。/,
	);
	assert.equal((await desktop.api.automationPreview({ frequency: "interval", every: 30 })).length, 3);
	await assert.rejects(desktop.api.automationPreview({ frequency: "cron", cron: "* * * * *" }), /至少间隔 5 分钟/);

	const finished = (id) =>
		until(async () =>
			(await desktop.api.automationState()).runs.find(
				(run) => run.id === id && run.status !== "running" && run.status !== "starting" && run.status !== "queued",
			),
		);
	const session = async (id) => (await desktop.api.state()).sessions.find((entry) => entry.id === id);

	// 成功：自动归档，不提醒；企业微信收到回复全文。
	desktop.focus(false);
	const first = await desktop.api.runAutomation(always);
	await until(async () => (await finished(first))?.push, "没有记下推送结果。");
	assert.deepEqual((await finished(first)).push.ok, true);
	assert.equal((await session(first)).archived, true);
	assert.deepEqual(desktop.notices, []);
	assert.equal((await desktop.api.state()).selected, home);
	assert.equal(hooks.received.length, 1);
	const content = hooks.received[0].body.markdown.content;
	assert.match(content, /^\*\*巡检\*\* · <font color="info">已完成<\/font>/);
	assert.match(content, /工作区：验收工作区/);
	assert.match(content, /巡检完成：全部通过。$/);

	// 「仅失败时」：成功时不推送，也归档。
	const quiet = await desktop.api.runAutomation(failures);
	await finished(quiet);
	await delay(300);
	assert.equal(hooks.received.length, 1);
	assert.equal((await finished(quiet)).push, undefined);
	assert.equal((await session(quiet)).archived, true);

	// 失败：留在侧栏并提醒，飞书收到红色卡片。
	fixture.faults.push({ status: 401, body: { error: { message: "invalid key" } } });
	const broken = await desktop.api.runAutomation(failures);
	await until(async () => (await finished(broken))?.push, "失败的运行没有推送。");
	assert.equal((await finished(broken)).status, "failed");
	assert.notEqual((await session(broken)).archived, true);
	assert.equal(desktop.notices.length, 1);
	const card = hooks.received[1].body;
	assert.equal(card.card.header.template, "red");
	assert.equal(card.card.header.title.content, "仅失败时推送 · 失败");
	assert.equal(typeof card.sign, "string");

	// 用户正打开的运行成功后不归档。
	fixture.faults.push({ hangMs: 1500 });
	const watched = await desktop.api.runAutomation(always);
	await until(async () => session(watched));
	await desktop.api.selectSession(watched);
	await finished(watched);
	assert.notEqual((await session(watched)).archived, true);
	desktop.focus(true);

	// 删除在用的渠道后再运行：推送失败，原因记在执行记录上。
	await desktop.api.removeNotifyChannel(wecom);
	const orphan = await desktop.api.runAutomation(always);
	await until(async () => (await finished(orphan))?.push, "没有记下推送失败。");
	assert.deepEqual((await finished(orphan)).push.ok, false);
	assert.equal((await finished(orphan)).push.message, "推送渠道已删除。");
	const disk = await readFile(join(root, "profile", "local-workbench", "notify-channels.json"), "utf8");
	assert.equal(disk.includes("token-0002"), false);

	// 取消归档的会话不再算自动归档；把两次运行从执行记录中移除，模拟被挤出保留期，重启后只清理仍自动归档的那一个。
	await desktop.api.manageSidebar("session", quiet, "archive", false);
	await desktop.close();
	const ledger = join(root, "profile", "local-workbench", "automation.json");
	const saved = JSON.parse(await readFile(ledger, "utf8"));
	saved.runs = saved.runs.filter(({ id }) => id !== first && id !== quiet);
	await writeFile(ledger, JSON.stringify(saved));
	const sessions = join(root, "profile", "local-workbench", "sessions");
	await stat(join(sessions, `${first}.json`));
	desktop = await launchDesktop(root, { safeStorage: vault });
	await desktop.state((state) => state.ready);
	await until(async () => !(await session(first)), "被挤出的自动归档会话没有删除。");
	await until(
		async () =>
			stat(join(sessions, `${first}.json`)).then(
				() => false,
				() => true,
			),
		"记录文件没有删除。",
	);
	assert.equal((await session(quiet)).archived, false);
	await stat(join(sessions, `${quiet}.json`));
	assert(await session(broken));
});
