/** 系统文件管理器的名称随平台变化。 */
export const revealLabel =
	process.platform === "darwin"
		? "在访达中显示"
		: process.platform === "win32"
			? "在资源管理器中显示"
			: "在文件管理器中显示";

/**
 * 按右键位置生成原生菜单项：输入框给出编辑操作，选中文字可复制，图片可复制。
 * @param {Electron.ContextMenuParams} params Chromium 提供的右键参数
 * @param {Electron.WebContents} contents 当前页面，用于复制图片
 * @returns {Electron.MenuItemConstructorOptions[]} 菜单项；为空时不弹出菜单
 */
export function contextMenuItems(params, contents) {
	if (params.isEditable) {
		const flags = params.editFlags ?? {};
		return [
			{ label: "剪切", role: "cut", enabled: Boolean(flags.canCut) },
			{ label: "复制", role: "copy", enabled: Boolean(flags.canCopy) },
			{ label: "粘贴", role: "paste", enabled: Boolean(flags.canPaste) },
			{ type: "separator" },
			{ label: "全选", role: "selectAll", enabled: Boolean(flags.canSelectAll) },
		];
	}
	const items = [];
	if (params.selectionText?.trim()) items.push({ label: "复制", role: "copy" });
	if (params.mediaType === "image" && params.hasImageContents)
		items.push({ label: "复制图片", click: () => contents.copyImageAt(params.x, params.y) });
	return items;
}

/** 每个菜单的插件条目上限，与页面（ui/kernel/entries.js）一致。 */
const pluginItemLimit = 8;

/**
 * 页面交来的插件条目（标题后已标插件名），排在内置条目之后、前面加分隔线。格式不对的整份丢掉，不影响内置条目。
 * @param {unknown} extras 页面交来的 { key, label } 列表
 * @param {(key: string) => void} choose 选中某条时调用
 * @param {boolean} [separate] 前面是否有内置条目（有才加分隔线）
 * @returns {Electron.MenuItemConstructorOptions[]} 菜单项
 */
export function pluginMenuItems(extras, choose, separate = true) {
	if (
		!Array.isArray(extras) ||
		!extras.length ||
		extras.length > pluginItemLimit ||
		!extras.every(
			(item) =>
				typeof item?.key === "string" &&
				item.key.length <= 32 &&
				typeof item.label === "string" &&
				item.label.length <= 120,
		)
	)
		return [];
	return [
		...(separate ? [{ type: "separator" }] : []),
		...extras.map(({ key, label }) => ({ label, click: () => choose(key) })),
	];
}

/**
 * 回复选区的菜单：复制选中文字、引用到输入框、在侧边追问中提问，以及插件条目（选中后交回 plugin:<key>）。
 * @param {(choice: string) => void} choose 用户选择引用、侧边追问或插件条目时调用
 * @param {unknown} [extras] 插件条目
 * @returns {Electron.MenuItemConstructorOptions[]} 菜单项
 */
export function replyMenuItems(choose, extras) {
	return [
		{ label: "复制", role: "copy" },
		{ type: "separator" },
		{ label: "引用", click: () => choose("quote") },
		{ label: "侧边追问", click: () => choose("side") },
		...pluginMenuItems(extras, (key) => choose(`plugin:${key}`)),
	];
}
