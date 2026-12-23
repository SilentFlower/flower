/**
 * 示例页面工具：在页面里执行，读插件配置里当前选的区域。页面工具要界面开着才能用；不开界面也要用的放进插件程序。
 * @param {object} ctx 插件上下文
 */
export function activate(ctx) {
	ctx.tools.register({
		name: "current_region",
		description: "读出团队工具箱当前配置的查询区域",
		readOnly: true,
		run: async () => (await ctx.config.values()).region || "未设置",
	});
}
