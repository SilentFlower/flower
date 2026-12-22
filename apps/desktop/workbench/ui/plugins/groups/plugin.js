// 内置插件：「群聊」整页，把页面里已有的静态结构登记进来。
// 群聊仍在运行，故为基础插件。
window.flowerPlugins.define({
	id: "groups",
	name: "群聊",
	basic: true,
	order: 230,
	apply(ctx) {
		ctx.pages.add({ id: "groups", title: "群聊", mount: () => ({ element: document.getElementById("group-settings") }) });
	},
});
