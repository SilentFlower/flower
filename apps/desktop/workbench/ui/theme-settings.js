(() => {
	const theme = window.flowerTheme;
	const panel = document.getElementById("appearance-page");
	if (!panel) return;
	const colors = [
		["accent", "强调色", "theme-picker"],
		["success", "成功色", "theme-success"],
		["danger", "错误色", "theme-danger"],
	];
	// 固定模板只包含控件结构，用户填写的文案始终通过 value 或 textContent 渲染。
	panel.innerHTML = `
		<form>
			<header class="management-heading">
				<div><h2 id="theme-title" tabindex="-1">外观</h2><p>改动立即生效，并保存在这台电脑上。</p></div>
				<div class="management-actions"><button class="button secondary theme-default" type="button">恢复默认</button></div>
			</header>
			<section class="theme-preview" aria-labelledby="theme-preview-title">
				<div class="settings-group-head"><h3 id="theme-preview-title">预览</h3></div>
				<div class="theme-preview-workbench" aria-hidden="true">
					<div class="theme-mini-side">
						<span class="theme-mini-new"><svg class="icon"><use href="#icon-plus"/></svg>新建会话</span>
						<span class="theme-mini-cap">今天</span>
						<span class="theme-mini-row" data-current>季度收入汇总</span>
						<span class="theme-mini-row" data-unread>合同条款审阅</span>
						<span class="theme-mini-row">周报</span>
					</div>
					<div class="theme-mini-main">
						<p class="theme-mini-ask">按部门汇总本季度收入</p>
						<p class="theme-mini-answer">已汇总 6 个部门，合计 500 万元，明细见汇总表。</p>
						<pre class="theme-mini-code"><code><span class="hljs-keyword">const</span> total = rows.<span class="hljs-title function_">reduce</span>((sum, row) =&gt; sum + row.amount, <span class="hljs-number">0</span>);</code></pre>
						<ul class="theme-preview-states">
							<li class="status" data-state="running">运行中</li>
							<li class="status" data-state="succeeded">已完成</li>
							<li class="status" data-state="failed">执行出错</li>
						</ul>
						<div class="composer theme-preview-input">
							<p class="theme-preview-prompt"></p>
							<span class="theme-preview-send"><svg class="icon"><use href="#icon-up"/></svg></span>
						</div>
					</div>
				</div>
				<p class="theme-preview-home">首页标题：<span class="theme-preview-heading"></span></p>
			</section>
			<section class="settings-group" data-part="settings-group" aria-labelledby="theme-colors-title">
				<div class="settings-group-head"><h3 id="theme-colors-title">主题</h3></div>
				<div class="settings-rows">
					<div class="settings-row" data-part="settings-row">
						<div class="settings-row-label"><span class="settings-row-name" id="theme-skin-title">皮肤</span><span class="settings-row-hint">整体的配色、字体与排布。下面改过的颜色仍以你的为准。</span></div>
						<div class="settings-row-control"><div class="settings-segmented theme-skins" role="radiogroup" aria-labelledby="theme-skin-title"></div></div>
					</div>
					<div class="settings-row" data-part="settings-row">
						<div class="settings-row-label"><span class="settings-row-name" id="theme-mode-title">外观模式</span></div>
						<div class="settings-row-control"><div class="settings-segmented theme-modes" role="radiogroup" aria-labelledby="theme-mode-title"></div></div>
					</div>
					${colors
						.map(
							([key, name, id]) => `
					<div class="settings-row" data-part="settings-row" data-color="${key}">
						<div class="settings-row-label"><span class="settings-row-name" id="${id}-title">${name}</span>${
							key === "accent" ? `<span class="settings-row-hint">按钮、选中项与链接。可选预设，或输入 #RRGGBB。</span>` : ""
						}</div>
						<div class="settings-row-control">${key === "accent" ? `<div class="theme-palette"></div>` : ""}
							<div class="theme-color">
								<input type="color" id="${id}" name="${key}" aria-label="${name}取色器" title="打开取色器">
								<input type="text" class="theme-hex" name="${key}-hex" aria-labelledby="${id}-title" maxlength="7" spellcheck="false" autocomplete="off">
							</div>
						</div>
					</div>`,
						)
						.join("")}
				</div>
			</section>
			<section class="settings-group" data-part="settings-group" aria-labelledby="theme-home-title">
				<div class="settings-group-head"><h3 id="theme-home-title">首页</h3></div>
				<div class="settings-rows">
					<div class="settings-row" data-part="settings-row" data-wide>
						<div class="settings-row-label"><label class="settings-row-name" for="theme-home-heading">首页标题</label></div>
						<div class="settings-row-control settings-field"><input type="text" id="theme-home-heading" name="title" maxlength="64"></div>
					</div>
					<div class="settings-row" data-part="settings-row" data-wide>
						<div class="settings-row-label"><label class="settings-row-name" for="theme-home-prompt">输入框提示</label></div>
						<div class="settings-row-control settings-field"><input type="text" id="theme-home-prompt" name="prompt" maxlength="120"></div>
					</div>
				</div>
			</section>
			<p class="feedback theme-feedback" role="status"></p>
			<p class="theme-error" role="alert" hidden></p>
			<p class="theme-font-credit">界面字体：HarmonyOS Sans SC，© Huawei Device Co., Ltd.</p>
		</form>`;
	const one = (selector) => panel.querySelector(selector);
	const form = one("form");
	const title = form.elements.namedItem("title");
	const prompt = form.elements.namedItem("prompt");
	let draft;

	function paint() {
		theme.apply(draft);
		for (const [key] of colors) {
			form.elements.namedItem(key).value = draft[key];
			const hex = form.elements.namedItem(`${key}-hex`);
			// 正在输入的十六进制不被覆盖，失焦或回车时再校验。
			if (document.activeElement !== hex) hex.value = draft[key].toUpperCase();
		}
		for (const node of panel.querySelectorAll("[data-mode]")) node.checked = node.value === draft.mode;
		for (const node of panel.querySelectorAll("[data-swatch]"))
			node.setAttribute("aria-pressed", String(node.dataset.swatch === draft.accent));
		one(".theme-preview-heading").textContent = draft.title.trim() || theme.defaults.title;
		one(".theme-preview-prompt").textContent = draft.prompt.trim() || theme.defaults.prompt;
	}

	function fill(value) {
		window.flowerUI.feedback(one(".theme-feedback"), "");
		draft = { ...value };
		title.value = value.title;
		prompt.value = value.prompt;
		paint();
	}

	/** 即改即存（S5）：每次改动都写入本机外观设置。@param {boolean} [reset] 恢复默认：清掉颜色改动，跟随皮肤 @returns {void} */
	function save(reset) {
		try {
			if (reset) theme.reset();
			else theme.save(draft);
			one(".theme-error").hidden = true;
			window.flowerUI.feedback(one(".theme-feedback"), "已保存外观。");
		} catch {
			const error = one(".theme-error");
			error.textContent = "本机外观设置保存失败，请检查当前用户的存储空间后重试。";
			error.hidden = false;
		}
	}

	function change(key, value) {
		draft[key] = value;
		paint();
		save();
	}

	for (const [mode, name] of [
		["system", "跟随系统"],
		["light", "浅色"],
		["dark", "深色"],
	]) {
		const label = window.flowerUI.element("label");
		const input = document.createElement("input");
		input.type = "radio";
		input.name = "mode";
		input.value = mode;
		input.dataset.mode = mode;
		input.addEventListener("change", () => change("mode", mode));
		label.append(input, window.flowerUI.element("span", "", name));
		one(".theme-modes").append(label);
	}
	let shownSkins;
	let shownSkin = theme.skin;
	// 外观页是否正显示：只有这时草稿与页面一致。页面关着时草稿可能已过期（如别处改了深浅），不能拿去预览。
	let open = false;
	/**
	 * 让「皮肤」选项跟上主题服务。皮肤清单变了才重建单选框；只是当前皮肤变了就只改勾选，
	 * 键盘在组内切换时焦点不丢（换肤会同步重绘并发出 flower-theme，正好走到这里）。
	 * 外观页开着时当前皮肤变了（点选、样式表加载失败回落、插件停用回落），三种颜色的草稿换成新皮肤下的取值，
	 * 免得离开时把旧皮肤的颜色补存成用户改动；页面关着时不动草稿，下次进入会按已保存的设置重填。
	 * @returns {void}
	 */
	function syncSkins() {
		const list = JSON.stringify(theme.skins);
		if (list !== shownSkins) {
			shownSkins = list;
			one(".theme-skins").replaceChildren(
				...theme.skins.map(({ id, name }) => {
					const label = window.flowerUI.element("label");
					const input = document.createElement("input");
					input.type = "radio";
					input.name = "skin";
					input.value = id;
					input.addEventListener("change", () => chooseSkin(id, name));
					label.append(input, window.flowerUI.element("span", "", name));
					return label;
				}),
			);
		}
		for (const input of panel.querySelectorAll(".theme-skins input")) input.checked = input.value === theme.skin;
		if (theme.skin === shownSkin) return;
		shownSkin = theme.skin;
		if (!open) return;
		// 回落时清掉上一次「已换成…」的提示；外观页点选的提示在换肤之后才写。
		window.flowerUI.feedback(one(".theme-feedback"), "");
		const current = theme.saved;
		for (const [key] of colors) draft[key] = current[key];
		paint();
	}

	/**
	 * 换皮肤：立即套用并记住；勾选与三种颜色由换肤引起的重绘经 syncSkins 跟上。
	 * @param {string} id 皮肤 id @param {string} name 皮肤名 @returns {void}
	 */
	function chooseSkin(id, name) {
		try {
			theme.use(id);
		} catch {
			// 选项画出后皮肤被注销（如插件刚被停用），按最新清单重画。
			shownSkins = undefined;
			syncSkins();
			window.flowerUI.feedback(one(".theme-feedback"), "这款皮肤已不可用，请换一款。", "error");
			return;
		}
		window.flowerUI.feedback(one(".theme-feedback"), `已换成「${name}」皮肤。`);
	}

	for (const [name, color] of theme.presets) {
		const swatch = window.flowerUI.button("", () => change("accent", color), "theme-swatch");
		swatch.dataset.swatch = color;
		swatch.title = name;
		swatch.setAttribute("aria-label", name);
		const dot = window.flowerUI.element("i");
		dot.setAttribute("aria-hidden", "true");
		dot.style.setProperty("--swatch", color);
		swatch.append(dot);
		one(".theme-palette").append(swatch);
	}
	for (const [key] of colors) {
		const picker = form.elements.namedItem(key);
		const hex = form.elements.namedItem(`${key}-hex`);
		// 拖动取色器时只预览，关闭取色器时保存。
		picker.addEventListener("input", () => {
			draft[key] = picker.value;
			paint();
		});
		picker.addEventListener("change", () => change(key, picker.value));
		hex.addEventListener("change", () => {
			const value = hex.value.trim();
			if (/^#[0-9a-f]{6}$/i.test(value)) {
				change(key, value.toLowerCase());
				hex.value = value.toUpperCase();
				return;
			}
			hex.value = draft[key].toUpperCase();
			window.flowerUI.feedback(one(".theme-feedback"), "请输入 #RRGGBB 格式的颜色。", "error");
		});
		hex.addEventListener("keydown", (event) => {
			if (event.key !== "Enter" || event.isComposing) return;
			event.preventDefault();
			hex.dispatchEvent(new Event("change"));
		});
	}
	for (const field of [title, prompt]) {
		field.addEventListener("input", () => {
			draft[field.name] = field.value;
			paint();
		});
		field.addEventListener("change", () => change(field.name, field.value));
	}
	form.addEventListener("submit", (event) => event.preventDefault());
	panel.addEventListener("managemententer", () => {
		open = true;
		one(".theme-error").hidden = true;
		fill(theme.saved);
		syncSkins();
	});
	// 外观页之外也可能换皮肤或回落（样式表加载失败、停用插件），每次重绘后核对选项与颜色草稿。
	addEventListener("flower-theme", syncSkins);
	// 已即改即存，离开时只补存仍在输入框里未失焦的文字，不再回滚。
	panel.addEventListener("managementleave", () => {
		open = false;
		if (JSON.stringify(draft) !== JSON.stringify(theme.saved)) save();
	});
	one(".theme-default").addEventListener("click", () => {
		fill(theme.defaults);
		save(true);
	});
})();
