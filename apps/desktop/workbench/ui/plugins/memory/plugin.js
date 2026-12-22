// 内置插件：「记忆」设置页，把页面里已有的静态结构登记进设置栏目。
window.flowerPlugins.define({
	id: "memory",
	name: "记忆",
	order: 50,
	apply(ctx) {
		ctx.settings.add({
			id: "memory",
			title: "记忆",
			icon: "archive",
			group: "main",
			order: 50,
			mount: () => ({ element: document.getElementById("memory-settings") }),
		});
	},
});
