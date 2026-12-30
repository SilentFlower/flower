/** 绑定当前会话的结构化提问卡。
 * @param {HTMLElement} root 提问卡容器
 * @param {object} handlers 提交、取消与焦点恢复
 * @returns {(prompt: object | undefined) => void} 更新当前待答问题
 */
window.flowerQuestion = (root, handlers) => {
	const { element, icon, softScroll } = window.flowerUI;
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
	let defaultHint = "";
	// 上次同步时选中的选项，用来认出「又点了一次已选中的单选项」。
	let picked = new Set();
	// 切走时还没提交的回答，按会话各留一份：一个会话同时只有一张提问卡，下一张会换掉它。
	const drafts = new Map();
	softScroll(body);

	/** 逐题的选项索引与自己写的字，就是提交给宿主的回答。 */
	function selections() {
		return fieldsets.map((field) => ({
			selected: Array.from(field.querySelectorAll("input:checked"), (input) => Number(input.value)),
			text: field.querySelector("textarea")?.value.trim() ?? "",
		}));
	}

	const written = () => selections().some(({ text }) => text);
	// 写了字就不再点选即回答：这段字可能是备注，要等用户自己提交。
	const instant = () => quick && !written();

	function sync() {
		const busy = Boolean(sending && sending.id === current?.id);
		const unanswered = selections().some(({ selected, text }) => !selected.length && !text);
		send.disabled = !current || busy || unanswered;
		skip.disabled = busy;
		stop.disabled = busy;
		picked = new Set(body.querySelectorAll("input:checked"));
		root.toggleAttribute("data-quick", instant());
		// 写了字以后 Esc 不再跳过，提示跟着换。
		if (!written()) hint.textContent = defaultHint;
		else hint.textContent = unanswered ? "还有题没答，答完后提交" : "Enter 提交，Shift+Enter 换行";
	}

	/** 单题的回答：点选、数字键直接回答时用。 */
	const only = (option) => [{ selected: [option], text: "" }];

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
			if (accepted) drafts.delete(prompt.session);
			else if (current?.id === prompt.id) error.textContent = "这道问题已结束。";
		} catch {
			if (current?.id === prompt.id) error.textContent = "回答未发送，请重试。";
		} finally {
			if (sending === attempt) sending = undefined;
			sync();
			if (current?.id === prompt.id && document.activeElement === document.body) focus?.focus({ preventScroll: true });
		}
	}

	form.addEventListener("change", sync);
	form.addEventListener("input", sync);
	form.addEventListener("submit", (event) => {
		event.preventDefault();
		if (!send.disabled) void respond(selections());
	});
	// 数字键选中焦点所在题目的第几项，Enter 提交，Esc 跳过。只在焦点位于卡片内时生效，不抢输入框的按键。
	form.addEventListener("keydown", (event) => {
		if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey || !current) return;
		const writing = event.target.localName === "textarea";
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			// 写了字时 Esc 只离开输入框，不跳过：一按就丢掉写好的回答太容易误触，要跳过得点按钮。
			if (written()) {
				if (writing) event.target.closest(".ask-user-question").querySelector("input").focus({ preventScroll: true });
			} else if (!skip.disabled) void respond(null);
			return;
		}
		if (event.key === "Enter" && (writing ? !event.shiftKey : event.target.localName === "input")) {
			event.preventDefault();
			if (!send.disabled) void respond(selections());
			return;
		}
		if (writing || !/^[1-9]$/.test(event.key)) return;
		const field = event.target.closest?.(".ask-user-question") ?? fieldsets[0];
		const input = field?.querySelectorAll("input")[Number(event.key) - 1];
		if (!input) return;
		event.preventDefault();
		const answer = instant();
		// 再按一次取消选中：选过又想只写自己的回答时，单选也要能退回没选。
		input.checked = answer || !input.checked;
		input.focus({ preventScroll: true });
		sync();
		if (answer) void respond(only(Number(input.value)));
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
		if (current) drafts.set(current.session, { id: current.id, answers: selections() });
		const draft = drafts.get(prompt?.session);
		const kept = draft?.id === prompt?.id ? draft?.answers : undefined;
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
		defaultHint = `${who}${
			quick
				? "点选或按数字键即回答，Esc 跳过"
				: questions.length > 1
					? `共 ${questions.length} 题，答完后提交，Esc 跳过`
					: "可多选，选好后提交，Esc 跳过"
		}`;
		fieldsets = questions.map(({ question, options, multiple, choicesOnly }, index) => {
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
				input.checked = Boolean(kept?.[index].selected.includes(option));
				// 原生单选项选中后点不掉；再点一次取消，才能改成只写自己的回答。
				input.addEventListener("click", () => {
					if (multiple || instant() || !picked.has(input)) return;
					input.checked = false;
					// 这样取消时浏览器不发 change，要自己同步，否则下一次点会被当成又一次取消。
					sync();
				});
				// 序号只是视觉提示，读屏仍按选项文字朗读。
				const key = element("span", "ask-user-key", String(option + 1));
				key.setAttribute("aria-hidden", "true");
				row.append(input, key, element("span", "ask-user-label", label));
				// 鼠标点选（detail > 0）直接回答；键盘方向键切换只改变选中，Enter 再回答。
				row.addEventListener("click", (event) => {
					if (instant() && event.detail > 0) void respond(only(option));
				});
				choices.append(row);
			}
			if (!choicesOnly) {
				const row = element("label", "ask-user-own");
				const text = element("textarea");
				text.rows = 1;
				// 与 ask-user.mjs 的 answerLength 一致。
				text.maxLength = 4000;
				text.placeholder = "自己写回答，或给所选项加备注";
				text.setAttribute("aria-label", `自己写回答，或给所选项加备注：${question}`);
				text.value = kept?.[index].text ?? "";
				softScroll(text);
				row.append(icon("pencil"), text);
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
