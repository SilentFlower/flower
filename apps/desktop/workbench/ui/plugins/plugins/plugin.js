// 内置插件：「插件」设置页，列出全部插件并可启用、停用。管理插件的入口本身不能停用。
window.flowerPlugins.define({
	id: "plugins",
	name: "插件",
	basic: true,
	order: 140,
	apply(ctx) {
		const { element, toggle } = ctx.components;
		ctx.settings.add({
			id: "plugins",
			title: "插件",
			icon: "grip",
			group: "system",
			order: 140,
			mount(pane) {
				pane.setAttribute("aria-labelledby", "plugins-title");
				const heading = element("header", "management-heading");
				const intro = element("div");
				const title = element("h2", "", "插件");
				title.id = "plugins-title";
				title.tabIndex = -1;
				intro.append(
					title,
					element("p", "", "停用后入口与页面不再显示，下次启动仍保持停用。基础功能背后有仍在运行的能力，不能停用。"),
				);
				heading.append(intro);
				const rows = element("div", "settings-rows");
				const group = element("section", "settings-group");
				group.dataset.part = "settings-group";
				group.append(rows);
				const feedback = element("p", "feedback");
				feedback.setAttribute("role", "status");
				pane.append(heading, group, feedback);

				function render() {
					rows.replaceChildren(
						...ctx.plugins.list().map((plugin) => {
							const row = element("div", "settings-row");
							row.dataset.part = "settings-row";
							row.dataset.plugin = plugin.id;
							const label = element("div", "settings-row-label");
							const name = element("span", "settings-row-name", plugin.name);
							const hint = plugin.error
								? `加载失败：${plugin.error}`
								: plugin.basic
									? "基础功能，不能停用。"
									: plugin.enabled
										? "已启用。"
										: "已停用。";
							const note = element("span", "settings-row-hint", hint);
							if (plugin.error) note.dataset.tone = "danger";
							label.append(name, note);
							const control = element("div", "settings-row-control");
							const swap = toggle(`启用「${plugin.name}」`, plugin.enabled);
							swap.disabled = plugin.basic;
							swap.addEventListener("change", async () => {
								const wanted = swap.getAttribute("aria-checked") === "true";
								swap.disabled = true;
								const done = await ctx.plugins.setEnabled(plugin.id, wanted);
								// 没切换成功时开关回到原状态：停用被取消（页面有未保存的修改），或启用后加载失败。
								if (!done) {
									swap.setAttribute("aria-checked", String(!wanted));
									swap.disabled = false;
									feedback.textContent = wanted
										? `「${plugin.name}」加载失败，没有启用。`
										: `「${plugin.name}」仍在使用中，没有停用。`;
								} else feedback.textContent = `已${wanted ? "启用" : "停用"}「${plugin.name}」。`;
							});
							control.append(swap);
							row.append(label, control);
							return row;
						}),
					);
				}
				render();
				ctx.on("plugins", render);
				return {};
			},
		});
	},
});
