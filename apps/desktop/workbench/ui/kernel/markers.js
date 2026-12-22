/**
 * 区域与部件标记清单（插件接口）：插件样式表经 [data-region="…"] 与 [data-part="…"] 定位界面，
 * 不依赖类名与元素层级。部件可带 data-id（哪个按钮、页签）与 data-role（消息是用户还是助手）。
 * 改名或删除属于不兼容变更。
 */
window.flowerMarkers = Object.freeze({
	regions: Object.freeze([
		"app",
		"titlebar",
		"sidebar",
		"sidebar-nav",
		"session-list",
		"main",
		"thread",
		"home",
		"composer",
		"panel",
		"panel-tabs",
		"page",
		"settings",
		"settings-nav",
		"dialog",
		"menu",
		"toast",
		"overlay",
	]),
	parts: Object.freeze([
		"composer-input",
		"composer-button",
		"send-button",
		"home-title",
		"home-suggestions",
		"home-suggestion",
		"panel-tab",
		"settings-group",
		"settings-row",
		"session-row",
		"session-title",
		"turn",
		"message",
		"message-header",
		"message-body",
		"thinking",
		"step-list",
		"toast-item",
	]),
});
