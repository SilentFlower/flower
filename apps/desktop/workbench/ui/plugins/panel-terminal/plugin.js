// 内置插件：右栏「终端」页签，内容由右栏模块自带的实现渲染。
// 停用时结束正在运行的终端。
window.flowerPlugins.define({
	id: "panel-terminal",
	name: "终端页签",
	order: 330,
	apply(ctx) {
		ctx.panel.add({ id: "terminal", title: "终端", icon: "terminal", order: 30, builtin: true });
	},
});
