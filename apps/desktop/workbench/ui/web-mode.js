window.flowerWebMode = (() => {
	const { feedback } = window.flowerUI;
	const names = { native: "模型自带搜索", service: "搜索服务", off: "关闭" };
	// 两种方式搜不了的原因，与 Main 的 state.webSearch.nativeReason、serviceReason 对应。
	const nativeNotes = {
		off: "当前服务商已在服务商设置中关闭联网搜索，这一轮不会搜索",
		model: "当前模型不支持自带搜索，这一轮不会搜索；可换个模型，或切到搜索服务",
		rejected: "当前服务商拒绝了搜索工具，本次运行不会搜索；可切到搜索服务",
	};
	const serviceNotes = {
		unconfigured: (name) => `「${name}」还没填 Key，先在联网设置中填写`,
		deleted: () => "代搜的服务商已删除，去联网设置重新选择",
		disabled: (name) => `「${name}」的服务商已关闭联网搜索，搜不了`,
		model: (name) => `「${name}」不支持自带搜索，去联网设置换一个模型`,
	};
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
			// 当前方式搜不了时按钮带提示点并写明原因；不会自动换用其他方式。
			const blocked = view.mode === "native" ? !view.native : view.mode === "service" && !view.ready;
			chip.dataset.mode = view.mode;
			chip.toggleAttribute("data-unsupported", blocked);
			const nativeNote = nativeNotes[view.nativeReason] ?? "对话时带上当前服务商的搜索工具，由服务商去搜";
			const serviceNote = serviceNotes[view.serviceReason]?.(view.service) ?? `模型需要时调用「${view.service}」搜索`;
			const detail = view.mode === "native" ? nativeNote : view.mode === "service" ? serviceNote : "";
			chip.title = `联网：${names[view.mode]}${detail ? `（${detail}）` : ""}`;
			chip.setAttribute("aria-label", chip.title);
			by("web-mode-native-note").textContent = nativeNote;
			by("web-mode-service-note").textContent = serviceNote;
			for (const option of options) option.setAttribute("aria-pressed", String(option.dataset.webMode === view.mode));
			// 搜不了的搜索服务不能切换过去；已经选中时保持可点，便于看到原因。
			serviceOption.disabled = !view.ready && view.mode !== "service";
		};
	}

	return { mount };
})();
