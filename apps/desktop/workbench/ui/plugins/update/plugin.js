// 内置插件：「应用更新」设置页，把页面里已有的静态结构登记进设置栏目。
window.flowerPlugins.define({
	id: "update",
	name: "应用更新",
	order: 110,
	apply(ctx) {
		ctx.settings.add({
			id: "update",
			title: "应用更新",
			icon: "up",
			group: "system",
			order: 110,
			mount: () => ({ element: document.getElementById("desktop-update") }),
		});
	},
});
