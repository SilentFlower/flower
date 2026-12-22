// 内置插件：「插件」设置页，列出全部插件并可启用、停用；安装、升级与卸载用户插件。管理插件的入口本身不能停用。
window.flowerPlugins.define({
	id: "plugins",
	name: "插件",
	basic: true,
	order: 140,
	apply(ctx) {
		const { element, toggle, button, icon, confirm } = ctx.components;
		const message = (error) =>
			String(error?.message ?? error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
		const titles = {
			install: (s) => `安装插件「${s.name}」？`,
			upgrade: (s) => `把「${s.name}」从 ${s.current} 升级到 ${s.version}？`,
			downgrade: (s) => `把「${s.name}」换成较旧的 ${s.version}？`,
			reinstall: (s) => `重新安装「${s.name}」${s.version}？`,
		};
		const applies = { install: "安装", upgrade: "升级", downgrade: "换成旧版本", reinstall: "重新安装" };

		/** 安装确认框的说明：来源、内容与它能做什么。@param {object} s 主进程给的安装摘要 @returns {string} 多行说明 */
		function detail(s) {
			const parts = [s.code && "界面代码", s.styles && `${s.styles} 个样式表`, s.themes && `${s.themes} 款皮肤`].filter(
				Boolean,
			);
			return [
				[`${s.id} · ${s.version}`, s.publisher && `发布者：${s.publisher}`].filter(Boolean).join(" · "),
				s.description,
				s.change === "downgrade" && `当前是 ${s.current}。`,
				`包含：${parts.join("、")}。`,
				// 页面代码与界面同一环境运行，经宿主能力可读写文件、执行命令（设计 3.6，写前红队要求如实写明）。
				s.code
					? "未验证的插件。它能读取会话和工作区文件、修改文件、执行本机终端命令、批准操作，并可能经这些能力向外发送数据。只安装你信任的来源。"
					: "未验证的插件。它会改变界面外观，可能遮挡或改变按钮与提示。",
			]
				.filter(Boolean)
				.join("\n\n");
		}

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
				const actions = element("div", "management-actions");
				const install = button("安装插件…", () => void installPackage(), "primary");
				install.id = "plugins-install";
				install.prepend(icon("plus"));
				actions.append(install);
				heading.append(intro, actions);
				const group = (label) => {
					const section = element("section", "settings-group");
					section.dataset.part = "settings-group";
					const head = element("div", "settings-group-head");
					head.append(element("h3", "", label));
					const rows = element("div", "settings-rows");
					section.append(head, rows);
					return { section, head, rows };
				};
				const builtin = group("内置");
				const installed = group("已安装");
				installed.section.id = "plugins-installed";
				const feedback = element("p", "feedback");
				feedback.setAttribute("role", "status");
				// 已安装的插件与操作结果排在内置列表之前：内置列表很长，装完不用往下翻就能看到。
				pane.append(heading, installed.section, feedback, builtin.section);

				function say(text, tone) {
					feedback.textContent = text;
					if (tone) feedback.dataset.tone = tone;
					else delete feedback.dataset.tone;
				}

				function row(plugin) {
					const node = element("div", "settings-row");
					node.dataset.part = "settings-row";
					node.dataset.plugin = plugin.id;
					const label = element("div", "settings-row-label");
					const name = element(
						"span",
						"settings-row-name",
						plugin.external ? `${plugin.name} ${plugin.external.version}` : plugin.name,
					);
					const state = plugin.loading ? "加载中…" : plugin.enabled ? "已启用。" : "已停用。";
					const hint = plugin.error
						? `加载失败：${plugin.error}`
						: plugin.basic
							? "基础功能，不能停用。"
							: plugin.external
								? `未验证 · ${state}`
								: state;
					const note = element("span", "settings-row-hint", hint);
					if (plugin.error) note.dataset.tone = "danger";
					label.append(name, note);
					const control = element("div", "settings-row-control");
					const swap = toggle(`启用「${plugin.name}」`, plugin.enabled);
					swap.disabled = plugin.basic || Boolean(plugin.loading);
					swap.addEventListener("change", async () => {
						const wanted = swap.getAttribute("aria-checked") === "true";
						swap.disabled = true;
						const done = await ctx.plugins.setEnabled(plugin.id, wanted);
						// 没切换成功时开关回到原状态：停用被取消（页面有未保存的修改），或启用后加载失败。
						if (!done) {
							swap.setAttribute("aria-checked", String(!wanted));
							swap.disabled = false;
							say(wanted ? `「${plugin.name}」加载失败，没有启用。` : `「${plugin.name}」仍在使用中，没有停用。`);
						} else say(`已${wanted ? "启用" : "停用"}「${plugin.name}」。`);
					});
					control.append(swap);
					if (plugin.external) {
						const remove = button(
							"卸载",
							async () => {
								const sure = await confirm(`卸载「${plugin.name}」？`, "插件文件和它保存的本机数据会被删除。", "卸载", true);
								if (!sure) return;
								remove.disabled = true;
								const result = await ctx.plugins.uninstall(plugin.id);
								remove.disabled = false;
								if (result.ok) say(`已卸载「${plugin.name}」。`);
								else if (result.error) say(`「${plugin.name}」没有卸载：${result.error}`, "danger");
								else say(`「${plugin.name}」仍在使用中，没有卸载。`);
							},
							"quiet",
						);
						remove.dataset.pluginUninstall = plugin.id;
						control.append(remove);
					}
					node.append(label, control);
					return node;
				}

				function render() {
					const all = ctx.plugins.list();
					builtin.rows.replaceChildren(...all.filter((plugin) => !plugin.external).map(row));
					const external = all.filter((plugin) => plugin.external).map(row);
					// 安全启动时外部插件没有加载，列表里没有它们，给出原因与恢复入口。
					if (ctx.plugins.safe()) {
						const notice = element("div", "settings-row");
						notice.dataset.part = "settings-row";
						const label = element("div", "settings-row-label");
						label.append(
							element("span", "settings-row-name", "本次没有加载外部插件"),
							element("span", "settings-row-hint", "上次启动加载插件时出错。确认问题插件后可重新加载。"),
						);
						const control = element("div", "settings-row-control");
						control.append(button("重新加载插件", () => void ctx.plugins.recover(), "quiet"));
						notice.append(label, control);
						external.unshift(notice);
					}
					installed.rows.replaceChildren(...external);
					installed.section.hidden = !external.length;
				}

				/** 选包 → 确认 → 安装；确认框写明来源、内容与插件能做什么。 */
				async function installPackage() {
					install.disabled = true;
					say("");
					try {
						const summary = await ctx.plugins.choose();
						if (!summary) return;
						const sure = await confirm(
							titles[summary.change](summary),
							detail(summary),
							applies[summary.change],
							summary.code,
						);
						if (!sure) {
							await ctx.plugins.discard(summary);
							return;
						}
						const result = await ctx.plugins.install(summary);
						const done = `已安装「${summary.name}」${summary.version}`;
						if (result.ok && result.warning) say(`${done}，但${result.warning}。`, "danger");
						else if (result.ok) say(result.enabled === false ? `${done}，插件处于停用状态。` : `${done}。`);
						else if (result.cancelled) say(`「${summary.name}」仍在使用中，没有替换。`);
						// 只有旧版本确实恢复了才说「已保留」。
						else if (result.kept)
							say(`「${summary.name}」${summary.version} 加载失败，已保留 ${result.kept}：${result.error}`, "danger");
						else say(`「${summary.name}」${summary.version} 没有安装：${result.error}`, "danger");
					} catch (error) {
						say(`没有安装：${message(error)}`, "danger");
					} finally {
						install.disabled = false;
					}
				}
				render();
				ctx.on("plugins", render);
				return {};
			},
		});
	},
});
