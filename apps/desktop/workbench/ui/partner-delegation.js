window.flowerDelegations = (() => {
	const { button, element, feedback, icon } = window.flowerUI;
	const activeStatuses = new Set(["queued", "running", "cancelling"]);

	/** 去掉 IPC 包装，只保留宿主给出的说明。@param {unknown} error 异常 @returns {string} 说明 */
	const reason = (error) =>
		error?.message?.replace(/^Error invoking remote method '[^']+': Error: /, "") || "操作未完成，请重试。";
	/** 中文时长，与会话工具步骤同一格式。@param {number} ms 毫秒 @returns {string} 如「1 分 20 秒」 */
	const duration = (ms) => window.agentUI.duration(ms);

	// 处理中的耗时每秒刷新；所有卡片共用一个计时器，节点离开文档（切换会话后视图重建）即移除。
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

	/**
	 * 从步骤目标「名字：交代的事首行」拆出伙伴：按当前伙伴的名字最长匹配，改名或删除后找不到时取第一个「：」之前。
	 * @param {string | undefined} target 步骤目标
	 * @param {{name: string}[]} partners 当前伙伴（state.partners）
	 * @returns {{partner?: object, name: string, task: string}} 伙伴、名字与交代的事
	 */
	function split(target, partners) {
		const text = target ?? "";
		const found = partners
			.filter(({ name }) => text === name || text.startsWith(`${name}：`))
			.sort((left, right) => right.name.length - left.name.length)[0];
		if (found) return { partner: found, name: found.name, task: text.slice(found.name.length + 1) };
		const index = text.indexOf("：");
		return index < 0 ? { name: text || "伙伴", task: "" } : { name: text.slice(0, index), task: text.slice(index + 1) };
	}

	/**
	 * 伙伴头像；伙伴已删除或改名时用名字的第一个字。
	 * @param {object | undefined} partner 伙伴摘要
	 * @param {string} name 名字
	 * @returns {HTMLElement} 头像
	 */
	function avatar(partner, name) {
		if (partner) return window.flowerPartnerAvatar.node(partner, "delegation-avatar");
		const node = element("span", "partner-avatar delegation-avatar delegation-initial", Array.from(name)[0] ?? "?");
		node.setAttribute("aria-hidden", "true");
		return node;
	}

	/**
	 * 一张往来卡片的状态，与工具步骤同一口径：结果回来前为处理中，之后按是否出错为已回复或未完成（附原因）；
	 * 发起这一轮已结束而步骤没有结果时，按这一轮的状态写已停止或已中断。
	 * @param {object} step ask_partner 步骤
	 * @param {object} record 发起这一轮的记录
	 * @returns {{state: string, text: string}} 状态与文字
	 */
	function stateOf(step, record) {
		if (!step.endedAt) {
			if (activeStatuses.has(record.status)) return { state: "running", text: "正在处理" };
			if (record.status === "interrupted") return { state: "stopped", text: "已中断" };
			return { state: "stopped", text: "已停止" };
		}
		if (step.isError) return { state: "failed", text: step.note || "未完成" };
		return { state: "done", text: "已回复" };
	}

	/**
	 * 等待说明：有还没回复的往来时，回复头写「等待「名字」回复」。
	 * @param {object[]} steps 这一轮的工具步骤
	 * @param {{name: string}[]} partners 当前伙伴
	 * @returns {string | undefined} 说明，没有等待中的往来时为空
	 */
	function waiting(steps, partners) {
		const pending = steps.filter(({ toolName, endedAt }) => toolName === "ask_partner" && !endedAt);
		if (!pending.length) return undefined;
		const names = [...new Set(pending.map(({ target }) => split(target, partners).name))];
		return `等待${names.map((name) => `「${name}」`).join("、")}回复`;
	}

	/**
	 * 卡片里的一次往来：头像、名字、交代的事、状态与耗时；处理中可以停止，随时可以查看过程。
	 * @param {object} actions open 打开右栏、stop 停止
	 * @returns {{node: HTMLElement, update(step: object, record: object, partners: object[]): void}} 行
	 */
	function row(actions) {
		const node = element("li", "delegation-row");
		const face = element("span", "delegation-face");
		const body = element("div", "delegation-body");
		const title = element("p", "delegation-title");
		const name = element("strong", "delegation-name");
		const task = element("span", "delegation-task");
		title.append(name, task);
		const meta = element("p", "delegation-meta");
		const note = element("p", "feedback delegation-note");
		note.setAttribute("role", "status");
		body.append(title, meta, note);
		const open = button("查看过程", (event) => actions.open(current.toolCallId, current.name, event.currentTarget));
		open.classList.add("quiet", "delegation-open");
		const stop = button("", () => void halt(), "quiet delegation-stop");
		stop.title = "停止";
		stop.append(icon("stop"));
		node.append(face, body, open, stop);
		let current;
		let faceKey = "";
		let busy = false;
		async function halt() {
			if (busy || !current) return;
			busy = true;
			stop.disabled = true;
			try {
				await actions.stop(current.toolCallId);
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
			update(step, record, partners) {
				const shown = split(step.target, partners);
				current = { toolCallId: step.toolCallId, name: shown.name };
				const key = JSON.stringify([shown.partner?.id, shown.partner?.avatar, shown.name]);
				if (key !== faceKey) {
					faceKey = key;
					face.replaceChildren(avatar(shown.partner, shown.name));
				}
				name.textContent = shown.name;
				task.textContent = shown.task;
				task.hidden = !shown.task;
				const { state, text } = stateOf(step, record);
				node.dataset.state = state;
				if (state === "running") {
					clock(meta, () => {
						meta.textContent = `${text} · ${duration(Date.now() - (step.startedAt ?? Date.now()))}`;
					});
				} else {
					clock(meta);
					meta.textContent = text;
				}
				open.setAttribute("aria-label", `查看「${shown.name}」的处理过程`);
				stop.setAttribute("aria-label", `停止「${shown.name}」这次处理`);
				stop.hidden = state !== "running";
			},
		};
	}

	/**
	 * 发起方回复里的往来卡片：这一轮每次交给伙伴一行，紧随工具步骤。
	 * @param {object} actions partners 当前伙伴、open 打开右栏「伙伴往来」、stop 停止对方这次处理
	 * @returns {{node: HTMLElement, update(record: object): void}} 卡片
	 */
	function card(actions) {
		const node = element("section", "delegation-card");
		node.setAttribute("aria-label", "交给伙伴");
		node.hidden = true;
		const list = element("ul", "delegation-rows");
		node.append(list);
		const rows = new Map();
		let previous = "";
		return {
			node,
			update(record) {
				const steps = (record.steps ?? []).filter(({ toolName }) => toolName === "ask_partner");
				const partners = actions.partners();
				const key = JSON.stringify([steps, record.status, partners.map(({ id, name, avatar: face }) => [id, name, face])]);
				if (key === previous) return;
				previous = key;
				node.hidden = !steps.length;
				for (const [id, view] of rows) {
					if (steps.some(({ toolCallId }) => toolCallId === id)) continue;
					clock(view.node.querySelector(".delegation-meta"));
					view.node.remove();
					rows.delete(id);
				}
				for (const [index, step] of steps.entries()) {
					if (!rows.has(step.toolCallId)) rows.set(step.toolCallId, row(actions));
					const view = rows.get(step.toolCallId);
					view.update(step, record, partners);
					// 只在顺序不符时移动：已在原位的行再次插入会先被移除，按钮会失去焦点。
					if (list.children[index] !== view.node) list.insertBefore(view.node, list.children[index] ?? null);
				}
			},
		};
	}

	/**
	 * 右栏的一轮往来：交代的事、工具步骤、思考、回复与没完成的原因。节点创建一次之后原位更新，流式文字逐片追加。
	 * @param {object} actions openLink 打开回复中的链接
	 * @returns {{node: HTMLElement, update(record: object, name: string): void}} 轮
	 */
	function roundView(actions) {
		const node = element("article", "delegation-round");
		const ask = element("div", "delegation-ask");
		const label = element("p", "delegation-ask-label");
		const text = element("p", "delegation-ask-text");
		ask.append(label, text);
		const steps = window.agentUI.toolSteps();
		const thought = window.agentUI.thinking();
		const reply = element("div", "message-text markdown-reply");
		const markdown = window.flowerMarkdown.view(reply, actions.openLink);
		const failure = element("p", "message-text message-error");
		node.append(ask, steps.node, thought.node, reply, failure);
		return {
			node,
			update(record, name) {
				node.dataset.status = record.status;
				// 发起者是 Flower 这类英文名时与中文之间留空格，与「Flower 已回答」等文案一致。
				const by = record.delegated?.by ?? window.flowerBrand.name;
				label.textContent = `${by}${/[A-Za-z0-9]$/.test(by) ? " " : ""}交给${name}`;
				text.textContent = record.input ?? "";
				const reasoning = record.status === "running" ? (record.reasoning ?? "") : "";
				steps.update(record.steps ?? [], record, reasoning ? "正在思考" : undefined);
				thought.update(reasoning, record.thinking);
				markdown.update(record.text ?? "");
				reply.hidden = !record.text;
				const failed =
					record.status === "cancelled"
						? "已停止。"
						: record.status === "interrupted"
							? "已中断。"
							: record.status === "failed"
								? (record.failure ?? "没有完成。")
								: "";
				failure.hidden = !failed;
				failure.textContent = failed;
			},
		};
	}

	/**
	 * 右栏「伙伴往来」：这条对话里与一位伙伴的全部往来，只能查看。打开时定位到所点的那一次；
	 * 运行事件原位追加，新一轮与终态再从宿主读取。
	 * @param {object} host 工作台受限接口
	 * @param {HTMLElement} root 右栏视图容器
	 * @param {object} actions openLink 打开回复中的链接
	 * @returns {object} 显示、隐藏与事件入口
	 */
	function view(host, root, actions) {
		const scroller = element("div", "delegation-scroll");
		const header = element("header", "delegation-view-head");
		const face = element("span", "delegation-face");
		const heading = element("div", "delegation-view-heading");
		const title = element("h3", "delegation-view-title");
		const meta = element("p", "delegation-view-meta");
		heading.append(title, meta);
		header.append(face, heading);
		const note = element("p", "delegation-view-note", "这里只能查看；要继续交代，请在对话里说。");
		const rounds = element("div", "delegation-rounds");
		const status = element("p", "feedback delegation-view-status");
		status.setAttribute("role", "status");
		scroller.append(header, note, rounds, status);
		root.replaceChildren(scroller);
		window.flowerUI.softScroll(scroller);
		let target;
		let thread;
		let visible = false;
		let stamp = 0;
		let timer;
		let frame;
		let history = [];
		const views = [];

		/** 是否停在底部附近：是则新内容到达后继续跟随。@returns {boolean} 是否跟随 */
		const atBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 48;

		/**
		 * 把读回的往来画到右栏。
		 * @param {string} [focus] 刚打开时要定位的请求 ID
		 * @returns {void}
		 */
		function paint(focus) {
			const follow = !focus && atBottom();
			title.textContent = target.name;
			meta.textContent = `本对话里的 ${history.length} 次往来`;
			while (views.length > history.length) views.pop().node.remove();
			for (const [index, record] of history.entries()) {
				if (!views[index]) {
					views[index] = roundView(actions);
					rounds.append(views[index].node);
				}
				views[index].update(record, target.name);
			}
			const index = focus ? history.findIndex(({ requestId }) => requestId === focus) : -1;
			if (index >= 0) views[index].node.scrollIntoView({ block: "start" });
			else if (follow) scroller.scrollTop = scroller.scrollHeight;
		}

		async function load(first = false) {
			if (!visible || !target) return;
			const current = ++stamp;
			try {
				const result = await host.delegationHistory(target.session, target.toolCallId);
				if (current !== stamp) return;
				feedback(status, "");
				thread = result.session;
				history = result.rows;
				if (first) face.replaceChildren(avatar(result.partner, target.name));
				paint(first ? result.requestId : undefined);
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

		/**
		 * 切换显示对象。
		 * @param {string} session 发起对话
		 * @param {string} toolCallId 卡片对应的工具调用
		 * @param {string} name 伙伴名字（卡片上显示的）
		 * @returns {void}
		 */
		function show(session, toolCallId, name) {
			const changed = target?.session !== session || target?.toolCallId !== toolCallId;
			target = { session, toolCallId, name };
			visible = true;
			if (changed) {
				thread = undefined;
				history = [];
				while (views.length) views.pop().node.remove();
				face.replaceChildren();
				title.textContent = name;
				meta.textContent = "";
				feedback(status, "正在读取往来记录…");
				scroller.scrollTop = 0;
			}
			void load(changed);
		}

		return {
			show,
			hide() {
				visible = false;
				stamp++;
			},
			/** 当前显示的往来所属的发起对话。@returns {string | undefined} 会话 ID */
			session: () => target?.session,
			/**
			 * 往来记录的事件到达：正在显示的那一轮原位追加，新一轮与终态再读宿主记录。推理预览以 type 为 reasoning 送入。
			 * @param {object} event 带 delegate 的运行事件
			 * @param {(record: object, event: object) => void} apply 事件归并，推理预览另有写入函数
			 * @returns {void}
			 */
			receive(event, apply) {
				if (!visible || !target || event.delegate.session !== target.session) return;
				if (thread && event.sessionId !== thread) return;
				const record = history.find(({ requestId }) => requestId === event.requestId);
				if (record && ["text_delta", "tool_started", "tool_result", "reasoning"].includes(event.type)) {
					apply(record, event);
					if (!frame)
						frame = requestAnimationFrame(() => {
							frame = undefined;
							if (visible && target) paint();
						});
					return;
				}
				refreshSoon();
			},
		};
	}

	return { card, view, waiting, split };
})();
