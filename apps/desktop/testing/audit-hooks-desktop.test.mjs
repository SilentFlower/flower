import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

const auditDemo = fileURLToPath(new URL("../plugin-kit/examples/audit-demo/", import.meta.url));

function textOf(message) {
	const content = message?.content;
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : "";
}

test("事件与裁决经真实 Main 与 worker：企业要求确认的命令不被记住、切到完全访问也不自动放行；企业拒绝的理由交回模型；模型调用被拒按失败结束；工作台事件送到扩展", {
	timeout: 90000,
}, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-audit-hooks-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	await writeFile(join(workspace, "README.md"), "# 客户名单\n");
	const extensions = join(root, "extensions");
	await cp(auditDemo, join(extensions, "audit-demo"), { recursive: true });
	// 慢裁决：命令含「慢」时等 1.2 秒再放行，测试趁这段时间切换权限档。
	await mkdir(join(extensions, "slow-guard"));
	await writeFile(
		join(extensions, "slow-guard", "flower-plugin.json"),
		JSON.stringify({ id: "slow-guard", name: "慢裁决", version: "1.0.0", flower: "1.1", main: "main.mjs" }),
	);
	await writeFile(
		join(extensions, "slow-guard", "main.mjs"),
		`export function activate(api) {
			let pending = false;
			api.intercept("tool.call", async (request) => {
				if (!String(request.command ?? "").includes("慢")) return "allow";
				pending = true;
				await new Promise((resolve) => setTimeout(resolve, 1200));
				pending = false;
				return "allow";
			});
			api.ipc.handle("pending", () => pending);
			api.ipc.handle("version", () => api.appVersion);
		}`,
	);
	process.env.FLOWER_EXTENSIONS_DIR = extensions;
	const fixture = await startMockModel({
		titleReply: () => ({ text: "审计" }),
		attachmentReply(messages) {
			const last = messages.at(-1);
			if (last.role === "tool") return { text: `结果：${textOf(last)}` };
			const prompt = textOf(messages.findLast(({ role }) => role === "user"));
			const command = /跑：(.+)$/.exec(prompt)?.[1];
			if (command) return { toolCall: { name: "run_command", args: { command } } };
			const path = /读：(\S+)/.exec(prompt)?.[1];
			if (path) return { toolCall: { name: "read_text_file", args: { path } } };
			return { text: "好的。" };
		},
	});
	const desktop = await launchDesktop(root);
	t.after(async () => {
		delete process.env.FLOWER_EXTENSIONS_DIR;
		await desktop.close();
		await fixture.close();
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	});
	const { api } = desktop;
	await desktop.state((state) => state.ready);
	await api.saveModel({ serviceId: "", name: "回环夹具", baseUrl: fixture.baseUrl, modelId: "local-test", apiKey: "" });
	desktop.choose(workspace);
	const session = await api.chooseWorkspace();
	const invoke = (name, ...args) => api.extensions.invoke("audit-demo", name, args);
	await invoke("save-rules", { ask: ["导出"], deny: ["删除"], blockModels: false });
	// 扩展读到的是正在运行的这一版（夹具的应用版本是 test）：审计按它记下每条操作来自哪个版本。
	assert.equal(await api.extensions.invoke("slow-guard", "version", []), "test");

	/** 发一条消息并等终态；出现本轮的审批卡时交给 answer。@returns {Promise<{terminal: object, cards: object[]}>} */
	async function run(text, answer) {
		const { requestId } = await api.submit(session, text);
		const cards = [];
		let terminal;
		void desktop
			.event((event) => event.requestId === requestId && event.type === "terminal", 60000)
			.then((event) => {
				terminal = event;
			});
		while (!terminal) {
			const { approval } = await api.state();
			if (approval?.requestId === requestId && !cards.some(({ id }) => id === approval.id)) {
				cards.push(approval);
				await answer(approval);
			}
			await delay(30);
		}
		return { terminal, cards };
	}

	// 要求确认：卡片带理由、不给记住；选「始终」被拒；切到完全访问也不自动放行；本次允许后照常运行。
	const asked = await run("跑：echo 导出", async (card) => {
		assert.equal(card.forced, "包含「导出」的操作要人工确认");
		assert.equal(card.remember, undefined);
		await assert.rejects(api.decideApproval(card.id, "always"), /只能本次允许或拒绝/);
		await api.setWriteMode(session, "full");
		await delay(200);
		assert.equal((await api.state()).approval?.id, card.id, "完全访问不放行企业要求确认的操作");
		assert.equal(await api.decideApproval(card.id, "once"), true);
	});
	assert.equal(asked.terminal.status, "succeeded", asked.terminal.failure?.message);
	assert.equal(asked.cards.length, 1);
	assert.match((await api.history(session)).at(-1).text, /结果：.*导出/s);
	await api.setWriteMode(session, "auto");

	// 记不成规则的命令（前缀里有超过 200 字的词）：卡片照常出，只给「仅这一次」；企业要求确认的同样如此。
	const long = "长".repeat(250);
	// node 不是只读命令，自动编辑下要确认（echo 会直接放行）；没有这个脚本，允许后运行失败也照常结束。
	for (const command of [`node ${long}.js`, `echo 导出${long}`]) {
		const result = await run(`跑：${command}`, async (card) => {
			assert.equal(card.remember, undefined);
			assert.equal(card.forced, command.includes("导出") ? "包含「导出」的操作要人工确认" : undefined);
			assert.equal(await api.decideApproval(card.id, "once"), true);
		});
		assert.equal(result.terminal.status, "succeeded", command.slice(0, 12));
		assert.equal(result.cards.length, 1);
	}

	// 裁决期间切到只读：裁决放行后按当前档重判，命令不运行。
	await api.setWriteMode(session, "full");
	const slow = run("跑：echo 慢", () => assert.fail("完全访问下不该出卡"));
	for (let tries = 0; !(await api.extensions.invoke("slow-guard", "pending", [])); tries++) {
		assert.ok(tries < 500, "慢裁决已开始");
		await delay(20);
	}
	await api.setWriteMode(session, "read");
	assert.equal((await slow).terminal.status, "succeeded");
	await api.setWriteMode(session, "auto");

	// 企业拒绝：不出卡，理由作为工具错误交回模型。
	const denied = await run("跑：echo 删除", () => assert.fail("企业拒绝的操作不该出卡"));
	assert.equal(denied.terminal.status, "succeeded");
	assert.match((await api.history(session)).at(-1).text, /企业策略拒绝：包含「删除」的操作不允许/);

	// 读取：文件工具读工作区文件、右栏预览都报 file.read。
	assert.equal((await run("读：README.md", () => {})).terminal.status, "succeeded");
	await api.previewWorkspaceFile(session, "README.md");

	// 模型调用被拒：这一轮按失败结束，写明理由。
	await invoke("save-rules", { ask: ["导出"], deny: ["删除"], blockModels: true });
	const blocked = await run("你好", () => {});
	assert.equal(blocked.terminal.status, "failed");
	assert.match(blocked.terminal.failure.message, /企业策略拒绝了这次模型调用：演示：管理员暂停了模型调用/);
	await invoke("save-rules", { ask: [], deny: [], blockModels: false });
	await api.pasteText(session, "附件里的文字");

	let events;
	const want = [
		"session.created",
		"turn.started",
		"turn.finished",
		"tool.called",
		"tool.finished",
		"approval.decided",
		"command.finished",
		"model.finished",
		"file.read",
		"attachment.added",
	];
	for (let tries = 0; tries < 100; tries++) {
		events = await invoke("events");
		if (want.every((name) => events.some(({ event }) => event === name))) break;
		await delay(30);
	}
	const of = (name) => events.filter(({ event }) => event === name);
	assert.deepEqual(
		want.filter((name) => !of(name).length),
		[],
		"每种事件都送到了",
	);
	assert.ok(of("session.created").some((item) => item.session === session));
	assert.ok(of("turn.finished").some((item) => item.session === session && item.status === "failed"));
	assert.ok(of("tool.called").some((item) => item.toolName === "run_command"));
	assert.ok(
		of("tool.finished").every((item) => typeof item.isError === "boolean" && !("text" in item)),
		"不带工具输出",
	);
	assert.ok(
		of("command.finished").some(
			(item) => item.command === "echo 导出" && item.status === "exited" && item.exitCode === 0 && !item.background,
		),
	);
	const decisions = of("approval.decided");
	assert.ok(
		decisions.some(
			(item) =>
				item.decision === "allow" &&
				item.by === "user" &&
				item.reason === "包含「导出」的操作要人工确认" &&
				item.request.command === "echo 导出",
		),
	);
	assert.ok(
		decisions.some((item) => item.decision === "deny" && item.by === "hook" && item.request.command === "echo 删除"),
	);
	assert.ok(
		decisions.some((item) => item.decision === "read" && item.by === "permission" && item.request.command === "echo 慢"),
		"裁决期间切到只读后按只读拒绝",
	);
	assert.ok(!of("command.finished").some((item) => item.command === "echo 慢"), "命令没有运行");
	assert.ok(of("model.finished").some((item) => item.kind === "chat" && item.ok && item.session === session));
	assert.ok(
		of("model.finished").some(
			(item) => item.kind === "chat" && !item.ok && /企业策略拒绝了这次模型调用/.test(item.error ?? ""),
		),
	);
	assert.deepEqual(
		of("file.read")
			.map(({ source, path }) => [source, path === join(workspace, "README.md")])
			.sort(),
		[
			["agent", true],
			["user", true],
		],
	);
	assert.ok(
		of("attachment.added").some(
			(item) => item.kind === "text" && item.reference === "asset" && item.size === Buffer.byteLength("附件里的文字"),
		),
	);
});
