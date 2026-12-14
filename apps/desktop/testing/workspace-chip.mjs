/**
 * Windows 验收：点首页工作区标签，选择文件夹作为工作区。
 * 没有工作区且没装 WSL 时直接打开对话框；已有工作区或装了 WSL 时先弹出工作区菜单，这里接着点「选择其他文件夹…」。
 * 菜单在点击的同一事件里弹出，点完后立即判断即可。主进程的 dialog.showOpenDialog 须已替换为替身。
 * @param {import("playwright").Page} page 应用窗口
 * @returns {Promise<void>} 已打开对话框
 */
export async function chooseFolder(page) {
	await page.locator("#workspace").click();
	const menu = page.locator("#workspace-menu");
	if (await menu.isVisible()) await menu.getByRole("menuitem", { name: "选择其他文件夹…", exact: true }).click();
}

/**
 * Windows 验收：点发送。没有选中会话时发送会先选工作区：装了 WSL 而还没有工作区时，先弹出只有「选择其他文件夹…」
 * 与 WSL 项的菜单，这里接着点「选择其他文件夹…」，与没装 WSL 时直接打开对话框一致。列出已有工作区的菜单留给脚本自己处理。
 * @param {import("playwright").Page} page 应用窗口
 * @returns {Promise<void>} 已点发送
 */
export async function clickSend(page) {
	await page.locator("#send").click();
	const menu = page.locator("#workspace-menu");
	if (!(await menu.isVisible())) return;
	const names = await menu.locator(".workspace-menu-name").allTextContents();
	if (names.every((name) => name === "选择其他文件夹…" || name.startsWith("选择 WSL 文件夹")))
		await menu.getByRole("menuitem", { name: "选择其他文件夹…", exact: true }).click();
}
