(() => {
	const megabyte = 1024 * 1024;
	/** 文件大小。@param {number} bytes 字节数 @returns {string} 如 1.2 MB */
	const sizeText = (bytes) =>
		bytes < megabyte ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / megabyte).toFixed(1)} MB`;

	/**
	 * 设置中的「诊断」：导出诊断包、检查结果（装了 WSL 时含加速状态）、网络代理、版本与日志。进入栏目时向 Main 读取最新信息并检查一次。
	 * 代理选「跟随系统」「不使用代理」时即改即存；选「手动」时出现地址行，点「保存」前不改变当前生效的设置，
	 * 此时离开栏目先确认（S5）。
	 * @param host 工作台受限接口
	 * @param {{notify: (text: string) => void}} options 工作台提示
	 * @returns {{open: (session?: string) => void, available: () => boolean}} 打开导出弹窗（可先选好一条对话），以及「诊断」插件是否开着
	 */
	function createDiagnostics(host, { notify }) {
		const { customized, element, feedback } = window.flowerUI;
		const by = (id) => document.getElementById(id);
		const pane = by("diagnostics-settings");
		const form = by("proxy-form");
		const proxyStatus = by("proxy-status");
		const status = by("diagnostics-status");
		const errorMessage = (error) =>
			String(error?.message ?? error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
		const mode = () => form.querySelector('input[name="proxy-mode"]:checked')?.value ?? "system";

		// 当前生效的代理模式与地址：切回原模式不再保存、离开确认与即改即存失败后恢复都以此为准。
		let savedMode = "system";
		let savedUrl = "";

		function syncAddress() {
			by("proxy-url-field").hidden = mode() !== "manual";
		}

		function pick(value) {
			for (const input of form.querySelectorAll('input[name="proxy-mode"]')) input.checked = input.value === value;
			syncAddress();
		}

		/** 实际生效的不是「跟随系统」（默认）时标「已自定义」，恢复默认即切回跟随系统并保存。@returns {void} */
		function markProxy() {
			customized(by("proxy-mode-title"), savedMode !== "system", () => {
				pick("system");
				void saveProxy();
			});
		}

		async function saveProxy() {
			const next = mode();
			try {
				const saved = await host.saveProxy(next, by("proxy-url").value);
				savedMode = saved.mode ?? next;
				savedUrl = saved.url ?? "";
				by("proxy-url").value = savedUrl;
				markProxy();
				feedback(proxyStatus, "已保存，新发起的请求按此设置连接。");
			} catch (error) {
				// 即改即存失败时选项回到实际生效的方式；手动地址保存失败则留在地址行里修改。
				if (next !== "manual" && mode() === next) pick(savedMode);
				feedback(proxyStatus, errorMessage(error), "error");
			}
		}

		function render(info) {
			const facts = [
				[
					"应用版本",
					`${info.version}（${{ stable: "正式版", qa: "验收包", enterprise: "企业版" }[info.channel] ?? info.channel}）`,
				],
				["平台", `${info.platform} ${info.arch}`],
				["系统版本", info.system],
				["Electron", info.electron],
				["Chromium", info.chrome],
				["Node", info.node],
				["pi", info.pi],
			].filter(([, value]) => value);
			by("diagnostics-log-path").textContent = info.logDirectory ?? "";
			by("diagnostics-facts").replaceChildren(
				...facts.flatMap(([label, value]) => [element("dt", "", label), element("dd", "", value)]),
			);
			savedMode = info.proxy.mode;
			savedUrl = info.proxy.url ?? "";
			by("proxy-url").value = savedUrl;
			pick(savedMode);
			markProxy();
		}

		/**
		 * WSL 加速的一行：已启用（助手版本与架构）、尚未使用、正在启动或不可用（原因与改法）。
		 * @param {{ distro: string, state: string, version?: string, arch?: string, reason?: string }} item 发行版状态
		 * @returns {HTMLElement} 设置行
		 */
		function wslRow({ distro, state, version, arch, reason }) {
			const helper = version && `助手 ${version} · ${arch}`;
			const [badge, text, hint] =
				state === "failed"
					? ["failed", "不可用", `${reason}现已退回逐个读取，结果相同但较慢。`]
					: state === "ready"
						? ["enabled", "已启用", helper]
						: state === "starting"
							? ["", "正在启动", "发行版首次启动可能需要几秒。"]
							: version
								? ["enabled", "已启用", `空闲时已退出，下次使用时自动启动（${helper}）。`]
								: ["", "尚未使用", "打开这个发行版里的工作区时自动启用。"];
			return statusRow(`WSL 加速 · ${distro}`, hint, text, badge);
		}

		/** 一行状态：名称、说明与右侧的标记。@param {string} name 名称 @param {string} hint 说明 @param {string} text 标记 @param {string} [tone] 标记状态 @returns {HTMLElement} 设置行 */
		function statusRow(name, hint, text, tone) {
			const label = element("div", "settings-row-label");
			label.append(element("span", "settings-row-name", name), element("span", "settings-row-hint", hint));
			const tag = element("span", "management-badge", text);
			if (tone) tag.dataset.state = tone;
			const control = element("div", "settings-row-control");
			control.append(tag);
			const row = element("div", "settings-row");
			row.dataset.part = "settings-row";
			row.append(label, control);
			return row;
		}

		const checkStates = {
			ok: ["正常", "enabled"],
			warn: ["留意", "warning"],
			error: ["有问题", "failed"],
			off: ["未启用", ""],
		};
		let checking;
		/** 逐项检查并画出结果；上一次还没查完时只保留最新的一次。@returns {Promise<void>} */
		async function runChecks() {
			const own = Symbol();
			checking = own;
			const rows = by("diagnostics-checks");
			rows.dataset.busy = "";
			by("diagnostics-recheck").disabled = true;
			if (!rows.children.length) rows.append(statusRow("正在检查…", "看看模型服务、联网与插件能不能用。", "", ""));
			void renderWsl();
			try {
				const results = await host.diagnosticChecks();
				if (checking !== own) return;
				rows.replaceChildren(
					...results.map(({ name, state, detail }) => statusRow(name, detail, ...(checkStates[state] ?? checkStates.off))),
				);
			} catch (error) {
				if (checking === own) rows.replaceChildren(statusRow("没有查完", errorMessage(error), "有问题", "failed"));
			} finally {
				if (checking === own) {
					delete rows.dataset.busy;
					by("diagnostics-recheck").disabled = false;
				}
			}
		}

		// 读取发行版要调用 wsl.exe，不挡住其他信息；没装 WSL 时整组隐藏。
		async function renderWsl() {
			const rows = await host.wslAcceleration().catch(() => []);
			by("diagnostics-wsl").hidden = !rows.length;
			by("diagnostics-wsl").replaceChildren(...rows.map(wslRow));
		}

		pane.addEventListener("managemententer", async () => {
			feedback(proxyStatus, "");
			feedback(status, "");
			void runChecks();
			try {
				render(await host.diagnostics());
			} catch (error) {
				feedback(status, errorMessage(error), "error");
			}
		});
		form.addEventListener("change", (event) => {
			if (event.target.name !== "proxy-mode") return;
			syncAddress();
			feedback(proxyStatus, "");
			if (mode() === "manual") by("proxy-url").focus();
			else if (mode() !== savedMode) void saveProxy();
		});
		form.addEventListener("submit", (event) => {
			event.preventDefault();
			void saveProxy();
		});
		// 选了「手动」而地址还没保存（含刚从其他方式切到手动）时算未保存的修改。
		window.flowerManagement.guard(
			"diagnostics",
			() => mode() === "manual" && (savedMode !== "manual" || by("proxy-url").value.trim() !== savedUrl),
		);
		by("diagnostics-open-logs").onclick = async () => {
			try {
				await host.openLogFolder();
				feedback(status, "");
			} catch (error) {
				feedback(status, errorMessage(error), "error");
			}
		};
		by("diagnostics-copy").onclick = async () => {
			try {
				await host.copyText((await host.diagnostics()).text);
				feedback(status, "已复制诊断信息。");
			} catch (error) {
				feedback(status, errorMessage(error), "error");
			}
		};
		by("diagnostics-recheck").onclick = () => void runChecks();
		by("diagnostics-report").onclick = () => void open();

		// 导出弹窗。准备好的一份只在选项没变时沿用，改了对话、描述或附件就重新准备。
		const dialog = by("diagnostics-dialog");
		const picker = by("diagnostics-session");
		const note = by("diagnostics-note");
		const attachments = by("diagnostics-attachments");
		const attachmentsRow = by("diagnostics-attachments-row");
		const conversation = by("diagnostics-conversation");
		const message = by("diagnostics-feedback");
		const redrawPicker = window.flowerSelect.mirror(picker, "出问题的对话");
		const pickerButton = by("diagnostics-session-choice");
		const controls = [by("diagnostics-view"), by("diagnostics-save"), pickerButton, note, attachments];
		let prepared;
		let busy = false;
		let reading;
		let opener;
		// 弹窗这一次打开的标记，关掉就换：上一次打开时还没返回的结果不能改到这一次的选择上，否则会导出别的对话。
		let session;

		const options = () => ({
			...(picker.value && { session: picker.value }),
			note: note.value.trim(),
			attachments: Boolean(picker.value) && attachments.checked,
		});

		/** 读选中对话的轮数与大小，写进清单。@returns {Promise<void>} */
		async function describe() {
			const own = Symbol();
			reading = own;
			const id = picker.value;
			conversation.hidden = attachmentsRow.hidden = by("diagnostics-privacy").hidden = !id;
			attachments.checked = false;
			if (!id) return;
			conversation.lastElementChild.textContent = "对话原文，含子代理与侧边追问";
			attachmentsRow.hidden = true;
			try {
				const { turns, bytes, attachments: files } = await host.diagnosticContents(id);
				if (reading !== own) return;
				conversation.lastElementChild.textContent = `对话原文，含子代理与侧边追问（${turns} 轮，${sizeText(bytes)}）`;
				const kept = files.filter(({ size }) => size !== undefined);
				attachmentsRow.hidden = !kept.length;
				attachmentsRow.lastElementChild.textContent = `附件原文件与图片（${kept.length} 个附件，${sizeText(kept.reduce((sum, { size }) => sum + size, 0))}）；原样带上，里面的密钥不会去掉。不勾选时只列名称`;
			} catch {
				// 大小只是参考，读不到时照常能导出。
			}
		}

		/** 按当前选项准备好一份，没变时沿用。@returns {Promise<object>} 准备好的一份 */
		async function prepare() {
			const own = session;
			const key = JSON.stringify(options());
			if (prepared?.key === key) return prepared;
			// 大小还没读完也不用等，准备时会停下它。
			reading = undefined;
			prepared = undefined;
			feedback(message, "正在整理对话与日志…");
			const pack = { key, ...(await host.prepareDiagnosticPack(options())) };
			if (session !== own) throw new Error("已停止准备诊断包。");
			prepared = pack;
			return pack;
		}

		/** 做一件事期间锁住按钮，出错写在弹窗里。@param {() => Promise<void>} task 操作 @returns {Promise<void>} */
		async function run(task) {
			if (busy) return;
			busy = true;
			const own = session;
			for (const control of controls) control.disabled = true;
			try {
				await task();
			} catch (error) {
				// 整理途中关掉弹窗会停下来，不用再报，也别写进重新打开的弹窗。
				if (session === own) feedback(message, errorMessage(error), "error");
			} finally {
				busy = false;
				for (const control of controls) control.disabled = false;
			}
		}
		const omittedNote = ({ omitted }) => (omitted.length ? `内容太大，省略了 ${omitted.length} 处，说明里写明了。` : "");

		by("diagnostics-view").onclick = () =>
			void run(async () => {
				const pack = await prepare();
				await host.openDiagnosticPack(pack.id);
				feedback(message, `已打开整理好的文件夹，从「说明.md」看起；不想发的文件可以直接删掉再保存。${omittedNote(pack)}`);
			});
		by("diagnostics-form").addEventListener("submit", (event) => {
			event.preventDefault();
			void run(async () => {
				const pack = await prepare();
				feedback(message, omittedNote(pack));
				const own = session;
				const path = await host.saveDiagnosticPack(pack.id);
				if (!path) return;
				if (session === own) dialog.close();
				notify(`诊断包已保存到 ${path}`);
			});
		});
		picker.addEventListener("change", () => {
			feedback(message, "");
			void describe();
		});
		by("diagnostics-cancel").onclick = () => dialog.close();
		dialog.addEventListener("close", () => {
			session = undefined;
			prepared = undefined;
			reading = undefined;
			void host.discardDiagnosticPack().catch(() => {});
			if (opener?.isConnected && opener.checkVisibility()) opener.focus({ preventScroll: true });
		});

		/**
		 * 打开导出弹窗。
		 * @param {string} [wanted] 先选好的对话，不给时选最近活动的一条；已经删除时不换成别的，请用户重新选
		 * @returns {Promise<void>}
		 */
		async function open(wanted) {
			const own = Symbol();
			session = own;
			opener = document.activeElement;
			feedback(message, "");
			note.value = "";
			const none = element("option", "", "不带对话，只有日志与配置");
			none.value = "";
			picker.replaceChildren(none);
			redrawPicker();
			dialog.showModal();
			try {
				const listed = await host.diagnosticSessions(wanted);
				if (session !== own) return;
				picker.replaceChildren(
					...listed.map(({ id, title, at, failed }) => {
						const when = at
							? new Date(at).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })
							: "";
						const option = element("option", "", [title, when, failed && "最后一轮没有完成"].filter(Boolean).join(" · "));
						option.value = id;
						return option;
					}),
					none,
				);
				const found = !wanted || listed.some(({ id }) => id === wanted);
				picker.value = found ? (wanted ?? listed[0]?.id ?? "") : "";
				if (!found) feedback(message, "这条对话已经不在了，请重新选择。", "error");
				redrawPicker();
			} catch (error) {
				if (session !== own) return;
				feedback(message, errorMessage(error), "error");
			}
			await describe();
			if (session === own) (picker.value === wanted ? note : pickerButton).focus();
		}
		return {
			open: (session) => void open(session),
			// 设置栏目按钮由「诊断」插件登记生成，停用后就没有，各处入口随之收起。
			available: () => Boolean(by("settings-diagnostics")),
		};
	}

	window.createDiagnostics = createDiagnostics;
})();
