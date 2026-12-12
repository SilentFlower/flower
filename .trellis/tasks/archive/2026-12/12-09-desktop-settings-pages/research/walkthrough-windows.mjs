import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

// 第 4 批走查：准备有代表性的数据，按页截取设置与管理页的现状（浅色、深色、660 宽）。
// 只用于出样式稿，不是验收脚本；某一步失败时记下原因继续后面的页面。
const [exeArg, evidenceArg, toolingArg, testingArg] = process.argv.slice(2);
assert(process.platform === "win32" && testingArg, "用法：walkthrough-windows.mjs <EXE> <新证据目录> <Playwright> <testing 目录>");
const evidence = resolve(evidenceArg);
const testing = resolve(testingArg);
const { startMockModel } = await import(pathToFileURL(join(testing, "mock-model.mjs")).href);
const { _electron: electron } = createRequire(join(resolve(toolingArg), "package.json"))("playwright");
const profile = join(evidence, "profile");
const store = join(profile, "local-workbench");
const workspace = join(evidence, "项目资料");
const wrapper = join(evidence, "echo-mcp.cmd");
await mkdir(evidence);
await mkdir(workspace);
await mkdir(store, { recursive: true });
await writeFile(join(workspace, "周报.md"), "# 周报\n\nTODO 核对预算\n");
await writeFile(wrapper, `@echo off\r\nnode "${join(testing, "fixtures", "mcp-echo-server.mjs")}"\r\n`);
const textOf = (message) =>
	typeof message?.content === "string"
		? message.content
		: (message?.content ?? []).map((part) => part.text ?? "").join("");
const model = await startMockModel({
	alternatives: ["gpt-4.1", "claude-sonnet-4-5", "deepseek-chat", "qwen-max"],
	titleReply: () => ({ text: "整理本周资料" }),
	attachmentReply(messages) {
		const last = messages.at(-1);
		if (last.role === "tool") return { text: `结果：${textOf(last)}` };
		const input = textOf(messages.findLast(({ role }) => role === "user"));
		if (input.includes("调用 echo")) return { toolCall: { name: "mcp__echo__echo", args: { text: "你好" } } };
		return { text: "好的，已完成。" };
	},
});
await writeFile(
	join(store, "model.json"),
	JSON.stringify({
		version: 2,
		activeId: "local",
		services: [
			{
				id: "local",
				name: "本机模型",
				baseUrl: model.baseUrl,
				modelId: model.modelId,
				models: [model.modelId, "gpt-4.1", "claude-sonnet-4-5", "deepseek-chat"].map((id) => ({ id })),
			},
			{
				id: "company",
				name: "公司网关",
				baseUrl: "http://127.0.0.1:9/v1",
				modelId: "qwen-max",
				models: [{ id: "qwen-max" }, { id: "glm-4.6" }],
			},
		],
	}),
);

let app;
let page;
const log = [];
const by = (id) => page.locator(`#${id}`);
const state = () => page.evaluate(() => window.flower.state());
let theme = "浅色";
const shot = async (name) => {
	await delay(250);
	await page.screenshot({ path: join(evidence, `${name}-${theme}.png`) });
};
async function until(check, label, ms = 30_000) {
	const deadline = Date.now() + ms;
	for (;;) {
		try {
			const value = await check();
			if (value) return value;
		} catch {}
		if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
		await delay(120);
	}
}
async function step(name, run) {
	try {
		await run();
		log.push(`完成：${name}`);
		console.log(`完成：${name}`);
	} catch (error) {
		log.push(`失败：${name}：${error.message}`);
		console.error(`失败：${name}：${error.message}`);
		await page?.screenshot({ path: join(evidence, `失败-${name}.png`) }).catch(() => {});
		await page?.keyboard.press("Escape").catch(() => {});
	}
}
async function settings(tab) {
	if (!(await by("settings-page").isVisible())) await by("theme-open").click();
	await page.locator(`[data-setting="${tab}"]`).click();
	await page.waitForFunction((tab) => document.getElementById("workbench").dataset.management === tab, tab);
	await page.evaluate(() => {
		document.getElementById("management-page").scrollTop = 0;
	});
}
async function scrollShot(name) {
	await page.evaluate(() => {
		const root = document.getElementById("management-page");
		root.scrollTop = root.scrollHeight;
	});
	await shot(`${name}-滚到底`);
	await page.evaluate(() => {
		document.getElementById("management-page").scrollTop = 0;
	});
}
async function size(width, height = 760) {
	await app.evaluate(({ BrowserWindow }, [width, height]) => BrowserWindow.getAllWindows()[0].setContentSize(width, height), [
		width,
		height,
	]);
	await page.waitForFunction((width) => innerWidth === width, width);
}

const watchdog = setTimeout(() => {
	console.error("走查超过 12 分钟，强制结束");
	app?.process().kill();
	process.exit(2);
}, 12 * 60_000);

try {
	app = await electron.launch({
		executablePath: resolve(exeArg),
		chromiumSandbox: true,
		timeout: 45_000,
		args: [`--user-data-dir=${profile}`, "--force-device-scale-factor=1"],
	});
	page = await app.firstWindow();
	page.setDefaultTimeout(15_000);
	await app.evaluate(
		({ app, dialog }, { profile, workspace, skill, extension }) => {
			if (app.getPath("userData").toLowerCase() !== profile.toLowerCase()) throw new Error("资料目录不匹配");
			globalThis.walkQA = { file: "skill" };
			dialog.showOpenDialog = async (_, options) =>
				options.properties.includes("openDirectory")
					? { canceled: false, filePaths: [workspace] }
					: { canceled: false, filePaths: [globalThis.walkQA.file === "skill" ? skill : extension] };
			dialog.showMessageBox = async () => ({ response: 0 });
		},
		{
			profile,
			workspace,
			skill: join(testing, "fixtures", "weekly-report.SKILL.md"),
			extension: join(testing, "fixtures", "review-lines.flower-extension.json"),
		},
	);
	await page.locator("#new-session:not(:disabled)").waitFor({ timeout: 45_000 });
	await size(1280, 800);

	await step("首条会话", async () => {
		await page.evaluate(() => window.flower.chooseWorkspace());
		await by("prompt").fill("整理本周资料");
		await by("send").click();
		await page.getByText("好的，已完成。", { exact: true }).first().waitFor({ timeout: 30_000 });
	});

	await step("模型与服务商", async () => {
		await settings("models");
		await by("model-overview").waitFor();
		await shot("01-模型与服务商");
		await scrollShot("01-模型与服务商");
		await page.locator("#settings-service-select button").first().click();
		await shot("01b-服务商下拉");
		await page.keyboard.press("Escape");
		await page.locator("[data-edit-model]").nth(1).click();
		await by("model-form").waitFor();
		await shot("02-编辑模型");
		await scrollShot("02-编辑模型");
		await by("close-settings").click();
		await by("settings-add-model").click();
		await by("settings-discover").click().catch(() => {});
		await delay(1200);
		await shot("02b-添加模型");
		await by("close-settings").click();
		await by("settings-edit-service").click();
		await by("service-name").waitFor();
		await shot("03-编辑服务");
		await by("close-settings").click();
	});

	await step("外观", async () => {
		await settings("appearance");
		await shot("04-外观");
		await scrollShot("04-外观");
	});

	await step("全局指令", async () => {
		await settings("instructions");
		await by("instructions-text").fill("金额保留两位小数；部门名称用全称；结论先写在开头。");
		await shot("05-全局指令");
	});

	await step("MCP 空状态与添加", async () => {
		await settings("mcp");
		await shot("06-MCP-空");
		await by("mcp-add").click();
		await shot("06b-MCP-添加-JSON");
		await page.locator('input[name="mcp-mode"][value="stdio"]').check();
		await by("mcp-name").fill("echo");
		await by("mcp-command").fill(wrapper);
		await by("mcp-env").fill("MCP_TOKEN=secret-windows");
		await shot("06c-MCP-添加-本机命令");
		await page.locator('#mcp-form button[type="submit"]').click();
		await until(async () => /已保存：echo/.test(await by("mcp-status").innerText()), "保存 echo");
		await by("mcp-add").click();
		await page.locator('input[name="mcp-mode"][value="http"]').check();
		await by("mcp-name").fill("knowledge");
		await by("mcp-url").fill("http://127.0.0.1:9/mcp");
		await page.locator('#mcp-form button[type="submit"]').click();
		await until(async () => /已保存：knowledge/.test(await by("mcp-status").innerText()), "保存 knowledge");
		await page.locator('[data-mcp-server]').first().click();
		await page.locator("#mcp-detail-actions button", { hasText: "连接" }).click();
		await until(async () => /^已连接/.test(await by("mcp-detail-summary").innerText()), "echo 已连接");
		await shot("08-MCP-详情");
		await page.locator("#mcp-detail-actions button", { hasText: "返回列表" }).click();
		await delay(1500);
		await shot("07-MCP-列表");
		await by("mcp-import").click();
		await delay(1200);
		await shot("09-MCP-导入");
		await by("mcp-import-cancel").click();
	});

	await step("始终允许一条 MCP 调用", async () => {
		await by("settings-close-dialog").click();
		await by("prompt").fill("调用 echo");
		await by("send").click();
		await by("write-approval").waitFor({ timeout: 30_000 });
		await page.locator('input[name="approval-scope"][value="always"]').check();
		await by("write-allow").click();
		await page.getByText(/结果：/).first().waitFor({ timeout: 30_000 });
	});

	await step("权限规则", async () => {
		await settings("permissions");
		const current = await state();
		const id = current.workspaces[0].workspaceId;
		await page.evaluate(async (id) => {
			await window.flower.addPermissionRule(id, { category: "command", match: { prefix: ["git", "push"] }, decision: "deny" });
			await window.flower.addPermissionRule(id, {
				category: "mcp",
				match: { server: "echo", tool: "write_note" },
				decision: "deny",
			});
		}, id);
		await settings("mcp");
		await settings("permissions");
		await delay(600);
		await shot("10-权限规则");
		await by("permission-add").click();
		await shot("11-权限规则-添加");
		await by("permission-form-cancel").click();
	});

	await step("应用更新、诊断、快捷键", async () => {
		await settings("update");
		await delay(800);
		await shot("12-应用更新");
		await settings("diagnostics");
		await delay(800);
		await shot("13-诊断");
		await scrollShot("13-诊断");
		await settings("shortcuts");
		await shot("14-快捷键");
	});

	await step("自动化", async () => {
		await by("sidebar-automation").click();
		await by("automation-heading").waitFor();
		await delay(500);
		await shot("15-自动化-空");
		await by("automation-new").click();
		await by("automation-name").waitFor();
		await shot("16-自动化-新建");
		await by("automation-cancel-edit").click();
		const current = await state();
		const id = current.workspaces[0].workspaceId;
		const plans = await page.evaluate(async (workspaceId) => {
			const base = { workspaceId, writeMode: "read" };
			const a = await window.flower.saveAutomation(undefined, {
				...base,
				title: "每日待办",
				prompt: "核对工作区资料中的未完成事项，按优先级列出待办、截止日期和出处。",
				frequency: "daily",
				time: "09:00",
			});
			const b = await window.flower.saveAutomation(undefined, {
				...base,
				title: "每周工作摘要",
				prompt: "根据工作区资料总结本周进展、待解决风险与下周安排。",
				frequency: "weekly",
				weekday: 5,
				time: "17:30",
			});
			return [a, b];
		}, id);
		const first = typeof plans[0] === "string" ? plans[0] : plans[0]?.id;
		if (first) await page.evaluate((id) => window.flower.runAutomation(id), first).catch(() => {});
		await until(async () => (await page.locator("#automation-history").innerText()).includes("最近执行"), "执行记录", 30_000).catch(() => {});
		await by("sidebar-extensions").click();
		await by("sidebar-automation").click();
		await delay(800);
		await shot("17-自动化-列表");
		await scrollShot("17-自动化-列表");
		await page.locator(".plan-more").first().click();
		await shot("17b-自动化-计划菜单");
		await page.keyboard.press("Escape");
	});

	await step("技能与扩展", async () => {
		await by("sidebar-extensions").click();
		await by("extension-heading").waitFor();
		await delay(600);
		await shot("18-技能-空");
		await by("extension-install").click();
		await by("extension-list").getByRole("button").first().waitFor();
		await app.evaluate(() => {
			globalThis.walkQA.file = "extension";
		});
		await by("extension-install").click();
		await until(async () => (await by("extension-list").getByRole("button").count()) >= 2, "两项已导入");
		await shot("19-技能-列表");
		await by("extension-list").getByRole("button").first().click();
		await by("extension-detail").waitFor();
		await shot("20-详情一");
		await scrollShot("20-详情一");
		await by("extension-detail-back").click();
		await by("extension-list").getByRole("button").nth(1).click();
		await by("extension-detail").waitFor();
		await shot("21-详情二");
		await by("extension-detail-back").click();
	});

	theme = "深色";
	await page.evaluate(() => window.flowerTheme.apply({ ...window.flowerTheme.saved, mode: "dark" }));
	await page.waitForFunction(() => document.documentElement.dataset.scheme === "dark");
	await step("深色", async () => {
		await settings("models");
		await shot("01-模型与服务商");
		await settings("appearance");
		await page.evaluate(() => window.flowerTheme.apply({ ...window.flowerTheme.saved, mode: "dark" }));
		await shot("04-外观");
		await settings("mcp");
		await delay(500);
		await shot("07-MCP-列表");
		await settings("permissions");
		await delay(500);
		await shot("10-权限规则");
		await settings("diagnostics");
		await delay(500);
		await shot("13-诊断");
		await by("sidebar-automation").click();
		await delay(500);
		await shot("17-自动化-列表");
		await by("sidebar-extensions").click();
		await delay(500);
		await shot("19-技能-列表");
	});

	theme = "660";
	await step("660 窄窗", async () => {
		await size(660, 760);
		await settings("models");
		await shot("01-模型与服务商");
		await settings("mcp");
		await shot("07-MCP-列表");
		await by("sidebar-automation").click();
		await delay(500);
		await shot("17-自动化-列表");
	});
} catch (error) {
	console.error(error);
	process.exitCode = 1;
} finally {
	await writeFile(join(evidence, "walkthrough.json"), JSON.stringify(log, null, 2));
	await app?.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.destroy()).catch(() => {});
	await app?.close().catch(() => app?.process().kill());
	await model.close?.();
	clearTimeout(watchdog);
}
