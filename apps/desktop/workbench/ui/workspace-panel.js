(() => {
	/** 创建当前会话的右栏工作台。
	 * @param {object} host 工作台的受限桌面接口
	 * @param {object} menus 菜单的定位与键盘行为
	 * @returns {object} 用于绑定会话和从消息中预览交付物的面板接口
	 */
	function createWorkspacePanel(host, menus) {
		const { element, icon, button, feedback } = window.flowerUI;
		const by = (id) => document.getElementById(id);
		const workbench = by("workbench");
		const conversation = document.querySelector(".conversation");
		const panel = by("workspace-panel");
		const header = panel.querySelector(".workspace-panel-header");
		const toggle = by("workspace-panel-toggle");
		const dock = by("workspace-panel-dock");
		const expand = by("workspace-panel-expand");
		const back = by("panel-up");
		const refresh = by("panel-refresh");
		const content = by("panel-content");
		const location = by("panel-location");
		const view = by("workspace-panel-view");
		const native = window.createNativePanels(host, { reveal: (id) => revealBrowser(id) });
		const nativeView = by("native-panel-view");
		const tasksView = by("background-tasks");
		const tasks = window.createBackgroundTasks(host, tasksView, (session, childId, trigger) =>
			showSubagent(session, childId, trigger),
		);
		const subagentView = window.flowerSubagents.view(host, by("subagent-view"), {
			preview: (path, trigger) => preview(path, trigger),
			openLink: (url) => void host.openReplyLink(url).catch(() => {}),
		});
		const delegationView = window.flowerDelegations.view(host, by("delegation-view"), {
			openLink: (url) => void host.openReplyLink(url).catch(() => {}),
		});
		const repoMenu = by("git-repo-menu");
		const branchMenu = by("git-branch-menu");
		window.flowerUI.softScroll(view);
		// 窄窗（右栏改为抽屉）由布局模块按扣除插件区域后的可用宽度判定，写在 #workbench 上（ui/kernel/layout.js）。
		const narrow = () => workbench.hasAttribute("data-narrow");
		const previewAdd = by("panel-reference");
		const editButton = by("panel-edit");
		const saveButton = by("panel-save");
		const newButton = by("panel-new");
		const newMenu = by("panel-new-menu");
		const searchForm = by("panel-search");
		const search = window.createFileSearch(host, {
			form: searchForm,
			content,
			status,
			session: () => selected,
			label: (path) => rootLabel(path),
			open: (path, line) => {
				folders = path.split("/");
				file = folders.pop();
				pendingLine = line;
				view.focus({ preventScroll: true });
				void load();
			},
			leave: () => void load(),
		});
		let attached = new Set();
		// 正在编辑的文件 { session, path, name, hash, bom, dirty }；未经确认就换走会话时，未保存的内容存为唯一的草稿。
		let editing;
		let draft;
		let saving = false;
		let reportedUnsaved = "";
		// 等待内嵌页交回全文的保存请求；新建后要直接编辑的路径；从搜索结果打开时要定位的行。
		let collecting;
		let pendingEdit;
		let pendingLine;
		let selected;
		let ready = false;
		// 当前工作区的附加目录 [{ id, label, path }]；文件页里它们的路径写作「:<目录 ID>/…」，根为「:<目录 ID>」。
		let roots = [];
		let folders = [];
		let file = "";
		let attachment;
		// 回复中的文件名对应多个同名文件时的候选：{ name, paths }。
		let choices;
		let mode = "files";
		let sideVisible = false;
		let targetTask;
		// 右栏正在显示的子代理：{ session, childId }，切换到其他会话时回到文件页。
		let subagentTarget;
		let delegationTarget;
		// 仓库清单（进入 Git 页、刷新与提交后重读）与各仓库未提交的说明草稿。
		let repositories;
		const commitDrafts = new Map();
		let change;
		const collator = new Intl.Collator(undefined, { numeric: true });
		const revealName = navigator.platform.startsWith("Mac") ? "在访达中显示" : "在资源管理器中显示";
		// Git 页当前选中的仓库：工作区内的相对目录，"" 为工作区所在的仓库。
		let gitRepo = "";
		// 当前工作区是否有会话在运行，此时拉取与切换分支停用；由渲染层按 state 推送更新，不重读 Git 页。
		let workspaceBusy = false;
		const busyText = "Agent 正在这个工作区运行，结束后才能拉取或切换分支。";
		const otherText = "另一个 Git 联网操作正在进行。";
		// 当前仓库的同步状态（gitSync）与打开分支菜单时读取的分支清单。
		let gitState;
		let branches;
		// 进行中的拉取或推送 { kind, key }，与完成后在 Git 页显示一次的结果 { key, text, error, output, terminal }。
		let gitOperation;
		let gitNotice;
		const gitKey = () => `${selected?.id}\n${gitRepo}`;
		let revision = 0;
		let disposePreview;
		let opener = toggle;
		let pageOffset = 0;
		const entries = new Map();
		// 文件页的视图：tree 为树形（缺省），list 为逐级浏览；选择保存在本机。
		let fileView = "tree";
		try {
			if (localStorage.getItem("flower.workspace-panel.files-view") === "list") fileView = "list";
		} catch {
			/* 偏好不可用时使用树形。 */
		}
		// 树形：已展开的目录，与各目录已读取的条目 { entries, truncated, loading, error }；根目录为 "."。
		const expanded = new Set();
		const treeEntries = new Map();
		// 从树形打开预览前的滚动位置与所在行，返回时恢复。
		let treeScroll = 0;
		let treeFocus = "";
		let side = "right";
		// requested 表示已请求 Main 为并排面板扩展窗口，granted 是实际扩出的页面宽度。
		let requested = false;
		let granted = 0;
		let fitting = Promise.resolve();
		let fitStamp = 0;
		let preferredWidth = 0;
		let drag;
		// 页签由插件登记：id → { title, order, button, builtin?, mounted?, container? }。内置页签（文件、Git、终端、浏览器、
		// 任务、追问）的内容仍由本模块按 mode 渲染；插件页签各有自己的容器与 show/hide/release。子代理记录归在「任务」页签下。
		const registered = new Map();
		const builtinTabs = new Set(["files", "git", "terminal", "browser", "tasks", "side"]);
		const tabBar = panel.querySelector(".panel-tabs");
		// 插件页签打开时带的上下文（ctx.actions.openPanel 的第二个参数），只交给下一次 show；shownTab 为正在显示的插件页签。
		let tabContext;
		let shownTab;
		// 每次发起切换加一，异步离开确认结束时据此判断这次切换是否已被后来的切换或收起取代。
		let switchRequest = 0;
		const titles = {
			terminal: "终端",
			browser: "浏览器",
			tasks: "后台任务",
			subagent: "子代理记录",
			delegate: "伙伴往来",
			side: "侧边追问",
		};

		function status(text = "", error = false) {
			const line = by("panel-status");
			line.textContent = text;
			line.hidden = !text;
			line.dataset.error = String(error);
		}

		/** 目录里没有可显示的内容时的说明；直接对话还没做出文件时，说明会放在哪里。@param {boolean} top 是不是最上一级 @returns {string} 说明 */
		function emptyText(top) {
			return selected?.direct && top
				? "这条对话还没有文件。做出的文件会放在它自己的文件夹里，位置在「设置 › 直接对话」里看。"
				: "这个目录没有可显示的文件。";
		}

		/** 在状态行末尾放一个操作按钮，下一次 status() 时随文字一起清除。 */
		function statusAction(label, action) {
			by("panel-status").append(" ", button(label, action, "quiet panel-status-action"));
		}

		function message(error) {
			return error?.message?.replace(/^Error invoking remote method '[^']+': Error: /, "") || "无法读取工作区。";
		}

		function renderTables(sheets) {
			for (const sheet of sheets) {
				const wrapper = element("div", "panel-sheet");
				wrapper.tabIndex = 0;
				const table = element("table");
				if (sheet.name) table.append(element("caption", "", sheet.name));
				const body = table.createTBody();
				for (const [index, values] of sheet.rows.entries()) {
					const row = body.insertRow();
					for (const value of values) row.append(element(index === 0 ? "th" : "td", "", String(value)));
				}
				wrapper.append(table);
				content.append(wrapper);
			}
		}

		function renderPreview(result, stamp) {
			if (result.kind === "workbook") {
				renderTables(result.sheets);
				return status(result.sheets.length ? "显示工作表样本。" : "工作簿中没有可预览的工作表。");
			}
			if (result.kind === "table") {
				if (!result.rows.length)
					return status(result.truncated ? "前 64 KiB 中没有完整的记录可预览。" : "这个文件是空的。");
				renderTables([result]);
				if (result.truncated) status("仅显示部分行列或单元格内容。");
				return;
			}
			if (result.kind === "document") {
				if (!result.paragraphs.length) return status("文档中没有可预览的正文。");
				const article = element("article", "panel-document");
				for (const paragraph of result.paragraphs) article.append(element("p", "", paragraph));
				content.append(article);
				if (result.truncated) status("仅显示部分正文。");
				return;
			}
			if (result.kind === "image") {
				const image = element("img", "panel-image");
				image.alt = mode === "git" ? change.path : file;
				image.decoding = "async";
				const blob = new Blob([result.bytes], { type: result.mime });
				const url = URL.createObjectURL(blob);
				const name = image.alt;
				const open = button(
					"",
					(event) => void window.flowerImages.open(name, () => blob, event.currentTarget),
					"panel-zoom-image",
				);
				open.setAttribute("aria-label", `查看大图：${name}`);
				open.title = "查看大图";
				open.append(image);
				disposePreview = () => URL.revokeObjectURL(url);
				image.addEventListener("error", () => {
					if (revision === stamp) {
						open.remove();
						status("图片未能打开，请检查文件。", true);
					}
				});
				image.src = url;
				content.append(open);
				return;
			}
			if (result.kind === "pdf") {
				disposePreview = window.previewWorkspacePDF(content, result.bytes, (text, error) => {
					if (revision === stamp) status(text, error);
				});
				return;
			}
			if (result.kind === "unsupported") return status("此格式暂不支持预览。");
			if (!result.text) return status("这个文件是空的。");
			// 从搜索结果打开时，Markdown 与纯文本也以源码显示，才能定位到命中的行。
			const jump = mode === "files" ? pendingLine : undefined;
			pendingLine = undefined;
			if (result.kind === "markdown" && !jump) {
				const article = element("article", "markdown-reply");
				window.flowerMarkdown
					.view(article, (url) =>
						host.openReplyLink(url).catch((error) => {
							if (revision === stamp) status(message(error), true);
						}),
					)
					.update(result.text);
				content.append(article);
			} else if (!jump && /\.txt$/i.test(mode === "git" ? change?.path : file)) {
				content.append(element("pre", "panel-text panel-prose", result.text));
			} else showCode(mode === "git" ? change.path : [...folders, file].join("/"), result.text, { line: jump ?? 1 });
			// 附件预览仍按 64 KiB 读取，右栏打开的工作区文件按 1 MiB 读取，完整内容交给编辑器。
			if (result.truncated) {
				status(`仅预览文件开头的 ${attachment ? "64 KiB" : "1 MiB"}。`);
				if (openTarget()) statusAction("用编辑器打开", () => void openWith(preferredOpener()));
			}
		}

		// 源码与差异由独立内嵌页里的 Monaco 显示，首次用到时创建，之后隐藏复用，保留加载好的编辑器。
		const codeHost = by("panel-code");
		const wrapToggle = by("panel-wrap");
		const layoutToggle = by("panel-diff-layout");
		let viewer;
		let wrapCode = false;
		let sideBySide = false;

		/** 代码区配色取自墨刻 token，默认两种主题下都是墨色；scheme 为代码区深浅。@returns {object} 查看页主题色 */
		function codeColors() {
			const css = getComputedStyle(document.documentElement);
			const read = (name) => css.getPropertyValue(name).trim();
			return {
				scheme: read("--code-scheme") === "light" ? "light" : "dark",
				background: read("--code-bg"),
				foreground: read("--code-ink"),
				line: read("--code-line"),
				muted: read("--code-muted"),
				accent: read("--accent"),
			};
		}

		/** 取得查看页：8 秒内未就绪或加载失败时记为不可用，之后的源码退回纯文本。@returns {object} 查看页状态 */
		function codeViewer() {
			if (viewer) return viewer;
			const channel = new MessageChannel();
			const frame = element("iframe", "panel-code-frame");
			frame.title = "源码查看";
			// 与终端相同：Chromium 的 file:// 页面须保留原有来源才能读取同一 ASAR 内的脚本。端口只交给这个固定本地页面。
			frame.setAttribute("sandbox", "allow-scripts allow-same-origin");
			frame.src = "./ui/code-viewer.html";
			viewer = { frame, port: channel.port1, ready: false, failed: false, line: 1, shown: undefined };
			const fail = () => {
				if (viewer.ready || viewer.failed) return;
				viewer.failed = true;
				clearTimeout(viewer.timer);
				codeHost.hidden = true;
				if (editing) {
					editing = undefined;
					syncEdit();
				}
				// 正在显示的源码改为纯文本；差异无法退回逐行视图，只给说明。
				const shown = viewer.shown;
				viewer.shown = undefined;
				if (shown?.kind === "code") content.append(element("pre", "panel-text", shown.text));
				if (shown) status(shown.kind === "code" ? "源码查看器未能加载，以纯文本显示。" : "差异查看器未能加载。", true);
			};
			frame.addEventListener(
				"load",
				() => frame.contentWindow.postMessage({ type: "flower-code-viewer", colors: codeColors() }, "*", [channel.port2]),
				{ once: true },
			);
			viewer.port.onmessage = ({ data }) => {
				if (data.type === "ready") {
					viewer.ready = true;
					clearTimeout(viewer.timer);
				}
				if (data.type === "line") viewer.line = data.line;
				if (data.type === "error") fail();
				if (data.type === "dirty" && editing) {
					editing.dirty = data.dirty;
					syncEdit();
				}
				if (data.type === "save") {
					// 保存按钮与离开确认在等全文；内嵌页里按 Ctrl+S 时直接保存。
					if (collecting) collecting(data);
					else void store(data.text, data.version);
				}
			};
			viewer.timer = setTimeout(fail, 8000);
			codeHost.append(frame);
			return viewer;
		}
		addEventListener("flower-theme", () => viewer?.port.postMessage({ type: "theme", colors: codeColors() }));

		/**
		 * 在 Monaco 中显示源码；查看器不可用时为纯文本。
		 * @param {string} path 文件路径
		 * @param {string} text 内容
		 * @param {{line?: number, editable?: boolean, dirty?: boolean}} [options] 定位的行、是否可编辑、是否以未保存状态打开（恢复草稿）
		 * @returns {void}
		 */
		function showCode(path, text, { line = 1, editable = false, dirty = false } = {}) {
			const instance = codeViewer();
			if (instance.failed) return void content.append(element("pre", "panel-text", text));
			instance.shown = { kind: "code", text };
			instance.line = line;
			instance.port.postMessage({ type: "code", path, text, line, editable, dirty });
			codeHost.hidden = false;
			wrapToggle.hidden = false;
		}

		/** 在 Monaco 差异编辑器中显示改动前后的全文。@param {string} path 文件路径 @param {string} original 改动前 @param {string} modified 改动后 */
		function showDiff(path, original, modified) {
			const instance = codeViewer();
			if (instance.failed) return void status("差异查看器未能加载。", true);
			instance.shown = { kind: "diff" };
			instance.port.postMessage({ type: "diff", path, original, modified, sideBySide });
			codeHost.hidden = false;
			wrapToggle.hidden = false;
			layoutToggle.hidden = false;
		}

		/** 换页或换文件时收起查看页，释放其中的文本模型。 */
		function hideCode() {
			codeHost.hidden = true;
			wrapToggle.hidden = true;
			layoutToggle.hidden = true;
			if (viewer?.shown) {
				viewer.shown = undefined;
				viewer.port.postMessage({ type: "clear" });
			}
		}

		wrapToggle.addEventListener("click", () => {
			wrapCode = !wrapCode;
			wrapToggle.setAttribute("aria-pressed", String(wrapCode));
			viewer?.port.postMessage({ type: "wrap", on: wrapCode });
		});
		layoutToggle.addEventListener("click", () => {
			sideBySide = !sideBySide;
			layoutToggle.setAttribute("aria-pressed", String(sideBySide));
			viewer?.port.postMessage({ type: "layout", sideBySide });
		});

		const readOnlyTexts = {
			legacy: "这个文件不是 UTF-8 编码，只能预览。",
			binary: "这是二进制文件，不能在这里编辑。",
			large: "文件超过 1 MiB，不能在这里编辑。",
		};

		/** 预览后按种类显示「编辑」：旧编码与截断的文本停用并说明原因。@param {object} result 预览结果 @returns {void} */
		function offerEdit(result) {
			editButton.hidden = Boolean(attachment) || mode !== "files" || !["text", "markdown", "table"].includes(result.kind);
			// 表格预览只读开头几十 KiB，截断不代表文件超过上限，点「编辑」时由 Main 判断。
			const reason = result.legacy
				? readOnlyTexts.legacy
				: result.kind !== "table" && result.truncated
					? readOnlyTexts.large
					: "";
			editButton.disabled = Boolean(reason);
			editButton.title = reason || "在这里编辑";
			if (result.legacy) status(`${readOnlyTexts.legacy}不能在这里编辑。`);
		}

		/** 同步编辑按钮、保存按钮、标题中的未保存圆点，并告知 Main 关闭时要确认的文件名。 */
		function syncEdit() {
			const on = Boolean(editing);
			// 预览时只显示铅笔图标，编辑中显示「完成」；工具条窄，文件名要留得下。
			editButton.querySelector("span").textContent = on ? "完成" : "";
			editButton.classList.toggle("icon-button", !on);
			editButton.setAttribute("aria-label", on ? "完成编辑" : "编辑");
			editButton.setAttribute("aria-pressed", String(on));
			if (on) previewAdd.hidden = true;
			syncOpenWith();
			if (on) {
				editButton.disabled = false;
				editButton.title = "退出编辑";
			} else if (editButton.title === "退出编辑") editButton.title = "在这里编辑";
			saveButton.hidden = !on;
			saveButton.disabled = !editing?.dirty || saving;
			location.dataset.dirty = String(Boolean(editing?.dirty));
			const unsaved = editing?.dirty ? editing.name : (draft?.name ?? "");
			if (unsaved === reportedUnsaved) return;
			reportedUnsaved = unsaved;
			void host.setUnsavedEdit(unsaved).catch(() => {});
		}

		/**
		 * 进入编辑：读取全文后在 Monaco 中可编辑地打开；传入草稿时以草稿内容打开并标为未保存。
		 * @param {{text: string, hash: string, bom: string, dirty?: boolean}} [source] 恢复的草稿
		 * @returns {Promise<void>}
		 */
		async function beginEdit(source) {
			const path = [...folders, file].join("/");
			const owner = selected?.id;
			const stamp = revision;
			if (!owner) return;
			if (codeViewer().failed) return status("编辑器未能加载，不能在这里编辑。", true);
			let opened = source;
			if (!opened) {
				editButton.disabled = true;
				try {
					opened = await host.readEditableFile(owner, path);
				} catch (error) {
					if (stamp === revision) status(message(error), true);
					return;
				} finally {
					editButton.disabled = false;
				}
				if (stamp !== revision) return;
				if (opened.readOnly) {
					editButton.disabled = true;
					editButton.title = readOnlyTexts[opened.readOnly];
					return status(readOnlyTexts[opened.readOnly]);
				}
			}
			editing = { session: owner, path, name: file, hash: opened.hash, bom: opened.bom, dirty: Boolean(source?.dirty) };
			// Markdown、表格与纯文本预览换成源文本。
			disposePreview?.();
			disposePreview = undefined;
			content.replaceChildren();
			status(source?.dirty ? "已恢复未保存的修改。" : "");
			showCode(path, opened.text, { editable: true, dirty: editing.dirty });
			syncEdit();
		}

		/**
		 * 向内嵌页要当前全文。内嵌页不可编辑或没有回应时为空。
		 * @returns {Promise<{text: string, version: number} | undefined>} 全文与模型版本
		 */
		function collect() {
			if (!viewer?.ready || !editing) return Promise.resolve(undefined);
			return new Promise((resolve) => {
				const timer = setTimeout(() => finish(undefined), 5000);
				const finish = (data) => {
					clearTimeout(timer);
					if (collecting === finish) collecting = undefined;
					resolve(data);
				};
				collecting = finish;
				viewer.port.postMessage({ type: "request-save" });
			});
		}

		/**
		 * 保存编辑中的文件。文件在别处被改动或删除时询问覆盖、重新载入或取消。
		 * @param {string} text 内嵌页交回的全文
		 * @param {number} version 对应的模型版本
		 * @param {boolean} [force] 覆盖
		 * @returns {Promise<boolean>} 是否已保存
		 */
		async function store(text, version, force = false) {
			const target = editing;
			if (!target || saving) return false;
			saving = true;
			syncEdit();
			let result;
			try {
				result = await host.saveWorkspaceFile(target.session, target.path, {
					text,
					hash: target.hash,
					bom: target.bom,
					force,
				});
			} catch (error) {
				if (editing === target) status(message(error), true);
				return false;
			} finally {
				saving = false;
				syncEdit();
			}
			if (editing !== target) return false;
			if (!result.conflict) {
				target.hash = result.hash;
				viewer?.port.postMessage({ type: "saved", version });
				status(`已保存 ${target.name}。`);
				return true;
			}
			const missing = result.conflict === "missing";
			const choice = await menus.choose(
				missing ? "文件已被删除" : "文件已在别处修改",
				missing
					? `「${target.name}」已不在原位置。覆盖会用你的内容重新建出这个文件。`
					: `「${target.name}」在打开后被模型或其他程序改动过。覆盖会用你的内容替换它，重新载入会放弃你的修改。`,
				{ apply: "覆盖", alternate: missing ? undefined : "重新载入" },
			);
			if (editing !== target) return false;
			if (choice === "apply") return store(text, version, true);
			if (choice === "alternate") await reopen(target);
			return false;
		}

		/** 放弃修改，重新读取文件后继续编辑；已不能编辑时回到预览。@param {object} target 编辑中的文件 @returns {Promise<void>} */
		async function reopen(target) {
			try {
				const opened = await host.readEditableFile(target.session, target.path);
				if (editing !== target) return;
				if (opened.readOnly) {
					editing = undefined;
					syncEdit();
					return void load();
				}
				Object.assign(target, { hash: opened.hash, bom: opened.bom, dirty: false });
				showCode(target.path, opened.text, { editable: true });
				status("已重新载入。");
				syncEdit();
			} catch (error) {
				if (editing === target) status(message(error), true);
			}
		}

		/**
		 * 离开正在编辑的文件前确认「保存 / 不保存 / 取消」；没有未保存的修改时直接结束编辑。
		 * @returns {Promise<boolean>} 是否可以离开
		 */
		async function release() {
			const target = editing;
			if (!target) return true;
			if (target.dirty) {
				const choice = await menus.choose("保存修改？", `「${target.name}」有未保存的修改。`, {
					apply: "保存",
					alternate: "不保存",
				});
				if (editing !== target || choice === "cancel") return false;
				if (choice === "apply") {
					const latest = await collect();
					if (!latest || !(await store(latest.text, latest.version))) return false;
				}
			}
			editing = undefined;
			viewer?.port.postMessage({ type: "edit", on: false });
			syncEdit();
			return true;
		}

		/**
		 * 面板内的切换先过离开确认：正在显示的插件页签先问它的 release()，再过文件编辑的保存确认。
		 * 没有要确认的时候同步切换；异步确认期间又发起了别的切换或收起右栏时，这一次作废。
		 * @param {() => void} step 切换动作
		 * @returns {boolean | Promise<boolean>} 是否已切换
		 */
		function leave(step) {
			const custom = registered.get(mode)?.mounted;
			const request = ++switchRequest;
			if (!custom?.release && !editing) {
				step();
				return true;
			}
			return (async () => {
				if (custom?.release && !(await custom.release())) return false;
				if (editing && !(await release())) return false;
				if (request !== switchRequest) return false;
				step();
				return true;
			})();
		}

		editButton.addEventListener("click", () => {
			if (!editing) return void beginEdit();
			// 完成编辑：未保存时先确认，之后回到预览，Markdown 与表格重新渲染。
			leave(() => void load());
		});
		saveButton.addEventListener("click", async () => {
			const latest = await collect();
			if (latest) await store(latest.text, latest.version);
		});

		// 打开方式：主按钮用上次所选的方式，箭头列出本机检测到的编辑器与默认程序等；选择保存在本机。
		const openGroup = by("panel-open-with-group");
		const openMain = by("panel-open-with");
		const openMore = by("panel-open-with-more");
		const openMenu = by("panel-open-with-menu");
		let openers;
		let openersLoading;

		/** 读取本机编辑器与「默认程序」停用的扩展名，本次运行内缓存。@returns {Promise<object>} */
		function loadOpeners() {
			openersLoading ??= host
				.listEditors()
				.catch(() => ({ editors: [], runnable: [] }))
				.then((result) => {
					openers = result;
					return result;
				});
			return openersLoading;
		}

		/** 当前位置要打开的对象：预览中的文件或差异文件，目录列表处为工作区文件夹。 */
		function openTarget() {
			if (!selected || attachment) return undefined;
			if (mode === "git") return change ? { path: [gitRepo, change.path].filter(Boolean).join("/") } : undefined;
			if (mode !== "files" || choices) return undefined;
			return file ? { path: [...folders, file].join("/") } : { path: ".", directory: true };
		}

		function runnableFile(target) {
			const name = target?.directory ? "" : target?.path.split("/").pop().toLowerCase();
			return Boolean(name?.includes(".") && openers?.runnable.includes(name.slice(name.lastIndexOf("."))));
		}

		/** 实际使用的打开方式：保存的编辑器已卸载时取第一个检测到的编辑器，一个都没有时用默认程序。 */
		function preferredOpener() {
			let saved;
			try {
				saved = localStorage.getItem("flower.workspace-panel.open-with");
			} catch {
				/* 偏好不可用时按检测结果。 */
			}
			const editors = openers?.editors ?? [];
			if (saved === "default" || editors.some(({ id }) => saved === `editor:${id}`)) return saved;
			return editors[0] ? `editor:${editors[0].id}` : "default";
		}

		const openerName = (target) =>
			target === "default" ? "默认程序" : (openers?.editors.find(({ id }) => target === `editor:${id}`)?.name ?? "编辑器");

		function syncOpenWith() {
			const target = openTarget();
			// 编辑中让出工具条给位置与保存；外部程序打开的是磁盘上的内容，不含未保存的修改。
			openGroup.hidden = !target || Boolean(editing);
			if (!target) return;
			void loadOpeners().then(() => {
				const opener = preferredOpener();
				const blocked = opener === "default" && runnableFile(target);
				by("panel-open-with-label").textContent = openerName(opener);
				openMain.disabled = blocked;
				openMain.title = blocked
					? "这类文件会直接运行，请在箭头菜单里选编辑器"
					: `用${openerName(opener)}打开${target.directory ? "工作区文件夹" : "这个文件"}`;
				openMain.setAttribute("aria-label", openMain.title);
			});
		}

		/** 交给 Main 打开；源码查看中带上当前行。@param {string} how 打开方式 @returns {Promise<void>} */
		async function openWith(how) {
			const target = openTarget();
			if (!target) return;
			const stamp = revision;
			const line = viewer?.shown?.kind === "code" ? viewer.line : undefined;
			try {
				await host.openWith(selected.id, target.path, how, line);
			} catch (error) {
				if (stamp === revision) status(message(error), true);
			}
		}

		openMain.addEventListener("click", () => void openWith(preferredOpener()));
		openMore.addEventListener("click", async () => {
			if (openMenu.matches(":popover-open")) return openMenu.hidePopover();
			await loadOpeners();
			const target = openTarget();
			if (!target) return;
			const current = preferredOpener();
			const choice = (how, label, symbol, disabled = false) => {
				const item = button("", () => {}, "quiet");
				item.setAttribute("role", "menuitemradio");
				item.setAttribute("aria-checked", String(how === current));
				item.dataset.open = how;
				item.disabled = disabled;
				if (disabled) item.title = "这类文件会直接运行，请用编辑器打开";
				item.append(icon(symbol), element("span", "", label));
				return item;
			};
			const action = (name, label, symbol) => {
				const item = button("", () => {}, "quiet");
				item.setAttribute("role", "menuitem");
				item.dataset.action = name;
				item.append(icon(symbol), element("span", "", label));
				return item;
			};
			openMenu.replaceChildren(
				...openers.editors.map(({ id, name }) => choice(`editor:${id}`, name, "code")),
				choice("default", "默认程序", "document", runnableFile(target)),
				element("hr"),
				action("reveal", revealName, "folder"),
				action("copy", "复制路径", "copy"),
			);
			menus.showMenu(openMenu, openMore);
		});
		openMenu.addEventListener("toggle", () =>
			openMore.setAttribute("aria-expanded", String(openMenu.matches(":popover-open"))),
		);
		openMenu.addEventListener("keydown", menus.menuNavigation);
		openMenu.addEventListener("click", async (event) => {
			const item = event.target.closest("button:not(:disabled)");
			if (!item) return;
			openMenu.hidePopover();
			openMore.focus();
			if (item.dataset.open) {
				try {
					localStorage.setItem("flower.workspace-panel.open-with", item.dataset.open);
				} catch {
					/* 只在本次运行内记住。 */
				}
				syncOpenWith();
				return openWith(item.dataset.open);
			}
			if (item.dataset.action === "reveal") return openWith("reveal");
			const target = openTarget();
			try {
				await host.copyWorkspacePath(selected.id, target.path);
				status("已复制路径。");
			} catch (error) {
				status(message(error), true);
			}
		});

		function updateReference(control) {
			const path = control.dataset.path;
			const added = attached.has(`file:${path}`);
			control.setAttribute("aria-disabled", String(added));
			control.title = added ? `已加入对话：${path}` : `加入对话：${path}`;
			control.setAttribute("aria-label", control.title);
			if (control === previewAdd) control.textContent = added ? "已加入" : "加入对话";
			else control.querySelector("use").setAttribute("href", added ? "#icon-check" : "#icon-plus");
		}
		async function addReference(control) {
			const stamp = revision;
			if (control.getAttribute("aria-disabled") === "true" || !selected) return;
			try {
				await host.referenceFile(selected.id, control.dataset.path);
			} catch (error) {
				if (stamp === revision) status(message(error), true);
			}
		}
		previewAdd.addEventListener("click", () => void addReference(previewAdd));

		function fileKind(name, directory = false) {
			if (directory) return "folder";
			if (/\.(xlsx|csv|tsv)$/i.test(name)) return "table";
			if (/\.(png|jpe?g|gif|webp|bmp)$/i.test(name)) return "image";
			if (/\.(?:md|mdx|pdf|docx|txt)$/i.test(name)) return "report";
			if (/\.(?:[cm]?[jt]sx?|json|css|html|py|sh|go|rs|java|ya?ml)$/i.test(name)) return "code";
			return "document";
		}

		function renderChoices() {
			status(`工作区中有 ${choices.paths.length} 个名为 ${choices.name} 的文件，选择要预览的一个。`);
			const list = element("ul", "panel-file-list");
			for (const path of choices.paths) {
				const parts = path.split("/");
				const name = parts.pop();
				const control = button(
					"",
					() => {
						folders = parts;
						file = name;
						view.focus({ preventScroll: true });
						void load();
					},
					"panel-file-row panel-choice",
				);
				const type = fileKind(name);
				control.dataset.kind = type;
				control.dataset.ext = (/\.([^.]+)$/.exec(name)?.[1] ?? "").toLowerCase();
				// 同名文件靠所在目录区分：主文字为直接上级目录，其余上级路径作补充。
				control.append(
					icon(type),
					element("span", "", parts.at(-1) ?? "工作区根目录"),
					element("small", "panel-choice-parent", parts.slice(0, -1).join("/")),
				);
				control.title = path;
				control.setAttribute("aria-label", `预览文件：${path}`);
				const row = element("li");
				row.append(control);
				list.append(row);
			}
			content.replaceChildren(list);
		}

		/**
		 * 文件行：树形与逐级浏览共用，带右键菜单、拖到输入框与「+」加入对话。
		 * @param {{name: string, kind: string}} entry 目录项
		 * @param {string} path 工作区相对路径
		 * @param {number} [depth] 树形中的层级，逐级浏览时省略
		 * @returns {HTMLLIElement} 列表项
		 */
		function fileRow(entry, path, depth) {
			const directory = entry.kind === "directory";
			const tree = depth !== undefined;
			const control = button("", () => void openEntry(entry, path), "panel-file-row");
			const type = fileKind(entry.name, directory);
			control.dataset.kind = type;
			control.dataset.path = path;
			// 同属文档类的 PDF 与 Word 按扩展名区分，供图标与测试识别。
			control.dataset.ext = directory ? "" : (/\.([^.]+)$/.exec(entry.name)?.[1] ?? "").toLowerCase();
			if (tree) {
				control.setAttribute("role", "treeitem");
				control.setAttribute("aria-level", String(depth + 1));
				control.style.setProperty("--depth", String(depth));
				if (directory) control.setAttribute("aria-expanded", String(expanded.has(path)));
				const twisty = directory ? icon("chevron") : element("span");
				twisty.classList.add("panel-twisty");
				control.append(twisty);
			}
			control.append(icon(type), element("span", "", entry.name));
			control.title = entry.name;
			control.setAttribute(
				"aria-label",
				tree && directory ? entry.name : `${directory ? "进入目录" : "预览文件"}：${entry.name}`,
			);
			if (directory && !tree) {
				const chevron = icon("chevron");
				chevron.classList.add("panel-enter");
				control.append(chevron);
			}
			const row = element("li");
			if (tree) row.setAttribute("role", "none");
			row.append(control);
			// 右键或菜单键：打开方式、在系统文件管理器中定位、复制路径，以及新建、重命名、删除与插件条目；单击本身已负责预览。
			control.addEventListener("contextmenu", (event) => {
				event.preventDefault();
				const owner = selected?.id;
				if (!owner) return;
				// 插件条目（ctx.menus 的 file 目标）排在内置条目之后，选中后交回 plugin:<key>。
				const extras = window.flowerEntries?.items([{ kind: "file", sessionId: owner, path, directory }]) ?? [];
				void host
					.showPathMenu(owner, path, false, true, extras)
					.then((choice) => {
						if (selected?.id !== owner) return;
						if (choice?.startsWith("plugin:")) window.flowerEntries.run(choice.slice("plugin:".length));
						// 文件行的新建放在它所在的目录。
						const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ".";
						if (choice === "new-file" || choice === "new-folder")
							void createIn(directory ? path : parent, choice === "new-file" ? "file" : "directory");
						else if (choice === "rename") void renameAt(path);
						else if (choice === "delete") void removeAt(path, directory);
						else if (choice === "remove-folder") void removeRoot(path);
					})
					.catch(() => {});
			});
			if (!directory) {
				// 文件行可以拖到输入框，效果与「+」相同。
				control.draggable = true;
				control.addEventListener("dragstart", (event) => {
					event.dataTransfer.setData("application/x-flower-path", path);
					event.dataTransfer.effectAllowed = "copy";
				});
				const add = button("", (event) => void addReference(event.currentTarget), "icon-button panel-add");
				add.append(icon("plus"));
				add.dataset.path = path;
				updateReference(add);
				row.append(add);
			}
			return row;
		}

		let nameInputs = 0;
		/**
		 * 在文件列表中插入原位输入行：Enter 提交，Esc 或失焦取消；提交失败时保留输入并在下方说明原因。
		 * @param {Element | null} after 插在其后的行，为空时插到列表开头
		 * @param {{depth?: number, value?: string, label: string, submit: (name: string) => Promise<void>, cancel: () => void}} options 选项
		 * @returns {void}
		 */
		function nameInput(after, { depth, value = "", label, submit, cancel }) {
			const list = content.querySelector(".panel-file-list");
			if (!list) return;
			const row = element("li", "panel-name-row");
			row.setAttribute("role", "none");
			if (depth !== undefined) row.style.setProperty("--depth", String(depth));
			const input = element("input", "panel-name-input");
			input.type = "text";
			input.value = value;
			input.maxLength = 255;
			input.spellcheck = false;
			input.placeholder = label;
			input.setAttribute("aria-label", label);
			const note = element("p", "panel-name-error");
			note.id = `panel-name-error-${++nameInputs}`;
			note.hidden = true;
			input.setAttribute("aria-describedby", note.id);
			row.append(input, note);
			if (after) after.after(row);
			else list.prepend(row);
			let busy = false;
			let closed = false;
			const close = (done) => {
				if (closed) return;
				closed = true;
				row.remove();
				if (!done) cancel();
			};
			input.addEventListener("keydown", async (event) => {
				// 不让树形的方向键与 F2、Delete 处理输入框里的按键。
				event.stopPropagation();
				if (event.key === "Escape") {
					event.preventDefault();
					return close(false);
				}
				if (event.key !== "Enter" || busy) return;
				event.preventDefault();
				busy = true;
				try {
					await submit(input.value);
					close(true);
				} catch (error) {
					note.textContent = message(error);
					note.hidden = false;
					input.setAttribute("aria-invalid", "true");
					input.focus();
				} finally {
					busy = false;
				}
			});
			input.addEventListener("blur", () => {
				if (!busy) close(false);
			});
			input.focus();
			// 改名时先选中扩展名之前的部分。
			const dot = value.lastIndexOf(".");
			input.setSelectionRange(0, dot > 0 ? dot : value.length);
		}

		/** 新建、改名、删除后重读文件列表，焦点放到受影响的行。@param {string} path 受影响的路径，空串为根 @returns {void} */
		function afterChange(path) {
			treeFocus = path;
			view.focus({ preventScroll: true });
			const name = path.slice(path.lastIndexOf("/") + 1);
			void load(fileView === "list" && name ? name : undefined);
		}

		/** 新建的位置：逐级浏览为当前目录；树形为焦点所在的目录或文件所在目录，缺省为工作区根。@returns {string} 工作区相对目录 */
		function createTarget() {
			if (fileView === "list") return folders.join("/") || ".";
			const row = treeFocus && content.querySelector(`.panel-tree .panel-file-row[data-path="${CSS.escape(treeFocus)}"]`);
			if (!row) return ".";
			if (row.dataset.kind === "folder") return treeFocus;
			return treeFocus.includes("/") ? treeFocus.slice(0, treeFocus.lastIndexOf("/")) : ".";
		}

		/**
		 * 在目录下新建文件或文件夹；新建的文件直接进入编辑。
		 * @param {string} directory 工作区相对目录，根为 "."
		 * @param {"file" | "directory"} kind 类型
		 * @returns {Promise<void>}
		 */
		async function createIn(directory, kind) {
			if (!selected) return;
			const owner = selected.id;
			let anchor = null;
			let depth = fileView === "tree" ? 0 : undefined;
			// 有附加目录时主目录也是树中的一行，新建行插在它下面。
			if (fileView === "tree" && (directory !== "." || roots.length)) {
				if (!expanded.has(directory)) await toggleFolder(directory, true);
				const control = content.querySelector(`.panel-tree .panel-file-row[data-path="${CSS.escape(directory)}"]`);
				anchor = control?.closest("li") ?? null;
				depth = Number(control?.style.getPropertyValue("--depth") || 0) + 1;
			}
			nameInput(anchor, {
				depth,
				label: kind === "file" ? "新文件名" : "新文件夹名",
				submit: async (name) => {
					const { path } = await host.createWorkspaceEntry(owner, directory, name, kind);
					if (directory !== ".") expanded.add(directory);
					if (kind === "directory") return afterChange(path);
					// 以点开头的文件不在文件树中显示，仍会打开编辑。
					if (fileView === "tree") {
						treeScroll = view.scrollTop;
						treeFocus = path;
					}
					folders = path.split("/");
					file = folders.pop();
					pendingEdit = path;
					view.focus({ preventScroll: true });
					void load();
				},
				cancel: () => view.focus({ preventScroll: true }),
			});
		}

		/** 原位改名，已展开的子目录随之换到新路径。@param {string} path 工作区相对路径 @returns {void} */
		function renameAt(path) {
			const control = content.querySelector(`.panel-file-row[data-path="${CSS.escape(path)}"]`);
			const item = control?.closest("li");
			if (!item || !selected) return;
			const owner = selected.id;
			const name = path.slice(path.lastIndexOf("/") + 1);
			const depth = control.style.getPropertyValue("--depth");
			item.hidden = true;
			nameInput(item, {
				depth: depth === "" ? undefined : Number(depth),
				value: name,
				label: `重命名 ${name}`,
				submit: async (value) => {
					const { path: renamed } = await host.renameWorkspaceEntry(owner, path, value);
					for (const open of [...expanded])
						if (open === path || open.startsWith(`${path}/`)) {
							expanded.delete(open);
							expanded.add(renamed + open.slice(path.length));
						}
					afterChange(renamed);
				},
				cancel: () => {
					item.hidden = false;
					control.focus();
				},
			});
		}

		/**
		 * 确认永久删除。
		 * @param {string} name 名称 @param {boolean} directory 是否为文件夹 @param {string} reason 为什么不能移到回收站
		 * @returns {Promise<boolean>} 用户是否确认
		 */
		const confirmPermanent = (name, directory, reason) =>
			menus.confirm(
				`永久删除「${name}」？`,
				`${reason}${directory ? "文件夹及其中的内容" : "文件"}删除后无法恢复。`,
				"永久删除",
				true,
			);

		/** 确认后移到回收站；没有回收站时确认后永久删除。@param {string} path 工作区相对路径 @param {boolean} directory 是否为文件夹 @returns {Promise<void>} */
		async function removeAt(path, directory) {
			if (!selected) return;
			const owner = selected.id;
			const name = path.slice(path.lastIndexOf("/") + 1);
			const current = () => selected?.id === owner;
			try {
				const recyclable = await host.workspaceEntryRecyclable(owner, path);
				if (!current()) return;
				const confirmed = await (recyclable
					? menus.confirm(
							`删除「${name}」？`,
							directory ? "文件夹及其中的内容将移到回收站。" : "文件将移到回收站。",
							"删除",
							true,
						)
					: confirmPermanent(name, directory, "WSL 与网络位置里的文件没有回收站。"));
				if (!confirmed || !current()) return;
				if (!(await host.trashWorkspaceEntry(owner, path, !recyclable))) {
					if (!current() || !(await confirmPermanent(name, directory, "系统没能把它移到回收站。")) || !current()) return;
					await host.trashWorkspaceEntry(owner, path, true);
				}
			} catch (error) {
				// 状态行在文件树末尾，列表长时看不到；用工作台的提示条说明。
				return menus.toast(message(error), { tone: "error" });
			}
			for (const open of [...expanded]) if (open === path || open.startsWith(`${path}/`)) expanded.delete(open);
			afterChange(path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
		}

		// 文件行上的 F2 改名、Delete 删除；搜索结果与同名候选不响应。
		content.addEventListener("keydown", (event) => {
			const row = event.target.closest?.(".panel-file-row[data-path]:not(.panel-search-hit)");
			if (!row || !selected || !["F2", "Delete"].includes(event.key) || isRoot(row.dataset.path)) return;
			if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
			event.preventDefault();
			if (event.key === "F2") renameAt(row.dataset.path);
			else void removeAt(row.dataset.path, row.dataset.kind === "folder");
		});

		newButton.addEventListener("click", () => {
			if (newMenu.matches(":popover-open")) return newMenu.hidePopover();
			menus.showMenu(newMenu, newButton);
		});
		newMenu.addEventListener("toggle", () =>
			newButton.setAttribute("aria-expanded", String(newMenu.matches(":popover-open"))),
		);
		newMenu.addEventListener("keydown", menus.menuNavigation);
		for (const [id, kind] of [
			["panel-new-file", "file"],
			["panel-new-folder", "directory"],
		])
			by(id).addEventListener("click", () => {
				newMenu.hidePopover();
				void createIn(createTarget(), kind);
			});
		by("panel-add-root").addEventListener("click", async () => {
			newMenu.hidePopover();
			if (!selected) return;
			const owner = selected.id;
			try {
				const added = await host.addWorkspaceFolder({ session: owner });
				if (!added || selected?.id !== owner) return;
				// 状态推送已重读文件树，这里展开新目录并把焦点放上去。
				treeFocus = `:${added.id}`;
				if (fileView === "tree") await toggleFolder(treeFocus, true);
			} catch (error) {
				menus.toast(message(error), { tone: "error" });
			}
		});

		/**
		 * 从工作区移除附加目录（不删除文件）。正在编辑其中的文件时先按离开确认处理。
		 * @param {string} path 附加目录的根「:<目录 ID>」
		 * @returns {void}
		 */
		function removeRoot(path) {
			if (!selected) return;
			const owner = selected;
			const run = async () => {
				try {
					await host.removeWorkspaceFolder(owner.workspaceId, path.slice(1), owner.id);
				} catch (error) {
					menus.toast(message(error), { tone: "error" });
				}
			};
			if (editing?.path.startsWith(`${path}/`)) leave(() => void run());
			else void run();
		}

		/** 是否为目录本身（主目录「.」或附加目录「:<目录 ID>」），没有重命名与删除。@param {string} path 工作区路径 @returns {boolean} */
		function isRoot(path) {
			return path === "." || /^:[a-f\d]{64}$/.test(path);
		}

		/** 工作区路径的显示形式：附加目录内为「目录名/…」。@param {string} path 工作区路径 @returns {string} */
		function rootLabel(path) {
			return window.flowerUI.rootLabel(path, roots);
		}

		function renderDirectory(result, restoreName) {
			for (const entry of result.entries) entries.set(entry.name, entry);
			pageOffset += result.entries.length;
			const list = element("ul", "panel-file-list");
			let restore;
			const ordered = [...entries.values()].sort((a, b) =>
				a.kind === b.kind ? collator.compare(a.name, b.name) : a.kind === "directory" ? -1 : 1,
			);
			// 逐级浏览时附加目录列在主目录顶层的最前面。
			if (!folders.length)
				for (const root of roots) {
					const row = fileRow({ name: root.label, kind: "directory" }, `:${root.id}`);
					row.firstChild.append(element("small", "panel-root-note", "附加目录"));
					list.append(row);
				}
			for (const entry of ordered) {
				const row = fileRow(entry, [...folders, entry.name].join("/"));
				list.append(row);
				if (entry.name === restoreName) restore = row.firstChild;
			}
			content.replaceChildren(list);
			if (!entries.size && (folders.length || !roots.length)) status(emptyText(!folders.length));
			if (result.truncated && result.entries.length) {
				const more = button("显示更多", () => void load(undefined, true), "quiet panel-more");
				content.append(more);
			}
			if (document.activeElement === view) restore?.focus();
		}

		/**
		 * 点文件行：树形中目录原地展开或折叠、文件打开预览；逐级浏览时进入目录或预览。
		 * @param {{name: string, kind: string}} entry 目录项
		 * @param {string} path 工作区相对路径
		 * @returns {Promise<void>}
		 */
		async function openEntry(entry, path) {
			const directory = entry.kind === "directory";
			if (fileView === "tree") {
				if (directory) return toggleFolder(path, !expanded.has(path));
				treeScroll = view.scrollTop;
				treeFocus = path;
				folders = path.split("/").slice(0, -1);
			} else if (directory) folders = path.split("/");
			if (!directory) file = entry.name;
			view.focus({ preventScroll: true });
			await load();
		}

		/**
		 * 读取树中一个目录的一页条目，续读时追加；结果过期（换会话、刷新）时丢弃。
		 * @param {string} path 目录，根目录为 "."
		 * @param {boolean} [more] 是否续读下一页
		 * @returns {Promise<void>}
		 */
		async function readDirectory(path, more = false) {
			const stamp = revision;
			const owner = selected?.id;
			const current = treeEntries.get(path);
			const offset = more ? current.entries.length : 0;
			treeEntries.set(path, { entries: more ? current.entries : [], truncated: false, loading: true });
			try {
				const result = await host.listWorkspaceEntries(owner, path, offset);
				if (stamp !== revision) return;
				const previous = more ? current.entries : [];
				treeEntries.set(path, { entries: [...previous, ...result.entries], truncated: result.truncated });
			} catch (error) {
				if (stamp !== revision) return;
				// 刷新后已不存在的子目录直接收起；根目录或其他错误原位显示，可重试。
				if (path !== "." && /不存在|已被移动/.test(message(error))) {
					expanded.delete(path);
					treeEntries.delete(path);
				} else treeEntries.set(path, { entries: [], truncated: false, error: message(error) });
			}
		}

		/** 展开或折叠目录，首次展开时读取。@param {string} path 目录 @param {boolean} open 是否展开 @returns {Promise<void>} */
		async function toggleFolder(path, open) {
			treeFocus = path;
			if (!open) {
				expanded.delete(path);
				return drawTree();
			}
			expanded.add(path);
			if (treeEntries.has(path) && !treeEntries.get(path).error) return drawTree();
			const stamp = revision;
			treeEntries.set(path, { entries: [], truncated: false, loading: true });
			drawTree();
			await readDirectory(path);
			if (stamp === revision) drawTree();
		}

		/** 树中的说明行：读取中、空目录、读取失败（可重试）。 */
		function treeNote(text, depth, retry) {
			const row = element("li", "panel-tree-note");
			row.setAttribute("role", "none");
			row.style.setProperty("--depth", String(depth));
			row.append(element("span", "", text));
			if (retry) row.append(button("重试", retry, "quiet panel-tree-retry"));
			return row;
		}

		/** 按已展开的目录与读取结果重绘文件树，并把焦点放回刚操作的行。@returns {void} */
		function drawTree() {
			if (mode !== "files" || fileView !== "tree" || file || choices || attachment) return;
			const root = treeEntries.get(".");
			const tree = element("ul", "panel-file-list panel-tree");
			tree.setAttribute("role", "tree");
			tree.setAttribute("aria-label", selected?.workspace ?? "工作区文件");
			const append = (dir, depth) => {
				const state = treeEntries.get(dir);
				for (const entry of state.entries) {
					const path = dir === "." ? entry.name : `${dir}/${entry.name}`;
					tree.append(fileRow(entry, path, depth));
					if (entry.kind !== "directory" || !expanded.has(path)) continue;
					const child = treeEntries.get(path);
					if (!child || child.loading) tree.append(treeNote("正在读取…", depth + 1));
					else if (child.error) tree.append(treeNote(child.error, depth + 1, () => void toggleFolder(path, true)));
					else {
						append(path, depth + 1);
						if (!child.entries.length) tree.append(treeNote("空目录", depth + 1));
					}
				}
				if (state.truncated) {
					const row = treeNote("", depth);
					row.replaceChildren(
						button(
							"显示更多",
							async () => {
								const stamp = revision;
								await readDirectory(dir, true);
								if (stamp === revision) drawTree();
							},
							"quiet panel-more",
						),
					);
					tree.append(row);
				}
			};
			// 有附加目录时顶层依次是主目录与各附加目录，各自可折叠；没有时与单目录相同，直接列出主目录的条目。
			const appendRoot = (path, label) => {
				tree.append(fileRow({ name: label, kind: "directory" }, path, 0));
				if (!expanded.has(path)) return;
				const state = treeEntries.get(path);
				if (!state || state.loading) return tree.append(treeNote("正在读取…", 1));
				if (state.error) {
					const note = treeNote(state.error, 1, () => void toggleFolder(path, true));
					if (path !== ".") note.append(button("移除", () => removeRoot(path), "quiet panel-tree-retry"));
					return tree.append(note);
				}
				append(path, 1);
				if (!state.entries.length) tree.append(treeNote("空目录", 1));
			};
			if (roots.length) {
				appendRoot(".", selected?.workspace ?? "工作区");
				for (const item of roots) appendRoot(`:${item.id}`, item.label);
			} else if (root && !root.loading && !root.error) append(".", 0);
			const focused = content.contains(document.activeElement) || document.activeElement === view;
			content.replaceChildren(tree);
			if (roots.length) status();
			else if (root?.error) status(root.error, true);
			else if (root && !root.loading && !root.entries.length) status(emptyText(true));
			if (focused && treeFocus)
				tree.querySelector(`.panel-file-row[data-path="${CSS.escape(treeFocus)}"]`)?.focus({ preventScroll: true });
		}

		/** 读取根目录与所有已展开的目录后绘制文件树（首次进入与刷新）。@param {number} stamp 本次读取的版本 @returns {Promise<void>} */
		async function renderTree(stamp) {
			treeEntries.clear();
			await readDirectory(".");
			// 由浅到深逐层读取，父目录消失时其下的已展开目录随之丢弃。
			for (const path of [...expanded].sort((a, b) => a.split("/").length - b.split("/").length)) {
				if (stamp !== revision) return;
				if (path === ".") continue;
				// 已移除的附加目录不再读取。
				if (path.startsWith(":") && !roots.some(({ id }) => path === `:${id}` || path.startsWith(`:${id}/`))) {
					expanded.delete(path);
					continue;
				}
				const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ".";
				if (parent === "." || expanded.has(parent)) await readDirectory(path);
				else expanded.delete(path);
			}
			if (stamp !== revision) return;
			status();
			drawTree();
			view.scrollTop = treeScroll;
		}

		// 树形的键盘操作：↑↓ Home End 移动，→ 展开或进入子项，← 折叠或回到上级。
		content.addEventListener("keydown", (event) => {
			const row = event.target.closest?.(".panel-tree .panel-file-row");
			if (!row || !["ArrowDown", "ArrowUp", "ArrowRight", "ArrowLeft", "Home", "End"].includes(event.key)) return;
			event.preventDefault();
			const rows = [...content.querySelectorAll(".panel-tree .panel-file-row")];
			const index = rows.indexOf(row);
			const path = row.dataset.path;
			const directory = row.hasAttribute("aria-expanded");
			const open = row.getAttribute("aria-expanded") === "true";
			// 有附加目录时主目录顶层条目的上级是主目录那一行。
			const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : roots.length && !isRoot(path) ? "." : "";
			if (event.key === "ArrowRight" && directory && !open) return void toggleFolder(path, true);
			if (event.key === "ArrowLeft" && open) return void toggleFolder(path, false);
			const target = {
				ArrowDown: rows[index + 1],
				ArrowUp: rows[index - 1],
				Home: rows[0],
				End: rows.at(-1),
				ArrowRight: open ? rows[index + 1] : undefined,
				ArrowLeft: parent
					? content.querySelector(`.panel-tree .panel-file-row[data-path="${CSS.escape(parent)}"]`)
					: undefined,
			}[event.key];
			if (target) {
				treeFocus = target.dataset.path;
				target.focus();
			}
		});

		const collapseTree = by("panel-collapse-tree");
		const viewToggle = by("panel-file-view");
		collapseTree.addEventListener("click", () => {
			expanded.clear();
			treeFocus = "";
			drawTree();
		});
		viewToggle.addEventListener("click", () => {
			fileView = fileView === "tree" ? "list" : "tree";
			try {
				localStorage.setItem("flower.workspace-panel.files-view", fileView);
			} catch {
				/* 只在本次运行内切换。 */
			}
			folders = [];
			file = "";
			choices = undefined;
			treeScroll = 0;
			viewToggle.focus({ preventScroll: true });
			void load();
		});

		function setMode(next) {
			mode = next;
			// 子代理记录与伙伴往来都从后台任务一侧打开，页签停在「后台任务」。
			const tab = mode === "subagent" || mode === "delegate" ? "tasks" : mode;
			for (const [key, entry] of registered) {
				entry.button.setAttribute("aria-pressed", String(key === tab));
				if (entry.container) entry.container.hidden = key !== mode;
			}
			const sideTab = registered.get("side");
			if (sideTab) sideTab.button.hidden = !sideVisible;
			view.hidden = !["files", "git"].includes(mode);
			by("side-chat-view").hidden = mode !== "side";
			nativeView.hidden = !["terminal", "browser"].includes(mode);
			tasksView.hidden = mode !== "tasks";
			by("subagent-view").hidden = mode !== "subagent";
			by("delegation-view").hidden = mode !== "delegate";
		}
		/**
		 * 切到登记过的页签并按需打开右栏。当前是插件页签且它不肯放手（如有未保存的修改）时不切；文件编辑中的离开确认照旧。
		 * @param {string} key 页签 id @param {unknown} [context] 交给插件页签 show 的上下文
		 * @returns {Promise<boolean>} 页签未登记或被拒绝时为 false
		 */
		async function openTab(key, context) {
			if (!registered.has(key)) return false;
			// 已在这个页签：只打开右栏或换上下文，不过离开确认。
			if (key === mode) {
				// 换上下文：先 hide 再按新上下文 show，保持成对。
				if (context !== undefined && registered.get(key).mounted) {
					tabContext = context;
					if (shownTab === key) {
						shownTab = undefined;
						registered.get(key).mounted.hide?.();
					}
				}
				if (panel.hidden) display(true);
				else if (!editing) void load();
				return true;
			}
			let opened = false;
			const done = await leave(() => {
				// 确认期间目标页签可能已被停用。
				if (!registered.has(key)) return;
				if (key === "git" && mode !== "git") repositories = undefined;
				tabContext = context;
				setMode(key);
				if (panel.hidden) display(true);
				else void load();
				opened = true;
			});
			return done && opened;
		}

		/**
		 * 插件页签的 show/hide 按实际显示状态成对调用：右栏收起、管理页挂起或切走时 hide，重新可见时 show。
		 * 打开时带的上下文只交给这一次 show。
		 * @returns {void}
		 */
		function syncPluginTab() {
			const custom = registered.get(mode);
			const visible = custom?.mounted && !panel.hidden && !suspended ? mode : undefined;
			if (shownTab === visible) return;
			if (shownTab) registered.get(shownTab)?.mounted?.hide?.();
			shownTab = visible;
			if (!visible) return;
			const context = tabContext;
			tabContext = undefined;
			custom.mounted.show?.(context);
		}

		function renderTabs() {
			tabBar.replaceChildren(...[...registered.values()].sort((a, b) => a.order - b.order).map(({ button }) => button));
		}

		window.flowerPlugins.registry("panel", ({ id, title, icon: iconName, order, builtin, mount }) => {
			if (typeof id !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id))
				throw new Error("页签 id 只能用小写字母、数字与连字符");
			if (registered.has(id) || (!builtin && ["subagent", "delegate"].includes(id)))
				throw new Error(`页签「${id}」已登记`);
			if (builtin && !builtinTabs.has(id)) throw new Error(`没有内置页签「${id}」`);
			if (by(`panel-${id}`)) throw new Error(`页签 id「${id}」与页面里已有的元素 panel-${id} 重名`);
			const label = String(title || id);
			const tabButton = element("button", "button");
			tabButton.type = "button";
			tabButton.id = `panel-${id}`;
			tabButton.dataset.part = "panel-tab";
			tabButton.dataset.id = id;
			tabButton.title = label;
			tabButton.setAttribute("aria-label", label);
			tabButton.setAttribute("aria-pressed", "false");
			tabButton.append(icon(iconName ?? "sparkle"), element("span", "", label));
			tabButton.onclick = () => void openTab(id);
			const entry = { id, title: label, order: Number(order) || 0, button: tabButton, builtin: Boolean(builtin) };
			if (!builtin) {
				entry.container = element("section", "panel-plugin-view");
				entry.container.dataset.tab = id;
				entry.container.hidden = true;
				entry.container.tabIndex = -1;
				entry.container.setAttribute("aria-label", label);
				panel.append(entry.container);
				try {
					entry.mounted = mount?.(entry.container) ?? {};
				} catch (error) {
					entry.container.remove();
					throw error;
				}
			}
			registered.set(id, entry);
			renderTabs();
			setMode(mode);
			return {
				// 停用时正在显示：插件页签先过自己的 release，内置页签过文件编辑的离开确认。
				release: async () => mode !== id || (entry.mounted?.release ? entry.mounted.release() : release()),
				dispose() {
					const shown = shownTab === id;
					if (shown) shownTab = undefined;
					registered.delete(id);
					tabButton.remove();
					// 插件的 hide、dispose 抛错时，容器回收与回到文件页照常做完，错误交给内核记告警。
					try {
						if (shown) entry.mounted?.hide?.();
						entry.mounted?.dispose?.();
					} finally {
						entry.container?.remove();
						// 停用终端页签即结束正在运行的终端，不让它在看不见处继续运行。
						if (id === "terminal") native.close();
						if (mode === id) {
							setMode("files");
							void load();
						}
					}
				},
			};
		});

		function breadcrumbs() {
			location.replaceChildren();
			if (!selected) return;
			// Git 页的位置（仓库、分支或文件名）由 renderGit 写入。
			if (mode === "git") return;
			// 每一节带点击后保留的目录层数；附加目录里以目录名代替「工作区名 › :<目录 ID>」两节。
			const extra = folders[0]?.startsWith(":") ? roots.find(({ id }) => folders[0] === `:${id}`) : undefined;
			const parts = attachment
				? [["对话附件"], [file]]
				: choices && !file
					? [[selected.workspace], [`名为 ${choices.name} 的文件`]]
					: [
							extra ? [extra.label, 1] : [selected.workspace, 0],
							...folders.slice(extra ? 1 : 0).map((part, index) => [part, index + (extra ? 2 : 1)]),
							[file],
						].filter(([part]) => part);
			location.title = parts.map(([part]) => part).join(" / ");
			for (const [index, [part, depth]] of parts.entries()) {
				if (index) location.append(element("span", "crumb-separator", "›"));
				if (index === parts.length - 1 || attachment || mode === "git" || fileView === "tree")
					location.append(element("span", "crumb", part));
				else
					location.append(
						button(
							part,
							() =>
								leave(() => {
									choices = undefined;
									folders = folders.slice(0, depth);
									file = "";
									view.focus();
									void load();
								}),
							"crumb-link",
						),
					);
			}
		}

		const gitLabels = { M: "修改", A: "新增", "?": "新增", D: "删除", T: "类型变化", U: "冲突" };
		const repoKinds = { workspace: "工作区", folder: "附加目录", submodule: "子模块", nested: "独立仓库" };

		/** Git 页工具条左侧：仓库切换、分支切换与变更数。 */
		function gitLocation(result, sync) {
			location.replaceChildren();
			const list = repositories?.repositories ?? [];
			const current = list.find((item) => item.path === gitRepo);
			const picker = button("", () => {}, "quiet git-repo");
			picker.id = "git-repo";
			picker.append(icon("git"), element("strong", "", current?.name ?? selected.workspace));
			if (list.length > 1) {
				picker.setAttribute("aria-haspopup", "menu");
				picker.setAttribute("aria-expanded", "false");
				picker.append(icon("chevron"));
				picker.title = "切换仓库";
				picker.addEventListener("click", () => openRepoMenu(picker));
			} else picker.disabled = true;
			const branch = button("", () => void openBranchMenu(branch), "quiet git-branch");
			branch.id = "git-branch";
			const detached = sync.head ? `分离于 ${sync.head.slice(0, 7)}` : "不在分支上";
			branch.append(
				icon("branch"),
				element("span", "git-branch-name", sync.error ? result.branch : (sync.branch ?? detached)),
			);
			if (sync.error || gitOperation?.key === gitKey()) branch.disabled = true;
			else {
				branch.append(icon("chevron"));
				branch.title = "切换分支";
				branch.setAttribute("aria-haspopup", "menu");
				branch.setAttribute("aria-expanded", "false");
			}
			location.append(picker, branch, element("span", "git-total", `${result.total} 项变更`));
			location.title = "";
		}

		/** 拉取被停用的原因：Main 给出的仓库原因优先，其次是工作区里 Agent 正在运行。 */
		function pullBlocked() {
			return gitState?.blocked?.pull || (workspaceBusy ? busyText : "");
		}

		function switchBlocked() {
			return gitState?.blocked?.switch || (workspaceBusy ? busyText : "") || (gitOperation ? otherText : "");
		}

		/**
		 * Git 页同步行：分支与上游、领先落后、拉取与推送。停用时写明原因，进行中可取消，结果与失败说明显示一次。
		 * @param {object} sync gitSync 的结果，读取失败时为 { error }
		 * @param {string} key 会话与仓库
		 * @returns {void}
		 */
		function renderSync(sync, key) {
			const row = element("div", "git-sync-row");
			row.id = "git-sync";
			const line = element("div", "git-sync-line");
			const track = element("span", "git-sync-track");
			const actions = element("span", "git-sync-actions");
			const note = element("p", "feedback git-sync-note");
			note.id = "git-sync-note";
			note.setAttribute("role", "status");
			line.append(track);
			row.append(line, note);
			content.append(row);
			if (sync.error) return feedback(note, sync.error, "error");
			if (!sync.branch) track.textContent = "当前不在分支上";
			else if (!sync.remotes) track.textContent = "这个仓库没有远程";
			else {
				track.append(element("strong", "", sync.branch));
				if (sync.upstream) track.append(element("span", "git-sync-arrow", "→"), element("span", "", sync.upstream));
				else track.append(element("span", "git-sync-none", "还没有上游"));
				if (sync.upstream && (sync.ahead || sync.behind)) {
					const counts = element(
						"span",
						"git-sync-counts",
						[sync.ahead && `领先 ${sync.ahead}`, sync.behind && `落后 ${sync.behind}`].filter(Boolean).join(" · "),
					);
					counts.title = `相对于上次获取的 ${sync.upstream}`;
					line.append(counts);
				}
				line.append(actions);
				if (gitOperation?.key === key) markRunning(gitOperation.kind);
				else {
					if (sync.upstream) {
						const pull = button("", () => void runSync("pull"), "secondary git-sync-action");
						pull.id = "git-pull";
						pull.append(icon("pull"), element("span", "", "拉取"));
						actions.append(pull);
					}
					// 有多个远程、分支又没有上游时无法确定推送目标，只写原因。
					if (sync.remote) {
						const label = sync.upstream ? "推送" : `推送到 ${sync.remote}`;
						const push = button("", () => void runSync("push"), "secondary git-sync-action");
						push.id = "git-push";
						push.append(icon("push"), element("span", "", label));
						actions.append(push);
					} else feedback(note, sync.blocked.push);
					for (const control of actions.children) {
						control.title = control.textContent;
						control.setAttribute("aria-label", control.textContent);
					}
					syncControls();
				}
			}
			if (gitNotice?.key !== key) return;
			const { text, error, output, terminal } = gitNotice;
			gitNotice = undefined;
			const result = element("div", "git-sync-result");
			const outcome = element("p", "feedback");
			outcome.id = "git-sync-result";
			outcome.setAttribute("role", error ? "alert" : "status");
			feedback(outcome, text, error ? "error" : "neutral");
			result.append(outcome);
			if (terminal) {
				const open = button("打开终端", () => by(tabs.terminal).click(), "quiet panel-status-action");
				open.id = "git-sync-terminal";
				outcome.append(" ", open);
			}
			if (output) {
				const details = element("details", "git-sync-output");
				details.append(element("summary", "", "Git 输出"), element("pre", "", output));
				result.append(details);
			}
			row.append(result);
		}

		/** 按运行状态与仓库原因更新拉取、推送按钮与原因说明；分支菜单打开时一并刷新。 */
		function syncControls() {
			const pull = by("git-pull");
			const push = by("git-push");
			const note = by("git-sync-note");
			if (note && (pull || push)) {
				// 另一个仓库的拉取或推送还没结束（Main 同一时间只允许一个）。
				const other = gitOperation ? otherText : "";
				if (pull) pull.disabled = Boolean(other || pullBlocked());
				if (push) push.disabled = Boolean(other || gitState?.blocked?.push);
				// 同一原因（如 LFS）同时停用两项时只写一次。
				const reasons = new Set([other, pull ? pullBlocked() : "", push ? gitState?.blocked?.push : ""].filter(Boolean));
				feedback(note, [...reasons].join(" "));
			}
			if (branchMenu.matches(":popover-open")) renderBranches();
		}

		/** 进行中：按钮换成「取消」，提交、暂存与分支切换停用，直到操作结束后重读。 */
		function markRunning(kind) {
			const actions = content.querySelector(".git-sync-actions");
			const cancel = button("取消", () => void host.gitCancel().catch(() => {}), "quiet git-sync-action");
			cancel.id = "git-sync-cancel";
			actions?.replaceChildren(cancel);
			const note = by("git-sync-note");
			if (note) feedback(note, kind === "pull" ? "正在拉取…" : "正在推送…");
			for (const control of content.querySelectorAll("#git-commit, .git-stage")) control.disabled = true;
			const branch = by("git-branch");
			if (branch) branch.disabled = true;
		}

		/** 拉取或推送；结果记为一次性提示后重读 Git 页。推送在 Main 弹确认框，取消时只恢复按钮。 */
		async function runSync(kind) {
			if (gitOperation) return;
			const key = gitKey();
			const id = selected.id;
			const repo = gitRepo;
			gitOperation = { kind, key };
			markRunning(kind);
			let result;
			try {
				result = await (kind === "pull" ? host.gitPull(id, repo) : host.gitPush(id, repo));
			} catch (error) {
				result = { ok: false, message: message(error) };
			}
			gitOperation = undefined;
			if (result) gitNotice = { key, ...describeSync(kind, result) };
			if (gitKey() !== key || mode !== "git" || change) {
				// 已切到别的仓库或会话：那里因本次操作停用的按钮与分支菜单恢复可用。
				syncControls();
				return;
			}
			if (result?.ok) repositories = undefined;
			void load();
		}

		function describeSync(kind, result) {
			if (!result.ok)
				return {
					text: result.message,
					error: result.reason !== "cancelled",
					output: result.output,
					terminal: ["diverged", "dirty", "auth", "timeout"].includes(result.reason),
				};
			if (kind === "pull")
				return {
					text:
						result.status === "current" ? "已是最新。" : `已拉取 ${result.commits} 个提交，更新了 ${result.files} 个文件。`,
				};
			const target = `${result.remote}/${result.destination.replace(/^refs\/heads\//, "")}`;
			return {
				text: result.setUpstream ? `已推送到 ${target}，并设为上游。` : `已推送 ${result.total} 个提交到 ${target}。`,
			};
		}

		/** 打开分支菜单：先读取分支清单再弹出，免得弹出后高度变化。 */
		async function openBranchMenu(trigger) {
			if (branchMenu.matches(":popover-open")) return branchMenu.hidePopover();
			const key = gitKey();
			trigger.disabled = true;
			try {
				branches = await host.gitBranches(selected.id, gitRepo);
			} catch (error) {
				status(message(error), true);
				return;
			} finally {
				trigger.disabled = false;
			}
			if (gitKey() !== key || !trigger.isConnected) return;
			const filter = element("input");
			filter.id = "git-branch-filter";
			filter.type = "search";
			filter.maxLength = 255;
			filter.autocomplete = "off";
			filter.spellcheck = false;
			filter.placeholder = "筛选或新建分支";
			filter.setAttribute("aria-label", "筛选或新建分支");
			filter.setAttribute("aria-controls", "git-branch-list");
			const note = element("p", "feedback git-branch-note");
			note.id = "git-branch-note";
			note.setAttribute("role", "status");
			const list = element("div", "git-branch-list");
			list.id = "git-branch-list";
			list.setAttribute("role", "menu");
			list.setAttribute("aria-label", "分支");
			list.addEventListener("keydown", menus.menuNavigation);
			window.flowerUI.softScroll(list);
			filter.addEventListener("input", renderBranches);
			filter.addEventListener("keydown", (event) => {
				if (event.key === "ArrowDown") {
					event.preventDefault();
					list.querySelector("button")?.focus();
				} else if (event.key === "Enter" && !event.isComposing && filter.value.trim()) {
					event.preventDefault();
					// 完全同名的分支优先，其次是第一项（新建或第一个包含匹配）。
					(list.querySelector("[data-exact]") ?? list.querySelector("button"))?.click();
				}
			});
			branchMenu.replaceChildren(filter, note, list);
			branchMenu.trigger = trigger;
			renderBranches();
			menus.showMenu(branchMenu, trigger);
			filter.focus();
		}

		/** 按筛选文字列出本地与远程分支，每组最多 50 个；没有同名分支时第一项是新建。 */
		function renderBranches() {
			const filter = by("git-branch-filter");
			const list = by("git-branch-list");
			const note = by("git-branch-note");
			if (!filter || !branches) return;
			const text = filter.value.trim();
			const lower = text.toLowerCase();
			const blocked = switchBlocked();
			if (!note.dataset.busy) feedback(note, blocked);
			const item = (kind, name, label, detail, checked) => {
				const choice = button("", () => void chooseBranch(kind, name), "quiet git-branch-option");
				choice.setAttribute("role", kind === "create" ? "menuitem" : "menuitemradio");
				if (kind !== "create") choice.setAttribute("aria-checked", String(checked));
				choice.dataset.kind = kind;
				choice.dataset.name = name;
				if (blocked && !checked) choice.setAttribute("aria-disabled", "true");
				const title = element("span", "git-branch-label");
				title.append(element("span", "", label));
				if (detail) title.append(element("small", "", detail));
				choice.append(icon(kind === "create" ? "plus" : "branch"), title);
				if (checked) choice.append(icon("check"));
				return choice;
			};
			const groups = [];
			// 本地名、远程完整名（origin/x）或远程短名（x）与输入完全相同即为同名，排在组首，Enter 选它，也不再提供新建。
			const exact = (kind, entry) => entry.name === text || (kind === "remote" && entry.branch === text);
			const exists =
				branches.local.some((entry) => exact("local", entry)) || branches.remote.some((entry) => exact("remote", entry));
			if (text && !exists) groups.push(item("create", text, `新建分支 ${text}`, "从当前位置新建并切换"));
			for (const [kind, title, entries] of [
				["local", "本地分支", branches.local],
				["remote", "远程分支", branches.remote],
			]) {
				const matched = entries
					.filter(({ name }) => name.toLowerCase().includes(lower))
					.sort((left, right) => Number(exact(kind, right)) - Number(exact(kind, left)));
				if (!matched.length) continue;
				const group = element("div", "git-branch-group");
				group.setAttribute("role", "group");
				group.setAttribute("aria-label", title);
				const heading = element("p", "git-branch-heading", title);
				heading.setAttribute("aria-hidden", "true");
				group.append(heading);
				for (const entry of matched.slice(0, 50)) {
					const choice = item(
						kind,
						entry.name,
						entry.name,
						kind === "local" ? entry.upstream : "在本地建同名分支并跟踪它",
						kind === "local" && entry.name === branches.current,
					);
					if (text && exact(kind, entry)) choice.dataset.exact = "";
					group.append(choice);
				}
				if (matched.length > 50)
					group.append(element("p", "git-branch-more", `还有 ${matched.length - 50} 个，输入名称筛选`));
				groups.push(group);
			}
			if (!groups.length) groups.push(element("p", "git-branch-more", "没有匹配的分支"));
			list.replaceChildren(...groups);
		}

		/** 切换或新建分支。Agent 运行中、LFS 或正在合并时 Main 也会拒绝，这里只做提示。 */
		async function chooseBranch(kind, name) {
			const note = by("git-branch-note");
			if (kind === "local" && name === branches?.current) return branchMenu.hidePopover();
			if (switchBlocked() || note.dataset.busy) return;
			const key = gitKey();
			note.dataset.busy = "true";
			feedback(note, kind === "create" ? "正在新建分支…" : "正在切换分支…");
			try {
				const done = await host.gitSwitch(selected.id, { kind, name }, gitRepo);
				if (gitKey() !== key) return;
				branchMenu.hidePopover();
				repositories = undefined;
				change = undefined;
				gitNotice = { key, text: `已切换到 ${done.branch}。` };
				void load();
			} catch (error) {
				feedback(note, message(error), "error");
			} finally {
				delete note.dataset.busy;
			}
		}
		branchMenu.addEventListener("toggle", () =>
			branchMenu.trigger?.setAttribute("aria-expanded", String(branchMenu.matches(":popover-open"))),
		);

		function openRepoMenu(trigger) {
			if (repoMenu.matches(":popover-open")) return repoMenu.hidePopover();
			repoMenu.replaceChildren(
				...repositories.repositories.map((item) => {
					const choice = button("", () => {}, "quiet");
					choice.setAttribute("role", "menuitemradio");
					choice.setAttribute("aria-checked", String(item.path === gitRepo));
					choice.dataset.repo = item.path;
					const name = element("span", "git-repo-option");
					name.append(
						element("span", "", item.name),
						element("small", "", [repoKinds[item.kind], item.branch, item.moved && "有新提交"].filter(Boolean).join(" · ")),
					);
					choice.append(icon("git"), name, element("span", "git-repo-count", String(item.changes)));
					return choice;
				}),
			);
			repoMenu.trigger = trigger;
			menus.showMenu(repoMenu, trigger);
			repoMenu.querySelector('[aria-checked="true"]')?.focus();
		}
		repoMenu.addEventListener("toggle", () =>
			repoMenu.trigger?.setAttribute("aria-expanded", String(repoMenu.matches(":popover-open"))),
		);
		repoMenu.addEventListener("keydown", menus.menuNavigation);
		repoMenu.addEventListener("click", (event) => {
			const choice = event.target.closest("[data-repo]");
			if (!choice) return;
			repoMenu.hidePopover();
			switchRepo(choice.dataset.repo);
		});

		function switchRepo(path) {
			gitRepo = path;
			change = undefined;
			view.focus({ preventScroll: true });
			void load();
		}

		/** 文件路径一行显示：目录灰色在前（过长时从开头省略），文件名在后始终完整。 */
		function gitPath(path) {
			const parts = path.split("/");
			const name = parts.pop();
			const wrapper = element("span", "git-path");
			if (parts.length) {
				const directory = element("span", "git-dir");
				// rtl 让省略号出现在开头，bdi 保持路径本身从左到右排列。
				directory.append(element("bdi", "", `${parts.join("/")}/`));
				wrapper.append(directory);
			}
			wrapper.append(element("span", "git-name", name));
			return wrapper;
		}

		async function renderDifference(stamp) {
			location.replaceChildren(
				element("strong", "", change.path.split("/").pop()),
				element("span", "git-total", change.group === "staged" ? "已暂存的更改" : "工作区更改"),
			);
			location.title = change.path;
			const result = await host.gitDifference(selected.id, change.path, change.group, gitRepo);
			if (stamp !== revision) return;
			status();
			if (result.preview) return renderPreview(result.preview, stamp);
			if (result.binary) return status("二进制文件已变化。");
			if (result.tooLarge) {
				status("文件超过 1 MiB，无法对照差异。");
				statusAction("用编辑器打开", () => void openWith(preferredOpener()));
				return;
			}
			showDiff(change.path, result.original, result.modified);
		}

		async function renderGit(stamp) {
			if (change) return renderDifference(stamp);
			repositories ??= await host.gitRepositories(selected.id).catch(() => ({ repositories: [] }));
			if (stamp !== revision) return;
			// 工作区本身不在仓库中时，直接显示下面的第一个仓库。
			if (!gitRepo && !repositories.repositories.some((item) => item.path === "") && repositories.repositories.length)
				gitRepo = repositories.repositories[0].path;
			const [result, sync] = await Promise.all([
				host.gitChanges(selected.id, gitRepo),
				host.gitSync(selected.id, gitRepo).catch((error) => ({ error: message(error) })),
			]);
			if (stamp !== revision) return;
			if (!result.repository) {
				if (!selected.direct) return status("当前工作区不在 Git 仓库中。");
				status("直接对话没有代码仓库。要用 Git，请选一个工作区，或把仓库所在的文件夹加进这条对话。");
				return statusAction("选择工作区…", (event) => menus.pickWorkspace(event.currentTarget));
			}
			status();
			gitState = sync.error ? undefined : sync;
			gitLocation(result, sync);
			const staged = result.entries.filter((entry) => entry.group === "staged");
			const key = gitKey();
			const locked = gitOperation?.key === key;
			renderSync(sync, key);
			// 页顶提交框：Ctrl+Enter 提交，Main 仍弹系统确认框。
			const box = element("div", "git-commit");
			const draft = element("textarea");
			draft.id = "git-commit-message";
			draft.rows = 2;
			draft.maxLength = 1000;
			draft.placeholder = "提交说明（Ctrl+Enter 提交）";
			draft.setAttribute("aria-label", "提交说明");
			draft.value = commitDrafts.get(key) ?? "";
			draft.addEventListener("input", () => commitDrafts.set(key, draft.value));
			const note = element(
				"p",
				"feedback git-commit-note",
				staged.length ? `将提交已暂存的 ${staged.length} 个文件` : "没有已暂存的文件",
			);
			note.id = "git-commit-status";
			note.setAttribute("role", "status");
			const commit = button("提交", () => void submit(), "primary");
			commit.id = "git-commit";
			commit.disabled = !staged.length || locked;
			const row = element("div", "git-commit-row");
			row.append(note, commit);
			box.append(draft, row);
			content.append(box);
			async function submit() {
				const text = draft.value.trim();
				if (!staged.length || commit.disabled || gitOperation) return;
				if (!text) {
					feedback(note, "写一句提交说明。", "error");
					return draft.focus();
				}
				commit.disabled = true;
				feedback(note, "");
				try {
					const done = await host.gitCommit(selected.id, text, gitRepo);
					if (!done || stamp !== revision) return;
					commitDrafts.delete(key);
					repositories = undefined;
					await load();
					status(`已提交 ${done.commit.slice(0, 10)}。`);
				} catch (error) {
					if (stamp === revision) feedback(note, message(error), "error");
				} finally {
					if (stamp === revision) commit.disabled = Boolean(gitOperation);
				}
			}
			draft.addEventListener("keydown", (event) => {
				if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing) {
					event.preventDefault();
					void submit();
				}
			});
			if (!result.total) status("这个仓库没有变更。");
			for (const [group, title] of [
				["staged", "已暂存"],
				["working", "未暂存"],
			]) {
				const rows = result.entries.filter((entry) => entry.group === group);
				if (!rows.length) continue;
				const heading = element("h3", "git-group", title);
				heading.append(element("small", "", String(rows.length)));
				content.append(heading);
				for (const entry of rows) {
					const label = gitLabels[entry.code] ?? entry.label;
					const open = button(
						"",
						() => {
							change = entry;
							view.focus();
							void load();
						},
						"git-row",
					);
					open.title = entry.path;
					open.setAttribute("aria-label", `${title}：${entry.path}，${label}`);
					open.dataset.code = entry.code;
					open.append(icon("document"), gitPath(entry.path), element("span", "git-state", label));
					const action = group === "staged" ? "unstage" : "stage";
					const name = group === "staged" ? "取消暂存" : "暂存";
					const write = button(
						"",
						async () => {
							if (stamp !== revision || gitOperation) return;
							write.disabled = true;
							try {
								await host.gitStage(selected.id, entry.path, action, gitRepo);
								if (stamp === revision) await load();
							} catch (error) {
								if (stamp !== revision) return;
								write.disabled = false;
								status(message(error), true);
							}
						},
						"icon-button git-stage",
					);
					write.append(icon(group === "staged" ? "minus" : "plus"));
					write.disabled = locked;
					write.title = name;
					write.setAttribute("aria-label", `${name}：${entry.path}`);
					const item = element("div", "git-operation-row");
					item.append(open, write);
					content.append(item);
				}
			}
			if (result.total > result.entries.length) status(`显示前 ${result.entries.length} 项，共 ${result.total} 项变更。`);
			// 工作区仓库底部列出子模块与工作区里的其他仓库，点一下切过去。
			const others = gitRepo ? [] : repositories.repositories.filter((item) => item.path);
			if (others.length) {
				const heading = element("h3", "git-group", "子模块与其他仓库");
				heading.append(element("small", "", String(others.length)));
				content.append(heading);
				for (const item of others) {
					const open = button("", () => switchRepo(item.path), "git-row git-repo-row");
					open.dataset.repo = item.path;
					open.append(
						icon("git"),
						element("span", "git-path", item.name),
						element("span", "git-repo-kind", repoKinds[item.kind]),
						element(
							"span",
							"git-repo-changes",
							[item.moved && "有新提交", `${item.changes} 项变更`].filter(Boolean).join(" · "),
						),
					);
					open.setAttribute("aria-label", `切换到${repoKinds[item.kind]} ${item.name}`);
					content.append(open);
				}
			}
		}

		let suspended = false;
		let pendingLoad = false;

		async function load(restoreName, more = false) {
			syncPluginTab();
			// 正在编辑的文件仍在原位置（如从管理页返回）时，保留编辑器与未保存的内容。
			if (
				editing &&
				!more &&
				!suspended &&
				mode === "files" &&
				!attachment &&
				editing.session === selected?.id &&
				[...folders, file].join("/") === editing.path
			)
				return;
			const stamp = ++revision;
			if (suspended) {
				pendingLoad = true;
				return;
			}
			if (more) {
				view.focus({ preventScroll: true });
				content.querySelector(".panel-more").disabled = true;
			} else {
				disposePreview?.();
				disposePreview = undefined;
				pageOffset = 0;
				entries.clear();
				// 刷新文件树时保留当前滚动位置，重绘后恢复。
				if (content.querySelector(".panel-tree")) treeScroll = view.scrollTop;
				content.replaceChildren();
				hideCode();
				view.scrollTop = 0;
			}
			if (panel.hidden || !["terminal", "browser"].includes(mode)) native.hide();
			if (panel.hidden || mode !== "tasks") tasks.hide();
			if (panel.hidden || mode !== "subagent") subagentView.hide();
			if (panel.hidden || mode !== "delegate") delegationView.hide();
			if (panel.hidden) return;
			previewAdd.hidden = true;
			editButton.hidden = true;
			// 页面重读后没有编辑中的文件（离开前已确认或已存为草稿）。
			editing = undefined;
			syncEdit();
			const custom = registered.get(mode);
			if (custom?.mounted) {
				status();
				by("panel-title").textContent = custom.title;
				return;
			}
			if (["terminal", "browser", "tasks", "subagent", "delegate"].includes(mode)) {
				by("panel-title").textContent = titles[mode];
				if (mode === "tasks") {
					tasks.show(targetTask);
					targetTask = undefined;
				} else if (mode === "subagent") subagentView.show(subagentTarget.session, subagentTarget.childId);
				else if (mode === "delegate")
					delegationView.show(delegationTarget.session, delegationTarget.toolCallId, delegationTarget.name);
				else native.show(mode, selected);
				return;
			}
			if (mode === "side") {
				status();
				by("panel-title").textContent = titles.side;
				return;
			}
			back.hidden = mode === "git" ? !change : !folders.length && !file && !choices;
			back.title = mode === "files" && fileView === "tree" && file ? "返回文件树" : "返回上一级";
			back.setAttribute("aria-label", back.title);
			refresh.hidden = !selected;
			// 全部折叠与视图切换只在文件页的目录列表处出现。
			const listing = mode === "files" && Boolean(selected) && !file && !choices && !attachment;
			collapseTree.hidden = !listing || fileView !== "tree" || search.active();
			viewToggle.hidden = !listing;
			newButton.hidden = !listing || search.active();
			searchForm.hidden = !listing;
			viewToggle.title = fileView === "tree" ? "改为逐级浏览" : "改为树形浏览";
			viewToggle.setAttribute("aria-label", viewToggle.title);
			viewToggle.querySelector("use").setAttribute("href", fileView === "tree" ? "#icon-list" : "#icon-tree");
			syncOpenWith();
			by("panel-title").textContent = mode === "git" ? "Git 变更" : file ? "文件预览" : "工作区文件";
			breadcrumbs();
			location.parentElement.hidden = !selected;
			if (!ready) return status("工作台正在加载…");
			if (!selected) {
				status("先选择一个工作区。");
				content.append(
					button(
						"选择工作区",
						async () => {
							try {
								await host.chooseWorkspace();
								if (!panel.hidden) view.focus({ preventScroll: true });
							} catch (error) {
								if (revision === stamp) status(message(error), true);
							}
						},
						"secondary",
					),
				);
				return;
			}
			status(mode === "git" ? "正在读取 Git 变更…" : file ? "正在读取文件…" : "正在读取目录…");
			try {
				if (mode === "git") return await renderGit(stamp);
				if (choices && !file && !attachment) return renderChoices();
				if (search.active() && !file && !attachment) {
					status();
					return search.redraw();
				}
				if (fileView === "tree" && !file && !attachment) return await renderTree(stamp);
				const path = [...folders, file].filter(Boolean).join("/") || ".";
				const result = attachment
					? await host.previewAttachment(selected.id, attachment.request, attachment.id)
					: file
						? await host.previewWorkspaceFile(selected.id, path)
						: await host.listWorkspaceEntries(selected.id, path, pageOffset);
				// 切换会话、目录或关闭面板后，丢弃上一处的异步结果。
				if (stamp !== revision) return;
				status();
				if (file) {
					previewAdd.hidden = Boolean(attachment);
					previewAdd.dataset.path = path;
					updateReference(previewAdd);
					renderPreview(result, stamp);
					if (mode !== "files" || attachment) return;
					offerEdit(result);
					// 新建的文件直接进入编辑；回到草稿所在的会话时以草稿内容恢复编辑。
					if (pendingEdit === path) {
						pendingEdit = undefined;
						void beginEdit();
					} else if (draft && draft.session === selected.id && draft.path === path) {
						const restored = draft;
						draft = undefined;
						void beginEdit(restored);
					}
				} else renderDirectory(result, more ? result.entries[0]?.name : restoreName);
			} catch (error) {
				if (stamp === revision) {
					status(message(error), true);
					if (more) content.querySelector(".panel-more").disabled = false;
				}
			}
		}

		/**
		 * 按右栏是否盖住别处（窄窗抽屉、放大）设置遮罩与 inert。
		 * @param {boolean} [focus] 被盖住时把焦点移进右栏；只是骨架或区域变化时不抢焦点
		 * @returns {void}
		 */
		function overlay(focus = true) {
			const drawer = !suspended && !panel.hidden && narrow();
			const covered = drawer || (!suspended && !panel.hidden && panel.dataset.maximized === "true");
			// 插件骨架下放大的右栏盖住标题栏以下的整块，侧栏与插件区域可能在任意位置，一并不可操作。
			const skeleton = workbench.hasAttribute("data-skeleton");
			by("workspace-panel-scrim").hidden = !drawer;
			conversation.inert = suspended || covered;
			document.querySelector(".sidebar").inert = drawer || (skeleton && covered);
			for (const region of workbench.querySelectorAll(":scope > .skeleton-region")) region.inert = skeleton && covered;
			if (focus && covered && !panel.contains(document.activeElement))
				by("workspace-panel-close").focus({ preventScroll: true });
		}

		function maximize(value) {
			panel.dataset.maximized = String(value);
			expand.title = value ? "还原面板大小" : "放大文件面板";
			expand.setAttribute("aria-label", expand.title);
			expand.setAttribute("aria-pressed", String(value));
			expand.querySelector("use").setAttribute("href", value ? "#icon-panel-restore" : "#icon-panel-expand");
			overlay();
		}

		function syncViewport() {
			if (workbench.dataset.windowFit) return;
			// 扩展期间按扣除面板扩展后的窗口宽度换算原先的 vw 尺寸，左栏、标题栏留白和输入区保持原几何。
			if (granted > 0) workbench.style.setProperty("--layout-vw", `${(innerWidth - granted) / 100}px`);
			else workbench.style.removeProperty("--layout-vw");
		}
		addEventListener("resize", syncViewport);

		function panelWidth() {
			// 扩展前固定栏宽：默认宽度按扩展前的视口计算，窗口变宽后不再随视口放大。
			const width = Math.max(minWidth, Math.min(920, preferredWidth || Math.round(innerWidth * 0.39)));
			workbench.style.setProperty("--panel-width", `${width}px`);
			return width;
		}

		/** 同步显示或收起面板，并让原生窗口为并排面板扩展或收回宽度。
		 * @param {Function} apply 修改面板显示状态
		 * @returns {void}
		 */
		function changeLayout(apply) {
			const chat = conversation.getBoundingClientRect().width;
			const viewport = workbench.dataset.windowFit ? undefined : innerWidth - granted;
			apply();
			// 并排打开时都为面板扩窗；左右换位共用已扩展的宽度，只交换面板与聊天区。
			const wanted = !panel.hidden && !narrow();
			if (wanted === requested) return;
			requested = wanted;
			const stamp = ++fitStamp;
			// 布局变化前读取的宽度不含面板扩展，先冻结再改窗口，聊天区不会在过渡帧中伸缩。
			if (viewport !== undefined) workbench.style.setProperty("--layout-vw", `${viewport / 100}px`);
			workbench.style.setProperty("--chat-frozen", `${chat}px`);
			workbench.dataset.windowFit = "freeze";
			fitting = fitting
				.then(async () => {
					const start = innerWidth;
					const result = await host.setPanelExpansion(wanted ? panelWidth() : 0);
					granted = result.extra;
					// Main 同步设置外框，页面稍后才收到新宽度；隐藏窗口没有动画帧，用定时器兜底。
					const deadline = performance.now() + 1000;
					while (Math.abs(innerWidth - start - result.change) > 1 && performance.now() < deadline)
						await new Promise((resolve) => {
							requestAnimationFrame(resolve);
							setTimeout(resolve, 32);
						});
				})
				.catch(() => {})
				.then(() => {
					if (stamp !== fitStamp) return;
					delete workbench.dataset.windowFit;
					workbench.style.removeProperty("--chat-frozen");
					if (!requested && !preferredWidth) workbench.style.removeProperty("--panel-width");
					syncViewport();
				});
		}

		/** 打开或收起右栏。@param {boolean} open 是否打开 @param {boolean} [focus] 打开后是否把焦点移到右栏 */
		function display(open, focus = true) {
			// 收起右栏时，还在等离开确认的切换作废。
			if (!open) switchRequest++;
			changeLayout(() => {
				panel.hidden = !open;
				if (!open && panel.dataset.maximized === "true") maximize(false);
				workbench.dataset.panel = open ? "open" : "closed";
			});
			toggle.setAttribute("aria-expanded", String(open));
			toggle.title = open ? "收起文件浏览器" : "打开文件浏览器";
			toggle.setAttribute("aria-label", toggle.title);
			overlay();
			void load();
			if (open) {
				if (focus) by("workspace-panel-close").focus({ preventScroll: true });
			} else (opener?.isConnected ? opener : toggle).focus({ preventScroll: true });
		}

		/**
		 * Agent 第一次操作当前会话的网页时把右栏切到浏览器。看的是别的会话、正在编辑文件或在管理页时不打扰，也不移动焦点。
		 * @param {string} id 网页所属会话
		 * @returns {void}
		 */
		function revealBrowser(id) {
			// 正在显示插件页签时同样不打扰；页签已收起时先问它的 release()，肯放手才切到浏览器。
			if (id !== (selected?.id ?? "") || editing || suspended || shownTab) return;
			void leave(() => {
				setMode("browser");
				if (panel.hidden) display(true, false);
				else void load();
			});
		}

		toggle.addEventListener("click", () => {
			opener = toggle;
			if (panel.hidden) display(true);
			else leave(() => display(false));
		});
		expand.addEventListener("click", () => maximize(panel.dataset.maximized !== "true"));
		for (const id of ["workspace-panel-close", "workspace-panel-scrim"])
			by(id).addEventListener("click", () => leave(() => display(false)));
		refresh.addEventListener("click", () =>
			leave(() => {
				if (mode === "git") repositories = undefined;
				void load();
			}),
		);
		back.addEventListener("click", () => leave(goBack));
		/** 返回上一级：Git 差异回到变更列表，预览回到文件树、候选或上级目录。 */
		function goBack() {
			if (mode === "git") {
				change = undefined;
				view.focus();
				void load();
				return;
			}
			attachment = undefined;
			if (choices) {
				// 从候选进入的预览返回候选列表，候选列表再返回到工作区根目录。
				if (file) folders = [];
				else choices = undefined;
				file = "";
				view.focus({ preventScroll: true });
				void load();
				return;
			}
			if (fileView === "tree") {
				// 树形中只有预览一层：返回文件树，恢复展开状态、滚动位置与所在行。
				folders = [];
				file = "";
				view.focus({ preventScroll: true });
				void load();
				return;
			}
			const previous = file || folders.pop();
			file = "";
			view.focus({ preventScroll: true });
			void load(previous);
		}
		let wasNarrow = narrow();
		addEventListener("flower-layout", () => {
			// 插件骨架决定右栏停靠在哪一侧；骨架换了（新挂上的插件区域）也要按当前是否被盖住同步 inert。
			// 只有窄窗真的变了才把焦点移进右栏。
			applySide();
			const changed = narrow() !== wasNarrow;
			wasNarrow = narrow();
			overlay(changed);
		});
		const handle = by("workspace-panel-resize");
		const minWidth = 320;
		const maximumWidth = () => {
			// 插件骨架下侧栏与插件区域可能在任意位置：按并排时右栏与主区的实际宽度算，主区至少留 310。
			if (workbench.hasAttribute("data-skeleton")) {
				const room = panel.getBoundingClientRect().width + conversation.getBoundingClientRect().width - 310;
				return Math.min(Math.floor(innerWidth * 0.62), 920, Math.floor(room));
			}
			// 左右插件区域占掉的宽度也要让出来。
			const { left, right } = window.flowerLayout?.edges() ?? { left: 0, right: 0 };
			const sidebar = by("sidebar-main").closest(".sidebar").getBoundingClientRect().width;
			return Math.min(Math.floor(innerWidth * 0.62), 920, Math.floor(innerWidth - left - right - sidebar - 310));
		};
		function setWidth(width) {
			const bounded = Math.max(minWidth, Math.min(maximumWidth(), Math.round(width)));
			workbench.style.setProperty("--panel-width", `${bounded}px`);
		}
		new ResizeObserver(() => {
			if (panel.hidden || narrow() || panel.dataset.maximized === "true") return;
			handle.setAttribute("aria-valuemin", String(minWidth));
			handle.setAttribute("aria-valuemax", String(maximumWidth()));
			handle.setAttribute("aria-valuenow", String(Math.round(panel.getBoundingClientRect().width)));
		}).observe(panel);
		try {
			const saved = Number(localStorage.getItem("flower.workspace-panel.width"));
			if (saved >= minWidth && saved <= 920) {
				preferredWidth = saved;
				workbench.style.setProperty("--panel-width", `${saved}px`);
			}
		} catch {
			/* 偏好不可用时使用响应式默认宽度。 */
		}
		function rememberWidth() {
			preferredWidth = Math.round(panel.getBoundingClientRect().width);
			try {
				localStorage.setItem("flower.workspace-panel.width", String(preferredWidth));
			} catch {
				/* 保留当前窗口宽度。 */
			}
		}
		handle.addEventListener("pointerdown", (event) => {
			if (event.button !== 0) return;
			handle.setPointerCapture(event.pointerId);
			handle.toggleAttribute("data-dragging", true);
		});
		handle.addEventListener("pointermove", (event) => {
			if (!handle.hasPointerCapture(event.pointerId)) return;
			// 按面板自身的边缘算：侧栏换到右侧时，右停靠面板的右缘不再是窗口右缘。
			const { left, right } = panel.getBoundingClientRect();
			setWidth(panelSide() === "right" ? right - event.clientX : event.clientX - left);
		});
		handle.addEventListener("lostpointercapture", () => {
			handle.removeAttribute("data-dragging");
			rememberWidth();
		});
		handle.addEventListener("keydown", (event) => {
			const current = panel.getBoundingClientRect().width;
			// 方向键朝聊天区一侧时加宽面板，左右停靠各自对应相反的按键。
			const [wider, narrower] = panelSide() === "right" ? ["ArrowLeft", "ArrowRight"] : ["ArrowRight", "ArrowLeft"];
			const width = { [wider]: current + 24, [narrower]: current - 24, Home: minWidth, End: maximumWidth() }[event.key];
			if (width === undefined) return;
			event.preventDefault();
			setWidth(width);
			rememberWidth();
		});

		try {
			if (localStorage.getItem("flower.workspace-panel.side") === "left") side = "left";
		} catch {
			/* 偏好不可用时停靠在聊天区右侧。 */
		}
		/**
		 * 右栏实际停靠的一侧：插件骨架生效时由模板决定，否则是用户的停靠偏好（偏好不因骨架改变，注销后恢复）。
		 * 拖宽、键盘调宽、无障碍名称与 data-panel-side 都读这里。
		 * @returns {"left" | "right"} 停靠方向
		 */
		function panelSide() {
			return window.flowerLayout?.skeleton()?.side ?? side;
		}
		function applySide() {
			const edge = panelSide() === "right" ? "右" : "左";
			if (workbench.dataset.panelSide !== panelSide()) workbench.dataset.panelSide = panelSide();
			dock.title = `移到聊天区${side === "right" ? "左" : "右"}侧`;
			dock.setAttribute("aria-label", dock.title);
			handle.setAttribute("aria-label", `调整${edge}侧栏宽度`);
			const close = by("workspace-panel-close");
			close.title = `收起${edge}侧栏`;
			for (const control of [close, by("workspace-panel-scrim")]) control.setAttribute("aria-label", close.title);
		}
		applySide();

		/** 将面板停靠到聊天区一侧，保留当前文件、预览和 Git 内容。@param {"left"|"right"} next 目标方向 @returns {void} */
		function placePanel(next) {
			side = next;
			applySide();
			try {
				localStorage.setItem("flower.workspace-panel.side", side);
			} catch {
				/* 仅保留当前窗口的停靠位置。 */
			}
			by("panel-layout-live").textContent = `文件面板已移到聊天区${side === "right" ? "右" : "左"}侧。`;
		}
		dock.addEventListener("click", () => placePanel(side === "right" ? "left" : "right"));

		// 标签、按钮、输入和调宽手柄保留原有操作，只有标题栏空白处可以拖动停靠。
		const dragExempt = "button, a[href], input, textarea, select, summary, [role='separator'], [contenteditable='true']";
		function showDrop(x, y) {
			drag.ghost.style.translate = `${x}px ${y}px`;
			const { area, width } = drag;
			const target = x < area.left + area.width / 2 ? "left" : "right";
			if (target === drag.target) return;
			drag.target = target;
			Object.assign(drag.zone.style, {
				left: `${target === "left" ? area.left : area.right - width}px`,
				top: `${area.top}px`,
				width: `${width}px`,
				height: `${area.height}px`,
			});
			drag.zone.dataset.current = String(target === side);
			drag.zone.firstChild.textContent =
				target === side ? "松手保持原位置" : `松手放到聊天区${target === "left" ? "左" : "右"}侧`;
		}
		function startDrag() {
			const chat = conversation.getBoundingClientRect();
			const own = panel.getBoundingClientRect();
			const left = Math.min(chat.left, own.left);
			const right = Math.max(chat.right, own.right);
			drag.moving = true;
			drag.area = { left, right, width: right - left, top: own.top, height: own.height };
			drag.width = Math.min(own.width, (right - left) / 2);
			drag.zone = element("div", "panel-drop-zone");
			drag.zone.append(element("span"));
			drag.ghost = element("div", "panel-drag-ghost");
			// 拖动幻影取当前页签的图标与名称。
			const current = registered.get(mode === "subagent" || mode === "delegate" ? "tasks" : mode)?.button;
			if (current)
				drag.ghost.append(current.querySelector("svg").cloneNode(true), element("span", "", current.textContent));
			for (const node of [drag.zone, drag.ghost]) node.setAttribute("aria-hidden", "true");
			document.body.append(drag.zone, drag.ghost);
			workbench.dataset.panelDragging = "true";
			getSelection()?.removeAllRanges();
		}
		function endDrag(commit) {
			if (!drag) return;
			const { pointer, moving, target, zone, ghost } = drag;
			drag = undefined;
			if (header.hasPointerCapture(pointer)) header.releasePointerCapture(pointer);
			zone?.remove();
			ghost?.remove();
			delete workbench.dataset.panelDragging;
			if (!moving) return;
			// 松手处的控件仍会收到一次点击，拖动结束后吞掉它，避免误切标签或关闭面板。
			const swallow = (event) => {
				event.preventDefault();
				event.stopPropagation();
			};
			addEventListener("click", swallow, { capture: true, once: true });
			setTimeout(() => removeEventListener("click", swallow, { capture: true }));
			if (commit && target && target !== side) placePanel(target);
		}
		header.addEventListener("pointerdown", (event) => {
			// 插件骨架决定停靠位置，不能拖动停靠。
			if (
				event.button !== 0 ||
				drag ||
				event.target.closest(dragExempt) ||
				narrow() ||
				panel.dataset.maximized === "true" ||
				workbench.hasAttribute("data-skeleton")
			)
				return;
			drag = { pointer: event.pointerId, x: event.clientX, y: event.clientY, moving: false };
			header.setPointerCapture(event.pointerId);
		});
		header.addEventListener("pointermove", (event) => {
			if (drag?.pointer !== event.pointerId) return;
			// 移出点击容差后才进入拖动，单击或细微抖动不会改变布局。
			if (!drag.moving && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 6) return;
			if (!drag.moving) startDrag();
			showDrop(event.clientX, event.clientY);
		});
		header.addEventListener("pointerup", (event) => {
			if (drag?.pointer === event.pointerId) endDrag(true);
		});
		header.addEventListener("pointercancel", () => endDrag(false));
		header.addEventListener("lostpointercapture", () => endDrag(false));
		addEventListener("blur", () => endDrag(false));
		addEventListener(
			"keydown",
			(event) => {
				if (event.key !== "Escape" || !drag) return;
				// 先于面板的 Esc 收起处理，只取消本次拖动。
				event.preventDefault();
				event.stopImmediatePropagation();
				endDrag(false);
			},
			true,
		);
		document.addEventListener("keydown", (event) => {
			if (
				event.key === "Escape" &&
				!event.defaultPrevented &&
				!panel.hidden &&
				(panel.contains(event.target) || event.target === toggle) &&
				!document.querySelector("dialog[open], :popover-open")
			) {
				event.preventDefault();
				if (panel.dataset.maximized === "true") maximize(false);
				else display(false);
			}
		});

		/**
		 * 在右栏打开子代理的完整记录。
		 * @param {string} session 父会话 ID
		 * @param {string} childId 子会话 ID
		 * @param {HTMLElement} [trigger] 收起时返回焦点的按钮
		 * @returns {void}
		 */
		function showSubagent(session, childId, trigger) {
			leave(() => {
				subagentTarget = { session, childId };
				setMode("subagent");
				opener = trigger ?? toggle;
				if (panel.hidden) display(true);
				else void load();
			});
		}

		/**
		 * 在右栏打开与一位伙伴的往来记录，定位到卡片对应的那一次。
		 * @param {string} session 发起对话
		 * @param {string} toolCallId 卡片对应的工具调用
		 * @param {string} name 伙伴名字
		 * @param {HTMLElement} [trigger] 收起时返回焦点的按钮
		 * @returns {void}
		 */
		function showDelegation(session, toolCallId, name, trigger) {
			leave(() => {
				delegationTarget = { session, toolCallId, name };
				setMode("delegate");
				opener = trigger ?? toggle;
				if (panel.hidden) display(true);
				else void load();
			});
		}

		/**
		 * 从交付文件或回复中的路径进入预览；有多个同名候选时先列出候选。
		 * @param {string} path 工作区相对路径
		 * @param {HTMLElement} trigger 来源按钮
		 * @param {string[]} [candidates] 同名文件的相对路径
		 * @returns {void}
		 */
		function preview(path, trigger, candidates) {
			if (!selected) return;
			leave(() => {
				setMode("files");
				attachment = undefined;
				opener = trigger;
				choices = candidates?.length ? { name: path, paths: candidates } : undefined;
				folders = choices ? [] : path.split(/[\\/]/);
				file = choices ? "" : folders.pop();
				display(true);
			});
		}

		return {
			open: openTab,
			showSubagent,
			showDelegation,
			/**
			 * 往来记录的事件交给正在显示的「伙伴往来」。
			 * @param {object} event 带 delegate 的运行事件
			 * @param {(record: object, event: object) => void} apply 会话时间线的事件归并，用于原位追加
			 * @returns {void}
			 */
			receiveDelegate: (event, apply) => delegationView.receive(event, apply),
			/**
			 * 子会话事件交给正在显示的子代理记录。
			 * @param {object} event 带 parent 的运行事件
			 * @param {(record: object, event: object) => void} apply 会话时间线的事件归并，用于原位追加
			 * @returns {void}
			 */
			receiveSubagent: (event, apply) => subagentView.receive(event, apply),
			/** 打开右栏后台任务并定位指定记录。@param id 可选任务 ID @returns 无 */
			showTasks(id) {
				leave(() => {
					setMode("tasks");
					targetTask = id;
					if (panel.hidden) display(true);
					else void load();
				});
			},
			/** 临时切走管理页面时保留面板 DOM 和正在运行的终端。@param {boolean} value 是否显示管理内容 @returns {void} */
			setSuspended(value) {
				if (suspended === value) return;
				suspended = value;
				syncPluginTab();
				native.refreshVisibility();
				overlay();
				if (suspended || !pendingLoad) return;
				pendingLoad = false;
				void load();
			},
			/** 刷新可见的任务面板。@returns 无 */
			refreshTasks: tasks.refresh,
			/**
			 * 当前工作区是否有会话在运行。只更新 Git 页拉取与切换分支的停用状态，不重读页面，正在写的提交说明不受影响。
			 * @param {boolean} value 是否有会话在排队、运行或压缩
			 * @returns {void}
			 */
			setWorkspaceBusy(value) {
				if (workspaceBusy === value) return;
				workspaceBusy = value;
				syncControls();
			},
			/** 处理主进程的当前工具事件。@param event 宿主事件 @returns 无 */
			receiveNative: native.receive,
			/** 会话是否留着改到一半的文件（切走时没来得及确认，回到它的右栏才恢复）。@param {string} id 会话 @returns {boolean} 有没有 */
			hasDraft: (id) => draft?.session === id,
			/** 绑定当前会话并清除上一会话的目录和预览。@param {object} next 当前选中会话 @param {boolean} initialized 工作台就绪状态 @returns {void} */
			setSession(next, initialized) {
				const ids = new Set((next?.attachments ?? []).map((ref) => ref.id));
				if (ids.size !== attached.size || [...ids].some((key) => !attached.has(key))) {
					attached = ids;
					for (const add of panel.querySelectorAll(".panel-add, #panel-reference:not([hidden])")) updateReference(add);
				}
				// 直接对话移到了工作区：还是同一条对话，但文件全换了，与换会话一样从头来。
				const relocated = selected?.id === next?.id && !selected?.moved && Boolean(next?.moved);
				if (selected?.id === next?.id && ready === initialized && !relocated) {
					if (selected?.workspace !== next?.workspace) {
						selected = next;
						breadcrumbs();
					}
					if (attachment && attachment.request == null && !ids.has(attachment.id)) {
						file = "";
						attachment = undefined;
						void load();
					}
					return;
				}
				// 未经确认就换了会话（如 Main 主动切换）：未保存的内容存为草稿，回到该会话的文件页时恢复。
				// 取全文的请求先于下面清空编辑器的消息到达内嵌页，按序处理，拿到的仍是原内容。
				if (editing?.dirty && editing.session !== next?.id) {
					const target = editing;
					void collect().then((latest) => {
						if (!latest) return;
						draft = { ...target, text: latest.text, dirty: true };
						syncEdit();
					});
				}
				editing = undefined;
				// 还在等离开确认的切换（如打开上一个会话里的文件）作废，免得拿旧会话的路径去读新会话的工作区。
				switchRequest++;
				search.reset();
				// 终端只属于一个会话，换会话时结束；同一会话内切页签、收起右栏都保留。
				native.close();
				change = undefined;
				gitRepo = "";
				repositories = undefined;
				gitState = undefined;
				branches = undefined;
				if (branchMenu.matches(":popover-open")) branchMenu.hidePopover();
				commitDrafts.clear();
				attachment = undefined;
				choices = undefined;
				if (mode === "subagent" && subagentTarget?.session !== next?.id) setMode("files");
				if (mode === "delegate" && delegationTarget?.session !== next?.id) setMode("files");
				selected = next;
				ready = initialized;
				folders = [];
				file = "";
				if (draft && draft.session === next?.id) {
					folders = draft.path.split("/");
					file = folders.pop();
				}
				expanded.clear();
				// 有附加目录时主目录在树中缺省展开。
				expanded.add(".");
				treeEntries.clear();
				treeScroll = 0;
				treeFocus = "";
				opener = toggle;
				void load();
			},
			/**
			 * 当前工作区的附加目录。有变化时重读文件页；正在看的文件所在目录已移除时回到文件树。
			 * @param {{id: string, label: string, path: string}[]} next 附加目录
			 * @returns {void}
			 */
			setRoots(next) {
				const list = next ?? [];
				if (JSON.stringify(list) === JSON.stringify(roots)) return;
				roots = list;
				const gone = (path) => path.startsWith(":") && !roots.some(({ id }) => path.split("/")[0] === `:${id}`);
				if (gone(folders[0] ?? "")) {
					folders = [];
					file = "";
				}
				// Git 页的仓库清单随之重读；选中的仓库所在目录已移除时回到工作区自身的仓库。
				repositories = undefined;
				if (gone(gitRepo)) {
					gitRepo = "";
					change = undefined;
				}
				if ((mode === "files" || mode === "git") && !editing) void load();
				else breadcrumbs();
			},
			/**
			 * 切到侧边追问页并打开右栏。
			 * @param {HTMLElement} [trigger] 收起时返回焦点的按钮
			 * @returns {void}
			 */
			showSide(trigger) {
				return leave(() => {
					setMode("side");
					opener = trigger ?? toggle;
					if (panel.hidden) display(true);
					else void load();
				});
			},
			/**
			 * 当前会话有无侧边追问：没有时隐藏标签，正在显示时回到文件页。
			 * @param {boolean} available 是否有侧边追问
			 * @returns {void}
			 */
			sideAvailable(available) {
				sideVisible = available;
				const sideTab = registered.get("side");
				if (sideTab) sideTab.button.hidden = !available;
				if (available || mode !== "side") return;
				setMode("files");
				void load();
			},
			/** 从输入框打开当前工作区的文件列表。@param id 动作所属会话 @param trigger 返回焦点的按钮 @returns 无 */
			browseFiles(id, trigger) {
				if (selected?.id !== id) return;
				leave(() => {
					setMode("files");
					attachment = undefined;
					choices = undefined;
					file = "";
					opener = trigger;
					display(true);
				});
			},
			/** 从草稿或消息读取附件。@param ref 附件引用 @param request 历史请求标识 @param trigger 来源按钮 @returns 无 */
			previewAttachment(ref, request, trigger) {
				if (!selected) return;
				leave(() => {
					setMode("files");
					choices = undefined;
					attachment = { id: ref.id, request };
					file = ref.name;
					opener = trigger;
					display(true);
				});
			},
			preview,
			/** 右栏是否有未保存的编辑。同步判断，没有时会话切换不必等待。@returns {boolean} 是否有未保存的修改 */
			dirty: () => Boolean(editing?.dirty),
			release,
		};
	}
	window.createWorkspacePanel = createWorkspacePanel;
})();
