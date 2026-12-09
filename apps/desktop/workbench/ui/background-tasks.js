(() => {
	const labels = {
		queued: "排队中",
		running: "运行中",
		cancelling: "正在取消",
		paused: "排队已暂停",
		starting: "正在准备",
		"waiting-model": "等待模型",
		"waiting-answer": "待回答",
		"waiting-approval": "待批准",
		succeeded: "已完成",
		failed: "失败",
		denied: "已拒绝",
		cancelled: "已取消",
		stopped: "已停止",
		interrupted: "已中断",
		missed: "已错过",
		timed_out: "已超时",
	};
	const actions = new Set(["running", "starting", "queued", "waiting-model", "waiting-answer", "waiting-approval"]);
	const timestamp = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" });

	/**
	 * 显示来自真实会话和自动化的后台任务。
	 * @param host 工作台受限接口
	 * @param root 右栏任务面板
	 * @param openSubagent 打开父会话中的子代理记录
	 * @returns 显隐和刷新入口
	 */
	function createBackgroundTasks(host, root, openSubagent) {
		const { button, element, icon, feedback, softScroll } = window.flowerUI;
		const header = element("div", "panel-bar background-bar");
		const location = element("p", "panel-bar-location");
		location.append(element("strong", "", "所有会话"), element("span", "", "最近的任务"));
		const note = element("p", "feedback background-note");
		note.setAttribute("role", "status");
		const groups = element("div", "background-groups");
		let visible = false;
		let revision = 0;
		let timer;
		let busy = false;
		let changed = false;
		let target;
		const refresh = button("", () => void load(), "icon-button");
		refresh.append(icon("reset"));
		refresh.title = "刷新后台任务";
		refresh.setAttribute("aria-label", refresh.title);
		header.append(location, refresh);
		const body = element("div", "background-body");
		body.append(note, groups);
		root.replaceChildren(header, body);
		softScroll(body);

		// 行首状态位：运行中为转动的圆环，等用户处理的为琥珀点，失败为红点；与侧栏会话行一致。
		const indicators = {
			running: "running",
			starting: "running",
			"waiting-model": "running",
			cancelling: "running",
			"waiting-approval": "waiting",
			"waiting-answer": "waiting",
			failed: "failed",
			denied: "failed",
		};
		// 行尾写出的状态：运行中与已完成不写，交给状态位与结果行表达。
		const quiet = new Set(["running", "starting", "waiting-model", "succeeded"]);

		function append(list, task) {
			const item = element("li", "background-row");
			item.dataset.status = task.status;
			item.dataset.task = task.id;
			// 后台子代理行以角色和任务命名，点击回到父会话并在右栏打开该子代理；后台命令行以命令命名。
			const subagent = task.kind === "subagent";
			const command = task.kind === "shell";
			// 自动化运行以计划名区分（提示词放在悬停提示里），其余以提问、命令或子代理任务区分。
			const automation = Boolean(task.automation);
			const prefix = subagent
				? `${window.flowerSubagents.roleName(task.role)}子代理 · `
				: command
					? "命令 · "
					: automation
						? "自动化 · "
						: "";
			const text = (automation ? task.title : task.input) || task.title || task.input;
			const dot = element("span", "background-indicator");
			dot.setAttribute("aria-hidden", "true");
			if (indicators[task.status]) dot.dataset.indicator = indicators[task.status];
			const name = element("span", "background-name");
			if (prefix) name.append(element("span", "background-kind", prefix));
			name.append(text);
			const open = task.session
				? button(
						"",
						async (event) => {
							const trigger = event.currentTarget;
							try {
								await host.selectSession(task.session);
								if (subagent) openSubagent(task.session, task.id, trigger);
							} catch {
								feedback(note, "这条任务关联的会话已移除，请刷新列表。", "error");
							}
						},
						"quiet background-open",
					)
				: element("strong", "background-open");
			open.append(name);
			open.title = automation && task.input ? `${prefix}${text}\n${task.input}` : `${prefix}${text}`;
			const meta = [automation ? "" : task.title, task.workspace].filter(Boolean);
			if (task.at) {
				const time = new Date(task.at);
				if (Number.isFinite(time.getTime())) meta.push(timestamp.format(time));
			}
			const details = element("small", "background-meta", meta.join(" · "));
			if (task.path) details.title = task.path;
			const side = element("span", "background-side");
			if (!quiet.has(task.status)) side.append(element("span", "background-state", labels[task.status] ?? task.status));
			if (task.cancellable && actions.has(task.status)) {
				const label = command ? "停止命令" : subagent ? "停止子代理" : "取消任务";
				const cancel = button(
					"",
					async () => {
						cancel.disabled = true;
						try {
							if (task.automation) await host.cancelAutomation(task.id);
							else if (command) await host.stopShellJob(task.session, task.id);
							else await host.cancelBackgroundTask(task.session, task.id);
							refreshSoon();
						} catch {
							cancel.disabled = false;
							feedback(note, "任务状态已变化，请刷新后重试。", "error");
						}
					},
					"icon-button background-cancel",
				);
				cancel.append(icon("stop"));
				cancel.title = label;
				cancel.setAttribute("aria-label", `${label}：${text}`);
				side.append(cancel);
			}
			item.append(dot, open, side, details);
			const result = task.progress && actions.has(task.status) ? task.progress : task.result;
			if (result) item.append(element("p", command ? "background-result background-output" : "background-result", result));
			list.append(item);
			if (task.id === target) {
				target = undefined;
				item.scrollIntoView({ block: "nearest" });
				if (task.session) open.focus({ preventScroll: true });
			}
		}

		function render(rows) {
			groups.replaceChildren();
			for (const [title, matches] of [
				["进行中", (task) => actions.has(task.status) || ["queued", "paused", "cancelling"].includes(task.status)],
				["已结束", (task) => !actions.has(task.status) && !["queued", "paused", "cancelling"].includes(task.status)],
			]) {
				const tasks = rows.filter(matches);
				if (!tasks.length) continue;
				const heading = element("h3", "background-group", title);
				heading.append(element("small", "", String(tasks.length)));
				const list = element("ul", "background-list");
				for (const task of tasks) append(list, task);
				groups.append(heading, list);
			}
		}

		async function load() {
			if (!visible) return;
			if (busy) {
				changed = true;
				return;
			}
			const stamp = ++revision;
			busy = true;
			try {
				const rows = await host.backgroundTasks();
				if (stamp !== revision) return;
				const focused = document.activeElement?.closest("[data-task]")?.dataset.task;
				feedback(note, rows.length ? "" : "任务开始后会显示在这里。");
				render(rows);
				if (focused && document.activeElement === document.body) {
					[...groups.querySelectorAll("[data-task]")]
						.find((item) => item.dataset.task === focused)
						?.querySelector("button")
						?.focus({ preventScroll: true });
				}
			} catch {
				if (stamp === revision) feedback(note, "暂时无法读取后台任务，请刷新后重试。", "error");
			} finally {
				busy = false;
				if (changed) {
					changed = false;
					refreshSoon();
				}
			}
		}

		function refreshSoon() {
			if (visible && !timer)
				timer = setTimeout(() => {
					timer = undefined;
					void load();
				}, 140);
		}

		return {
			show(id) {
				visible = true;
				if (id) target = id;
				void load();
			},
			hide() {
				if (!visible) return;
				visible = false;
				target = undefined;
				revision++;
				clearTimeout(timer);
				timer = undefined;
			},
			refresh: refreshSoon,
		};
	}

	window.createBackgroundTasks = createBackgroundTasks;
})();
