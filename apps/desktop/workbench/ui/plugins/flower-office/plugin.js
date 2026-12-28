// 官方插件：「Office 文档」。能力与下载都在主进程，开关也以主进程为准（backend）；「插件」页的「官方插件」一组显示说明、下载进度与操作。
// 打开开关就开始下载，要下多少已写在卡片上，不另外确认。
window.flowerPlugins.define({
	id: "flower-office",
	name: "Office 文档",
	order: 76,
	backend: {
		state: ({ officialPlugins }) => officialPlugins?.["flower-office"],
		set: (host, enabled) => host.setOfficialPlugin("flower-office", enabled),
		official: {
			icon: "document",
			description: "让 AI 看到 PPT 的画面，并制作和修改 PPT。读取文档里的文字不需要它。",
			// 组件 id → 卡片上的叫法，和版本号一起显示，用户报问题时说得清用的是哪一版。
			components: { "office-view": "转图片", python: "Python" },
		},
	},
	apply() {},
});
