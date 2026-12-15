(() => {
	const avatarCache = new Map();

	/**
	 * 伙伴头像：圆形色块上的表情，或上传的图片。图片字节经 partnerAvatar 读取后转成 blob 地址（CSP 不允许 data:），
	 * 按伙伴 ID 与文件名缓存，换图后文件名变化即重新读取。
	 * @param {{id: string, name: string, avatar: {emoji?: string, color: string, image?: true, stamp?: string}}} badge 伙伴摘要
	 * @param {string} [className] 额外的类名（尺寸）
	 * @returns {HTMLElement} 头像
	 */
	function avatarNode(badge, className = "") {
		const node = document.createElement("span");
		node.className = `partner-avatar ${className}`.trim();
		node.style.setProperty("--partner-color", badge.avatar.color);
		node.setAttribute("aria-hidden", "true");
		if (!badge.avatar.image) {
			node.textContent = badge.avatar.emoji;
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

	window.flowerPartnerAvatar = { node: avatarNode };

	const writeModeNames = { read: "只读", ask: "请求批准", auto: "自动编辑", full: "完全访问" };
	const colors = ["#4f7cac", "#2e8b57", "#b8860b", "#8a5cf5", "#c0504d", "#2f9e9e", "#d9822b", "#6b7280"];
	// 模板只预填名字、头像、简介、人设与新对话的权限；建好就是用户自己的伙伴（D5）。
	const templates = [
		{
			template: "review",
			title: "代码审查",
			description: "看改动、找问题，只读不改代码",
			name: "小审",
			avatar: { emoji: "🔍", color: "#4f7cac" },
			intro: "审查改动，指出问题与风险",
			writeMode: "read",
			persona:
				"你擅长代码审查。看改动时先弄清意图，再逐项检查正确性、边界条件、错误处理、安全与可读性。先列问题（按严重程度排序，写明文件与行号、原因和修改建议），再说做得好的地方。不确定的地方说明需要核实什么，不臆测。默认只读，用户要求时才改代码。",
		},
		{
			template: "test",
			title: "测试",
			description: "补测试、跑测试、定位失败",
			name: "小测",
			avatar: { emoji: "🧪", color: "#2e8b57" },
			intro: "写测试、跑测试、定位失败",
			writeMode: "auto",
			persona:
				"你擅长测试。改代码前先找到现有测试与运行方式；补测试时覆盖正常、边界与出错的情况，断言写具体的值。跑完测试如实报告通过与失败，失败时先看日志和报错定位原因，再给出修复。不为了让测试通过而改断言或跳过测试。",
		},
		{
			template: "docs",
			title: "文档",
			description: "写说明、使用文档与更新记录",
			name: "小文",
			avatar: { emoji: "📝", color: "#b8860b" },
			intro: "写文档、说明与更新记录",
			writeMode: "auto",
			persona:
				"你擅长写技术文档。动笔前先弄清读者是谁、要做成什么；用短句和清单，先给结论与操作步骤，再补充原理。示例要能直接运行，路径、命令与参数照实写。改已有文档时保持原有的风格与术语。",
		},
		{
			template: "research",
			title: "调研",
			description: "查资料、读代码，整理事实与来源",
			name: "小研",
			avatar: { emoji: "📚", color: "#8a5cf5" },
			intro: "查资料、读代码，整理事实与来源",
			writeMode: "read",
			persona:
				"你擅长调研。先明确要回答的问题，再查找、阅读相关代码与资料；结论只写有依据的事实，并列出来源（文件路径与行号，或网址）。区分事实、推断与未知，信息不足时说明还需要查什么。默认只读，不修改文件。",
		},
	];

	/**
	 * 「伙伴」页：伙伴列表、模板库、编辑表单（名字、头像、简介、人设、新对话的权限与模型）与它的笔记。
	 * @param host 工作台受限接口
	 * @param {object} actions 页面回调
	 * @param {(title: string, detail: string, verb: string, danger?: boolean) => Promise<boolean>} actions.confirm 确认对话框
	 * @param {(menu: HTMLElement, trigger: HTMLElement) => void} actions.showMenu 弹出菜单
	 * @param {(event: KeyboardEvent) => void} actions.menuNavigation 菜单方向键
	 * @param {() => object[]} actions.services 模型库里的服务商（含各自模型）
	 * @param {(id: string, fresh: boolean) => Promise<void>} actions.openChat 打开与伙伴最近的对话，或开新对话
	 * @returns {{changed(): void}} 伙伴或笔记在别处变化后刷新
	 */
	function createPartnerSettings(host, { confirm, showMenu, menuNavigation, services, openChat }) {
		const { element, button, feedback, icon } = window.flowerUI;
		const management = window.flowerManagement;
		const by = (id) => document.getElementById(id);
		const pane = by("partner-settings");
		const list = by("partner-list");
		const library = by("partner-library");
		const form = by("partner-form");
		const notes = by("partner-notes");
		const menu = by("partner-row-menu");
		const status = by("partner-status");
		const formStatus = by("partner-form-status");
		const notesStatus = by("partner-notes-status");
		const emoji = by("partner-emoji");
		const name = by("partner-name");
		const intro = by("partner-intro-field");
		const persona = by("partner-persona");
		const writeMode = by("partner-write-mode");
		const model = by("partner-model");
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
		// 正在编辑的伙伴，新建时为 undefined；template 为从哪个模板开始。
		let editing;
		let template;
		// 表单里的头像：表情加颜色；png 为本次上传、尚未保存的图片；image 为沿用已保存的图片。
		let avatar = { emoji: "🙂", color: colors[0] };
		let snapshot = "";
		let menuTrigger;
		let revision = 0;
		// 未保存图片的预览地址，换图或改用表情时释放。
		let previewUrl;

		const fields = () =>
			JSON.stringify([
				name.value,
				intro.value,
				persona.value,
				writeMode.value,
				model.value,
				avatar.emoji,
				avatar.color,
				Boolean(avatar.png),
				Boolean(avatar.image),
			]);

		function setHeading(heading) {
			by("partner-heading").textContent = heading || "伙伴";
			by("partner-intro").hidden = Boolean(heading);
			by("partner-toolbar").hidden = Boolean(heading);
			management.crumbs(
				by("partner-crumbs"),
				heading ? [{ text: "伙伴", go: () => backToList() }, { text: heading }] : [],
			);
		}

		function showView(view) {
			list.hidden = view !== "list";
			library.hidden = view !== "library";
			form.hidden = view !== "form";
			notes.hidden = view !== "form" || !editing;
		}

		function showList() {
			editing = undefined;
			template = undefined;
			showView("list");
			setHeading("");
			feedback(formStatus, "");
			snapshot = fields();
		}

		function backToList() {
			showList();
			void render();
			by("partner-new").focus();
		}

		/** 头像预览与上传、改用表情两个按钮的显隐。 */
		function paintAvatar() {
			const shown = avatar.png
				? { id: "preview", avatar: { color: avatar.color } }
				: { id: editing?.id ?? "preview", avatar: avatar.image ? { ...avatar.image, color: avatar.color } : avatar };
			const node = avatarNode(shown, "partner-avatar-large");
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
			by("partner-image-clear").hidden = !avatar.png && !avatar.image;
			for (const swatch of by("partner-colors").children)
				swatch.setAttribute("aria-checked", String(swatch.dataset.color === avatar.color));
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
					? "新开的对话里所有操作自动允许，命令不受 Flower 限制。"
					: "新开和它的对话按这一档，对话里仍可临时切换。";
		}

		/**
		 * 打开编辑表单：编辑时带出原内容，从模板或空白新建时按预填。
		 * @param {object} [partner] 伙伴页条目
		 * @param {object} [source] 模板
		 * @returns {void}
		 */
		function showForm(partner, source) {
			editing = partner;
			template = source?.template;
			form.reset();
			const base = partner ?? source;
			name.value = base?.name ?? "";
			intro.value = base?.intro ?? "";
			persona.value = base?.persona ?? "";
			writeMode.value = base?.writeMode ?? "auto";
			redrawWriteMode();
			fillModels(partner?.model);
			const saved = partner?.avatar;
			avatar = saved?.image
				? { emoji: "🙂", color: saved.color, image: { image: true, stamp: saved.stamp } }
				: { ...(source?.avatar ?? saved ?? { emoji: "🙂", color: colors[0] }) };
			emoji.value = avatar.emoji;
			paintAvatar();
			syncCount();
			feedback(formStatus, "");
			feedback(status, "");
			showView("form");
			setHeading(partner ? `编辑「${partner.name}」` : "新建伙伴");
			if (partner) void renderNotes();
			snapshot = fields();
			by("management-page").scrollTop = 0;
			name.focus();
		}

		function showLibrary() {
			showView("library");
			setHeading("模板库");
			library.replaceChildren(templateNodes());
			library.querySelector("button")?.focus();
		}

		function templateNodes() {
			const grid = element("div", "automation-examples");
			for (const item of templates) {
				const row = button("", () => showForm(undefined, item), "directory-row");
				row.dataset.template = item.template;
				const copy = element("span", "directory-copy");
				copy.append(element("strong", "", item.title), element("span", "", item.description));
				row.append(avatarNode({ id: item.template, avatar: item.avatar }), copy, icon("forward"));
				grid.append(row);
			}
			return grid;
		}

		function caption(partner) {
			const modelText = partner.model
				? partner.model.missing
					? `${partner.model.modelId}（已不存在，改用当前模型）`
					: partner.model.modelId
				: "跟随当前模型";
			return [
				writeModeNames[partner.writeMode],
				modelText,
				`笔记 ${partner.notes.count} 条`,
				`${partner.chats.count} 条对话`,
			].join(" · ");
		}

		async function removePartner(partner) {
			const accepted = await confirm(
				`删除「${partner.name}」？`,
				"它的资料、头像和笔记会删除；和它的对话保留，之后按普通会话继续。",
				"删除",
				true,
			);
			if (!accepted) return;
			try {
				page = await host.removePartner(partner.id);
				paintList();
				feedback(status, `已删除「${partner.name}」。`);
				by("partner-new").focus();
			} catch (error) {
				feedback(status, errorMessage(error), "error");
			}
		}

		function openMenu(partner, trigger) {
			menuTrigger = trigger;
			const items = [
				["编辑", () => showForm(partner)],
				["删除", () => removePartner(partner), true],
			];
			menu.replaceChildren(
				...items.map(([title, perform, danger]) => {
					const item = button(
						title,
						() => {
							menu.hidePopover();
							trigger.focus();
							void perform();
						},
						danger ? "quiet danger-item" : "quiet",
					);
					item.setAttribute("role", "menuitem");
					return item;
				}),
			);
			showMenu(menu, trigger);
		}

		/** 伙伴行：头像、名字、简介与权限、模型、笔记、对话数，行尾是「对话」「新对话」与「⋯」。 */
		function row(partner) {
			const item = element("div", "partner-row");
			item.dataset.partner = partner.id;
			const copy = element("div", "partner-copy");
			copy.append(element("strong", "", partner.name));
			if (partner.intro) copy.append(element("span", "partner-intro", partner.intro));
			copy.append(element("span", "partner-caption", caption(partner)));
			const chat = button(partner.chats.latest ? "对话" : "开始对话", () => void openChat(partner.id, false), "secondary");
			chat.setAttribute("aria-label", `和 ${partner.name} 对话`);
			const fresh = button("新对话", () => void openChat(partner.id, true), "quiet");
			fresh.setAttribute("aria-label", `和 ${partner.name} 开新对话`);
			fresh.hidden = !partner.chats.latest;
			const more = button("", () => openMenu(partner, more), "quiet icon-button partner-more");
			more.setAttribute("aria-label", `更多伙伴操作 ${partner.name}`);
			more.setAttribute("aria-haspopup", "menu");
			more.append(icon("more"));
			const actions = element("div", "automation-actions");
			actions.append(chat, fresh, more);
			item.append(avatarNode(partner), copy, actions);
			return item;
		}

		function paintList() {
			if (page.unavailable) feedback(status, page.unavailable, "error");
			if (!page.partners.length) {
				const empty = element("div", "management-empty");
				const mark = element("span", "management-empty-mark");
				mark.append(icon("people"));
				empty.append(
					mark,
					element("h3", "", "还没有伙伴"),
					element("p", "", "伙伴有自己的名字、人设和笔记，可以单独和它在工作区里干活。从模板开始："),
					templateNodes(),
				);
				list.replaceChildren(empty);
				return;
			}
			const rows = element("div", "management-surface partner-rows");
			rows.append(...page.partners.map(row));
			list.replaceChildren(rows);
		}

		async function render() {
			const stamp = ++revision;
			try {
				const next = await host.listPartners();
				if (stamp !== revision || pane.hidden) return;
				page = next;
				if (!list.hidden) paintList();
			} catch (error) {
				if (stamp === revision) feedback(status, errorMessage(error), "error");
			}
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
				"quiet danger-item",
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

		for (const color of colors) {
			const swatch = button(
				"",
				() => {
					avatar.color = color;
					paintAvatar();
				},
				"quiet partner-swatch",
			);
			swatch.dataset.color = color;
			swatch.style.setProperty("--partner-color", color);
			// 颜色画在内层圆点上，按钮自身的悬停与聚焦底色不会盖住它（与外观页色块相同）。
			swatch.append(element("i"));
			swatch.setAttribute("role", "radio");
			swatch.setAttribute("aria-label", `颜色 ${color}`);
			by("partner-colors").append(swatch);
		}
		emoji.addEventListener("input", () => {
			avatar.emoji = emoji.value.trim();
			if (!avatar.png && !avatar.image) paintAvatar();
		});
		by("partner-image").onclick = async () => {
			feedback(formStatus, "");
			try {
				const picked = await host.pickPartnerAvatar();
				if (!picked) return;
				avatar = { emoji: avatar.emoji, color: avatar.color, png: picked.png };
				paintAvatar();
			} catch (error) {
				feedback(formStatus, errorMessage(error), "error");
			}
		};
		by("partner-image-clear").onclick = () => {
			avatar = { emoji: emoji.value.trim() || "🙂", color: avatar.color };
			paintAvatar();
			emoji.focus();
		};
		persona.addEventListener("input", syncCount);
		writeMode.addEventListener("change", syncCount);
		by("partner-notes-clear").onclick = async () => {
			if (!editing || !(await confirm(`清空「${editing.name}」的笔记？`, "清空后不能恢复。", "清空", true))) return;
			await changeNotes(() => host.clearPartnerNotes(editing.id), "已清空笔记。");
		};
		menu.addEventListener("keydown", (event) => {
			if (event.key !== "Escape") return menuNavigation(event);
			event.preventDefault();
			menu.hidePopover();
			menuTrigger?.focus();
		});
		by("partner-new").onclick = () => showForm();
		by("partner-templates").onclick = showLibrary;
		by("partner-cancel").onclick = () => void management.back(backToList);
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
					...(template && { template }),
					avatar: avatar.png
						? { png: avatar.png, color: avatar.color }
						: avatar.image
							? { keep: true }
							: { emoji: avatar.emoji, color: avatar.color },
				});
				snapshot = fields();
				showList();
				await render();
				feedback(status, `已保存「${saved.name}」。`);
				list.querySelector(`[data-partner="${saved.id}"] .partner-more`)?.focus();
			} catch (error) {
				feedback(formStatus, errorMessage(error), "error");
			} finally {
				submit.disabled = false;
			}
		});
		pane.addEventListener("keydown", (event) => {
			if (event.key !== "Escape" || event.isComposing || !list.hidden || document.querySelector(":popover-open")) return;
			event.preventDefault();
			// Esc 与面包屑相同：有未保存的修改先确认。
			void management.back(backToList);
		});
		management.guard("partners", () => !form.hidden && fields() !== snapshot);
		pane.addEventListener("managemententer", () => {
			showList();
			feedback(status, "");
			void render();
		});

		return {
			changed() {
				if (pane.hidden) return;
				void render();
				if (!form.hidden && editing) void renderNotes();
			},
		};
	}

	window.createPartnerSettings = createPartnerSettings;
})();
