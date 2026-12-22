// 内置插件：「模型与服务商」设置页，把页面里已有的静态结构登记进设置栏目。
// 默认页之一，模型服务停用后对话无法进行，故为基础插件。
window.flowerPlugins.define({
	id: "models",
	name: "模型与服务商",
	basic: true,
	order: 10,
	apply(ctx) {
		ctx.settings.add({
			id: "models",
			title: "模型与服务商",
			icon: "sparkle",
			group: "main",
			order: 10,
			mount: () => ({ element: document.getElementById("model-dialog") }),
		});
	},
});
