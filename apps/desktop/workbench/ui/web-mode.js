window.flowerWebMode = (() => {
	const { feedback } = window.flowerUI;
	const names = { native: "模型自带搜索", service: "搜索服务", off: "关闭" };
	const errorMessage = (error) =>
		String(error?.message ?? error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");

	/**
	 * 输入框的「联网」切换：全局一个联网方式，与设置 › 联网是同一个值，选择后从下一轮起生效。
	 * 显示数据来自 Main 的 state.webSearch，选择的结果以下一次推送的状态为准。
	 * @param {{setWebMode: (mode: string) => Promise<unknown>}} host 工作台受限接口
	 * @returns {(next: {ready?: boolean, webSearch?: {mode: string, service: string, ready: boolean, native: boolean}}) => void} 按状态刷新
	 */
	function mount(host) {
		const by = (id) => document.getElementById(id);
		const chip = by("web-mode-open");
		const picker = by("web-mode-picker");
		const status = by("web-mode-status");
		const options = [...picker.querySelectorAll("[data-web-mode]")];
		const serviceOption = options.find((option) => option.dataset.webMode === "service");

		for (const option of options)
			option.addEventListener("click", async () => {
				feedback(status, "");
				try {
					await host.setWebMode(option.dataset.webMode);
					picker.hidePopover();
					chip.focus();
				} catch (error) {
					feedback(status, errorMessage(error), "error");
				}
			});
		by("web-mode-settings").addEventListener("click", () => {
			picker.hidePopover();
			window.flowerManagement.show("web", chip);
		});
		picker.addEventListener("toggle", (event) => {
			if (event.newState === "closed") feedback(status, "");
		});

		return (next) => {
			const view = next.webSearch;
			chip.disabled = !next.ready || !view;
			if (!view) return;
			// 选了模型自带而当前模型不支持时，这一轮不会联网搜索，也不会自动换用搜索服务：按钮带提示点并写明原因。
			const unsupported = view.mode === "native" && !view.native;
			chip.dataset.mode = view.mode;
			chip.toggleAttribute("data-unsupported", unsupported);
			const detail = unsupported
				? "（当前模型不支持，不会联网搜索）"
				: view.mode === "service"
					? ` · ${view.service}`
					: "";
			chip.title = `联网：${names[view.mode]}${detail}`;
			chip.setAttribute("aria-label", chip.title);
			by("web-mode-native-note").textContent = view.native
				? "用当前模型的服务商自带的联网搜索"
				: "当前模型不支持，不会联网搜索；可切到搜索服务";
			by("web-mode-service-note").textContent = view.ready
				? `由模型调用「${view.service}」搜索`
				: `「${view.service}」未配置，先在联网设置中填写`;
			for (const option of options) option.setAttribute("aria-pressed", String(option.dataset.webMode === view.mode));
			// 未配置的搜索服务不能切换过去；已经选中时保持可点，便于看到原因。
			serviceOption.disabled = !view.ready && view.mode !== "service";
		};
	}

	return { mount };
})();
