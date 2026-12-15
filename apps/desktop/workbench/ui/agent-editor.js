(() => {
	/**
	 * 「技能与扩展」页内置子代理的模型表单和运行策略。视图切换、面包屑与返回位置由技能页负责。
	 * 内置角色只能改模型；提示词只读，改过的可以恢复默认。个人与工作区角色不在 Flower 里编辑。
	 * @param host 工作台受限接口
	 * @param {object} actions 技能页回调
	 * @param {() => object | undefined} actions.selected 当前会话或草稿，没有时为 undefined
	 * @param {() => object[]} actions.services 模型库里的服务商（含各自模型）
	 * @param {(saved?: object) => void} actions.done 表单保存（带结果）或放弃后返回
	 * @returns {{edit(agent: object): void, dirty(): boolean, showRuntime(runtime?: object): void}} 表单与运行策略入口
	 */
	function createAgentEditor(host, { selected, services, done }) {
		const { feedback, toggle } = window.flowerUI;
		const by = (id) => document.getElementById(id);
		const form = by("agent-form");
		const prompt = by("agent-prompt");
		const promptHint = by("agent-prompt-hint");
		const model = by("agent-model");
		const status = by("agent-form-status");
		const reset = by("agent-reset");
		const errorMessage = (error) =>
			String(error?.message ?? error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
		/**
		 * 原生 select 换成主题下拉；行标签指向新的触发按钮，点标签时焦点落在下拉上。
		 * @param {HTMLSelectElement} field 原生 select
		 * @param {string} label 无障碍名称
		 * @returns {() => void} 重绘
		 */
		const mirror = (field, label) => {
			const redraw = window.flowerSelect.mirror(field, label);
			const row = document.querySelector(`label[for="${field.id}"]`);
			if (row) row.htmlFor = `${field.id}-choice`;
			return redraw;
		};
		const redrawModel = mirror(model, "模型");
		// 正在编辑的内置角色详情。
		let editing;
		// 点了「恢复默认提示词」、尚未保存。
		let resetting = false;
		// 打开表单时的字段，与当前不同且未保存时离开前先确认。
		let snapshot = "";

		const on = (node) => node.getAttribute("aria-checked") === "true";
		const fields = () => JSON.stringify([model.value, resetting]);
		const modelValue = (ref) => (ref ? JSON.stringify([ref.serviceId, ref.modelId]) : "");

		/** 模型下拉：跟随主会话，再按服务商列出模型；已删除的所选模型仍列出并标明，保存时原样保留。@param {object} [current] 所选模型 */
		function fillModels(current) {
			const options = [new Option("跟随主会话", "")];
			for (const service of services())
				for (const { id } of service.models ?? [])
					options.push(new Option(`${service.name} · ${id}`, modelValue({ serviceId: service.id, modelId: id })));
			const value = modelValue(current);
			if (value && !options.some((option) => option.value === value))
				options.push(new Option(`${current.modelId}（已不存在，改用当前模型）`, value));
			model.replaceChildren(...options);
			model.value = value;
			redrawModel();
		}

		/** 提示词说明：改过的提示词标明可以恢复默认，点了恢复后标明保存才生效。 */
		function showPrompt() {
			prompt.value = resetting ? (editing.defaultPrompt ?? "") : (editing.prompt ?? "");
			promptHint.textContent = resetting
				? "保存后改回默认提示词，从下一条消息起生效。"
				: editing.promptOverridden
					? "提示词改过，内置子代理的提示词不能再修改，可以恢复默认。"
					: "内置子代理的提示词不能修改。";
			reset.hidden = !editing.promptOverridden || resetting;
		}

		/**
		 * 填写内置角色的模型与提示词。
		 * @param {object} agent 内置角色详情
		 * @returns {void}
		 */
		function edit(agent) {
			editing = agent;
			resetting = false;
			form.reset();
			fillModels(agent.model);
			showPrompt();
			feedback(status, "");
			form.hidden = false;
			snapshot = fields();
			model.focus();
		}

		reset.onclick = () => {
			resetting = true;
			showPrompt();
			model.focus();
		};
		by("agent-cancel").onclick = () => void window.flowerManagement.back(() => done());
		form.addEventListener("submit", async (event) => {
			event.preventDefault();
			const submit = form.querySelector("[type=submit]");
			if (submit.disabled) return;
			submit.disabled = true;
			feedback(status, "");
			const [serviceId, modelId] = model.value ? JSON.parse(model.value) : [];
			try {
				const saved = await host.updateAgent(selected()?.id, editing.ref, {
					model: serviceId ? { serviceId, modelId } : null,
					...(resetting && { resetPrompt: true }),
				});
				snapshot = fields();
				done(saved);
			} catch (error) {
				feedback(status, errorMessage(error), "error");
			} finally {
				submit.disabled = false;
			}
		});

		// 运行策略即改即存：任一项变化就整份保存，失败时退回上次保存的值。
		const concurrent = by("agent-concurrent");
		const timeout = by("agent-timeout");
		const background = toggle("允许后台运行", true);
		background.setAttribute("aria-labelledby", "agent-background-label");
		background.removeAttribute("aria-label");
		by("agent-background-slot").append(background);
		const redrawConcurrent = mirror(concurrent, "同时运行");
		const redrawTimeout = mirror(timeout, "单批超时");
		const runtimeStatus = by("agent-runtime-status");
		let saved;

		/** 按保存的运行策略填写。@param {object} [runtime] 运行策略 */
		function showRuntime(runtime) {
			if (runtime) saved = runtime;
			if (!saved) return;
			concurrent.value = String(saved.maxConcurrent);
			timeout.value = String(saved.timeoutMinutes);
			background.setAttribute("aria-checked", String(saved.background));
			redrawConcurrent();
			redrawTimeout();
		}

		async function saveRuntime() {
			feedback(runtimeStatus, "");
			try {
				saved = await host.setAgentRuntime({
					maxConcurrent: Number(concurrent.value),
					timeoutMinutes: Number(timeout.value),
					background: on(background),
				});
				feedback(runtimeStatus, "已保存，从下一条消息起生效。");
			} catch (error) {
				feedback(runtimeStatus, errorMessage(error), "error");
				showRuntime();
			}
		}
		concurrent.addEventListener("change", () => void saveRuntime());
		timeout.addEventListener("change", () => void saveRuntime());
		background.addEventListener("change", () => void saveRuntime());

		return { edit, dirty: () => !form.hidden && fields() !== snapshot, showRuntime };
	}

	window.createAgentEditor = createAgentEditor;
})();
