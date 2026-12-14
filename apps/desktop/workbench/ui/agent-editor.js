(() => {
	/**
	 * 「技能与扩展」页的子代理表单（新建与编辑）和运行策略。视图切换、面包屑与返回位置由技能页负责。
	 * 内置角色只能改提示词与模型；其余还能改名称、说明、工具范围，新建时选保存到个人或当前工作区。
	 * @param host 工作台受限接口
	 * @param {object} actions 技能页回调
	 * @param {() => object | undefined} actions.selected 当前会话或草稿，没有时为 undefined
	 * @param {() => object[]} actions.services 模型库里的服务商（含各自模型）
	 * @param {(saved?: object) => void} actions.done 表单保存（带结果）或放弃后返回
	 * @returns {{edit(agent?: object): void, dirty(): boolean, showRuntime(runtime?: object): void}} 表单与运行策略入口
	 */
	function createAgentEditor(host, { selected, services, done }) {
		const { feedback, toggle } = window.flowerUI;
		const by = (id) => document.getElementById(id);
		const form = by("agent-form");
		const name = by("agent-name");
		const description = by("agent-description");
		const prompt = by("agent-prompt");
		const model = by("agent-model");
		const status = by("agent-form-status");
		const reset = by("agent-reset");
		const web = toggle("联网", true);
		const mcp = toggle("MCP 工具", true);
		by("agent-web-slot").append(web);
		by("agent-mcp-slot").append(mcp);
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
		// 正在编辑的角色详情，新建时为 undefined。
		let editing;
		// 打开表单时的字段，与当前不同且未保存时离开前先确认。
		let snapshot = "";

		const checked = (group) => form.querySelector(`input[name="${group}"]:checked`)?.value;
		const on = (node) => node.getAttribute("aria-checked") === "true";
		const fields = () =>
			JSON.stringify([
				name.value,
				description.value,
				prompt.value,
				model.value,
				checked("agent-place"),
				checked("agent-write"),
				on(web),
				on(mcp),
			]);
		const modelValue = (ref) => (ref ? JSON.stringify([ref.serviceId, ref.modelId]) : "");

		function syncPlace() {
			by("agent-place-desc").textContent =
				checked("agent-place") === "workspace"
					? "写入当前工作区的 .claude/agents 文件夹，只在这个工作区可用，也能给 Claude Code 用。"
					: "个人子代理在所有工作区可用。";
		}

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

		/**
		 * 填写表单：编辑时带出原内容，新建时为空、只读、跟随主会话并默认存为个人子代理。
		 * @param {object} [agent] 角色详情
		 * @returns {void}
		 */
		function edit(agent) {
			editing = agent;
			form.reset();
			const builtin = agent?.place === "builtin";
			name.value = agent?.name ?? "";
			description.value = agent?.description ?? "";
			prompt.value = agent?.prompt ?? "";
			const scope = agent?.scope ?? { write: false, web: true, mcp: true };
			form.querySelector(`input[name="agent-write"][value="${scope.write ? "write" : "read"}"]`).checked = true;
			web.setAttribute("aria-checked", String(scope.web));
			mcp.setAttribute("aria-checked", String(scope.mcp));
			fillModels(agent?.model);
			// 内置角色的名称、说明与工具范围固定；范围只在新建时选择，没有工作区时只能存为个人子代理。
			by("agent-identity").hidden = builtin;
			for (const id of ["agent-write-row", "agent-web-row", "agent-mcp-row"]) by(id).hidden = builtin;
			by("agent-place-row").hidden = Boolean(agent);
			name.required = !builtin;
			description.required = !builtin;
			const workspace = form.querySelector('input[name="agent-place"][value="workspace"]');
			workspace.disabled = !selected();
			workspace.closest("label").title = selected() ? "" : "先选择工作区";
			syncPlace();
			reset.hidden = !builtin;
			feedback(status, "");
			form.hidden = false;
			snapshot = fields();
			(builtin ? prompt : name).focus();
		}

		form.addEventListener("change", (event) => {
			if (event.target.name === "agent-place") syncPlace();
		});
		reset.onclick = () => {
			// 填回缺省提示词，保存后才生效；与缺省相同时不再记为覆盖。
			if (editing?.defaultPrompt) prompt.value = editing.defaultPrompt;
			prompt.focus();
		};
		by("agent-cancel").onclick = () => void window.flowerManagement.back(() => done());
		form.addEventListener("submit", async (event) => {
			event.preventDefault();
			const submit = form.querySelector("[type=submit]");
			if (submit.disabled) return;
			submit.disabled = true;
			feedback(status, "");
			const [serviceId, modelId] = model.value ? JSON.parse(model.value) : [];
			const input = {
				name: name.value,
				description: description.value,
				prompt: prompt.value,
				scope: { write: checked("agent-write") === "write", web: on(web), mcp: on(mcp) },
				model: serviceId ? { serviceId, modelId } : null,
			};
			try {
				const saved = editing
					? await host.updateAgent(selected()?.id, editing.ref, input)
					: await host.createAgent(selected()?.id, checked("agent-place"), input);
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
