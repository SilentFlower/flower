// 内置插件：「插件」设置页，列出全部插件并可启用、停用；安装、升级与卸载用户插件。管理插件的入口本身不能停用。
window.flowerPlugins.define({
	id: "plugins",
	name: "插件",
	basic: true,
	order: 140,
	apply(ctx) {
		const { element, toggle, button, icon, group, confirm, row: settingRow } = ctx.components;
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

		// 内置功能的图标，与设置导航、右栏页签一致；没列的用通用图标。
		const symbols = {
			usage: "chart",
			instructions: "checklist",
			memory: "archive",
			web: "globe",
			mcp: "tool",
			computer: "screen",
			permissions: "shield",
			notify: "send",
			update: "up",
			diagnostics: "document",
			shortcuts: "keyboard",
			home: "sparkle",
			skins: "settings",
			"panel-git": "git",
			"panel-terminal": "terminal",
		};

		/** 插件自带、会在本机运行的程序（MCP 命令）。@param {object} s 安装摘要 @returns {object[]} 程序 */
		const commandsOf = (s) => (s.contributes?.mcpServers ?? []).filter((server) => server.command);
		/** 确认按钮是否按危险操作显示：带界面代码、开发中的文件夹或本机程序。@param {object} s 安装摘要 @returns {boolean} 是否危险 */
		const risky = (s) => Boolean(s.code) || s.change === "develop" || commandsOf(s).length > 0;

		/** 安装确认框的说明：来源、内容与它能做什么。@param {object} s 主进程给的安装摘要 @returns {string} 多行说明 */
		function detail(s) {
			const parts = [s.code && "界面代码", s.styles && `${s.styles} 个样式表`, s.themes && `${s.themes} 款皮肤`].filter(
				Boolean,
			);
			const c = s.contributes ?? {};
			const list = (items) => items.join("、");
			const ai = [
				c.skills && `${c.skills.length} 个技能（${list(c.skills)}）`,
				c.agents && `${c.agents.length} 个子代理（${list(c.agents)}）`,
				c.mcpServers &&
					`MCP 服务 ${list(c.mcpServers.map((server) => (server.url ? `${server.name}（${server.url}）` : server.name)))}`,
			].filter(Boolean);
			const commands = commandsOf(s);
			return [
				[`${s.id} · ${s.version}`, s.publisher && `发布者：${s.publisher}`].filter(Boolean).join(" · "),
				s.description,
				s.change === "downgrade" && `当前是 ${s.current}。`,
				s.path && `文件夹：${s.path}\n文件不复制，改动后自动重新加载。`,
				parts.length && `包含：${parts.join("、")}。`,
				ai.length && `给 AI 加：${ai.join("；")}。`,
				commands.length &&
					`会在本机运行程序：${list(commands.map((server) => `${server.name}（${server.command}）`))}。程序与本应用有同样的权限，能读写本机文件、联网。`,
				c.network && `可以访问：${list(c.network)}。`,
				c.models && `模型服务商预填：${list(c.models)}（在「模型」里选它添加，添加后归你所有）。`,
				c.settings && `配置项：${list(c.settings)}（装好后在本页「配置」里填写）。`,
				// 页面代码与界面同一环境运行，经宿主能力可读写文件、执行命令（设计 3.6，写前红队要求如实写明）。
				// 开发中的文件夹之后改动会直接生效、随时可能加上界面代码，一律按带代码提示。
				s.code || s.change === "develop"
					? "未验证的插件。它能读取会话和工作区文件、修改文件、执行本机终端命令、批准操作，并可能经这些能力向外发送数据。只安装你信任的来源。"
					: commands.length
						? "未验证的插件。它自带的程序在本机运行。只安装你信任的来源。"
						: ai.length || c.network
							? "未验证的插件。它提供的技能、子代理与工具会交给 AI 使用，工具调用仍按审批规则询问。只安装你信任的来源。"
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
				intro.append(title, element("p", "", "换样子、加功能。停用后入口随之隐藏，下次启动仍保持停用，数据保留。"));
				const actions = element("div", "management-actions");
				const develop = button("加载开发中的插件…", () => void installPackage("develop"), "quiet");
				develop.id = "plugins-develop";
				const install = button("安装插件…", () => void installPackage("choose"), "primary");
				install.id = "plugins-install";
				install.prepend(icon("plus"));
				// 企业策略不允许员工装插件：没有安装与开发模式，写明原因。
				if (!ctx.plugins.allowInstall()) actions.append(element("p", "settings-row-hint", "企业策略不允许安装插件。"));
				else actions.append(develop, install);
				heading.append(intro, actions);
				// 官方插件：要另外下载文件的能力。安装包里没有这些文件，启用时才下载。
				const official = group("官方插件", element("small", "", "启用后才下载，不占安装包大小"));
				official.node.id = "plugins-official";
				official.rows.className = "plugin-cards";
				const installed = group("你安装的");
				installed.node.id = "plugins-installed";
				installed.rows.className = "plugin-cards";
				// 随安装包提供的扩展（企业版由管理员打进安装包）：不能停用或卸载，没有时整组隐藏。
				const shipped = group("随安装包提供");
				shipped.node.id = "plugins-bundled";
				shipped.rows.className = "plugin-cards";
				const builtin = group("内置功能", element("small", "", "不需要的可以关掉"));
				builtin.rows.className = "settings-panel plugin-switches";
				builtin.rows.dataset.part = "settings-panel";
				// 背后有仍在运行的能力的基础功能不能停用，合成一行说明，不占开关的位置。
				const always = element("p", "plugin-always");
				builtin.node.append(always);
				const feedback = element("p", "feedback");
				feedback.setAttribute("role", "status");
				// 已安装的插件与操作结果排在内置列表之前：内置列表很长，装完不用往下翻就能看到。
				pane.append(heading, official.node, shipped.node, installed.node, feedback, builtin.node);

				// 展开着「配置」的插件：重画列表时沿用同一个填写区，正在输入的内容不丢。
				let configuring;
				// 多次退出被停止的插件程序：插件 id → 服务名；MCP 状态变化（mcpRevision）时重新读取。
				let stopped = new Map();
				let programsRevision;
				async function loadPrograms() {
					let items;
					try {
						items = await ctx.plugins.programs();
					} catch (error) {
						// 读不到时保留上次的状态，不当成都正常。
						console.warn("插件程序状态读取失败", error);
						return;
					}
					const next = new Map();
					for (const item of items)
						if (item.state === "stopped") next.set(item.id, [...(next.get(item.id) ?? []), item.source]);
					const changed = JSON.stringify([...next]) !== JSON.stringify([...stopped]);
					stopped = next;
					if (changed) render();
				}

				function say(text, tone) {
					feedback.textContent = text;
					if (tone) feedback.dataset.tone = tone;
					else delete feedback.dataset.tone;
				}

				/** 启停开关：没切换成功（离开确认被取消、启用后加载失败）时回到原状态并说明。@param {object} plugin 插件 @returns {HTMLButtonElement} 开关 */
				function enableSwitch(plugin) {
					const swap = toggle(`启用「${plugin.name}」`, plugin.enabled);
					swap.disabled = plugin.basic || plugin.locked || Boolean(plugin.loading);
					swap.addEventListener("change", async () => {
						const wanted = swap.getAttribute("aria-checked") === "true";
						// 有的功能启用就等于同意它读取内容：先说明，取消则回到原状态。
						if (wanted && plugin.consent && !(await confirm(`启用「${plugin.name}」？`, plugin.consent, "启用"))) {
							swap.setAttribute("aria-checked", "false");
							return;
						}
						swap.disabled = true;
						const done = await ctx.plugins.setEnabled(plugin.id, wanted);
						if (!done) {
							swap.setAttribute("aria-checked", String(!wanted));
							swap.disabled = false;
							say(wanted ? `「${plugin.name}」加载失败，没有启用。` : `「${plugin.name}」仍在使用中，没有停用。`);
						}
						// 官方插件启用后还要下载，能不能用以卡片上的状态为准，不另说「已启用」。
						else say(plugin.official ? "" : `已${wanted ? "启用" : "停用"}「${plugin.name}」。`);
					});
					return swap;
				}

				/** 内置功能的一格：图标、名称与开关，停用、出错时在名称下写明。@param {object} plugin 内置插件 @returns {HTMLElement} 一格 */
				function cell(plugin) {
					const node = element("div", "plugin-switch");
					node.dataset.plugin = plugin.id;
					const label = element("div");
					label.append(element("span", "settings-row-name", plugin.name));
					const note = plugin.error
						? `加载失败：${plugin.error}`
						: plugin.locked
							? "企业策略停用，不能启用。"
							: plugin.enabled
								? ""
								: "已停用。";
					if (note) label.append(element("span", "settings-row-hint", note));
					if (plugin.error) label.lastElementChild.dataset.tone = "danger";
					node.append(icon(symbols[plugin.id] ?? "grip"), label, enableSwitch(plugin));
					return node;
				}

				/** 下载大小的显示文字。@param {number} bytes 字节数 @returns {string} 如「110 MB」 */
				const megabytes = (bytes) => `${Math.max(1, Math.round(bytes / 1024 / 1024))} MB`;

				/**
				 * 官方插件的卡片：说明、下载进度、重试与删除文件。只建一次，之后原地更新：下载中每秒都有新进度，重建会丢掉焦点。
				 * @param {object} plugin 官方插件 @returns {{node: HTMLElement, show: (plugin: object, state?: object) => void}} 卡片与更新函数
				 */
				function officialCard(plugin) {
					const node = element("div", "settings-panel plugin-card");
					node.dataset.part = "settings-panel";
					node.dataset.plugin = plugin.id;
					const head = element("div", "plugin-card-head");
					const mark = element("span", "settings-tile");
					mark.append(icon(plugin.official.icon));
					const label = element("div");
					const hint = element("span", "settings-row-hint");
					label.append(element("span", "settings-row-name", plugin.name), hint);
					const swap = enableSwitch(plugin);
					head.append(mark, label, swap);
					const bar = element("progress", "plugin-card-progress");
					bar.max = 100;
					bar.setAttribute("aria-label", `「${plugin.name}」下载进度`);
					/** 操作按钮：执行期间不能再点，出错时说明原因。 */
					const act = (text, run, done) => {
						const control = button(
							text,
							async () => {
								control.disabled = true;
								try {
									const result = await run();
									const text = typeof done === "function" ? done(result) : done;
									if (text) say(text);
								} catch (error) {
									say(message(error), "danger");
								} finally {
									control.disabled = false;
								}
							},
							"quiet",
						);
						return control;
					};
					const retry = act("重新下载", () => ctx.host.retryOfficialPlugin(plugin.id));
					const remove = act(
						"删除已下载的文件",
						() => ctx.host.removeOfficialPlugin(plugin.id),
						`已删除「${plugin.name}」下载的文件。`,
					);
					let skillVersion;
					const check = act(
						"检查技能更新",
						async () => {
							const before = skillVersion;
							const { version, error } = await ctx.host.checkOfficialSkills();
							if (error) throw new Error(error);
							return version === before ? undefined : version;
						},
						(version) => (version ? `技能已换成 ${version}，之后的新对话会用它。` : "技能已是最新。"),
					);
					const actions = element("div", "plugin-card-actions");
					actions.append(retry, remove, check);
					const foot = element("div", "plugin-card-foot");
					foot.append(actions);
					node.append(head, element("p", "plugin-card-note", plugin.official.description), bar, foot);
					return {
						node,
						show(
							{ enabled, locked },
							{ status = "absent", size = 0, received = 0, disk = 0, versions = {}, skills, error } = {},
						) {
							skillVersion = skills?.version;
							const busy = status === "downloading" || status === "installing";
							const kept = !enabled && (disk > 0 || received > 0);
							hint.textContent = locked
								? "企业策略停用，不能启用。"
								: status === "failed"
									? `没有下载好：${error}`
									: status === "downloading"
										? `正在下载 ${megabytes(received)} / ${megabytes(size)}`
										: status === "installing"
											? "正在安装…"
											: enabled
												? [
														"已启用",
														...Object.entries(versions).map(
															([id, version]) => `${plugin.official.components?.[id] ?? id} ${version}`,
														),
														...(skills ? [`技能 ${skills.version}`] : []),
													].join(" · ")
												: status === "ready"
													? `已停用，下载的文件占用 ${megabytes(disk)}。`
													: `未启用，启用后下载约 ${megabytes(size - received)}。`;
							if (status === "failed") hint.dataset.tone = "danger";
							else delete hint.dataset.tone;
							node.toggleAttribute("data-off", !enabled);
							if (status === "ready" && enabled) mark.dataset.tone = "accent";
							else delete mark.dataset.tone;
							swap.setAttribute("aria-checked", String(enabled));
							swap.disabled = Boolean(locked);
							bar.hidden = !busy;
							bar.value = size ? (received / size) * 100 : 0;
							retry.hidden = status !== "failed";
							remove.hidden = !kept;
							check.hidden = !enabled || !skills?.online;
							foot.hidden = retry.hidden && remove.hidden && check.hidden;
						},
					};
				}

				const officialCards = new Map();
				/** 更新官方插件一组；这台电脑没有可用的就整组不显示。@param {object[]} all 全部插件 @returns {void} */
				function renderOfficial(all) {
					const rows = all.filter((plugin) => plugin.official);
					// 页面在收到第一份工作台状态之前就会画一次。
					const states = ctx.state()?.officialPlugins ?? {};
					for (const plugin of rows) {
						if (!officialCards.has(plugin.id)) {
							const card = officialCard(plugin);
							officialCards.set(plugin.id, card);
							official.rows.append(card.node);
						}
						officialCards.get(plugin.id).show(plugin, states[plugin.id]);
					}
					for (const [id, { node }] of officialCards)
						if (!rows.some((plugin) => plugin.id === id)) {
							node.remove();
							officialCards.delete(id);
						}
					official.node.hidden = !rows.length;
				}

				/** 外部插件的卡片：名称、版本与状态，说明，提供什么，以及配置、卸载等操作。@param {object} plugin 外部插件 @returns {HTMLElement} 卡片 */
				function card(plugin) {
					const { version, dev, bundled, description, kinds } = plugin.external;
					const node = element("div", "settings-panel plugin-card");
					node.dataset.part = "settings-panel";
					node.dataset.plugin = plugin.id;
					node.toggleAttribute("data-off", !plugin.enabled);
					const head = element("div", "plugin-card-head");
					const mark = element("span", "settings-tile");
					if (plugin.enabled && !plugin.error) mark.dataset.tone = "accent";
					// 有自己设置页的与侧栏用同一个图标，几张卡片一眼分得开；没有的按提供什么给。
					const own = ctx.plugins.icon(plugin.id);
					const kind = kinds.includes("皮肤") ? "sparkle" : kinds.includes("AI 工具") ? "tool" : bundled ? "shield" : "grip";
					mark.append(icon(own ?? kind));
					const label = element("div");
					const name = element("span", "settings-row-name", `${plugin.name} `);
					name.append(element("small", "", version));
					const state = plugin.loading ? "加载中…" : plugin.enabled ? "已启用。" : "已停用。";
					const hint = plugin.error
						? `${dev ? "开发中 · " : ""}加载失败：${plugin.error}`
						: bundled
							? "随安装包提供，不能停用或卸载。"
							: `${dev ? "开发中" : "未验证"} · ${state}`;
					const halted = plugin.enabled && stopped.get(plugin.id);
					const note = element(
						"span",
						"settings-row-hint",
						halted ? `插件程序多次退出，已停止：${halted.join("、")}。` : hint,
					);
					if (plugin.error || halted) note.dataset.tone = "danger";
					label.append(name, note);
					head.append(mark, label, enableSwitch(plugin));
					node.append(head);
					if (description) {
						const about = element("p", "plugin-card-note", description);
						// 卡片里最多显示两行，悬停看全文。
						about.title = description;
						node.append(about);
					}
					const foot = element("div", "plugin-card-foot");
					const tags = element("div", "settings-tags");
					tags.append(...kinds.map((kind) => element("span", "settings-tag", kind)));
					const control = element("div", "plugin-card-actions");
					if (halted) {
						const restart = button(
							"重新启动",
							async () => {
								restart.disabled = true;
								try {
									await ctx.plugins.restart(plugin.id);
									say(`正在重新启动「${plugin.name}」的插件程序。`);
								} catch (error) {
									say(`「${plugin.name}」的插件程序没有重新启动：${message(error)}`, "danger");
								}
								await loadPrograms();
							},
							"quiet",
						);
						restart.dataset.pluginRestart = plugin.id;
						control.append(restart);
					}
					// 配置项只对启用中的插件可填（主进程只认生效的插件），停用期间保留已填的值；随安装包提供的也可以有。
					if (plugin.enabled && ctx.plugins.settings(plugin.id).length) {
						const open = configuring?.id === plugin.id;
						const setup = button(
							open ? "收起配置" : "配置",
							() => {
								configuring = open ? undefined : { id: plugin.id, node: configPanel(plugin) };
								render();
							},
							"quiet",
						);
						setup.dataset.pluginConfigure = plugin.id;
						setup.setAttribute("aria-expanded", String(open));
						control.append(setup);
					}
					if (dev) {
						const tools = button("打开开发者工具", () => void ctx.plugins.devtools(), "quiet");
						tools.dataset.pluginDevtools = plugin.id;
						control.append(tools);
					}
					if (!bundled) {
						// 开发中的插件只移除记录，文件夹不动；已安装的连文件一起删。
						const verb = dev ? "移除" : "卸载";
						const remove = button(
							verb,
							async () => {
								const sure = await confirm(
									`${verb}「${plugin.name}」？`,
									dev ? "只移除，不删除插件文件夹；它保存的本机数据会被删除。" : "插件文件和它保存的本机数据会被删除。",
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
					foot.append(tags, control);
					if (kinds.length || control.childElementCount) node.append(foot);
					return node;
				}

				/**
				 * 插件配置项的填写区：按清单类型给输入框、密钥框、开关或单选，每项改完即存；密钥只显示是否已填，不回显原文。
				 * @param {object} plugin 插件 @returns {HTMLElement} 填写区
				 */
				function configPanel(plugin) {
					const panel = element("div", "settings-panel plugin-config");
					panel.dataset.pluginConfig = plugin.id;
					/** 保存一项，成功时返回最新的值。@param {object} setting 配置项 @param {string | boolean} value 新值 @returns {Promise<object | undefined>} 值 */
					const save = async (setting, value) => {
						try {
							const values = await ctx.plugins.setConfig(plugin.id, setting.key, value);
							say(`已保存「${plugin.name}」的「${setting.label}」。`);
							return values;
						} catch (error) {
							say(`「${setting.label}」没有保存：${message(error)}`, "danger");
							return undefined;
						}
					};
					/** 一个配置项的设置行。@param {object} setting 配置项 @param {string | boolean} value 当前值 @returns {HTMLElement} 设置行 */
					function field(setting, value) {
						const hint = setting.description ?? "";
						if (setting.type === "toggle") {
							const swap = toggle(setting.label, value === true);
							swap.addEventListener("change", async () => {
								const wanted = swap.getAttribute("aria-checked") === "true";
								swap.disabled = true;
								if (!(await save(setting, wanted))) swap.setAttribute("aria-checked", String(!wanted));
								swap.disabled = false;
							});
							return settingRow(setting.label, hint, swap);
						}
						if (setting.type === "select") {
							const choices = element("div", "settings-segmented");
							choices.setAttribute("role", "radiogroup");
							choices.setAttribute("aria-label", setting.label);
							let current = value;
							for (const option of setting.options) {
								const label = element("label");
								const input = element("input");
								input.type = "radio";
								input.name = `plugin-config-${plugin.id}-${setting.key}`;
								input.value = option;
								input.checked = option === current;
								input.addEventListener("change", async () => {
									if (await save(setting, option)) current = option;
									else for (const item of choices.querySelectorAll("input")) item.checked = item.value === current;
								});
								label.append(input, element("span", "", option));
								choices.append(label);
							}
							return settingRow(setting.label, hint, choices);
						}
						const secret = setting.type === "secret";
						const box = element("div", "settings-field plugin-config-field");
						const input = element("input");
						input.type = secret ? "password" : "text";
						input.maxLength = 4000;
						input.autocomplete = "off";
						input.setAttribute("aria-label", setting.label);
						let clear;
						const mark = (filled) => {
							input.placeholder = filled ? "已填写，输入新值可替换" : "未填写";
							if (clear) clear.hidden = !filled;
						};
						if (secret) {
							clear = button(
								"清除",
								async () => {
									const values = await save(setting, "");
									if (values) mark(values[setting.key]);
								},
								"quiet",
							);
						} else input.value = value || "";
						if (secret) mark(value);
						input.addEventListener("change", async () => {
							const values = await save(setting, input.value);
							if (secret && values) {
								input.value = "";
								mark(values[setting.key]);
							}
						});
						box.append(input);
						return settingRow(setting.label, hint, box, ...(clear ? [clear] : []));
					}
					ctx.plugins.config(plugin.id).then(
						({ settings, values }) =>
							panel.replaceChildren(...settings.map((setting) => field(setting, values[setting.key]))),
						(error) => panel.replaceChildren(element("p", "settings-row-hint", `读不到配置：${message(error)}`)),
					);
					return panel;
				}

				function render() {
					const all = ctx.plugins.list();
					renderOfficial(all);
					const own = all.filter((plugin) => !plugin.external && !plugin.official);
					// 基础功能平时只在下面的一行里带过；加载失败时仍单独成格，写明原因。
					const fixed = own.filter((plugin) => plugin.basic && !plugin.error);
					builtin.rows.replaceChildren(...own.filter((plugin) => !fixed.includes(plugin)).map(cell));
					always.replaceChildren(
						"始终开启：",
						...fixed.flatMap((plugin, index) => {
							const name = element("span", "", plugin.name);
							name.dataset.plugin = plugin.id;
							return index ? ["、", name] : [name];
						}),
					);
					const bundled = all.filter((plugin) => plugin.external?.bundled).map(card);
					const external = all.filter((plugin) => plugin.external && !plugin.external.bundled).map(card);
					// 安全启动时外部插件没有加载，列表里没有它们，给出原因与恢复入口。
					if (ctx.plugins.safe()) {
						const notice = settingRow(
							"本次没有加载外部插件",
							"上次启动加载插件时出错。确认问题插件后可重新加载。",
							button("重新加载插件", () => void ctx.plugins.recover(), "secondary"),
						);
						notice.classList.add("settings-panel", "plugin-notice");
						external.unshift(notice);
					}
					// 展开的配置跟在它的插件后面（随安装包提供的或已安装的一组）；插件已停用或卸载时收起。
					const place = (rows) => {
						const owner = rows.findIndex((node) => node.dataset.plugin === configuring.id);
						if (owner >= 0) rows.splice(owner + 1, 0, configuring.node);
						return owner >= 0;
					};
					const open = configuring && all.some((plugin) => plugin.id === configuring.id && plugin.enabled);
					if (!open || !(place(bundled) || place(external))) configuring = undefined;
					shipped.rows.replaceChildren(...bundled);
					shipped.node.hidden = !bundled.length;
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
							risky(summary),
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
				void loadPrograms();
				ctx.on("state", (state) => {
					renderOfficial(ctx.plugins.list());
					if (state?.mcpRevision === programsRevision) return;
					programsRevision = state?.mcpRevision;
					void loadPrograms();
				});
				return {};
			},
		});
	},
});
