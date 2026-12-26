(() => {
	/**
	 * 设置中的「推送渠道」：钉钉、飞书与企业微信群机器人的添加、编辑、删除与发送测试（R6）。
	 * 地址与签名密钥只在 Main 中加密保存和解密，这里只显示打码后的地址。
	 * @param host 工作台受限接口
	 * @param actions 确认对话框与弹出菜单
	 * @returns {void}
	 */
	function createNotifySettings(host, { confirm, showMenu, menuNavigation }) {
		const { element, button, feedback, icon } = window.flowerUI;
		const management = window.flowerManagement;
		const by = (id) => document.getElementById(id);
		const pane = by("notify-settings");
		const list = by("notify-list");
		const form = by("notify-form");
		const menu = by("notify-row-menu");
		const status = by("notify-status");
		const formStatus = by("notify-form-status");
		const url = by("notify-url");
		const types = { dingtalk: "钉钉", feishu: "飞书", wecom: "企业微信" };
		// 官方 Webhook 主机名，粘贴地址时自动选中类型；与 Main 的 channelType 相同。
		const hosts = {
			"qyapi.weixin.qq.com": "wecom",
			"open.feishu.cn": "feishu",
			"open.larksuite.com": "feishu",
			"oapi.dingtalk.com": "dingtalk",
		};
		const samples = {
			wecom: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=…",
			feishu: "https://open.feishu.cn/open-apis/bot/v2/hook/…",
			dingtalk: "https://oapi.dingtalk.com/robot/send?access_token=…",
		};
		// 签名密钥字段的名称，企业微信没有这个字段。
		const secretLabels = { feishu: "签名密钥（可选）", dingtalk: "加签密钥（可选）" };
		const errorMessage = (error) =>
			String(error?.message ?? error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
		// 正在编辑的渠道，新建时为 undefined。
		let editing;
		// 打开表单时的字段，与当前不同且未保存时离开前先确认。
		let snapshot = "";
		let menuTrigger;
		let revision = 0;

		const typeValue = () => form.querySelector('input[name="notify-type"]:checked')?.value ?? "dingtalk";
		const fields = () => JSON.stringify([by("notify-name").value, typeValue(), url.value, by("notify-secret").value]);
		const values = () => ({
			name: by("notify-name").value,
			type: typeValue(),
			url: url.value,
			secret: by("notify-secret").value,
		});

		/** 签名密钥只有飞书、钉钉有，钉钉另提示关键词；编辑时地址留空表示保留，占位写出已保存地址的打码。 */
		function syncType() {
			const label = secretLabels[typeValue()];
			by("notify-secret-field").hidden = !label;
			if (label) by("notify-secret-label").textContent = label;
			by("notify-dingtalk-hint").hidden = typeValue() !== "dingtalk";
			url.placeholder = editing ? `留空保留 ${editing.hint}` : samples[typeValue()];
		}

		function setType(value) {
			for (const input of form.querySelectorAll('input[name="notify-type"]')) input.checked = input.value === value;
			syncType();
		}

		function setHeading(heading) {
			by("notify-title").textContent = heading || "推送渠道";
			by("notify-intro").hidden = Boolean(heading);
			by("notify-actions").hidden = Boolean(heading);
			management.crumbs(
				by("notify-crumbs"),
				heading ? [{ text: "推送渠道", go: () => backToList() }, { text: heading }] : [],
			);
		}

		function showList() {
			editing = undefined;
			form.hidden = true;
			list.hidden = false;
			setHeading("");
			feedback(formStatus, "");
			snapshot = fields();
		}

		function backToList() {
			showList();
			by("notify-add").focus();
		}

		function showForm(channel) {
			editing = channel;
			form.reset();
			by("notify-name").value = channel?.name ?? "";
			url.type = "password";
			by("notify-url-show").setAttribute("aria-pressed", "false");
			by("notify-url-show").textContent = "显示";
			by("notify-keep").hidden = !channel;
			setType(channel?.type ?? "dingtalk");
			feedback(formStatus, "");
			feedback(status, "");
			list.hidden = true;
			form.hidden = false;
			setHeading(channel ? "编辑渠道" : "添加渠道");
			snapshot = fields();
			by("notify-name").focus();
		}

		async function sendTest(control, output, id, input) {
			if (control.disabled) return;
			control.disabled = true;
			feedback(output, "正在发送测试消息…");
			try {
				await host.testNotifyChannel(id, input);
				feedback(output, "已发送测试消息，请到群里查看。");
			} catch (error) {
				feedback(output, errorMessage(error), "error");
			} finally {
				control.disabled = false;
			}
		}

		async function removeChannel(channel) {
			const detail = channel.plans ? `${channel.plans} 个计划在用，删除后这些计划的推送会失败。` : "删除后不能恢复。";
			if (!(await confirm(`删除「${channel.name}」？`, detail, "删除", true))) return;
			try {
				await host.removeNotifyChannel(channel.id);
				await render();
				feedback(status, `已删除「${channel.name}」。`);
				by("notify-add").focus();
			} catch (error) {
				feedback(status, errorMessage(error), "error");
			}
		}

		function openMenu(channel, trigger) {
			menuTrigger = trigger;
			const items = [
				["编辑", () => showForm(channel)],
				["删除", () => removeChannel(channel), true],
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
						danger ? "quiet danger" : "quiet",
					);
					item.setAttribute("role", "menuitem");
					return item;
				}),
			);
			showMenu(menu, trigger);
		}

		/** 渠道行：名称、打码地址、类型徽标，行尾是「发送测试」与「⋯」。 */
		function row(channel) {
			const item = element("div", "notify-row");
			item.dataset.channel = channel.id;
			const mark = element("span", "package-mark");
			mark.dataset.part = "list-mark";
			mark.append(icon("send"));
			const copy = element("div", "notify-copy");
			copy.append(element("strong", "", channel.name), element("span", "notify-hint", channel.hint));
			const test = button("发送测试", () => void sendTest(test, status, channel.id), "quiet");
			test.setAttribute("aria-label", `发送测试 ${channel.name}`);
			const more = button("", () => openMenu(channel, more), "quiet icon-button notify-more");
			more.setAttribute("aria-label", `更多渠道操作 ${channel.name}`);
			more.setAttribute("aria-haspopup", "menu");
			more.append(icon("more"));
			const actions = element("div", "automation-actions");
			actions.append(test, more);
			item.append(mark, copy, element("span", "management-badge", types[channel.type] ?? channel.type), actions);
			return item;
		}

		async function render() {
			const stamp = ++revision;
			try {
				const channels = await host.notifyChannels();
				if (stamp !== revision || pane.hidden) return;
				if (!channels.length) {
					const empty = element("div", "management-empty");
					empty.dataset.part = "empty-state";
					const mark = element("span", "management-empty-mark");
					mark.dataset.part = "list-mark";
					mark.append(icon("send"));
					empty.append(
						mark,
						element("h3", "", "还没有推送渠道"),
						element("p", "", "添加钉钉、飞书或企业微信群机器人后，可以在自动化计划里选择推送。"),
					);
					list.replaceChildren(empty);
					return;
				}
				const rows = element("div", "management-surface notify-rows");
				rows.dataset.part = "settings-panel";
				rows.append(...channels.map(row));
				list.replaceChildren(rows);
			} catch (error) {
				if (stamp === revision) feedback(status, errorMessage(error), "error");
			}
		}

		menu.addEventListener("keydown", (event) => {
			if (event.key !== "Escape") return menuNavigation(event);
			event.preventDefault();
			menu.hidePopover();
			menuTrigger?.focus();
		});
		by("notify-add").onclick = () => showForm();
		by("notify-cancel").onclick = backToList;
		form.addEventListener("change", (event) => {
			if (event.target.name === "notify-type") syncType();
		});
		url.addEventListener("input", () => {
			// 粘贴官方地址时自动选中对应类型。
			const detected = hosts[URL.parse(url.value.trim())?.hostname];
			if (detected && detected !== typeValue()) setType(detected);
		});
		by("notify-url-show").onclick = (event) => {
			const shown = url.type === "text";
			url.type = shown ? "password" : "text";
			event.currentTarget.setAttribute("aria-pressed", String(!shown));
			event.currentTarget.textContent = shown ? "显示" : "隐藏";
		};
		// 用表单当前的值测试；编辑时留空的地址、密钥沿用已保存的。
		by("notify-test").onclick = (event) => void sendTest(event.currentTarget, formStatus, editing?.id, values());
		form.addEventListener("submit", async (event) => {
			event.preventDefault();
			const submit = form.querySelector("[type=submit]");
			if (submit.disabled) return;
			submit.disabled = true;
			feedback(formStatus, "");
			try {
				const id = await host.saveNotifyChannel(editing?.id, values());
				const name = by("notify-name").value.trim();
				showList();
				await render();
				feedback(status, `已保存「${name}」。`);
				const saved = list.querySelector(`[data-channel="${id}"] .notify-more`);
				if (saved) saved.focus();
				else by("notify-add").focus();
			} catch (error) {
				feedback(formStatus, errorMessage(error), "error");
			} finally {
				submit.disabled = false;
			}
		});
		pane.addEventListener("keydown", (event) => {
			if (event.key !== "Escape" || event.isComposing || form.hidden || document.querySelector(":popover-open")) return;
			event.preventDefault();
			// Esc 与面包屑相同：有未保存的修改先确认。
			void management.back(backToList);
		});
		management.guard("notify", () => !form.hidden && fields() !== snapshot);
		pane.addEventListener("managemententer", () => {
			showList();
			feedback(status, "");
			void render();
		});
	}

	window.createNotifySettings = createNotifySettings;
})();
