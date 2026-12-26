(() => {
	const avatarCache = new Map();
	// 内置头像的编号，与 partners.mjs 的 avatarPresets 一致；a01–a04 给四个模板。
	const presets = Array.from({ length: 12 }, (_, index) => `a${String(index + 1).padStart(2, "0")}`);

	/** @param {string} preset 内置头像编号 @returns {HTMLImageElement} 头像图片 */
	function presetImage(preset) {
		const image = document.createElement("img");
		image.alt = "";
		image.src = `./ui/partner-avatars/${preset}.webp`;
		// 插件按编号换图（ui/kernel/starters.js 的样式规则）。
		image.dataset.preset = preset;
		return image;
	}

	/**
	 * 伙伴头像：内置插画，或上传的图片。上传的图片字节经 partnerAvatar 读取后转成 blob 地址（CSP 不允许 data:），
	 * 按伙伴 ID 与文件名缓存，换图后文件名变化即重新读取。
	 * @param {{id: string, avatar: {preset?: string, image?: true, stamp?: string}}} badge 伙伴摘要
	 * @param {string} [className] 额外的类名（尺寸）
	 * @returns {HTMLElement} 头像
	 */
	function avatarNode(badge, className = "") {
		const node = document.createElement("span");
		node.className = `partner-avatar ${className}`.trim();
		node.dataset.part = "partner-avatar";
		node.setAttribute("aria-hidden", "true");
		if (!badge.avatar.image) {
			node.append(presetImage(badge.avatar.preset));
			return node;
		}
		const key = `${badge.id}:${badge.avatar.stamp}`;
		if (!avatarCache.has(key))
			avatarCache.set(
				key,
				window.flower
					.partnerAvatar(badge.id)
					.then((bytes) => (bytes ? URL.createObjectURL(new Blob([bytes], { type: "image/png" })) : undefined))
					.catch(() => undefined),
			);
		void avatarCache.get(key).then((url) => {
			if (!url) return;
			const image = document.createElement("img");
			image.alt = "";
			image.src = url;
			node.replaceChildren(image);
		});
		return node;
	}

	/**
	 * 群头像：前 3 位成员的头像叠放。
	 * @param {object[]} badges 成员的伙伴摘要
	 * @param {string} [className] 额外的类名（尺寸）
	 * @returns {HTMLElement} 叠放的头像
	 */
	function stackNode(badges, className = "") {
		const node = document.createElement("span");
		node.className = `partner-stack ${className}`.trim();
		node.dataset.part = "partner-stack";
		node.setAttribute("aria-hidden", "true");
		node.append(...badges.slice(0, 3).map((badge) => avatarNode(badge)));
		return node;
	}

	window.flowerPartnerAvatar = { node: avatarNode, stack: stackNode };

	// 侧栏分组默认只列最近的这几位，其余收进「全部 N 位」。
	const sidebarLimit = 5;
	// 群行状态点的读屏文字，与会话行一致。
	const groupStates = { running: "运行中", done: "已完成，未查看", failed: "失败，未查看" };
	const foldPreference = "flower.desktop.sidebar.partners-folded";
	// 模板只预填名字、头像、简介、人设与新对话的权限；建好就是用户自己的伙伴（D5）。
	const templates = [
		{
			template: "review",
			name: "代码审查",
			description: "看改动、找问题，只读不改代码",
			avatar: { preset: "a01" },
			intro: "审查改动，指出问题与风险",
			writeMode: "read",
			persona:
				"你擅长代码审查。看改动时先弄清意图，再逐项检查正确性、边界条件、错误处理、安全与可读性。先列问题（按严重程度排序，写明文件与行号、原因和修改建议），再说做得好的地方。不确定的地方说明需要核实什么，不臆测。默认只读，用户要求时才改代码。",
		},
		{
			template: "test",
			name: "测试",
			description: "补测试、跑测试、定位失败",
			avatar: { preset: "a02" },
			intro: "写测试、跑测试、定位失败",
			writeMode: "auto",
			persona:
				"你擅长测试。改代码前先找到现有测试与运行方式；补测试时覆盖正常、边界与出错的情况，断言写具体的值。跑完测试如实报告通过与失败，失败时先看日志和报错定位原因，再给出修复。不为了让测试通过而改断言或跳过测试。",
		},
		{
			template: "docs",
			name: "文档",
			description: "写说明、使用文档与更新记录",
			avatar: { preset: "a03" },
			intro: "写文档、说明与更新记录",
			writeMode: "auto",
			persona:
				"你擅长写技术文档。动笔前先弄清读者是谁、要做成什么；用短句和清单，先给结论与操作步骤，再补充原理。示例要能直接运行，路径、命令与参数照实写。改已有文档时保持原有的风格与术语。",
		},
		{
			template: "research",
			name: "调研",
			description: "查资料、读代码，整理事实与来源",
			avatar: { preset: "a04" },
			intro: "查资料、读代码，整理事实与来源",
			writeMode: "read",
			persona:
				"你擅长调研。先明确要回答的问题，再查找、阅读相关代码与资料；结论只写有依据的事实，并列出来源（文件路径与行号，或网址）。区分事实、推断与未知，信息不足时说明还需要查什么。默认只读，不修改文件。",
		},
	];

	/**
	 * 伙伴的界面：侧栏「伙伴」分组、伙伴新对话页的标识，以及伙伴页（模板库、编辑表单与它的笔记）。
	 * @param host 工作台受限接口
	 * @param {object} actions 页面回调
	 * @param {(title: string, detail: string, verb: string, danger?: boolean) => Promise<boolean>} actions.confirm 确认对话框
	 * @param {(menu: HTMLElement, trigger: HTMLElement) => void} actions.showMenu 弹出菜单
	 * @param {(event: KeyboardEvent) => void} actions.menuNavigation 菜单方向键
	 * @param {() => object[]} actions.services 模型库里的服务商（含各自模型）
	 * @param {(id: string, fresh: boolean) => Promise<void>} actions.openChat 打开与伙伴最近的对话，或开新对话
	 * @param {(perform: () => Promise<void>) => Promise<void>} actions.run 执行侧栏操作，出错时提示
	 * @param {object} actions.groups 群聊入口
	 * @param {(id: string) => void} actions.groups.open 打开群聊
	 * @param {(trigger?: HTMLElement, partner?: string) => void} actions.groups.create 新建群聊，partner 为预选的伙伴
	 * @param {(id: string, trigger?: HTMLElement) => void} actions.groups.edit 打开群设置
	 * @param {(group: object) => Promise<void>} actions.groups.clear 清空群聊记录（先确认）
	 * @param {(group: object) => Promise<void>} actions.groups.remove 删除群（先确认）
	 * @param {(target: {plan?: string, partner?: {id: string, writeMode: string}}, trigger: HTMLElement) => Promise<void>} actions.openPlan 打开自动化页的计划表单（伙伴页「自动化」一节）
	 * @returns {{changed(): void, sync(next: object, selected?: object): void, create(trigger?: HTMLElement): void, edit(id: string, trigger?: HTMLElement): void}}
	 *   changed：伙伴或笔记在别处变化后刷新伙伴页；sync：按状态重画侧栏分组与新对话页标识；create、edit：打开伙伴页
	 */
	function createPartnerSettings(
		host,
		{ confirm, showMenu, menuNavigation, services, openChat, run, groups, openPlan },
	) {
		const { element, button, feedback, icon } = window.flowerUI;
		const management = window.flowerManagement;
		const by = (id) => document.getElementById(id);
		const pane = by("partner-settings");
		const library = by("partner-library");
		const form = by("partner-form");
		const notes = by("partner-notes");
		const menu = by("partner-row-menu");
		const status = by("partner-status");
		const formStatus = by("partner-form-status");
		const notesStatus = by("partner-notes-status");
		const versions = by("partner-versions");
		const historyToggle = by("partner-notes-history");
		const name = by("partner-name");
		const intro = by("partner-intro-field");
		const persona = by("partner-persona");
		const writeMode = by("partner-write-mode");
		const model = by("partner-model");
		const group = by("sidebar-partner-group");
		// 编辑已有伙伴时，笔记下面的「技能」「参考资料」与「自动化」三节。
		const resources = window.createPartnerResources(host, { confirm, openPlan });
		const errorMessage = (error) =>
			String(error?.message ?? error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
		const mirror = (field, label) => {
			const redraw = window.flowerSelect.mirror(field, label);
			const row = document.querySelector(`label[for="${field.id}"]`);
			if (row) row.htmlFor = `${field.id}-choice`;
			return redraw;
		};
		const redrawWriteMode = mirror(writeMode, "新对话的权限");
		const redrawModel = mirror(model, "模型");
		const modelValue = (ref) => (ref ? JSON.stringify([ref.serviceId, ref.modelId]) : "");
		let page = { partners: [], memory: { enabled: true } };
		// 侧栏用的伙伴摘要（state.partners），已按最近活动排序；unavailable 为伙伴资料读不出的原因。
		let sidebarPartners = [];
		let unavailable;
		// 侧栏的群（state.groups），已按最近活动排序。
		let sidebarGroups = [];
		// 正在编辑的伙伴，新建时为 undefined；template 为从哪个模板开始（插件提供的没有编号）。
		let editing;
		let template;
		// 表单里的头像：preset 为内置头像；png 为本次上传、尚未保存的图片；image 为沿用已保存的图片。
		let avatar = { preset: presets[0] };
		let snapshot = "";
		// 笔记区最近一次画出的数据：恢复确认要写当前条数，撤销整理要用其中的 tidy。
		let shownNotes;
		let menuTrigger;
		// 进入伙伴页后要显示的视图，由 create / edit 指定。
		let pending;
		// 侧栏分组：整组收起（跨重启保留）与展开「全部」（只在本次运行内）。
		let folded = window.localStorage.getItem(foldPreference) === "true";
		let expanded = false;
		let sidebarKey = "";
		let homeKey = "";
		// 未保存图片的预览地址，换图或改用内置头像时释放。
		let previewUrl;

		const fields = () =>
			JSON.stringify([
				name.value,
				intro.value,
				persona.value,
				writeMode.value,
				model.value,
				avatar.preset,
				Boolean(avatar.png),
				Boolean(avatar.image),
			]);

		/**
		 * 空白新建的头像：按通用的 a05–a12、再模板的 a01–a04 的顺序，取第一张还没被其他伙伴用的；都用过时取 a05。
		 * @returns {string} 内置头像编号
		 */
		function defaultPreset() {
			const used = new Set(sidebarPartners.map((partner) => partner.avatar.preset));
			const order = [...presets.slice(4), ...presets.slice(0, 4)];
			return order.find((preset) => !used.has(preset)) ?? order[0];
		}

		function setHeading(heading, crumbs = []) {
			by("partner-heading").textContent = heading;
			by("partner-intro").hidden = !form.hidden;
			management.crumbs(by("partner-crumbs"), crumbs);
		}

		function showView(view) {
			library.hidden = view !== "library";
			form.hidden = view !== "form";
			notes.hidden = view !== "form" || !editing;
			if (view === "form" && editing) resources.show(editing);
			else resources.hide();
		}

		/** 头像预览与内置头像的选中状态。 */
		function paintAvatar() {
			const node = avatarNode(
				{ id: editing?.id ?? "preview", avatar: avatar.image ?? { preset: avatar.preset ?? presets[0] } },
				"partner-avatar-large",
			);
			if (previewUrl) URL.revokeObjectURL(previewUrl);
			previewUrl = avatar.png && URL.createObjectURL(new Blob([avatar.png], { type: "image/png" }));
			if (previewUrl) {
				const image = document.createElement("img");
				image.alt = "";
				image.src = previewUrl;
				node.replaceChildren(image);
			}
			node.id = "partner-avatar-preview";
			by("partner-avatar-preview").replaceWith(node);
			for (const option of by("partner-presets").children)
				option.setAttribute("aria-checked", String(option.dataset.preset === avatar.preset));
		}

		function fillModels(current) {
			const options = [new Option("跟随当前模型", "")];
			for (const service of services())
				for (const { id } of service.models ?? [])
					options.push(new Option(`${service.name} · ${id}`, modelValue({ serviceId: service.id, modelId: id })));
			const value = modelValue(current);
			if (value && !options.some((option) => option.value === value))
				options.push(new Option(`${current.modelId}（已不存在，改用当前模型）`, value));
			model.replaceChildren(...options);
			model.value = value;
			redrawModel();
		}

		function syncCount() {
			by("partner-persona-count").textContent = `${[...persona.value].length} / 4000 字`;
			by("partner-write-hint").textContent =
				writeMode.value === "full"
					? `新开的对话里所有操作自动允许，命令不受 ${window.flowerBrand.name} 限制。`
					: "新开和它的对话按这一档，对话里仍可临时切换。";
		}

		/** 表单标题：编辑时为「编辑「名字」」；新建时面包屑可回到模板库。 */
		function formHeading() {
			if (editing) setHeading(`编辑「${editing.name}」`);
			else {
				const title = template?.name ?? "空白伙伴";
				setHeading(title, [{ text: "新建伙伴", go: showLibrary }, { text: title }]);
			}
		}

		/**
		 * 打开编辑表单：编辑时带出原内容，从模板或空白新建时按预填。
		 * @param {object} [partner] 伙伴页条目
		 * @param {object} [source] 模板
		 * @returns {void}
		 */
		function showForm(partner, source) {
			editing = partner;
			template = source;
			form.reset();
			const base = partner ?? source;
			name.value = base?.name ?? "";
			intro.value = base?.intro ?? "";
			persona.value = base?.persona ?? "";
			writeMode.value = base?.writeMode ?? "auto";
			redrawWriteMode();
			fillModels(partner?.model);
			const saved = partner?.avatar;
			avatar = saved?.image ? { image: saved } : { preset: saved?.preset ?? source?.avatar.preset ?? defaultPreset() };
			paintAvatar();
			syncCount();
			feedback(formStatus, "");
			feedback(status, "");
			by("partner-chat").hidden = true;
			showView("form");
			formHeading();
			showVersions(false);
			if (partner) void renderNotes();
			snapshot = fields();
			by("management-page").scrollTop = 0;
			name.focus();
		}

		/** 画模板库：模板（内置四个，或插件换上的）加「空白伙伴」，卡片上写明新对话能不能改文件。 */
		function paintLibrary() {
			const grid = element("div", "automation-examples partner-templates");
			for (const [index, item] of [...(window.flowerStarters?.partners() ?? templates), undefined].entries()) {
				const row = button("", () => showForm(undefined, item), "directory-row");
				row.dataset.part = "template-card";
				row.dataset.id = String(index + 1);
				row.dataset.template = item ? (item.template ?? "") : "blank";
				const copy = element("span", "directory-copy");
				copy.append(
					element("strong", "", item?.name ?? "空白伙伴"),
					element("span", "directory-caption", item?.description ?? "自己写名字和人设，挑一张头像"),
				);
				if (item) {
					const note = element("span", "partner-template-note", item.writeMode === "read" ? "只读" : "可写文件");
					note.dataset.part = "template-note";
					copy.append(note);
				}
				row.append(
					avatarNode({ id: `template-${index}`, avatar: item?.avatar ?? { preset: defaultPreset() } }),
					copy,
					icon("forward"),
				);
				grid.append(row);
			}
			library.replaceChildren(grid);
		}

		function showLibrary() {
			editing = undefined;
			template = undefined;
			showView("library");
			setHeading("新建伙伴");
			paintLibrary();
			snapshot = fields();
			library.querySelector("button")?.focus();
		}

		async function load() {
			page = await host.listPartners();
			if (page.unavailable) feedback(status, page.unavailable, "error");
		}

		/**
		 * 打开伙伴页并显示指定视图；已在伙伴页时先过未保存修改的确认。
		 * @param {() => Promise<void>} apply 显示视图
		 * @param {HTMLElement} [trigger] 入口，离开伙伴页时焦点回到这里
		 * @returns {void}
		 */
		function open(apply, trigger) {
			if (management.current() === "partners") {
				void management.back(() => void apply().catch((error) => feedback(status, errorMessage(error), "error")));
				return;
			}
			pending = apply;
			void management.show("partners", trigger);
		}

		async function libraryView() {
			feedback(status, "");
			await load();
			showLibrary();
		}

		const create = (trigger) => open(libraryView, trigger);

		const edit = (id, trigger) =>
			open(async () => {
				feedback(status, "");
				await load();
				const partner = page.partners.find((item) => item.id === id);
				if (partner) showForm(partner);
				else {
					showLibrary();
					feedback(status, "这位伙伴已删除。", "error");
				}
			}, trigger);

		async function removePartner(partner) {
			const accepted = await confirm(
				`删除「${partner.name}」？`,
				"它的设置、头像、笔记、专属技能和参考资料会删除，它执行的自动化会暂停；和它的对话保留，之后按普通会话继续。",
				"删除",
				true,
			);
			if (!accepted) return;
			await run(async () => {
				page = await host.removePartner(partner.id);
			});
		}

		function openMenu(partner, trigger) {
			showItems(
				[
					["新对话", () => openChat(partner.id, true)],
					["发起群聊", () => groups.create(trigger, partner.id)],
					["编辑", () => edit(partner.id, trigger)],
					["删除", () => removePartner(partner), true],
				],
				trigger,
			);
		}

		/** 在伙伴菜单里列出操作；危险操作标红。 */
		function showItems(items, trigger) {
			menuTrigger = trigger;
			menu.replaceChildren(
				...items.map(([title, perform, danger]) => {
					const item = button(
						title,
						() => {
							menu.hidePopover();
							trigger.focus();
							void perform();
						},
						danger ? "quiet danger" : "quiet",
					);
					item.setAttribute("role", "menuitem");
					return item;
				}),
			);
			showMenu(menu, trigger);
		}

		/** 侧栏行里的名字。@param {string} text 伙伴名或群名 @returns {HTMLElement} 名字 */
		function rowName(text) {
			const node = element("span", "sidebar-partner-name", text);
			node.dataset.part = "partner-name";
			return node;
		}

		/** 侧栏的伙伴行：点头像与名字打开和它最近的对话，「⋯」有新对话、编辑、删除。 */
		function sidebarRow(partner, index, current) {
			const row = element("div", "sidebar-partner");
			row.dataset.part = "partner-row";
			row.setAttribute("role", "listitem");
			row.dataset.partner = partner.id;
			if (index >= sidebarLimit) row.dataset.extra = "";
			if (partner.id === current) row.setAttribute("aria-current", "true");
			const chat = button("", () => void openChat(partner.id, false), "quiet sidebar-partner-open");
			chat.title = partner.intro ? `${partner.name} · ${partner.intro}` : partner.name;
			chat.setAttribute("aria-label", `和 ${partner.name} 对话`);
			chat.append(avatarNode(partner), rowName(partner.name));
			const more = button("", () => openMenu(partner, more), "quiet icon-button sidebar-partner-more");
			more.setAttribute("aria-label", `更多伙伴操作 ${partner.name}`);
			more.setAttribute("aria-haspopup", "menu");
			more.append(icon("more"));
			row.append(chat, more);
			return row;
		}

		/** 侧栏的群行：叠放的成员头像、群名、人数与状态点，点了打开群聊，「⋯」有群设置、清空记录、删除群。 */
		function groupRow(item, current) {
			const row = element("div", "sidebar-partner sidebar-group");
			row.dataset.part = "partner-row";
			row.setAttribute("role", "listitem");
			row.dataset.group = item.id;
			if (item.id === current) row.setAttribute("aria-current", "true");
			const label = item.awaitingWrite ? "待批准" : item.awaitingAnswer ? "待回答" : groupStates[item.indicator];
			const chat = button("", () => groups.open(item.id), "quiet sidebar-partner-open");
			chat.title = `${item.name} · ${item.members.map(({ name }) => name).join("、")}`;
			chat.setAttribute("aria-label", `打开群聊 ${item.name}${label ? `，${label}` : ""}`);
			const dot = element("span", "sidebar-group-dot");
			dot.dataset.state = item.awaitingWrite || item.awaitingAnswer ? "approval" : (item.indicator ?? "");
			dot.hidden = !dot.dataset.state;
			chat.append(
				window.flowerPartnerAvatar.stack(item.members),
				rowName(item.name),
				dot,
				element("span", "sidebar-group-count", String(item.count)),
			);
			const more = button(
				"",
				() =>
					showItems(
						[
							["群设置", () => groups.edit(item.id, more)],
							["清空记录", () => groups.clear(item), true],
							["删除群", () => groups.remove(item), true],
						],
						more,
					),
				"quiet icon-button sidebar-partner-more",
			);
			more.setAttribute("aria-label", `更多群聊操作 ${item.name}`);
			more.setAttribute("aria-haspopup", "menu");
			more.append(icon("more"));
			row.append(chat, more);
			return row;
		}

		/** 侧栏分组：伙伴行放在列表里，「全部 N 位」、空状态与读不出的原因放在列表之后，群列在最后。 */
		function paintSidebar(current) {
			const list = by("sidebar-partner-list");
			const extra = by("sidebar-partner-extra");
			const toggle = by("partner-group-toggle");
			toggle.setAttribute("aria-expanded", String(!folded));
			if (folded) group.dataset.folded = "";
			else delete group.dataset.folded;
			if (expanded) group.dataset.expanded = "";
			else delete group.dataset.expanded;
			list.replaceChildren(...sidebarPartners.map((partner, index) => sidebarRow(partner, index, current)));
			by("sidebar-group-label").hidden = !sidebarGroups.length;
			by("sidebar-group-list").replaceChildren(...sidebarGroups.map((item) => groupRow(item, current)));
			if (!sidebarPartners.length && unavailable) {
				// 资料读不出时写明原因，不引导新建：新建同样会被拒绝，也免得误以为伙伴已丢失。
				const note = element("p", "sidebar-partner-note", unavailable);
				note.id = "partner-group-unavailable";
				extra.replaceChildren(note);
			} else if (!sidebarPartners.length) {
				const empty = button("从模板新建一位伙伴", (event) => create(event.currentTarget), "quiet sidebar-partner-empty");
				empty.id = "partner-group-empty";
				extra.replaceChildren(empty);
			} else if (sidebarPartners.length > sidebarLimit) {
				const more = button(
					expanded ? "收起" : `全部 ${sidebarPartners.length} 位`,
					() => {
						expanded = !expanded;
						sidebarKey = "";
						paintSidebar(current);
						by("partner-group-more")?.focus();
					},
					"quiet sidebar-partner-all",
				);
				more.id = "partner-group-more";
				more.setAttribute("aria-expanded", String(expanded));
				extra.replaceChildren(more);
			} else extra.replaceChildren();
		}

		/** 伙伴草稿的新对话页：换成伙伴的头像、名字与简介，不显示 Flower 标识。 */
		function paintHome(partner) {
			const shown = partner && (sidebarPartners.find((item) => item.id === partner.id) ?? partner);
			// 状态在流式输出时频繁刷新，内容没变就不重建头像节点。
			const key = JSON.stringify(shown ? [shown.id, shown.name, shown.intro, shown.avatar] : null);
			if (key === homeKey) return;
			homeKey = key;
			const empty = by("empty");
			by("home-partner").hidden = !shown;
			if (!shown) {
				delete empty.dataset.partner;
				empty.setAttribute("aria-labelledby", "home-wordmark");
				return;
			}
			empty.dataset.partner = shown.id;
			empty.setAttribute("aria-labelledby", "home-partner-name");
			by("home-partner-avatar").replaceChildren(avatarNode(shown, "partner-avatar-home"));
			by("home-partner-name").textContent = shown.name;
			by("home-partner-intro").textContent = shown.intro ?? "";
			by("home-partner-intro").hidden = !shown.intro;
		}

		/** 笔记行：编号、文字，悬停或聚焦时出现「编辑」「删除」；编辑在原处换成输入框。 */
		function noteRow(entry) {
			const item = element("div", "partner-note");
			item.dataset.entry = entry.entry;
			const label = element("span", "partner-note-id", entry.entry);
			const text = element("span", "partner-note-text", entry.text);
			const edit = button("编辑", () => editNote(item, entry), "quiet");
			edit.setAttribute("aria-label", `编辑笔记 ${entry.entry}`);
			const remove = button(
				"删除",
				() => void changeNotes(() => host.deletePartnerNote(editing.id, entry.entry), `已删除 ${entry.entry}。`),
				"quiet danger",
			);
			remove.setAttribute("aria-label", `删除笔记 ${entry.entry}`);
			const actions = element("div", "partner-note-actions");
			actions.append(edit, remove);
			item.append(label, text, actions);
			return item;
		}

		function editNote(item, entry) {
			const input = element("input");
			input.value = entry.text;
			input.maxLength = 200;
			input.setAttribute("aria-label", `笔记 ${entry.entry}`);
			const save = button("保存", () => void submit(), "secondary");
			const cancel = button("取消", () => void renderNotes(), "quiet");
			const submit = () =>
				changeNotes(
					() => host.savePartnerNote(editing.id, { entry: entry.entry, text: input.value }),
					`已更新 ${entry.entry}。`,
				);
			input.addEventListener("keydown", (event) => {
				if (event.isComposing) return;
				if (event.key === "Enter") {
					event.preventDefault();
					void submit();
				} else if (event.key === "Escape") {
					event.preventDefault();
					event.stopPropagation();
					void renderNotes();
				}
			});
			const actions = element("div", "partner-note-actions");
			actions.append(save, cancel);
			item.replaceChildren(element("span", "partner-note-id", entry.entry), input, actions);
			input.focus();
		}

		function paintNotes(data) {
			shownNotes = data;
			const used = `已用 ${data.chars}/${data.limit} 字`;
			const tidied = data.tidiedAt ? ` · 上次整理 ${new Date(data.tidiedAt).toLocaleDateString("sv-SE")}` : "";
			by("partner-notes-meta").textContent = `${data.entries.length} 条 · ${used}${tidied}`;
			by("partner-notes-hint").textContent = data.unavailable
				? data.unavailable
				: page.memory.enabled
					? "伙伴在对话里自己记下的协作经验，每天整理一次。记错了可以在这里改或删。"
					: "记忆已关闭，伙伴不会记笔记，已有的笔记也不会带入对话。可在设置 › 记忆里打开。";
			by("partner-notes-clear").hidden = !data.entries.length;
			const rows = by("partner-notes-list");
			if (!data.entries.length) rows.replaceChildren(element("p", "partner-notes-empty", "还没有笔记。"));
			else rows.replaceChildren(...data.entries.map(noteRow));
			// 整理后笔记没再改过时才能一键撤销；条数没变说明只是改写。
			const { tidy } = data;
			by("partner-notes-tidy").hidden = !tidy;
			if (tidy)
				by("partner-notes-tidy-text").textContent =
					tidy.before > tidy.after ? `上次整理把 ${tidy.before} 条合并成了 ${tidy.after} 条。` : "上次整理改写了笔记。";
			if (!versions.hidden) void renderVersions();
		}

		/** 版本历史的原因：编辑与删除带上被改的编号。 */
		function versionLabel({ reason, entry }) {
			if (reason === "edit" || reason === "delete") return `${reason === "edit" ? "修改" : "删除"} ${entry} 前`;
			return { tidy: "整理前", clear: "清空前", restore: "恢复前" }[reason];
		}

		const versionTime = (at) => new Date(at).toLocaleString("sv-SE", { dateStyle: "short", timeStyle: "short" });

		/** 一个旧版本：摘要行写时间、原因与条数，展开看全部条目并可恢复。 */
		function versionRow(version) {
			const item = element("details", "partner-version");
			const when = versionTime(version.at);
			item.append(element("summary", "", `${when} · ${versionLabel(version)} · ${version.entries.length} 条`));
			const list = element("ol", "partner-version-entries");
			for (const { entry, text } of version.entries) {
				const row = element("li");
				row.append(element("span", "partner-note-id", entry), element("span", "partner-note-text", text));
				list.append(row);
			}
			const restore = button("恢复到这一版", () => void restoreVersion(version, when), "secondary");
			restore.setAttribute("aria-label", `恢复到 ${when} 的版本`);
			item.append(list, restore);
			return item;
		}

		async function restoreVersion(version, when) {
			const count = shownNotes?.entries.length ?? 0;
			const detail = count ? `当前的 ${count} 条笔记会先存成一个版本，可以再恢复回来。` : "当前没有笔记。";
			if (!editing || !(await confirm("恢复到这个版本？", detail, "恢复"))) return;
			await changeNotes(() => host.restorePartnerNotes(editing.id, version.id), `已恢复到 ${when} 的版本。`);
		}

		function showVersions(open) {
			versions.hidden = !open;
			historyToggle.setAttribute("aria-expanded", String(open));
			if (open) void renderVersions();
		}

		async function renderVersions() {
			if (!editing) return;
			const id = editing.id;
			try {
				const data = await host.partnerNoteVersions(id);
				if (editing?.id !== id || versions.hidden) return;
				const rows = by("partner-versions-list");
				if (data.unavailable) rows.replaceChildren(element("p", "partner-notes-empty", data.unavailable));
				else if (!data.versions.length) rows.replaceChildren(element("p", "partner-notes-empty", "还没有旧版本。"));
				else rows.replaceChildren(...data.versions.map(versionRow));
			} catch (error) {
				feedback(notesStatus, errorMessage(error), "error");
			}
		}

		async function renderNotes() {
			if (!editing) return;
			const id = editing.id;
			try {
				const data = await host.partnerNotes(id);
				if (editing?.id === id) paintNotes(data);
			} catch (error) {
				feedback(notesStatus, errorMessage(error), "error");
			}
		}

		async function changeNotes(change, done) {
			feedback(notesStatus, "");
			try {
				paintNotes(await change());
				feedback(notesStatus, done);
			} catch (error) {
				feedback(notesStatus, errorMessage(error), "error");
			}
		}

		presets.forEach((preset, index) => {
			const option = button(
				"",
				() => {
					avatar = { preset };
					paintAvatar();
				},
				"quiet partner-preset",
			);
			option.dataset.part = "avatar-option";
			option.dataset.preset = preset;
			option.setAttribute("role", "radio");
			option.setAttribute("aria-label", `头像 ${index + 1}`);
			option.append(presetImage(preset));
			by("partner-presets").append(option);
		});
		by("partner-image").onclick = async () => {
			feedback(formStatus, "");
			try {
				const picked = await host.pickPartnerAvatar();
				if (!picked) return;
				avatar = { png: picked.png };
				paintAvatar();
			} catch (error) {
				feedback(formStatus, errorMessage(error), "error");
			}
		};
		persona.addEventListener("input", syncCount);
		writeMode.addEventListener("change", syncCount);
		by("partner-notes-clear").onclick = async () => {
			const detail = "清空后可以在版本历史里恢复。";
			if (!editing || !(await confirm(`清空「${editing.name}」的笔记？`, detail, "清空", true))) return;
			await changeNotes(() => host.clearPartnerNotes(editing.id), "已清空笔记。");
		};
		historyToggle.onclick = () => showVersions(versions.hidden);
		// 撤销整理就是恢复整理前那一版；恢复本身能从版本历史撤回，所以不再确认。
		by("partner-notes-undo").onclick = () => {
			const tidy = shownNotes?.tidy;
			if (!editing || !tidy) return;
			void changeNotes(
				() => host.restorePartnerNotes(editing.id, tidy.version),
				`已撤销整理，恢复到整理前的 ${tidy.before} 条。`,
			);
		};
		menu.addEventListener("keydown", (event) => {
			if (event.key !== "Escape") return menuNavigation(event);
			event.preventDefault();
			menu.hidePopover();
			menuTrigger?.focus();
		});
		by("partner-add").onclick = (event) => {
			const trigger = event.currentTarget;
			showItems(
				[
					["新建伙伴", () => create(trigger)],
					["新建群聊", () => groups.create(trigger)],
				],
				trigger,
			);
		};
		by("partner-group-toggle").onclick = () => {
			folded = !folded;
			window.localStorage.setItem(foldPreference, String(folded));
			sidebarKey = "";
			paintSidebar(group.dataset.current);
		};
		by("partner-chat").onclick = () => editing && void openChat(editing.id, true);
		// 模板由插件换上或撤下时，正开着的模板库跟着变；打开的表单不动，免得盖掉正在填的内容。
		window.flowerStarters?.watch((kind) => {
			if (kind === "partners" && !pane.hidden && !library.hidden) paintLibrary();
		});
		// 取消：新建时回模板库，编辑时回工作台；有未保存的修改先确认。
		by("partner-cancel").onclick = () => void (editing ? management.leave() : management.back(showLibrary));
		form.addEventListener("submit", async (event) => {
			event.preventDefault();
			const submit = form.querySelector("[type=submit]");
			if (submit.disabled) return;
			submit.disabled = true;
			feedback(formStatus, "");
			const [serviceId, modelId] = model.value ? JSON.parse(model.value) : [];
			try {
				const saved = await host.savePartner({
					...(editing && { id: editing.id }),
					name: name.value,
					intro: intro.value,
					persona: persona.value,
					writeMode: writeMode.value,
					model: serviceId ? { serviceId, modelId } : null,
					...(template?.template && { template: template.template }),
					avatar: avatar.png ? { png: avatar.png } : avatar.image ? { keep: true } : { preset: avatar.preset },
				});
				// 保存后留在表单，转为编辑这位伙伴：显示它的笔记，侧栏随状态出现它。
				const created = !editing;
				editing = saved;
				template = undefined;
				avatar = saved.avatar.image ? { image: saved.avatar } : { preset: saved.avatar.preset };
				paintAvatar();
				showView("form");
				formHeading();
				void renderNotes();
				snapshot = fields();
				feedback(
					formStatus,
					created
						? `已保存「${saved.name}」。可以现在开始对话，也可以继续补充技能和参考资料。`
						: `已保存「${saved.name}」。`,
				);
				// 刚建好的伙伴还没有对话，直接给入口，不用再去侧栏找；接着补充再保存时留着，离开表单才收起。
				if (created) by("partner-chat").hidden = false;
			} catch (error) {
				feedback(formStatus, errorMessage(error), "error");
			} finally {
				submit.disabled = false;
			}
		});
		pane.addEventListener("keydown", (event) => {
			// 新建表单里 Esc 与面包屑相同，回模板库；其余交给管理页返回工作台。
			if (event.key !== "Escape" || event.isComposing || form.hidden || editing) return;
			if (document.querySelector(":popover-open")) return;
			event.preventDefault();
			void management.back(showLibrary);
		});
		management.guard("partners", () => !form.hidden && fields() !== snapshot);
		pane.addEventListener("managemententer", () => {
			showView("");
			const apply = pending ?? libraryView;
			pending = undefined;
			void apply().catch((error) => feedback(status, errorMessage(error), "error"));
		});

		return {
			changed() {
				if (pane.hidden) return;
				void load()
					.then(() => {
						// 正在编辑的伙伴在别处被删除：回到工作台。
						if (editing && !page.partners.some((item) => item.id === editing.id)) {
							editing = undefined;
							snapshot = fields();
							void management.leave();
						} else if (!form.hidden && editing) void renderNotes();
					})
					.catch((error) => feedback(status, errorMessage(error), "error"));
			},
			sync(next, selected) {
				sidebarPartners = next?.partners ?? [];
				unavailable = next?.partnersUnavailable;
				sidebarGroups = next?.groups ?? [];
				// 选中群时高亮群行，否则高亮当前对话所属的伙伴。
				const current = next?.group?.id ?? selected?.partner?.id ?? "";
				group.dataset.current = current;
				const key = JSON.stringify([sidebarPartners, unavailable, sidebarGroups, current, folded, expanded]);
				if (key !== sidebarKey) {
					sidebarKey = key;
					paintSidebar(current);
				}
				paintHome(selected?.partner);
			},
			create,
			edit,
		};
	}

	window.createPartnerSettings = createPartnerSettings;
})();
