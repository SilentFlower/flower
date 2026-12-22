// 内置插件：「权限规则」设置页，把页面里已有的静态结构登记进设置栏目。
window.flowerPlugins.define({
	id: "permissions",
	name: "权限规则",
	order: 80,
	apply(ctx) {
		ctx.settings.add({
			id: "permissions",
			title: "权限规则",
			icon: "shield",
			group: "main",
			order: 80,
			mount: () => ({ element: document.getElementById("permission-settings") }),
		});
	},
});
