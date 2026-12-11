/**
 * 从 MR 描述中找出关联的工单
 */

/**
 * 提取工单项目里的 issue / work item 编号
 *
 * 只认指向配置的工单项目的链接,例如 `<group>/<workorders>/-/work_items/588`。
 *
 * @param text 作者写的 MR 描述(不含面板)
 * @param workordersProject 工单项目路径
 * @returns 去重后的编号
 */
export function extractWorkorderIids(text: string, workordersProject: string): number[] {
	const escaped = workordersProject.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const pattern = new RegExp(`${escaped}/-/(?:work_items|issues)/(\\d+)`, "g");
	const iids = new Set<number>();
	for (const match of text.matchAll(pattern)) iids.add(Number.parseInt(match[1] as string, 10));
	return [...iids];
}
