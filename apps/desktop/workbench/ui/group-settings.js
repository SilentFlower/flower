(() => {
	const pickValue = "__pick__";

	/**
	 * 群设置页（管理页面板）：新建群聊或修改群名、成员、负责人与自动安排分工；编辑时可清空记录、删除群。
	 * 工作区只在新建时选（之后不能换，要换就另建群）；成员 2–6 位，按勾选的先后轮流发言；负责人在成员中选，缺省为第一位；
	 * 自动安排分工缺省为开，随「保存」提交。
	 * @param {object} host 桌面接口
	 * @param {object} actions 页面回调
	 * @param {(title: string, detail: string, verb: string, danger?: boolean) => Promise<boolean>} actions.confirm 确认对话框
	 * @param {(id: string) => Promise<void>} actions.open 打开群聊（保存后进入）
	 * @param {(trigger?: HTMLElement) => void} actions.createPartner 打开新建伙伴页（伙伴不够建群时）
	 * @returns {{sync(next: object): void, create(trigger?: HTMLElement, partner?: string): void, edit(id: string, trigger?: HTMLElement): void, clear(group: object): Promise<void>, remove(group: object): Promise<void>}}
	 *   sync：记下最新状态；create、edit：打开群设置页；clear、remove：确认后清空记录或删除群
	 */
	function createGroupSettings(host, { confirm, open, createPartner }) {
		const { button, element, feedback, toggle } = window.flowerUI;
		const management = window.flowerManagement;
		const by = (id) => document.getElementById(id);
		const pane = by("group-settings");
		const form = by("group-form");
		const name = by("group-name");
		const workspace = by("group-workspace");
		const members = by("group-members");
		const leader = by("group-leader");
		const autoDivide = toggle("自动安排分工", true);
		by("group-auto-divide-slot").append(autoDivide);
		const status = by("group-form-status");
		const errorMessage = (error) =>
			String(error?.message ?? error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
		const redrawWorkspace = window.flowerSelect.mirror(workspace, "工作区");
		const redrawLeader = window.flowerSelect.mirror(leader, "负责人");
		let state;
		let editing;
		let pending;
		let snapshot = "";
		// 勾选的先后即发言顺序；编辑时从群里原有的顺序开始。
		let order = [];

		const checked = () => order.slice();
		const dividing = () => autoDivide.getAttribute("aria-checked") === "true";
		const fields = () => JSON.stringify([name.value, workspace.value, checked(), leader.value, dividing()]);

		/** 群名留空时用成员名字相连，最多 20 字。 */
		function defaultName() {
			const names = checked().map((id) => state?.partners.find((partner) => partner.id === id)?.name ?? "");
			return [...names.filter(Boolean).join("、")].slice(0, 20).join("");
		}

		/** 负责人选项：已勾选的成员；原来的负责人不在其中时取第一位。 */
		function paintLeader(current) {
			const partners = state?.partners ?? [];
			const options = checked()
				.map((id) => partners.find((partner) => partner.id === id))
				.filter(Boolean);
			leader.replaceChildren(
				...options.map((partner) => {
					const option = element("option", "", partner.name);
					option.value = partner.id;
					return option;
				}),
			);
			leader.value = options.some(({ id }) => id === current) ? current : (options[0]?.id ?? "");
			redrawLeader();
		}

		function syncHint() {
			paintLeader(leader.value);
			name.placeholder = defaultName() || "例如 登录页改版";
			const count = checked().length;
			for (const option of members.querySelectorAll(".group-member-option")) {
				const at = order.indexOf(option.querySelector("input").value);
				option.querySelector(".group-member-order").textContent = at < 0 ? "" : String(at + 1);
				option.querySelector(".sr-only").textContent = at < 0 ? "" : `，第 ${at + 1} 位发言`;
			}
			by("group-members-hint").textContent =
				count < 2 || count > 6 ? `已选 ${count} 位，需要 2–6 位伙伴。` : `已选 ${count} 位，按勾选的先后轮流发言。`;
		}

		/** 成员列表：编辑时已在群里的按原顺序排在前面，其余按侧栏顺序。 */
		function paintMembers(selected) {
			const partners = state?.partners ?? [];
			order = selected.filter((id) => partners.some((partner) => partner.id === id));
			const ordered = [
				...selected.map((id) => partners.find((partner) => partner.id === id)).filter(Boolean),
				...partners.filter((partner) => !selected.includes(partner.id)),
			];
			members.replaceChildren(
				...ordered.map((partner) => {
					const option = element("label", "group-member-option");
					option.dataset.part = "group-member-option";
					const input = element("input");
					input.type = "checkbox";
					input.value = partner.id;
					input.checked = order.includes(partner.id);
					input.addEventListener("change", () => {
						order = input.checked ? [...order, partner.id] : order.filter((id) => id !== partner.id);
						syncHint();
					});
					// 勾选的先后就是发言顺序，用数字标出来。
					const position = element("span", "group-member-order");
					position.setAttribute("aria-hidden", "true");
					option.append(
						input,
						window.flowerPartnerAvatar.node(partner),
						element("span", "group-member-name", partner.name),
						element("span", "sr-only"),
						position,
					);
					return option;
				}),
			);
			if (ordered.length < 2) {
				// 伙伴不够时直接给新建入口，不用退出去找。
				const short = element("div", "group-members-short");
				const text = ordered.length ? "只有一位伙伴，至少要两位才能建群。" : "还没有伙伴，至少要两位才能建群。";
				short.append(
					element("p", "skill-hint", text),
					button("新建伙伴", (event) => createPartner(event.currentTarget), "secondary"),
				);
				members.append(short);
			}
		}

		/** 工作区选项：侧栏里的工作区加「选择文件夹…」；编辑时只显示群的工作区并停用。 */
		function paintWorkspaces(current) {
			const spaces = state?.workspaces ?? [];
			// 还没有工作区时先放一项占位，「选择文件夹…」才能被选中、触发选择。
			const options = editing
				? [[editing.workspaceId, editing.workspace]]
				: [
						...(spaces.length ? [] : [["", "请选择工作区"]]),
						...spaces.map((item) => [item.workspaceId, window.flowerUI.workspaceName(item)]),
						[pickValue, "选择文件夹…"],
					];
			workspace.replaceChildren(
				...options.map(([value, label]) => {
					const option = element("option", "", label);
					option.value = value;
					return option;
				}),
			);
			workspace.value = options.some(([value]) => value === current) ? current : (options[0]?.[0] ?? "");
			workspace.disabled = Boolean(editing);
			redrawWorkspace();
			// 主题下拉不跟随原生 select 的停用，按钮另设。
			by("group-workspace-choice").disabled = Boolean(editing);
		}

		function show(group, preselect) {
			editing = group;
			feedback(status, "");
			by("group-heading").textContent = group ? `群设置「${group.name}」` : "新建群聊";
			by("group-danger").hidden = !group;
			name.value = group?.name ?? "";
			// 新建时默认用当前会话或草稿的工作区（D2）。
			const selected = state?.draft ?? state?.sessions.find(({ id }) => id === state.selected);
			paintWorkspaces(group?.workspaceId ?? selected?.workspaceId ?? state?.workspaces[0]?.workspaceId);
			paintMembers(group ? group.members.map(({ id }) => id) : preselect ? [preselect] : []);
			paintLeader(group?.leader);
			autoDivide.setAttribute("aria-checked", String(group?.autoDivide !== false));
			syncHint();
			snapshot = fields();
			name.focus();
		}

		function openPage(apply, trigger) {
			if (management.current() === "groups") {
				void management.back(apply);
				return;
			}
			pending = apply;
			void management.show("groups", trigger);
		}

		workspace.addEventListener("change", async () => {
			if (workspace.value !== pickValue) return;
			try {
				const picked = await host.pickGroupWorkspace();
				// 选好的文件夹已登记进侧栏，读一次最新状态重画选项；取消时回到第一项。
				if (picked) state = await host.state();
				paintWorkspaces(picked ?? state?.workspaces[0]?.workspaceId);
			} catch (error) {
				paintWorkspaces(state?.workspaces[0]?.workspaceId);
				feedback(status, errorMessage(error), "error");
			}
		});
		form.addEventListener("submit", async (event) => {
			event.preventDefault();
			const submit = form.querySelector("[type=submit]");
			if (submit.disabled) return;
			submit.disabled = true;
			feedback(status, "");
			try {
				const saved = await host.saveGroup({
					...(editing ? { id: editing.id } : { workspaceId: workspace.value }),
					name: name.value.trim() || defaultName(),
					members: checked(),
					leader: leader.value,
					autoDivide: dividing(),
				});
				snapshot = fields();
				await management.leave(false);
				await open(saved.id);
			} catch (error) {
				feedback(status, errorMessage(error), "error");
			} finally {
				submit.disabled = false;
			}
		});
		by("group-cancel").onclick = () => void management.leave();
		by("group-clear").onclick = () => editing && void clear(editing);
		by("group-remove").onclick = () => editing && void remove(editing);
		management.guard("groups", () => !form.hidden && fields() !== snapshot);
		pane.addEventListener("managemententer", () => {
			const apply = pending ?? (() => show(undefined));
			pending = undefined;
			apply();
		});

		async function clear(group) {
			const accepted = await confirm(
				`清空「${group.name}」的记录？`,
				"群里的消息都会删除，伙伴们从头开始；群名、成员、伙伴和它们的笔记不变。",
				"清空",
				true,
			);
			if (!accepted) return;
			try {
				await host.clearGroup(group.id);
				snapshot = fields();
				if (management.current() === "groups") await management.leave(false);
			} catch (error) {
				feedback(status, errorMessage(error), "error");
				throw error;
			}
		}

		async function remove(group) {
			const accepted = await confirm(
				`删除群聊「${group.name}」？`,
				"群和群里的消息会删除；伙伴、它们的笔记和私聊不受影响。",
				"删除",
				true,
			);
			if (!accepted) return;
			try {
				await host.removeGroup(group.id);
				snapshot = fields();
				if (management.current() === "groups") await management.leave(false);
			} catch (error) {
				feedback(status, errorMessage(error), "error");
				throw error;
			}
		}

		return {
			sync(next) {
				state = next;
			},
			create(trigger, partner) {
				openPage(() => show(undefined, partner), trigger);
			},
			edit(id, trigger) {
				openPage(() => {
					const group = state?.groups.find((item) => item.id === id);
					const view = state?.group?.id === id ? state.group : undefined;
					if (!group) return show(undefined);
					show({
						id,
						name: group.name,
						workspaceId: group.workspaceId,
						workspace:
							view?.workspace ?? state.workspaces.find((item) => item.workspaceId === group.workspaceId)?.workspace ?? "",
						members: group.members,
						leader: group.leader,
						autoDivide: group.autoDivide,
					});
				}, trigger);
			},
			clear,
			remove,
		};
	}

	window.createGroupSettings = createGroupSettings;
})();
