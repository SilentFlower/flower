import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";

// AI 自动审核的 Windows 实机验收：档位只剩三档，自动编辑的说明写明 AI 审核；审核放行的命令不出卡、工具步骤标「AI 已审核」；
// 审核不放行时出卡并多一行「AI 审核」写明理由；设置 › 权限规则可关闭审核（说明随之变化、命令照旧先问）与另选审核用的模型；
// 旧资料里的「请求批准」重启后读为「自动编辑」；深色窄窗下审批卡与设置组的截图。
const [productArg, evidenceArg, toolingArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-auto-review-windows.mjs <正式 EXE> <新证据目录> <Playwright>",
);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "local-profile");
const workspace = join(evidence, "审核工作区");
const { _electron: electron } = createRequire(join(resolve(toolingArg), "package.json"))("playwright");
await mkdir(workspace, { recursive: true });

const text = (message) =>
	typeof message?.content === "string"
		? message.content
		: (message?.content ?? []).map((part) => part.text ?? "").join("");
// 对话按消息里「跑：」后的命令调用 run_command，「连跑：」后用「｜」分隔的几条命令依次调用；审核按 verdicts 队列应答，用完时不放行。
const verdicts = [];
const verdict = (allow, reason) => ({ text: JSON.stringify({ allow, reason }) });
const model = await startMockModel({
	reviewReply: () => verdicts.shift() ?? verdict(false, "缺省不放行"),
	attachmentReply(messages) {
		const last = messages.at(-1);
		const input = text(messages.findLast(({ role }) => role === "user"));
		const series = /连跑：(.+)$/.exec(input)?.[1]?.split("｜");
		if (series) {
			const done = messages
				.slice(messages.findLastIndex(({ role }) => role === "user") + 1)
				.filter(({ role }) => role === "tool").length;
			return done < series.length
				? { toolCall: { name: "run_command", args: { command: series[done] } } }
				: { text: `结果：${text(last)}` };
		}
		if (last.role === "tool") return { text: `结果：${text(last)}` };
		const command = /跑：(.+)$/.exec(input)?.[1];
		return command ? { toolCall: { name: "run_command", args: { command } } } : { text: "好的。" };
	},
});

const results = [];
let app;
let page;
const step = (name) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${name}`);
const watchdog = globalThis.setTimeout(() => {
	console.error("验收超时，结束应用进程");
	app?.process().kill();
	process.exit(2);
}, 600_000);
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

/** 在会话里发一条：等它结束；中途出审批卡时交给 decide。返回这一轮的历史行。 */
async function ask(session, input, first, decide) {
	const record = await evaluate(({ session, input, first }) => window.flower.submit(session, input, first), {
		session,
		input,
		first,
	});
	if (decide) {
		await by("write-approval").waitFor();
		await decide();
	}
	return until(async () => {
		const rows = await evaluate((id) => window.flower.history(id), session);
		const found = rows.find(({ requestId }) => requestId === record.requestId);
		return found && !["queued", "running", "cancelling"].includes(found.status) && found;
	}, `等待「${input}」结束`);
}

async function boot() {
	app = await electron.launch({
		executablePath: resolve(productArg),
		chromiumSandbox: true,
		timeout: 30000,
		args: [`--user-data-dir=${profile}`, "--force-device-scale-factor=1"],
	});
	page = await app.firstWindow();
	page.setDefaultTimeout(20_000);
	await app.evaluate(
		({ BrowserWindow, dialog }, { folder }) => {
			BrowserWindow.getAllWindows()[0].setContentSize(1282, 801);
			dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
			dialog.showMessageBox = async () => ({ response: 0 });
		},
		{ folder: workspace },
	);
	await page.waitForFunction(() => window.flower && document.querySelector("#prompt"));
}

/** 打开档位菜单，返回菜单。 */
async function modeMenu() {
	await by("write-mode-open").click();
	const picker = by("write-mode-picker");
	await picker.waitFor();
	return picker;
}

try {
	step("准备：启动候选包，配置模型，在本机工作区开一个会话（缺省自动编辑）");
	await boot();
	await evaluate(
		(baseUrl) => window.flower.saveModel({ serviceId: "", name: "主服务", baseUrl, modelId: "local-test", apiKey: "" }),
		model.baseUrl,
	);
	const session = await evaluate(() => window.flower.chooseWorkspace());
	await evaluate((id) => window.flower.selectSession(id), session);
	assert.equal((await state()).writeMode, "auto");
	assert.deepEqual((await state()).autoReview, { enabled: true, model: null, missing: false });

	step("一、档位菜单只有三档，自动编辑的说明写明命令先由 AI 审核");
	let picker = await modeMenu();
	assert.deepEqual(await picker.locator(".mode-label").allInnerTexts(), ["只读", "自动编辑", "完全访问"]);
	assert.equal(
		await picker.locator('[data-write-mode="auto"] small').innerText(),
		"工作区内的文件改动自动允许，命令与打开网站先由 AI 审核，拿不准再问你",
	);
	await shot("01-档位菜单");
	await page.keyboard.press("Escape");
	await picker.waitFor({ state: "hidden" });
	results.push("档位菜单只有「只读 / 自动编辑 / 完全访问」，自动编辑写明「命令先由 AI 审核，拿不准再问你」");

	step("二、审核放行：命令不出卡直接运行，工具步骤标「AI 已审核」，悬停看理由");
	verdicts.push(verdict(true, "只查看 Node 版本"));
	let row = await ask(session, "跑：node --version", true);
	assert.equal(row.status, "succeeded");
	assert.match(row.text, /v\d+\.\d+/);
	assert.equal((await state()).approval, undefined);
	assert.equal(model.observations.reviews.length, 1);
	assert.match(model.observations.reviews[0].body, /环境：PowerShell（Windows）\n命令：\nnode --version/);
	const mark = page.locator(".step-list .tool-reviewed").last();
	// 步骤列表在本轮结束后收起，展开后再看标记。
	await page
		.locator(".step-list")
		.last()
		.evaluate((node) => {
			node.open = true;
		});
	await mark.waitFor();
	assert.equal(await mark.innerText(), "AI 已审核");
	assert.equal(await mark.getAttribute("title"), "只查看 Node 版本");
	await shot("02-AI 已审核");
	results.push(
		"审核放行的 `node --version` 不出审批卡直接运行，审核请求写明 PowerShell 环境；工具步骤标「AI 已审核」，悬停为理由",
	);

	step("二之二、连续两条命令都放行：步骤合并成组，组标题与展开后的每条都标「AI 已审核」");
	verdicts.push(verdict(true, "打印 1"), verdict(true, "打印 2"));
	row = await ask(session, '连跑：node -e "console.log(1)"｜node -e "console.log(2)"');
	assert.equal(row.status, "succeeded");
	assert.equal((await state()).approval, undefined);
	const stepGroup = page.locator(".step-list").last();
	await stepGroup.evaluate((node) => {
		node.open = true;
	});
	await until(async () => (await stepGroup.locator(".tool-reviewed").count()) === 3, "组标题与两条都有标记");
	assert.deepEqual(await stepGroup.locator(".tool-reviewed").evaluateAll((nodes) => nodes.map((node) => node.title)), [
		"展开查看各条的审核理由",
		"打印 1",
		"打印 2",
	]);
	await shot("02b-步骤组 AI 已审核");
	results.push("连续两条命令都经 AI 放行时步骤合并成组，组标题标「AI 已审核」，展开后每条各有理由");

	step("三、审核不放行：出审批卡，多一行「AI 审核」写明理由；拒绝后没有运行");
	verdicts.push(verdict(false, "会改全局 npm 配置"));
	row = await ask(session, "跑：npm config set color false", false, async () => {
		assert.match(await by("write-approval-title").textContent(), /运行命令/);
		const detail = by("write-details").locator(".approval-review");
		await detail.waitFor();
		assert.equal(await detail.innerText(), "没有放行：会改全局 npm 配置");
		await shot("03-AI 审核没有放行");
		await by("write-deny").click();
	});
	assert.match(row.text, /未经批准/);
	assert.equal(model.observations.reviews.length, 4);
	results.push("审核不放行的命令照旧出审批卡，卡上「AI 审核」一行写「没有放行：会改全局 npm 配置」，拒绝后没有运行");

	step("四、设置 › 权限规则：关闭审核后说明随之变化、命令照旧先问且不请求审核；另选审核用的模型");
	await by("theme-open").click();
	await by("settings-permissions").click();
	await by("permission-title").waitFor();
	const group = page.locator("#permission-settings .auto-review");
	await group.waitFor();
	const toggle = group.locator('[role="switch"]');
	assert.equal(await toggle.getAttribute("aria-checked"), "true");
	await shot("04-权限规则-AI 自动审核");
	await toggle.click();
	await until(async () => (await state()).autoReview.enabled === false, "关闭审核");
	await until(async () => /照旧先问你/.test(await by("auto-review-status").innerText()), "关闭后提示已保存");
	const services = (await state()).modelServices;
	await evaluate((ref) => window.flower.setAutoReview({ model: ref }), {
		serviceId: services[0].id,
		modelId: "local-test",
	});
	await until(async () => (await state()).autoReview.model?.serviceId === services[0].id, "另选审核模型");
	assert.equal(await by("auto-review-model").inputValue(), JSON.stringify([services[0].id, "local-test"]));
	await by("settings-close-dialog").click();
	await by("management-page").waitFor({ state: "hidden" });
	picker = await modeMenu();
	assert.equal(
		await picker.locator('[data-write-mode="auto"] small').innerText(),
		"工作区内的文件改动自动允许，命令先问你",
	);
	await page.keyboard.press("Escape");
	row = await ask(session, "跑：npm --version", false, async () => {
		assert.equal(await by("write-details").locator(".approval-review").count(), 0);
		await by("write-deny").click();
	});
	assert.equal(model.observations.reviews.length, 4);
	await evaluate(() => window.flower.setAutoReview({ enabled: true, model: null }));
	results.push(
		"设置 › 权限规则顶部有「AI 自动审核」开关与审核用的模型；关闭后档位说明变为「命令先问你」，命令出卡且不请求审核；另选模型即改即存",
	);

	step("五、旧资料里的「请求批准」重启后读为自动编辑");
	await app.close();
	app = undefined;
	const path = join(profile, "local-workbench", "workbench.json");
	const saved = JSON.parse(await readFile(path, "utf8"));
	saved.sessions.find(({ id }) => id === session).writeMode = "ask";
	saved.draftWriteMode = "ask";
	await writeFile(path, JSON.stringify(saved));
	await boot();
	await evaluate((id) => window.flower.selectSession(id), session);
	await until(async () => (await state()).writeMode === "auto", "旧档位读为自动编辑");
	assert.equal(await by("write-mode-name").innerText(), "自动编辑");
	results.push("旧资料里会话与草稿缺省存为「请求批准」时，重启后读为「自动编辑」");

	step("六、深色 660 窄窗：审核没有放行的审批卡");
	await page.evaluate(() => localStorage.setItem("flower.desktop.appearance.v1", JSON.stringify({ mode: "dark" })));
	await page.reload();
	await page.waitForFunction(() => window.flower && document.querySelector("#prompt"));
	await app.evaluate(({ BrowserWindow }) => {
		const [window] = BrowserWindow.getAllWindows();
		window.unmaximize();
		window.setContentSize(660, 700);
	});
	await page.waitForFunction(() => innerWidth === 660);
	await evaluate((id) => window.flower.selectSession(id), session);
	verdicts.push(verdict(false, "要联网下载并执行脚本"));
	await ask(session, "跑：node -e \"console.log('窄窗')\"", false, async () => {
		await by("write-details").locator(".approval-review").waitFor();
		const box = await by("write-approval").evaluate((node) => node.getBoundingClientRect().right);
		assert(box <= 660, "审批卡不超出窄窗");
		await shot("05-深色窄窗-AI 审核没有放行");
		await by("write-deny").click();
	});
	results.push("深色 660 宽下审批卡的「AI 审核」一行完整显示，不超出窗口");

	await writeFile(join(evidence, "result.json"), JSON.stringify({ results }, null, 2));
	console.log(`Windows AI 自动审核验收通过：\n- ${results.join("\n- ")}`);
} catch (error) {
	await page?.screenshot({ path: join(evidence, "failure.png"), timeout: 2000 }).catch(() => {});
	throw error;
} finally {
	globalThis.clearTimeout(watchdog);
	await app?.close().catch(() => {});
	await model.close();
}
