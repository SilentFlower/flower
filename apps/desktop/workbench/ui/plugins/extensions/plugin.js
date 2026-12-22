// 内置插件：「技能与扩展」整页与侧栏入口，把页面里已有的静态结构登记进来。
// 技能与扩展仍在对话里生效，故为基础插件。
window.flowerPlugins.define({
	id: "extensions",
	name: "技能与扩展",
	basic: true,
	order: 210,
	apply(ctx) {
		ctx.pages.add({
			id: "extensions",
			title: "技能与扩展",
			mount: () => ({ element: document.getElementById("extension-settings") }),
		});
		ctx.sidebar.add({ id: "extensions", title: "技能与扩展", icon: "sparkle", order: 210, page: "extensions" });
	},
});
