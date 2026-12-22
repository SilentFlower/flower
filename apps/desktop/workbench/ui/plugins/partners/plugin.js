// 内置插件：「伙伴」整页，把页面里已有的静态结构登记进来。
// 伙伴仍可被委派与开对话，故为基础插件。
window.flowerPlugins.define({
	id: "partners",
	name: "伙伴",
	basic: true,
	order: 220,
	apply(ctx) {
		ctx.pages.add({
			id: "partners",
			title: "伙伴",
			mount: () => ({ element: document.getElementById("partner-settings") }),
		});
	},
});
