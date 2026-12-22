window.flowerPlans = (() => {
	const { button, element, feedback, icon } = window.flowerUI;
	const stateNames = { approved: "已批准", superseded: "已被新计划取代" };

	/**
	 * 一轮回复中的计划审阅卡。计划及其状态来自会话历史（待批准、已批准、已被新计划取代），
	 * 卡片只发起批准或修改，结果以重新读取的历史为准。
	 * @param {object} actions 卡片操作
	 * @param {(requestId: string, toolCallId: string) => Promise<boolean>} actions.approve 批准并执行，成功返回 true
	 * @param {(requestId: string, toolCallId: string) => Promise<boolean>} actions.approveGoal 批准并以计划为目标持续执行，成功返回 true
	 * @param {() => string} actions.goalBlocked 不能转为目标的原因，可以时为空
	 * @param {(text: string) => Promise<boolean>} actions.revise 以计划消息发出修改意见，成功返回 true
	 * @param {(text: string) => void} actions.copy 复制计划原文
	 * @param {() => {label: string, read: boolean}} actions.mode 会话当前权限档
	 * @param {(trigger: HTMLElement) => void} actions.changeMode 打开权限菜单
	 * @param {(node: HTMLElement) => {update(text: string): void}} actions.markdown 在节点中渲染 Markdown
	 * @returns {{node: HTMLElement, update(record: object): void}} 按请求记录更新的卡片组
	 */
	function card(actions) {
		const node = element("div", "plan-cards");
		node.hidden = true;
		const views = new Map();
		let requestId;

		/** 单张计划卡：标题、正文、执行档位说明与操作。@returns {{node: HTMLDetailsElement, update(plan: object): void}} 卡片 */
		function view() {
			const box = element("details", "plan-card");
			const summary = element("summary", "plan-card-summary");
			const title = element("span", "plan-card-title");
			const badge = element("span", "plan-card-state");
			summary.append(icon("checklist"), element("span", "plan-card-label", "计划"), title, badge);
			const body = element("div", "plan-card-body message-text markdown-reply");
			const markdown = actions.markdown(body);
			const modeText = element("span");
			const change = button("更改", () => actions.changeMode(change), "quiet plan-card-change");
			const mode = element("p", "plan-card-mode");
			mode.append(modeText, change);
			const warning = element("p", "plan-card-warning", "只读档下执行时不能修改文件");
			const approve = button(
				"批准并执行",
				async () => {
					if (!(await submit(() => actions.approve(requestId, current.toolCallId)))) return;
					approved = true;
					sync();
				},
				"primary",
			);
			// 把计划当目标，一轮接一轮做到完成；会话已有目标时停用并写明原因。
			const approveGoal = button(
				"批准并持续执行",
				async () => {
					if (!(await submit(() => actions.approveGoal(requestId, current.toolCallId)))) return;
					approved = true;
					sync();
				},
				"secondary",
			);
			const reviseOpen = button("提修改意见", () => openRevise(), "secondary");
			const copy = button("复制", () => actions.copy(`# ${current.title}\n\n${current.body}`), "secondary");
			const buttons = element("div", "plan-card-actions");
			buttons.append(approve, approveGoal, reviseOpen, copy);
			const form = element("form", "plan-card-revise");
			form.hidden = true;
			const field = element("textarea");
			field.rows = 3;
			field.maxLength = 16000;
			field.placeholder = "写下要调整的地方，模型会据此修订计划";
			field.setAttribute("aria-label", "修改意见");
			const send = button("发送", () => form.requestSubmit(), "primary");
			send.type = "submit";
			const cancel = button("取消", () => closeRevise(), "secondary");
			const formActions = element("div", "plan-card-revise-actions");
			formActions.append(cancel, send);
			form.append(field, formActions);
			const note = element("p", "plan-card-note feedback");
			note.setAttribute("role", "status");
			const foot = element("div", "plan-card-foot");
			foot.append(mode, warning, buttons, form, note);
			box.append(summary, body, foot);
			let current;
			let shown;
			let waiting = false;
			// 批准成功后、历史尚未刷新前先按已批准显示，避免重复点击。
			let approved = false;

			function openRevise() {
				form.hidden = false;
				reviseOpen.hidden = true;
				field.focus();
			}
			function closeRevise() {
				form.hidden = true;
				field.value = "";
				sync();
				reviseOpen.focus({ preventScroll: true });
			}
			/**
			 * 发起批准或修改：进行中停用按钮，失败时在卡内说明 Main 给出的原因。
			 * @param {() => Promise<boolean>} run 操作
			 * @returns {Promise<boolean>} 是否成功
			 */
			async function submit(run) {
				if (waiting) return false;
				waiting = true;
				feedback(note, "");
				sync();
				try {
					return Boolean(await run());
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
			form.addEventListener("submit", async (event) => {
				event.preventDefault();
				const text = field.value.trim();
				if (!text) return field.focus();
				if (await submit(() => actions.revise(text))) closeRevise();
			});
			field.addEventListener("keydown", (event) => {
				if (event.isComposing || event.keyCode === 229) return;
				if (event.key === "Escape") {
					event.preventDefault();
					closeRevise();
				} else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
					event.preventDefault();
					form.requestSubmit();
				}
			});
			/** 按计划状态、本地批准与进行中的操作刷新标记、说明与按钮。@returns {void} */
			function sync() {
				const state = approved && current.state === "pending" ? "approved" : current.state;
				const pending = state === "pending";
				box.dataset.state = state;
				badge.textContent = stateNames[state] ?? "";
				badge.hidden = pending;
				const { label, read } = actions.mode();
				modeText.textContent = `将按${label}执行`;
				mode.hidden = !pending;
				warning.hidden = !pending || !read;
				approve.hidden = !pending;
				approveGoal.hidden = !pending;
				reviseOpen.hidden = !pending || !form.hidden;
				if (!pending) form.hidden = true;
				for (const control of [approve, reviseOpen, send, change]) control.disabled = waiting;
				const blocked = actions.goalBlocked();
				approveGoal.disabled = waiting || Boolean(blocked);
				approveGoal.title = blocked || "批准后把计划当目标，一轮接一轮做到完成";
				// 状态变化时按新状态决定展开：待批准展开，已批准或被取代收起。
				if (shown !== state) {
					shown = state;
					box.open = pending;
				}
			}
			return {
				node: box,
				update(plan) {
					if (current?.body !== plan.body) markdown.update(plan.body);
					if (title.textContent !== plan.title) title.textContent = plan.title;
					current = plan;
					if (plan.state !== "pending") approved = false;
					sync();
				},
			};
		}

		return {
			node,
			update(record) {
				requestId = record.requestId;
				const plans = record.plans ?? [];
				// 每次更新这一轮都会走到这里，显隐没变时不写。
				node.toggleAttribute("hidden", !plans.length);
				for (const key of views.keys())
					if (!plans.some(({ toolCallId }) => toolCallId === key)) {
						views.get(key).node.remove();
						views.delete(key);
					}
				for (const [index, plan] of plans.entries()) {
					let entry = views.get(plan.toolCallId);
					if (!entry) {
						entry = view();
						views.set(plan.toolCallId, entry);
					}
					if (node.children[index] !== entry.node) node.insertBefore(entry.node, node.children[index] ?? null);
					entry.update(plan);
				}
			},
		};
	}

	return { card };
})();
