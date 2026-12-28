(() => {
	/**
	 * 设置中的「直接对话」：不选工作区时文件放在哪里。改了即存，只影响之后的新对话。
	 * @param {object} host 工作台受限接口 @returns {void}
	 */
	function createDirectSettings(host) {
		const { customized, feedback } = window.flowerUI;
		const by = (id) => document.getElementById(id);
		const status = by("direct-folder-status");
		const errorMessage = (error) =>
			String(error?.message ?? error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");

		/** 画出实际位置；想用的位置用不了时写明原因。@param {{path: string, custom: boolean, reason?: string}} view 位置 @returns {void} */
		function render({ path, custom, reason }) {
			by("direct-folder-path").textContent = path;
			customized(by("direct-folder-title"), custom, () => void run(() => host.resetDirectFolder()));
			feedback(status, reason ? `原来的位置用不了（${reason}），现在放在上面这里。` : "", reason && "error");
		}
		async function run(task) {
			try {
				const view = await task();
				if (view) render(view);
			} catch (error) {
				feedback(status, errorMessage(error), "error");
			}
		}
		by("direct-settings").addEventListener("managemententer", () => void run(() => host.directFolder()));
		by("direct-folder-choose").onclick = () => void run(() => host.chooseDirectFolder());
		by("direct-folder-open").onclick = () => void run(() => host.openDirectFolder());
	}

	window.createDirectSettings = createDirectSettings;
})();
