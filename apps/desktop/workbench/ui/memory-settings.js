(() => {
	/**
	 * 设置中的「记忆」页：开关与自动归纳、整理摘要用的模型与累计、整理以前的会话、个人资料、偏好（全局与各工作区）和会话摘要。
	 * 存储与校验都在 Main，这里只展示并提交修改；每次修改后用 Main 返回的最新数据重绘。
	 * @param host 工作台受限接口
	 * @param actions 确认对话框
	 * @returns 记忆变化时的刷新入口
	 */
	function createMemorySettings(host, { confirm }) {
		const { element, button, customized, feedback, toggle } = window.flowerUI;
		const management = window.flowerManagement;
		const by = (id) => document.getElementById(id);
		const pane = by("memory-settings");
		const status = by("memory-status");
		const form = by("memory-form");
		const profileForm = by("memory-profile");
		const errorMessage = (error) =>
			String(error?.message ?? error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
		const enabled = toggle("使用记忆", true);
		by("memory-toggle-slot").append(enabled);
		const autoLearn = toggle("自动归纳偏好", true);
		by("memory-auto-slot").append(autoLearn);
		/** 原生 select 换成主题下拉；行标签指向新的触发按钮。@param {HTMLSelectElement} field 原生 select @param {string} label 无障碍名称 @returns {() => void} 重绘 */
		const mirror = (field, label) => {
			const redraw = window.flowerSelect.mirror(field, label);
			const row = document.querySelector(`label[for="${field.id}"]`);
			if (row) row.htmlFor = `${field.id}-choice`;
			return redraw;
		};
		const redrawModel = mirror(by("memory-model"), "整理摘要用的模型");
		const redrawScope = mirror(by("memory-scope"), "范围");
		let page;
		// 正在编辑的偏好，新增时为 undefined。
		let editing;
		// 打开表单与读入资料时的内容；与当前不同且未保存时，离开前先确认。
		let formSnapshot = "";
		let profileSnapshot = "";
		const modelValue = (ref) => (ref ? JSON.stringify([ref.serviceId, ref.modelId]) : "");
		const formFields = () => JSON.stringify([by("memory-scope").value, by("memory-text").value]);
		const profileFields = () =>
			JSON.stringify([by("memory-name").value, by("memory-role").value, by("memory-about").value]);
		const day = (at) => (at ? new Date(at).toLocaleDateString() : "");
		const chars = (text) => [...text].length;
		// 读入字数不到 1 万时按字写，否则按万字写。
		const size = (count) => (count < 10_000 ? `${count.toLocaleString()} 字` : `${(count / 10_000).toFixed(1)} 万字`);

		/** 整理模型下拉：跟随当前模型，再按服务商列出模型；所选模型已删除时仍列出并标明。@param {object[]} services 服务商 */
		function fillModels(services) {
			const field = by("memory-model");
			const options = [new Option("跟随当前模型", "")];
			for (const service of services)
				for (const { id } of service.models ?? [])
					options.push(new Option(`${service.name} · ${id}`, modelValue({ serviceId: service.id, modelId: id })));
			const value = modelValue(page.model);
			if (value && !options.some((option) => option.value === value))
				options.push(new Option(`${page.model.modelId}（已不存在，改用当前模型）`, value));
			field.replaceChildren(...options);
			field.value = value;
			redrawModel();
		}

		/**
		 * 偏好行：编号、内容，悬停或聚焦时出现「编辑」「删除」。自动归纳的另标「自动归纳」，内容下写引文与来源会话，
		 * 多一个「转为手动」；编辑或转为手动后变成手动偏好。
		 */
		function entryRow(scope, workspaceId, item) {
			const row = element("li");
			row.dataset.entry = item.entry;
			const text = element("span", "memory-text", item.text);
			if (item.auto) {
				row.dataset.auto = "";
				text.append(element("span", "memory-auto", "自动归纳"));
				const from = item.auto.title ? `来自「${item.auto.title}」` : "来自已删除的会话";
				text.append(element("span", "memory-source", `「${item.auto.quote}」· ${from}`));
			}
			row.append(element("span", "directory-caption", item.entry), text);
			const actions = element("span", "memory-row-actions row-reveal");
			const edit = button("编辑", () =>
				openForm({ scope, workspaceId, entry: item.entry, text: item.text, auto: Boolean(item.auto) }),
			);
			edit.setAttribute("aria-label", `编辑偏好 ${item.entry}`);
			actions.append(edit);
			if (item.auto) {
				const keep = button("转为手动", () =>
					change(
						() => host.keepMemoryPreference({ workspaceId, entry: item.entry }),
						"已转为手动记的偏好，开始占本工作区偏好字数。",
					),
				);
				keep.setAttribute("aria-label", `把偏好 ${item.entry} 转为手动`);
				actions.append(keep);
			}
			const remove = button(
				"删除",
				async () => {
					const detail = item.auto
						? `「${item.text}」之后不再带入，同样的话也不会再归纳回来。`
						: `「${item.text}」之后不再带入。`;
					if (!(await confirm("删除这条偏好？", detail, "删除", true))) return;
					await change(() => host.deleteMemoryPreference({ scope, workspaceId, entry: item.entry }), "已删除偏好。");
				},
				"quiet danger",
			);
			remove.setAttribute("aria-label", `删除偏好 ${item.entry}`);
			actions.append(remove);
			row.append(actions);
			return row;
		}

		/** 摘要行：会话标题与整理日期，展开看正文，悬停或聚焦时出现「删除」。 */
		function summaryRow(workspaceId, summary) {
			const row = element("li");
			row.dataset.session = summary.session;
			const details = element("details", "memory-summary");
			const head = element("summary");
			head.append(
				element("span", "memory-text", summary.title || "未命名会话"),
				element("span", "memory-date", day(summary.updatedAt)),
			);
			details.append(head, element("p", "memory-summary-body", summary.content));
			const remove = button(
				"删除",
				async () => {
					if (!(await confirm("删除这条摘要？", "这个会话有新消息之前不会重新整理。", "删除", true))) return;
					await change(() => host.deleteMemorySummary(workspaceId, summary.session), "已删除摘要。");
				},
				"quiet danger row-reveal",
			);
			remove.setAttribute("aria-label", `删除摘要：${summary.title || "未命名会话"}`);
			row.append(details, remove);
			return row;
		}

		/** 一组偏好或摘要：小标题加列表；没有条目时只写一句说明。 */
		function list(title, rows, empty) {
			const fragment = document.createDocumentFragment();
			fragment.append(element("h4", "permission-decision", title));
			if (rows.length) {
				const node = element("ul", "memory-list management-surface");
				node.dataset.part = "settings-panel";
				node.append(...rows);
				fragment.append(node);
			} else fragment.append(element("p", "memory-note", empty));
			return fragment;
		}

		function renderGroups() {
			const target = by("memory-groups");
			// 偏好字数只算手动记的，自动归纳另按条数计。
			const used = (entries) => entries.filter(({ auto }) => !auto).reduce((sum, { text }) => sum + chars(text), 0);
			const learned = (entries) => {
				const count = entries.filter(({ auto }) => auto).length;
				return count ? ` · 自动归纳 ${count}/5 条` : "";
			};
			const global = element("section", "memory-group");
			const globalHead = element("div", "settings-group-head");
			globalHead.append(element("h3", "", "全局（所有工作区）"));
			global.append(
				globalHead,
				list(
					`偏好 · 已用 ${used(page.global)}/${page.limits.scope} 字`,
					page.global.map((item) => entryRow("global", undefined, item)),
					"还没有全局偏好。",
				),
			);
			const groups = [global];
			// 当前工作区总是列出；其余工作区有偏好或摘要时才列出，已移除的工作区排在后面。
			for (const group of page.workspaces) {
				if (!group.current && !group.entries.length && !group.summaries.length) continue;
				const node = element("section", "memory-group");
				node.dataset.workspace = group.workspaceId;
				const head = element("div", "settings-group-head");
				head.append(
					element("h3", "", `${group.removed ? "已移除的工作区" : group.name}${group.current ? "（当前）" : ""}`),
				);
				if (group.entries.length || group.summaries.length) {
					const clear = button(
						"清空本工作区记忆",
						async () => {
							const accepted = await confirm(
								`清空「${group.removed ? "已移除的工作区" : group.name}」的记忆？`,
								"删除这个工作区的偏好与会话摘要，之前的对话也不再整理。",
								"清空",
								true,
							);
							if (accepted)
								await change(() => host.clearMemory({ workspaceId: group.workspaceId }), "已清空这个工作区的记忆。");
						},
						"quiet danger",
					);
					head.append(clear);
				}
				node.append(
					head,
					list(
						`偏好 · 已用 ${used(group.entries)}/${page.limits.scope} 字${learned(group.entries)}`,
						group.entries.map((item) => entryRow("workspace", group.workspaceId, item)),
						"还没有这个工作区的偏好。",
					),
					list(
						`会话摘要 ${group.summaries.length}`,
						group.summaries.map((summary) => summaryRow(group.workspaceId, summary)),
						"还没有摘要。会话空闲 5 分钟后整理，之前的会话不整理。",
					),
				);
				groups.push(node);
			}
			target.replaceChildren(...groups);
		}

		/**
		 * 用 Main 返回的数据重绘整页。资料有未保存的修改时保留输入。
		 * @param {object} next 记忆页数据
		 * @param {object[]} services 模型服务商
		 */
		function render(next, services) {
			page = next;
			enabled.setAttribute("aria-checked", String(page.enabled));
			fillModels(services);
			by("memory-stats").textContent =
				`后台整理 ${page.stats.calls} 次（摘要、归纳偏好与伙伴笔记），共约 ${page.stats.tokens.toLocaleString()} tokens（也计入「用量」里所用模型的那一行）。` +
				(page.modelMissing ? "所选模型已不存在，正在用当前模型整理。" : "");
			if (profileFields() === profileSnapshot) {
				by("memory-name").value = page.profile.name;
				by("memory-role").value = page.profile.role;
				by("memory-about").value = page.profile.about;
				profileSnapshot = profileFields();
			}
			autoLearn.setAttribute("aria-checked", String(page.autoLearn));
			// 默认：使用记忆、自动归纳都开，摘要跟随当前模型。
			customized(by("memory-use-title"), !page.enabled, () =>
				change(() => host.setMemoryEnabled(true), "已恢复默认，记忆已开启。"),
			);
			customized(by("memory-auto-label"), !page.autoLearn, () =>
				change(() => host.setMemoryAutoLearn(true), "已恢复默认，之后整理摘要时会顺带归纳偏好。"),
			);
			customized(by("memory-model").parentElement, Boolean(page.model), () =>
				change(() => host.setMemoryModel(null), "已恢复默认，摘要跟随当前模型整理。"),
			);
			renderBackfill();
			renderGroups();
			if (page.unavailable) feedback(status, page.unavailable, "error");
		}

		/** 「以前的会话」：待整理的数量与预计读入字数，整理中显示进度与「停止」。 */
		function renderBackfill() {
			const { pending, chars: total, running, done, total: count } = page.backfill;
			const action = by("memory-backfill");
			const note = by("memory-backfill-note");
			action.hidden = !page.enabled || (!running && !pending);
			action.textContent = running ? "停止" : "整理以前的会话";
			if (!page.enabled) note.textContent = "打开记忆后才能整理。";
			else if (running) note.textContent = `正在整理：${done} / ${count}。整理期间照常使用，一次一个会话。`;
			else if (pending)
				note.textContent = `有 ${pending} 个会话是在记忆开启前或关闭期间结束的，还没有摘要。整理一次约读入 ${size(total)}，用上面选的模型，不会从中归纳偏好。`;
			else note.textContent = "以前的会话都已整理。";
		}

		async function load() {
			try {
				const [next, state] = await Promise.all([host.memoryState(), host.state()]);
				render(next, state.modelServices ?? []);
			} catch (error) {
				feedback(status, errorMessage(error), "error");
			}
		}

		/**
		 * 提交一次修改并用返回的数据重绘；失败时显示原因，控件回到实际生效的值。
		 * @param {() => Promise<object>} action 修改
		 * @param {string} done 成功提示
		 * @param {HTMLElement} [line] 状态行
		 * @returns {Promise<boolean>} 是否成功
		 */
		async function change(action, done, line = status) {
			try {
				const next = await action();
				render(next, (await host.state()).modelServices ?? []);
				feedback(line, done);
				return true;
			} catch (error) {
				feedback(line, errorMessage(error), "error");
				await load();
				return false;
			}
		}

		/** 打开偏好表单：编辑时范围固定，新增时缺省选当前工作区；编辑自动归纳时说明保存后转为手动。@param {object} [entry] 正在编辑的偏好 */
		function openForm(entry) {
			editing = entry;
			const scope = by("memory-scope");
			const options = [new Option("全局（所有工作区）", "global")];
			for (const group of page.workspaces)
				if (!group.removed || entry?.workspaceId === group.workspaceId)
					options.push(new Option(group.removed ? "已移除的工作区" : group.name, group.workspaceId));
			scope.replaceChildren(...options);
			scope.value = entry
				? entry.scope === "global"
					? "global"
					: entry.workspaceId
				: (page.workspaces.find(({ current }) => current)?.workspaceId ?? "global");
			scope.disabled = Boolean(entry);
			redrawScope();
			by("memory-text").value = entry?.text ?? "";
			feedback(by("memory-form-status"), entry?.auto ? "保存后转为手动记的偏好，开始占本工作区偏好字数。" : "");
			form.hidden = false;
			formSnapshot = formFields();
			by("memory-text").focus();
		}

		enabled.addEventListener("change", () => {
			const on = enabled.getAttribute("aria-checked") === "true";
			void change(
				() => host.setMemoryEnabled(on),
				on ? "已保存，记忆已开启。" : "已保存，记忆已关闭，不再带入，也不再整理摘要。",
			);
		});
		autoLearn.addEventListener("change", () => {
			const on = autoLearn.getAttribute("aria-checked") === "true";
			void change(
				() => host.setMemoryAutoLearn(on),
				on ? "已保存，之后整理摘要时会顺带归纳偏好。" : "已保存，不再自动归纳；已归纳的保留并照常带入。",
			);
		});
		by("memory-backfill").onclick = () =>
			page.backfill.running
				? change(() => host.stopMemoryBackfill(), "已停止，正在整理的这个做完为止。")
				: change(() => host.startMemoryBackfill(), "开始整理以前的会话。");
		by("memory-model").addEventListener("change", () => {
			const value = by("memory-model").value;
			const [serviceId, modelId] = value ? JSON.parse(value) : [];
			void change(() => host.setMemoryModel(value ? { serviceId, modelId } : null), "已保存，之后的摘要用这个模型整理。");
		});
		profileForm.addEventListener("submit", async (event) => {
			event.preventDefault();
			const profile = { name: by("memory-name").value, role: by("memory-role").value, about: by("memory-about").value };
			// 保存成功后以 Main 规范化的内容为准。
			profileSnapshot = profileFields();
			if (
				!(await change(
					() => host.saveMemoryProfile(profile),
					"已保存个人资料，从下一轮起带入。",
					by("memory-profile-status"),
				))
			)
				profileSnapshot = "";
		});
		by("memory-add").onclick = () => openForm();
		// 「取消」是明确放弃：收起表单后不再算未保存。
		by("memory-form-cancel").onclick = () => {
			form.hidden = true;
			by("memory-add").focus();
		};
		form.addEventListener("submit", async (event) => {
			event.preventDefault();
			const scope = by("memory-scope").value;
			const input = {
				scope: scope === "global" ? "global" : "workspace",
				...(scope !== "global" && { workspaceId: scope }),
				...(editing && { entry: editing.entry }),
				text: by("memory-text").value,
			};
			const saved = await change(
				() => host.saveMemoryPreference(input),
				editing ? "已保存偏好。" : "已添加偏好，从下一轮起带入。",
				by("memory-form-status"),
			);
			if (!saved) return;
			form.hidden = true;
			feedback(status, editing ? "已保存偏好。" : "已添加偏好，从下一轮起带入。");
			by("memory-add").focus();
		});
		by("memory-clear-all").onclick = async () => {
			const accepted = await confirm(
				"清空全部记忆？",
				"删除个人资料、全部偏好、会话摘要、伙伴的笔记及其版本历史，之前的对话也不再整理。",
				"全部清空",
				true,
			);
			if (accepted) await change(() => host.clearMemory({ all: true }), "已清空全部记忆。");
		};
		management.guard(
			"memory",
			() => profileFields() !== profileSnapshot || (!form.hidden && formFields() !== formSnapshot),
		);
		pane.addEventListener("managemententer", () => {
			form.hidden = true;
			feedback(status, "");
			feedback(by("memory-profile-status"), "");
			// 进入时以已保存的资料为准。
			profileSnapshot = profileFields();
			void load().then(() => {
				by("memory-name").value = page?.profile.name ?? "";
				by("memory-role").value = page?.profile.role ?? "";
				by("memory-about").value = page?.profile.about ?? "";
				profileSnapshot = profileFields();
			});
		});

		return {
			/** Main 推送记忆变化（如对话里「记住」、后台整理出新摘要）时，记忆页正打开就重读。 */
			changed() {
				if (!pane.hidden) void load();
			},
		};
	}

	window.createMemorySettings = createMemorySettings;
})();
