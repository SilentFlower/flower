// 内置插件：右栏「Git」页签，内容由右栏模块自带的实现渲染。
window.flowerPlugins.define({
	id: "panel-git",
	name: "Git页签",
	order: 320,
	apply(ctx) {
		ctx.panel.add({ id: "git", title: "Git", icon: "git", order: 20, builtin: true });
	},
});
