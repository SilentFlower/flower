import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

const example = fileURLToPath(new URL("../plugin-kit/examples/trusted-demo/", import.meta.url));

function textOf(message) {
	const content = message?.content;
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : "";
}

test("受信扩展经真实 Main 与 worker：工具走审批并按扩展记住规则，系统提示进对话，页面调用与密钥可用，出错的扩展标红，只读档不提供", {
	timeout: 60000,
}, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-extensions-desktop-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	// 安装包的 resources/extensions：示例扩展原样复制，另放一个激活时抛错的扩展。
	const shipped = join(root, "extensions");
	await cp(example, join(shipped, "trusted-demo"), { recursive: true });
	await mkdir(join(shipped, "broken"));
	await writeFile(
		join(shipped, "broken", "flower-plugin.json"),
		JSON.stringify({
			id: "broken",
			name: "坏扩展",
			version: "1.0.0",
			flower: "1.0",
			main: "main.mjs",
			renderer: "ui.mjs",
		}),
	);
	await writeFile(join(shipped, "broken", "main.mjs"), 'export function activate() { throw new Error("缺少配置"); }');
	await writeFile(join(shipped, "broken", "ui.mjs"), "export function activate() {}");
	process.env.FLOWER_EXTENSIONS_DIR = shipped;
	const systems = [];
	const fixture = await startMockModel({
		async attachmentReply(messages) {
			systems.push(textOf(messages.find(({ role }) => role === "system" || role === "developer")));
			const last = messages.at(-1);
			if (last.role === "tool") return { text: `结果：${textOf(last)}` };
			return { toolCall: { name: "ext__trusted_demo__lookup_order", args: { order: "A1001" } } };
		},
	});
	const desktop = await launchDesktop(root, {
		safeStorage: {
			isEncryptionAvailable: () => true,
			encryptString: (text) => Buffer.from(`sealed:${text}`),
			decryptString: (data) => data.toString().replace(/^sealed:/, ""),
		},
	});
	t.after(async () => {
		delete process.env.FLOWER_EXTENSIONS_DIR;
		await desktop.close();
		await fixture.close();
		await rm(root, { recursive: true, force: true });
	});
	const { api } = desktop;
	await desktop.state((state) => state.ready);

	// 插件列表：随安装包提供的在前；页面拿不到主进程入口；主进程部分出错的整体标红、不给清单。
	const { plugins } = await api.plugins.list();
	const broken = plugins.find(({ id }) => id === "broken");
	const demo = plugins.find(({ id }) => id === "trusted-demo");
	assert.equal(broken.bundled, true);
	assert.equal(broken.manifest, undefined);
	assert.equal(broken.error, "主进程部分加载失败：缺少配置");
	assert.equal(demo.bundled, true);
	assert.equal(demo.manifest.main, undefined);
	assert.equal(demo.manifest.renderer, "ui.mjs");

	await api.saveModel({
		serviceId: "",
		name: "回环夹具",
		baseUrl: fixture.baseUrl,
		modelId: fixture.modelId,
		apiKey: "",
	});
	desktop.choose(workspace);
	const session = await api.chooseWorkspace();

	// 页面调用：调到扩展在主进程登记的方法；没有登记的名字说明原因；密钥加密保存。
	assert.deepEqual(await api.extensions.invoke("trusted-demo", "status", []), { calls: 0, token: false });
	await assert.rejects(api.extensions.invoke("trusted-demo", "missing", []), /没有页面调用「missing」/);
	await assert.rejects(api.extensions.invoke("broken", "status", []), /没有页面调用/);
	assert.equal(await api.extensions.invoke("trusted-demo", "save-token", ["示例"]), true);
	assert.deepEqual(await api.extensions.invoke("trusted-demo", "status", []), { calls: 0, token: true });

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
			if (approval?.requestId === requestId && !prompts.includes(approval.id)) {
				prompts.push(approval);
				await api.decideApproval(approval.id, choice);
			}
			await Promise.race([terminal, delay(30)]);
		}
		return { prompts, text: (await api.history(session)).at(-1).text ?? "" };
	}

	// 自动编辑下扩展工具与 MCP 一样先交 AI 审核（回环模型缺省不放行），再出卡；卡片显示扩展名称，规则按 ext:<id>。
	let result = await run("查一下订单 A1001", "always");
	assert.equal(result.prompts.length, 1);
	const [card] = result.prompts;
	assert.deepEqual(
		[card.category, card.server, card.serverLabel, card.mcpTool, card.remember],
		["mcp", "ext:trusted-demo", "扩展 · 示例企业扩展", "lookup_order", "tool"],
	);
	assert.match(result.text, /已发货/);
	assert.match(fixture.observations.reviews.at(-1).body, /类型：MCP 工具\n服务：ext:trusted-demo\n工具：lookup_order/);
	assert.ok(fixture.observations.tools.at(-1).includes("ext__trusted_demo__lookup_order"));
	assert.ok(!fixture.observations.tools.at(-1).some((name) => name.includes("broken")));
	assert.match(systems.at(-1), /【扩展提供的说明】\n本机装有「示例企业扩展」/);
	const [entry] = await api.listPermissionRules();
	assert.deepEqual(entry.rules[0].match, { server: "ext:trusted-demo", tool: "lookup_order" });

	// 记住后同一工作区不再询问；扩展记下了调用次数。
	result = await run("再查一次 A1001", "once");
	assert.equal(result.prompts.length, 0);
	assert.match(result.text, /已发货/);
	assert.deepEqual(await api.extensions.invoke("trusted-demo", "status", []), { calls: 2, token: true });

	// 只读档与 MCP 一样不提供扩展工具。
	await api.setWriteMode(session, "read");
	const before = fixture.observations.tools.length;
	const readOnly = await api.submit(session, "只读时查订单");
	await desktop.event((event) => event.requestId === readOnly.requestId && event.type === "terminal", 30000);
	assert.ok(!fixture.observations.tools[before].some((name) => name.startsWith("ext__")));
});
