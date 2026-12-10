import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

const [entry, output, playwright] = process.argv.slice(2).map((part) => resolve(part));
const { _electron } = createRequire(join(playwright, "package.json"))("playwright");
await mkdir(output, { recursive: true });
const app = await _electron.launch({
	executablePath: entry,
	args: [`--user-data-dir=${join(output, "profile")}`, "--force-device-scale-factor=1"],
	chromiumSandbox: true,
	timeout: 45000,
});
try {
	const page = await app.firstWindow();
	const errors = [];
	page.on("pageerror", (error) => errors.push(error.message));
	const by = (id) => page.locator(`#${id}`);
	await by("workspace").waitFor();
	await by("workspace-panel-toggle").click();
	// 右栏页签常驻：五个页签（没有侧边追问时不显示「追问」），文件页默认选中。
	const tabs = page.locator("#workspace-panel .panel-tabs .button:not([hidden])");
	assert.equal(await tabs.count(), 5);
	assert.equal(await by("panel-files").getAttribute("aria-pressed"), "true");
	await page.screenshot({ path: join(output, "右栏页签.png") });
	await by("panel-git").press("Enter");
	assert.equal(await by("panel-git").getAttribute("aria-pressed"), "true");
	await by("workspace-panel-close").click();
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(660, 760));
	await page.evaluate(() => window.flowerTheme.apply({ ...window.flowerTheme.saved, mode: "dark" }));
	await page.waitForFunction(() => innerWidth === 660 && document.documentElement.dataset.scheme === "dark");
	await by("sidebar-automation").press("Enter");
	await by("automation-new").click();
	assert.equal(await by("automation-heading").textContent(), "新建计划");
	for (const id of ["automation-new", "automation-tasks", "automation-plans"]) assert(await by(id).isHidden());
	// 频率是分段控件，每周时出现星期按钮（U3）。
	await by("automation-frequency-choice").getByText("每周", { exact: true }).click();
	await by("automation-days").getByRole("radio", { name: "周三", exact: true }).click();
	assert.equal(await by("automation-weekday").inputValue(), "3");
	// 预览由 Main 计算，输入停顿后异步写入。
	await by("automation-next")
		.filter({ hasText: /^接下来：/ })
		.waitFor();
	assert(await by("automation-scroll").evaluate((node) => node.scrollWidth <= node.clientWidth));
	await page.screenshot({ path: join(output, "新建计划-深色窄窗.png") });
	// 表单改过后按 Esc 先确认放弃（S5）。
	await page.keyboard.press("Escape");
	await by("confirm-apply").click();
	// 确认放弃后返回计划列表是异步的，等它出现，不要立即断言。
	await by("automation-new").waitFor();
	await by("settings-close-dialog").click();
	await by("theme-open").press("Enter");
	// 设置时侧栏换成设置栏目，会话侧栏的入口隐藏（S1-A）。
	for (const id of ["settings-instructions", "settings-update", "settings-appearance", "settings-close-dialog"])
		assert(await by(id).isVisible());
	for (const id of ["sidebar-automation", "sidebar-extensions", "theme-open"]) assert(await by(id).isHidden());
	await page.screenshot({ path: join(output, "设置入口-深色窄窗.png") });
	await by("settings-close-dialog").click();
	await by("sidebar-extensions").press("Enter");
	assert(await by("extension-settings").isVisible());
	// 格式与示例在导入菜单里；内置技能总会列出，还没有工作区时列表也不为空。
	await by("extension-list").getByRole("button", { name: "skill-creator", exact: true }).waitFor();
	await by("extension-import-more").click();
	await by("extension-format-open").click();
	assert(await by("extension-format-dialog").getByText("name: weekly-report", { exact: false }).isVisible());
	await page.screenshot({ path: join(output, "技能格式-深色窄窗.png") });
	assert.deepEqual(errors, []);
	await writeFile(
		join(output, "result.json"),
		JSON.stringify(
			{
				menuIcons: 5,
				selected: "files",
				keyboard: true,
				darkWidth: 660,
				focusedEditor: true,
				settingsEntries: true,
				help: true,
				errors,
			},
			null,
			2,
		),
	);
} finally {
	await app.close().catch(() => {});
}
