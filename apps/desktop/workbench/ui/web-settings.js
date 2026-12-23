(() => {
	/**
	 * 设置中的「联网」：切换联网方式（与输入框「联网」同一个值）；选择模型 web_search 所用的搜索服务、填写 Key 与测试，
	 * 也可指定一个服务商与模型代为搜索；清除内置浏览器的登录与浏览数据。Key 只在 Main 中加密保存和解密，这里只知道各服务是否已填写。
	 * @param host 工作台受限接口
	 * @param {{confirm: (title: string, detail: string, apply: string, danger?: boolean) => Promise<boolean>}} options 确认框
	 * @returns {void}
	 */
	function createWebSettings(host, { confirm }) {
		const { feedback } = window.flowerUI;
		const management = window.flowerManagement;
		const by = (id) => document.getElementById(id);
		const pane = by("web-settings");
		const form = by("web-search-form");
		const select = by("web-search-provider");
		const key = by("web-search-key");
		const status = by("web-search-status");
		// 与 Main 的 searchProviders 顺序一致：国内与免费额度的在前，Tavily 免 Key 额度少、服务器在海外，排在后面。
		const providers = [
			{ id: "baidu", label: "百度千帆（每月免费 1500 次）", note: "国内直连。在百度智能云千帆控制台创建 API Key。" },
			{ id: "langsearch", label: "LangSearch（免费）", note: "按天给免费额度，北京时间 8 点重置。" },
			{ id: "bocha", label: "博查", note: "国内直连，中文结果好；注册送免费次数，之后按次付费。" },
			{ id: "zhipu", label: "智谱", note: "国内直连，使用智谱开放平台的 API Key，每次约 0.01 元。" },
			{
				id: "model",
				label: "指定模型代搜（如 Claude 格式的 DeepSeek）",
				note:
					"由选定的模型用它的服务商自带的联网搜索代为搜索，对话模型不变。每次搜索多一次模型调用，产生 token 与搜索费用。列出没有关闭联网搜索的服务商；所选服务商要真的支持自带搜索才搜得到，可在服务商设置里「检测」。Claude 格式接入的 DeepSeek（接口类型选 Anthropic Messages）可以。",
			},
			{
				id: "tavily",
				label: "Tavily（可不填 Key）",
				note:
					"不填 Key 时使用免 Key 模式，额度很少；填免费 Key 每月 1000 次。服务器在海外，国内需要代理（设置 › 诊断 › 网络代理）。搜索词会发给 Tavily。",
				key: "API Key（可选，留空使用免 Key 模式）",
			},
			{ id: "exa", label: "Exa", note: "海外服务，按次付费。" },
			{ id: "brave", label: "Brave", note: "海外服务，需要绑卡，每月有 5 美元额度。" },
		];
		const modeNotes = {
			native: "对话时带上服务商自带的搜索工具，由服务商去搜；服务商不支持时这一轮不搜，可切到搜索服务。",
			service: "模型需要时调用下面所选的搜索服务；对话请求不带服务商自带的搜索工具。",
			off: "不联网搜索；读取网页与右栏浏览器不受影响。",
		};
		const modeInputs = [...document.querySelectorAll('input[name="web-mode"]')];
		const errorMessage = (error) =>
			String(error?.message ?? error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
		let saved = { mode: "native", provider: "tavily", configured: {} };
		// 模型库中的服务商，用于「用模型自带搜索」的选择。
		let services = [];
		const serviceSelect = by("web-search-service");
		const modelSelect = by("web-search-model");

		select.replaceChildren(
			...providers.map(({ id, label }) => {
				const option = document.createElement("option");
				option.value = id;
				option.textContent = label;
				return option;
			}),
		);
		const redraw = window.flowerSelect.mirror(select, "搜索服务");
		const redrawService = window.flowerSelect.mirror(serviceSelect, "服务商");
		const redrawModel = window.flowerSelect.mirror(modelSelect, "模型");
		const option = (value, label) => {
			const item = document.createElement("option");
			item.value = value;
			item.textContent = label;
			return item;
		};
		const chosenModel = () => ({ serviceId: serviceSelect.value, modelId: modelSelect.value });

		/** 按所选服务商列出它的模型，preferred 在其中时选中它。@param {string} [preferred] 要选中的模型 */
		function fillModels(preferred) {
			const service = services.find(({ id }) => id === serviceSelect.value);
			const ids = (service?.models ?? []).map(({ id }) => id);
			modelSelect.replaceChildren(...ids.map((id) => option(id, id)));
			modelSelect.value = ids.includes(preferred) ? preferred : (service?.modelId ?? ids[0] ?? "");
			redrawModel();
		}

		/** 按所选服务刷新说明、Key 字段与按钮。 */
		function sync() {
			const provider = providers.find(({ id }) => id === select.value) ?? providers[0];
			const delegate = provider.id === "model";
			const configured = Boolean(saved.configured?.[provider.id]);
			by("web-search-note").textContent =
				delegate && !services.length ? `${provider.note}现在所有服务商都关闭了联网搜索。` : provider.note;
			by("web-search-key-line").hidden = delegate;
			by("web-search-model-line").hidden = !delegate;
			by("web-search-key-label").textContent = provider.key ?? "API Key";
			key.placeholder = configured ? "已保存，留空保留原 Key" : "";
			by("web-search-clear").hidden = delegate || !configured;
			by("web-search-site").hidden = delegate;
			for (const input of modeInputs) input.checked = input.value === saved.mode;
			by("web-mode-note").textContent = modeNotes[saved.mode] ?? "";
			by("web-search-inactive").hidden = saved.mode === "service";
			// 默认用对话模型自带的搜索。
			window.flowerUI.customized(by("web-mode-heading"), saved.mode !== "native", () => void setMode("native"));
		}

		async function render() {
			try {
				saved = await host.webSearchSettings();
				// 代搜只列没有关闭联网搜索的服务商；已保存的代搜服务商即使已关闭也保留，免得选择被悄悄换掉。
				services = ((await host.state()).modelServices ?? []).filter(
					({ id, nativeSearch }) => nativeSearch || id === saved.model?.serviceId,
				);
				serviceSelect.replaceChildren(
					...services.map(({ id, name, nativeSearch }) => option(id, nativeSearch ? name : `${name}（已关闭联网搜索）`)),
				);
				serviceSelect.value = saved.model?.serviceId ?? services[0]?.id ?? "";
				redrawService();
				fillModels(saved.model?.modelId);
				select.value = saved.provider;
				key.value = "";
				redraw();
				sync();
				if (!saved.encryption) feedback(status, "系统加密不可用，无法保存 Key；Tavily 免 Key 模式仍可使用。", "error");
			} catch (error) {
				feedback(status, errorMessage(error), "error");
			}
		}

		async function save(input, done) {
			try {
				saved = await host.saveWebSearch(input);
				key.value = "";
				sync();
				feedback(status, done);
			} catch (error) {
				feedback(status, errorMessage(error), "error");
			}
		}

		select.addEventListener("change", () => {
			key.value = "";
			feedback(status, "");
			sync();
		});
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
			void host.openWebSearchSite(select.value).catch((error) => feedback(status, errorMessage(error), "error"));
		});
		by("web-search-test").addEventListener("click", async (event) => {
			const button = event.currentTarget;
			button.disabled = true;
			const delegate = select.value === "model";
			feedback(status, delegate ? "正在测试，会用所选模型发一条请求…" : "正在测试…");
			try {
				const { count, ms } = await host.testWebSearch(
					delegate ? { provider: "model", model: chosenModel() } : { provider: select.value, key: key.value },
				);
				feedback(status, `搜到 ${count} 条结果，用时 ${ms} 毫秒。`);
			} catch (error) {
				feedback(status, errorMessage(error), "error");
			} finally {
				button.disabled = false;
			}
		});
		by("web-search-clear").addEventListener(
			"click",
			() => void save({ provider: select.value, key: null }, "已清除 Key。"),
		);
		form.addEventListener("submit", (event) => {
			event.preventDefault();
			void save(
				select.value === "model" ? { provider: "model", model: chosenModel() } : { provider: select.value, key: key.value },
				"已保存。",
			);
		});
		management.guard(
			"web",
			() =>
				select.value !== saved.provider ||
				Boolean(key.value) ||
				(select.value === "model" &&
					(serviceSelect.value !== saved.model?.serviceId || modelSelect.value !== saved.model?.modelId)),
		);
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
