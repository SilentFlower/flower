(() => {
	/**
	 * 设置中的「联网」：切换联网方式（与输入框「联网」同一个值），只展开当前方式要设的内容：自带搜索可以试搜，
	 * 搜索服务可以选服务、填 Key 与测试，也可指定一个服务商与模型代为搜索；清除内置浏览器的登录与浏览数据。Key 只在 Main 中加密保存和解密，这里只知道各服务是否已填写。
	 * @param host 工作台受限接口
	 * @param {{confirm: (title: string, detail: string, apply: string, danger?: boolean) => Promise<boolean>}} options 确认框
	 * @returns {void}
	 */
	function createWebSettings(host, { confirm }) {
		const { feedback, element } = window.flowerUI;
		const management = window.flowerManagement;
		const by = (id) => document.getElementById(id);
		const pane = by("web-settings");
		const form = by("web-search-form");
		const key = by("web-search-key");
		const status = by("web-search-status");
		// 前三个直接列成卡片（国内直连、中文结果好），其余收进「更多服务」；Tavily 免 Key 额度少、服务器在海外，排在后面。
		const featured = 3;
		const providers = [
			{
				id: "baidu",
				name: "百度千帆",
				tags: ["国内直连", "每月免费 1500 次"],
				note: "在百度智能云千帆控制台创建 API Key。",
			},
			{ id: "bocha", name: "博查", tags: ["国内直连", "中文结果好"], note: "注册送免费次数，之后按次付费。" },
			{ id: "zhipu", name: "智谱", tags: ["国内直连", "每次约 0.01 元"], note: "使用智谱开放平台的 API Key。" },
			{ id: "langsearch", name: "LangSearch", tags: ["每天有免费额度"], note: "免费额度在北京时间 8 点重置。" },
			{
				id: "tavily",
				name: "Tavily",
				tags: ["可以不填 Key", "海外服务"],
				note:
					"不填 Key 也能用，额度很少；填免费 Key 每月 1000 次。国内需要代理（设置 › 诊断 › 网络代理）。搜索词会发给 Tavily。",
				optional: true,
			},
			{ id: "exa", name: "Exa", tags: ["海外服务", "按次付费"], note: "" },
			{ id: "brave", name: "Brave", tags: ["海外服务", "需要绑卡"], note: "每月有 5 美元额度。" },
			{
				id: "model",
				name: "让别的模型代搜",
				tags: ["用它自带的搜索"],
				note:
					"对话模型不变，每次搜索多调用一次所选模型，产生 token 与搜索费用。所选服务商要真的支持自带搜索才搜得到；Claude 格式接入的 DeepSeek（接口类型选 Anthropic Messages）可以。",
			},
		];
		const modeInputs = [...document.querySelectorAll('input[name="web-mode"]')];
		const errorMessage = (error) =>
			String(error?.message ?? error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
		let saved = { mode: "native", provider: "tavily", configured: {} };
		// 表单里选中的服务；与 saved.provider 不同即还没保存。
		let chosen = saved.provider;
		// 代搜两个下拉在打开页面或保存后的值：没选过模型时下拉会自动落在第一个上，不能当成用户改过。
		let savedModel = {};
		// 已交给主进程、还没返回的搜索服务保存数。
		let saving = 0;
		// 模型库中的服务商，用于「让别的模型代搜」的选择。
		let services = [];
		const serviceSelect = by("web-search-service");
		const modelSelect = by("web-search-model");

		const redrawService = window.flowerSelect.mirror(serviceSelect, "服务商");
		const redrawModel = window.flowerSelect.mirror(modelSelect, "模型");
		const option = (value, label) => {
			const item = document.createElement("option");
			item.value = value;
			item.textContent = label;
			return item;
		};
		const chosenModel = () => ({ serviceId: serviceSelect.value, modelId: modelSelect.value });

		/** 服务里能代搜的模型：企业扩展声明不支持自带搜索的不列。@param {object} [service] 服务商 @returns {string[]} 模型 */
		const searchable = (service) =>
			(service?.models ?? []).filter(({ webSearch }) => webSearch !== false).map(({ id }) => id);

		/** 已保存的代搜模型现在不能代搜了（扩展更新后声明不支持）。@returns {boolean} 是否 */
		const stale = () => {
			const service = services.find(({ id }) => id === saved.model?.serviceId);
			return Boolean(service) && !searchable(service).includes(saved.model.modelId);
		};

		/**
		 * 按所选服务商列出它能代搜的模型，preferred 在其中时选中它。
		 * preferred 已不能代搜时不替用户挑一个：下拉显示换过的模型、实际用的还是旧的，会以为已经能搜。
		 * @param {string} [preferred] 要选中的模型
		 */
		function fillModels(preferred) {
			const service = services.find(({ id }) => id === serviceSelect.value);
			const ids = searchable(service);
			const lost = preferred !== undefined && ids.length > 0 && !ids.includes(preferred);
			modelSelect.replaceChildren(...(lost ? [option("", "重新选择模型")] : []), ...ids.map((id) => option(id, id)));
			modelSelect.value = lost ? "" : ([preferred, service?.modelId].find((id) => ids.includes(id)) ?? ids[0] ?? "");
			redrawModel();
		}

		const current = () => providers.find(({ id }) => id === chosen) ?? providers[0];
		/** 不用再填什么就能用：Key 已保存，或本来就可以不填。@param {object} provider 搜索服务 @returns {boolean} 是否 */
		const usable = ({ id, optional }) => Boolean(optional || saved.configured?.[id]);

		/** 一个搜索服务的单选项。@param {object} provider 搜索服务 @param {string} style 样式 @returns {HTMLElement} 单选项 */
		function providerOption({ id, name, tags, optional }, style) {
			const label = element("label", style);
			label.dataset.part = "settings-choice";
			const input = element("input");
			input.type = "radio";
			input.name = "web-provider";
			input.value = id;
			input.checked = id === chosen;
			input.addEventListener("change", () => void choose(id));
			const marks = element("span", "settings-tags");
			const using = id === saved.provider;
			const ready = id === "model" ? Boolean(saved.model) && !stale() : usable({ id, optional });
			const missing = id === "model" ? (saved.model ? "要重选模型" : "还没选模型") : "还没填 Key";
			const state = using ? (ready ? "正在用" : missing) : saved.configured?.[id] ? "已填 Key" : "";
			if (state) {
				const mark = element("span", "settings-tag", state);
				mark.dataset.tone = using && !ready ? "warn" : "good";
				marks.append(mark);
			}
			marks.append(...tags.map((tag) => element("span", "settings-tag", tag)));
			label.append(input, element("strong", "", name), marks);
			return label;
		}

		/** 按保存的设置重画搜索服务；企业策略限定了服务时只列允许的那几个。@returns {void} */
		function drawProviders() {
			const allowed = saved.providers ? providers.filter(({ id }) => saved.providers.includes(id)) : providers;
			const main = allowed.slice(0, featured);
			const rest = allowed.slice(featured);
			// 重画会丢掉焦点：用键盘在选项间切换时把焦点放回选中的那一项。
			const focused = document.activeElement?.name === "web-provider";
			by("web-provider-main").replaceChildren(
				...main.map((provider) => providerOption(provider, "settings-panel settings-choice")),
			);
			by("web-provider-rest").replaceChildren(
				...rest.map((provider) => providerOption(provider, "settings-choice web-provider-row")),
			);
			by("web-provider-more").hidden = !rest.length;
			by("web-provider-count").textContent = `更多服务 ${rest.length} 个`;
			if (focused) form.querySelector('input[name="web-provider"]:checked')?.focus();
		}

		/** 按联网方式与所选服务刷新各块的显隐、说明、Key 字段与按钮。@returns {void} */
		function sync() {
			const provider = current();
			const delegate = provider.id === "model";
			const configured = Boolean(saved.configured?.[provider.id]);
			by("web-search-note").textContent =
				delegate && !services.length ? `${provider.note}现在所有服务商都关闭了联网搜索。` : provider.note;
			by("web-search-key-line").hidden = delegate;
			by("web-search-model-line").hidden = !delegate;
			by("web-search-key-label").textContent = `「${provider.name}」的 API Key${provider.optional ? "（可不填）" : ""}`;
			key.placeholder = configured ? "已保存，留空保留原 Key" : provider.optional ? "留空使用免 Key 模式" : "粘贴 API Key";
			by("web-search-clear").hidden = delegate || !configured;
			for (const input of modeInputs) input.checked = input.value === saved.mode;
			// 选中的在「更多服务」里才展开，选了上面的卡片就收起，填写区不被推到很下面。
			by("web-provider-more").open = Boolean(by("web-provider-rest").querySelector(`input[value="${chosen}"]`));
			by("web-native").hidden = saved.mode !== "native";
			form.hidden = saved.mode !== "service";
			// 默认用对话模型自带的搜索。
			window.flowerUI.customized(by("web-mode-heading"), saved.mode !== "native", () => void setMode("native"));
		}

		// 当前对话模型的服务商；试搜用它的当前模型发一条请求。
		let nativeService;

		/** 「模型自带搜索」下写明由谁去搜、能不能搜。@param {"good" | "warn" | "plain"} tone 语气 @param {string} title 标题 @param {string} note 说明 @returns {void} */
		function showNative(tone, title, note) {
			by("web-native-mark").dataset.tone = tone;
			by("web-native-mark")
				.querySelector("use")
				.setAttribute("href", `#icon-${tone === "good" ? "check" : tone === "warn" ? "question-choice" : "sparkle"}`);
			by("web-native-title").textContent = title;
			by("web-native-note").textContent = note;
		}

		/** 按当前对话模型刷新「模型自带搜索」的说明。@param {object} state 工作台状态 @returns {void} */
		function syncNative(state) {
			nativeService = state.modelSettings;
			const name = nativeService?.name;
			// 选中伙伴对话时，被拒的可能是伙伴模型所在的服务商，不能写成当前模型的服务商。
			const partner = (state.draft ?? state.sessions?.find(({ id }) => id === state.selected))?.partner;
			const rejected = !partner && state.webSearch?.nativeReason === "rejected";
			const unsupported = nativeService?.models?.find(({ id }) => id === nativeService.modelId)?.webSearch === false;
			const reason = nativeService?.nativeSearch === false ? "off" : unsupported ? "model" : rejected ? "rejected" : "";
			by("web-native-test").hidden = !nativeService?.modelId || reason === "off" || reason === "model";
			if (!nativeService) showNative("warn", "还没有对话模型", "先在「模型与服务商」里添加一个。");
			else if (reason === "off")
				showNative("warn", `「${name}」关闭了联网搜索`, "在「模型与服务商」里编辑它可以打开，也可以改用搜索服务。");
			else if (reason === "model")
				showNative("warn", `「${nativeService.modelId}」不支持自带搜索`, "换一个支持的模型，或改用搜索服务。");
			else if (reason === "rejected")
				showNative("warn", `「${name}」拒绝了搜索工具`, "本次运行不会搜索，可以改用搜索服务。");
			else showNative("plain", `由「${name}」去搜`, "服务商不支持时这一轮不搜，不会自动换别的方式。可以先试搜一次。");
		}

		async function render() {
			try {
				saved = await host.webSearchSettings();
				const state = await host.state();
				syncNative(state);
				// 代搜只列没有关闭联网搜索的服务商；已保存的代搜服务商即使已关闭也保留，免得选择被悄悄换掉。
				services = (state.modelServices ?? []).filter(
					(service) => (service.nativeSearch && searchable(service).length) || service.id === saved.model?.serviceId,
				);
				serviceSelect.replaceChildren(
					...services.map(({ id, name, nativeSearch }) => option(id, nativeSearch ? name : `${name}（已关闭联网搜索）`)),
				);
				serviceSelect.value = saved.model?.serviceId ?? services[0]?.id ?? "";
				redrawService();
				fillModels(saved.model?.modelId);
				chosen = saved.provider;
				savedModel = chosenModel();
				key.value = "";
				drawProviders();
				sync();
				if (chosen === "model" && stale())
					feedback(status, `原来选的「${saved.model.modelId}」不支持自带搜索，换一个模型并保存后才能搜。`, "error");
				if (!saved.encryption) feedback(status, "系统加密不可用，无法保存 Key；Tavily 免 Key 模式仍可使用。", "error");
			} catch (error) {
				feedback(status, errorMessage(error), "error");
			}
		}

		/** 选的服务、正在填的 Key 或代搜模型是否还没保存。@returns {boolean} 是否 */
		const unsaved = () =>
			chosen !== saved.provider ||
			Boolean(key.value) ||
			(chosen === "model" && (serviceSelect.value !== savedModel.serviceId || modelSelect.value !== savedModel.modelId));

		/** 保存搜索服务，成功后原位提示。@param {object} input 交给主进程的设置 @param {string} done 成功提示 @returns {Promise<void>} 保存完成 */
		async function save(input, done) {
			const target = chosen;
			const typed = key.value;
			saving += 1;
			try {
				saved = await host.saveWebSearch(input);
				// 等保存的时候页面还能改：只把这次交出去的算作已保存，之后选的、填的都保留。
				if (input.model) savedModel = input.model;
				if (chosen === target) {
					if (key.value === typed) key.value = "";
					feedback(status, unsaved() ? "刚才的已保存，后来改的还没保存。" : done);
				}
			} catch (error) {
				if (chosen === target) feedback(status, errorMessage(error), "error");
			} finally {
				saving -= 1;
			}
			// 后面还有保存在等时由它来提示，免得先闪一句过时的说明。
			if (chosen !== target && !saving) explainPending();
			drawProviders();
			sync();
		}

		/** 选中的还没保存时，说明要先填什么、现在用的是哪个。@returns {void} */
		function explainPending() {
			const using = providers.find(({ id }) => id === saved.provider)?.name;
			if (chosen === saved.provider) feedback(status, "");
			else feedback(status, `${chosen === "model" ? "选好模型" : "填好 Key "}并保存后启用，现在仍用「${using}」。`);
		}

		/**
		 * 选一个搜索服务：已经能用的即选即存；还缺 Key 或要选代搜模型的先展开填写，保存后才换过去。
		 * @param {string} id 服务 @returns {Promise<void>} 处理完成
		 */
		async function choose(id) {
			chosen = id;
			key.value = "";
			feedback(status, "");
			const provider = current();
			// 前一次保存还没返回时又选回原来的，也要再存一次，否则最后用的会是前一次选的那个。
			const back = id === saved.provider;
			if (back && !saving) sync();
			else if (back || (id !== "model" && usable(provider)))
				await save({ provider: id }, `已保存，改用「${provider.name}」。`);
			else {
				sync();
				explainPending();
			}
		}

		/** 联网方式即改即存，不计入离开前的未保存确认。@param {string} mode 联网方式 @returns {Promise<void>} 保存完成 */
		async function setMode(mode) {
			const modeStatus = by("web-mode-feedback");
			try {
				saved = { ...saved, ...(await host.setWebMode(mode)) };
				sync();
				feedback(modeStatus, "已保存，从下一轮起生效。");
			} catch (error) {
				sync();
				feedback(modeStatus, errorMessage(error), "error");
			}
		}
		for (const input of modeInputs) input.addEventListener("change", () => void setMode(input.value));
		serviceSelect.addEventListener("change", () => fillModels());
		by("web-search-key-show").addEventListener("click", (event) => {
			const shown = key.type === "password";
			key.type = shown ? "text" : "password";
			event.currentTarget.textContent = shown ? "隐藏" : "显示";
			event.currentTarget.setAttribute("aria-pressed", String(shown));
		});
		by("web-search-site").addEventListener("click", () => {
			void host.openWebSearchSite(chosen).catch((error) => feedback(status, errorMessage(error), "error"));
		});
		by("web-search-test").addEventListener("click", async (event) => {
			const button = event.currentTarget;
			button.disabled = true;
			const delegate = chosen === "model";
			feedback(status, delegate ? "正在测试，会用所选模型发一条请求…" : "正在测试…");
			try {
				const { count, ms } = await host.testWebSearch(
					delegate ? { provider: "model", model: chosenModel() } : { provider: chosen, key: key.value },
				);
				feedback(status, `可以用：搜到 ${count} 条结果，用时 ${(ms / 1000).toFixed(1)} 秒。`);
			} catch (error) {
				feedback(status, errorMessage(error), "error");
			} finally {
				button.disabled = false;
			}
		});
		by("web-search-clear").addEventListener("click", () => void save({ provider: chosen, key: null }, "已清除 Key。"));
		form.addEventListener("submit", (event) => {
			event.preventDefault();
			// 没有 Key 又必须填的服务存下来也搜不了，先让人把 Key 填上。
			if (chosen !== "model" && !usable(current()) && !key.value.trim()) {
				feedback(status, "请先填 API Key。", "error");
				key.focus();
				return;
			}
			void save(
				chosen === "model" ? { provider: "model", model: chosenModel() } : { provider: chosen, key: key.value },
				`已保存，正在用「${current().name}」。`,
			);
		});
		management.guard("web", unsaved);
		by("web-native-test").addEventListener("click", async (event) => {
			const button = event.currentTarget;
			const { id, name } = nativeService;
			button.disabled = true;
			showNative("plain", `正在让「${name}」试搜…`, "会用当前模型发一条请求，可能要等十几秒。");
			try {
				const { result, ms } = await host.testNativeSearch(id);
				if (result === "confirmed")
					showNative("good", `「${name}」可以搜索`, `刚才试搜成功，用时 ${(ms / 1000).toFixed(1)} 秒。`);
				else if (result === "rejected") showNative("warn", `「${name}」不支持自带搜索`, "建议改用搜索服务。");
				else
					showNative(
						"warn",
						"没法确认是否真的搜了",
						"服务商接受了请求，但没有返回搜索记录。可以问一个需要最新信息的问题看看。",
					);
			} catch (error) {
				showNative("warn", `「${name}」试搜失败`, errorMessage(error));
			} finally {
				button.disabled = false;
			}
		});
		by("web-rules").addEventListener("click", (event) => void management.show("permissions", event.currentTarget));
		by("web-browser-clear").addEventListener("click", async (event) => {
			const button = event.currentTarget;
			const browserStatus = by("web-browser-status");
			if (
				!(await confirm(
					"清除浏览数据？",
					"右栏浏览器的登录、Cookie 与缓存都会删除，所有网页随之关闭，各网站需要重新登录。",
					"清除",
					true,
				))
			)
				return;
			button.disabled = true;
			try {
				await host.clearBrowserData();
				feedback(browserStatus, "已清除浏览数据。");
			} catch (error) {
				feedback(browserStatus, errorMessage(error), "error");
			} finally {
				button.disabled = false;
			}
		});
		pane.addEventListener("managemententer", () => {
			feedback(status, "");
			feedback(by("web-mode-feedback"), "");
			feedback(by("web-browser-status"), "");
			void render();
		});
	}

	window.createWebSettings = createWebSettings;
})();
