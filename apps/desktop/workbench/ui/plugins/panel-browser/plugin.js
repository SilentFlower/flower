// 内置插件：右栏「浏览器」页签，内容由右栏模块自带的实现渲染。
// Agent 仍会操作网页，停用界面会让它在看不见处继续工作，故为基础插件。
window.flowerPlugins.define({
	id: "panel-browser",
	name: "浏览器页签",
	basic: true,
	order: 340,
	apply(ctx) {
		ctx.panel.add({ id: "browser", title: "浏览器", icon: "globe", order: 40, builtin: true });
	},
});
