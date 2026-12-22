// 内置插件：右栏「任务」页签，内容由右栏模块自带的实现渲染。
// 后台任务仍在运行，故为基础插件。
window.flowerPlugins.define({
	id: "panel-tasks",
	name: "任务页签",
	basic: true,
	order: 350,
	apply(ctx) {
		ctx.panel.add({ id: "tasks", title: "任务", icon: "checklist", order: 50, builtin: true });
	},
});
