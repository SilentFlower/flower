(() => {
	/**
	 * 设置中的「MCP」与「权限规则」两页，以及会话里工作区 .mcp.json 的提示。
	 * 密钥只在 Main 中保存和解密，这里只显示名称。
	 * @param host 工作台受限接口
	 * @param actions 确认对话框与弹出菜单
	 * @returns 工作台状态同步入口
	 */
	function createToolSettings(host, { confirm, menus }) {
		const { element, button, feedback, icon, toggle } = window.flowerUI;
		const management = window.flowerManagement;
		const by = (id) => document.getElementById(id);
		const apple = host.platform === "darwin";
		const mcpPane = by("mcp-settings");
		const rulePane = by("permission-settings");
		const list = by("mcp-list");
		const form = by("mcp-form");
		const detail = by("mcp-detail");
		const importPanel = by("mcp-import-panel");
		const workspaceBlock = by("mcp-workspace");
		const pluginBlock = by("mcp-plugins");
		const notice = by("workspace-mcp-notice");
		let state;
		let servers = [];
		let editing;
		let detailId;
		let renderedRevision;
		let workspaceDigest;
		let noticeKey;
		// 从详情页进入编辑时，返回上一级回到详情。
		let editFrom;
		let formSnapshot = "";
		const signingIn = new Set();
		const detailMenu = by("mcp-detail-menu");
		detailMenu.addEventListener("keydown", menus.menuNavigation);
		const redraw = {
			workspace: window.flowerSelect.mirror(by("permission-workspace"), "工作区"),
			category: window.flowerSelect.mirror(by("permission-category"), "类别"),
		};

		const statusText = {
			idle: "未连接",
			connecting: "连接中",
			connected: "已连接",
			failed: "连接失败",
			"needs-login": "需要登录",
			disabled: "已停用",
		};
		// 徽标配色沿用管理页：已连接为启用色，失败为错误色，停用为暂停色。
		const badgeStates = { connected: "enabled", failed: "failed", disabled: "paused" };
		const sourceText = (source = "") =>
			// 早期版本的联网搜索模板添加的服务仍标注来源；新的联网搜索在设置 › 联网。
			source.startsWith("preset:")
				? "联网搜索预设"
				: source.startsWith("import:")
					? `从 ${source.slice("import:".length)} 导入`
					: "手动添加";
		const errorMessage = (error) =>
			String(error?.message ?? error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");

		function selected() {
			return state?.draft ?? state?.sessions?.find(({ id }) => id === state.selected);
		}

		function badge(label, stateName) {
			const node = element("span", "management-badge", label);
			if (stateName) node.dataset.state = stateName;
			return node;
		}

		/** 与 Main 的命令分词一致：空白切分，引号内不切分。 */
		function tokens(text) {
			const result = [];
			let current = "";
			let quote = "";
			let started = false;
			for (const character of text) {
				if (quote) {
					if (character === quote) quote = "";
					else current += character;
				} else if (character === '"' || character === "'") {
					quote = character;
					started = true;
				} else if (/\s/.test(character)) {
					if (started) result.push(current);
					current = "";
					started = false;
				} else {
					current += character;
					started = true;
				}
			}
			if (started) result.push(current);
			return result;
		}

		function pairs(text, separator) {
			const result = {};
			for (const line of text.split(/\r?\n/)) {
				if (!line.trim()) continue;
				const index = line.indexOf(separator);
				if (index <= 0)
					throw new Error(`无法识别「${line.trim()}」，请按 ${separator === "=" ? "KEY=VALUE" : "名称: 值"} 填写。`);
				result[line.slice(0, index).trim()] = line.slice(index + 1).trim();
			}
			return result;
		}

		// ---------- MCP ----------

		function serverSummary(server) {
			return server.transport === "http" ? server.url : [server.command, ...(server.args ?? [])].join(" ");
		}

		function showOnly(panel) {
			for (const node of [form, detail, importPanel]) node.hidden = node !== panel;
			list.hidden = Boolean(panel);
			by("mcp-tool-count").hidden = Boolean(panel) || by("mcp-tool-count").textContent === "";
			workspaceBlock.classList.toggle("is-subpage", Boolean(panel));
			pluginBlock.classList.toggle("is-subpage", Boolean(panel));
			if (!panel) setHeading([]);
		}

		/**
		 * 页头随子页切换：列表页为标题、说明与主操作；子页为面包屑，标题写当前位置（C2、C3）。
		 * @param {{text: string, go?: () => void}[]} trail 「MCP」之后的各级
		 * @param {string} heading 子页标题
		 * @returns {void}
		 */
		function setHeading(trail, heading = "MCP") {
			const sub = trail.length > 0;
			by("mcp-title").textContent = heading;
			by("mcp-intro").hidden = sub;
			by("mcp-actions").hidden = sub;
			by("mcp-detail-actions").hidden = true;
			// 失败原因只属于详情页：换到列表、表单或导入时清空，详情页在之后重新写入。
			feedback(by("mcp-detail-error"), "");
			management.crumbs(by("mcp-crumbs"), sub ? [{ text: "MCP", go: () => backToList() }, ...trail] : []);
		}

		function backToList() {
			editing = undefined;
			editFrom = undefined;
			detailId = undefined;
			showOnly();
			by("mcp-add").focus({ preventScroll: true });
		}

		function serverBadge(server) {
			const count = server.status === "connected" ? ` · ${server.tools.length} 个工具` : "";
			return badge(`${statusText[server.status] ?? server.status}${count}`, badgeStates[server.status]);
		}

		/** 启停开关：改了立即保存，失败时恢复并提示（S5）。@param {object} server 服务 @returns {HTMLButtonElement} 开关 */
		function enableSwitch(server) {
			const control = toggle(`启用 ${server.name}`, server.enabled);
			control.addEventListener("change", async () => {
				const enabled = control.getAttribute("aria-checked") === "true";
				control.disabled = true;
				try {
					await host.toggleMcpServer(server.id, enabled);
					feedback(by("mcp-status"), `已保存，「${server.name}」已${enabled ? "启用" : "停用"}。`);
					await renderMcp();
				} catch (error) {
					control.setAttribute("aria-checked", String(!enabled));
					feedback(by("mcp-status"), errorMessage(error), "error");
				} finally {
					control.disabled = false;
				}
			});
			return control;
		}

		function drawList() {
			list.replaceChildren();
			if (!servers.length) {
				const empty = element("div", "management-empty");
				empty.dataset.part = "empty-state";
				const mark = element("span", "management-empty-mark");
				mark.dataset.part = "list-mark";
				mark.append(icon("tool"));
				empty.append(
					mark,
					element("h3", "", "还没有 MCP 服务"),
					element("p", "", "可以粘贴 mcpServers 配置、填写命令或网址，也可以从其他应用导入。"),
				);
				list.append(empty);
			}
			for (const server of servers) {
				const row = element("div", "mcp-row");
				row.dataset.mcpRow = server.id;
				const main = button("", () => openDetail(server.id), "mcp-row-main");
				main.dataset.mcpServer = server.id;
				main.setAttribute("aria-label", server.name);
				const mark = element("span", "package-mark");
				mark.dataset.part = "list-mark";
				mark.append(icon(server.transport === "http" ? "globe" : "terminal"));
				const copy = element("span", "directory-copy");
				copy.append(element("strong", "", server.name), element("span", "directory-caption", serverSummary(server)));
				main.append(mark, copy);
				row.append(main, serverBadge(server), enableSwitch(server), icon("forward"));
				list.append(row);
			}
			const total = servers.reduce((sum, server) => sum + server.tools.length, 0);
			by("mcp-tool-count").textContent =
				total > 40 ? `已启用 ${total} 个工具。工具很多时会占用更多上下文，可以停用暂时不用的服务。` : "";
			by("mcp-tool-count").hidden = total <= 40 || list.hidden;
		}

		function openDetail(id, focus = true) {
			const server = servers.find((item) => item.id === id);
			if (!server) {
				detailId = undefined;
				showOnly();
				return;
			}
			detailId = id;
			setHeading([{ text: server.name }], server.name);
			by("mcp-title").append(serverBadge(server));
			feedback(by("mcp-detail-error"), server.error ?? "", server.error ? "error" : undefined);
			const facts = [
				["来源", sourceText(server.source)],
				[server.transport === "http" ? "网址" : "命令", serverSummary(server), true],
				...(server.envKeys.length ? [["环境变量", server.envKeys.join("、"), true]] : []),
				...(server.headerKeys.length ? [["请求头", server.headerKeys.join("、"), true]] : []),
			];
			const summary = by("mcp-detail-summary");
			summary.replaceChildren(
				...facts.flatMap(([name, value, mono]) => [element("dt", "", name), element("dd", mono ? "mono" : "", value)]),
			);
			const enable = element("dd");
			enable.append(enableSwitch(server));
			summary.append(element("dt", "", "启用"), enable);
			by("mcp-detail-tools-title").textContent = `工具 ${server.tools.length}`;
			by("mcp-detail-tools").replaceChildren(
				...server.tools.map((tool) => {
					const item = element("li");
					item.append(element("strong", "", tool.name));
					if (tool.readOnly) item.append(badge("只读", "enabled"));
					if (tool.description) item.append(element("span", "directory-caption", tool.description));
					return item;
				}),
			);
			if (!server.tools.length)
				by("mcp-detail-tools").append(
					element("li", "model-help", server.enabled ? "连接后列出这个服务提供的工具。" : "服务已停用。"),
				);
			const act = (label, run, variant = "secondary") =>
				button(
					label,
					async (event) => {
						const control = event.currentTarget;
						control.disabled = true;
						try {
							await run();
							feedback(by("mcp-status"), "");
						} catch (error) {
							feedback(by("mcp-detail-error"), errorMessage(error), "error");
						} finally {
							control.disabled = false;
						}
					},
					variant,
				);
			const actions = [];
			if (signingIn.has(server.id)) {
				// 登录进行中：重绘时保留等待状态和取消入口，放弃授权后不必等到超时。
				const waiting = button("正在等待浏览器登录…", () => {}, "primary");
				waiting.disabled = true;
				actions.push(
					waiting,
					button("取消登录", () => void host.cancelMcpSignIn(server.id), "secondary"),
				);
			} else if (server.transport === "http" && server.status === "needs-login" && !server.signedIn)
				actions.push(
					act(
						"在浏览器中登录",
						async () => {
							signingIn.add(server.id);
							openDetail(server.id, false);
							feedback(by("mcp-detail-error"), "请在浏览器中完成登录，最长等待 5 分钟。");
							try {
								await host.mcpSignIn(server.id);
							} finally {
								signingIn.delete(server.id);
								await renderMcp();
							}
						},
						"primary",
					),
				);
			else if (server.enabled)
				actions.push(act(server.status === "connected" ? "重新连接" : "连接", () => host.refreshMcpServer(server.id)));
			const more = button("", () => openDetailMenu(server, more), "quiet icon-button row-more");
			more.setAttribute("aria-label", `更多操作：${server.name}`);
			more.setAttribute("aria-haspopup", "menu");
			more.append(icon("more"));
			actions.push(more);
			by("mcp-detail-actions").replaceChildren(...actions);
			showOnly(detail);
			by("mcp-detail-actions").hidden = false;
			if (focus) {
				feedback(by("mcp-status"), "");
				by("mcp-title").focus({ preventScroll: true });
			}
		}

		/** 详情页「⋯」：编辑、退出登录（已登录的 HTTP 服务），删除在末尾并用危险色（S6）。 */
		function openDetailMenu(server, trigger) {
			const entries = [
				["编辑", () => openForm(server, server.id)],
				...(server.transport === "http" && server.signedIn ? [["退出登录", () => host.mcpSignOut(server.id)]] : []),
				[
					"删除服务",
					async () => {
						if (!(await confirm(`删除「${server.name}」？`, "模型将不能再调用这个服务的工具。", "删除", true))) return;
						await host.deleteMcpServer(server.id);
						backToList();
						await renderMcp();
					},
					true,
				],
			];
			detailMenu.replaceChildren(
				...entries.map(([title, run, danger]) => {
					const item = button(
						title,
						async () => {
							detailMenu.hidePopover();
							trigger.focus();
							try {
								await run();
							} catch (error) {
								feedback(by("mcp-detail-error"), errorMessage(error), "error");
							}
						},
						danger ? "quiet danger" : "quiet",
					);
					item.setAttribute("role", "menuitem");
					return item;
				}),
			);
			menus.showMenu(detailMenu, trigger);
		}

		/** 子页返回上一级：从详情进入的编辑回到详情，其余回到列表。 */
		function goBack() {
			const from = editFrom;
			editing = undefined;
			editFrom = undefined;
			if (from && !form.hidden) openDetail(from);
			else backToList();
		}

		function formFields() {
			return JSON.stringify(
				[...form.querySelectorAll("input, textarea, select")].map((field) =>
					field.type === "checkbox" || field.type === "radio" ? field.checked : field.value,
				),
			);
		}

		function setMode(mode) {
			for (const input of by("mcp-modes").querySelectorAll("input")) input.checked = input.value === mode;
			for (const field of form.querySelectorAll("[data-mcp-mode]"))
				field.hidden = !field.dataset.mcpMode.split(" ").includes(mode) || (field.id === "mcp-keep-field" && !editing);
		}

		function openForm(server, from) {
			editing = server;
			editFrom = from;
			form.reset();
			const heading = server ? `编辑「${server.name}」` : "添加服务";
			setHeading(from ? [{ text: server.name, go: () => goBack() }, { text: heading }] : [{ text: heading }], heading);
			by("mcp-modes-field").hidden = Boolean(server);
			if (server) {
				by("mcp-name").value = server.name;
				if (server.transport === "http") by("mcp-url").value = server.url;
				else {
					by("mcp-command").value = server.command;
					by("mcp-args").value = (server.args ?? []).map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg)).join(" ");
				}
				by("mcp-keep").checked = true;
			}
			setMode(server ? server.transport : "json");
			feedback(by("mcp-form-status"), "");
			showOnly(form);
			formSnapshot = formFields();
			(server ? by("mcp-name") : by("mcp-json")).focus();
		}

		async function submitForm(event) {
			event.preventDefault();
			const mode = editing?.transport ?? by("mcp-modes").querySelector("input:checked").value;
			const status = by("mcp-form-status");
			try {
				if (mode === "json") {
					const { added, errors } = await host.addMcpJson(by("mcp-json").value);
					if (errors.length && !added.length) throw new Error(errors.join("\n"));
					feedback(
						by("mcp-status"),
						[added.length ? `已添加：${added.join("、")}` : "", ...errors].filter(Boolean).join("\n"),
					);
				} else {
					const keep = Boolean(editing) && by("mcp-keep").checked;
					const input = {
						...(editing && { id: editing.id }),
						name: by("mcp-name").value.trim(),
						transport: mode,
						enabled: editing?.enabled ?? true,
						keepSecrets: keep,
					};
					if (mode === "http") {
						input.url = by("mcp-url").value.trim();
						if (!keep) input.headers = pairs(by("mcp-headers").value, ":");
					} else {
						input.command = by("mcp-command").value.trim();
						input.args = tokens(by("mcp-args").value);
						if (!keep) input.env = pairs(by("mcp-env").value, "=");
					}
					const saved = await host.saveMcpServer(input);
					feedback(by("mcp-status"), `已保存：${saved.name}`);
				}
				formSnapshot = formFields();
				backToList();
				await renderMcp();
			} catch (error) {
				feedback(status, errorMessage(error), "error");
			}
		}

		async function openImport() {
			showOnly(importPanel);
			setHeading([{ text: "从其他应用导入" }], "从其他应用导入");
			const rows = by("mcp-import-list");
			rows.replaceChildren(element("p", "model-help", "正在读取…"));
			feedback(by("mcp-import-status"), "");
			try {
				const entries = await host.importMcpPreview();
				rows.replaceChildren();
				if (!entries.length) rows.append(element("p", "model-help", "本机没有找到其他应用的 MCP 配置。"));
				for (const entry of entries) {
					const row = element("div", "tool-settings-import-row");
					const label = element("label", "tool-settings-check");
					const box = element("input");
					box.type = "checkbox";
					box.dataset.app = entry.app;
					box.dataset.name = entry.name;
					box.disabled = Boolean(entry.error);
					// 重名的服务默认不勾选，勾选后按右侧的新名称导入，原服务保留。
					box.checked = !entry.error && !entry.exists;
					const note = entry.error ? `（无法导入：${entry.error}）` : entry.exists ? "（已有同名服务，可改名导入）" : "";
					label.append(
						box,
						`${entry.app} · ${entry.name}${entry.transport ? ` · ${entry.transport === "http" ? "远程" : "本机命令"}` : ""}${note}`,
					);
					row.append(label);
					if (entry.exists && !entry.error) {
						const rename = element("input", "tool-settings-rename");
						rename.value = `${entry.name}-${entry.app.replace(/[^A-Za-z0-9]/g, "").toLowerCase()}`.slice(0, 32);
						rename.maxLength = 32;
						rename.setAttribute("aria-label", `「${entry.name}」导入后的新名称`);
						rename.dataset.renameFor = `${entry.app}\u0000${entry.name}`;
						row.append(rename);
					}
					rows.append(row);
				}
				by("mcp-import-apply").disabled = !entries.some((entry) => !entry.error);
			} catch (error) {
				rows.replaceChildren();
				feedback(by("mcp-import-status"), errorMessage(error), "error");
			}
		}

		async function applyImport() {
			const list = by("mcp-import-list");
			const picks = [...list.querySelectorAll("input[type=checkbox]:checked")].map((box) => {
				const rename = [...list.querySelectorAll("[data-rename-for]")].find(
					(input) => input.dataset.renameFor === `${box.dataset.app}\u0000${box.dataset.name}`,
				);
				return { app: box.dataset.app, name: box.dataset.name, ...(rename && { as: rename.value.trim() }) };
			});
			try {
				const { added, errors } = await host.importMcp(picks);
				feedback(
					by("mcp-status"),
					[added.length ? `已导入：${added.join("、")}` : "没有导入任何服务。", ...errors].join("\n"),
				);
				backToList();
				await renderMcp();
			} catch (error) {
				feedback(by("mcp-import-status"), errorMessage(error), "error");
			}
		}

		async function renderWorkspace() {
			const current = selected();
			const config = current ? await host.workspaceMcp(current.id).catch(() => undefined) : undefined;
			workspaceBlock.hidden = !config?.exists;
			if (!config?.exists) return;
			workspaceDigest = config.sha256;
			by("mcp-workspace-help").textContent = config.error
				? config.error
				: config.trusted
					? `已信任「${current.workspace}」当前版本的配置，服务随会话启动。`
					: config.changed
						? "文件在信任后发生了变化。请检查下面的命令，确认后才会启动。"
						: `「${current.workspace}」带有 MCP 配置。确认信任前不会启动其中的任何命令，请先检查。`;
			by("mcp-workspace-servers").replaceChildren(
				...(config.servers ?? []).map((server) => {
					const item = element("li");
					item.append(element("strong", "", `ws-${server.name}`), element("code", "", server.error ?? server.summary));
					return item;
				}),
			);
			by("mcp-trust").hidden = config.trusted || !config.sha256 || Boolean(config.error);
		}

		/** 插件带的 MCP 服务：只读列出连接状态与工具数，没有时整块隐藏。@param {object[]} items 主进程给的插件服务 */
		function drawPluginServers(items) {
			pluginBlock.hidden = !items.length;
			const states = {
				connected: "",
				connecting: "连接中",
				failed: "连接失败",
				"needs-login": "需要登录",
				idle: "使用时连接",
			};
			by("mcp-plugins-servers").replaceChildren(
				...items.map((item) => {
					const node = element("li");
					node.dataset.mcpPlugin = item.key;
					const status =
						item.error ?? (item.state === "connected" ? `${item.tools.length} 个工具` : (states[item.state] ?? item.state));
					node.append(element("strong", "", `${item.plugin} · ${item.source}`), element("code", "", status));
					return node;
				}),
			);
		}

		async function renderMcp() {
			try {
				const data = await host.listMcpServers();
				servers = data.servers;
				drawPluginServers(data.plugins ?? []);
				renderedRevision = state?.mcpRevision;
				drawList();
				if (detailId && !detail.hidden) openDetail(detailId, false);
				await renderWorkspace();
			} catch (error) {
				feedback(by("mcp-status"), errorMessage(error), "error");
			}
		}

		by("mcp-add").onclick = () => openForm();
		by("mcp-import").onclick = () => void openImport();
		by("mcp-import-apply").onclick = () => void applyImport();
		by("mcp-import-cancel").onclick = () => backToList();
		by("mcp-form-cancel").onclick = () => {
			formSnapshot = formFields();
			goBack();
		};
		management.guard("mcp", () => !form.hidden && formFields() !== formSnapshot);
		by("mcp-modes").addEventListener("change", (event) => setMode(event.target.value));
		form.addEventListener("submit", (event) => void submitForm(event));
		by("mcp-trust").onclick = async () => {
			const current = selected();
			if (!current || !workspaceDigest) return;
			const accepted = await confirm(
				"信任此工作区的 MCP 配置？",
				"其中的命令会以你的身份在本机运行。只在确认来源可靠时信任；文件之后再改需要重新确认。",
				"信任并启用",
			);
			if (!accepted) return;
			try {
				await host.trustWorkspaceMcp(current.id, workspaceDigest);
				feedback(by("mcp-status"), "已信任，服务正在启动。");
				await renderWorkspace();
				void syncNotice(true);
			} catch (error) {
				feedback(by("mcp-status"), errorMessage(error), "error");
			}
		};
		mcpPane.addEventListener("managemententer", () => {
			editing = undefined;
			editFrom = undefined;
			detailId = undefined;
			feedback(by("mcp-status"), "");
			showOnly();
			void renderMcp();
		});
		mcpPane.addEventListener("keydown", (event) => {
			if (event.key !== "Escape" || event.isComposing || (form.hidden && detail.hidden && importPanel.hidden)) return;
			if (document.querySelector("dialog[open], :popover-open")) return;
			event.preventDefault();
			event.stopPropagation();
			// Esc 与面包屑相同：表单有未保存的修改时先确认。
			void management.back(goBack);
		});

		// ---------- 权限规则 ----------

		// 完整命令来自审批卡对复合命令的「始终允许」，固定位置来自对工作区外读写的「始终允许」。
		const kindText = (rule) =>
			rule.match.command !== undefined
				? "完整命令"
				: rule.match.path !== undefined
					? rule.category === "read"
						? "读取位置"
						: "写入位置"
					: {
							command: "命令前缀",
							mcp: "MCP 工具",
							write: "工作区内写入",
							web: "网站",
							browser: "网页操作 · 网站",
							computer: "操作软件",
						}[rule.category];
		const matchText = (rule) =>
			rule.match.command !== undefined
				? rule.match.command
				: rule.match.path !== undefined
					? rule.match.path
					: rule.category === "command"
						? rule.match.prefix.join(" ")
						: rule.category === "mcp"
							? // 扩展工具的规则按 ext:<扩展 id> 记住，显示成「扩展 <id>」。
								`${rule.match.server.startsWith("ext:") ? `扩展 ${rule.match.server.slice(4)}` : rule.match.server.startsWith("plugin:") ? `插件 ${rule.match.server.slice(7)}` : rule.match.server} · ${rule.match.tool}`
							: rule.category === "web" || rule.category === "browser"
								? rule.match.host
								: rule.category === "computer"
									? rule.match.app
									: "此工作区内的文件";
		// 多行命令只显示首行，悬停看全文。
		const shortText = (text) => {
			const [first, ...rest] = text.split(/\r?\n/);
			return rest.length ? `${first} …` : first;
		};

		/** 规则行：类别、等宽的匹配内容，悬停或聚焦时出现「删除」，删除前确认（R1、S6）。 */
		function ruleRow(entry, rule) {
			const item = element("li");
			item.dataset.rule = rule.id;
			item.append(element("span", "directory-caption", kindText(rule)));
			const match = element("code", "", shortText(matchText(rule)));
			match.title = matchText(rule);
			item.append(match);
			const remove = button(
				"删除",
				async () => {
					const allow = rule.decision === "allow";
					const accepted = await confirm(
						`删除这条${allow ? "允许" : "拒绝"}规则？`,
						allow ? "下次同类操作会重新询问。" : "不再拦截这类操作。",
						"删除",
						true,
					);
					if (!accepted) return;
					remove.disabled = true;
					try {
						await host.deletePermissionRule(entry.id, rule.id);
						await renderRules();
						by("permission-add").focus();
					} catch (error) {
						remove.disabled = false;
						feedback(by("permission-status"), errorMessage(error), "error");
					}
				},
				"quiet danger row-reveal",
			);
			remove.setAttribute("aria-label", `删除规则：${kindText(rule)} ${shortText(matchText(rule))}`);
			item.append(remove);
			return item;
		}

		async function renderRules() {
			const target = by("permission-list");
			try {
				const entries = await host.listPermissionRules();
				target.replaceChildren();
				if (!entries.length) {
					const empty = element("div", "management-empty");
					empty.dataset.part = "empty-state";
					const mark = element("span", "management-empty-mark");
					mark.dataset.part = "list-mark";
					mark.append(icon("shield"));
					empty.append(
						mark,
						element("h3", "", "还没有权限规则"),
						element("p", "", "在审批卡上选择「始终」并允许后，规则会出现在这里。"),
					);
					target.append(empty);
				}
				for (const entry of entries) {
					const group = element("section", "settings-group permission-workspace");
					group.dataset.part = "settings-group";
					const head = element("div", "settings-group-head");
					head.append(element("h3", "", entry.title || "已移除的工作区"));
					if (entry.root) head.append(element("span", "permission-root", entry.root));
					group.append(head);
					// 每个工作区的规则分「允许」「拒绝」两组（R1）。
					for (const decision of ["allow", "deny"]) {
						const rules = entry.rules.filter((rule) => rule.decision === decision);
						if (!rules.length) continue;
						const name = decision === "allow" ? "允许" : "拒绝";
						group.append(element("h4", "permission-decision", `${name} ${rules.length}`));
						const rows = element("ul", "tool-settings-rules management-surface");
						rows.dataset.part = "settings-panel";
						rows.dataset.decision = decision;
						for (const rule of rules) rows.append(ruleRow(entry, rule));
						group.append(rows);
					}
					target.append(group);
				}
			} catch (error) {
				feedback(by("permission-status"), errorMessage(error), "error");
			}
		}

		// 添加拒绝规则表单的内容；与打开时不同且未保存时，离开前先确认（S5）。
		const ruleFields = () =>
			JSON.stringify(["permission-workspace", "permission-category", "permission-match"].map((id) => by(id).value));
		let ruleSnapshot = "";

		function syncRuleField() {
			const category = by("permission-category").value;
			by("permission-match-field").hidden = category === "write";
			by("permission-match-field").firstChild.textContent =
				{ mcp: "服务 · 工具", web: "网站", browser: "网站", computer: apple ? "软件名" : "程序名" }[category] ?? "命令前缀";
			by("permission-match").placeholder =
				{
					mcp: "例如 search · query",
					web: "例如 example.com",
					browser: "例如 example.com",
					computer: apple ? "例如 微信" : "例如 excel.exe",
				}[category] ?? "例如 git push";
		}

		by("permission-add").onclick = () => {
			const workspaces = state?.workspaces ?? [];
			by("permission-workspace").replaceChildren(
				...workspaces.map((item) => {
					const option = element("option", "", item.workspace);
					option.value = item.workspaceId;
					option.title = item.path;
					return option;
				}),
			);
			const current = selected();
			const known = workspaces.find((item) => item.path === current?.path);
			if (known) by("permission-workspace").value = known.workspaceId;
			by("permission-form").reset();
			if (known) by("permission-workspace").value = known.workspaceId;
			redraw.workspace();
			redraw.category();
			syncRuleField();
			feedback(by("permission-form-status"), workspaces.length ? "" : "先在一个工作区里发送过消息，才能为它添加规则。");
			by("permission-form").hidden = false;
			ruleSnapshot = ruleFields();
			by("permission-workspace").focus();
		};
		by("permission-category").onchange = syncRuleField;
		// 「取消」是明确放弃：收起表单后不再算未保存。
		by("permission-form-cancel").onclick = () => {
			by("permission-form").hidden = true;
			by("permission-add").focus();
		};
		management.guard("permissions", () => !by("permission-form").hidden && ruleFields() !== ruleSnapshot);
		by("permission-form").addEventListener("submit", async (event) => {
			event.preventDefault();
			const category = by("permission-category").value;
			const value = by("permission-match").value.trim();
			let match;
			if (category === "command") match = { prefix: tokens(value) };
			else if (category === "mcp") {
				const [server, tool] = value.split(/\s*[·:/]\s*/);
				match = { server: server ?? "", tool: tool ?? "" };
			} else if (category === "web" || category === "browser") {
				// 粘贴完整网址时只取网站部分。
				match = { host: URL.parse(value)?.host || value };
			} else if (category === "computer") match = { app: value };
			else match = { scope: "workspace" };
			try {
				await host.addPermissionRule(by("permission-workspace").value, { category, match, decision: "deny" });
				by("permission-form").hidden = true;
				await renderRules();
				by("permission-add").focus();
			} catch (error) {
				feedback(by("permission-form-status"), errorMessage(error), "error");
			}
		});
		rulePane.addEventListener("managemententer", () => {
			by("permission-form").hidden = true;
			feedback(by("permission-status"), "");
			feedback(by("auto-review-status"), "");
			void renderRules();
		});

		// ---------- AI 自动审核：开关与审核用的模型，即改即存，不计入离开前确认 ----------

		const reviewToggle = toggle("AI 自动审核", true);
		by("auto-review-toggle-slot").append(reviewToggle);
		const reviewModel = by("auto-review-model");
		const redrawReviewModel = window.flowerSelect.mirror(reviewModel, "审核用的模型");
		const modelValue = (ref) => (ref ? JSON.stringify([ref.serviceId, ref.modelId]) : "");

		// 上次重绘依据的设置与模型库：工作台状态在任务运行时推送频繁，没有变化时不重建下拉，免得打开的菜单被打断。
		let reviewDrawn = "";

		/**
		 * 按工作台状态重绘开关与模型下拉：跟随当前对话的模型，再按服务商列出模型；所选模型已删除时仍列出并标明。
		 * @param {boolean} [force] 保存失败后按当前状态恢复，即使签名没变也重绘
		 * @returns {void}
		 */
		function renderReview(force = false) {
			const review = state?.autoReview;
			if (!review) return;
			const drawn = JSON.stringify([
				review,
				(state.modelServices ?? []).map((service) => [service.id, service.name, service.models?.map(({ id }) => id)]),
			]);
			if (!force && drawn === reviewDrawn) return;
			reviewDrawn = drawn;
			reviewToggle.setAttribute("aria-checked", String(review.enabled));
			// 默认开启。
			window.flowerUI.customized(by("auto-review-title"), !review.enabled, () => {
				reviewToggle.setAttribute("aria-checked", "true");
				void saveReview({ enabled: true }, "已恢复默认，自动编辑下的命令与打开网站先由 AI 审核。");
			});
			const options = [new Option("跟随当前对话的模型", "")];
			for (const service of state.modelServices ?? [])
				for (const { id } of service.models ?? [])
					options.push(new Option(`${service.name} · ${id}`, modelValue({ serviceId: service.id, modelId: id })));
			const value = modelValue(review.model);
			if (value && !options.some((option) => option.value === value))
				options.push(new Option(`${review.model.modelId}（已不存在，改用当前对话的模型）`, value));
			reviewModel.replaceChildren(...options);
			reviewModel.value = value;
			redrawReviewModel();
			by("auto-review-missing").hidden = !review.missing;
		}

		async function saveReview(input, done) {
			try {
				await host.setAutoReview(input);
				feedback(by("auto-review-status"), done);
			} catch (error) {
				feedback(by("auto-review-status"), errorMessage(error), "error");
				renderReview(true);
			}
		}
		reviewToggle.addEventListener("change", () => {
			const enabled = reviewToggle.getAttribute("aria-checked") === "true";
			void saveReview(
				{ enabled },
				enabled ? "已保存，自动编辑下的命令与打开网站先由 AI 审核。" : "已保存，自动编辑下的命令与打开网站照旧先问你。",
			);
		});
		reviewModel.addEventListener("change", () => {
			const [serviceId, modelId] = reviewModel.value ? JSON.parse(reviewModel.value) : [];
			void saveReview({ model: reviewModel.value ? { serviceId, modelId } : null }, "已保存，之后的审核用这个模型。");
		});

		// ---------- 会话中的 .mcp.json 提示 ----------

		async function syncNotice(force = false) {
			const current = selected();
			const key = current ? `${current.id}:${current.path}:${state?.mcpRevision ?? 0}` : "";
			if (!force && key === noticeKey) return;
			noticeKey = key;
			const config = current ? await host.workspaceMcp(current.id).catch(() => undefined) : undefined;
			if (selected()?.id !== current?.id) return;
			notice.hidden = !config?.exists || config.trusted || Boolean(config.error);
			by("workspace-mcp-notice-text").textContent = config?.changed
				? "此工作区的 .mcp.json 已变化，重新确认前不会启动。"
				: "此工作区带有 MCP 配置（.mcp.json），确认信任前不会启动。";
		}
		by("workspace-mcp-notice-open").onclick = (event) => window.flowerManagement.show("mcp", event.currentTarget);

		return {
			sync(next) {
				state = next;
				renderReview();
				if (!mcpPane.hidden && next.mcpRevision !== renderedRevision) void renderMcp();
				void syncNotice();
			},
		};
	}

	window.createToolSettings = createToolSettings;
})();
