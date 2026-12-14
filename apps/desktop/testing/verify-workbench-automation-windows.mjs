import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";
import { chooseFolder } from "./workspace-chip.mjs";

const [entry, output, playwright] = process.argv.slice(2).map((part) => resolve(part));
const { _electron } = createRequire(join(playwright, "package.json"))("playwright");
const profile = join(output, "profile");
const store = join(profile, "local-workbench");
const workspace = join(output, "自动化验收资料");
const fixture = await startMockModel({ attachmentReply: () => ({ text: "合成定时任务已完成。费用口径通过。" }) });
let app;

async function open() {
	app = await _electron.launch({
		executablePath: entry,
		args: [`--user-data-dir=${profile}`, "--force-device-scale-factor=1"],
		chromiumSandbox: true,
		timeout: 45000,
	});
	const page = await app.firstWindow();
	page.setDefaultTimeout(15000);
	await page.locator("#new-session:not(:disabled)").waitFor();
	await app.evaluate(({ dialog }, directory) => {
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] });
		dialog.showMessageBox = async () => ({ response: 1 });
	}, workspace);
	return page;
}

async function waitFor(check, budget = 100000) {
	const deadline = Date.now() + budget;
	for (;;) {
		const result = await check();
		if (result) return result;
		assert(Date.now() < deadline, "等待定时任务到期或回读超时。");
		await delay(200);
	}
}

try {
	await mkdir(store, { recursive: true });
	await mkdir(workspace, { recursive: true });
	await writeFile(join(store, "model.json"), JSON.stringify({ modelId: fixture.modelId, baseUrl: fixture.baseUrl }));
	const page = await open();
	await chooseFolder(page);
	await page.locator("#sidebar-automation").click();
	await page.locator("#automation-new").click();
	const due = new Date(Date.now() + 65000);
	const time = [due.getHours(), due.getMinutes()].map((part) => String(part).padStart(2, "0")).join(":");
	await page.locator("#automation-name").fill("核对本周费用");
	await page.locator("#automation-prompt").fill("请检查这份合成工作区。");
	// 表单的时、分下拉步长 5 分钟；验收要在一分钟后执行，直接写原生下拉并补上这个分钟选项。
	await page.evaluate((value) => {
		const [hour, minute] = value.split(":");
		const minutes = document.getElementById("automation-minute");
		if (![...minutes.options].some((option) => option.value === minute)) minutes.add(new Option(minute, minute));
		for (const [id, part] of [
			["automation-hour", hour],
			["automation-minute", minute],
		]) {
			const field = document.getElementById(id);
			field.value = part;
			field.dispatchEvent(new Event("change"));
		}
	}, time);
	assert.equal(await page.locator("#automation-time").inputValue(), time);
	await page.getByRole("button", { name: "保存计划", exact: true }).click();
	await page.locator("#automation-plans").getByText("核对本周费用").waitFor();
	await page.screenshot({ path: join(output, "自动化计划.png") });
	const run = await waitFor(async () => {
		const state = await page.evaluate(() => window.flower.automationState());
		return state.runs.find(({ trigger, status }) => trigger === "scheduled" && status === "succeeded");
	});
	// 成功的运行自动归档，不进侧栏，从「最近执行」打开会话。
	await waitFor(() =>
		page.evaluate(
			async (id) => (await window.flower.state()).sessions.find((entry) => entry.id === id)?.archived,
			run.id,
		),
	);
	const row = page.locator(`[data-run="${run.id}"]`);
	await row.hover();
	await row.getByRole("button", { name: "打开会话" }).click();
	await waitFor(() => page.evaluate(async (id) => (await window.flower.state()).selected === id, run.id));
	await page.screenshot({ path: join(output, "后台执行结果.png") });
	await page.locator("#timeline").getByText("合成定时任务已完成。费用口径通过。").waitFor();
	await app.close();
	const reopened = await open();
	const proof = await reopened.evaluate(
		async (id) => ({
			schedule: await window.flower.automationState(),
			history: await window.flower.history(id),
			tasks: await window.flower.backgroundTasks(),
			archived: (await window.flower.state()).sessions.find((entry) => entry.id === id)?.archived,
		}),
		run.id,
	);
	assert.equal(proof.schedule.runs.filter(({ trigger }) => trigger === "scheduled").length, 1);
	assert.equal(proof.history[0].text, "合成定时任务已完成。费用口径通过。");
	// 已归档会话不在右栏任务中，重启后仍是归档状态。
	assert.equal(
		proof.tasks.some(({ id }) => id === run.id),
		false,
	);
	assert.equal(proof.archived, true);
	const saved = JSON.parse(await readFile(join(store, "automation.json"), "utf8"));
	assert.equal(saved.runs[0].id, run.id);
	await writeFile(
		join(output, "result.json"),
		JSON.stringify(
			{ schedule: time, status: run.status, request: run.request, run: run.id, history: proof.history[0].text },
			null,
			2,
		),
	);
} finally {
	await app?.close().catch(() => {});
	await fixture.close();
}
