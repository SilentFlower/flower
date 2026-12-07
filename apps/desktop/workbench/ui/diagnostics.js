(() => {
	/**
	 * 设置中的「诊断」：版本信息、网络代理与运行日志。进入栏目时向 Main 读取最新信息。
	 * @param host 工作台受限接口
	 * @returns {void}
	 */
	function createDiagnostics(host) {
		const { element, feedback } = window.flowerUI;
		const by = (id) => document.getElementById(id);
		const pane = by("diagnostics-settings");
		const form = by("proxy-form");
		const proxyStatus = by("proxy-status");
		const status = by("diagnostics-status");
		const errorMessage = (error) =>
			String(error?.message ?? error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
		const mode = () => form.querySelector('input[name="proxy-mode"]:checked')?.value ?? "system";

		function syncAddress() {
			by("proxy-url-field").hidden = mode() !== "manual";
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
				["日志目录", info.logDirectory],
			].filter(([, value]) => value);
			by("diagnostics-facts").replaceChildren(
				...facts.flatMap(([label, value]) => [element("dt", "", label), element("dd", "", value)]),
			);
			for (const input of form.querySelectorAll('input[name="proxy-mode"]'))
				input.checked = input.value === info.proxy.mode;
			by("proxy-url").value = info.proxy.url ?? "";
			syncAddress();
		}

		pane.addEventListener("managemententer", async () => {
			feedback(proxyStatus, "");
			feedback(status, "");
			try {
				render(await host.diagnostics());
			} catch (error) {
				feedback(status, errorMessage(error), "error");
			}
		});
		form.addEventListener("change", (event) => {
			if (event.target.name === "proxy-mode") syncAddress();
		});
		form.addEventListener("submit", async (event) => {
			event.preventDefault();
			try {
				const saved = await host.saveProxy(mode(), by("proxy-url").value);
				by("proxy-url").value = saved.url ?? "";
				feedback(proxyStatus, "已保存，新发起的请求按此设置连接。");
			} catch (error) {
				feedback(proxyStatus, errorMessage(error), "error");
			}
		});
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
