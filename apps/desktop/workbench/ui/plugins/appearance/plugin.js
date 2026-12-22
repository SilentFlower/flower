// 内置插件：「外观」设置页，把页面里已有的静态结构登记进设置栏目。
// 皮肤与外观偏好的入口，故为基础插件。
window.flowerPlugins.define({
	id: "appearance",
	name: "外观",
	basic: true,
	order: 30,
	apply(ctx) {
		ctx.settings.add({
			id: "appearance",
			title: "外观",
			icon: "settings",
			group: "main",
			order: 30,
			mount: () => ({ element: document.getElementById("appearance-page") }),
		});
	},
});
