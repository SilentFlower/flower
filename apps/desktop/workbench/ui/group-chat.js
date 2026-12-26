(() => {
	const activeStatuses = new Set(["queued", "running", "cancelling"]);
	const memberStates = { stopped: "已停止", failed: "未完成", interrupted: "已中断" };
	const roundEnds = {
		quiet: "伙伴们说完了",
		// 到上限与一圈没人说话一样收尾（同 Cindy），上限写在群设置的说明里。
		limit: "伙伴们说完了",
		stopped: "这一轮已停止",
		"plan-done": "分工完成",
	};
	// 用户消息在分工里的作用。
	const divisionTags = { request: "安排分工", auto: "自动安排分工", revision: "修改意见", note: "补充" };
	const stepStates = {
		pending: "等待",
		running: "进行中",
		done: "已完成",
		failed: "失败",
		skipped: "已跳过",
		stopped: "已停止",
		interrupted: "已中断",
	};
	const everyone = "所有人";

	/**
	 * 群聊面板：选中群时代替会话区，显示群聊记录、谁在说与群里的输入框，以及负责人拟的分工计划卡。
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
		const divide = by("group-divide");
		const stored = window.flowerDrafts;
		const draftKey = (id) => `group:${id}`;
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
		// 已读完记录的群：没读完（或读失败）时不当成空群。
		let loaded;
		let introKey;
		const intro = by("group-intro");
		let frame = 0;
		let submitting = false;
		let picks = [];
		let pick = 0;
		const drafts = new Map();
		// 同一帧里收到正文分片的发言：合并重绘时只更新它们；分片对不上发言（记录还没重读到）时整体重绘。
		const streamed = new Set();
		let streamedAll = false;
		// 插件扩展（声明了 group 的回复按钮、代码块、编排与正文替换）：登记变化时重画仍在页面里的发言。
		const extensions = window.flowerMessages?.scope("group");
		const extended = new Set();
		window.flowerMessages?.watch(() => {
			for (const entry of extended) {
				if (entry.host.isConnected) entry.paint();
				else extended.delete(entry);
			}
		});

		/**
		 * 按消息编排的登记重排一条发言：首次在拿到内容之后、插入页面之前，之后只在登记变化时；流式输出的逐帧更新不碰。
		 * 从没编排过、现在也没有编排的发言不动内置结构。
		 * @param {"prompt" | "member"} kind 用户发言还是成员发言
		 * @param {HTMLElement} host 发言的容器 @param {object} parts 零件 @param {() => [HTMLElement, Node[]][]} homes 内置版式
		 * @param {object} turn 交给插件的这一轮
		 * @returns {() => void} 重排（按登记版本判断要不要动）
		 */
		function arranger(kind, host, parts, homes, turn) {
			let layoutKey;
			let arranged = false;
			return () => {
				if (!extensions) return;
				const key = extensions.layouts.version();
				if (key === layoutKey) return;
				layoutKey = key;
				if (!arranged && !extensions.layouts.any()) return;
				arranged = true;
				extensions.layouts.arrange(kind, host, parts, homes, turn);
			};
		}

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
			Object.assign(node.dataset, { request: id, part: "group-message", role: "user" });
			const tag = element("span", "group-user-tag");
			const bubble = element("div", "user-message");
			const text = element("p", "user-message-text");
			bubble.append(text);
			node.append(tag, bubble);
			let key;
			let shown;
			// 消息编排的零件：分工标记与气泡（文字在气泡里，整体移动）。
			const paintLayout = arranger(
				"prompt",
				node,
				Object.freeze({ tags: tag, text: bubble }),
				() => [[node, [tag, bubble]]],
				Object.freeze({
					surface: "group",
					groupId: group?.id ?? "",
					turnId: id,
					/** @returns {{text: string}} 这条发言的最新内容 */
					info: () => ({ text: shown?.text ?? "" }),
				}),
			);
			const entry = { host: node, paint: paintLayout };
			if (extensions)
				window.flowerMessages.own(node, () => ({
					surface: "group",
					groupId: group?.id ?? "",
					turnId: id,
					role: "user",
					text: shown?.text ?? "",
				}));
			return {
				node,
				dispose() {
					extended.delete(entry);
				},
				update({ message }) {
					shown = message;
					extended.add(entry);
					tag.textContent = divisionTags[message.division] ?? "";
					tag.hidden = !tag.textContent;
					if (key !== message.text) {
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
					}
					// 零件内容填好后再编排：首次就拿到分工标记与正文。
					paintLayout();
				},
			};
		}

		/** 成员发言：头像、名字、状态、折叠的工具步骤、正文与失败原因。 */
		function memberView(id) {
			const node = element("article", "task group-member");
			node.dataset.request = id;
			const reply = element("section", "assistant-message");
			Object.assign(reply.dataset, { part: "group-message", role: "assistant" });
			const head = element("header", "assistant-head");
			// 点头像就在输入框里 @ 这位伙伴，和「@」列表里选它一样。
			const avatar = button("", () => insertMention(memberName(member?.id)), "quiet group-member-avatar");
			avatar.dataset.part = "group-avatar";
			const name = element("h2");
			name.dataset.part = "group-name";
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
			// 分工里这一步的交接：头部标「第 N 步交接」，正文下列出改过的文件。
			const handoff = element("span", "group-handoff-tag");
			// 操作按钮（复制与插件按钮）成组，消息编排整组移动；包裹不参与排版，按钮仍是消息头的弹性子项。
			const buttons = element("span", "message-buttons");
			buttons.append(copy);
			head.append(avatar, name, handoff, status, buttons);
			const files = element("p", "group-files");
			const steps = window.agentUI.toolSteps();
			const text = element("div", "message-text markdown-reply");
			const openLink = (url) => void run(() => host.openReplyLink(url), "此回复链接无法打开。");
			let shown;
			let member;
			// 交给插件的原文：没话说（NO_REPLY）的发言与内置一样当作空的。
			let visible = "";
			const groupId = group?.id ?? "";
			/** @returns {object} 交给插件的发言（surface、群、这一轮、原文、状态与发言成员），点击时取最新 */
			const replyInfo = () => ({
				surface: "group",
				groupId,
				turnId: id,
				text: visible,
				status: shown?.status ?? "",
				member,
			});
			const view = window.flowerMarkdown.view(text, openLink, undefined, extensions?.blocks);
			// 正文可由插件替换（声明了 group 的 ctx.messages.replace），接口与 Markdown 视图相同。
			const markdown = extensions ? extensions.body(text, view, { reply: replyInfo, segment: 0, openLink }) : view;
			const failure = element("p", "failure");
			reply.append(head, steps.node, text, files, failure);
			node.append(reply);
			const pluginActions = [];
			let actionsKey;
			/** 按登记与发言状态重排插件按钮：状态或登记变了才重新判断 when，流式输出的逐帧更新不碰。@returns {void} */
			const paintActions = () => {
				if (!extensions || !shown) return;
				const key = `${extensions.actions.version()}:${shown.status}`;
				if (key === actionsKey) return;
				actionsKey = key;
				for (const node of pluginActions.splice(0)) node.remove();
				pluginActions.push(...extensions.actions.buttons(replyInfo(), replyInfo));
				copy.before(...pluginActions);
			};
			const paintLayout = arranger(
				"member",
				reply,
				Object.freeze({
					header: head,
					avatar,
					name,
					handoff,
					status,
					actions: buttons,
					steps: steps.node,
					body: text,
					files,
					failure,
				}),
				() => [
					[reply, [head, steps.node, text, files, failure]],
					[head, [avatar, name, handoff, status, buttons]],
					[buttons, [...pluginActions, copy]],
				],
				Object.freeze({
					surface: "group",
					groupId,
					turnId: id,
					/** @returns {{text: string, status: string, member: object}} 这条发言的最新内容 */
					info: () => ({ text: visible, status: shown?.status ?? "", member }),
				}),
			);
			const entry = {
				host: node,
				paint() {
					paintActions();
					markdown.redraw();
					paintLayout();
				},
			};
			let badgeKey;
			if (extensions)
				window.flowerMessages.own(node, () => ({
					surface: "group",
					groupId,
					turnId: id,
					role: "assistant",
					text: visible,
				}));
			return {
				node,
				dispose() {
					markdown.dispose?.();
					extended.delete(entry);
				},
				/** 放进页面后补画插件代码块（首次渲染时还不在页面里）。@returns {void} */
				flush() {
					markdown.flush();
				},
				update({ message, record }) {
					shown = message;
					// 发言成员只在换人或改名时换新对象：正文替换按值比较状态，同一个对象不会让它逐帧重画。
					if (member?.id !== message.partner || member?.name !== message.name)
						member = Object.freeze({ id: message.partner, name: message.name });
					extended.add(entry);
					const badge = JSON.stringify([message.partner, message.avatar]);
					if (badge !== badgeKey) {
						badgeKey = badge;
						avatar.replaceChildren(window.flowerPartnerAvatar.node({ id: message.partner, avatar: message.avatar }));
					}
					if (name.textContent !== message.name) name.textContent = message.name;
					// 已退群的伙伴、群聊暂不能发言时点了没有意义。
					const called = group?.blocked ? undefined : memberName(message.partner);
					if (avatar.disabled !== !called) avatar.disabled = !called;
					const hint = called ? `@ ${called}` : message.name;
					if (avatar.title !== hint) {
						avatar.title = hint;
						avatar.setAttribute("aria-label", called ? `点名 ${called}` : message.name);
					}
					// 说完的才是交接；没做完的（失败、停止、中断）只标第几步。
					const tag = message.step ? `第 ${message.step.index + 1} 步${message.status === "spoke" ? "交接" : ""}` : "";
					handoff.textContent = tag;
					handoff.hidden = !tag;
					const changed = Array.isArray(message.files) ? message.files : [];
					if (files.dataset.key !== changed.join("\n")) {
						files.dataset.key = changed.join("\n");
						files.replaceChildren(
							...(changed.length ? [element("span", "group-files-label", "改过的文件")] : []),
							...changed.map((path) => {
								const chip = element("span", "group-file", path.split(/[\\/]/).at(-1));
								chip.title = path;
								return chip;
							}),
						);
					}
					files.hidden = !changed.length;
					const running = message.status === "running";
					const live = running && record && activeStatuses.has(record.status);
					// 回答中显示实时正文与步骤；说完后以记录里的正文为准（lane 已删除时只有它）。
					const body = record?.text || message.text || "";
					// 没话说的回复不显示：说完前按前缀判断，免得「NO_REPLY」一闪而过；停止或中断的那轮也可能只写了它。
					const core = body.trim().toUpperCase();
					const hidden = running ? "NO_REPLY".startsWith(core) : core === "NO_REPLY";
					current = { text: message.text ?? body };
					visible = hidden ? "" : body;
					paintActions();
					// 说完（或停止、失败）才算完成：插件代码块按它画最终结果。
					markdown.update(visible, !running);
					steps.update(record?.steps ?? [], record ?? { status: message.status }, undefined);
					steps.node.hidden = !record?.steps?.length;
					// 负责人拟计划时显示「正在拟计划」，分工里的成员显示「正在做」。
					const label = running
						? message.division
							? "正在拟计划"
							: message.step
								? "正在做"
								: live && (record.text || record.steps?.length)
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
					reply.dataset.status = message.status;
					paintLayout();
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

		/**
		 * 分工计划卡：负责人拟好后为草稿，可换人、改说明、删步、取消或开始；开始后显示每步状态与停止；
		 * 某步失败暂停时给出重试、跳过、停止；已重拟、已取消的收起为一行。
		 */
		function planView(id) {
			const node = element("article", "task group-plan");
			node.dataset.request = id;
			const card = element("section", "group-plan-card");
			card.dataset.part = "group-plan";
			node.append(card);
			let plan;
			let key;
			// 正在改说明的那一步：改完前不重绘，免得输入被冲掉。
			let editing;
			const memberOf = (partner) => group?.members.find((member) => member.id === partner);
			const avatarOf = (partner, fallback) => {
				const box = element("span", "group-plan-avatar");
				const avatar = memberOf(partner)?.avatar ?? fallback;
				if (avatar) box.append(window.flowerPartnerAvatar.node({ id: partner, avatar }));
				return box;
			};
			const current = () => plan.steps.map(({ partner, task }) => ({ partner, task }));
			const save = (steps) => run(() => host.editGroupPlan(group.id, plan.id, steps), "无法调整这份计划。");
			const at = (status) => plan.steps.findIndex((step) => step.status === status);

			function meta() {
				const count = plan.steps.length;
				// 进行中的那步；两步之间（上一步刚做完、下一步还没开始）取第一个等待的。
				const running = at("running") === -1 ? at("pending") : at("running");
				if (plan.status === "draft")
					return `${memberOf(plan.leader)?.name ?? plan.steps.find(({ partner }) => partner === plan.leader)?.name ?? "负责人"} 拟 · ${count} 步`;
				if (plan.status === "running") return `进行中 · 第 ${running + 1} / ${count} 步`;
				if (plan.status === "paused") return `暂停 · 第 ${at("failed") + 1} 步失败`;
				if (plan.status === "done") return `已完成 · ${count} 步`;
				if (plan.discussed) return "已改为讨论";
				return { stopped: "已停止", revised: "已重拟", cancelled: "已取消" }[plan.status] ?? "";
			}

			/** 改说明：原处换成输入框，Enter 保存、Esc 取消，失焦时保存。 */
			function taskEditor(step, index) {
				const input = element("textarea", "group-plan-input");
				input.value = step.task;
				input.maxLength = 300;
				input.rows = 2;
				input.setAttribute("aria-label", `第 ${index + 1} 步的说明`);
				const finish = (commit) => {
					if (editing !== index) return;
					editing = undefined;
					key = undefined;
					const task = input.value.trim();
					if (commit && task && task !== step.task)
						void save(current().map((item, position) => (position === index ? { ...item, task } : item)));
					draw();
				};
				input.addEventListener("keydown", (event) => {
					if (event.isComposing) return;
					if (event.key === "Enter" && !event.shiftKey) {
						event.preventDefault();
						finish(true);
					} else if (event.key === "Escape") {
						event.preventDefault();
						event.stopPropagation();
						finish(false);
					}
				});
				input.addEventListener("blur", () => finish(true));
				requestAnimationFrame(() => {
					input.focus();
					input.select();
				});
				return input;
			}

			/** 草稿每步的成员名就是换人的下拉（主题下拉），在群成员中选。 */
			function swapper(step, index) {
				const swap = element("span", "group-plan-swap");
				const picker = window.flowerSelect(
					swap,
					`group-plan-${plan.id}-${index}`,
					`第 ${index + 1} 步换人`,
					(partner) => void save(current().map((item, position) => (position === index ? { ...item, partner } : item))),
				);
				const options = (group?.members ?? []).map((member) => ({ value: member.id, label: member.name }));
				if (!memberOf(step.partner)) options.unshift({ value: step.partner, label: `${step.name}（已不在群里）` });
				picker.render(options, step.partner);
				swap.title = "换人";
				return swap;
			}

			/** 草稿每步的操作：改说明、删（至少留一步）。 */
			function stepOps(index) {
				const ops = element("div", "group-plan-ops");
				const edit = button(
					"改",
					() => {
						editing = index;
						draw();
					},
					"quiet group-plan-op",
				);
				edit.title = "改这一步的说明";
				const remove = button(
					"删",
					() => void save(current().filter((_, position) => position !== index)),
					"quiet group-plan-op",
				);
				remove.disabled = plan.steps.length === 1;
				remove.title = remove.disabled ? "至少留一步" : "删掉这一步";
				ops.append(edit, remove);
				return ops;
			}

			function stepRow(step, index) {
				const row = element("li", "group-plan-step");
				row.dataset.status = step.status;
				const draft = plan.status === "draft";
				const who = element("div", "group-plan-who");
				who.append(
					draft ? swapper(step, index) : element("span", "group-plan-name", memberOf(step.partner)?.name ?? step.name),
				);
				// 成员当前是只读权限时，分到要改文件的一步会失败，开始前提醒换人。
				if (memberOf(step.partner)?.writeMode === "read") {
					const tag = element("span", "group-plan-readonly", "只读");
					tag.title = "这位伙伴现在是只读权限，不能改文件、不能运行命令";
					who.append(tag);
				}
				const body = element("div", "group-plan-body");
				body.append(who, editing === index ? taskEditor(step, index) : element("p", "group-plan-task", step.task));
				if (step.status === "failed" && step.failure) body.append(element("p", "failure", step.failure));
				const side = draft ? stepOps(index) : element("span", "group-plan-state", stepStates[step.status] ?? "");
				row.append(element("span", "group-plan-num", String(index + 1)), avatarOf(step.partner, step.avatar), body, side);
				return row;
			}

			function footer() {
				const foot = element("footer", "group-plan-foot");
				const hint = element("span", "group-plan-hint");
				const action = (label, task, fallback, style = "secondary") => button(label, () => void run(task, fallback), style);
				if (plan.status === "draft") {
					hint.textContent = "在群的工作区里依次执行，每步做完交给下一位";
					const start = action("开始", () => host.startGroupPlan(group.id, plan.id), "无法开始这份计划。", "primary");
					const reason = group?.blocked ?? (group?.running ? "群里还在进行，等结束后再开始。" : "");
					start.disabled = Boolean(reason);
					start.title = reason;
					// 自动安排的计划可以改为讨论：判断错了时伙伴们直接讨论原消息，不用重发。
					const discuss = plan.auto && action("改为讨论", () => host.discussGroupPlan(group.id, plan.id), "无法改为讨论。");
					if (discuss) {
						discuss.disabled = Boolean(reason);
						discuss.title = reason || "不分工了，伙伴们照常讨论这条消息";
					}
					foot.append(
						...[
							hint,
							discuss,
							action("取消", () => host.cancelGroupPlan(group.id, plan.id), "无法取消这份计划。"),
							start,
						].filter(Boolean),
					);
				} else if (plan.status === "running") {
					const done = plan.steps.findLastIndex((step) => step.status === "done");
					hint.textContent = done === -1 ? "每步做完把交接贴进群里" : `第 ${done + 1} 步交接已贴到群里`;
					foot.append(
						hint,
						action("停止", () => host.stopGroup(group.id), "无法停止分工。"),
					);
				} else if (plan.status === "paused") {
					hint.textContent = `第 ${at("failed") + 1} 步失败，看群里这一步的发言`;
					const resolve = (label, choice, style) =>
						action(label, () => host.resolveGroupPlan(group.id, plan.id, choice), "无法处理这一步。", style);
					foot.append(
						hint,
						resolve("重试这一步", "retry", "primary"),
						resolve("跳过", "skip", "secondary"),
						resolve("停止", "stop", "secondary"),
					);
				} else return undefined;
				return foot;
			}

			function draw() {
				card.dataset.status = plan.status;
				const head = element("header", "group-plan-head");
				head.append(
					avatarOf(plan.leader, plan.steps.find(({ partner }) => partner === plan.leader)?.avatar),
					element("strong", "", "分工计划"),
					element("span", "group-plan-meta", meta()),
				);
				if (plan.status === "revised" || plan.status === "cancelled") {
					head.append(element("span", "group-plan-brief", plan.summary));
					card.replaceChildren(head);
					return;
				}
				const parts = [head, element("p", "group-plan-summary", plan.summary)];
				if (plan.status === "draft" && plan.dirty)
					parts.push(
						element("p", "group-plan-warning", `工作区有 ${plan.dirty} 个未提交的改动，分工的改动会和它们混在一起。`),
					);
				const list = element("ol", "group-plan-steps");
				list.append(...plan.steps.map(stepRow));
				parts.push(list);
				const foot = footer();
				if (foot) parts.push(foot);
				card.replaceChildren(...parts);
			}

			return {
				node,
				dispose() {},
				update({ message }) {
					plan = message;
					const next = JSON.stringify([
						message,
						group?.running,
						group?.blocked,
						(group?.members ?? []).map(({ id: member, name, writeMode, avatar }) => [member, name, writeMode, avatar]),
					]);
					if (next === key || editing !== undefined) return;
					key = next;
					draw();
				},
			};
		}

		const thread = window.agentUI.thread(
			by("group-timeline"),
			scroll,
			{
				view(id) {
					const message = messages.find((item) => item.id === id);
					if (message?.kind === "plan") return planView(id);
					return message?.kind === "user" ? userView(id) : message?.kind === "round" ? roundView(id) : memberView(id);
				},
			},
			by("group-bottom"),
		);
		window.agentUI.bindComposer(prompt, send);

		/**
		 * 重绘群聊记录。
		 * @param {boolean} [follow] 是否强制贴底 @param {Set<string>} [changed] 只有这些发言变了（正文分片合并的一帧），缺省全部更新
		 * @returns {void}
		 */
		function render(follow = false, changed) {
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
				changed,
			);
			streamed.clear();
			streamedAll = false;
			syncStatus();
		}

		/** 读取中且还没有记录时显示「正在读取群聊…」；读完仍没有记录时显示成员与用法，免得面对一片空白。 */
		function syncStatus() {
			const empty = Boolean(group) && !messages.length;
			by("group-status").hidden = reading === undefined || !empty;
			const shown = empty && reading === undefined && loaded === group.id;
			intro.hidden = !shown;
			if (shown) paintIntro();
		}

		/** 空群的说明：成员（点头像即点名）与三句用法，成员、负责人或能不能发言变了才重画。@returns {void} */
		function paintIntro() {
			const key = JSON.stringify([
				group.members.map(({ id, name, avatar }) => [id, name, avatar]),
				group.leader,
				group.blocked,
			]);
			if (key === introKey) return;
			introKey = key;
			const people = element("div", "group-intro-members");
			for (const member of group.members) {
				const person = button("", () => insertMention(memberName(member.id)), "quiet group-intro-member");
				person.setAttribute("aria-label", `点名 ${member.name}`);
				person.disabled = Boolean(group.blocked);
				person.append(window.flowerPartnerAvatar.node(member), element("span", "", member.name));
				people.append(person);
			}
			const tips = element("ul", "group-intro-tips");
			tips.append(
				element("li", "", "直接说事情，伙伴们会一位一位接话，后说的能看到前面的回答。"),
				element("li", "", "点头像或输入 @，只让某位伙伴回答。"),
				element("li", "", `要几位配合完成时，点「安排分工」，由${leaderName()}拆成几步分给大家。`),
			);
			intro.replaceChildren(people, tips);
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
				loaded = id;
				render();
				// 有没有计划草稿决定输入框的提示与「安排分工」能否用。
				syncComposer();
			} catch (error) {
				if (reading === ticket) toast(errorText(error, "无法读取群聊记录。"), { tone: "error" });
			} finally {
				// 读完（含读失败）后收起「正在读取」：空群没有记录，render 时读取还没结束，要在这里再刷一次。
				if (reading === ticket) {
					reading = undefined;
					syncStatus();
				}
			}
		}

		/** 群聊记录里还没开始的计划：有它时输入框发的话是修改意见。 */
		const draftPlan = () => messages.findLast((message) => message.kind === "plan" && message.status === "draft");

		function syncComposer() {
			const reason = group?.blocked ?? "";
			blocked.hidden = !reason;
			blocked.textContent = reason;
			prompt.disabled = Boolean(reason);
			const empty = !prompt.value.trim();
			// 群里进行中且输入为空时发送键是停止键；有字时照常发出（讨论中插话、分工中补充）。
			const mode = window.agentUI.sendState({ text: prompt.value, running: Boolean(group?.running), busy: false });
			window.agentUI.paintSend(send, mode, mode === "stop" ? "停止这一轮" : "发送");
			send.disabled = mode === "stop" ? !group : !group || submitting || Boolean(reason) || empty;
			const draft = draftPlan();
			// 「安排分工」：没有进行中的轮次、没有草稿、输入框有字时可用，停用时写明原因。
			const divideReason = group?.running
				? "群里还在进行，等结束或停止后再安排分工。"
				: draft
					? "已有一份分工计划，请先开始或取消；在输入框写修改意见会让负责人重拟。"
					: empty
						? "先在输入框写要做的事，再交给负责人拆成几步。"
						: "";
			divide.disabled = !group || submitting || Boolean(reason) || Boolean(divideReason);
			divide.title = reason || divideReason || `交给负责人「${leaderName()}」拆成几步，每步交给一位伙伴`;
			prompt.placeholder =
				group?.mode === "plan" || group?.mode === "division"
					? "补充的话会带给分工里之后的每一步…"
					: draft
						? "写修改意见，负责人会重拟计划…"
						: "在群里说点什么，@ 点名某位伙伴…";
			const names = (ids) =>
				ids
					.map((id) => group.members.find((member) => member.id === id)?.name)
					.filter(Boolean)
					.join("、");
			const speaking = group?.speaking ? names([group.speaking]) : "";
			const next = group?.next?.length ? names(group.next) : "";
			const text = !group?.running
				? ""
				: group.mode === "judging"
					? `${leaderName()} 正在看要不要分工…`
					: group.mode === "division"
						? `${speaking || leaderName()} 正在拟计划…`
						: group.mode === "plan"
							? group.paused
								? "分工暂停：在计划卡上选择重试、跳过或停止"
								: speaking
									? `分工进行中：${speaking} 正在做`
									: "分工进行中…"
							: [speaking && `正在说：${speaking}`, next && `接下来：${next}`].filter(Boolean).join(" · ") || "正在安排发言…";
			turns.hidden = !text;
			if (turns.textContent !== text) turns.textContent = text;
		}

		/** 群里这位伙伴现在的名字，已退群时为空。@param {string} [id] 伙伴 ID @returns {string | undefined} 名字 */
		const memberName = (id) => group?.members.find((member) => member.id === id)?.name;

		const leaderName = () => group?.members.find((member) => member.id === group.leader)?.name ?? "负责人";

		/** 「@」补全：输入框里光标前的 @ 片段匹配成员名字与「所有人」。 */
		function mentionAt() {
			const caret = prompt.selectionStart ?? prompt.value.length;
			const found = /@([^\s@]{0,20})$/u.exec(prompt.value.slice(0, caret));
			return found && { start: found.index, query: found[1].toLocaleLowerCase(), end: caret };
		}

		/** 点名前要不要补空格：主进程把紧跟在字母、数字后的 @ 当成邮箱（group-turns.mjs 的 mentionsOf）。@param {number} at 插入位置 @returns {string} 空格或空 */
		const mentionGap = (at) => (/[\p{L}\p{N}_]$/u.test(prompt.value.slice(0, at)) ? " " : "");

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
					const member = group.members.find((item) => item.name === name);
					if (member) option.prepend(window.flowerPartnerAvatar.node(member));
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
			prompt.setRangeText(`${mentionGap(at.start)}@${name} `, at.start, at.end, "end");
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
			if (group) stored.schedule(draftKey(group.id), prompt.value);
		});
		prompt.addEventListener("blur", closeMention);
		/**
		 * 在光标处插入点名。
		 * @param {string} [name] 伙伴名字；不给时只插入「@」并弹出列表 @returns {void}
		 */
		function insertMention(name = "") {
			if (prompt.disabled) return;
			const caret = prompt.selectionStart ?? prompt.value.length;
			const mark = `${mentionGap(caret)}@${name ? `${name} ` : ""}`;
			prompt.setRangeText(mark, caret, prompt.selectionEnd ?? caret, "end");
			prompt.focus();
			prompt.dispatchEvent(new Event("input", { bubbles: true }));
		}
		by("group-mention-open").onclick = () => insertMention();
		/** 发出输入框的文字：普通发言或安排分工，成功后清空输入框并滚到底。 */
		async function submit(action, trigger, fallback) {
			const original = prompt.value;
			const text = original.trim();
			if (!group || !text || trigger.disabled) return;
			submitting = true;
			syncComposer();
			const id = group.id;
			// 受理前这段文字仍记在本群名下，没受理就退出也不丢。
			stored.save(draftKey(id), original);
			try {
				await action(id, text);
				// 发送期间切去别的群时不动那个群的输入框，只清掉原群此后没再改过的草稿。
				if (group?.id === id && prompt.value === original) prompt.value = "";
				else if (group?.id !== id && drafts.get(id) === original) drafts.delete(id);
				// 本机草稿与这个群输入框里现在的文字一致：已清空就删除，发送期间又打的字留着。
				const left = group?.id === id ? prompt.value : (drafts.get(id) ?? "");
				if (left.trim()) stored.save(draftKey(id), left);
				else stored.clear(draftKey(id));
				// 已切去别的群时不重读原群：重读会顶掉那个群正在进行的读取。
				if (group?.id !== id) return;
				await reload(id);
				render(true);
			} catch (error) {
				toast(errorText(error, fallback), { tone: "error" });
			} finally {
				submitting = false;
				syncComposer();
			}
		}
		send.onclick = () => {
			if (send.dataset.state !== "stop") void submit(host.sendGroup, send, "消息没有发出。");
			else if (group) void run(() => host.stopGroup(group.id), "无法停止这一轮。");
		};
		divide.onclick = () => void submit(host.divideGroup, divide, "没能交给负责人。");
		by("group-settings-open").onclick = (event) => group && settings(group.id, event.currentTarget);

		/** 进入或离开群聊：切换主区、移动审批卡与提问卡、保留各群的输入草稿。 */
		function enter(next) {
			const previous = group?.id;
			if (previous) drafts.set(previous, prompt.value);
			stored.flush();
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
				loaded = undefined;
				prompt.value = drafts.get(next.id) ?? stored.get(draftKey(next.id));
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
					const owner = messages.find((message) => message.kind === "member" && message.requestId === event.requestId);
					if (owner) streamed.add(owner.id);
					else streamedAll = true;
					if (!frame) frame = requestAnimationFrame(() => render(false, streamedAll ? undefined : new Set(streamed)));
				} else render();
				return true;
			},
			active: () => Boolean(group),
		};
	}

	window.createGroupChat = createGroupChat;
})();
