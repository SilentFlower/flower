// 内置插件：右栏「侧边追问」页签，内容由右栏模块自带的实现渲染。
// 侧边追问仍可从消息里发起，故为基础插件。
window.flowerPlugins.define({
	id: "panel-side",
	name: "侧边追问页签",
	basic: true,
	order: 360,
	apply(ctx) {
		ctx.panel.add({ id: "side", title: "侧边追问", icon: "side-chat", order: 60, builtin: true });
	},
});
