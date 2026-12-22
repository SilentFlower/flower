// 内置插件：「诊断」设置页，把页面里已有的静态结构登记进设置栏目。
window.flowerPlugins.define({
	id: "diagnostics",
	name: "诊断",
	order: 120,
	apply(ctx) {
		ctx.settings.add({
			id: "diagnostics",
			title: "诊断",
			icon: "report",
			group: "system",
			order: 120,
			mount: () => ({ element: document.getElementById("diagnostics-settings") }),
		});
	},
});
