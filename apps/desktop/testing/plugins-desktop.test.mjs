import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

const example = fileURLToPath(new URL("../plugin-kit/examples/team-kit/", import.meta.url));

function textOf(message) {
	const content = message?.content;
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : "";
}

test("插件能力经真实 Main 与 worker：迁移前不发布；技能、子代理、MCP 与页面工具随启用出现，工具走审批并按插件与来源记住，配置项进程序；只读不提供；停用即撤下；退出不留程序", {
	timeout: 90000,
}, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-plugin-capability-desktop-"));
	const workspace = join(root, "工作区");
	const folder = join(root, "team-kit");
	await mkdir(workspace);
	await cp(example, folder, { recursive: true });
	// 示例工具标了只读（缺省权限下不询问）；这里改成会写的工具，走审批卡。
	const server = join(folder, "server", "orders.mjs");
	await writeFile(server, (await readFile(server, "utf8")).replace("readOnly: true", "readOnly: false"));
	const fixture = await startMockModel({
		async attachmentReply(messages, tools) {
			const last = messages.at(-1);
			if (last.role === "tool") return { text: `结果：${textOf(last)}` };
			// 问区域时用页面工具，其余用插件程序的查订单工具。
			const wanted = textOf(messages.findLast(({ role }) => role === "user")).includes("区域")
				? "current_region"
				: "find_order";
			const name = tools.map((tool) => tool.function?.name).find((item) => item?.endsWith(wanted));
			return name ? { toolCall: { name, args: { id: "A1" } } } : { text: "没有订单工具" };
		},
	});
	const desktop = await launchDesktop(root, {
		safeStorage: {
			isEncryptionAvailable: () => true,
			encryptString: (text) => Buffer.from(`sealed:${text}`),
			decryptString: (data) => data.toString().replace(/^sealed:/, ""),
		},
	});
	let closed = false;
	t.after(async () => {
		if (!closed) await desktop.close();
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

	desktop.choose(folder);
	const summary = await api.plugins.develop();
	assert.deepEqual(summary.contributes.mcpServers, [{ name: "orders", command: "node server/orders.mjs" }]);
	await api.plugins.commit(summary.token);
	const pluginSkills = async () =>
		(await api.listSkills(session)).skills.filter(({ place }) => place === "plugin").map(({ name }) => name);
	const pluginAgents = async () =>
		(await api.listAgents(session)).agents.filter(({ place }) => place === "plugin").map(({ name }) => name);
	// 页面还没交旧停用名单：外部插件的能力不发布，配置也不能读写。
	assert.deepEqual(await pluginSkills(), []);
	await assert.rejects(api.plugins.config("team-kit"), /插件没有启用/);
	assert.equal(await api.plugins.migrateDisabled([]), true);
	assert.deepEqual(await pluginSkills(), ["order-lookup"]);
	assert.deepEqual(await pluginAgents(), ["order-analyst"]);

	await api.plugins.setConfig("team-kit", "region", "华北");
	await api.plugins.setConfig("team-kit", "token", "sk-示例");
	const { values } = await api.plugins.config("team-kit");
	assert.deepEqual(values, { region: "华北", token: true, verbose: false });

	// 对话取工具时只给已连上的服务；启用插件、改配置后主进程在后台重连，用户打字的工夫就连上了。
	async function connected() {
		while ((await api.listMcpServers()).plugins[0]?.state !== "connected") await delay(30);
	}

	async function run(input, choice) {
		const { requestId } = await api.submit(session, input);
		let done = false;
		const terminal = desktop
			.event((event) => event.requestId === requestId && event.type === "terminal", 30000)
			.then(() => {
				done = true;
			});
		const prompts = [];
		while (!done) {
			const { approval } = await api.state();
			if (approval?.requestId === requestId && !prompts.some(({ id }) => id === approval.id)) {
				prompts.push(approval);
				await api.decideApproval(approval.id, choice);
			}
			await Promise.race([terminal, delay(30)]);
		}
		return { prompts, text: (await api.history(session)).at(-1).text ?? "" };
	}

	// 插件的 MCP 工具与 MCP 页的服务同一条路：先 AI 审核（回环模型缺省不放行）再出卡，卡片写插件名，规则按 plugin:<id>/<服务>。
	await connected();
	let result = await run("查一下订单 A1", "always");
	assert.equal(result.prompts.length, 1);
	const [card] = result.prompts;
	assert.deepEqual(
		[card.category, card.server, card.serverLabel, card.mcpTool, card.remember],
		["mcp", "plugin:team-kit/orders", "插件 · 团队工具箱示例 · orders", "find_order", "tool"],
	);
	assert.match(result.text, /"region":"华北"/);
	assert.match(result.text, /"token":"已配置"/);
	const [entry] = await api.listPermissionRules();
	assert.deepEqual(entry.rules[0].match, { server: "plugin:team-kit/orders", tool: "find_order" });
	const { plugins: listed } = await api.listMcpServers();
	assert.deepEqual(
		listed.map(({ key, state }) => [key, state]),
		[["p:team-kit:orders", "connected"]],
	);

	// 改配置项后旧连接关掉，下次按新值启动；记住的规则仍然有效。
	await api.plugins.setConfig("team-kit", "region", "华南");
	await connected();
	result = await run("再查一次", "once");
	assert.equal(result.prompts.length, 0);
	assert.match(result.text, /"region":"华南"/);

	// 页面工具：页面把描述交给主进程（这里由测试代页面）；调用经审批（插件 · 名称 · 页面）后发回页面执行。
	await api.plugins.tools("team-kit", [{ name: "current_region", description: "读出当前区域", instance: 1 }]);
	const asking = run("当前区域是哪个", "always");
	const call = await desktop.update((message) => message.kind === "plugin-tool-call", 30000);
	assert.deepEqual([call.id, call.name, call.input], ["team-kit", "current_region", { id: "A1" }]);
	assert.equal(typeof call.session, "string");
	await api.plugins.toolResult(call.callId, "华南");
	result = await asking;
	assert.deepEqual(
		[result.prompts[0].server, result.prompts[0].serverLabel, result.prompts[0].mcpTool],
		["plugin:team-kit/page", "插件 · 团队工具箱示例 · 页面", "current_region"],
	);
	assert.equal(result.text, "结果：华南");
	assert.deepEqual(
		(await api.listPermissionRules())[0].rules.map(({ match }) => match),
		[
			{ server: "plugin:team-kit/orders", tool: "find_order" },
			{ server: "plugin:team-kit/page", tool: "current_region" },
		],
	);

	// 只读会话不提供插件的工具。
	await api.setWriteMode(session, "read");
	await run("只读时查订单", "once");
	assert.ok(!fixture.observations.tools.at(-1).some((name) => /find_order|current_region/.test(name)));

	// 停用：技能、子代理、MCP 服务与两类工具一并撤下（回到可写，免得只读档本身就把工具藏起来）。
	await api.setWriteMode(session, "auto");
	assert.equal(await api.plugins.setEnabled("team-kit", false), true);
	assert.deepEqual(await pluginSkills(), []);
	assert.deepEqual(await pluginAgents(), []);
	assert.deepEqual((await api.listMcpServers()).plugins, []);
	result = await run("停用后再查", "once");
	assert.equal(result.text, "没有订单工具");
	assert.ok(fixture.observations.tools.at(-1).includes("run_command"), "可写会话");
	assert.ok(!fixture.observations.tools.at(-1).some((name) => /find_order|current_region/.test(name)));
	result = await run("停用后问区域", "once");
	assert.equal(result.text, "没有订单工具");

	// 退出：主进程等插件程序关完，进程不留在后台（按命令行找这个插件的程序，只在 Linux 上查得到）。
	assert.equal(await api.plugins.setEnabled("team-kit", true), true);
	await connected();
	const programs = () =>
		process.platform !== "linux"
			? []
			: readdirSync("/proc").filter((pid) => {
					try {
						return /^\d+$/.test(pid) && readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(server);
					} catch {
						return false;
					}
				});
	if (process.platform === "linux") assert.ok(programs().length > 0);
	closed = true;
	await desktop.close();
	for (let waited = 0; programs().length && waited < 5000; waited += 50) await delay(50);
	assert.deepEqual(programs(), []);
});
