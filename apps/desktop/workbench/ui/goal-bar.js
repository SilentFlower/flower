window.flowerGoals = (() => {
	const { button, element, feedback, icon, softScroll } = window.flowerUI;
	const statusNames = { active: "进行中", paused: "已暂停", complete: "已完成", blocked: "卡住", limited: "已到上限" };
	const todoMarks = { pending: ["○", "待办"], active: ["▸", "进行中"], done: ["✓", "已完成"] };

	/** 用时：不到 1 分写秒，不到 1 小时写分，再长写小时与分。@param {number} ms 毫秒 @returns {string} 如「6 分」 */
	function duration(ms) {
		const minutes = Math.floor(ms / 60000);
		if (minutes < 1) return `${Math.max(0, Math.round(ms / 1000))} 秒`;
		if (minutes < 60) return `${minutes} 分`;
		return `${Math.floor(minutes / 60)} 小时${minutes % 60 ? ` ${minutes % 60} 分` : ""}`;
	}

	/** 上限的一句话。@param {{rounds: number, tokens?: number}} limit 上限 @returns {string} 如「最多 20 轮 · 不限 tokens」 */
	function limitText({ rounds, tokens }) {
		return `最多 ${rounds} 轮 · ${tokens ? `tokens 上限 ${window.flowerUsage.tokens(tokens)}` : "不限 tokens"}`;
	}

	/**
	 * 输入框上方的目标条：开关打开、还没发出目标时显示待发上限；目标存在时显示状态、进度、依据、清单与操作。
	 * 状态全部来自 Main，操作结果以下一次推送的状态为准。
	 * @param {HTMLElement} node 容器
	 * @param {object} actions 目标操作
	 * @param {(action: "pause" | "resume" | "end" | "limit", value?: object) => Promise<unknown>} actions.control 暂停、继续、结束或改上限
	 * @param {(limit: {rounds: number, tokens?: number}) => Promise<unknown>} actions.draft 调整待发上限
	 * @param {(title: string, detail: string, apply: string, danger?: boolean) => Promise<boolean>} actions.confirm 确认框
	 * @param {(node: HTMLElement) => {update(text: string): void}} actions.markdown 在节点中渲染 Markdown
	 * @returns {(view: {draft?: object, goal?: object} | undefined) => void} 按 state.goal 刷新
	 */
	function bar(node, actions) {
		const head = element("div", "goal-head");
		const label = element("span", "goal-label");
		const labelText = element("span");
		label.append(icon("target"), labelText);
		const badge = element("span", "goal-state");
		const meta = element("span", "goal-meta");
		const controls = element("div", "goal-actions");
		const pause = button("暂停", () => run(() => actions.control("pause")));
		const resume = button("继续", () => run(() => actions.control("resume")), "quiet goal-resume");
		const adjust = button("调整上限", () => openLimit());
		const end = button("结束", () => finish());
		const close = button("关闭", () => run(() => actions.control("end")));
		controls.append(pause, resume, adjust, end, close);
		head.append(label, badge, meta, controls);
		const objectiveRow = element("div", "goal-objective-row");
		const objective = element("p", "goal-objective");
		const expand = button("全文", () => toggleObjective());
		expand.classList.add("goal-expand");
		objectiveRow.append(objective, expand);
		const reason = element("p", "goal-reason");
		const summary = element("details", "goal-summary");
		const summaryBody = element("div", "goal-summary-body message-text markdown-reply");
		const summaryText = actions.markdown(summaryBody);
		summary.append(element("summary", "", "依据"), summaryBody);
		const todos = element("details", "goal-todos");
		const todoSummary = element("summary");
		const todoList = element("ol", "goal-todo-list");
		todos.append(todoSummary, todoList);
		const form = element("form", "goal-limit");
		form.hidden = true;
		const rounds = element("input");
		rounds.type = "number";
		rounds.min = "1";
		rounds.max = "200";
		rounds.step = "1";
		rounds.required = true;
		rounds.setAttribute("aria-label", "最多轮数");
		const tokens = element("input");
		tokens.type = "number";
		tokens.min = "1";
		tokens.max = "10000";
		tokens.step = "1";
		tokens.placeholder = "不限";
		tokens.setAttribute("aria-label", "tokens 上限（万）");
		const roundsField = element("label", "goal-limit-field");
		roundsField.append("最多 ", rounds, " 轮");
		const tokensField = element("label", "goal-limit-field");
		tokensField.append("tokens 上限 ", tokens, " 万");
		const save = button("保存", () => {}, "primary");
		save.type = "submit";
		const cancel = button("取消", () => closeLimit(), "secondary");
		form.append(
			roundsField,
			tokensField,
			element("span", "goal-limit-hint", "与用量统计同口径；一轮之内不打断"),
			cancel,
			save,
		);
		// 展开的目标原文、依据与清单都可能超出高度，用自动隐藏的细滚动条。
		for (const scroller of [objective, summaryBody, todoList]) softScroll(scroller);
		const note = element("p", "goal-note feedback");
		note.setAttribute("role", "status");
		node.append(head, objectiveRow, reason, summary, todos, form, note);
		let current;
		let expanded = false;
		let waiting = false;
		let timer;
		let summaryKey;

		/**
		 * 发起操作：进行中停用按钮，失败时在条内说明 Main 给出的原因。
		 * @param {() => Promise<unknown>} task 操作
		 * @returns {Promise<boolean>} 是否成功
		 */
		async function run(task) {
			if (waiting) return false;
			waiting = true;
			feedback(note, "");
			sync();
			try {
				await task();
				return true;
			} catch (error) {
				// 去掉 IPC 加的前缀，只显示 Main 的说明。
				const message = error?.message?.replace(/^Error invoking remote method '[^']+': Error: /, "");
				feedback(note, message || "操作未完成，请重试。", "error");
				return false;
			} finally {
				waiting = false;
				sync();
			}
		}
		async function finish() {
			if (!(await actions.confirm("结束目标？", "对话记录会保留，之后不再自动续轮。", "结束目标", true))) return;
			await run(() => actions.control("end"));
		}
		function toggleObjective() {
			expanded = !expanded;
			sync();
		}
		function openLimit() {
			const limit = current?.goal?.limit ?? current?.draft;
			if (!limit) return;
			rounds.value = String(limit.rounds);
			tokens.value = limit.tokens ? String(Math.round(limit.tokens / 10_000)) : "";
			form.hidden = false;
			sync();
			rounds.focus();
		}
		function closeLimit() {
			form.hidden = true;
			sync();
			adjust.focus({ preventScroll: true });
		}
		form.addEventListener("submit", async (event) => {
			event.preventDefault();
			const limit = {
				rounds: Number(rounds.value),
				...(tokens.value && { tokens: Number(tokens.value) * 10_000 }),
			};
			const saved = await run(() => (current?.goal ? actions.control("limit", limit) : actions.draft(limit)));
			if (saved) closeLimit();
		});
		form.addEventListener("keydown", (event) => {
			if (event.key !== "Escape" || event.isComposing) return;
			event.preventDefault();
			closeLimit();
		});

		/** 进度一行：轮数、tokens 与用时；进行中的一轮计入用时。@returns {string} 进度 */
		function progress() {
			const goal = current.goal;
			const used = window.flowerUsage.tokens(goal.tokens);
			const cap = goal.limit.tokens ? ` / ${window.flowerUsage.tokens(goal.limit.tokens)}` : "";
			const elapsed = goal.activeMs + (goal.runningSince ? Math.max(0, Date.now() - goal.runningSince) : 0);
			return `第 ${goal.rounds}/${goal.limit.rounds} 轮 · ${used}${cap} tokens · ${duration(elapsed)}`;
		}

		/** 按状态刷新文字、按钮与各区块。@returns {void} */
		function sync() {
			const goal = current?.goal;
			const status = goal?.status;
			node.dataset.status = status ?? "draft";
			labelText.textContent = goal ? "目标" : "目标模式";
			badge.hidden = !goal;
			badge.textContent = statusNames[status] ?? "";
			meta.textContent = goal
				? progress()
				: current?.draft
					? `发出的下一条消息就是目标 · ${limitText(current.draft)}`
					: "";
			const live = status === "active" || status === "paused";
			pause.hidden = status !== "active";
			resume.hidden = status !== "paused" && status !== "limited";
			resume.textContent = status === "limited" ? `再做 ${goal.base?.rounds ?? goal.limit.rounds} 轮` : "继续";
			adjust.hidden = !form.hidden || !(live || !goal);
			// 已到上限还能接着做，与进行中、已暂停一样用「结束」；已完成与卡住只剩「关闭」。
			end.hidden = !live && status !== "limited";
			close.hidden = status !== "complete" && status !== "blocked";
			for (const control of [pause, resume, adjust, end, close, save, cancel]) control.disabled = waiting;
			objectiveRow.hidden = !goal;
			if (goal) {
				// 计划卡转来的目标原文以「执行已批准的计划「标题」：」开头，收起时只看首行。
				const text = expanded ? goal.objective : goal.objective.split("\n")[0];
				if (objective.textContent !== text) objective.textContent = text;
				objective.dataset.expanded = String(expanded);
				const long = goal.objective.includes("\n") || [...goal.objective].length > 80;
				expand.hidden = !long;
				expand.textContent = expanded ? "收起" : "全文";
			}
			const reasonText =
				status === "limited"
					? "最后一轮已总结做到哪、还差什么；可以再给几轮接着做。"
					: status === "paused"
						? (goal.reason ?? "")
						: "";
			reason.hidden = !reasonText;
			reason.dataset.waiting = String(Boolean(goal?.waiting));
			if (reason.textContent !== reasonText) reason.textContent = reasonText;
			const finished = status === "complete" || status === "blocked";
			summary.hidden = !finished || !goal.summary;
			if (!summary.hidden && summaryKey !== goal.summary) {
				summaryKey = goal.summary;
				summaryText.update(goal.summary);
				summary.open = true;
			}
			const items = goal?.todos ?? [];
			todos.hidden = !items.length;
			if (items.length) {
				const done = items.filter(({ status: state }) => state === "done").length;
				todoSummary.textContent = `清单 ${done}/${items.length}`;
				todoList.replaceChildren(
					...items.map(({ text, status: state }) => {
						const [mark, name] = todoMarks[state];
						const item = element("li", "goal-todo");
						item.dataset.status = state;
						const marker = element("span", "goal-todo-mark", mark);
						marker.setAttribute("aria-label", name);
						marker.setAttribute("role", "img");
						item.append(marker, element("span", "", text));
						return item;
					}),
				);
			}
			if (!current) form.hidden = true;
		}

		return (view) => {
			const before = current?.goal?.status;
			current = view;
			node.hidden = !view;
			if (!view) {
				clearInterval(timer);
				timer = undefined;
				form.hidden = true;
				expanded = false;
				summaryKey = undefined;
				return;
			}
			if (view.goal?.status !== before) feedback(note, "");
			// 进行中的一轮用时随时间增长，每 30 秒刷新一次进度。
			if (view.goal?.runningSince && !timer) timer = setInterval(() => current?.goal && sync(), 30_000);
			if (!view.goal?.runningSince && timer) {
				clearInterval(timer);
				timer = undefined;
			}
			sync();
		};
	}

	return { bar };
})();
