// 内置插件：「快捷键」设置页，把页面里已有的静态结构登记进设置栏目。
window.flowerPlugins.define({
	id: "shortcuts",
	name: "快捷键",
	order: 130,
	apply(ctx) {
		ctx.settings.add({
			id: "shortcuts",
			title: "快捷键",
			icon: "keyboard",
			group: "system",
			order: 130,
			mount: () => ({ element: document.getElementById("shortcut-settings") }),
		});
	},
});
