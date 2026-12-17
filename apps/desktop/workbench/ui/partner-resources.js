(() => {
	const typeLabels = { markdown: "Markdown", text: "文本", table: "表格", pdf: "PDF", docx: "Word", xlsx: "Excel" };

	/** 字数的写法，与伙伴工具说明一致：一万以上写「万字」。@param {number} chars 字数 @returns {string} 文字 */
	function charText(chars) {
		return chars >= 10_000 ? `${(chars / 10_000).toFixed(1).replace(/\.0$/, "")} 万字` : `${chars} 字`;
	}

	/**
	 * 伙伴页的「技能」「参考资料」与「自动化」三节：编辑已有伙伴时显示在笔记下面，新建伙伴时隐藏。
	 * 专属技能只在这里管理（技能与扩展页不列）；新建与编辑在本节内展开表单，未保存时离开伙伴页先确认。
	 * 「自动化」只列由它执行的计划，编辑与新建都到自动化页。
	 * @param host 工作台受限接口
	 * @param {object} actions 页面回调
	 * @param {(title: string, detail: string, verb: string, danger?: boolean) => Promise<boolean>} actions.confirm 确认对话框
	 * @param {(target: {plan?: string, partner?: {id: string, writeMode: string}}, trigger: HTMLElement) => Promise<void>} actions.openPlan 打开自动化页的计划表单
	 * @returns {{show(partner: {id: string, name: string, writeMode: string}): void, hide(): void}} show：显示并读取这位伙伴的三节；hide：收起并放弃未保存的技能表单
	 */
	function createPartnerResources(host, { confirm, openPlan }) {
		const { element, button, feedback } = window.flowerUI;
		const by = (id) => document.getElementById(id);
		const skillSection = by("partner-skills");
		const knowledgeSection = by("partner-knowledge");
		const automationSection = by("partner-automations");
		const skillForm = by("partner-skill-form");
		const skillName = by("partner-skill-name");
		const skillDescription = by("partner-skill-description");
		const skillBody = by("partner-skill-body");
		const skillsStatus = by("partner-skills-status");
		const skillFormStatus = by("partner-skill-form-status");
		const knowledgeStatus = by("partner-knowledge-status");
		const automationsStatus = by("partner-automations-status");
		const addButton = by("partner-knowledge-add");
		const errorMessage = (error) =>
			String(error?.message ?? error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
		// 当前显示的伙伴；正在编辑的技能（新建时为 null，表单收起时为 undefined）与打开表单时的字段。
		let partner;
		let editingSkill;
		let skillSnapshot = "";
		const skillFields = () => JSON.stringify([skillName.value, skillDescription.value, skillBody.value]);

		function closeSkillForm() {
			editingSkill = undefined;
			skillForm.hidden = true;
			skillForm.reset();
			skillSnapshot = skillFields();
			feedback(skillFormStatus, "");
		}

		/** @param {object | null} skill 技能详情，新建时为 null */
		function openSkillForm(skill) {
			editingSkill = skill;
			skillForm.reset();
			skillName.value = skill?.name ?? "";
			skillDescription.value = skill?.description ?? "";
			skillBody.value = skill?.body ?? "";
			by("partner-skill-form-title").textContent = skill ? `编辑「${skill.name}」` : "新建技能";
			feedback(skillFormStatus, "");
			skillForm.hidden = false;
			skillSnapshot = skillFields();
			skillName.focus();
		}

		/** 技能行：名称与说明，停用或读不出时标明；编辑、启停、打开文件夹与删除在悬停或聚焦时出现。 */
		function skillRow(skill) {
			const item = element("div", "partner-note partner-resource-row");
			const copy = element("span", "partner-resource-copy");
			const title = element("strong", "", skill.name);
			if (!skill.enabled) title.append(" ", element("span", "management-badge", "已停用"));
			copy.append(title, element("span", "partner-resource-detail", skill.error ?? skill.description));
			const edit = button("编辑", () => void editSkill(skill));
			edit.setAttribute("aria-label", `编辑技能 ${skill.name}`);
			const toggle = button(skill.enabled ? "停用" : "启用", () =>
				changeSkills(
					() => host.enablePartnerSkill(partner.id, skill.ref, !skill.enabled),
					skill.enabled ? `已停用「${skill.name}」。` : `已启用「${skill.name}」。`,
				),
			);
			toggle.setAttribute("aria-label", `${skill.enabled ? "停用" : "启用"}技能 ${skill.name}`);
			const folder = button("打开文件夹", () =>
				host
					.openPartnerSkillFolder(partner.id, skill.ref)
					.catch((error) => feedback(skillsStatus, errorMessage(error), "error")),
			);
			folder.setAttribute("aria-label", `打开技能 ${skill.name} 的文件夹`);
			const remove = button("删除", () => void removeSkill(skill), "quiet danger-item");
			remove.setAttribute("aria-label", `删除技能 ${skill.name}`);
			const actions = element("div", "partner-note-actions");
			actions.append(edit, toggle, folder, remove);
			item.append(copy, actions);
			return item;
		}

		async function editSkill(skill) {
			feedback(skillsStatus, "");
			try {
				openSkillForm(await host.partnerSkillDetail(partner.id, skill.ref));
			} catch (error) {
				feedback(skillsStatus, errorMessage(error), "error");
			}
		}

		async function removeSkill(skill) {
			if (!(await confirm(`删除技能「${skill.name}」？`, "技能文件会一起删除。", "删除", true))) return;
			await changeSkills(() => host.removePartnerSkill(partner.id, skill.ref), `已删除「${skill.name}」。`);
		}

		async function renderSkills() {
			const id = partner?.id;
			if (!id) return;
			try {
				const data = await host.partnerSkills(id);
				if (partner?.id !== id) return;
				by("partner-skills-meta").textContent = data.unavailable ? "" : `${data.skills.length} 个`;
				by("partner-skill-new").hidden = by("partner-skill-import").hidden = Boolean(data.unavailable);
				const rows = by("partner-skills-list");
				if (data.unavailable) rows.replaceChildren(element("p", "partner-notes-empty", data.unavailable));
				else if (!data.skills.length) rows.replaceChildren(element("p", "partner-notes-empty", "还没有专属技能。"));
				else rows.replaceChildren(...data.skills.map(skillRow));
			} catch (error) {
				feedback(skillsStatus, errorMessage(error), "error");
			}
		}

		async function changeSkills(change, done) {
			feedback(skillsStatus, "");
			try {
				await change();
				feedback(skillsStatus, done);
			} catch (error) {
				feedback(skillsStatus, errorMessage(error), "error");
			}
			await renderSkills();
		}

		/** 参考资料行：名称、类型、字数与更新时间；「查看」在行下展开提取出的文字。 */
		function documentRow(document) {
			const item = element("div", "partner-note partner-resource-row");
			const copy = element("span", "partner-resource-copy");
			const updated = new Date(document.updatedAt).toLocaleDateString("sv-SE");
			copy.append(
				element("strong", "", document.name),
				element(
					"span",
					"partner-resource-detail",
					`${typeLabels[document.type]} · ${charText(document.chars)} · ${document.updatedAt > document.addedAt ? "更新于" : "添加于"} ${updated}`,
				),
			);
			const view = button("查看", () => void toggleText(item, document, view));
			view.setAttribute("aria-label", `查看参考资料 ${document.name} 的文字`);
			view.setAttribute("aria-expanded", "false");
			const refresh = button("重新读取", () => void refreshDocument(document, refresh));
			refresh.setAttribute("aria-label", `重新读取参考资料 ${document.name}`);
			const remove = button("删除", () => void removeDocument(document), "quiet danger-item");
			remove.setAttribute("aria-label", `删除参考资料 ${document.name}`);
			const actions = element("div", "partner-note-actions");
			actions.append(view, refresh, remove);
			item.append(copy, actions);
			return item;
		}

		async function toggleText(item, document, view) {
			const shown = item.querySelector(".partner-knowledge-text");
			if (shown) {
				shown.remove();
				item.querySelector(".partner-knowledge-clip")?.remove();
				view.textContent = "查看";
				view.setAttribute("aria-expanded", "false");
				return;
			}
			try {
				const data = await host.partnerKnowledgeText(partner.id, document.id);
				const text = element("pre", "partner-knowledge-text", data.text);
				text.tabIndex = 0;
				text.setAttribute("aria-label", `${document.name} 的文字`);
				window.flowerUI.softScroll(text);
				item.append(text);
				if (data.truncated)
					item.append(element("p", "skill-hint partner-knowledge-clip", `只显示前 2 万字，共 ${charText(data.chars)}。`));
				view.textContent = "收起";
				view.setAttribute("aria-expanded", "true");
			} catch (error) {
				feedback(knowledgeStatus, errorMessage(error), "error");
			}
		}

		async function refreshDocument(document, trigger) {
			trigger.disabled = true;
			feedback(knowledgeStatus, `正在重新读取「${document.name}」…`);
			try {
				await host.refreshPartnerKnowledge(partner.id, document.id);
				feedback(knowledgeStatus, `已重新读取「${document.name}」。`);
			} catch (error) {
				feedback(knowledgeStatus, `重新读取「${document.name}」失败：${errorMessage(error)}`, "error");
			} finally {
				trigger.disabled = false;
			}
			await renderKnowledge();
		}

		async function removeDocument(document) {
			if (!(await confirm(`删除参考资料「${document.name}」？`, "原文件不受影响。", "删除", true))) return;
			feedback(knowledgeStatus, "");
			try {
				await host.removePartnerKnowledge(partner.id, document.id);
				feedback(knowledgeStatus, `已删除「${document.name}」。`);
			} catch (error) {
				feedback(knowledgeStatus, errorMessage(error), "error");
			}
			await renderKnowledge();
		}

		async function renderKnowledge() {
			const id = partner?.id;
			if (!id) return;
			try {
				const data = await host.partnerKnowledge(id);
				if (partner?.id !== id) return;
				by("partner-knowledge-meta").textContent = data.unavailable
					? ""
					: `${data.documents.length} 份 · 已用 ${charText(data.chars)} / ${charText(data.limit)}`;
				addButton.hidden = Boolean(data.unavailable);
				const rows = by("partner-knowledge-list");
				if (data.unavailable) rows.replaceChildren(element("p", "partner-notes-empty", data.unavailable));
				else if (!data.documents.length) rows.replaceChildren(element("p", "partner-notes-empty", "还没有参考资料。"));
				else rows.replaceChildren(...data.documents.map(documentRow));
			} catch (error) {
				feedback(knowledgeStatus, errorMessage(error), "error");
			}
		}

		/**
		 * 由它执行的计划：名称、频率与下次执行时间或「已暂停」；「编辑」打开自动化页的这个计划。
		 * @param {object} plan 计划
		 * @param {number} now 当前时刻
		 * @returns {HTMLElement} 行
		 */
		function planRow(plan, now) {
			const { timingText, whenText } = window.flowerSchedule;
			const item = element("div", "partner-note partner-resource-row");
			const copy = element("span", "partner-resource-copy");
			const upcoming = plan.next ? `下次 ${whenText(plan.next, now)}` : "不会再执行";
			copy.append(
				element("strong", "", plan.title),
				element("span", "partner-resource-detail", `${timingText(plan)} · ${plan.enabled ? upcoming : "已暂停"}`),
			);
			const edit = button("编辑", () => void goToPlan({ plan: plan.id }, edit));
			edit.setAttribute("aria-label", `编辑自动化 ${plan.title}`);
			const actions = element("div", "partner-note-actions");
			actions.append(edit);
			item.append(copy, actions);
			return item;
		}

		async function goToPlan(target, trigger) {
			feedback(automationsStatus, "");
			try {
				await openPlan(target, trigger);
			} catch (error) {
				feedback(automationsStatus, errorMessage(error), "error");
			}
		}

		async function renderAutomations() {
			const id = partner?.id;
			if (!id) return;
			try {
				const data = await host.automationState();
				if (partner?.id !== id) return;
				const own = data.plans.filter((plan) => plan.partner === id);
				by("partner-automations-meta").textContent = `${own.length} 项`;
				const now = Date.now();
				by("partner-automations-list").replaceChildren(
					...(own.length
						? own.map((plan) => planRow(plan, now))
						: [element("p", "partner-notes-empty", "还没有由它执行的自动化。")]),
				);
			} catch (error) {
				feedback(automationsStatus, errorMessage(error), "error");
			}
		}

		by("partner-skill-new").onclick = () => {
			feedback(skillsStatus, "");
			openSkillForm(null);
		};
		by("partner-skill-cancel").onclick = closeSkillForm;
		skillForm.addEventListener("keydown", (event) => {
			if (event.key !== "Escape" || event.isComposing) return;
			// 只收起技能表单，不让伙伴页把 Esc 当成离开。
			event.preventDefault();
			event.stopPropagation();
			closeSkillForm();
		});
		skillForm.addEventListener("submit", async (event) => {
			event.preventDefault();
			const submit = skillForm.querySelector("[type=submit]");
			if (submit.disabled || !partner) return;
			submit.disabled = true;
			feedback(skillFormStatus, "");
			const input = { name: skillName.value, description: skillDescription.value, body: skillBody.value };
			try {
				const saved = editingSkill
					? await host.updatePartnerSkill(partner.id, editingSkill.ref, input)
					: await host.createPartnerSkill(partner.id, input);
				closeSkillForm();
				feedback(skillsStatus, `已保存「${saved.name}」。`);
				await renderSkills();
			} catch (error) {
				feedback(skillFormStatus, errorMessage(error), "error");
			} finally {
				submit.disabled = false;
			}
		});
		by("partner-skill-import").onclick = async () => {
			feedback(skillsStatus, "");
			try {
				const imported = await host.importPartnerSkill(partner.id);
				if (!imported) return;
				const skipped = imported.skipped ? `，跳过 ${imported.skipped} 项缓存、版本库或链接` : "";
				feedback(skillsStatus, `已导入「${imported.name}」${skipped}。`);
			} catch (error) {
				feedback(skillsStatus, errorMessage(error), "error");
			}
			await renderSkills();
		};
		addButton.onclick = async () => {
			if (addButton.disabled || !partner) return;
			addButton.disabled = true;
			// 选文件与提取文字在同一次调用里完成，提取大文件要几秒。
			feedback(knowledgeStatus, "正在读取所选文件…");
			try {
				const result = await host.addPartnerKnowledge(partner.id);
				if (!result) feedback(knowledgeStatus, "");
				else {
					const parts = result.added.length ? [`已添加 ${result.added.length} 份。`] : [];
					if (result.errors.length)
						parts.push(`没有添加：${result.errors.map(({ name, reason }) => `${name}（${reason}）`).join("；")}`);
					feedback(knowledgeStatus, parts.join(""), result.errors.length ? "error" : "neutral");
				}
			} catch (error) {
				feedback(knowledgeStatus, errorMessage(error), "error");
			} finally {
				addButton.disabled = false;
			}
			await renderKnowledge();
		};
		by("partner-automation-new").onclick = (event) => {
			// 新建表单里执行者是它、权限是它「新对话的权限」。
			if (partner) void goToPlan({ partner: { id: partner.id, writeMode: partner.writeMode } }, event.currentTarget);
		};
		window.flowerManagement.guard("partners", () => !skillForm.hidden && skillFields() !== skillSnapshot);

		return {
			show(next) {
				// 同一位伙伴（如保存了设置）只重读列表，展开着的技能表单保留。
				if (partner?.id !== next.id) {
					closeSkillForm();
					feedback(skillsStatus, "");
					feedback(knowledgeStatus, "");
					feedback(automationsStatus, "");
					by("partner-skills-list").replaceChildren();
					by("partner-knowledge-list").replaceChildren();
					by("partner-automations-list").replaceChildren();
				}
				partner = { id: next.id, name: next.name, writeMode: next.writeMode };
				skillSection.hidden = knowledgeSection.hidden = automationSection.hidden = false;
				void renderSkills();
				void renderKnowledge();
				void renderAutomations();
			},
			hide() {
				partner = undefined;
				closeSkillForm();
				skillSection.hidden = knowledgeSection.hidden = automationSection.hidden = true;
			},
		};
	}

	window.createPartnerResources = createPartnerResources;
})();
