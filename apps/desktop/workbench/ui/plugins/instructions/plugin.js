// 内置插件：「全局指令」设置页，把页面里已有的静态结构登记进设置栏目。
window.flowerPlugins.define({
	id: "instructions",
	name: "全局指令",
	order: 40,
	apply(ctx) {
		ctx.settings.add({
			id: "instructions",
			title: "全局指令",
			icon: "checklist",
			group: "main",
			order: 40,
			mount: () => ({ element: document.getElementById("instructions-dialog") }),
		});
	},
});
