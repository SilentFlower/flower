// 内置插件：「MCP」设置页，把页面里已有的静态结构登记进设置栏目。
window.flowerPlugins.define({
	id: "mcp",
	name: "MCP",
	order: 70,
	apply(ctx) {
		ctx.settings.add({
			id: "mcp",
			title: "MCP",
			icon: "tool",
			group: "main",
			order: 70,
			mount: () => ({ element: document.getElementById("mcp-settings") }),
		});
	},
});
