// 内置插件：「插件」设置页，列出全部插件并可启用、停用；安装、升级与卸载用户插件。管理插件的入口本身不能停用。
window.flowerPlugins.define({
	id: "plugins",
	name: "插件",
	basic: true,
	order: 140,
	apply(ctx) {
		const { element, toggle, button, icon, group, confirm } = ctx.components;
		const message = (error) =>
			String(error?.message ?? error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
		const titles = {
			install: (s) => `安装插件「${s.name}」？`,
			upgrade: (s) => `把「${s.name}」从 ${s.current} 升级到 ${s.version}？`,
			downgrade: (s) => `把「${s.name}」换成较旧的 ${s.version}？`,
			reinstall: (s) => `重新安装「${s.name}」${s.version}？`,
			develop: (s) => `加载开发中的插件「${s.name}」？`,
		};
		const applies = { install: "安装", upgrade: "升级", downgrade: "换成旧版本", reinstall: "重新安装", develop: "加载" };

		/** 安装确认框的说明：来源、内容与它能做什么。@param {object} s 主进程给的安装摘要 @returns {string} 多行说明 */
		function detail(s) {
			const parts = [s.code && "界面代码", s.styles && `${s.styles} 个样式表`, s.themes && `${s.themes} 款皮肤`].filter(
				Boolean,
			);
			return [
				[`${s.id} · ${s.version}`, s.publisher && `发布者：${s.publisher}`].filter(Boolean).join(" · "),
				s.description,
				s.change === "downgrade" && `当前是 ${s.current}。`,
				s.path && `文件夹：${s.path}\n文件不复制，改动后自动重新加载。`,
				`包含：${parts.join("、")}。`,
				// 页面代码与界面同一环境运行，经宿主能力可读写文件、执行命令（设计 3.6，写前红队要求如实写明）。
				// 开发中的文件夹之后改动会直接生效、随时可能加上界面代码，一律按带代码提示。
				s.code || s.change === "develop"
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
				const develop = button("加载开发中的插件…", () => void installPackage("develop"), "quiet");
				develop.id = "plugins-develop";
				const install = button("安装插件…", () => void installPackage("choose"), "primary");
				install.id = "plugins-install";
				install.prepend(icon("plus"));
				actions.append(develop, install);
				heading.append(intro, actions);
				const builtin = group("内置");
				const installed = group("已安装");
				installed.node.id = "plugins-installed";
				// 随安装包提供的扩展（企业版由管理员打进安装包）：不能停用或卸载，没有时整组隐藏。
				const shipped = group("随安装包提供");
				shipped.node.id = "plugins-bundled";
				const feedback = element("p", "feedback");
				feedback.setAttribute("role", "status");
				// 已安装的插件与操作结果排在内置列表之前：内置列表很长，装完不用往下翻就能看到。
				pane.append(heading, shipped.node, installed.node, feedback, builtin.node);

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
						? `${plugin.external?.dev ? "开发中 · " : ""}加载失败：${plugin.error}`
						: plugin.external?.bundled
							? "随安装包提供，不能停用或卸载。"
							: plugin.basic
								? "基础功能，不能停用。"
								: plugin.external
									? `${plugin.external.dev ? "开发中" : "未验证"} · ${state}`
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
					if (plugin.external?.dev) {
						const tools = button("打开开发者工具", () => void ctx.plugins.devtools(), "quiet");
						tools.dataset.pluginDevtools = plugin.id;
						control.append(tools);
					}
					if (plugin.external && !plugin.external.bundled) {
						// 开发中的插件只移除记录，文件夹不动；已安装的连文件一起删。
						const verb = plugin.external.dev ? "移除" : "卸载";
						const remove = button(
							verb,
							async () => {
								const sure = await confirm(
									`${verb}「${plugin.name}」？`,
									plugin.external.dev
										? "只移除，不删除插件文件夹；它保存的本机数据会被删除。"
										: "插件文件和它保存的本机数据会被删除。",
									verb,
									true,
								);
								if (!sure) return;
								remove.disabled = true;
								const result = await ctx.plugins.uninstall(plugin.id);
								remove.disabled = false;
								if (result.ok) say(`已${verb}「${plugin.name}」。`);
								else if (result.error) say(`「${plugin.name}」没有${verb}：${result.error}`, "danger");
								else say(`「${plugin.name}」仍在使用中，没有${verb}。`);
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
					const bundled = all.filter((plugin) => plugin.external?.bundled).map(row);
					shipped.rows.replaceChildren(...bundled);
					shipped.node.hidden = !bundled.length;
					const external = all.filter((plugin) => plugin.external && !plugin.external.bundled).map(row);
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
					installed.node.hidden = !external.length;
				}

				/**
				 * 选包或开发文件夹 → 确认 → 安装或加载；确认框写明来源、内容与插件能做什么。
				 * @param {"choose" | "develop"} source 插件包或开发中的文件夹
				 */
				async function installPackage(source) {
					install.disabled = true;
					develop.disabled = true;
					say("");
					try {
						const summary = await ctx.plugins[source]();
						if (!summary) return;
						const sure = await confirm(
							titles[summary.change](summary),
							detail(summary),
							applies[summary.change],
							summary.code || summary.change === "develop",
						);
						if (!sure) {
							await ctx.plugins.discard(summary);
							return;
						}
						const result = await ctx.plugins.install(summary);
						const done =
							summary.change === "develop"
								? `已加载开发中的插件「${summary.name}」${summary.version}`
								: `已安装「${summary.name}」${summary.version}`;
						if (result.ok && result.warning) say(`${done}，但${result.warning}。`, "danger");
						else if (result.ok) say(result.enabled === false ? `${done}，插件处于停用状态。` : `${done}。`);
						else if (result.cancelled) say(`「${summary.name}」仍在使用中，没有替换。`);
						// 只有旧版本确实恢复了才说「已保留」。
						else if (result.kept)
							say(`「${summary.name}」${summary.version} 加载失败，已保留 ${result.kept}：${result.error}`, "danger");
						else say(`「${summary.name}」${summary.version} 没有安装：${result.error}`, "danger");
					} catch (error) {
						say(`没有${source === "develop" ? "加载" : "安装"}：${message(error)}`, "danger");
					} finally {
						install.disabled = false;
						develop.disabled = false;
					}
				}
				render();
				ctx.on("plugins", render);
				return {};
			},
		});
	},
});
