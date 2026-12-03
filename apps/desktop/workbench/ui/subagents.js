window.flowerSubagents = (() => {
	const { button, element, feedback } = window.flowerUI;
	const roles = { scout: "调研", reviewer: "核对", worker: "执行" };
	const states = {
		queued: "排队中",
		running: "运行中",
		succeeded: "已完成",
		failed: "未完成",
		cancelled: "已停止",
		interrupted: "已中断",
		timed_out: "已超时",
	};
	const live = new Set(["queued", "running"]);
	// 有结论的终态才提示待交付；停止和中断只会告知状态，界面以续跑为主。
	const outcomes = new Set(["succeeded", "failed", "timed_out"]);
	const forms = {
		steer: { label: "插话", placeholder: "补充给这个子代理的要求…", done: "插话已发送。" },
		resume: { label: "续跑", placeholder: "续跑说明，例如：继续完成剩余部分…", done: "已开始续跑。" },
	};

	/** 角色中文名，未知角色原样显示。@param {string} role 角色名 @returns {string} 中文名 */
	const roleName = (role) => roles[role] ?? role;
	/** 子代理的展示名：标题，缺省时取任务开头。@param {object} row 子代理行 @returns {string} 名称 */
	const nameOf = (row) => row.title || row.task.split("\n")[0].slice(0, 60) || "子代理";
	/** 去掉 IPC 包装，只保留宿主给出的说明。@param {unknown} error 异常 @returns {string} 说明 */
	const reason = (error) =>
		error?.message?.replace(/^Error invoking remote method '[^']+': Error: /, "") || "操作未完成，请重试。";

	/**
	 * 子代理的停止、插话与续跑。运行中可插话和停止，排队中可停止，已结束可续跑；说明在行内填写。
	 * @param {(control: object) => Promise<unknown>} control 提交控制
	 * @param {HTMLElement} note 原位反馈
	 * @returns {{node: HTMLElement, update(row: object): void}} 操作区
	 */
	function controls(control, note) {
		const node = element("div", "subagent-controls");
		const actions = element("div", "subagent-actions");
		const form = element("form", "subagent-form");
		form.hidden = true;
		const input = element("textarea");
		input.rows = 2;
		input.maxLength = 16000;
		const submit = element("button", "button primary", "发送");
		submit.type = "submit";
		const cancel = button("取消", () => close(true));
		const formActions = element("div", "subagent-form-actions");
		formActions.append(cancel, submit);
		form.append(input, formActions);
		let row;
		let mode;
		let busy = false;
		let opener;
		const steer = button("插话", (event) => open("steer", event.currentTarget));
		const resume = button("续跑", (event) => open("resume", event.currentTarget));
		const stop = button("停止", () => void send({ action: "stop" }, "已停止。"));
		actions.append(steer, stop, resume);
		node.append(actions, form);

		function open(next, trigger) {
			mode = next;
			opener = trigger;
			input.value = "";
			input.placeholder = forms[next].placeholder;
			input.setAttribute("aria-label", `${forms[next].label}：${nameOf(row)}`);
			submit.textContent = forms[next].label;
			form.hidden = false;
			sync();
			input.focus({ preventScroll: true });
			// 会话区底部被输入框覆盖，展开后让整个表单进入可见范围。
			form.scrollIntoView({
				block: "center",
				behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
			});
		}
		function close(restore) {
			form.hidden = true;
			mode = undefined;
			sync();
			if (restore && opener?.isConnected && !opener.hidden) opener.focus();
		}
		async function send(fields, done) {
			if (busy || !row) return;
			busy = true;
			sync();
			try {
				await control({ ...fields, childId: row.childId });
				feedback(note, done);
				if (fields.action !== "stop") close(true);
			} catch (error) {
				feedback(note, reason(error), "error");
			} finally {
				busy = false;
				sync();
			}
		}
		function sync() {
			const running = row?.status === "running";
			const ended = row && !live.has(row.status);
			// 状态变化后表单对应的操作已不可用（如插话时子代理已结束），收起表单。
			if ((mode === "steer" && !running) || (mode === "resume" && !ended)) {
				form.hidden = true;
				mode = undefined;
			}
			steer.hidden = !running || mode !== undefined;
			stop.hidden = !row || !live.has(row.status) || mode !== undefined;
			resume.hidden = !ended || mode !== undefined;
			for (const item of [steer, stop, resume, submit]) item.disabled = busy;
			const name = row ? `${roleName(row.role)}子代理「${nameOf(row)}」` : "";
			steer.setAttribute("aria-label", `插话：${name}`);
			stop.setAttribute("aria-label", `停止${name}`);
			resume.setAttribute("aria-label", `续跑${name}`);
		}
		form.addEventListener("submit", (event) => {
			event.preventDefault();
			const message = input.value.trim();
			if (!message) return input.focus();
			const fields = mode === "steer" ? { action: "steer", steerId: crypto.randomUUID() } : { action: "resume" };
			void send({ ...fields, message }, forms[mode].done);
		});
		input.addEventListener("keydown", (event) => {
			if (event.isComposing) return;
			if (event.key === "Escape") {
				event.preventDefault();
				close(true);
			} else if (event.key === "Enter" && !event.shiftKey) {
				event.preventDefault();
				form.requestSubmit();
			}
		});
		return {
			node,
			update(next) {
				row = next;
				sync();
			},
		};
	}

	/**
	 * 一行子代理摘要：角色、名称、状态，运行中显示当前步骤，结束后显示结果或失败原因。
	 * @param {object} actions 打开记录与提交控制
	 * @returns {{node: HTMLElement, update(row: object, progress?: string): void}} 行
	 */
	function summaryRow(actions) {
		const node = element("li", "subagent-row");
		const head = element("div", "subagent-row-head");
		const badge = element("span", "subagent-role");
		const name = element("span", "subagent-name");
		const open = button("", (event) => actions.open(row.childId, event.currentTarget), "quiet subagent-open");
		open.append(badge, name);
		const mode = element("span", "subagent-mode", "后台");
		const state = element("span", "subagent-state");
		head.append(open, mode, state);
		const detail = element("p", "subagent-detail");
		const pending = element("p", "subagent-pending", "结果将在下次发消息时交给 Flower");
		const note = element("p", "feedback subagent-note");
		note.setAttribute("role", "status");
		const control = controls(actions.control, note);
		node.append(head, detail, pending, control.node, note);
		let row;
		return {
			node,
			update(next, progress) {
				row = next;
				node.dataset.status = row.status;
				badge.textContent = roleName(row.role);
				name.textContent = nameOf(row);
				open.title = row.task;
				open.setAttribute("aria-label", `查看${roleName(row.role)}子代理「${nameOf(row)}」的完整记录`);
				mode.hidden = row.mode !== "background";
				state.textContent = states[row.status] ?? row.status;
				const text = live.has(row.status) ? (progress ?? "") : row.failure || row.result;
				detail.textContent = text ?? "";
				detail.hidden = !text;
				pending.hidden = row.mode !== "background" || row.delivered || !outcomes.has(row.status);
				control.update(row);
			},
		};
	}

	/**
	 * 父回复内的子代理卡片与回复头的带入标签。只显示本轮派发的子代理；派生会话没有记录时不显示卡片。
	 * @param {object} actions rows 当前会话的子代理、progress 运行中的步骤、open 打开右栏记录、control 提交控制
	 * @returns {{node: HTMLElement, delivered: HTMLElement, update(record: object): void}} 卡片与标签
	 */
	function card(actions) {
		const node = element("section", "subagent-card");
		node.hidden = true;
		const list = element("ul", "subagent-rows");
		node.append(element("h3", "", "子代理"), list);
		const delivered = element("details", "subagent-delivered");
		delivered.hidden = true;
		const summary = element("summary");
		const results = element("ul");
		delivered.append(summary, results);
		const rows = new Map();
		let previous = "";
		let previousBrought = "";
		return {
			node,
			delivered,
			update(record) {
				const calls = new Set(
					(record.steps ?? []).filter(({ toolName }) => toolName === "subagent").map(({ toolCallId }) => toolCallId),
				);
				const all = actions.rows();
				const mine = all.filter(({ toolCallId }) => calls.has(toolCallId));
				const progress = mine.map(({ childId }) => actions.progress(childId));
				const brought = (record.subagentResults ?? []).map(
					(id) => all.find(({ childId }) => childId === id) ?? { childId: id },
				);
				const labels = brought.map((row) => (row.role ? `${roleName(row.role)} · ${nameOf(row)}` : "子代理"));
				const key = JSON.stringify([mine, progress]);
				if (key !== previous) {
					previous = key;
					node.hidden = !mine.length;
					for (const [id, view] of rows) {
						if (mine.some(({ childId }) => childId === id)) continue;
						view.node.remove();
						rows.delete(id);
					}
					for (const [index, row] of mine.entries()) {
						if (!rows.has(row.childId)) rows.set(row.childId, summaryRow(actions));
						const view = rows.get(row.childId);
						view.update(row, progress[index]);
						// 只在顺序不符时移动：已在原位的行再次插入会先被移除，正在输入的插话或续跑会失去焦点。
						if (list.children[index] !== view.node) list.insertBefore(view.node, list.children[index] ?? null);
					}
				}
				// 带入列表只在名称变化时重建，其他子代理的进度更新不打断其中按钮的焦点。
				const broughtKey = JSON.stringify([brought.map(({ childId }) => childId), labels]);
				if (broughtKey === previousBrought) return;
				previousBrought = broughtKey;
				delivered.hidden = !brought.length;
				summary.textContent = `已带入 ${brought.length} 个子代理结果`;
				results.replaceChildren(
					...brought.map((row, index) => {
						const item = element("li");
						item.append(button(labels[index], (event) => actions.open(row.childId, event.currentTarget), "quiet"));
						return item;
					}),
				);
			},
		};
	}

	/**
	 * 右栏的子代理完整记录：任务原文、每轮工具步骤、回复、插话、失败原因与交付文件，运行中随事件刷新。
	 * @param {object} host 工作台受限接口
	 * @param {HTMLElement} root 右栏视图容器
	 * @param {object} actions preview 预览交付文件、openLink 打开回复中的链接
	 * @returns {object} 显示、隐藏与事件入口
	 */
	function view(host, root, actions) {
		const header = element("header", "subagent-view-head");
		const badge = element("span", "subagent-role");
		const title = element("h3", "subagent-view-title");
		const mode = element("span", "subagent-mode", "后台");
		const state = element("span", "subagent-state");
		header.append(badge, title, mode, state);
		const task = element("p", "subagent-task");
		const note = element("p", "feedback subagent-note");
		note.setAttribute("role", "status");
		const control = controls(async (fields) => {
			const result = await host.controlSubagent(target.session, fields);
			refreshSoon();
			return result;
		}, note);
		const rounds = element("div", "subagent-rounds");
		const status = element("p", "feedback subagent-view-status");
		status.setAttribute("role", "status");
		root.replaceChildren(header, task, control.node, note, status, rounds);
		window.flowerUI.softScroll(root);
		let target;
		let visible = false;
		let stamp = 0;
		let timer;

		function round(record, index) {
			const node = element("article", "subagent-round");
			node.dataset.status = record.status;
			if (index > 0) {
				const input = element("p", "subagent-round-input");
				input.append(element("span", "steer-label", "续跑"), element("span", "", record.input));
				node.append(input);
			}
			const steps = window.agentUI.toolSteps();
			steps.update(record.steps ?? [], record);
			node.append(steps.node);
			for (const steer of record.steers ?? []) {
				const bubble = element("p", "subagent-steer");
				bubble.append(element("span", "steer-label", "插话"), element("span", "", steer.input));
				node.append(bubble);
			}
			const text = element("div", "message-text markdown-reply");
			window.flowerMarkdown.view(text, actions.openLink).update(record.text ?? "");
			node.append(text);
			if (record.failure) node.append(element("p", "message-text message-error", record.failure));
			if (record.artifacts?.length) {
				const files = element("ul", "subagent-files");
				for (const path of record.artifacts) {
					const item = element("li");
					item.append(
						button(`预览 ${path.split(/[\\/]/).at(-1)}`, (event) => actions.preview(path, event.currentTarget), "quiet"),
					);
					files.append(item);
				}
				node.append(element("h4", "", "交付文件"), files);
			}
			return node;
		}

		async function load() {
			if (!visible || !target) return;
			const current = ++stamp;
			try {
				const [rows, history] = await Promise.all([
					host.subagents(target.session),
					host.subagentHistory(target.session, target.childId),
				]);
				if (current !== stamp) return;
				const row = rows.find(({ childId }) => childId === target.childId);
				if (!row) throw new Error("这个子代理已不在当前会话中。");
				badge.textContent = roleName(row.role);
				title.textContent = nameOf(row);
				mode.hidden = row.mode !== "background";
				state.textContent = states[row.status] ?? row.status;
				root.dataset.status = row.status;
				task.textContent = row.task;
				control.update(row);
				feedback(status, "");
				const offset = root.scrollTop;
				rounds.replaceChildren(...history.map(round));
				root.scrollTop = offset;
			} catch (error) {
				if (current === stamp) feedback(status, reason(error), "error");
			}
		}

		function refreshSoon() {
			if (!visible || timer) return;
			timer = setTimeout(() => {
				timer = undefined;
				void load();
			}, 200);
		}

		return {
			/** 显示指定子代理。@param {string} session 父会话 @param {string} childId 子会话 @returns {void} */
			show(session, childId) {
				const changed = target?.session !== session || target?.childId !== childId;
				target = { session, childId };
				visible = true;
				if (changed) {
					rounds.replaceChildren();
					feedback(note, "");
					feedback(status, "正在读取子代理记录…");
					root.scrollTop = 0;
				}
				void load();
			},
			hide() {
				visible = false;
				stamp++;
			},
			/** 当前显示的子代理所属父会话。@returns {string | undefined} 父会话 ID */
			session: () => target?.session,
			/** 子会话事件到达时刷新正在显示的记录。@param {object} event 带 parent 的运行事件 @returns {void} */
			receive(event) {
				if (target && event.sessionId === target.childId) refreshSoon();
			},
		};
	}

	return { card, view, roleName, states };
})();
