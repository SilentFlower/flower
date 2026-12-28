/**
 * Windows 验收：点首页工作区标签，选择文件夹作为工作区。
 * 先弹出工作区菜单，接着点「选择其他文件夹…」。主进程的 dialog.showOpenDialog 须已替换为替身。
 * @param {import("playwright").Page} page 应用窗口
 * @returns {Promise<void>} 已打开对话框
 */
export async function chooseFolder(page) {
	await page.locator("#workspace").click();
	await page.locator("#workspace-menu").getByRole("menuitem", { name: "选择其他文件夹…", exact: true }).click();
}

/**
 * Windows 验收：点发送。各脚本都在自己的工作区里验收，而新装的应用停在不选工作区的直接对话，
 * 这时先选好文件夹再发，文件不会写进这台电脑真实的「文档」。直接对话由 verify-direct-chat-windows.mjs 验收。
 * @param {import("playwright").Page} page 应用窗口
 * @returns {Promise<void>} 已点发送
 */
export async function clickSend(page) {
	const direct = () => page.evaluate(() => window.flower.state().then(({ draft }) => draft?.direct === true));
	if (await direct()) {
		await chooseFolder(page);
		for (let tries = 0; (await direct()) && tries < 100; tries++) await page.waitForTimeout(100);
	}
	await page.locator("#send").click();
}
