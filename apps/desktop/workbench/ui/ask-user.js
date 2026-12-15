/** 绑定当前会话的结构化提问卡。
 * @param {HTMLElement} root 提问卡容器
 * @param {object} handlers 提交、取消与焦点恢复
 * @returns {(prompt: object | undefined) => void} 更新当前待答问题
 */
window.flowerQuestion = (root, handlers) => {
	const { element, softScroll } = window.flowerUI;
	const form = root.querySelector("form");
	const body = root.querySelector(".ask-user-body");
	const send = root.querySelector("#answer-question");
	const skip = root.querySelector("#skip-question");
	const stop = root.querySelector("#stop-question");
	const error = root.querySelector("#ask-user-error");
	const hint = root.querySelector("#ask-user-hint");
	const live = document.getElementById("ask-user-live");
	let current;
	let fieldsets = [];
	let sending;
	// 只有一道单选题时点选即回答，省去再点提交；多题或多选仍需确认后提交。
	let quick = false;
	softScroll(body);

	function selections() {
		return fieldsets.map((field) => Array.from(field.querySelectorAll("input:checked"), (input) => Number(input.value)));
	}

	function sync() {
		const busy = Boolean(sending && sending.id === current?.id);
		send.disabled = !current || busy || selections().some((group) => !group.length);
		skip.disabled = busy;
		stop.disabled = busy;
	}

	async function respond(selection) {
		const prompt = current;
		if (!prompt || sending?.id === prompt.id) return;
		const focus = root.contains(document.activeElement) ? document.activeElement : undefined;
		const attempt = { id: prompt.id, focus };
		sending = attempt;
		error.textContent = "";
		sync();
		try {
			const accepted = await handlers.answer(prompt.id, selection);
			if (!accepted && current?.id === prompt.id) error.textContent = "这道问题已结束。";
		} catch {
			if (current?.id === prompt.id) error.textContent = "回答未发送，请重试。";
		} finally {
			if (sending === attempt) sending = undefined;
			sync();
			if (current?.id === prompt.id && document.activeElement === document.body) focus?.focus({ preventScroll: true });
		}
	}

	form.addEventListener("change", sync);
	form.addEventListener("submit", (event) => {
		event.preventDefault();
		if (!send.disabled) void respond(selections());
	});
	// 数字键选中焦点所在题目的第几项，Enter 提交，Esc 跳过。只在焦点位于卡片内时生效，不抢输入框的按键。
	form.addEventListener("keydown", (event) => {
		if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey || !current) return;
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			if (!skip.disabled) void respond(null);
			return;
		}
		if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
			event.preventDefault();
			if (quick && event.target.checked) void respond([[Number(event.target.value)]]);
			else if (!send.disabled) void respond(selections());
			return;
		}
		if (!/^[1-9]$/.test(event.key)) return;
		const field = event.target.closest?.(".ask-user-question") ?? fieldsets[0];
		const input = field?.querySelectorAll("input")[Number(event.key) - 1];
		if (!input) return;
		event.preventDefault();
		input.checked = input.type === "radio" || !input.checked;
		input.focus({ preventScroll: true });
		sync();
		if (quick) void respond([[Number(input.value)]]);
	});
	skip.addEventListener("click", () => void respond(null));
	stop.addEventListener("click", () => {
		if (current && !stop.disabled) handlers.cancel(current);
	});

	return (prompt) => {
		if (prompt?.id === current?.id) return;
		// 等待期间禁用点击按钮会让 Chromium 失去焦点。只有焦点仍在卡片或落到正文时才恢复。
		const wasFocused =
			root.contains(document.activeElement) ||
			(sending?.id === current?.id && sending?.focus && document.activeElement === document.body);
		current = prompt;
		error.textContent = "";
		root.hidden = !prompt;
		// 群聊成员的提问写明是哪位伙伴。
		const who = prompt?.member ? `「${prompt.member.name}」问你：` : "";
		live.textContent = prompt
			? prompt.member
				? `${who}${prompt.questions.length} 个问题待回答。`
				: `当前会话有 ${prompt.questions.length} 个问题待回答。`
			: "";
		body.scrollTop = 0;
		const questions = prompt?.questions ?? [];
		quick = questions.length === 1 && !questions[0].multiple;
		root.toggleAttribute("data-quick", quick);
		hint.textContent = `${who}${
			quick
				? "点选或按数字键即回答，Esc 跳过"
				: questions.length > 1
					? `共 ${questions.length} 题，选好后提交，Esc 跳过`
					: "可多选，选好后提交，Esc 跳过"
		}`;
		fieldsets = questions.map(({ question, options, multiple }, index) => {
			const fieldset = element("fieldset", "ask-user-question");
			const legend = element("legend", "", question);
			if (multiple) legend.append(element("span", "ask-user-multiple", "可多选"));
			const choices = element("div", "ask-user-options");
			for (const [option, label] of options.entries()) {
				const row = element("label", "ask-user-option");
				const input = element("input");
				input.type = multiple ? "checkbox" : "radio";
				input.name = `ask-user-${index}`;
				input.value = String(option);
				// 序号只是视觉提示，读屏仍按选项文字朗读。
				const key = element("span", "ask-user-key", String(option + 1));
				key.setAttribute("aria-hidden", "true");
				row.append(input, key, element("span", "ask-user-label", label));
				// 鼠标点选（detail > 0）直接回答；键盘方向键切换只改变选中，Enter 再回答。
				row.addEventListener("click", (event) => {
					if (quick && event.detail > 0) void respond([[option]]);
				});
				choices.append(row);
			}
			fieldset.append(legend, choices);
			return fieldset;
		});
		body.replaceChildren(...fieldsets);
		sync();
		if (wasFocused) {
			if (prompt) fieldsets[0]?.querySelector("input").focus({ preventScroll: true });
			else handlers.restoreFocus();
		}
	};
};
