// 内置插件：「联网」设置页，把页面里已有的静态结构登记进设置栏目。
window.flowerPlugins.define({
	id: "web",
	name: "联网",
	order: 60,
	apply(ctx) {
		ctx.settings.add({
			id: "web",
			title: "联网",
			icon: "globe",
			group: "main",
			order: 60,
			mount: () => ({ element: document.getElementById("web-settings") }),
		});
	},
});
