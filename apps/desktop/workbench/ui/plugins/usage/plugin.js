// 内置插件：「用量」设置页，把页面里已有的静态结构登记进设置栏目。
window.flowerPlugins.define({
	id: "usage",
	name: "用量",
	order: 20,
	apply(ctx) {
		ctx.settings.add({
			id: "usage",
			title: "用量",
			icon: "chart",
			group: "main",
			order: 20,
			mount: () => ({ element: document.getElementById("usage-settings") }),
		});
	},
});
