// 内置插件：「操作电脑」。真正的能力在主进程，开关也以主进程为准（backend）：关掉后 AI 就没有这个工具，不只是收起设置页。
// 启用即同意 AI 读取打开的软件，所以默认关闭，启用前先说明。
window.flowerPlugins.define({
	id: "computer",
	name: "操作电脑",
	order: 75,
	backend: {
		state: ({ computerUse }) => computerUse,
		set: (host, enabled) => host.setComputerUse(enabled),
		consent:
			"AI 会在后台读取和操作你电脑上打开的软件，不动你的鼠标。\n它看得到所有打开的窗口，窗口内容和截图会发给模型，并留在本机的会话记录里。\n发给别人、删除、付款、安装软件前，每次都会先问你。",
	},
	apply(ctx) {
		const { element, button, heading, group, row, feedback } = ctx.components;
		const mac = ctx.host.platform === "darwin";
		let sync = () => {};
		ctx.settings.add({
			id: "computer",
			title: "操作电脑",
			icon: "screen",
			group: "main",
			order: 75,
			mount(pane) {
				const head = heading("操作电脑", "让 AI 在后台读取和操作你电脑上打开的软件，直接在对话里说要做什么就行。");
				const title = head.querySelector("h2");
				title.id = "computer-title";
				title.tabIndex = -1;
				pane.setAttribute("aria-labelledby", title.id);

				const status = feedback();
				const missing = element("span");
				const grant = button(
					"去授权",
					async () => {
						try {
							await ctx.host.grantComputerUse();
							status.show("");
						} catch (error) {
							status.show(String(error?.message ?? error), "error");
						}
					},
					"primary",
				);
				grant.id = "computer-grant";
				const access = group("Mac 系统授权");
				access.node.id = "computer-access";
				access.rows.append(
					row(
						missing,
						"在打开的那一页里允许本应用，屏幕录制要重启应用才生效。更新后又提示没授权时，先删掉旧的那条再允许。",
						grant,
					),
				);

				const use = group("使用");
				use.rows.append(
					row(
						"能看到什么",
						`所有打开的窗口。窗口内容和截图会发给模型，并留在本机的会话记录里。${mac ? "第一次截图时 Mac 会再问一次，选「允许」。" : ""}`,
					),
					row("每次都先问你", "发给别人、删除、付款、安装软件或改系统设置。其他点击和填写不再询问。"),
					row("立即停止", "AI 操作时在任何软件里都能按。", element("kbd", "", mac ? "Control+Option+Esc" : "Ctrl+Alt+Esc")),
					row(
						"不让它碰的软件",
						"在权限规则里添加拒绝规则，类别选「操作软件」。",
						button("管理规则", () => void ctx.actions.openSettings("permissions"), "secondary"),
					),
					row(
						"关掉这个功能",
						"在「插件」页的内置功能里关闭，这一页也会收起。",
						button("打开插件页", () => void ctx.actions.openSettings("plugins"), "secondary"),
					),
				);
				const body = element("div", "settings-scroll");
				body.append(access.node, status.node, use.node);
				pane.append(head, body);

				sync = (state) => {
					const names = state?.computerUse?.missing ?? [];
					access.node.hidden = names.length === 0;
					missing.textContent = `还差：${names.join("、")}`;
				};
				sync(ctx.state());
				return {};
			},
		});
		ctx.on("state", (state) => sync(state));
	},
});
