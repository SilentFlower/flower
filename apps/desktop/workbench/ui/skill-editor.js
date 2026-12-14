(() => {
	/**
	 * 技能页的新建与编辑表单，以及从 Claude Code 同步的预览对话框。
	 * 视图切换、面包屑与返回位置由技能页负责，这里只管字段、校验提示与保存。
	 * @param host 工作台受限接口
	 * @param {object} actions 技能页回调
	 * @param {() => object | undefined} actions.selected 当前会话或草稿，没有时为 undefined
	 * @param {(saved?: object) => void} actions.done 表单保存（带结果）或放弃后返回
	 * @param {(message: string) => Promise<void>} actions.synced 同步完成后刷新列表并显示结果
	 * @returns {{edit(skill?: object): void, dirty(): boolean, sync(): Promise<void>}} 表单与同步入口
	 */
	function createSkillEditor(host, { selected, done, synced }) {
		const { element, feedback } = window.flowerUI;
		const by = (id) => document.getElementById(id);
		const form = by("skill-form");
		const name = by("skill-name");
		const description = by("skill-description");
		const body = by("skill-body");
		const status = by("skill-form-status");
		const dialog = by("skill-sync-dialog");
		const syncList = by("skill-sync-list");
		const syncStatus = by("skill-sync-status");
		const apply = by("skill-sync-apply");
		const errorMessage = (error) =>
			String(error?.message ?? error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
		// 正在编辑的技能，新建时为 undefined。
		let editing;
		// 打开表单时的字段，与当前不同且未保存时离开前先确认。
		let snapshot = "";
		let previewRevision = 0;

		const scope = () => form.querySelector('input[name="skill-scope"]:checked')?.value ?? "personal";
		const fields = () => JSON.stringify([name.value, description.value, body.value, scope()]);

		function syncScope() {
			by("skill-scope-desc").textContent =
				scope() === "workspace"
					? "写入当前工作区的 .claude/skills 文件夹，只在这个工作区可用。"
					: "个人技能在所有工作区可用。";
		}

		/**
		 * 填写表单：编辑时带出原名称、说明与正文，新建时为空并默认存为个人技能。
		 * @param {object} [skill] 技能详情
		 * @returns {void}
		 */
		function edit(skill) {
			editing = skill;
			form.reset();
			name.value = skill?.name ?? "";
			description.value = skill?.description ?? "";
			body.value = skill?.body ?? "";
			// 范围只在新建时选择；没有工作区时只能存为个人技能。
			by("skill-scope-row").hidden = Boolean(skill);
			const workspace = form.querySelector('input[name="skill-scope"][value="workspace"]');
			workspace.disabled = !selected();
			workspace.closest("label").title = selected() ? "" : "先选择工作区";
			syncScope();
			feedback(status, "");
			form.hidden = false;
			snapshot = fields();
			name.focus();
		}

		form.addEventListener("change", (event) => {
			if (event.target.name === "skill-scope") syncScope();
		});
		by("skill-cancel").onclick = () => void window.flowerManagement.back(() => done());
		form.addEventListener("submit", async (event) => {
			event.preventDefault();
			const submit = form.querySelector("[type=submit]");
			if (submit.disabled) return;
			submit.disabled = true;
			feedback(status, "");
			const input = { name: name.value, description: description.value, body: body.value };
			try {
				const saved = editing
					? await host.updateSkill(selected()?.id, editing.ref, input)
					: await host.createSkill(selected()?.id, scope(), input);
				snapshot = fields();
				done(saved);
			} catch (error) {
				feedback(status, errorMessage(error), "error");
			} finally {
				submit.disabled = false;
			}
		});

		const statusText = {
			new: "",
			synced: "已同步，勾选后覆盖",
			conflict: "已有同名个人技能",
			invalid: "无法导入",
		};

		/** 预览行：子代理另标「子代理」，同名冲突写成个人子代理。@param {object} item 预览行 @returns {HTMLElement} 行 */
		function syncRow(item) {
			const row = element("label", "skill-sync-row");
			const box = element("input");
			box.type = "checkbox";
			box.value = item.key;
			box.disabled = item.status === "conflict" || item.status === "invalid";
			const copy = element("span", "skill-sync-copy");
			copy.append(element("strong", "", item.name), element("span", "", item.error ?? item.description));
			row.append(box, copy);
			const agent = item.kind === "agent";
			if (agent) row.append(element("span", "management-badge package-type", "子代理"));
			const note = agent && item.status === "conflict" ? "已有同名个人子代理" : statusText[item.status];
			if (note) row.append(element("span", `management-badge skill-sync-state-${item.status}`, note));
			return row;
		}

		function countChecked() {
			const count = syncList.querySelectorAll("input:checked").length;
			apply.disabled = !count;
			apply.textContent = count ? `同步 ${count} 项` : "同步";
		}

		/** 打开同步预览：按来源分组列出 Claude Code 里的技能与子代理。@returns {Promise<void>} */
		async function sync() {
			const stamp = ++previewRevision;
			syncList.replaceChildren(element("p", "skill-sync-empty", "正在查找 Claude Code 里的技能与子代理…"));
			feedback(syncStatus, "");
			countChecked();
			dialog.showModal();
			let items;
			try {
				items = await host.claudeSkillPreview();
			} catch (error) {
				if (stamp === previewRevision) feedback(syncStatus, errorMessage(error), "error");
				return;
			}
			if (stamp !== previewRevision || !dialog.open) return;
			if (!items.some(({ key }) => key)) {
				syncList.replaceChildren(
					element(
						"p",
						"skill-sync-empty",
						"没有找到 Claude Code 的技能或子代理。技能在 ~/.claude/skills，子代理在 ~/.claude/agents，或在已安装插件的 skills、agents 文件夹里。",
					),
				);
			} else {
				const groups = new Map();
				for (const item of items) groups.set(item.source, [...(groups.get(item.source) ?? []), item]);
				syncList.replaceChildren(
					...[...groups].map(([source, entries]) => {
						const group = element("section", "skill-sync-group");
						group.append(element("h3", "", source));
						for (const item of entries)
							group.append(item.key ? syncRow(item) : element("p", "skill-sync-unavailable", item.error));
						return group;
					}),
				);
			}
			countChecked();
		}

		syncList.addEventListener("change", countChecked);
		dialog.addEventListener("close", () => previewRevision++);
		apply.onclick = async () => {
			const keys = [...syncList.querySelectorAll("input:checked")].map(({ value }) => value);
			if (!keys.length || apply.disabled) return;
			apply.disabled = true;
			feedback(syncStatus, "正在同步…");
			try {
				const { added, updated, errors } = await host.importClaudeSkills(keys);
				const parts = [];
				if (added.length) parts.push(`已同步 ${added.length} 项`);
				if (updated.length) parts.push(`覆盖 ${updated.length} 项`);
				if (errors.length) {
					// 有失败时留在对话框里逐条列出，成功的部分已经生效。
					feedback(syncStatus, [...parts, ...errors].join("；"), "error");
					await synced("");
					countChecked();
					return;
				}
				dialog.close();
				await synced(`${parts.join("，")}。`);
			} catch (error) {
				feedback(syncStatus, errorMessage(error), "error");
				countChecked();
			}
		};

		return { edit, dirty: () => !form.hidden && fields() !== snapshot, sync };
	}

	window.createSkillEditor = createSkillEditor;
})();
