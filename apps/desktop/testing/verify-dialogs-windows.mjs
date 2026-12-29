/**
 * 同一套骨架的弹窗（.tier3-dialog）的 Windows 实机验收：内容再长也只在中间一栏滚动，弹窗自己不出滚动条、页脚完整露出；
 * 只读的弹窗点外面就关，点里面、从里面拖选到外面都不关。系统滚动条只有真实窗口里才占宽度，页面单测量不出来。
 * 用法：verify-dialogs-windows.mjs <EXE> <新证据目录> <Playwright>
 */
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

const [exeArg, evidenceArg, tooling] = process.argv.slice(2);
assert(process.platform === "win32" && tooling, "用法：verify-dialogs-windows.mjs <EXE> <新证据目录> <Playwright>");
const { _electron: electron } = createRequire(join(resolve(tooling), "package.json"))("playwright");
const evidence = resolve(evidenceArg);
await mkdir(evidence);
const app = await electron.launch({
	executablePath: resolve(exeArg),
	args: [`--user-data-dir=${join(evidence, "profile")}`, "--force-device-scale-factor=1.25"],
	chromiumSandbox: true,
	timeout: 45_000,
});
try {
	const page = await app.firstWindow();
	page.setDefaultTimeout(15_000);
	await page.locator("#new-session:not(:disabled)").waitFor();
	/** 每个弹窗塞进一定高度的内容后量一遍。@param {number} height 内容高度 @returns {Promise<object[]>} 各弹窗的结果 */
	const measure = (height) =>
		page.evaluate(
			(tall) =>
				[...document.querySelectorAll("dialog.tier3-dialog")].map((dialog) => {
					const scroll = dialog.querySelector(".tier3-scroll");
					const filler = document.createElement("div");
					filler.style.height = `${tall}px`;
					scroll.append(filler);
					dialog.showModal();
					const [all, foot] = [dialog, dialog.querySelector("footer")].map((node) => node.getBoundingClientRect());
					const result = {
						id: dialog.id,
						fits: dialog.scrollHeight <= dialog.clientHeight && dialog.offsetWidth - dialog.clientWidth <= 4,
						footer: foot.bottom <= all.bottom,
						scrolls: scroll.scrollHeight > scroll.clientHeight,
					};
					dialog.close();
					filler.remove();
					return result;
				}),
			height,
		);
	const long = await measure(1600);
	assert(long.length >= 6, `弹窗数量 ${long.length}`);
	for (const { id, fits, footer, scrolls } of long)
		assert.deepEqual({ fits, footer, scrolls }, { fits: true, footer: true, scrolls: true }, id);
	for (const { id, fits, footer } of await measure(40))
		assert.deepEqual({ fits, footer }, { fits: true, footer: true }, id);
	console.log(`${long.length} 个弹窗：内容长短都没有多余的滚动条`);

	await page.locator("#theme-open").click();
	await page.locator('#sidebar-settings [data-setting="update"]').click();
	await page.locator("#desktop-update-history-list button").first().click();
	const notes = page.locator("#update-notes-dialog");
	const open = () => notes.evaluate((dialog) => dialog.open);
	await notes.evaluate((dialog) => Promise.all(dialog.getAnimations().map((animation) => animation.finished)));
	await page.screenshot({ path: join(evidence, "1-更新日志.png") });
	const { x, y, width, height } = await notes.boundingBox();
	await page.mouse.click(x + width / 2, y + height / 2);
	assert.equal(await open(), true, "点里面不关");
	await page.mouse.move(x + 60, y + height / 2);
	await page.mouse.down();
	await page.mouse.move(x - 50, y + height / 2, { steps: 5 });
	await page.mouse.up();
	assert.equal(await open(), true, "从里面拖选到外面不关");
	await page.mouse.click(x - 40, y + 30);
	await page.waitForFunction(() => !document.getElementById("update-notes-dialog").open);
	assert.equal(await page.evaluate(() => document.activeElement.className), "update-history-row", "焦点回到打开它的那一行");
	assert.deepEqual(
		await page.evaluate(() => [...document.querySelectorAll("dialog[closedby]")].map(({ id }) => id)),
		["shortcut-dialog", "update-notes-dialog"],
		"有选择或输入的弹窗不能点外面就关",
	);
	console.log("更新日志：点外面关闭，点里面与拖选不关\n全部通过");
} finally {
	await app.evaluate(({ app: main }) => setImmediate(() => main.exit(0))).catch(() => {});
}
process.exit();
