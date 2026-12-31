/**
 * 企业关卡遮罩：必装扩展失败时的阻断页（重试、导出诊断、退出）、等待企业组件加载、正在登录，
 * 以及待登录时的登录界面（策略指定的登录扩展经 ctx.views.replace({ view: "login" }) 提供，没提供时说明原因）。
 * 状态由主进程给（window.flower.gate 与推送 gate），开放时撤下；遮罩显示期间 #workbench 带 data-gate，右栏网页随之隐藏。
 * 开源版一直开放，什么都不显示。设计见任务 12-23-desktop-enterprise-ext 的 design.md 3.2。
 */
(() => {
	const by = (id) => document.getElementById(id);
	const dialog = by("gate");
	const title = by("gate-title");
	const detail = by("gate-detail");
	const problems = by("gate-problems");
	const login = by("gate-login");
	const actions = by("gate-actions");
	const retry = by("gate-retry");
	const quit = by("gate-quit");
	const feedback = by("gate-feedback");
	const host = window.flower.gate;
	const listeners = new Set();
	let view = { state: "open" };
	let user;

	// Esc 不能关掉关卡。
	dialog.addEventListener("cancel", (event) => event.preventDefault());

	/**
	 * 按状态画遮罩；身份变了通知侧栏与插件（ctx.on("identity")）。
	 * @param {{state: string, problems?: {name: string, reason: string}[], user?: object}} next 主进程给的关卡
	 */
	function apply(next) {
		view = next;
		const workbench = by("workbench");
		if (next.state === "open") {
			window.flowerExternal?.reveal();
			if (dialog.open) dialog.close();
			delete workbench.dataset.gate;
		} else {
			const blocked = next.state === "blocked";
			const locked = next.state === "locked";
			const product = window.flowerBrand.product;
			title.textContent = blocked
				? `企业组件 ${next.problems.map(({ name }) => `「${name}」`).join("、")} 未能加载`
				: locked
					? `登录 ${product}`
					: next.state === "checking"
						? "正在登录…"
						: "正在加载企业组件…";
			detail.textContent = blocked ? "请重试；仍然失败时导出诊断文件交给管理员。" : "";
			detail.hidden = !detail.textContent;
			problems.replaceChildren(
				...(blocked ? next.problems : []).map(({ name, reason }) =>
					window.flowerUI.element("li", "", `${name}：${reason}`),
				),
			);
			problems.hidden = !blocked;
			login.hidden = !locked;
			// 登录不上时也要能导出诊断：这时进不了设置里的诊断页。登录扩展没有提供登录界面时另给「退出」。
			actions.hidden = !blocked && !locked;
			retry.hidden = !blocked;
			quit.hidden = locked && Boolean(login.dataset.viewReplaced);
			if (!blocked) window.flowerUI.feedback(feedback, "");
			dialog.dataset.state = next.state;
			workbench.dataset.gate = next.state;
			if (!dialog.open) dialog.showModal();
		}
		const nextUser = next.state === "open" ? next.user : undefined;
		if (JSON.stringify(nextUser) === JSON.stringify(user)) return;
		user = nextUser;
		for (const listener of listeners) {
			try {
				listener(user);
			} catch (error) {
				console.warn("身份变化的监听出错", error);
			}
		}
		window.flowerPlugins.emit("identity", identity());
	}

	/** 页面能看到的身份：只有 user（令牌只在主进程与受信扩展里）。@returns {{user: object} | undefined} 身份 */
	function identity() {
		return user ? Object.freeze({ user: Object.freeze({ ...user }) }) : undefined;
	}

	/**
	 * 执行遮罩上的按钮操作，失败写在状态行里。
	 * @param {() => Promise<unknown>} action 操作 @returns {() => Promise<void>} 点击处理
	 */
	const run = (action) => async () => {
		window.flowerUI.feedback(feedback, "");
		try {
			await action();
		} catch (error) {
			window.flowerUI.feedback(feedback, String(error?.message ?? error), "error");
		}
	};
	retry.addEventListener(
		"click",
		run(async () => {
			retry.disabled = true;
			try {
				await window.flower.extensions.retry();
			} finally {
				retry.disabled = false;
			}
		}),
	);
	by("gate-export").addEventListener(
		"click",
		run(async () => {
			const path = await window.flower.exportDiagnostics();
			if (path) window.flowerUI.feedback(feedback, `已导出到 ${path}`);
		}),
	);
	quit.addEventListener("click", run(host.quit));

	// 登录界面的视图位：数据是产品名，登录扩展的 render 可用来写标题。登录扩展的页面部分晚于关卡状态到达时，
	// 登记或注销后按当前状态重画（有没有登录界面决定是否显示「退出」）。
	window.flowerViews.refresh("login", { product: window.flowerBrand.product });
	new MutationObserver(() => apply(view)).observe(login, { attributes: true, attributeFilter: ["data-view-replaced"] });
	// 有关卡的企业版先盖上遮罩，等主进程给出状态（工作台不闪现）；开源版不盖。
	if (window.flower.policy?.gate) apply({ state: "loading" });
	window.flower.subscribe((message) => {
		if (message?.kind === "gate") apply(message.gate);
	});
	void host
		.state()
		.then(apply)
		.catch((error) => console.warn("关卡状态读取失败", error));

	window.flowerGate = Object.freeze({
		/** 当前关卡状态。@returns {string} blocked、loading、checking、locked 或 open */
		state: () => view.state,
		identity,
		/**
		 * 身份变化时通知（登录、换人、退出）；登记时先按当前身份调用一次。
		 * @param {(user: object | undefined) => void} listener 监听 @returns {() => void} 取消
		 */
		subscribe(listener) {
			listeners.add(listener);
			listener(user);
			return () => listeners.delete(listener);
		},
		/** 退出登录（侧栏的用户菜单）。@returns {Promise<void>} */
		signOut: () => host.signOut(),
	});
})();
