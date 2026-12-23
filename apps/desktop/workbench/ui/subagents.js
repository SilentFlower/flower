window.flowerSubagents = (() => {
	const { button, element, feedback, icon } = window.flowerUI;
	const roles = { scout: "调研", reviewer: "核对", worker: "执行" };
	const states = {
		queued: "排队中",
		running: "运行中",
		succeeded: "已完成",
		failed: "未完成",
		cancelled: "已停止",
		interrupted: "已中断",
		timed_out: "已超时",
	};
	const live = new Set(["queued", "running"]);
	// 有结论的终态才提示待交付；停止和中断只会告知状态，界面以续跑为主。
	const outcomes = new Set(["succeeded", "failed", "timed_out"]);

	/** 角色中文名，未知角色原样显示。@param {string} role 角色名 @returns {string} 中文名 */
	const roleName = (role) => roles[role] ?? role;
	/** 子代理的展示名：标题，缺省时取任务开头。@param {object} row 子代理行 @returns {string} 名称 */
	const nameOf = (row) => row.title || row.task.split("\n")[0].slice(0, 60) || "子代理";
	/** 去掉 IPC 包装，只保留宿主给出的说明。@param {unknown} error 异常 @returns {string} 说明 */
	const reason = (error) =>
		error?.message?.replace(/^Error invoking remote method '[^']+': Error: /, "") || "操作未完成，请重试。";
	/** 中文时长，与会话工具步骤同一格式。@param {number} ms 毫秒 @returns {string} 如「1 分 20 秒」 */
	const duration = (ms) => window.agentUI.duration(ms);

	// 运行中的耗时每秒刷新。所有显示耗时的节点共用一个计时器，节点离开文档（切换会话后视图重建）即移除。
	const clocks = new Map();
	let ticker;
	function tick() {
		for (const [node, render] of clocks) {
			if (node.isConnected) render();
			else clocks.delete(node);
		}
		if (!clocks.size) {
			clearInterval(ticker);
			ticker = undefined;
		}
	}
	/**
	 * 登记或取消每秒刷新的文字。
	 * @param {HTMLElement} node 显示耗时的节点
	 * @param {() => void} [render] 刷新函数，缺省表示停止刷新
	 * @returns {void}
	 */
	function clock(node, render) {
		if (!render) {
			clocks.delete(node);
			return;
		}
		clocks.set(node, render);
		render();
		ticker ??= setInterval(tick, 1000);
	}

	/** 状态图标：运行中转圈、完成对勾、失败叹号、停止方块，样式按自身的 data-status 切换。@returns {HTMLElement} 图标 */
	function statusMark() {
		const node = element("span", "subagent-mark");
		node.setAttribute("aria-hidden", "true");
		node.append(icon("check"));
		return node;
	}

	/**
	 * 父回复里的一行子代理：状态图标、角色、名称、状态与耗时，运行中显示当前步骤，结束后显示结果。
	 * 插话与续跑在右栏记录里进行，这里只保留停止，避免每行常驻多组按钮。
	 * @param {object} actions 打开记录与提交控制
	 * @returns {{node: HTMLElement, update(row: object, progress?: string, startedAt?: number): void}} 行
	 */
	function summaryRow(actions) {
		const node = element("li", "subagent-row");
		const head = element("div", "subagent-row-head");
		const mark = statusMark();
		const name = element("span", "subagent-name");
		const badge = element("span", "subagent-role");
		const open = button("", (event) => actions.open(row.childId, event.currentTarget), "quiet subagent-open");
		open.append(badge, name);
		const mode = element("span", "subagent-mode", "后台");
		// 主代理派发时选的推理档位，与「后台」标签同样式。
		const thinking = element("span", "subagent-thinking");
		const meta = element("span", "subagent-meta");
		const stop = button("", () => void halt(), "quiet subagent-stop");
		stop.title = "停止";
		stop.append(icon("stop"));
		head.append(mark, open, mode, thinking, meta, stop);
		const detail = element("p", "subagent-detail");
		// 中途汇报：最近几条进度与提问，提问另行标出。
		const reports = element("ul", "subagent-reports");
		const pending = element("p", "subagent-pending", `结果将在下次发消息时交给 ${window.flowerBrand.name}`);
		const note = element("p", "feedback subagent-note");
		note.setAttribute("role", "status");
		node.append(head, detail, reports, pending, note);
		let row;
		let busy = false;
		async function halt() {
			if (busy || !row) return;
			busy = true;
			stop.disabled = true;
			try {
				await actions.control({ action: "stop", childId: row.childId });
				feedback(note, "");
			} catch (error) {
				feedback(note, reason(error), "error");
			} finally {
				busy = false;
				stop.disabled = false;
			}
		}
		return {
			node,
			update(next, progress, startedAt) {
				row = next;
				node.dataset.status = row.status;
				mark.dataset.status = row.status;
				badge.textContent = roleName(row.role);
				name.textContent = nameOf(row);
				const label = `${roleName(row.role)}子代理「${nameOf(row)}」`;
				open.setAttribute("aria-label", `查看${label}的完整记录`);
				stop.setAttribute("aria-label", `停止${label}`);
				stop.hidden = !live.has(row.status);
				mode.hidden = row.mode !== "background";
				thinking.hidden = !row.thinking;
				if (row.thinking) thinking.textContent = `思考 ${actions.effortName?.(row.thinking) ?? row.thinking}`;
				const state = row.waiting ? "等待前置步骤" : (states[row.status] ?? row.status);
				// 结束的子代理可能续跑过，创建到结束的间隔不等于运行时长，只有运行中才计时。
				if (row.status === "running") {
					const from = startedAt ?? row.createdAt;
					clock(meta, () => {
						meta.textContent = `${state} · ${duration(Date.now() - from)}`;
					});
				} else {
					clock(meta);
					meta.textContent = state;
				}
				const text = live.has(row.status) ? (progress ?? "") : row.failure || row.result;
				detail.textContent = text ?? "";
				detail.hidden = !text;
				reports.replaceChildren(
					...(row.reports ?? []).map(({ kind, text: said }) => {
						const item = element("li", `subagent-report${kind === "question" ? " question" : ""}`);
						item.append(element("strong", "", kind === "question" ? "提问" : "汇报"), element("span", "", said));
						return item;
					}),
				);
				reports.hidden = !row.reports?.length;
				pending.hidden = row.mode !== "background" || row.delivered || !outcomes.has(row.status);
			},
		};
	}

	/**
	 * 父回复内的子代理卡片与回复头的带入标签。只显示本轮派发的子代理；派生会话没有记录时不显示卡片。
	 * @param {object} actions rows 当前会话的子代理、progress 运行中的步骤、startedAt 本轮开始时刻、open 打开右栏记录、control 提交控制、effortName 推理档位的名称
	 * @returns {{node: HTMLElement, delivered: HTMLElement, update(record: object): void}} 卡片与标签
	 */
	function card(actions) {
		const node = element("section", "subagent-card");
		node.setAttribute("aria-label", "子代理");
		node.hidden = true;
		const list = element("ul", "subagent-rows");
		node.append(list);
		const delivered = element("details", "subagent-delivered");
		delivered.hidden = true;
		const summary = element("summary");
		const results = element("ul");
		delivered.append(summary, results);
		const rows = new Map();
		let previous = "";
		let previousBrought = "";
		return {
			node,
			delivered,
			update(record) {
				const calls = new Set(
					(record.steps ?? []).filter(({ toolName }) => toolName === "subagent").map(({ toolCallId }) => toolCallId),
				);
				const all = actions.rows();
				const mine = all.filter(({ toolCallId }) => calls.has(toolCallId));
				const progress = mine.map(({ childId }) => actions.progress(childId));
				const starts = mine.map(({ childId }) => actions.startedAt(childId));
				const brought = (record.subagentResults ?? []).map(
					(id) => all.find(({ childId }) => childId === id) ?? { childId: id },
				);
				const labels = brought.map((row) => (row.role ? `${roleName(row.role)} · ${nameOf(row)}` : "子代理"));
				const key = JSON.stringify([mine, progress, starts]);
				if (key !== previous) {
					previous = key;
					node.hidden = !mine.length;
					for (const [id, view] of rows) {
						if (mine.some(({ childId }) => childId === id)) continue;
						view.node.remove();
						rows.delete(id);
					}
					for (const [index, row] of mine.entries()) {
						if (!rows.has(row.childId)) rows.set(row.childId, summaryRow(actions));
						const view = rows.get(row.childId);
						view.update(row, progress[index], starts[index]);
						// 只在顺序不符时移动：已在原位的行再次插入会先被移除，按钮会失去焦点。
						if (list.children[index] !== view.node) list.insertBefore(view.node, list.children[index] ?? null);
					}
				}
				// 带入列表只在名称变化时重建，其他子代理的进度更新不打断其中按钮的焦点。
				const broughtKey = JSON.stringify([brought.map(({ childId }) => childId), labels]);
				if (broughtKey === previousBrought) return;
				previousBrought = broughtKey;
				delivered.hidden = !brought.length;
				summary.textContent = `已带入 ${brought.length} 个子代理结果`;
				results.replaceChildren(
					...brought.map((row, index) => {
						const item = element("li");
						item.append(button(labels[index], (event) => actions.open(row.childId, event.currentTarget), "quiet"));
						return item;
					}),
				);
			},
		};
	}

	/** 续跑轮的说明。未成功的子代理续跑时运行时把原任务一并送入，记录里只显示续跑说明。@param {string} input 该轮输入 @returns {string} 说明 */
	function resumeNote(input) {
		const marker = "\n\n续跑说明：\n";
		const index = input.indexOf(marker);
		return index < 0 ? input : input.slice(index + marker.length);
	}

	/**
	 * 右栏一轮记录：工具步骤、插话、回复、失败原因与交付文件。节点创建一次，之后原位更新，
	 * 这样流式文字可以逐片追加，工具步骤的展开状态也不会因刷新丢失。
	 * @param {object} actions preview 预览交付文件、openLink 打开回复中的链接
	 * @returns {{node: HTMLElement, update(record: object, index: number): void}} 轮
	 */
	function roundView(actions) {
		const node = element("article", "subagent-round");
		const input = element("p", "subagent-round-input");
		const inputText = element("span");
		input.append(element("span", "steer-label", "续跑"), inputText);
		const steps = window.agentUI.toolSteps();
		const steers = element("div", "subagent-steers");
		// 工具之间模型在思考时显示最新一句推理，让运行中的记录不像停住。
		const thought = window.agentUI.thinking();
		const text = element("div", "message-text markdown-reply");
		const markdown = window.flowerMarkdown.view(text, actions.openLink);
		const failure = element("p", "message-text message-error");
		const files = element("div", "subagent-files-block");
		node.append(input, steps.node, steers, text, thought.node, failure, files);
		let steerKey = "";
		let fileKey = "";
		return {
			node,
			update(record, index) {
				node.dataset.status = record.status;
				// 第一轮的输入就是任务原文，已在顶部显示。
				input.hidden = index === 0;
				if (index > 0) inputText.textContent = resumeNote(record.input ?? "");
				const reasoning = record.status === "running" ? (record.reasoning ?? "") : "";
				steps.update(record.steps ?? [], record, reasoning ? "正在思考" : undefined);
				thought.update(reasoning, record.thinking);
				const nextSteers = JSON.stringify((record.steers ?? []).map(({ input }) => input));
				if (nextSteers !== steerKey) {
					steerKey = nextSteers;
					steers.replaceChildren(
						...(record.steers ?? []).map((steer) => {
							const bubble = element("p", "subagent-steer");
							bubble.append(element("span", "steer-label", "插话"), element("span", "", steer.input));
							return bubble;
						}),
					);
				}
				markdown.update(record.text ?? "");
				text.hidden = !record.text;
				failure.hidden = !record.failure;
				failure.textContent = record.failure ?? "";
				const nextFiles = JSON.stringify(record.artifacts ?? []);
				if (nextFiles !== fileKey) {
					fileKey = nextFiles;
					const list = element("ul", "subagent-files");
					for (const path of record.artifacts ?? []) {
						const item = element("li");
						item.append(
							button(`预览 ${path.split(/[\\/]/).at(-1)}`, (event) => actions.preview(path, event.currentTarget), "quiet"),
						);
						list.append(item);
					}
					files.replaceChildren(...(record.artifacts?.length ? [element("h4", "", "交付文件"), list] : []));
				}
			},
		};
	}

	/**
	 * 右栏的子代理：先列出本会话全部子代理，点进去是单个子代理的完整记录。
	 * 记录按事件原位追加（流式文字、工具步骤），新一轮与终态再从宿主读取；底部输入框运行中插话、结束后续跑。
	 * @param {object} host 工作台受限接口
	 * @param {HTMLElement} root 右栏视图容器
	 * @param {object} actions preview 预览交付文件、openLink 打开回复中的链接
	 * @returns {object} 显示、隐藏与事件入口
	 */
	function view(host, root, actions) {
		const scroller = element("div", "subagent-scroll");
		const listPane = element("section", "subagent-list-pane");
		const groups = element("div", "subagent-groups");
		listPane.append(element("h3", "subagent-list-title", "本会话的子代理"), groups);
		const detailPane = element("section", "subagent-detail-pane");
		const header = element("header", "subagent-view-head");
		const back = button("", () => show(target.session), "quiet subagent-back");
		back.append(icon("back"));
		back.title = "全部子代理";
		back.setAttribute("aria-label", "返回本会话的全部子代理");
		const mark = statusMark();
		const badge = element("span", "subagent-role");
		const title = element("h3", "subagent-view-title");
		const stop = button("", () => void send({ action: "stop" }, "已停止。"), "quiet subagent-view-stop");
		stop.append(icon("stop"), element("span", "", "停止"));
		header.append(back, mark, badge, title, stop);
		const meta = element("p", "subagent-view-meta");
		const task = element("div", "subagent-task-block");
		const taskText = element("p", "subagent-task");
		const more = button("展开全文", () => {
			const open = task.toggleAttribute("data-open");
			more.textContent = open ? "收起" : "展开全文";
		});
		more.classList.add("subagent-task-more");
		task.append(taskText, more);
		const rounds = element("div", "subagent-rounds");
		const status = element("p", "feedback subagent-view-status");
		status.setAttribute("role", "status");
		detailPane.append(header, meta, task, rounds, status);
		scroller.append(listPane, detailPane);
		const footer = element("form", "subagent-composer");
		const input = element("textarea");
		input.rows = 2;
		input.maxLength = 16000;
		// 与主输入框一致的圆形发送按钮，名称随状态在「插话」「续跑」之间切换。
		const submit = element("button", "button icon-button send");
		submit.type = "submit";
		submit.append(icon("up"));
		const note = element("p", "feedback subagent-note");
		note.setAttribute("role", "status");
		const field = element("div", "subagent-composer-field");
		field.append(input, submit);
		footer.append(note, field);
		root.replaceChildren(scroller, footer);
		window.flowerUI.softScroll(scroller);
		let target;
		let visible = false;
		let stamp = 0;
		let timer;
		let frame;
		let row;
		let history = [];
		let busy = false;
		const views = [];

		/** 是否停在底部附近：是则新内容到达后继续跟随。@returns {boolean} 是否跟随 */
		const atBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 48;

		/** 状态与耗时：运行中按本轮开始计时，结束后合计每轮耗时。@returns {string} 如「运行中 · 1 分 20 秒 · 18 步」 */
		function metaText() {
			const parts = [states[row.status] ?? row.status];
			if (row.status === "running") parts.push(duration(Date.now() - (history.at(-1)?.startedAt ?? row.createdAt)));
			else {
				const spent = history.reduce(
					(sum, { startedAt, endedAt }) => sum + (startedAt && endedAt ? endedAt - startedAt : 0),
					0,
				);
				if (spent) parts.push(`耗时 ${duration(spent)}`);
			}
			const count = history.reduce((sum, { steps }) => sum + (steps?.length ?? 0), 0);
			if (count) parts.push(`${count} 步`);
			if (row.mode === "background") parts.push("后台");
			return parts.join(" · ");
		}

		function paintComposer() {
			const running = row?.status === "running";
			const queued = row?.status === "queued";
			input.disabled = !row || queued || busy;
			submit.disabled = !row || queued || busy;
			submit.title = running ? "插话" : "续跑";
			submit.setAttribute("aria-label", submit.title);
			input.placeholder = queued
				? "排队中，开始运行后可以插话"
				: running
					? "插话：补充或纠正要求，Enter 发送"
					: "续跑说明，例如：继续完成剩余部分";
			input.setAttribute("aria-label", row ? `${running ? "插话" : "续跑"}：${nameOf(row)}` : "子代理说明");
			stop.hidden = !row || !live.has(row.status);
			stop.disabled = busy;
		}

		/** 把当前子代理的记录画到详情页。@param {boolean} first 是否刚切到这个子代理 @returns {void} */
		function paintDetail(first) {
			const follow = !first && atBottom();
			mark.dataset.status = row.status;
			badge.textContent = roleName(row.role);
			title.textContent = nameOf(row);
			if (row.status === "running") {
				clock(meta, () => {
					meta.textContent = metaText();
				});
			} else {
				clock(meta);
				meta.textContent = metaText();
			}
			if (taskText.textContent !== row.task) {
				taskText.textContent = row.task;
				task.removeAttribute("data-open");
				more.textContent = "展开全文";
			}
			while (views.length > history.length) views.pop().node.remove();
			for (const [index, record] of history.entries()) {
				if (!views[index]) {
					views[index] = roundView(actions);
					rounds.append(views[index].node);
				}
				views[index].update(record, index);
			}
			// 任务原文超过三行才提供展开。
			more.hidden = !task.hasAttribute("data-open") && taskText.scrollHeight <= taskText.clientHeight + 1;
			paintComposer();
			// 刚打开运行中的子代理时直接看最新进展；已结束的从任务开头读起。
			if (first) scroller.scrollTop = live.has(row.status) ? scroller.scrollHeight : 0;
			else if (follow) scroller.scrollTop = scroller.scrollHeight;
		}

		function paintList(rows) {
			const sections = [
				["运行中", rows.filter(({ status }) => live.has(status))],
				["已结束", rows.filter(({ status }) => !live.has(status))],
			].filter(([, items]) => items.length);
			if (!sections.length) {
				groups.replaceChildren(element("p", "subagent-empty", "本会话还没有子代理。"));
				return;
			}
			groups.replaceChildren(
				...sections.map(([label, items]) => {
					const group = element("section", "subagent-group");
					const list = element("ul", "subagent-list");
					for (const item of items) {
						const entry = element("li", "subagent-list-item");
						entry.dataset.status = item.status;
						const open = button("", () => show(target.session, item.childId), "quiet subagent-list-open");
						const itemMark = statusMark();
						itemMark.dataset.status = item.status;
						open.append(
							itemMark,
							element("span", "subagent-role", roleName(item.role)),
							element("span", "subagent-name", nameOf(item)),
							element("span", "subagent-meta", states[item.status] ?? item.status),
						);
						open.setAttribute("aria-label", `查看${roleName(item.role)}子代理「${nameOf(item)}」`);
						entry.append(open);
						list.append(entry);
					}
					group.append(element("h4", "", label), list);
					return group;
				}),
			);
		}

		async function load(first = false) {
			if (!visible || !target) return;
			const current = ++stamp;
			try {
				const rows = await host.subagents(target.session);
				const next = target.childId ? await host.subagentHistory(target.session, target.childId) : [];
				if (current !== stamp) return;
				feedback(status, "");
				if (!target.childId) {
					paintList(rows);
					return;
				}
				row = rows.find(({ childId }) => childId === target.childId);
				if (!row) throw new Error("这个子代理已不在当前会话中。");
				history = next;
				paintDetail(first);
			} catch (error) {
				if (current === stamp) feedback(status, reason(error), "error");
			}
		}

		function refreshSoon() {
			if (!visible || timer) return;
			timer = setTimeout(() => {
				timer = undefined;
				void load();
			}, 200);
		}

		async function send(fields, done) {
			if (busy || !row) return;
			busy = true;
			paintComposer();
			try {
				await host.controlSubagent(target.session, { ...fields, childId: row.childId });
				feedback(note, done);
				if (fields.action !== "stop") input.value = "";
			} catch (error) {
				feedback(note, reason(error), "error");
			} finally {
				busy = false;
				paintComposer();
				refreshSoon();
			}
		}

		footer.addEventListener("submit", (event) => {
			event.preventDefault();
			const message = input.value.trim();
			if (!message || !row) return input.focus();
			if (row.status === "running") void send({ action: "steer", steerId: crypto.randomUUID(), message }, "插话已发送。");
			else void send({ action: "resume", message }, "已开始续跑。");
		});
		input.addEventListener("keydown", (event) => {
			if (event.isComposing || event.key !== "Enter" || event.shiftKey) return;
			event.preventDefault();
			footer.requestSubmit();
		});

		/** 切换显示对象：只给父会话时列出全部子代理。@param {string} session 父会话 @param {string} [childId] 子会话 @returns {void} */
		function show(session, childId) {
			const changed = target?.session !== session || target?.childId !== childId;
			target = { session, childId };
			visible = true;
			if (changed) {
				row = undefined;
				history = [];
				while (views.length) views.pop().node.remove();
				clock(meta);
				feedback(note, "");
				input.value = "";
				feedback(status, childId ? "正在读取子代理记录…" : "");
				listPane.hidden = Boolean(childId);
				detailPane.hidden = !childId;
				footer.hidden = !childId;
				scroller.scrollTop = 0;
			}
			void load(changed);
		}

		return {
			show,
			hide() {
				visible = false;
				stamp++;
				clock(meta);
			},
			/** 当前显示的子代理所属父会话。@returns {string | undefined} 父会话 ID */
			session: () => target?.session,
			/**
			 * 子会话事件到达：正在显示的那一轮原位追加，新一轮与终态再读宿主记录；列表页只在状态变化时刷新。
			 * 推理预览以 type 为 reasoning 的事件送入，只更新内存中的记录。
			 * @param {object} event 带 parent 的运行事件
			 * @param {(record: object, event: object) => void} apply 与会话时间线相同的事件归并，推理预览另有写入函数
			 * @returns {void}
			 */
			receive(event, apply) {
				if (!visible || !target || event.parent.sessionId !== target.session) return;
				if (!target.childId) {
					if (!["text_delta", "tool_started", "tool_result", "reasoning"].includes(event.type)) refreshSoon();
					return;
				}
				if (event.sessionId !== target.childId) return;
				const record = history.find(({ requestId }) => requestId === event.requestId);
				// 宿主记录与事件按同一顺序送达，读回的记录已包含此前的事件，之后的事件直接追加。
				if (record && ["text_delta", "tool_started", "tool_result", "steered", "reasoning"].includes(event.type)) {
					apply(record, event);
					if (!frame)
						frame = requestAnimationFrame(() => {
							frame = undefined;
							if (row) paintDetail(false);
						});
					return;
				}
				refreshSoon();
			},
		};
	}

	return { card, view, roleName, states };
})();
