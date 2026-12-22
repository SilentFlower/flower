// 内置插件：右栏「文件」页签，内容由右栏模块自带的实现渲染。
// 默认页签，故为基础插件。
window.flowerPlugins.define({
	id: "panel-files",
	name: "文件页签",
	basic: true,
	order: 310,
	apply(ctx) {
		ctx.panel.add({ id: "files", title: "文件", icon: "folder", order: 10, builtin: true });
	},
});
