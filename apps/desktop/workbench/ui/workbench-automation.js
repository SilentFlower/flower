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

	// 可选的间隔（分钟），与 Main 的 automation-schedule.mjs 相同，保存时由 Main 再校验。
	const intervals = [5, 10, 15, 20, 30, 45, 60, 120, 180, 240, 360, 480, 720];
	const everyText = (minutes) => (minutes < 60 ? `${minutes} 分钟` : `${minutes / 60} 小时`);

	/**
	 * 计划的频率写法：「每天 09:00」「每周五 09:00」「每 30 分钟」「Cron 0 9 * * 1-5」。
	 * @param {object} plan 计划
	 * @returns {string} 说明
	 */
	function timingText(plan) {
		if (plan.frequency === "interval") return `每 ${everyText(plan.every)}`;
		if (plan.frequency === "cron") return `Cron ${plan.cron}`;
		return `${plan.frequency === "daily" ? "每天" : `每${days[plan.weekday]}`} ${plan.time}`;
	}

	// 伙伴页的「自动化」一节用同样的写法。
	window.flowerSchedule = { whenText, dayLabel, timingText };
	// 模板库（D5）：选中后预填计划表单，保存前可修改；需要命令或搜索工具的模板在说明里写明前提。
	const templateGroups = [
		{
			title: "日常工作",
			items: [
				{
					title: "每日待办",
					icon: "checklist",
					description: "每天 09:00 梳理未完成事项",
					frequency: "daily",
					time: "09:00",
					writeMode: "read",
					prompt: "核对工作区资料中的未完成事项，按优先级列出待办、截止日期和出处。资料不足的字段标为待确认。",
				},
				{
					title: "每周工作摘要",
					icon: "report",
					description: "每周五 17:00 汇总进展与风险",
					frequency: "weekly",
					weekday: 5,
					time: "17:00",
					writeMode: "read",
					prompt: "根据工作区资料总结本周进展、待解决风险与下周安排。每项注明出处。",
				},
				{
					title: "周报草稿",
					icon: "document",
					description: "每周五 16:00 写一份周报草稿，会在工作区写入报告文件",
					frequency: "weekly",
					weekday: 5,
					time: "16:00",
					writeMode: "auto",
					prompt:
						"根据工作区本周新增或修改的资料写一份周报草稿，分本周完成、进行中、风险和下周计划四部分，每项注明出处。保存为工作区根目录下的「周报-<本周五日期>.md」，资料不足的部分写明待补充。",
				},
				{
					title: "资讯简报",
					icon: "globe",
					description: "每天 08:30 汇总关注主题的新消息；联网搜索在设置 › 联网 中配置，把任务里的主题改成你的",
					frequency: "daily",
					time: "08:30",
					writeMode: "read",
					prompt:
						"用已接入的搜索工具查找过去 24 小时内与以下主题相关的新闻和公告：<关注主题，例如：大模型、开源许可证>。列出 5–10 条，每条一句话摘要并附原文链接。没有可用的搜索工具时说明原因。",
				},
				{
					title: "资料整理建议",
					icon: "folder",
					description: "每周一 09:00 找出重复、过期与命名混乱的资料",
					frequency: "weekly",
					weekday: 1,
					time: "09:00",
					writeMode: "read",
					prompt:
						"检查工作区中的文件，找出重复或内容相近的文件、长期未更新可能过期的资料，以及命名不一致的文件。按问题类型列出文件路径和整理建议，不要移动或修改任何文件。",
				},
			],
		},
		{
			title: "开发",
			items: [
				{
					title: "昨日提交日报",
					icon: "git",
					description: "工作日 09:00 汇总仓库前一天的提交",
					frequency: "cron",
					cron: "0 9 * * 1-5",
					writeMode: "auto",
					prompt:
						"在工作区的 Git 仓库中运行 git log --since=yesterday.midnight --until=midnight --no-merges --stat，按作者和模块汇总前一天的提交：做了什么、改了哪些文件、有没有值得关注的大改动。没有提交时回复「昨天没有提交」。",
				},
				{
					title: "依赖更新检查",
					icon: "shield",
					description: "每周一 10:00 检查过期依赖与安全公告",
					frequency: "weekly",
					weekday: 1,
					time: "10:00",
					writeMode: "auto",
					prompt:
						"识别工作区项目使用的包管理器，运行对应的只读检查命令（如 npm outdated、npm audit、pip list --outdated），列出有新版本的依赖和安全公告，按严重程度排序并给出升级建议。不要修改任何文件，也不要安装依赖。",
				},
				{
					title: "测试巡检",
					icon: "terminal",
					description: "每 2 小时运行测试，只报告失败",
					frequency: "interval",
					every: 120,
					writeMode: "auto",
					prompt:
						"运行工作区项目的测试命令（如 npm test、pytest），只报告失败的用例：用例名、错误摘要和可能原因。全部通过时只回复「测试全部通过」。不要修改任何文件。",
				},
			],
		},
	];

	/**
	 * 在主区管理本机计划、技能、扩展与子代理。
	 * @param host 工作台受限接口
	 * @param actions 打开任务、确认、菜单、技能选用与子代理点名操作
	 * @returns 工作台状态同步入口
	 */
	function createAutomationSettings(
		host,
		{ showTasks, openSession, confirm, selectSkill, selectAgent, writeSkill, showMenu, menuNavigation, pickWorkspace },
	) {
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
		const searchField = by("extension-search");
		const packageDetail = by("extension-detail");
		const management = window.flowerManagement;
		const status = by("automation-status");
		const extStatus = by("extension-status");
		const editStatus = by("automation-edit-status");
		const runStatus = by("extension-run-status");
		const spaces = by("automation-workspace");
		const skills = by("automation-skill");
		const executors = by("automation-partner");
		const frequency = by("automation-frequency");
		const library = by("automation-library");
		const everyField = by("automation-every");
		const notifyField = by("automation-notify");
		everyField.replaceChildren(...intervals.map((minutes) => new Option(everyText(minutes), String(minutes))));
		const skillReader = window.flowerMarkdown.view(
			by("extension-skill-text"),
			(url) => void host.openReplyLink(url).catch((error) => feedback(extStatus, errorMessage(error), "error")),
		);
		const editor = window.createSkillEditor(host, {
			selected,
			done: (saved) => void leaveSkillForm(saved),
			synced: async (message) => {
				await renderExtensions();
				if (message) feedback(extStatus, message);
			},
		});
		const agentEditor = window.createAgentEditor(host, {
			selected,
			services: () => state?.modelServices ?? [],
			done: (saved) => void leaveSkillForm(saved),
		});
		management.guard("extensions", () => editor.dirty() || agentEditor.dirty());
		let state;
		let planId;
		let extJob;
		let autoRevision = 0;
		let extensionRevision = 0;
		let skillRevision = 0;
		let executorRevision = 0;
		// 「执行」下拉最近一次读到的伙伴（含新对话的权限），换执行者时取它的档。
		let partnerChoices = [];
		let channelRevision = 0;
		let previewRevision = 0;
		let previewTimer;
		let detailId;
		let detailRevision = 0;
		// 编辑表单打开前所在的技能详情，放弃编辑时回到这里。
		let formOrigin;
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
				["automation-partner", "执行"],
				["automation-hour", "时"],
				["automation-minute", "分"],
				["automation-permission", "权限"],
				["automation-skill", "技能"],
				["automation-every", "间隔"],
				["automation-notify", "推送渠道"],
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
				control.disabled = false;
			}
		}

		function selected() {
			return state?.draft ?? state?.sessions?.find(({ id }) => id === state.selected);
		}
		/** 技能页对着的会话。直接对话没有可以装东西的工作区，按没选工作区处理，标题里的按钮可以选一个。@returns {object | undefined} 会话 */
		function libraryOwner() {
			const current = selected();
			return current?.direct ? undefined : current;
		}

		function syncWorkspace(value) {
			const current = selected();
			const choices = [...(state?.workspaces ?? [])];
			if (current && !choices.some(({ workspaceId }) => workspaceId === current.workspaceId)) choices.push(current);
			const desired = value ?? (spaces.value || current?.workspaceId);
			spaces.replaceChildren(new Option("请选择工作区", ""));
			for (const workspace of choices) {
				const choice = new Option(window.flowerUI.workspaceName(workspace), workspace.workspaceId);
				choice.title = workspace.direct ? "每次运行各用一个新文件夹" : workspace.path;
				spaces.append(choice);
			}
			spaces.value = choices.some(({ workspaceId }) => workspaceId === desired) ? desired : "";
			themeFields.get(spaces.id)();
		}

		async function syncSkills(desired = "") {
			const stamp = ++skillRevision;
			const workspace = spaces.value;
			const partner = executors.value;
			skills.replaceChildren(new Option("不选择", ""));
			themeFields.get(skills.id)();
			if (!workspace) return;
			try {
				// 由伙伴执行时同它私聊的「/」菜单，含它的专属技能。
				const items = await host.automationSkills(workspace, partner || undefined);
				if (stamp !== skillRevision || workspace !== spaces.value || partner !== executors.value) return;
				for (const item of items) skills.append(new Option(item.name, item.id));
				if (desired && !items.some(({ id }) => id === desired)) skills.append(new Option("原技能已停用或卸载", desired));
				skills.value = desired;
				themeFields.get(skills.id)();
			} catch (error) {
				if (stamp === skillRevision) feedback(editStatus, errorMessage(error), "error");
			}
		}

		/**
		 * 「执行」下拉：Flower 与各位伙伴；原执行者已删除时保留一项「已删除的伙伴」，与技能的写法相同，不改选就保存会被拒。
		 * @param {string} [desired] 计划的执行者
		 * @returns {Promise<void>}
		 */
		async function syncExecutors(desired = "") {
			const stamp = ++executorRevision;
			// 读到伙伴列表前先用侧栏的名字占住原值，免得一闪而过「已删除的伙伴」。
			const known = state?.partners?.find(({ id }) => id === desired);
			executors.replaceChildren(new Option(window.flowerBrand.name, ""));
			if (desired) executors.append(new Option(known?.name ?? "已删除的伙伴", desired));
			executors.value = desired;
			themeFields.get(executors.id)();
			let page;
			try {
				page = await host.listPartners();
			} catch (error) {
				if (stamp === executorRevision) feedback(editStatus, errorMessage(error), "error");
			}
			if (stamp !== executorRevision) return;
			partnerChoices = page?.partners ?? [];
			executors.replaceChildren(new Option(window.flowerBrand.name, ""));
			for (const partner of partnerChoices) executors.append(new Option(partner.name, partner.id));
			if (desired && !partnerChoices.some(({ id }) => id === desired))
				executors.append(new Option("已删除的伙伴", desired));
			executors.value = desired;
			themeFields.get(executors.id)();
			if (page?.unavailable) feedback(editStatus, page.unavailable, "error");
		}

		/**
		 * 推送渠道下拉：「不推送」与已保存的渠道；原渠道已删除时保留一项说明，与技能的写法相同。
		 * @param {{channel: string, when: string} | undefined} setting 计划的推送设置
		 * @returns {Promise<void>}
		 */
		async function syncChannels(setting) {
			const stamp = ++channelRevision;
			let items = [];
			try {
				items = await host.notifyChannels();
			} catch (error) {
				feedback(editStatus, errorMessage(error), "error");
			}
			if (stamp !== channelRevision) return;
			notifyField.replaceChildren(new Option("不推送", ""), ...items.map(({ id, name }) => new Option(name, id)));
			if (setting && !items.some(({ id }) => id === setting.channel))
				notifyField.append(new Option("原渠道已删除", setting.channel));
			notifyField.value = setting?.channel ?? "";
			for (const input of by("automation-notify-when").querySelectorAll("input"))
				input.checked = input.value === (setting?.when ?? "always");
			by("automation-notify-empty").hidden = items.length > 0;
			by("automation-notify-add").hidden = items.length > 0;
			themeFields.get(notifyField.id)();
			syncNotify();
		}

		function syncNotify() {
			by("automation-notify-when").hidden = !notifyField.value;
		}

		function notifyWhen() {
			return by("automation-notify-when").querySelector("input:checked")?.value ?? "always";
		}

		/**
		 * 切换计划页的三种视图：计划列表、模板库与计划表单。
		 * @param {"plans" | "library" | "form"} view 视图
		 * @param {boolean} [existing] 表单是否在编辑已有计划
		 * @returns {void}
		 */
		function showView(view, existing = false) {
			autoForm.hidden = view !== "form";
			library.hidden = view !== "library";
			by("automation-overview").hidden = view !== "plans";
			by("automation-clock-note").hidden = view !== "plans";
			by("automation-toolbar").hidden = view !== "plans";
			const heading = view === "library" ? "模板库" : existing ? "编辑计划" : "新建计划";
			by("automation-heading").textContent = view === "plans" ? "自动化" : heading;
			management.crumbs(
				by("automation-crumbs"),
				view === "plans" ? [] : [{ text: "自动化", go: () => backToPlans() }, { text: heading }],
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

		/** 频率分段、星期按钮与隐藏的原生字段保持一致，提交仍从隐藏字段取值；只显示当前频率用到的行。 */
		function syncSchedule() {
			const value = frequency.value;
			for (const input of by("automation-frequency-choice").querySelectorAll("input"))
				input.checked = input.value === value;
			by("automation-weekday-row").hidden = value !== "weekly";
			by("automation-time-row").hidden = value !== "daily" && value !== "weekly";
			by("automation-every-row").hidden = value !== "interval";
			by("automation-cron-row").hidden = value !== "cron";
			for (const day of by("automation-days").children)
				day.setAttribute("aria-checked", String(day.dataset.weekday === by("automation-weekday").value));
			syncNext();
		}

		/** 表单当前的时间字段，只含所选频率用到的字段。 */
		function scheduleInput() {
			const value = frequency.value;
			if (value === "interval") return { frequency: value, every: Number(everyField.value) };
			if (value === "cron") return { frequency: value, cron: by("automation-cron").value };
			return { frequency: value, time: by("automation-time").value, weekday: Number(by("automation-weekday").value) };
		}

		/**
		 * 表单底部预览接下来 3 次执行时刻，由 Main 按与到期判断相同的规则计算；字段无效时写明原因。
		 * 输入停顿 200 毫秒后请求，迟到的旧结果丢弃。
		 * @returns {void}
		 */
		function syncNext() {
			clearTimeout(previewTimer);
			const revision = ++previewRevision;
			const input = scheduleInput();
			const node = by("automation-next");
			previewTimer = setTimeout(async () => {
				try {
					const runs = await host.automationPreview(input);
					if (revision !== previewRevision) return;
					const now = Date.now();
					feedback(node, runs.length ? `接下来：${runs.map((at) => whenText(at, now)).join("、")}` : "");
				} catch (error) {
					if (revision === previewRevision) feedback(node, errorMessage(error), "error");
				}
			}, 200);
		}

		function formFields() {
			return JSON.stringify([
				by("automation-name").value,
				by("automation-prompt").value,
				spaces.value,
				executors.value,
				skills.value,
				frequency.value,
				by("automation-weekday").value,
				by("automation-time").value,
				everyField.value,
				by("automation-cron").value,
				by("automation-permission").value,
				notifyField.value,
				notifyWhen(),
			]);
		}

		function showPlan(plan) {
			planId = plan?.id;
			showView("form", Boolean(planId));
			feedback(editStatus, "");
			// 清掉上一次打开表单时的预览，新预览稍后由 Main 算出。
			feedback(by("automation-next"), "");
			by("automation-name").value = plan?.title || "";
			by("automation-prompt").value = plan?.prompt || "";
			by("automation-permission").value = plan?.writeMode || "read";
			frequency.value = plan?.frequency || "daily";
			by("automation-weekday").value = String(plan?.weekday ?? 1);
			everyField.value = String(plan?.every ?? 30);
			by("automation-cron").value = plan?.cron ?? "";
			fillTime(plan?.time || "09:00");
			syncSchedule();
			syncWorkspace(plan?.workspaceId ?? selected()?.workspaceId ?? "");
			// 技能按执行者列出，等「执行」下拉就绪再读。
			const ready = syncExecutors(plan?.partner).then(() => syncSkills(plan?.skill));
			void Promise.all([ready, syncChannels(plan?.notify)]).then(() => {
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
				// 复制得到新建表单，名称加「（副本）」，保存后是一个新计划。
				["复制", () => showPlan({ ...plan, id: undefined, title: `${plan.title.slice(0, 116)}（副本）` })],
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
						danger ? "quiet danger" : "quiet",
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
				const [data, channels] = await Promise.all([host.automationState(), host.notifyChannels().catch(() => [])]);
				if (plans.hidden || revision !== autoRevision) return;
				const list = by("automation-plans");
				const history = by("automation-history");
				list.replaceChildren();
				history.replaceChildren();
				// 没有计划时列表区直接显示模板库。
				if (!data.plans.length) list.append(element("h3", "management-list-heading", "从模板开始"), ...templateNodes());
				else list.append(element("h3", "management-list-heading", "计划"));
				const planRows = element("div", "management-surface automation-rows");
				planRows.dataset.part = "settings-panel";
				const now = Date.now();
				const names = new Map(channels.map(({ id, name }) => [id, name]));
				for (const plan of data.plans) planRows.append(planRow(plan, data.runs, now, names));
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
						group.dataset.part = "settings-panel";
						history.append(group);
					}
					group.append(runRow(record));
				}
			} catch (error) {
				if (!plans.hidden && revision === autoRevision) feedback(status, errorMessage(error), "error");
			}
		}

		/** 按组排列的模板（内置的，或插件换上的），计划页为空时与「从模板新建」共用。@returns {HTMLElement[]} 节点 */
		function templateNodes() {
			let count = 0;
			return (window.flowerStarters?.automation() ?? templateGroups).flatMap(({ title, items }) => {
				const grid = element("div", "automation-examples");
				for (const template of items) grid.append(directoryRow(template, String(++count), () => showPlan(template)));
				return [element("h4", "automation-template-group", title), grid];
			});
		}

		function showLibrary() {
			showView("library");
			library.replaceChildren(...templateNodes());
			library.querySelector(".directory-row")?.focus();
		}

		/**
		 * 计划行：第二行写工作区、频率、下次与上次执行和推送渠道；行尾是 ▶ 执行（进行中时为取消）、启用开关与「⋯」（U1、U2）。
		 * @param {Map<string, string>} channels 推送渠道 ID 到名称
		 * @returns {HTMLElement} 行
		 */
		function planRow(plan, runs, now, channels) {
			const space = state?.workspaces?.find(({ workspaceId }) => workspaceId === plan.workspaceId);
			const name = space ? window.flowerUI.workspaceName(space) : "工作区已移除";
			const last = runs.find((record) => record.plan === plan.id);
			const upcoming = plan.next ? `下次 ${whenText(plan.next, now)}` : "不会再执行";
			// 由伙伴执行时写执行者；删除伙伴后计划暂停，改选执行者才能再启用。
			const executor = plan.partner && state?.partners?.find(({ id }) => id === plan.partner);
			const parts = [name, timingText(plan), plan.enabled ? upcoming : "已暂停"];
			if (plan.partner) parts.splice(1, 0, executor ? `${executor.name}执行` : "执行者已删除");
			if (last) parts.push(`上次 ${whenText(last.at, now)} ${statuses[last.status] ?? last.status}`);
			if (plan.notify)
				parts.push(
					`${plan.notify.when === "failure" ? "失败时推送到" : "推送到"} ${channels.get(plan.notify.channel) ?? "已删除的渠道"}`,
				);
			const { row, actions } = card(plan.title, parts.join(" · "));
			row.classList.add("automation-plan");
			row.dataset.plan = plan.id;
			const mark = element("span", "package-mark");
			mark.dataset.part = "list-mark";
			mark.append(executor ? window.flowerPartnerAvatar.node(executor) : icon("clock"));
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
			if (record.push?.ok === false)
				copy.append(element("span", "automation-push-failed", `推送失败：${record.push.message}`));
			const actions = element("div", "automation-actions row-reveal");
			// 成功后自动归档的运行不在右栏任务中，直接打开会话。
			const archived = state?.sessions?.some(({ id, archived: hidden }) => id === record.id && hidden);
			actions.append(
				archived
					? button("打开会话", () => openSession(record.id), "quiet")
					: button(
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

		/** 模板卡片。@param {{title: string, description: string, icon: string}} template 模板 @param {string} id 第几张 @param {() => void} open 选用 @returns {HTMLElement} 卡片 */
		function directoryRow({ title, description, icon: symbol }, id, open) {
			const entry = button("", open, "directory-row");
			entry.dataset.part = "template-card";
			entry.dataset.id = id;
			entry.setAttribute("aria-label", title);
			const mark = element("span", "package-mark");
			mark.dataset.part = "list-mark";
			mark.append(icon(symbol));
			const copy = element("span", "directory-copy");
			copy.append(element("strong", "", title), element("span", "directory-caption", description));
			entry.append(mark, copy, icon("forward"));
			return entry;
		}

		function empty(symbol, title, message) {
			const node = element("div", "management-empty");
			node.dataset.part = "empty-state";
			const mark = element("span", "management-empty-mark");
			mark.dataset.part = "list-mark";
			mark.append(icon(symbol));
			node.append(mark, element("h3", "", title), element("p", "", message));
			return node;
		}

		const placeNames = { personal: "个人", project: "工作区", stored: "工作区", builtin: "内置", plugin: "插件" };
		// 技能按引用区分（个人与工作区可能同名），扩展按标识。
		const packageKey = (item) => item.ref ?? item.id;

		function packageType(item) {
			return item.kind === "skill" || item.kind === "agent" ? item.kind : "extension";
		}

		function typeLabel(item) {
			if (item.kind === "agent") return `${placeNames[item.place] ?? ""}子代理`;
			return item.kind === "skill" ? `${placeNames[item.place] ?? ""}技能` : "扩展";
		}

		/** 子代理能做什么、用哪个模型，详情页与列表共用。@param {object} item 子代理 @returns {string} 如「只读 · 联网 · 跟随主会话」 */
		function agentReach(item) {
			const scope = item.scope ?? {};
			const model = item.model
				? item.model.missing
					? `${item.model.modelId}（已不存在，改用当前模型）`
					: item.model.modelId
				: "跟随主会话";
			return [scope.write ? "可写" : "只读", scope.web && "联网", scope.mcp && "MCP", model].filter(Boolean).join(" · ");
		}

		/**
		 * 列表行的一句说明：无法读取、被同名覆盖时写原因，同步来的写来源，其余写用途。
		 * @param {object} item 技能、子代理或扩展 @returns {string} 说明
		 */
		function packageCaption(item) {
			if (item.error) return `无法读取：${item.error}`;
			if (item.shadowedBy)
				return `被同名的${item.shadowedBy === "personal" ? "个人" : "工作区"}${item.kind === "agent" ? "子代理" : "技能"}覆盖`;
			// 内置子代理的说明是写给模型看的，界面上用另写的一句用途。
			const purpose = item.summary ?? item.description;
			const from = item.origin?.source ?? item.plugin?.name;
			return from ? `${from} · ${purpose}` : purpose;
		}

		/** 名称后的小字：类别，子代理另写能不能改文件、换过的模型（放在哪里由分组说明）。@param {object} item 条目 @returns {string} 如「子代理 · 只读」 */
		function packageKindText(item) {
			if (item.kind === "skill") return "技能";
			if (item.kind !== "agent") return "扩展";
			const model = item.model && `${item.model.modelId}${item.model.missing ? "（已不存在）" : ""}`;
			return ["子代理", item.scope?.write ? "可写" : "只读", model].filter(Boolean).join(" · ");
		}

		/** 启用或停用一项，即改即存。@param {object} item 条目 @param {object} [current] 当前会话 @param {boolean} enabled 是否启用 @returns {Promise<unknown>} 保存完成 */
		function enablePackage(item, current, enabled) {
			if (item.kind === "agent") return host.enableAgent(current?.id, item.ref, enabled);
			if (item.kind === "skill") return host.enableSkill(current?.id, item.ref, enabled);
			return host.enableLocalExtension(current.id, item.id, enabled);
		}

		/**
		 * 一项的启用开关（K3、S5），列表与详情页共用。插件提供的技能随插件启停，开关不可用。
		 * @param {object} item 条目 @param {object} [current] 当前会话
		 * @param {() => HTMLElement | null | undefined} successor 保存后列表与详情会重画，取代替它的新开关以便接回焦点
		 * @returns {HTMLButtonElement} 开关
		 */
		function enableSwitch(item, current, successor) {
			const name = item.kind === "agent" ? item.label : item.name;
			const control = toggle(`启用 ${name}`, item.enabled);
			if (item.kind === "skill" && item.place === "plugin") {
				control.disabled = true;
				control.title = `随插件「${item.plugin?.name ?? ""}」启用或停用`;
			}
			control.addEventListener(
				"change",
				() =>
					void invoke(control, extStatus, async () => {
						await enablePackage(item, current, !item.enabled);
						resetExtensionRun();
						await renderExtensions();
						feedback(extStatus, `已保存，「${name}」已${item.enabled ? "停用" : "启用"}。`);
						if (!extensions.hidden) successor()?.focus();
					}).then(() => {
						if (control.isConnected) control.setAttribute("aria-checked", String(item.enabled));
					}),
			);
			return control;
		}

		/** 列表里的一行：点名称进详情，行尾直接启停。@param {object} item 条目 @param {object} [current] 当前会话 @returns {HTMLElement} 列表行 */
		function packageRow(item, current) {
			const kind = packageType(item);
			const key = packageKey(item);
			const line = element("li", "package-item");
			line.toggleAttribute("data-off", !item.enabled);
			const open = button("", () => void openPackage(item, current), "directory-row");
			open.setAttribute("aria-label", kind === "agent" ? item.label : item.name);
			open.dataset.extension = key;
			open.dataset.packageKind = kind;
			open.dataset.packagePlace = item.place ?? "project";
			const mark = element("span", "settings-tile");
			if (kind === "skill") mark.dataset.tone = "accent";
			mark.append(icon(kind === "skill" ? "sparkle" : kind === "agent" ? "side-chat" : "tool"));
			const copy = element("span", "directory-copy");
			const title = element("span", "package-title");
			title.append(
				element("strong", "", kind === "agent" ? item.label : item.name),
				element("small", "package-type", packageKindText(item)),
			);
			const caption = element("span", "directory-caption", packageCaption(item));
			caption.toggleAttribute("data-problem", Boolean(item.error || item.shadowedBy));
			// 说明在列表里只占一行，悬停看全文，详情页有完整内容。
			caption.title = caption.textContent;
			copy.id = `package-meta-${key.replace(/[^\w-]/g, "-")}`;
			copy.append(title, caption);
			open.setAttribute("aria-describedby", copy.id);
			open.append(mark, copy);
			line.append(
				open,
				enableSwitch(item, current, () => packageButton(key)?.parentElement.querySelector(".switch")),
			);
			return line;
		}

		/** 列表里某一项的按钮。@param {string} key 条目标识 @returns {HTMLElement | undefined} 按钮 */
		function packageButton(key) {
			return [...packageList.querySelectorAll(".directory-row")].find(({ dataset }) => dataset.extension === key);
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
			// 作废仍在读取的技能详情。
			detailRevision++;
			packageDetail.hidden = true;
			by("skill-form").hidden = true;
			by("agent-form").hidden = true;
			packageCatalog.hidden = false;
			by("extension-toolbar").hidden = false;
			by("extension-detail-actions").hidden = true;
			by("extension-intro").hidden = false;
			by("extension-description").hidden = true;
			by("extension-heading").textContent = "技能与扩展";
			management.crumbs(by("extension-crumbs"), []);
			skillReader.update("");
			by("skill-files").hidden = true;
			resetExtensionRun();
		}

		/** 删除或卸载：先确认再执行，确认框关闭后焦点回到「⋯」，取消时留在详情页。 */
		function removePackage(extension, current, trigger, verb, detail, remove) {
			return confirm(`${verb}「${extension.name}」？`, detail, verb, true).then((accepted) => {
				if (!accepted || libraryOwner()?.id !== current?.id) return;
				return invoke(trigger, extStatus, async () => {
					await remove();
					if (!extensions.hidden) {
						showPackageList();
						await renderExtensions();
						by("extension-install").focus();
					}
				});
			});
		}

		/**
		 * 详情页「⋯」的菜单项。技能按范围给出编辑、打开文件夹、复制为个人技能、重新同步与删除，扩展只有卸载；
		 * .claude/skills 与内置技能不能在 Flower 里删除，只能停用。删除类放在末尾并用危险色（K3、S6）。
		 */
		function packageActions(extension, current, trigger) {
			if (extension.kind === "agent")
				return [
					// 只有内置与插件提供的角色能在 Flower 里改模型；个人与工作区角色只能停用，个人角色还能删除。
					(extension.place === "builtin" || extension.place === "plugin") &&
						!extension.error && ["编辑", () => showAgentForm(extension)],
					extension.place === "personal" && [
						"删除",
						() =>
							removePackage(extension, current, trigger, "删除", "子代理文件一并移除，删除后不能恢复。", () =>
								host.removeAgent(current?.id, extension.ref),
							),
						true,
					],
				].filter(Boolean);
			if (extension.kind !== "skill")
				return [
					[
						"卸载",
						() =>
							removePackage(extension, current, trigger, "卸载", "该工作区将移除此本地包。", () =>
								host.uninstallLocalExtension(current.id, extension.id),
							),
						true,
					],
				];
			const after = async (message) => {
				if (extensions.hidden) return;
				await renderExtensions();
				feedback(extStatus, message);
			};
			// 内置与官方插件的技能由应用提供，改了也会被换回去，不给打开文件夹；想改就复制一份。
			const local = extension.place !== "builtin" && !extension.plugin?.official;
			const usable = !extension.error;
			return [
				// 插件提供的技能只读：可以打开文件夹查看（官方插件的除外）、复制为个人技能后再改。
				local && extension.place !== "plugin" && usable && ["编辑", () => showSkillForm(extension)],
				local && ["打开文件夹", () => invoke(trigger, extStatus, () => host.openSkillFolder(current?.id, extension.ref))],
				(extension.place === "project" || extension.place === "stored" || extension.place === "plugin") &&
					usable && [
						"复制为个人技能",
						() =>
							invoke(trigger, extStatus, async () => {
								const copied = await host.copySkillToPersonal(current?.id, extension.ref);
								await after(`已复制为个人技能「${copied.name}」，所有工作区可用。`);
							}),
					],
				extension.origin && [
					"重新同步",
					() =>
						invoke(trigger, extStatus, async () => {
							const synced = await host.resyncSkill(extension.ref);
							await after(`已从 ${extension.origin.source} 重新同步「${synced.name}」。`);
						}),
				],
				(extension.place === "personal" || extension.place === "stored") && [
					"删除",
					() =>
						removePackage(extension, current, trigger, "删除", "技能文件夹一并移除，删除后不能恢复。", () =>
							host.removeSkill(current?.id, extension.ref),
						),
					true,
				],
			].filter(Boolean);
		}

		function openPackageMenu(items, trigger) {
			packageMenu.replaceChildren(
				...items.map(([title, perform, danger]) => {
					const item = button(
						title,
						() => {
							packageMenu.hidePopover();
							trigger.focus();
							void perform();
						},
						danger ? "quiet danger" : "quiet",
					);
					item.setAttribute("role", "menuitem");
					return item;
				}),
			);
			showMenu(packageMenu, trigger);
		}

		/** 打开详情：技能先向 Main 读取正文、位置与附带文件。@param {object} item 列表条目 @param {object} [current] 当前会话 @param {boolean} [focus] 是否聚焦标题 */
		async function openPackage(item, current, focus = true) {
			if (item.kind !== "skill" && item.kind !== "agent") return showPackage(item, current, focus);
			const stamp = ++detailRevision;
			try {
				const detail = await (item.kind === "agent"
					? host.agentDetail(current?.id, item.ref)
					: host.skillDetail(current?.id, item.ref));
				if (stamp !== detailRevision || extensions.hidden || libraryOwner()?.id !== current?.id) return;
				showPackage(detail, current, focus);
			} catch (error) {
				if (stamp === detailRevision) feedback(extStatus, errorMessage(error), "error");
			}
		}

		function showPackage(extension, current, focus = true) {
			const agent = extension.kind === "agent";
			const skill = extension.kind === "skill";
			detailId = packageKey(extension);
			packageCatalog.hidden = true;
			by("skill-form").hidden = true;
			by("agent-form").hidden = true;
			by("extension-toolbar").hidden = true;
			by("extension-intro").hidden = true;
			packageDetail.hidden = false;
			// 内置子代理显示中文名（调研、核对、执行），其余显示名称。
			const title = agent ? extension.label : extension.name;
			management.crumbs(by("extension-crumbs"), [{ text: "技能与扩展", go: leavePackageDetail }, { text: title }]);
			by("extension-heading").replaceChildren(title, badge(typeLabel(extension), "", "management-badge package-type"));
			const purpose = extension.summary ?? extension.description;
			by("extension-description").textContent = purpose;
			by("extension-description").hidden = !purpose;
			const identity = by("extension-identity");
			identity.replaceChildren();
			if (agent) {
				identity.append(element("span", "extension-ability", agentReach(extension)));
				if (extension.error) identity.append(element("span", "skill-note", `无法读取：${extension.error}`));
				if (extension.shadowedBy)
					identity.append(
						element(
							"span",
							"skill-note",
							`被同名的${extension.shadowedBy === "personal" ? "个人" : "工作区"}子代理覆盖，主代理和「@」使用那一份。`,
						),
					);
				if (extension.promptOverridden)
					identity.append(element("span", "skill-note", "提示词已改过，可在编辑里恢复默认。"));
				if (extension.origin) identity.append(element("span", "skill-note", `同步自 ${extension.origin.source}。`));
				identity.append(element("span", "skill-note", `位置：${extension.location}`));
			} else if (!skill)
				identity.append(
					element("span", "extension-ability", extension.action === "count-lines" ? "统计匹配行" : "提取匹配行"),
				);
			else {
				if (extension.error) identity.append(element("span", "skill-note", `无法读取：${extension.error}`));
				if (extension.shadowedBy)
					identity.append(
						element(
							"span",
							"skill-note",
							`被同名的${extension.shadowedBy === "personal" ? "个人" : "工作区"}技能覆盖，模型和「/」菜单使用那一份。`,
						),
					);
				if (extension.origin)
					identity.append(
						element(
							"span",
							"skill-note",
							`同步自 ${extension.origin.source}。在 Claude Code 里改了以后，用「⋯ › 重新同步」覆盖。`,
						),
					);
				by("skill-location").textContent = extension.location;
				by("skill-file-list").replaceChildren(...extension.files.map((file) => element("li", "", file)));
			}
			by("skill-files").hidden = !skill;
			skillReader.update(skill ? extension.body : agent ? extension.prompt : "");
			const run = button(
				skill || agent ? "用于本次对话" : "试运行",
				() => {
					if (libraryOwner()?.id !== current?.id) return;
					if (agent) {
						selectAgent({ name: extension.name, label: extension.label, write: extension.scope.write });
						management.leave(false);
						by("prompt").focus();
					} else if (skill) {
						void invoke(run, extStatus, async () => {
							// 按这条对话的清单核对：官方技能会单独更新，这里列的是最新的，已有的对话还用着早一些的；伙伴的专属技能会盖过同名的。
							const chat = selected()?.id;
							const found = (await host.composerSkills(chat)).find(({ id }) => id === extension.id);
							if (selected()?.id !== chat) return;
							if (!found)
								throw new Error(
									extension.plugin?.official
										? "这条对话用的是早一些的技能版本，没有这个技能，新建对话就能用。"
										: "技能已停用或安装状态已变化。",
								);
							if (found.place !== extension.place) throw new Error("这位伙伴有同名的专属技能，对话里用的是它自己的那一份。");
							selectSkill({ id: extension.id, name: extension.name });
							management.leave(false);
							by("prompt").focus();
						});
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
			// 被覆盖或无法读取的技能与子代理不能选用；直接对话也能用，一条会话都没有时先选工作区。
			run.disabled =
				!extension.enabled || ((skill || agent) && (Boolean(extension.shadowedBy || extension.error) || !selected()));
			if ((skill || agent) && !selected()) run.title = "先选择工作区";
			if (!skill && !agent) {
				run.id = "extension-run-toggle";
				run.setAttribute("aria-controls", extForm.id);
				updateRunToggle(run);
			}
			const enable = enableSwitch(extension, current, () =>
				detailId === packageKey(extension) ? by("extension-detail-toggle") : undefined,
			);
			enable.id = "extension-detail-toggle";
			const enableLabel = element("span", "extension-enable", "启用");
			enableLabel.setAttribute("aria-hidden", "true");
			const controls = [enableLabel, enable, run];
			const more = button(
				"",
				() => openPackageMenu(packageActions(extension, current, more), more),
				"quiet icon-button row-more",
			);
			more.setAttribute("aria-label", `更多操作：${extension.name}`);
			more.setAttribute("aria-haspopup", "menu");
			more.append(icon("more"));
			// 内置技能没有可用的菜单项。
			if (packageActions(extension, current, more).length) controls.push(more);
			by("extension-detail-actions").replaceChildren(...controls);
			by("extension-detail-actions").hidden = false;
			if (focus) {
				feedback(extStatus, "");
				by("management-page").scrollTop = 0;
				by("extension-heading").focus();
			}
		}

		/** 编辑内置子代理的模型：与技能表单相同的子视图。@param {object} agent 内置子代理详情 @returns {void} */
		function showAgentForm(agent) {
			formOrigin = packageKey(agent);
			detailId = undefined;
			detailRevision++;
			packageCatalog.hidden = true;
			packageDetail.hidden = true;
			for (const id of ["extension-toolbar", "extension-detail-actions", "extension-intro", "extension-description"])
				by(id).hidden = true;
			by("extension-heading").textContent = "编辑子代理";
			management.crumbs(by("extension-crumbs"), [
				{ text: "技能与扩展", go: () => void leaveSkillForm(undefined, true) },
				{ text: agent.label, go: () => void leaveSkillForm() },
				{ text: "编辑子代理" },
			]);
			feedback(extStatus, "");
			by("management-page").scrollTop = 0;
			agentEditor.edit(agent);
		}

		/** 新建或编辑技能：技能页内的子视图，面包屑返回列表或原详情。@param {object} [skill] 编辑时的技能详情 @returns {void} */
		function showSkillForm(skill) {
			formOrigin = skill && packageKey(skill);
			detailId = undefined;
			detailRevision++;
			packageCatalog.hidden = true;
			packageDetail.hidden = true;
			for (const id of ["extension-toolbar", "extension-detail-actions", "extension-intro", "extension-description"])
				by(id).hidden = true;
			const title = skill ? "编辑技能" : "新建技能";
			by("extension-heading").textContent = title;
			management.crumbs(by("extension-crumbs"), [
				{ text: "技能与扩展", go: () => void leaveSkillForm(undefined, true) },
				...(skill ? [{ text: skill.name, go: () => void leaveSkillForm() }] : []),
				{ text: title },
			]);
			feedback(extStatus, "");
			by("management-page").scrollTop = 0;
			editor.edit(skill);
		}

		/**
		 * 离开技能表单：保存后打开保存的技能；放弃时回到原详情，新建或经面包屑「技能与扩展」时回到列表。
		 * @param {object} [saved] 保存结果
		 * @param {boolean} [toList] 回到列表
		 * @returns {Promise<void>}
		 */
		async function leaveSkillForm(saved, toList = false) {
			const target = saved ? packageKey(saved) : toList ? undefined : formOrigin;
			showPackageList();
			detailId = target;
			await renderExtensions();
			if (saved) feedback(extStatus, `已保存「${saved.name}」。`);
			if (extensions.hidden) return;
			if (detailId) by("extension-heading").focus();
			else by("extension-install").focus();
		}

		/** 条目放在哪一组：工作区里的技能、子代理与按工作区安装的扩展同在「当前工作区」。@param {object} item 条目 @returns {string} 分组 */
		function packageGroup(item) {
			return ["personal", "plugin", "builtin"].includes(item.place) ? item.place : "workspace";
		}

		/** 读到新的列表之前先收起各组与空状态：分组是页面里的静态结构，只隐藏、不移除。@returns {void} */
		function clearLibrary() {
			for (const section of packageList.children) section.hidden = true;
		}

		/** 按类型筛选与搜索词重画列表。@returns {void} */
		function drawLibrary() {
			const query = searchField.value.trim().toLocaleLowerCase();
			const matches = (item) =>
				!query ||
				[item.name, item.label, item.summary, item.description, item.origin?.source].some((text) =>
					text?.toLocaleLowerCase().includes(query),
				);
			const found = libraryItems.filter(matches);
			for (const filter of filters) {
				const kind = filter.dataset.packageFilter;
				const count = found.filter((item) => kind === "all" || packageType(item) === kind).length;
				filter.setAttribute("aria-pressed", String(kind === activeFilter));
				// 页签后写数量（K1）。JSON 扩展用的人少，一个都没装时不占位置，从「导入」里仍能装。
				filter.querySelector("small").textContent = String(count);
				filter.hidden =
					kind === "extension" &&
					activeFilter !== "extension" &&
					!libraryItems.some((item) => packageType(item) === "extension");
			}
			const current = libraryOwner();
			const items = found.filter((item) => activeFilter === "all" || packageType(item) === activeFilter);
			// 运行策略只在「子代理」筛选下显示，作用于所有会话。
			by("agent-runtime").hidden = activeFilter !== "agent";
			for (const section of packageList.querySelectorAll("[data-package-group]")) {
				const place = section.dataset.packageGroup;
				const rows = items.filter((item) => packageGroup(item) === place);
				const list = section.querySelector("ul");
				list.replaceChildren(...rows.map((item) => packageRow(item, current)));
				list.hidden = !rows.length;
				// 「当前工作区」没有内容也留着，换工作区的入口在它的标题里；搜索时只留有结果的组。
				section.hidden = !rows.length && (place !== "workspace" || Boolean(query));
				if (place !== "workspace") continue;
				by("extension-scope-note").hidden = Boolean(current);
				by("extension-workspace-none").hidden = !current || rows.length > 0;
				by("extension-workspace-none").textContent = {
					skill: "这个工作区没有自己的技能。放进 .claude/skills 的技能会自动出现在这里。",
					agent: "这个工作区没有自己的子代理。放进 .claude/agents 的子代理会自动出现在这里。",
					extension: "这个工作区还没有安装 JSON 扩展。",
					all: "这个工作区没有自己的技能与子代理。放进 .claude 的 skills、agents 文件夹会自动出现在这里。",
				}[activeFilter];
			}
			const none = by("extension-none");
			none.hidden = items.length > 0 || (!query && activeFilter === "extension");
			if (none.hidden) return;
			const node = query
				? empty("search", "没有找到", "换个词试试，或清空搜索框。")
				: empty("sparkle", "暂无技能与扩展", "可以新建、导入技能或 JSON 扩展。");
			// 空状态同样给出格式与示例的入口（K4）。
			if (!query) node.append(button("查看格式与示例", () => by("extension-format-dialog").showModal(), "quiet"));
			none.replaceChildren(node);
		}

		async function renderExtensions() {
			const revision = ++extensionRevision;
			const current = libraryOwner();
			const workspace = by("extension-workspace");
			by("extension-workspace-label").textContent = current?.workspace ?? "选择工作区";
			workspace.title = current?.path ?? "选择要管理的工作区";
			workspace.toggleAttribute("data-empty", !current);
			try {
				const [{ skills: found, notice }, modules, { agents: roles, runtime }] = await Promise.all([
					host.listSkills(current?.id),
					current ? host.listLocalExtensions(current.id) : [],
					host.listAgents(current?.id),
				]);
				if (extensions.hidden || revision !== extensionRevision) return;
				libraryItems = [...found, ...modules, ...roles];
				agentEditor.showRuntime(runtime);
				drawLibrary();
				if (notice) feedback(extStatus, notice, "error");
				const detail = libraryItems.find((item) => packageKey(item) === detailId);
				if (detail) await openPackage(detail, current, false);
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

		searchField.addEventListener("input", drawLibrary);
		searchField.addEventListener("keydown", (event) => {
			// Esc 先清空搜索，空的时候才照常离开页面。
			if (event.key !== "Escape" || event.isComposing || !searchField.value) return;
			event.preventDefault();
			event.stopPropagation();
			searchField.value = "";
			drawLibrary();
		});

		function backToPlans() {
			formSnapshot = formFields();
			showView("plans");
			by("automation-new").focus();
		}
		management.guard("automation", () => !autoForm.hidden && formFields() !== formSnapshot);
		plans.addEventListener("managemententer", () => {
			showView("plans");
			feedback(status, "");
			void renderPlans();
		});
		plans.addEventListener("keydown", (event) => {
			if (event.key !== "Escape" || event.isComposing || document.querySelector(":popover-open")) return;
			if (!library.hidden) {
				event.preventDefault();
				backToPlans();
				return;
			}
			if (autoForm.hidden) return;
			event.preventDefault();
			// Esc 与面包屑相同：有未保存的修改先确认。
			void management.back(backToPlans);
		});
		extensions.addEventListener("managemententer", () => {
			activeFilter = fromComposer ? "skill" : savedFilter;
			for (const filter of filters)
				filter.setAttribute("aria-pressed", String(filter.dataset.packageFilter === activeFilter));
			showPackageList();
			searchField.value = "";
			clearLibrary();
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
			const row = packageButton(detailId);
			showPackageList();
			(row ?? by("extension-install")).focus();
		}
		extensions.addEventListener("keydown", (event) => {
			if (event.key !== "Escape" || event.isComposing) return;
			if (document.querySelector("dialog[open], :popover-open")) return;
			if (!by("skill-form").hidden || !by("agent-form").hidden) {
				// Esc 与面包屑相同：有未保存的修改先确认。
				event.preventDefault();
				void management.back(() => void leaveSkillForm());
				return;
			}
			if (!detailId) return;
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
		const fromImportMenu = (perform) => () => {
			importMenu.hidePopover();
			perform();
		};
		by("skill-new").onclick = fromImportMenu(() => showSkillForm());
		by("skill-write-ai").onclick = fromImportMenu(() => writeSkill());
		by("skill-sync-open").onclick = fromImportMenu(() => void editor.sync());
		by("skill-import-folder").onclick = fromImportMenu(
			() =>
				void invoke(by("extension-install"), extStatus, async () => {
					const current = selected();
					const installed = await host.importSkillFolder(current?.id);
					if (installed && !extensions.hidden && selected()?.id === current?.id) await afterImport(installed);
				}),
		);
		by("extension-format-open").onclick = () => {
			importMenu.hidePopover();
			by("extension-format-dialog").showModal();
		};
		by("extension-workspace").onclick = (event) => pickWorkspace(event.currentTarget);
		by("automation-new").onclick = () => showPlan();
		by("automation-templates").onclick = showLibrary;
		// 模板由插件换上或撤下时，模板库与没有计划的首屏跟着变；打开的表单不动。
		window.flowerStarters?.watch((kind) => {
			if (kind !== "automation" || plans.hidden) return;
			if (!library.hidden) library.replaceChildren(...templateNodes());
			// 首屏正被模板库或表单盖着也要重画：从面包屑返回时不会再画一遍。
			void renderPlans();
		});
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
		executors.onchange = () => {
			// 选了伙伴时权限改成它「新对话的权限」，之后仍可改；切回 Flower 不动权限。
			const partner = partnerChoices.find(({ id }) => id === executors.value);
			if (partner) {
				by("automation-permission").value = partner.writeMode;
				themeFields.get("automation-permission")();
			}
			void syncSkills();
		};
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
		everyField.addEventListener("change", syncNext);
		by("automation-cron").addEventListener("input", syncNext);
		notifyField.addEventListener("change", syncNotify);
		by("automation-notify-add").onclick = (event) => void management.show("notify", event.currentTarget);
		autoForm.addEventListener("submit", (event) => {
			event.preventDefault();
			void invoke(autoForm.querySelector("[type=submit]"), editStatus, async () => {
				if (!spaces.value) throw new Error("请选择工作区。");
				await host.saveAutomation(planId, {
					title: by("automation-name").value,
					workspaceId: spaces.value,
					prompt: by("automation-prompt").value,
					...scheduleInput(),
					writeMode: by("automation-permission").value,
					...(executors.value && { partner: executors.value }),
					...(skills.value && { skill: skills.value }),
					...(notifyField.value && { notify: { channel: notifyField.value, when: notifyWhen() } }),
				});
				if (!plans.hidden) backToPlans();
				await renderPlans();
			});
		});
		/** 导入后：当前筛选隐藏该类型时回到「全部」，提示跳过的缓存文件。@param {object} installed 导入结果 */
		async function afterImport(installed) {
			searchField.value = "";
			if (activeFilter !== "all" && activeFilter !== packageType(installed)) {
				activeFilter = "all";
				if (!fromComposer) savedFilter = activeFilter;
			}
			await renderExtensions();
			const skipped = installed.skipped ? `，跳过 ${installed.skipped} 项缓存、版本库或链接` : "";
			feedback(extStatus, `已导入「${installed.name}」${skipped}。`);
		}
		by("extension-install").onclick = (event) =>
			void invoke(event.currentTarget, extStatus, async () => {
				const current = selected();
				const installed = await host.installLocalExtension(current?.id);
				if (installed && !extensions.hidden && selected()?.id === current?.id) await afterImport(installed);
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
					clearLibrary();
					feedback(extStatus, "");
					void renderExtensions();
				}
			},
			refresh() {
				if (!plans.hidden) void renderPlans();
			},
			/**
			 * 从伙伴页打开自动化页的计划表单：编辑已有计划，或新建由这位伙伴执行的计划（权限取它的档）。
			 * @param {{plan?: string, partner?: {id: string, writeMode: string}}} target 计划 ID，或新建时的执行者
			 * @param {HTMLElement} trigger 入口
			 * @returns {Promise<void>}
			 */
			async openPlan({ plan, partner }, trigger) {
				if (!(await management.show("automation", trigger))) return;
				if (!plan) return showPlan({ partner: partner.id, writeMode: partner.writeMode });
				const found = (await host.automationState()).plans.find(({ id }) => id === plan);
				if (found) showPlan(found);
				else feedback(status, "这项自动化已删除。", "error");
			},
		};
	}

	window.createAutomationSettings = createAutomationSettings;
})();
