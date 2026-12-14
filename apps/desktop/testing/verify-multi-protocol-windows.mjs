import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";
import { startMockProtocols } from "./mock-protocols.mjs";
import { clickSend } from "./workspace-chip.mjs";

// 多协议服务商的 Windows 实机验收：升级后旧服务商仍为 Chat Completions、按地址自动识别接口、
// Anthropic / Gemini / Responses 三种服务商的对话与工具审批、同一会话换服务商、改接口与离开确认、输出上限、深色与窄窗。
// 先用改动前的候选包建两个 Chat Completions 服务商（其中 api.openai.com 一个不实际请求），再用新候选包打开同一份资料。
// 三种接口全部由回环服务应答，不使用真实 Key。
const [productArg, evidenceArg, toolingArg, baselineArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && baselineArg,
	"用法：verify-multi-protocol-windows.mjs <正式 EXE> <新证据目录> <Playwright> <改动前的 EXE>",
);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "local-profile");
const store = join(profile, "local-workbench");
const workspace = join(evidence, "工作区");
const { _electron: electron } = createRequire(join(resolve(toolingArg), "package.json"))("playwright");

await mkdir(evidence);
await mkdir(workspace);
await writeFile(join(workspace, "说明.md"), "多协议验收工作区\n");

const legacy = await startMockModel({ titleReply: () => ({ text: "旧版会话" }) });
const mock = await startMockProtocols({
	apiKey: "k-1",
	models: { anthropic: ["claude-sonnet-5-5", "claude-haiku-4-5"], gemini: ["gemini-2.5-pro"], openai: ["gpt-5.2"] },
	reply: ({ api, round }) =>
		api === "anthropic" && round === 0
			? {
					thinking: "先运行命令看看输出。",
					text: "我来运行命令。",
					toolCall: { name: "run_command", arguments: { command: "echo MULTI-42" } },
				}
			: { text: { anthropic: "命令输出了 MULTI-42。", gemini: "Gemini 继续完成。", openai: "Responses 回答完成。" }[api] },
	titleReply: () => "多协议会话",
});

const results = [];
let app;
let page;
const step = (name) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${name}`);
const watchdog = globalThis.setTimeout(() => {
	console.error("验收超时，结束应用进程");
	app?.process().kill();
	process.exit(2);
}, 900_000);
async function until(test, message = "等待 Windows 状态超时", attempts = 300) {
	for (let i = 0; i < attempts; i++) {
		const value = await test();
		if (value) return value;
		await setTimeout(100);
	}
	assert.fail(message);
}
const limit = (promise, label) =>
	Promise.race([
		promise,
		new Promise((_, reject) => globalThis.setTimeout(() => reject(new Error(`${label} 超时`)), 30_000)),
	]);
const by = (id) => page.locator(`#${id}`);
const evaluate = (fn, arg) => limit(page.evaluate(fn, arg), "页面调用");
const state = () => evaluate(() => window.flower.state());
const shot = (name) => page.screenshot({ path: join(evidence, `${name}.png`) });
const provider = (name) => by("model-providers").locator(".provider-row", { hasText: name });
const modelRow = (id) => by("settings-model-cards").locator(`.model-row[data-model="${id}"]`);
const apiLabel = () => by("service-api-choice-value").innerText();
const stored = async () => JSON.parse(await readFile(join(store, "model.json"), "utf8"));
const requests = (api) => mock.observations.requests.filter((request) => request.api === api);

async function launch(executable) {
	app = await electron.launch({
		executablePath: resolve(executable),
		chromiumSandbox: true,
		timeout: 30000,
		args: [`--user-data-dir=${profile}`, "--force-device-scale-factor=1"],
	});
	page = await app.firstWindow();
	page.setDefaultTimeout(20_000);
	await app.evaluate(({ BrowserWindow, dialog }, folder) => {
		BrowserWindow.getAllWindows()[0].setContentSize(1282, 801);
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
	}, workspace);
	await page.waitForFunction(() => window.flower && document.querySelector("#prompt"));
	await page.locator("#new-session:not(:disabled)").waitFor();
}
async function close() {
	await limit(app.close(), "关闭应用").catch(() => app.process().kill());
	app = undefined;
}
async function models() {
	if (!(await page.locator('[data-setting="models"]').isVisible())) await by("theme-open").click();
	await page.locator('[data-setting="models"]').click();
	await by("model-overview").waitFor();
}
async function leaveSettings() {
	if (await by("settings-close-dialog").isVisible()) await by("settings-close-dialog").click();
	await until(() => evaluate(() => !document.getElementById("workbench").dataset.management), "回到会话");
}
async function chooseApi(label) {
	await by("service-api-choice").click();
	await by("service-api-choice-options").getByRole("option", { name: label, exact: true }).click();
	assert.equal(await apiLabel(), label);
}
/** 经「添加服务商」表单新建服务商，接口为空时按地址自动识别。 */
async function addService({ name, baseUrl, api, model, expectApi }) {
	await models();
	await by("settings-add-service").click();
	await by("service-name").fill(name);
	await by("base-url").fill(baseUrl);
	if (expectApi) assert.equal(await apiLabel(), expectApi, `${name} 自动识别接口`);
	if (api) await chooseApi(api);
	await by("api-key").fill("k-1");
	await by("model-id").fill(model);
	await by("save-settings").click();
	await by("model-overview").waitFor();
	await until(async () => (await state()).modelSettings?.name === name, `保存「${name}」`);
}
async function editService(name) {
	await provider(name).locator(".row-more").click();
	await by("model-provider-menu").getByRole("menuitem", { name: "编辑", exact: true }).click();
	await by("service-api-choice").waitFor();
}
async function select(id) {
	await evaluate((session) => window.flower.selectSession(session), id);
	await until(async () => (await state()).selected === id, "切换会话");
}
/** 发送一条消息，出现审批卡时批准。返回最终记录与审批次数。 */
async function send(session, text, approvalShot) {
	const history = () => evaluate((id) => window.flower.history(id).catch(() => []), session);
	const before = (await history()).length;
	await by("prompt").fill(text);
	await clickSend(page);
	let approvals = 0;
	const record = await until(
		async () => {
			const current = await state();
			if (current.approval?.session === session && (await by("write-allow").isVisible())) {
				approvals++;
				if (approvalShot && approvals === 1) await shot(approvalShot);
				await by("write-allow").click();
			}
			const rows = await history();
			const last = rows.at(-1);
			return rows.length > before && last && !["queued", "running", "cancelling"].includes(last.status) ? last : undefined;
		},
		`回复：${text}`,
		900,
	);
	return { record, approvals };
}
async function noOverflow(label, id = "management-page") {
	const [scroll, client] = await evaluate((node) => {
		const element = document.getElementById(node);
		return [element.scrollWidth, element.clientWidth];
	}, id);
	assert(scroll <= client, `${label} 横向溢出 ${scroll} > ${client}`);
}

try {
	step("阶段 0：改动前的候选包建两个 Chat Completions 服务商并对话");
	await launch(baselineArg);
	await evaluate(
		(baseUrl) => window.flower.saveModel({ serviceId: "", name: "本机回环", baseUrl, modelId: "local-test", apiKey: "" }),
		legacy.baseUrl,
	);
	await evaluate(() =>
		window.flower.saveModel({
			serviceId: "",
			name: "OpenAI 官方",
			baseUrl: "https://api.openai.com/v1",
			modelId: "gpt-5.2",
			apiKey: "sk-not-used",
		}),
	);
	let current = await state();
	const loopId = current.modelServices.find(({ name }) => name === "本机回环").id;
	await evaluate(([id, revision]) => window.flower.chooseModelService(id, revision), [loopId, current.modelRevision]);
	const session = await evaluate(() => window.flower.chooseWorkspace());
	assert.equal((await send(session, "旧版提问")).record.status, "succeeded");
	const legacyKeys = legacy.observations.requestFields.at(-1).keys;
	await close();

	step("阶段 1：升级后旧服务商仍为 Chat Completions，请求字段不变");
	await launch(productArg);
	current = await state();
	assert.deepEqual(
		current.modelServices.map(({ name, api }) => [name, api]),
		[
			["本机回环", "openai-completions"],
			["OpenAI 官方", "openai-completions"],
		],
	);
	await models();
	// Chat Completions 不写接口名。
	assert.match(await provider("本机回环").innerText(), /(?:^|\n)127\.0\.0\.1:\d+\/compatible\/v1 · 1 个模型 · 无 Key/);
	await editService("OpenAI 官方");
	assert.equal(await apiLabel(), "OpenAI 兼容（Chat Completions）", "打开 api.openai.com 的服务商不改接口");
	await shot("01-升级后的旧服务商");
	await by("close-settings").click();
	await by("model-overview").waitFor();
	await leaveSettings();
	await select(session);
	assert.equal((await send(session, "升级后提问")).record.status, "succeeded");
	assert.deepEqual(legacy.observations.requestFields.at(-1).keys, legacyKeys, "Chat Completions 请求字段与升级前相同");
	results.push(
		"升级：0.1.11 格式的两个服务商（含 api.openai.com）仍为 Chat Completions，编辑页显示该接口，对话照常，请求字段与升级前相同",
	);

	step("阶段 2：按地址自动识别接口，手动改过后不再自动切换");
	await models();
	await by("settings-add-service").click();
	assert.equal(await apiLabel(), "OpenAI 兼容（Chat Completions）");
	for (const [url, label, placeholder] of [
		["https://api.anthropic.com", "Anthropic Messages", "https://api.anthropic.com"],
		["https://api.deepseek.com/anthropic", "Anthropic Messages", "https://api.anthropic.com"],
		["https://generativelanguage.googleapis.com", "Google Gemini", "https://generativelanguage.googleapis.com/v1beta"],
		["https://api.openai.com/v1", "OpenAI Responses", "https://api.openai.com/v1"],
		["http://127.0.0.1:9/v1", "OpenAI 兼容（Chat Completions）", "http://127.0.0.1:11434/v1"],
	]) {
		await by("base-url").fill(url);
		assert.equal(await apiLabel(), label, url);
		assert.equal(await by("base-url").getAttribute("placeholder"), placeholder, `${url} 占位提示`);
	}
	await chooseApi("Google Gemini");
	await by("base-url").fill("https://api.anthropic.com");
	assert.equal(await apiLabel(), "Google Gemini", "手动选过接口后不再自动切换");
	await by("service-api-choice").click();
	await shot("02-接口类型下拉");
	await page.keyboard.press("Escape");
	await by("close-settings").click();
	await by("model-overview").waitFor();
	results.push(
		"自动识别：Anthropic 官方与 anthropic 路径段、Gemini、OpenAI 官方地址自动切换接口并换上地址示例，其他地址回到 Chat Completions；手动选过后不再切换",
	);

	step("阶段 3：Anthropic 服务商读取模型列表，对话中思考、工具审批与用量");
	await addService({
		name: "Claude 网关",
		baseUrl: mock.baseUrls.anthropic,
		model: "claude-sonnet-5-5",
		expectApi: "Anthropic Messages",
	});
	assert.match(
		await provider("Claude 网关").innerText(),
		/Anthropic · 127\.0\.0\.1:\d+\/anthropic · 1 个模型 · Key 已保存/,
	);
	assert.match(await modelRow("claude-sonnet-5-5").innerText(), /上下文 1M · 输出 128K · 推理 推荐/);
	// 「添加模型」作用于当前服务商，读取列表走 Anthropic 的 GET /v1/models。
	await by("settings-add-model").click();
	await by("settings-discover").click();
	const listed = by("settings-models");
	await listed.getByRole("button", { name: "claude-haiku-4-5", exact: true }).waitFor();
	assert(await listed.getByRole("button", { name: "claude-sonnet-5-5，已添加", exact: true }).isDisabled());
	assert.equal(mock.observations.discovery.at(-1).path, "/anthropic/v1/models");
	await shot("03-Anthropic-模型列表");
	await by("close-settings").click();
	await by("model-overview").waitFor();
	await leaveSettings();
	const chat = await evaluate(() => window.flower.chooseWorkspace());
	const claude = await send(chat, "请运行命令", "04-Anthropic-命令审批");
	assert.equal(claude.record.status, "succeeded");
	assert.equal(claude.approvals, 1);
	assert.equal(claude.record.text, "我来运行命令。命令输出了 MULTI-42。");
	assert.equal(claude.record.thoughts?.length, 1, "思考记入时间线");
	const [call, answer] = requests("anthropic");
	assert.match(JSON.stringify(answer.body), /MULTI-42/, "命令输出作为工具结果发回");
	assert.deepEqual([call.path, call.search, call.headers["x-api-key"]], ["/anthropic/v1/messages", "?beta=true", "k-1"]);
	assert.equal(call.body.max_tokens, 128000);
	const usage = page.locator(".task").filter({ hasText: "请运行命令" }).last().locator(".turn-usage-total");
	assert.match(await usage.innerText(), /\d/);
	await until(() => mock.observations.titles.some((title) => title.api === "anthropic"), "Anthropic 生成标题");
	await shot("05-Anthropic-回复");
	results.push(
		"Anthropic：地址自动识别为 Anthropic Messages，「添加模型」经 GET /v1/models 读取列表，已添加的停用；对话流式输出并记下思考，命令经审批后继续，回复显示用量；请求为 /v1/messages?beta=true、x-api-key、max_tokens 128000；自动标题同样走 Anthropic",
	);

	step("阶段 4：Gemini 服务商手动选接口，同一会话继续并压缩");
	await models();
	await by("settings-add-service").click();
	await by("base-url").fill(mock.baseUrls.gemini);
	await chooseApi("Google Gemini");
	await by("model-id").fill("gemini-2.5-pro");
	await until(
		async () => (await by("model-recommendation-levels").innerText()) === "极低 · 低 · 中 · 高",
		"Gemini 推荐档位",
	);
	await by("service-name").fill("Gemini 网关");
	await by("api-key").fill("k-1");
	await by("save-settings").click();
	await by("model-overview").waitFor();
	await leaveSettings();
	await select(chat);
	assert.equal((await send(chat, "继续")).record.status, "succeeded");
	const gemini = requests("gemini").at(-1);
	assert.equal(gemini.search, "?alt=sse");
	assert.equal(gemini.headers["x-goog-api-key"], "k-1");
	assert.match(JSON.stringify(gemini.body), /MULTI-42/);
	assert.doesNotMatch(JSON.stringify(gemini.body), /sig-anthropic-mock/);
	assert.equal(await evaluate((id) => window.flower.compactContext(id), chat), true);
	assert.equal(requests("gemini").at(-1).body.generationConfig.thinkingConfig.thinkingBudget, 128);
	results.push(
		"Gemini：手动选接口后推荐档位为「极低 · 低 · 中 · 高」（不能关闭思考）；同一会话从 Anthropic 换到 Gemini 继续，带上工具历史、不回放 Anthropic 的签名；手动压缩的摘要用最低档",
	);

	step("阶段 5：Responses 服务商默认关闭思考");
	await addService({ name: "GPT 网关", baseUrl: mock.baseUrls.openai, api: "OpenAI Responses", model: "gpt-5.2" });
	await leaveSettings();
	await select(chat);
	assert.equal((await send(chat, "第三问")).record.status, "succeeded");
	const responses = requests("openai").at(-1);
	assert.deepEqual([responses.path, responses.headers.authorization], ["/openai/v1/responses", "Bearer k-1"]);
	assert.deepEqual(responses.body.reasoning, { effort: "none" });
	// 目录值 128000，对话请求由运行时限制为上下文窗口（400K）的五分之一。
	assert.equal(responses.body.max_output_tokens, 80000);
	results.push(
		"Responses：手动选接口，gpt-5.2 默认「关闭思考」发 reasoning.effort none，max_output_tokens 为 80000（目录 128000，受上下文窗口五分之一限制），同一会话继续成功",
	);

	step("阶段 6：改接口保留 Key，离开前确认");
	await models();
	await editService("OpenAI 官方");
	await chooseApi("OpenAI Responses");
	await page.locator('#sidebar-settings [data-setting="usage"]').click();
	await by("confirm-dialog").waitFor();
	assert.equal(await by("confirm-title").innerText(), "放弃未保存的修改？");
	await by("confirm-dialog").getByRole("button", { name: "取消", exact: true }).click();
	assert.equal(await page.locator("#workbench").getAttribute("data-management"), "models");
	await by("save-settings").click();
	await by("model-overview").waitFor();
	assert.match(await provider("OpenAI 官方").innerText(), /Responses · api\.openai\.com\/v1 · 1 个模型 · Key 已保存/);
	const official = (await stored()).services.find(({ name }) => name === "OpenAI 官方");
	assert.equal(official.api, "openai-responses");
	assert.ok(official.encryptedKey, "改接口保留已保存的 Key");
	await shot("06-改接口后的服务商");
	results.push("改接口：api.openai.com 的服务商改为 Responses 后 Key 保留；有未保存修改时切栏目先确认");

	step("阶段 7：输出上限手填与被拒说明");
	await provider("Claude 网关").getByRole("button", { name: "设为当前", exact: true }).click();
	await modelRow("claude-sonnet-5-5").waitFor();
	await page.locator('[data-edit-model="claude-sonnet-5-5"]').click();
	await by("model-row-menu").getByRole("menuitem", { name: "编辑", exact: true }).click();
	assert.equal(await by("max-tokens").getAttribute("placeholder"), "留空自动识别（128000）");
	await by("max-tokens").fill("8192");
	await by("save-settings").click();
	await by("model-overview").waitFor();
	assert.match(await modelRow("claude-sonnet-5-5").innerText(), /输出 8\.2K/);
	await leaveSettings();
	await select(chat);
	assert.equal((await send(chat, "第四问")).record.status, "succeeded");
	assert.equal(requests("anthropic").at(-1).body.max_tokens, 8192);
	const before = requests("anthropic").length;
	mock.faults.push({
		status: 400,
		body: {
			type: "error",
			error: { type: "invalid_request_error", message: "max_tokens: 8192 > 4096, which is the maximum allowed" },
		},
	});
	const rejected = await send(chat, "第五问");
	assert.equal(rejected.record.status, "failed");
	assert.equal(requests("anthropic").length, before + 1, "输出上限被拒不重试");
	await page.getByText("输出上限超出模型服务允许的范围，请在模型设置里调小「输出上限」。").first().waitFor();
	await shot("07-输出上限被拒");
	results.push(
		"输出上限：模型编辑页显示自动识别值 128000，手填 8192 后模型行显示「输出 8.2K」并按 8192 发送；服务以 400 拒绝时提示调小「输出上限」且不重试",
	);

	step("阶段 8：深色与窄窗");
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(660, 760));
	await evaluate(() => window.flowerTheme.apply({ ...window.flowerTheme.saved, mode: "dark" }));
	await until(
		() => evaluate(() => innerWidth === 660 && document.documentElement.dataset.scheme === "dark"),
		"切换深色窄窗",
	);
	await models();
	await noOverflow("窄窗服务商列表");
	await shot("08-服务商-深色窄窗");
	await by("settings-add-service").click();
	await by("service-api-choice").click();
	await noOverflow("窄窗服务商表单");
	await shot("09-接口下拉-深色窄窗");
	await page.keyboard.press("Escape");
	await by("close-settings").click();
	await by("model-overview").waitFor();
	await page.locator('[data-edit-model="claude-sonnet-5-5"]').click();
	await by("model-row-menu").getByRole("menuitem", { name: "编辑", exact: true }).click();
	await by("max-tokens").waitFor();
	await noOverflow("窄窗模型编辑");
	await shot("10-模型编辑-深色窄窗");
	await by("close-settings").click();
	results.push("深色主题、660 像素窄窗下服务商列表、接口下拉与模型编辑页没有横向溢出");

	await writeFile(join(evidence, "多协议服务商验收.json"), `${JSON.stringify({ results }, null, "\t")}\n`);
	console.log(results.join("\n"));
	console.log("全部通过");
} catch (error) {
	console.error(error);
	await page?.screenshot({ path: join(evidence, "失败.png") }).catch(() => {});
	await writeFile(
		join(evidence, "多协议服务商验收.json"),
		`${JSON.stringify({ results, error: String(error) }, null, "\t")}\n`,
	).catch(() => {});
	process.exitCode = 1;
} finally {
	if (app) await limit(app.close(), "关闭应用").catch(() => app.process().kill());
	await legacy.close();
	await mock.close();
	globalThis.clearTimeout(watchdog);
}
