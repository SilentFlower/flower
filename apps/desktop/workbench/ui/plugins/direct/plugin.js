// 内置插件：「直接对话」设置页，把页面里已有的静态结构登记进设置栏目。
window.flowerPlugins.define({
	id: "direct",
	name: "直接对话",
	order: 45,
	apply(ctx) {
		ctx.settings.add({
			id: "direct",
			title: "直接对话",
			icon: "side-chat",
			group: "main",
			order: 45,
			mount: () => ({ element: document.getElementById("direct-settings") }),
		});
	},
});
