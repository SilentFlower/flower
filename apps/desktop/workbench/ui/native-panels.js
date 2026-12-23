(() => {
	const terminalInputLimit = 16384;
	const openOutputLimit = 256 * 1024;

	/** 建立终端和网页面板，保持原工作台布局与主进程边界。
	 * @param {object} host 受限桌面接口
	 * @param {{reveal?: (session: string) => void}} [options] Agent 第一次操作某会话的网页时调用，由右栏切到浏览器
	 * @returns {object} 显示、收起、事件入口
	 */
	function createNativePanels(host, { reveal } = {}) {
		const { element, button, icon, feedback } = window.flowerUI;
		const surface = document.getElementById("native-panel-view");
		const terminalView = element("section", "native-panel-body");
		terminalView.setAttribute("aria-label", "终端");
		// 工具条：左边终端路径与运行状态，右边中断、结束；退出后换成重新打开。
		const terminalToolbar = element("div", "native-panel-toolbar panel-bar");
		const terminalLocation = element("p", "panel-bar-location");
		const terminalPath = element("strong", "native-terminal-path");
		const terminalState = element("span", "native-terminal-state");
		terminalLocation.append(icon("terminal"), terminalPath, terminalState);
		const toolButton = (id, label, symbol, action) => {
			const control = button("", action, "icon-button");
			control.id = id;
			control.title = label;
			control.setAttribute("aria-label", label);
			control.append(icon(symbol));
			return control;
		};
		const terminalInterrupt = toolButton("native-terminal-interrupt", "中断当前命令（Ctrl+C）", "stop", () =>
			sendInput("\x03"),
		);
		const terminalClose = toolButton("native-terminal-close", "结束终端", "trash", () => {
			closeTerminal();
			showTerminalState("ended");
		});
		const terminalStart = toolButton("native-terminal-start", "重新打开终端", "reset", () => void startTerminal(true));
		terminalInterrupt.disabled = true;
		terminalToolbar.append(terminalLocation, terminalInterrupt, terminalClose, terminalStart);
		const terminalCanvas = element("div", "native-terminal-canvas");
		terminalCanvas.id = "native-terminal";
		const terminalHint = element("p", "native-panel-status");
		terminalHint.setAttribute("role", "status");
		terminalHint.id = "native-terminal-status";
		terminalView.append(terminalToolbar, terminalCanvas, terminalHint);

		const browserView = element("section", "native-panel-body");
		browserView.setAttribute("aria-label", "浏览器");
		const browserToolbar = element("form", "native-panel-toolbar native-browser-toolbar panel-bar");
		const browserAddress = element("input", "native-browser-address");
		browserAddress.type = "text";
		browserAddress.id = "native-browser-address";
		browserAddress.placeholder = "输入网页地址，按回车打开";
		browserAddress.setAttribute("aria-label", "网页地址");
		browserAddress.autocomplete = "off";
		browserAddress.spellcheck = false;
		browserAddress.maxLength = 4096;
		const navigationControl = (id, label, symbol, action) => {
			const control = button("", () => void navigateAction(action), "icon-button");
			control.id = id;
			control.title = label;
			control.setAttribute("aria-label", label);
			control.append(icon(symbol));
			control.disabled = true;
			return control;
		};
		const back = navigationControl("native-browser-back", "后退", "back", "back");
		const forward = navigationControl("native-browser-forward", "前进", "forward", "forward");
		const reload = navigationControl("native-browser-reload", "刷新网页", "reset", "reload");
		// 地址栏回车即打开，不另设按钮；加载中在工具条下显示细进度线。
		browserToolbar.append(back, forward, reload, browserAddress);
		const progress = element("div", "native-browser-progress");
		progress.setAttribute("aria-hidden", "true");
		const browserStatus = element("p", "native-panel-status");
		browserStatus.id = "native-browser-status";
		browserStatus.setAttribute("role", "status");
		// Agent 操作期间显示；用户仍可在网页上点击和输入。
		const agentNote = element("p", "native-browser-agent", "Agent 正在操作这个网页");
		agentNote.id = "native-browser-agent";
		agentNote.setAttribute("role", "status");
		agentNote.hidden = true;
		// 网页对话框提示条：网页的 alert、confirm、prompt 不弹系统框，这里写明内容与已按什么处理；
		// 可设定下次选确定（输入框可填文字），再在网页上重做。
		const dialogBar = element("div", "native-browser-dialog");
		dialogBar.id = "native-browser-dialog";
		dialogBar.setAttribute("role", "status");
		dialogBar.hidden = true;
		const dialogText = element("p", "native-browser-dialog-text");
		const dialogInput = element("input", "native-browser-dialog-input");
		dialogInput.id = "native-browser-dialog-input";
		dialogInput.type = "text";
		dialogInput.placeholder = "下次要填的文字";
		dialogInput.setAttribute("aria-label", "下次输入框要填的文字");
		dialogInput.maxLength = 1000;
		dialogInput.addEventListener("keydown", (event) => {
			if (event.key !== "Enter") return;
			event.preventDefault();
			void dialogAction(true);
		});
		const dialogAccept = button("下次确定", () => void dialogAction(true));
		dialogAccept.id = "native-browser-dialog-accept";
		const dialogReset = button("恢复取消", () => void dialogAction(false));
		dialogReset.id = "native-browser-dialog-reset";
		const dialogClose = toolButton("native-browser-dialog-close", "关闭提示", "panel-close", () => {
			dismissed.set(browserOwner, browserState?.dialog?.at ?? 0);
			renderDialog(browserState);
		});
		dialogBar.append(dialogText, dialogInput, dialogAccept, dialogReset, dialogClose);
		// 下载条：会话最近的下载（最多 3 个），写明进度；进行中可取消，下完可打开所在文件夹。
		const downloadList = element("ul", "native-browser-downloads");
		downloadList.id = "native-browser-downloads";
		downloadList.setAttribute("aria-label", "下载");
		downloadList.hidden = true;
		// 标签条：每个会话最多 5 个标签；休眠的标签保留地址与标题，点开后重新加载。
		const tabStrip = element("div", "native-browser-tabs");
		tabStrip.id = "native-browser-tabs";
		const tabList = element("div", "native-browser-tab-list");
		tabList.setAttribute("role", "tablist");
		tabList.setAttribute("aria-label", "网页标签");
		const newTab = toolButton("native-browser-new-tab", "新开标签", "plus", () => void tabAction("new"));
		tabStrip.append(tabList, newTab);
		const viewport = element("div", "native-browser-viewport");
		viewport.id = "native-browser-viewport";
		// 还没有网页时，说明居中显示在网页区域里；打不开的地址也显示在这里。
		const empty = element("div", "native-browser-empty");
		const emptyTitle = element("strong");
		const emptyDetail = element("span");
		empty.append(icon("globe"), emptyTitle, emptyDetail);
		viewport.append(empty);
		browserView.append(tabStrip, browserToolbar, progress, agentNote, dialogBar, downloadList, browserStatus, viewport);
		surface.append(terminalView, browserView);

		let mode;
		let session;
		// 终端所属的会话：切页签、收起右栏时保留，换会话或点「结束」才关闭。
		let terminalOwner;
		let terminalExit;
		let terminal;
		let opening;
		let terminalId;
		let terminalSize;
		let terminalInputTail = Promise.resolve();
		let browserOwner;
		let browserState;
		// 每个会话一个网页，切换会话时网页留在后台；切回时用最近收到的状态显示。
		const browserStates = new Map();
		// 每个会话关掉提示条时的对话框编号；之后弹的新对话框照常显示。
		const dismissed = new Map();
		// 每个会话的下载，新的在前；从列表移除的标为 hidden。
		const downloadStates = new Map();
		let shownDialog;
		let addressEdited = false;
		let previousBounds;
		let frame;

		const textError = (error) =>
			error?.message?.replace(/^Error invoking remote method '[^']+': Error: /, "") || "无法完成这项操作。";

		/**
		 * 终端底色与文字取代码区变量，16 色按代码区深浅（--code-scheme）取与代码高亮相同的深色或浅色配色。
		 * 浅色代码区的「黑」「白」互换角色：黑用正文色，白用浅灰，免得黑字落在同色底上看不见。
		 * @returns {object} xterm 主题
		 */
		function terminalPalette() {
			const css = getComputedStyle(surface);
			const sample = (name, fallback) => css.getPropertyValue(name).trim() || fallback;
			const light = sample("--code-scheme", "dark") === "light";
			const background = sample("--code-bg", light ? "#f6f8fa" : "#1c1e23");
			const foreground = sample("--code-ink", light ? "#24292f" : "#e6e8ed");
			const shade = light ? "0 0 0" : "255 255 255";
			return {
				background,
				foreground,
				cursor: foreground,
				cursorAccent: background,
				selectionBackground: light ? "#c8d7f0" : "#3a4252",
				scrollbarSliderBackground: `rgb(${shade} / 10%)`,
				scrollbarSliderHoverBackground: `rgb(${shade} / 18%)`,
				scrollbarSliderActiveBackground: `rgb(${shade} / 24%)`,
				...(light
					? {
							black: foreground,
							red: "#cf222e",
							green: "#116329",
							yellow: "#7d4e00",
							blue: "#0969da",
							magenta: "#8250df",
							cyan: "#1b7c83",
							white: "#6e7781",
							brightBlack: "#57606a",
							brightRed: "#a40e26",
							brightGreen: "#1a7f37",
							brightYellow: "#633c01",
							brightBlue: "#218bff",
							brightMagenta: "#a475f9",
							brightCyan: "#3192aa",
							brightWhite: "#8c959f",
						}
					: {
							black: background,
							red: "#ff7b72",
							green: "#7ee787",
							yellow: "#e3b341",
							blue: "#79c0ff",
							magenta: "#d2a8ff",
							cyan: "#76e3ea",
							white: "#c9ccd3",
							brightBlack: "#8b949e",
							brightRed: "#ffa198",
							brightGreen: "#aff5b4",
							brightYellow: "#f2cc60",
							brightBlue: "#a5d6ff",
							brightMagenta: "#e2c5ff",
							brightCyan: "#b3f0ff",
							brightWhite: "#f0f2f5",
						}),
			};
		}

		/** 工具条状态：运行中、已退出或已结束；提示行只在出错时出现。@param {"running"|"opening"|"exited"|"ended"} state */
		function showTerminalState(state, code) {
			terminalState.textContent = {
				running: "运行中",
				opening: "正在打开…",
				exited: `已退出（${code}）`,
				ended: "已结束",
			}[state];
			terminalState.dataset.state = state;
			const alive = state === "running" || state === "opening";
			terminalInterrupt.hidden = terminalClose.hidden = !alive;
			terminalInterrupt.disabled = state !== "running";
			terminalStart.hidden = alive;
			terminalStart.disabled = !session?.id;
		}

		function resizeTerminal({ cols, rows }) {
			const next = `${cols}:${rows}`;
			if (cols < 2 || cols > 300 || rows < 1 || rows > 200 || !terminalId || next === terminalSize) return;
			terminalSize = next;
			void host.terminalResize(session.id, terminalId, cols, rows).catch(() => {});
		}

		function sendInput(data) {
			if (!terminalOwner || !terminalId) return;
			const id = terminalId;
			const owner = terminalOwner;
			terminalInputTail = terminalInputTail
				.then(async () => {
					// 粘贴大段内容时拆成有界块，保持单次输入内的字符和顺序。
					for (let offset = 0; offset < data.length && terminalId === id; ) {
						let end = Math.min(data.length, offset + terminalInputLimit);
						const last = data.charCodeAt(end - 1);
						if (end < data.length && last >= 0xd800 && last <= 0xdbff) end--;
						await host.terminalInput(owner, id, data.slice(offset, end));
						offset = end;
					}
				})
				.catch((error) => {
					if (terminalId === id) feedback(terminalHint, textError(error), "error");
				});
		}

		function closeTerminal() {
			if (terminalId || opening) {
				void host.terminalClose(terminalOwner, terminalId).catch(() => {});
			}
			terminalId = undefined;
			terminalSize = undefined;
			terminalInputTail = Promise.resolve();
			clearTimeout(opening?.timer);
			opening = undefined;
			terminal?.close();
			terminal = undefined;
			terminalOwner = undefined;
			terminalExit = undefined;
			terminalCanvas.replaceChildren();
			terminalInterrupt.disabled = true;
			terminalStart.disabled = !session?.id;
		}

		function processTerminal(event) {
			if (event.type === "output") terminal?.postMessage({ type: "write", data: event.data });
			if (event.type === "exit") {
				terminalId = undefined;
				terminalExit = event.exitCode;
				showTerminalState("exited", event.exitCode);
			}
		}

		function failTerminal(attempt, description) {
			if (opening !== attempt) return;
			clearTimeout(attempt.timer);
			opening = undefined;
			terminal?.close();
			terminal = undefined;
			terminalOwner = undefined;
			terminalCanvas.replaceChildren();
			showTerminalState("ended");
			feedback(terminalHint, description, "error");
		}

		async function connectTerminal(owner, attempt, size) {
			clearTimeout(attempt.timer);
			try {
				const { cols, rows } = size;
				const { id } = await host.terminalOpen(owner, cols, rows);
				if (opening !== attempt) {
					void host.terminalClose(owner, id).catch(() => {});
					return;
				}
				terminalId = id;
				terminalSize = `${cols}:${rows}`;
				showTerminalState("running");
				feedback(terminalHint, "");
				for (const pending of attempt.output) {
					if (pending.id === terminalId) processTerminal(pending);
				}
				if (attempt.size) resizeTerminal(attempt.size);
			} catch (error) {
				failTerminal(attempt, textError(error));
			} finally {
				if (opening === attempt) opening = undefined;
			}
		}

		function startTerminal(focus = false) {
			if (!session?.id || opening || terminalId || mode !== "terminal") return;
			// 重新打开前清掉已退出终端的画面与端口。
			if (terminal) closeTerminal();
			if (typeof host.terminalOpen !== "function") {
				feedback(terminalHint, "终端组件暂不可用。", "error");
				return;
			}
			terminal?.close();
			const owner = session.id;
			const channel = new MessageChannel();
			const frame = element("iframe", "native-terminal-frame");
			frame.id = "native-terminal-frame";
			frame.title = "终端命令输入";
			// Chromium 的 file:// 页面必须使用其原有来源才能读取同一 ASAR 内的脚本和样式。
			frame.setAttribute("sandbox", "allow-scripts allow-same-origin");
			// 只把私有端口交给固定本地页面。浏览器视图和终端输出均无法得到此端口。
			frame.src = "./ui/native-terminal.html";
			frame.addEventListener(
				"load",
				() => {
					if (terminal !== channel.port1) return;
					frame.contentWindow.postMessage({ type: "flower-terminal", theme: terminalPalette(), focus }, "*", [
						channel.port2,
					]);
				},
				{ once: true },
			);
			const attempt = { output: [], length: 0 };
			attempt.timer = setTimeout(() => failTerminal(attempt, "终端组件加载失败，可以重试。"), 8000);
			opening = attempt;
			terminal = channel.port1;
			terminal.onmessage = ({ data }) => {
				if (terminal !== channel.port1) return;
				if (data.type === "ready" && opening === attempt) void connectTerminal(owner, attempt, data);
				if (data.type === "input") sendInput(data.data);
				if (data.type === "size") {
					if (opening === attempt) attempt.size = data;
					else resizeTerminal(data);
				}
				if (data.type === "error") failTerminal(attempt, "终端组件暂不可用。");
			};
			terminalCanvas.replaceChildren(frame);
			terminalOwner = owner;
			terminalExit = undefined;
			showTerminalState("opening");
			feedback(terminalHint, "");
		}

		/** 按标签表重画标签条。@param {object} [next] 会话的浏览器状态 */
		function renderTabs(next) {
			const tabs = next?.tabs ?? [];
			newTab.disabled = tabs.length >= 5;
			tabList.replaceChildren(
				...tabs.map((tab) => {
					const item = element("div", "native-browser-tab");
					item.dataset.active = String(tab.active);
					item.dataset.sleeping = String(tab.sleeping);
					item.dataset.loading = String(tab.loading);
					item.dataset.agent = String(Boolean(tab.agent));
					const label = tab.title || URL.parse(tab.url)?.host || "新标签";
					const select = button(label, () => void tabAction("switch", tab.id), "native-browser-tab-title");
					select.setAttribute("role", "tab");
					select.setAttribute("aria-selected", String(tab.active));
					select.title = [label, tab.url, tab.sleeping ? "休眠中，点开后重新加载" : ""].filter(Boolean).join("\n");
					const close = toolButton("", `关闭标签「${label}」`, "panel-close", () => void tabAction("close", tab.id));
					close.removeAttribute("id");
					close.classList.add("native-browser-tab-close");
					item.append(select, close);
					return item;
				}),
			);
		}

		async function tabAction(op, id) {
			if (mode !== "browser") return;
			try {
				await host.browserTab(browserOwner, op, id);
			} catch (error) {
				if (mode === "browser") feedback(browserStatus, textError(error), "error");
			}
		}

		/** 按最近一次对话框与下次答复显示提示条。@param {object} [next] 会话的浏览器状态 */
		function renderDialog(next) {
			const { dialog, preset } = next ?? {};
			const fresh = dialog && dialog.at > (dismissed.get(browserOwner) ?? 0) ? dialog : undefined;
			const kind = { confirm: "确认框", prompt: "输入框" }[fresh?.type];
			let text = "";
			if (preset)
				text = `下次确认框选确定${preset.text === undefined ? "" : `、输入框填「${preset.text}」`}，用一次后恢复取消。请在网页上重做。`;
			else if (fresh?.type === "alert") text = `网页提示：${fresh.message}`;
			else if (fresh?.accept)
				text = `网页${kind}「${fresh.message}」已按确定处理${fresh.type === "prompt" ? `，填入「${fresh.text}」` : ""}。`;
			else if (fresh?.auto) text = `网页${kind}「${fresh.message}」已自动取消。`;
			else if (fresh) text = `网页${kind}「${fresh.message}」已按取消处理。需要确定时点「下次确定」，再在网页上重做。`;
			// 新的输入框清空上次填的文字；留空时按网页给的默认值。
			if (fresh?.at !== shownDialog) dialogInput.value = "";
			shownDialog = fresh?.at;
			const ask = Boolean(!preset && fresh && kind && !fresh.accept && !fresh.auto);
			dialogBar.hidden = !text;
			dialogText.textContent = text;
			dialogText.title = text;
			dialogInput.hidden = !(ask && fresh.type === "prompt");
			dialogAccept.hidden = !ask;
			dialogReset.hidden = !preset;
			dialogClose.hidden = Boolean(preset);
		}

		async function dialogAction(accept) {
			if (mode !== "browser") return;
			const text = accept && !dialogInput.hidden && dialogInput.value ? dialogInput.value : undefined;
			try {
				await host.browserDialog(browserOwner, accept, text);
			} catch (error) {
				if (mode === "browser") feedback(browserStatus, textError(error), "error");
			}
		}

		const bytes = (value) => {
			if (value < 1024) return `${value} B`;
			if (value < 1024 * 1024) return `${Number((value / 1024).toFixed(1))} KB`;
			return `${Number((value / 1024 / 1024).toFixed(1))} MB`;
		};

		/** 下载的状态文字。@param {object} item 宿主推来的下载 @returns {string} 状态 */
		function downloadStatus({ state, waiting, reason, received, total }) {
			if (waiting) return "等待批准";
			if (state === "progressing")
				return total > 0
					? `${Math.floor((received * 100) / total)}% · ${bytes(received)} / ${bytes(total)}`
					: bytes(received);
			if (state === "completed") return `已完成 · ${bytes(received)}`;
			const reasons = {
				planned: "计划阶段不能下载",
				read: "只读会话不能下载",
				denied: "未经批准，已取消",
				folder: "没能创建下载文件夹",
			};
			return reasons[reason] ?? (state === "cancelled" ? "已取消" : "下载失败");
		}

		/** 按当前会话的下载重画下载条。 */
		function renderDownloads() {
			const list = (downloadStates.get(browserOwner) ?? []).filter(({ hidden }) => !hidden).slice(0, 3);
			downloadList.hidden = !list.length;
			downloadList.replaceChildren(
				...list.map((item) => {
					const row = element("li", "native-browser-download");
					row.dataset.state = item.state;
					const name = element("span", "native-browser-download-name", item.name);
					name.title = item.name;
					row.append(icon("document"), name, element("span", "native-browser-download-status", downloadStatus(item)));
					if (item.state === "progressing") row.append(button("取消", () => void downloadAction(item.id, "cancel")));
					else {
						if (item.state === "completed") row.append(button("打开文件夹", () => void downloadAction(item.id, "reveal")));
						const remove = toolButton("", `从列表移除「${item.name}」`, "panel-close", () => {
							item.hidden = true;
							renderDownloads();
						});
						remove.removeAttribute("id");
						row.append(remove);
					}
					return row;
				}),
			);
		}

		async function downloadAction(id, op) {
			if (mode !== "browser") return;
			try {
				await host.browserDownload(browserOwner, id, op);
			} catch (error) {
				if (mode === "browser") feedback(browserStatus, textError(error), "error");
			}
		}

		function showBrowserState(next) {
			// 换了标签：地址栏换成新标签的地址，放弃上一个标签里没提交的输入。
			if (next?.tab !== browserState?.tab) {
				addressEdited = false;
				browserAddress.value = next?.url ?? "";
			}
			browserState = next;
			renderTabs(next);
			if (next?.url && !addressEdited) browserAddress.value = next.url;
			back.disabled = !next?.canGoBack;
			forward.disabled = !next?.canGoForward;
			reload.disabled = !next?.url;
			agentNote.hidden = !next?.agent;
			renderDialog(next);
			renderDownloads();
			viewport.dataset.page = String(Boolean(next?.url));
			progress.dataset.loading = String(Boolean(next?.loading));
			// 已有网页时错误显示在工具条下；还没有网页时说明居中显示在网页区域。
			showEmpty(next?.url ? "" : next?.error);
			feedback(browserStatus, next?.url ? next?.error || "" : "", "error");
		}

		function showEmpty(error) {
			empty.dataset.error = String(Boolean(error));
			emptyTitle.textContent = error ? "无法打开这个地址" : "输入网址后按回车打开";
			emptyDetail.textContent = error || "支持 HTTP 与 HTTPS 网页，例如 localhost:5173";
		}

		async function navigateAction(action) {
			if (mode !== "browser") return;
			addressEdited = false;
			try {
				await host.browserAction(browserOwner, action);
			} catch (error) {
				if (mode === "browser") feedback(browserStatus, textError(error), "error");
			}
		}
		browserAddress.addEventListener("input", () => {
			addressEdited = true;
		});
		browserToolbar.addEventListener("submit", async (event) => {
			event.preventDefault();
			if (mode !== "browser" || !browserAddress.value.trim()) return;
			const owner = browserOwner;
			addressEdited = false;
			progress.dataset.loading = "true";
			try {
				await host.browserNavigate(owner, browserAddress.value);
			} catch (error) {
				if (mode !== "browser" || owner !== browserOwner) return;
				progress.dataset.loading = "false";
				if (browserState?.url) feedback(browserStatus, textError(error), "error");
				else showEmpty(textError(error));
			}
		});

		function visibility() {
			// 原生 WebContents 位于 DOM 之上。弹层、收起和拖动期间先移开，避免遮住按钮或抢接输入。
			const uncovered =
				mode === "browser" &&
				!document.hidden &&
				!document.querySelector("dialog[open], :popover-open") &&
				!surface.closest("[hidden]") &&
				!document.getElementById("workbench")?.matches("[data-panel-dragging], [data-management], [data-gate]");
			const rect = uncovered ? viewport.getBoundingClientRect() : null;
			const next =
				rect?.width > 2 && rect.height > 2 ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null;
			const key = JSON.stringify(next);
			if (browserOwner === undefined || previousBounds === key || typeof host.browserBounds !== "function") return;
			previousBounds = key;
			void host.browserBounds(browserOwner, next).catch(() => {});
		}

		function refreshLayout() {
			if (mode === "browser") {
				cancelAnimationFrame(frame);
				frame = requestAnimationFrame(visibility);
			}
		}
		const layout = new ResizeObserver(refreshLayout);
		layout.observe(viewport);
		addEventListener("resize", refreshLayout);
		document.addEventListener("scroll", refreshLayout, true);
		document.addEventListener("toggle", visibility, true);
		document.addEventListener("visibilitychange", visibility);
		const workbench = document.getElementById("workbench");
		const chrome = new MutationObserver(() => {
			if (mode === "browser") visibility();
		});
		if (workbench)
			chrome.observe(workbench, {
				attributes: true,
				attributeFilter: [
					"data-panel-dragging",
					"data-panel-side",
					"data-panel",
					"data-sidebar",
					"data-narrow",
					"data-gate",
				],
			});
		// 深浅切换或换皮肤后终端随代码区换色；侧栏换边时浏览器视图尺寸不变只换位置，ResizeObserver 不会触发，这里补一次。
		addEventListener("flower-theme", () => {
			terminal?.postMessage({ type: "theme", theme: terminalPalette() });
			refreshLayout();
		});
		// 插件在四边加或撤区域时浏览器视图可能只换位置，同样补一次。
		addEventListener("flower-layout", refreshLayout);

		/** 收起工具视图：终端进程与画面保留，浏览器视图移开。 */
		function hide() {
			if (!mode) return;
			mode = undefined;
			surface.hidden = true;
			visibility();
		}

		return {
			/** 显示指定工具并绑定当前选择。@param {string} next 工具名 @param {object} selected 当前会话 @returns {void} */
			show(next, selected) {
				if (mode === next && session?.id === selected?.id) {
					session = selected;
					refreshLayout();
					return;
				}
				// 终端只属于一个会话；换了会话的终端由 close() 结束，这里兜底。
				if (terminalOwner && terminalOwner !== selected?.id) closeTerminal();
				hide();
				mode = next;
				session = selected;
				surface.hidden = false;
				terminalView.hidden = mode !== "terminal";
				browserView.hidden = mode !== "browser";
				if (mode === "terminal") {
					terminalPath.textContent = selected?.workspace || "终端";
					terminalPath.title = selected?.path || "";
					if (!selected?.id) {
						showTerminalState("ended");
						feedback(terminalHint, "先选择一个工作区。");
					} else if (terminal) {
						// 回到已有终端：等显示后按新尺寸重新排版。
						requestAnimationFrame(() => terminal?.postMessage({ type: "fit" }));
						if (terminalExit !== undefined) showTerminalState("exited", terminalExit);
					} else void startTerminal();
				}
				if (mode === "browser") {
					const owner = selected?.id ?? "";
					if (owner !== browserOwner) {
						browserOwner = owner;
						browserAddress.value = "";
						addressEdited = false;
						previousBounds = undefined;
						showBrowserState(browserStates.get(owner));
					} else showBrowserState(browserState);
					refreshLayout();
				}
			},
			hide,
			/** 结束当前终端（换会话时由面板调用）。@returns {void} */
			close() {
				closeTerminal();
			},
			refreshVisibility: visibility,
			/** 接收当前面板的事件。@param {object} event Host 事件 @returns {void} */
			receive(event) {
				if (event.panel === "browser" && event.type === "reveal") reveal?.(event.session);
				else if (event.panel === "browser" && event.type === "download") {
					const list = downloadStates.get(event.session) ?? [];
					const index = list.findIndex(({ id }) => id === event.id);
					if (index >= 0) list[index] = { ...event, hidden: list[index].hidden };
					else list.unshift(event);
					downloadStates.set(event.session, list.slice(0, 10));
					if (event.session === browserOwner) renderDownloads();
				} else if (event.panel === "browser") {
					browserStates.set(event.session, event);
					if (event.session === browserOwner) showBrowserState(event);
				}
				// 终端隐藏期间的输出照常写入，回到终端页时内容连续。
				if (event.panel !== "terminal" || event.session !== terminalOwner) return;
				if (event.id === terminalId) processTerminal(event);
				else if (opening && opening.length < openOutputLimit) {
					opening.output.push(event);
					opening.length += event.data?.length ?? 1;
				}
			},
		};
	}
	window.createNativePanels = createNativePanels;
})();
