// 内置插件：「推送渠道」设置页，把页面里已有的静态结构登记进设置栏目。
window.flowerPlugins.define({
	id: "notify",
	name: "推送渠道",
	order: 90,
	apply(ctx) {
		ctx.settings.add({
			id: "notify",
			title: "推送渠道",
			icon: "send",
			group: "main",
			order: 90,
			mount: () => ({ element: document.getElementById("notify-settings") }),
		});
	},
});
