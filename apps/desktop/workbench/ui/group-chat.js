(() => {
	const activeStatuses = new Set(["queued", "running", "cancelling"]);
	const memberStates = { stopped: "已停止", failed: "未完成", interrupted: "已中断" };
	const roundEnds = {
		quiet: "伙伴们说完了",
		limit: "已到这一轮的上限（3 圈或 10 条）",
		stopped: "这一轮已停止",
	};
	const everyone = "所有人";

	/**
	 * 群聊面板：选中群时代替会话区，显示群聊记录、谁在说与群里的输入框。
	 * 成员的发言由 Main 写进群聊记录；回答中的正文、步骤按成员隐藏会话（lane）的运行事件实时合并，终态后重读记录。
	 * 审批卡与提问卡沿用会话区的同一份，选中群时移进本面板。
	 * @param {object} host 桌面接口
	 * @param {object} options 工作台能力
	 * @param {(record: object, event: object) => void} options.apply 按运行事件更新请求记录
	 * @param {(text: string, options?: object) => void} options.toast 显示提示
	 * @param {(error: unknown, fallback: string) => string} options.errorText 取出宿主给出的错误说明
	 * @param {(id: string, trigger?: HTMLElement) => void} options.settings 打开群设置
	 * @returns {{sync(next: object): void, receive(event: object): boolean, active(): boolean}}
	 *   sync：按状态显示或隐藏面板并刷新；receive：认领群成员的运行事件；active：是否正在显示群聊
	 */
	function createGroupChat(host, { apply, toast, errorText, settings }) {
		const { element, button, icon } = window.flowerUI;
		const by = (id) => document.getElementById(id);
		const workbench = by("workbench");
		const pane = by("group-chat");
		const scroll = by("group-scroll");
		const prompt = by("group-prompt");
		const send = by("group-send");
		const stop = by("group-stop");
		const turns = by("group-turns");
		const blocked = by("group-blocked");
		const mention = by("group-mention-menu");
		const composition = by("group-composition");
		window.flowerUI.softScroll(scroll);
		// 审批卡很高时整块面板滚动，同样用细滚动条。
		window.flowerUI.softScroll(pane);
		// 审批卡与提问卡的原位置：离开群聊时放回去。
		const cards = ["write-approval", "ask-user"].map((id) => {
			const node = by(id);
			const anchor = document.createComment(id);
			node.before(anchor);
			return { node, anchor };
		});
		let group;
		let lanes = new Set();
		let messages = [];
		let records = new Map();
		let revision;
		let reading;
		let frame = 0;
		let submitting = false;
		let picks = [];
		let pick = 0;
		const drafts = new Map();

		async function run(action, fallback) {
			try {
				return await action();
			} catch (error) {
				toast(errorText(error, fallback), { tone: "error" });
			}
		}

		/** 用户消息：右侧气泡，@ 到的名字高亮。 */
		function userView(id) {
			const node = element("article", "task group-user");
			node.dataset.request = id;
			const bubble = element("div", "user-message");
			const text = element("p", "user-message-text");
			bubble.append(text);
			node.append(bubble);
			let key;
			return {
				node,
				dispose() {},
				update({ message }) {
					if (key === message.text) return;
					key = message.text;
					const names = [everyone, ...(group?.members ?? []).map(({ name }) => name)].sort(
						(left, right) => right.length - left.length,
					);
					const pattern = new RegExp(
						`@(?:${names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`,
						"g",
					);
					const parts = [];
					let last = 0;
					for (const found of message.text.matchAll(pattern)) {
						parts.push(message.text.slice(last, found.index), element("span", "group-mention", found[0]));
						last = found.index + found[0].length;
					}
					parts.push(message.text.slice(last));
					text.replaceChildren(...parts);
				},
			};
		}

		/** 成员发言：头像、名字、状态、折叠的工具步骤、正文与失败原因。 */
		function memberView(id) {
			const node = element("article", "task group-member");
			node.dataset.request = id;
			const reply = element("section", "assistant-message");
			const head = element("header", "assistant-head");
			const avatar = element("span", "group-member-avatar");
			const name = element("h2");
			const status = element("span", "status");
			status.setAttribute("role", "status");
			let current;
			const copy = button(
				"",
				() =>
					void run(() => host.copyText(current?.text ?? "").then(() => toast("已复制回复原文。")), "无法复制这段内容。"),
				"quiet copy-reply",
			);
			copy.title = "复制回复原文";
			copy.setAttribute("aria-label", copy.title);
			copy.append(icon("copy"));
			head.append(avatar, name, status, copy);
			const steps = window.agentUI.toolSteps();
			const text = element("div", "message-text markdown-reply");
			const markdown = window.flowerMarkdown.view(
				text,
				(url) => void run(() => host.openReplyLink(url), "此回复链接无法打开。"),
			);
			const failure = element("p", "failure");
			reply.append(head, steps.node, text, failure);
			node.append(reply);
			let badgeKey;
			return {
				node,
				dispose() {},
				update({ message, record }) {
					const badge = JSON.stringify([message.partner, message.avatar]);
					if (badge !== badgeKey) {
						badgeKey = badge;
						avatar.replaceChildren(window.flowerPartnerAvatar.node({ id: message.partner, avatar: message.avatar }));
					}
					if (name.textContent !== message.name) name.textContent = message.name;
					const running = message.status === "running";
					const live = running && record && activeStatuses.has(record.status);
					// 回答中显示实时正文与步骤；说完后以记录里的正文为准（lane 已删除时只有它）。
					const body = record?.text || message.text || "";
					// 没话说的回复不显示：说完前按前缀判断，免得「NO_REPLY」一闪而过；停止或中断的那轮也可能只写了它。
					const core = body.trim().toUpperCase();
					const hidden = running ? "NO_REPLY".startsWith(core) : core === "NO_REPLY";
					current = { text: message.text ?? body };
					markdown.update(hidden ? "" : body);
					steps.update(record?.steps ?? [], record ?? { status: message.status }, undefined);
					steps.node.hidden = !record?.steps?.length;
					const label = running
						? live && (record.text || record.steps?.length)
							? "正在说"
							: "正在想"
						: (memberStates[message.status] ?? "");
					if (status.textContent !== label) status.textContent = label;
					status.dataset.state = running ? "running" : message.status;
					status.toggleAttribute("data-thinking", running && !record?.text && !record?.steps?.length);
					const reason = message.failure ?? (record?.status === "failed" ? record.failure : "");
					failure.hidden = !reason || message.status !== "failed";
					if (failure.textContent !== (reason ?? "")) failure.textContent = reason ?? "";
					copy.hidden = message.status !== "spoke";
					node.dataset.status = message.status;
				},
			};
		}

		/** 一轮结束的分隔行；最后一行带「继续讨论」。 */
		function roundView(id) {
			const node = element("p", "compaction-divider group-round");
			node.dataset.request = id;
			node.setAttribute("role", "separator");
			const label = element("span", "compaction-label");
			const more = button(
				"继续讨论",
				() => void run(() => host.continueGroup(group.id), "无法继续讨论。"),
				"quiet group-continue",
			);
			node.append(label, more);
			return {
				node,
				dispose() {},
				update({ message }, last) {
					const text = roundEnds[message.end] ?? roundEnds.quiet;
					if (label.textContent !== text) label.textContent = text;
					more.hidden = !last || Boolean(group?.running) || Boolean(group?.blocked);
				},
			};
		}

		const thread = window.agentUI.thread(
			by("group-timeline"),
			scroll,
			{
				view(id) {
					const message = messages.find((item) => item.id === id);
					return message?.kind === "user" ? userView(id) : message?.kind === "round" ? roundView(id) : memberView(id);
				},
			},
			by("group-bottom"),
		);
		window.agentUI.bindComposer(prompt, send);

		function render(follow = false) {
			if (frame) {
				cancelAnimationFrame(frame);
				frame = 0;
			}
			thread.update(
				messages.map((message) => ({
					requestId: message.id,
					message,
					record: message.kind === "member" ? records.get(message.requestId) : undefined,
				})),
				follow,
			);
			by("group-status").hidden = reading === undefined || messages.length > 0;
		}

		/** 重读群聊记录；成员发言带着它 lane 那一轮的历史行，与仍在进行中的本地事件合并。 */
		async function reload(id = group?.id) {
			if (!id) return;
			const ticket = {};
			reading = ticket;
			try {
				const next = await host.groupHistory(id);
				if (reading !== ticket || group?.id !== id) return;
				for (const message of next) {
					if (message.kind !== "member" || !message.record) continue;
					const live = records.get(message.requestId);
					// 运行中的以本地事件为准，历史行可能落后于已收到的正文。
					if (!live || !activeStatuses.has(live.status)) records.set(message.requestId, message.record);
				}
				messages = next;
				render();
			} catch (error) {
				if (reading === ticket) toast(errorText(error, "无法读取群聊记录。"), { tone: "error" });
			} finally {
				if (reading === ticket) reading = undefined;
			}
		}

		function syncComposer() {
			const reason = group?.blocked ?? "";
			blocked.hidden = !reason;
			blocked.textContent = reason;
			prompt.disabled = Boolean(reason);
			send.disabled = !group || submitting || Boolean(reason) || !prompt.value.trim();
			stop.hidden = !group?.running;
			const names = (ids) =>
				ids
					.map((id) => group.members.find((member) => member.id === id)?.name)
					.filter(Boolean)
					.join("、");
			const speaking = group?.speaking ? names([group.speaking]) : "";
			const next = group?.next?.length ? names(group.next) : "";
			const text = group?.running
				? [speaking && `正在说：${speaking}`, next && `接下来：${next}`].filter(Boolean).join(" · ") || "正在安排发言…"
				: "";
			turns.hidden = !text;
			if (turns.textContent !== text) turns.textContent = text;
		}

		/** 「@」补全：输入框里光标前的 @ 片段匹配成员名字与「所有人」。 */
		function mentionAt() {
			const caret = prompt.selectionStart ?? prompt.value.length;
			const found = /@([^\s@]{0,20})$/u.exec(prompt.value.slice(0, caret));
			return found && { start: found.index, query: found[1].toLocaleLowerCase(), end: caret };
		}

		function closeMention() {
			picks = [];
			if (mention.matches(":popover-open")) mention.hidePopover();
		}

		function showMention() {
			const at = group && !prompt.disabled ? mentionAt() : undefined;
			const names = [...(group?.members ?? []).map(({ name }) => name), everyone];
			picks = at ? names.filter((name) => name.toLocaleLowerCase().startsWith(at.query)) : [];
			if (!picks.length) return closeMention();
			pick = Math.min(pick, picks.length - 1);
			mention.replaceChildren(
				...picks.map((name, index) => {
					const option = button(
						name === everyone ? "所有人" : name,
						() => choose(name),
						`quiet group-mention-option${index === pick ? " active" : ""}`,
					);
					option.setAttribute("role", "option");
					option.setAttribute("aria-selected", String(index === pick));
					option.tabIndex = -1;
					// 按下时不让输入框失去焦点。
					option.addEventListener("mousedown", (event) => event.preventDefault());
					return option;
				}),
			);
			if (!mention.matches(":popover-open")) mention.showPopover();
			const box = prompt.getBoundingClientRect();
			mention.style.left = `${box.left}px`;
			mention.style.top = `${Math.max(8, box.top - mention.offsetHeight - 6)}px`;
		}

		function choose(name) {
			const at = mentionAt();
			if (!at) return closeMention();
			const insert = `@${name} `;
			prompt.setRangeText(insert, at.start, at.end, "end");
			closeMention();
			prompt.dispatchEvent(new Event("input", { bubbles: true }));
			prompt.focus();
		}

		prompt.addEventListener(
			"keydown",
			(event) => {
				if (!picks.length || event.isComposing) return;
				if (event.key === "ArrowDown" || event.key === "ArrowUp") {
					event.preventDefault();
					pick = (pick + (event.key === "ArrowDown" ? 1 : picks.length - 1)) % picks.length;
					showMention();
				} else if (event.key === "Enter" || event.key === "Tab") {
					event.preventDefault();
					event.stopImmediatePropagation();
					choose(picks[pick]);
				} else if (event.key === "Escape") {
					event.preventDefault();
					closeMention();
				}
			},
			{ capture: true },
		);
		prompt.addEventListener("input", () => {
			pick = 0;
			showMention();
			syncComposer();
		});
		prompt.addEventListener("blur", closeMention);
		by("group-mention-open").onclick = () => {
			const caret = prompt.selectionStart ?? prompt.value.length;
			const before = prompt.value.slice(0, caret);
			prompt.setRangeText(before && !/\s$/.test(before) ? " @" : "@", caret, prompt.selectionEnd ?? caret, "end");
			prompt.focus();
			prompt.dispatchEvent(new Event("input", { bubbles: true }));
		};
		send.onclick = async () => {
			const text = prompt.value.trim();
			if (!group || !text || send.disabled) return;
			submitting = true;
			syncComposer();
			const id = group.id;
			try {
				await host.sendGroup(id, text);
				prompt.value = "";
				drafts.delete(id);
				await reload(id);
				render(true);
			} catch (error) {
				toast(errorText(error, "消息没有发出。"), { tone: "error" });
			} finally {
				submitting = false;
				syncComposer();
			}
		};
		stop.onclick = () => group && void run(() => host.stopGroup(group.id), "无法停止这一轮。");
		by("group-settings-open").onclick = (event) => group && settings(group.id, event.currentTarget);

		/** 进入或离开群聊：切换主区、移动审批卡与提问卡、保留各群的输入草稿。 */
		function enter(next) {
			const previous = group?.id;
			if (previous) drafts.set(previous, prompt.value);
			group = next;
			workbench.dataset.group = String(Boolean(next));
			pane.hidden = !next;
			for (const { node, anchor } of cards) {
				if (next) composition.insertBefore(node, turns);
				else anchor.after(node);
			}
			if (!next) {
				closeMention();
				return;
			}
			if (previous !== next.id) {
				thread.reset(previous, next.id);
				messages = [];
				records = new Map();
				revision = undefined;
				prompt.value = drafts.get(next.id) ?? "";
				render();
				prompt.focus();
			}
		}

		return {
			sync(next) {
				lanes = new Set((next.groups ?? []).flatMap((item) => item.lanes ?? []));
				const view = next.group;
				if ((view?.id ?? "") !== (group?.id ?? "")) enter(view);
				else group = view;
				if (!view) return;
				// 群聊记录变了（新消息、发言开始或结束、轮次结束）才重读。
				if (view.revision !== revision) {
					revision = view.revision;
					void reload(view.id);
				} else render();
				syncComposer();
			},
			receive(event) {
				if (!lanes.has(event.sessionId) || event.parent) return lanes.has(event.sessionId);
				if (!group?.members.some(({ lane }) => lane === event.sessionId)) return true;
				const record = records.get(event.requestId) ?? {
					input: "",
					requestId: event.requestId,
					text: "",
					status: "queued",
					steps: [],
				};
				records.set(event.requestId, record);
				apply(record, event);
				if (event.type === "text_delta") {
					if (!frame) frame = requestAnimationFrame(() => render());
				} else render();
				return true;
			},
			active: () => Boolean(group),
		};
	}

	window.createGroupChat = createGroupChat;
})();
