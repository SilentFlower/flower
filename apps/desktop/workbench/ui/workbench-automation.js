(() => {
	const days = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
	const statuses = {
		queued: "排队中",
		starting: "正在准备",
		running: "运行中",
		cancelling: "正在取消",
		succeeded: "已完成",
		failed: "失败",
		denied: "已拒绝",
		cancelled: "已取消",
		interrupted: "已中断",
		missed: "已错过",
	};
	const cancellable = new Set(["queued", "starting", "running"]);
	const inFlight = new Set(["queued", "starting", "running", "cancelling"]);
	const clockFormat = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });

	/**
	 * 计划在 now 之后的下一次执行时刻（本机时间）。与 Main 的到期判断一致：恰好等于 now 的钟点已到期，下一次顺延一个周期。
	 * @param {{frequency: string, weekday: number, time: string}} plan 日或周计划
	 * @param {number} now 当前毫秒时间戳
	 * @returns {number} 毫秒时间戳
	 */
	function nextRun({ frequency, weekday, time }, now) {
		const date = new Date(now);
		const [hour, minute] = time.split(":").map(Number);
		const offset = frequency === "weekly" ? (weekday - date.getDay() + 7) % 7 : 0;
		date.setDate(date.getDate() + offset);
		date.setHours(hour, minute, 0, 0);
		if (date.getTime() <= now) {
			date.setDate(date.getDate() + (frequency === "weekly" ? 7 : 1));
			date.setHours(hour, minute, 0, 0);
		}
		return date.getTime();
	}

	/** 两个时刻相差的本机日历天数，夏令时切换日也按整天计。 */
	function dayDistance(at, now) {
		const start = (value) => new Date(value).setHours(0, 0, 0, 0);
		return Math.round((start(at) - start(now)) / 86_400_000);
	}

	/**
	 * 写成「今天 09:00」「明天 09:00」「昨天 15:10」「周五 17:30」「12 月 15 日 09:00」：前后 7 天内写星期，更远写日期。
	 * @param {number} at 目标时刻
	 * @param {number} now 当前时刻
	 * @returns {string} 说明
	 */
	function whenText(at, now) {
		const date = new Date(at);
		const distance = dayDistance(at, now);
		const day =
			{ 0: "今天", 1: "明天", "-1": "昨天" }[distance] ??
			(Math.abs(distance) < 7 ? days[date.getDay()] : `${date.getMonth() + 1} 月 ${date.getDate()} 日`);
		return `${day} ${clockFormat.format(date)}`;
	}

	/** 执行记录的日期分组：「今天」「昨天」「12 月 5 日 周五」。@param {number} at 时刻 @param {number} now 当前时刻 @returns {string} 分组名 */
	function dayLabel(at, now) {
		const date = new Date(at);
		const distance = dayDistance(at, now);
		return distance === 0
			? "今天"
			: distance === -1
				? "昨天"
				: `${date.getMonth() + 1} 月 ${date.getDate()} 日 ${days[date.getDay()]}`;
	}

	window.flowerSchedule = { nextRun, whenText, dayLabel };
	const planExamples = [
		{
			title: "每日待办",
			icon: "checklist",
			description: "每天梳理未完成事项",
			frequency: "daily",
			prompt: "核对工作区资料中的未完成事项，按优先级列出待办、截止日期和出处。资料不足的字段标为待确认。",
		},
		{
			title: "每周工作摘要",
			icon: "report",
			description: "每周五汇总进展与风险",
			frequency: "weekly",
			weekday: 5,
			prompt: "根据工作区资料总结本周进展、待解决风险与下周安排。每项注明出处。",
		},
	];

	/**
	 * 在主区管理本机计划、技能与扩展。
	 * @param host 工作台受限接口
	 * @param actions 打开任务、确认、菜单与技能选用操作
	 * @returns 工作台状态同步入口
	 */
	function createAutomationSettings(host, { showTasks, confirm, selectSkill, showMenu, menuNavigation, pickWorkspace }) {
		const { element, button, feedback, icon, toggle } = window.flowerUI;
		const by = (id) => document.getElementById(id);
		const plans = by("automation-settings");
		const extensions = by("extension-settings");
		const autoForm = by("automation-form");
		const extForm = by("extension-run-form");
		const results = by("extension-result");
		const resultPanel = by("extension-result-panel");
		const extensionPath = by("extension-path");
		const planMenu = by("automation-plan-menu");
		const packageMenu = by("extension-package-menu");
		const importMenu = by("extension-import-menu");
		const packageCatalog = by("extension-catalog");
		const filters = [...by("extension-filters").querySelectorAll("[data-package-filter]")];
		const packageList = by("extension-list");
		const packageDetail = by("extension-detail");
		const management = window.flowerManagement;
		const status = by("automation-status");
		const extStatus = by("extension-status");
		const editStatus = by("automation-edit-status");
		const runStatus = by("extension-run-status");
		const spaces = by("automation-workspace");
		const skills = by("automation-skill");
		const frequency = by("automation-frequency");
		const skillReader = window.flowerMarkdown.view(
			by("extension-skill-text"),
			(url) => void host.openReplyLink(url).catch((error) => feedback(extStatus, errorMessage(error), "error")),
		);
		let state;
		let planId;
		let extJob;
		let autoRevision = 0;
		let extensionRevision = 0;
		let skillRevision = 0;
		let detailId;
		let planTrigger;
		// 进入计划表单时的字段快照，用于离开确认。
		let formSnapshot = "";
		let libraryItems = [];
		let savedFilter = "all";
		let activeFilter = "all";
		let fromComposer = false;
		const themeFields = new Map(
			[
				["automation-workspace", "工作区"],
				["automation-hour", "时"],
				["automation-minute", "分"],
				["automation-permission", "权限"],
				["automation-skill", "技能"],
			].map(([id, label]) => {
				const field = by(id);
				const target = element("span", "theme-select");
				const trigger = `${id}-choice`;
				field.after(target);
				field.hidden = true;
				field.removeAttribute("required");
				field.parentElement.htmlFor = trigger;
				const control = window.flowerSelect(target, trigger, label, (value) => {
					field.value = value;
					field.dispatchEvent(new Event("change"));
					update();
				});
				function update() {
					control.render(
						Array.from(field.options, (option) => ({ value: option.value, label: option.label, title: option.title })),
						field.value,
					);
				}
				update();
				return [id, update];
			}),
		);

		function errorMessage(error) {
			return error?.message?.replace(/^Error invoking remote method '[^']+': Error: /, "") || "操作未完成。";
		}

		async function invoke(control, output, action) {
			if (control.disabled) return;
			control.disabled = true;
			feedback(output, "");
			try {
				return await action();
			} catch (error) {
				feedback(output, errorMessage(error), "error");
			} finally {
				control.disabled = control.id === "extension-install" && !selected();
			}
		}

		function selected() {
			return state?.draft ?? state?.sessions?.find(({ id }) => id === state.selected);
		}

		function syncWorkspace(value) {
			const current = selected();
			const choices = [...(state?.workspaces ?? [])];
			if (current && !choices.some(({ workspaceId }) => workspaceId === current.workspaceId)) choices.push(current);
			const desired = value ?? (spaces.value || current?.workspaceId);
			spaces.replaceChildren(new Option("请选择工作区", ""));
			for (const workspace of choices) {
				const choice = new Option(workspace.workspace, workspace.workspaceId);
				choice.title = workspace.path;
				spaces.append(choice);
			}
			spaces.value = choices.some(({ workspaceId }) => workspaceId === desired) ? desired : "";
			themeFields.get(spaces.id)();
		}

		async function syncSkills(desired = "") {
			const stamp = ++skillRevision;
			const workspace = spaces.value;
			skills.replaceChildren(new Option("不选择", ""));
			themeFields.get(skills.id)();
			if (!workspace) return;
			try {
				const items = await host.automationSkills(workspace);
				if (stamp !== skillRevision || workspace !== spaces.value) return;
				for (const item of items) skills.append(new Option(item.name, item.id));
				if (desired && !items.some(({ id }) => id === desired)) skills.append(new Option("原技能已停用或卸载", desired));
				skills.value = desired;
				themeFields.get(skills.id)();
			} catch (error) {
				if (stamp === skillRevision) feedback(editStatus, errorMessage(error), "error");
			}
		}

		function editMode(editing, existing = false) {
			autoForm.hidden = !editing;
			by("automation-overview").hidden = editing;
			by("automation-clock-note").hidden = editing;
			by("automation-toolbar").hidden = editing;
			const heading = existing ? "编辑计划" : "新建计划";
			by("automation-heading").textContent = editing ? heading : "自动化";
			management.crumbs(
				by("automation-crumbs"),
				editing ? [{ text: "自动化", go: () => backToPlans() }, { text: heading }] : [],
			);
			by("management-page").scrollTop = 0;
		}

		/**
		 * 时、分两个下拉（U3）：分钟步长 5，原计划的分钟不是 5 的倍数时保留在选项里。
		 * @param {string} time HH:MM
		 * @returns {void}
		 */
		function fillTime(time) {
			const [hour, minute] = time.split(":");
			const pad = (value) => String(value).padStart(2, "0");
			const hours = by("automation-hour");
			hours.replaceChildren(...Array.from({ length: 24 }, (_, value) => new Option(pad(value), pad(value))));
			const steps = Array.from({ length: 12 }, (_, index) => pad(index * 5));
			if (!steps.includes(minute)) steps.push(minute);
			steps.sort();
			by("automation-minute").replaceChildren(...steps.map((value) => new Option(value, value)));
			hours.value = hour;
			by("automation-minute").value = minute;
			syncTime();
		}

		function syncTime() {
			by("automation-time").value = `${by("automation-hour").value}:${by("automation-minute").value}`;
			themeFields.get("automation-hour")();
			themeFields.get("automation-minute")();
			syncNext();
		}

		/** 频率分段、星期按钮与隐藏的原生字段保持一致，提交仍从隐藏字段取值。 */
		function syncSchedule() {
			for (const input of by("automation-frequency-choice").querySelectorAll("input"))
				input.checked = input.value === frequency.value;
			by("automation-weekday-row").hidden = frequency.value !== "weekly";
			for (const day of by("automation-days").children)
				day.setAttribute("aria-checked", String(day.dataset.weekday === by("automation-weekday").value));
			syncNext();
		}

		/** 表单底部预览保存后的下次执行时间。 */
		function syncNext() {
			const plan = {
				frequency: frequency.value,
				weekday: Number(by("automation-weekday").value),
				time: by("automation-time").value,
			};
			by("automation-next").textContent = /^\d{2}:\d{2}$/.test(plan.time)
				? `下次执行：${whenText(nextRun(plan, Date.now()), Date.now())}`
				: "";
		}

		function formFields() {
			return JSON.stringify([
				by("automation-name").value,
				by("automation-prompt").value,
				spaces.value,
				skills.value,
				frequency.value,
				by("automation-weekday").value,
				by("automation-time").value,
				by("automation-permission").value,
			]);
		}

		function showPlan(plan) {
			planId = plan?.id;
			editMode(true, Boolean(planId));
			feedback(editStatus, "");
			by("automation-name").value = plan?.title || "";
			by("automation-prompt").value = plan?.prompt || "";
			by("automation-permission").value = plan?.writeMode || "read";
			frequency.value = plan?.frequency || "daily";
			by("automation-weekday").value = String(plan?.weekday ?? 1);
			fillTime(plan?.time || "09:00");
			syncSchedule();
			syncWorkspace(plan?.workspaceId ?? selected()?.workspaceId ?? "");
			void syncSkills(plan?.skill).then(() => {
				formSnapshot = formFields();
			});
			for (const update of themeFields.values()) update();
			formSnapshot = formFields();
			by("automation-name").focus();
		}

		function card(title, detail) {
			const row = element("article", "automation-card");
			const copy = element("div", "automation-copy");
			copy.append(element("strong", "", title), element("p", "", detail));
			const actions = element("div", "automation-actions");
			row.append(copy, actions);
			return { row, actions, copy };
		}

		function badge(label, state, variant = "management-badge") {
			const node = element("span", variant, label);
			if (state) node.dataset.state = state;
			return node;
		}

		function openPlanMenu(plan, trigger) {
			planTrigger = trigger;
			const next = [
				["编辑", () => showPlan(plan)],
				[
					"删除计划",
					async () => {
						if (!(await confirm(`删除「${plan.title}」？`, "这项计划以后不会再执行。", "删除", true))) return;
						await host.removeAutomation(plan.id);
						await renderPlans();
						if (!plans.hidden) by("automation-new").focus();
					},
					true,
				],
			];
			planMenu.replaceChildren(
				...next.map(([title, perform, danger]) => {
					const item = button(
						title,
						() => {
							planMenu.hidePopover();
							trigger.focus();
							void invoke(trigger, status, perform).then(() => {
								if (document.activeElement === document.body && trigger.isConnected) trigger.focus();
							});
						},
						danger ? "quiet danger-item" : "quiet",
					);
					item.setAttribute("role", "menuitem");
					return item;
				}),
			);
			showMenu(planMenu, trigger);
		}

		planMenu.addEventListener("keydown", (event) => {
			if (event.key !== "Escape") return menuNavigation(event);
			event.preventDefault();
			planMenu.hidePopover();
			planTrigger?.focus();
		});

		async function renderPlans() {
			const revision = ++autoRevision;
			try {
				const data = await host.automationState();
				if (plans.hidden || revision !== autoRevision) return;
				const list = by("automation-plans");
				const history = by("automation-history");
				list.replaceChildren();
				history.replaceChildren();
				if (!data.plans.length) {
					const examples = element("div", "automation-examples");
					for (const example of planExamples) {
						examples.append(directoryRow(example.title, example.description, example.icon, () => showPlan(example)));
					}
					list.append(element("h3", "management-list-heading", "从示例开始"), examples);
				} else list.append(element("h3", "management-list-heading", "计划"));
				const planRows = element("div", "management-surface automation-rows");
				const now = Date.now();
				for (const plan of data.plans) planRows.append(planRow(plan, data.runs, now));
				if (planRows.childElementCount) list.append(planRows);
				if (!data.runs.length) return;
				history.append(element("h3", "management-list-heading", "最近执行"));
				// 执行记录按本机日期分组（U4）。
				let group;
				let label;
				for (const record of data.runs.slice(0, 20)) {
					const day = dayLabel(record.at, now);
					if (day !== label) {
						label = day;
						history.append(element("h4", "automation-day", day));
						group = element("div", "management-surface automation-rows automation-history-rows");
						history.append(group);
					}
					group.append(runRow(record));
				}
			} catch (error) {
				if (!plans.hidden && revision === autoRevision) feedback(status, errorMessage(error), "error");
			}
		}

		/**
		 * 计划行：第二行写工作区、频率与时间、下次与上次执行；行尾是 ▶ 执行（进行中时为取消）、启用开关与「⋯」（U1、U2）。
		 * @returns {HTMLElement} 行
		 */
		function planRow(plan, runs, now) {
			const name =
				state?.workspaces?.find(({ workspaceId }) => workspaceId === plan.workspaceId)?.workspace ?? "工作区已移除";
			const timing = `${plan.frequency === "daily" ? "每天" : `每${days[plan.weekday]}`} ${plan.time}`;
			const last = runs.find((record) => record.plan === plan.id);
			const parts = [name, timing, plan.enabled ? `下次 ${whenText(nextRun(plan, now), now)}` : "已暂停"];
			if (last) parts.push(`上次 ${whenText(last.at, now)} ${statuses[last.status] ?? last.status}`);
			const { row, actions } = card(plan.title, parts.join(" · "));
			row.classList.add("automation-plan");
			row.dataset.plan = plan.id;
			const mark = element("span", "package-mark");
			mark.append(icon("clock"));
			row.prepend(mark);
			const active = runs.find((record) => record.plan === plan.id && inFlight.has(record.status));
			const run = active
				? button("", () => void invoke(run, status, () => host.cancelAutomation(active.id)), "quiet icon-button plan-run")
				: button(
						"",
						() =>
							void invoke(run, status, async () => {
								const id = await host.runAutomation(plan.id);
								if (!plans.hidden) {
									management.leave(false);
									showTasks(id);
								}
							}),
						"quiet icon-button plan-run",
					);
			run.append(icon(active ? "stop" : "play"));
			run.setAttribute("aria-label", `${active ? "取消执行" : "立即执行"} ${plan.title}`);
			run.title = active ? "取消执行" : "立即执行";
			run.disabled = active?.status === "cancelling";
			const enable = toggle(`启用 ${plan.title}`, plan.enabled);
			enable.addEventListener(
				"change",
				() =>
					void invoke(enable, status, async () => {
						const enabled = enable.getAttribute("aria-checked") === "true";
						await host.enableAutomation(plan.id, enabled);
						await renderPlans();
						feedback(status, `已保存，「${plan.title}」已${enabled ? "启用" : "暂停"}。`);
						if (!plans.hidden) plans.querySelector(`[data-plan="${plan.id}"] .switch`)?.focus();
					}).then(() => {
						// 失败时 invoke 已提示，开关回到实际状态。
						if (enable.isConnected) enable.setAttribute("aria-checked", String(plan.enabled));
					}),
			);
			const more = button("", () => openPlanMenu(plan, more), "quiet icon-button plan-more");
			more.setAttribute("aria-label", "更多计划操作");
			more.setAttribute("aria-haspopup", "menu");
			more.append(icon("more"));
			actions.append(run, enable, more);
			return row;
		}

		/** 执行记录行：时间、计划名、状态与回复第一句；「查看任务」「取消」悬停或聚焦时出现（U4）。 */
		function runRow(record) {
			const waiting = record.status === "queued" && !state?.model;
			const row = element("div", "automation-run");
			row.dataset.run = record.id;
			const time = element("time", "", clockFormat.format(new Date(record.at)));
			time.dateTime = new Date(record.at).toISOString();
			const copy = element("div", "automation-run-copy");
			copy.append(element("strong", "", record.title));
			if (record.result) copy.append(element("span", "", firstSentence(record.result)));
			const actions = element("div", "automation-actions row-reveal");
			actions.append(
				button(
					"查看任务",
					() => {
						management.leave(false);
						showTasks(record.id);
					},
					"quiet",
				),
			);
			if (cancellable.has(record.status)) {
				const cancel = button("取消", () => void invoke(cancel, status, () => host.cancelAutomation(record.id)), "quiet");
				actions.append(cancel);
			}
			row.append(
				time,
				copy,
				badge(waiting ? "等待模型" : (statuses[record.status] ?? record.status), record.status),
				actions,
			);
			return row;
		}

		/** 回复的第一句，用于执行记录的摘要。 */
		function firstSentence(text) {
			const line = text.trim().split(/\r?\n/)[0];
			const end = line.search(/[。！？!?]/);
			return end < 0 ? line : line.slice(0, end + 1);
		}

		function directoryRow(title, description, symbol, open) {
			const entry = button("", open, "directory-row");
			entry.setAttribute("aria-label", title);
			const mark = element("span", "package-mark");
			mark.append(icon(symbol));
			const copy = element("span", "directory-copy");
			copy.append(element("strong", "", title), element("span", "directory-caption", description));
			entry.append(mark, copy, icon("forward"));
			return entry;
		}

		function empty(symbol, title, message) {
			const node = element("div", "management-empty");
			const mark = element("span", "management-empty-mark");
			mark.append(icon(symbol));
			node.append(mark, element("h3", "", title), element("p", "", message));
			return node;
		}

		function packageType(item) {
			return item.kind === "skill" ? "skill" : "extension";
		}

		function packageBadges(item) {
			return [
				badge(item.kind === "skill" ? "技能" : "扩展", "", "management-badge package-type"),
				badge(item.enabled ? "已启用" : "已停用", item.enabled ? "enabled" : "paused"),
			];
		}

		function clearExtensionResult() {
			resultPanel.hidden = true;
			results.hidden = true;
			results.textContent = "";
			by("extension-result-summary").textContent = "";
			feedback(runStatus, "");
		}

		function resetExtensionRun() {
			extJob = undefined;
			extForm.hidden = true;
			extensionPath.value = "";
			clearExtensionResult();
		}

		function updateRunToggle(control) {
			const expanded = !extForm.hidden;
			control.textContent = expanded ? "收起试运行" : "试运行";
			control.classList.toggle("quiet", expanded);
			control.classList.toggle("primary", !expanded);
			control.setAttribute("aria-expanded", String(expanded));
		}

		function showPackageList() {
			detailId = undefined;
			packageDetail.hidden = true;
			packageCatalog.hidden = false;
			by("extension-toolbar").hidden = false;
			by("extension-detail-actions").hidden = true;
			by("extension-intro").hidden = false;
			by("extension-description").hidden = true;
			by("extension-workspace").hidden = false;
			by("extension-heading").textContent = "技能与扩展";
			management.crumbs(by("extension-crumbs"), []);
			skillReader.update("");
			resetExtensionRun();
		}

		/** 详情页「⋯」：卸载放在菜单末尾并用危险色，确认后执行（K3、S6）。 */
		function openPackageMenu(extension, current, trigger) {
			const remove = button(
				"卸载",
				() => {
					packageMenu.hidePopover();
					trigger.focus();
					// 先确认再执行：确认框关闭后焦点回到「⋯」，取消时留在详情页。
					void confirm(`卸载「${extension.name}」？`, "该工作区将移除此本地包。", "卸载", true).then((accepted) => {
						if (!accepted || selected()?.id !== current.id) return;
						return invoke(trigger, extStatus, async () => {
							await host.uninstallLocalExtension(current.id, extension.id);
							if (!extensions.hidden) {
								showPackageList();
								await renderExtensions();
								by("extension-install").focus();
							}
						});
					});
				},
				"quiet danger-item",
			);
			remove.setAttribute("role", "menuitem");
			packageMenu.replaceChildren(remove);
			showMenu(packageMenu, trigger);
		}

		function showPackage(extension, current, focus = true) {
			const skill = extension.kind === "skill";
			detailId = extension.id;
			packageCatalog.hidden = true;
			by("extension-toolbar").hidden = true;
			by("extension-workspace").hidden = true;
			by("extension-intro").hidden = true;
			packageDetail.hidden = false;
			management.crumbs(by("extension-crumbs"), [
				{ text: "技能与扩展", go: leavePackageDetail },
				{ text: extension.name },
			]);
			by("extension-heading").replaceChildren(
				extension.name,
				badge(skill ? "技能" : "扩展", "", "management-badge package-type"),
			);
			by("extension-description").textContent = extension.description;
			by("extension-description").hidden = !extension.description;
			const identity = by("extension-identity");
			identity.replaceChildren();
			if (!skill)
				identity.append(
					element("span", "extension-ability", extension.action === "count-lines" ? "统计匹配行" : "提取匹配行"),
				);
			skillReader.update(skill ? extension.body : "");
			const run = button(
				skill ? "用于本次对话" : "试运行",
				() => {
					if (selected()?.id !== current.id) return;
					if (skill) {
						selectSkill({ id: extension.id, name: extension.name });
						management.leave(false);
						by("prompt").focus();
					} else {
						const opening = extForm.hidden;
						// 收起时仅作废这次试运行和它的结果，输入路径仍属于当前详情。
						extJob = opening ? { id: current.id, extension: extension.id } : undefined;
						extForm.hidden = !opening;
						clearExtensionResult();
						updateRunToggle(run);
						(opening ? extensionPath : run).focus();
					}
				},
				"primary",
			);
			run.disabled = !extension.enabled;
			if (!skill) {
				run.id = "extension-run-toggle";
				run.setAttribute("aria-controls", extForm.id);
				updateRunToggle(run);
			}
			// 启用开关即改即存（K3、S5）。
			const enable = toggle(`启用 ${extension.name}`, extension.enabled);
			enable.id = "extension-detail-toggle";
			enable.addEventListener(
				"change",
				() =>
					void invoke(enable, extStatus, async () => {
						await host.enableLocalExtension(current.id, extension.id, !extension.enabled);
						resetExtensionRun();
						await renderExtensions();
						feedback(extStatus, `已保存，「${extension.name}」已${extension.enabled ? "停用" : "启用"}。`);
						if (!extensions.hidden && detailId === extension.id) by("extension-detail-toggle")?.focus();
					}).then(() => {
						if (enable.isConnected) enable.setAttribute("aria-checked", String(extension.enabled));
					}),
			);
			const more = button("", () => openPackageMenu(extension, current, more), "quiet icon-button row-more");
			more.setAttribute("aria-label", `更多操作：${extension.name}`);
			more.setAttribute("aria-haspopup", "menu");
			more.append(icon("more"));
			const enableLabel = element("span", "extension-enable", "启用");
			enableLabel.setAttribute("aria-hidden", "true");
			by("extension-detail-actions").replaceChildren(enableLabel, enable, run, more);
			by("extension-detail-actions").hidden = false;
			if (focus) {
				feedback(extStatus, "");
				by("management-page").scrollTop = 0;
				by("extension-heading").focus();
			}
		}

		function drawLibrary() {
			for (const filter of filters) {
				filter.setAttribute("aria-pressed", String(filter.dataset.packageFilter === activeFilter));
				const kind = filter.dataset.packageFilter;
				// 页签后写数量（K1）。
				filter.querySelector("small").textContent = String(
					libraryItems.filter((item) => kind === "all" || packageType(item) === kind).length,
				);
			}
			const current = selected();
			const items = libraryItems.filter((item) => activeFilter === "all" || packageType(item) === activeFilter);
			packageList.replaceChildren();
			if (!current) {
				const node = empty("folder", "选择工作区", "技能与扩展按工作区管理。");
				node.append(button("查看格式与示例", () => by("extension-format-dialog").showModal(), "quiet"));
				packageList.append(node);
			} else if (!items.length) {
				const filtered = activeFilter !== "all" && libraryItems.length > 0;
				const node = empty(
					"sparkle",
					filtered ? (activeFilter === "skill" ? "暂无技能" : "暂无扩展") : "暂无技能与扩展",
					filtered ? "切换到「全部」查看已安装项。" : "可以导入 Markdown 技能或 JSON 扩展。",
				);
				// 空状态同样给出格式与示例的入口（K4）。
				if (!filtered) node.append(button("查看格式与示例", () => by("extension-format-dialog").showModal(), "quiet"));
				packageList.append(node);
			}
			for (const item of items) {
				const kind = packageType(item);
				const row = directoryRow(item.name, item.description, kind === "skill" ? "document" : "sparkle", () =>
					showPackage(item, current),
				);
				row.dataset.extension = item.id;
				row.dataset.packageKind = kind;
				const metadata = element("span", "directory-meta");
				metadata.id = `package-meta-${item.id}`;
				metadata.append(...packageBadges(item));
				row.setAttribute("aria-describedby", metadata.id);
				row.lastElementChild.before(metadata);
				packageList.append(row);
			}
		}

		async function renderExtensions() {
			const revision = ++extensionRevision;
			const current = selected();
			const workspace = by("extension-workspace");
			by("extension-workspace-label").textContent = current?.workspace ?? "选择工作区";
			workspace.title = current?.path ?? "选择要管理的工作区";
			workspace.toggleAttribute("data-empty", !current);
			by("extension-install").disabled = by("extension-import-more").disabled = !current;
			by("extension-toolbar").querySelector(".split-button").hidden = !current;
			try {
				const modules = current ? await host.listLocalExtensions(current.id) : [];
				if (extensions.hidden || revision !== extensionRevision) return;
				libraryItems = modules;
				drawLibrary();
				const detail = modules.find(({ id }) => id === detailId);
				if (detail) showPackage(detail, current, false);
				else if (detailId) showPackageList();
			} catch (error) {
				if (!extensions.hidden && revision === extensionRevision) feedback(extStatus, errorMessage(error), "error");
			}
		}

		for (const filter of filters) {
			filter.onclick = () => {
				activeFilter = filter.dataset.packageFilter;
				if (!fromComposer) savedFilter = activeFilter;
				feedback(extStatus, "");
				drawLibrary();
			};
		}

		function backToPlans() {
			formSnapshot = formFields();
			editMode(false);
			by("automation-new").focus();
		}
		management.guard("automation", () => !autoForm.hidden && formFields() !== formSnapshot);
		plans.addEventListener("managemententer", () => {
			editMode(false);
			feedback(status, "");
			void renderPlans();
		});
		plans.addEventListener("keydown", (event) => {
			if (event.key !== "Escape" || event.isComposing || autoForm.hidden || document.querySelector(":popover-open"))
				return;
			event.preventDefault();
			// Esc 与面包屑相同：有未保存的修改先确认。
			void management.back(backToPlans);
		});
		extensions.addEventListener("managemententer", () => {
			activeFilter = fromComposer ? "skill" : savedFilter;
			for (const filter of filters)
				filter.setAttribute("aria-pressed", String(filter.dataset.packageFilter === activeFilter));
			showPackageList();
			packageList.replaceChildren();
			feedback(extStatus, "");
			void renderExtensions();
		});
		extensions.addEventListener("managementleave", () => {
			extensionRevision++;
			fromComposer = false;
			libraryItems = [];
			showPackageList();
		});
		function leavePackageDetail() {
			const row = Array.from(packageList.children).find(({ dataset }) => dataset.extension === detailId);
			showPackageList();
			(row ?? by("extension-install")).focus();
		}
		extensions.addEventListener("keydown", (event) => {
			if (event.key !== "Escape" || event.isComposing || !detailId) return;
			if (document.querySelector("dialog[open], :popover-open")) return;
			event.preventDefault();
			if (!extForm.hidden) by("extension-run-toggle").click();
			else leavePackageDetail();
		});
		packageMenu.addEventListener("keydown", menuNavigation);
		importMenu.addEventListener("keydown", menuNavigation);
		by("extension-import-more").onclick = (event) => showMenu(importMenu, event.currentTarget);
		by("extension-import-file").onclick = () => {
			importMenu.hidePopover();
			by("extension-install").click();
		};
		by("extension-format-open").onclick = () => {
			importMenu.hidePopover();
			by("extension-format-dialog").showModal();
		};
		by("extension-workspace").onclick = (event) => pickWorkspace(event.currentTarget);
		by("automation-new").onclick = () => showPlan();
		by("automation-cancel-edit").onclick = backToPlans;
		by("automation-tasks").onclick = () => {
			management.leave(false);
			showTasks();
		};
		by("automation-choose-workspace").onclick = (event) =>
			void invoke(event.currentTarget, editStatus, async () => {
				const id = await host.chooseWorkspace();
				if (id && selected()?.id === id) {
					syncWorkspace(selected().workspaceId);
					await syncSkills();
				}
			});
		spaces.onchange = () => void syncSkills();
		by("automation-frequency-choice").addEventListener("change", (event) => {
			frequency.value = event.target.value;
			syncSchedule();
		});
		by("automation-days").append(
			...[1, 2, 3, 4, 5, 6, 0].map((weekday) => {
				const day = button(
					days[weekday].slice(1),
					() => {
						by("automation-weekday").value = String(weekday);
						syncSchedule();
					},
					"automation-day-choice",
				);
				day.dataset.weekday = String(weekday);
				day.setAttribute("role", "radio");
				day.setAttribute("aria-label", days[weekday]);
				return day;
			}),
		);
		by("automation-hour").addEventListener("change", syncTime);
		by("automation-minute").addEventListener("change", syncTime);
		autoForm.addEventListener("submit", (event) => {
			event.preventDefault();
			void invoke(autoForm.querySelector("[type=submit]"), editStatus, async () => {
				if (!spaces.value) throw new Error("请选择工作区。");
				await host.saveAutomation(planId, {
					title: by("automation-name").value,
					workspaceId: spaces.value,
					prompt: by("automation-prompt").value,
					frequency: frequency.value,
					time: by("automation-time").value,
					weekday: Number(by("automation-weekday").value),
					writeMode: by("automation-permission").value,
					...(skills.value && { skill: skills.value }),
				});
				if (!plans.hidden) backToPlans();
				await renderPlans();
			});
		});
		by("extension-install").onclick = (event) =>
			void invoke(event.currentTarget, extStatus, async () => {
				const current = selected();
				if (!current) return;
				const installed = await host.installLocalExtension(current.id);
				if (!installed || extensions.hidden || selected()?.id !== current.id) return;
				if (activeFilter !== "all" && activeFilter !== packageType(installed)) {
					activeFilter = "all";
					if (!fromComposer) savedFilter = activeFilter;
				}
				await renderExtensions();
				feedback(extStatus, `已导入「${installed.name}」。`);
			});
		extForm.addEventListener("submit", (event) => {
			event.preventDefault();
			const job = extJob;
			if (!job) return;
			void invoke(extForm.querySelector("[type=submit]"), runStatus, async () => {
				clearExtensionResult();
				const result = await host.runLocalExtension(job.id, job.extension, extensionPath.value.trim()).catch((error) => {
					if (job === extJob) throw error;
				});
				if (job !== extJob) return;
				const contents = (result.matches ?? []).map(({ line, text }) => `${line}  ${text}`);
				by("extension-result-summary").textContent =
					`${result.path} · 匹配 ${result.matched} 行${result.truncated ? "（节选）" : ""}`;
				results.textContent = contents.join("\n");
				results.hidden = !contents.length;
				resultPanel.hidden = false;
			});
		});

		return {
			/** 从输入框进入统一目录并定位技能。@param {HTMLElement} trigger 输入区入口 @returns {void} */
			openExtensions(trigger) {
				fromComposer = true;
				management.show("extensions", trigger);
			},
			sync(next) {
				const prior = selected();
				state = next;
				const current = selected();
				if (prior?.workspaceId !== current?.workspaceId) {
					savedFilter = "all";
					activeFilter = fromComposer ? "skill" : savedFilter;
				}
				if (!plans.hidden && !autoForm.hidden && prior?.id !== current?.id) {
					syncWorkspace(current?.workspaceId);
					void syncSkills();
				}
				if (!extensions.hidden && prior?.id !== current?.id) {
					showPackageList();
					libraryItems = [];
					packageList.replaceChildren();
					feedback(extStatus, "");
					void renderExtensions();
				}
			},
			refresh() {
				if (!plans.hidden) void renderPlans();
			},
		};
	}

	window.createAutomationSettings = createAutomationSettings;
})();
