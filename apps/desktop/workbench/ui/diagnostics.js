(() => {
	/**
	 * 设置中的「诊断」：版本信息、WSL 加速（装了 WSL 时）、网络代理与运行日志几组设置行（D1）。进入栏目时向 Main 读取最新信息。
	 * 代理选「跟随系统」「不使用代理」时即改即存；选「手动」时出现地址行，点「保存」前不改变当前生效的设置，
	 * 此时离开栏目先确认（S5）。
	 * @param host 工作台受限接口
	 * @returns {void}
	 */
	function createDiagnostics(host) {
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
				["应用版本", `${info.version}（${info.channel} 渠道）`],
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
			const label = element("div", "settings-row-label");
			label.append(element("span", "settings-row-name", distro), element("span", "settings-row-hint", hint));
			const tag = element("span", "management-badge", text);
			if (badge) tag.dataset.state = badge;
			const control = element("div", "settings-row-control");
			control.append(tag);
			const row = element("div", "settings-row");
			row.dataset.part = "settings-row";
			row.append(label, control);
			return row;
		}

		// 读取发行版要调用 wsl.exe，不挡住其他信息；没装 WSL 时整组隐藏。
		async function renderWsl() {
			const rows = await host.wslAcceleration().catch(() => []);
			by("diagnostics-wsl").hidden = !rows.length;
			by("diagnostics-wsl-rows").replaceChildren(...rows.map(wslRow));
		}

		pane.addEventListener("managemententer", async () => {
			feedback(proxyStatus, "");
			feedback(status, "");
			void renderWsl();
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
		by("diagnostics-export").onclick = async () => {
			try {
				const path = await host.exportDiagnostics();
				if (path) feedback(status, `已导出到 ${path}`);
			} catch (error) {
				feedback(status, errorMessage(error), "error");
			}
		};
	}

	window.createDiagnostics = createDiagnostics;
})();
