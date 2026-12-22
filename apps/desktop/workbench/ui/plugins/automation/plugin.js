// 内置插件：「自动化」整页与侧栏入口，把页面里已有的静态结构登记进来。
// 后台仍按计划运行，停用界面会让它在看不见处继续工作，故为基础插件。
window.flowerPlugins.define({
	id: "automation",
	name: "自动化",
	basic: true,
	order: 200,
	apply(ctx) {
		ctx.pages.add({
			id: "automation",
			title: "自动化",
			mount: () => ({ element: document.getElementById("automation-settings") }),
		});
		ctx.sidebar.add({ id: "automation", title: "自动化", icon: "clock", order: 200, page: "automation" });
	},
});
