/**
 * 起步内容：插件可换掉「新建伙伴」与「自动化」的模板，以及 12 张内置伙伴头像的图。
 * 模板只预填表单，保存仍由主进程校验；整份替换，后登记的生效，注销露出下面一层或内置的。
 * 头像只换图、编号不变，所以不影响已保存的伙伴，停用插件即恢复；按编号各自层叠。
 */
(() => {
	// 与主进程一致的长度上限（partners.mjs、automation.mjs），登记时就拦下存不进去的内容。
	const limits = { name: 20, intro: 80, persona: 4000, title: 120, prompt: 16000, description: 80, group: 20 };
	const counts = { partners: 24, groups: 8, items: 24 };
	const presetPattern = /^a(?:0[1-9]|1[0-2])$/;
	// 模板不能替用户预选「完全访问」。
	const writeModes = new Set(["read", "auto"]);
	const layers = { partners: [], automation: [] };
	const watchers = new Set();

	/**
	 * 取一段文字：不能为空、不超长，单行的不含控制字符。
	 * @param {object} source 模板 @param {string} key 字段 @param {string} where 出错时写明的位置
	 * @param {number} limit 字数上限 @param {{optional?: boolean, multiline?: boolean}} [options] 可不填、可换行
	 * @returns {string} 去掉首尾空白的文字
	 */
	function text(source, key, where, limit, { optional = false, multiline = false } = {}) {
		const value = source[key];
		if (value === undefined && optional) return "";
		if (typeof value !== "string" || !value.trim()) throw new Error(`${where}缺少 ${key}`);
		if ([...value.trim()].length > limit) throw new Error(`${where}的 ${key} 超过 ${limit} 字`);
		if (multiline ? value.includes("\0") : /\p{Cc}/u.test(value)) throw new Error(`${where}的 ${key} 含有不能用的字符`);
		return value.trim();
	}

	/**
	 * 核对列表与每一项都是对象。
	 * @param {unknown} value 值 @param {string} label 名称 @param {number} most 最多几项 @returns {object[]} 列表
	 */
	function listOf(value, label, most) {
		if (!Array.isArray(value) || !value.length || value.length > most)
			throw new Error(`${label}要是 1～${most} 项的列表`);
		if (value.some((item) => !item || typeof item !== "object")) throw new Error(`${label}的每一项都要是对象`);
		return value;
	}

	/** 模板的权限档。@param {object} source 模板 @param {string} where 位置 @returns {"read" | "auto"} 权限 */
	function modeOf({ writeMode }, where) {
		if (!writeModes.has(writeMode)) throw new Error(`${where}的 writeMode 要是 "read" 或 "auto"`);
		return writeMode;
	}

	/** 伙伴模板：头像写编号，转成页面与主进程用的 { preset }。@param {object} item 模板 @param {number} index 第几项 @returns {object} 规范化的模板 */
	function partnerTemplate(item, index) {
		const where = `伙伴模板第 ${index + 1} 项`;
		if (typeof item.avatar !== "string" || !presetPattern.test(item.avatar))
			throw new Error(`${where}的 avatar 要是 a01～a12`);
		return Object.freeze({
			name: text(item, "name", where, limits.name),
			description: text(item, "description", where, limits.description),
			intro: text(item, "intro", where, limits.intro, { optional: true }),
			persona: text(item, "persona", where, limits.persona, { multiline: true }),
			writeMode: modeOf(item, where),
			avatar: Object.freeze({ preset: item.avatar }),
		});
	}

	/** 自动化模板：执行时间用主进程的同一份规则核对。@param {object} item 模板 @param {string} where 位置 @returns {object} 规范化的模板 */
	function planTemplate(item, where) {
		const title = text(item, "title", where, limits.title);
		let schedule;
		try {
			schedule = window.flowerScheduleFields(item, Date.now());
		} catch (error) {
			throw new Error(`${where}「${title}」的执行时间无效：${error.message}`);
		}
		return Object.freeze({
			title,
			icon: text(item, "icon", where, 80),
			description: text(item, "description", where, limits.description),
			prompt: text(item, "prompt", where, limits.prompt, { multiline: true }),
			writeMode: modeOf(item, where),
			...schedule,
		});
	}

	/** 登记一层并通知正开着的页面重画。@param {"partners" | "automation"} kind 哪种模板 @param {readonly object[]} value 模板 @returns {{dispose: () => void}} 注销 */
	function register(kind, value) {
		const layer = { value };
		layers[kind].push(layer);
		const changed = () => {
			for (const watcher of watchers) {
				try {
					watcher(kind);
				} catch (error) {
					console.warn("模板变化后重画出错：", error);
				}
			}
		};
		changed();
		return {
			dispose() {
				layers[kind].splice(layers[kind].indexOf(layer), 1);
				changed();
			},
		};
	}

	/** 登记的模板，没有插件提供时为空（用内置的）。@param {"partners" | "automation"} kind 哪种模板 @returns {readonly object[] | undefined} 最上面一层 */
	const current = (kind) => layers[kind].at(-1)?.value;

	window.flowerStarters = Object.freeze({
		partners: () => current("partners"),
		automation: () => current("automation"),
		/** 模板登记变化时通知（页面据此重画开着的模板库）。@param {(kind: "partners" | "automation") => void} watcher 回调 @returns {void} */
		watch: (watcher) => void watchers.add(watcher),
	});

	window.flowerPlugins.registry("partners", {
		/** 换掉「新建伙伴」里的模板。@param {object[]} list 模板 @returns {{dispose: () => void}} 注销 */
		templates: (list) =>
			register("partners", Object.freeze(listOf(list, "伙伴模板", counts.partners).map(partnerTemplate))),
		/**
		 * 换掉内置头像的图。用构造样式表按编号改图片内容：已经显示的、暂时移出页面的头像都跟着变，注销即恢复，不用逐个重画。
		 * @param {Record<string, string>} images 编号（a01～a12）→ 插件包里图片的地址 @returns {{dispose: () => void}} 注销
		 */
		avatars(images) {
			const entries = images && typeof images === "object" ? Object.entries(images) : [];
			if (!entries.length) throw new Error("头像要是「编号: 图片地址」的对象，至少一张");
			const rules = entries.map(([preset, value]) => {
				if (!presetPattern.test(preset)) throw new Error(`没有编号为「${preset}」的内置头像，可以用 a01～a12`);
				const url = typeof value === "string" ? URL.parse(value) : null;
				// 页面的安全策略只放行插件包里的文件与 blob 地址，远程图片在这里就说清楚。
				if (url?.protocol !== "flower-plugin:" && url?.protocol !== "blob:")
					throw new Error(`头像 ${preset} 要用插件包里的图片（new URL("./a.svg", import.meta.url).href）或 blob 地址`);
				return `img[data-preset="${preset}"] { content: url(${JSON.stringify(url.href)}); }`;
			});
			const sheet = new CSSStyleSheet();
			sheet.replaceSync(rules.join("\n"));
			document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
			return {
				dispose() {
					document.adoptedStyleSheets = document.adoptedStyleSheets.filter((item) => item !== sheet);
				},
			};
		},
	});

	window.flowerPlugins.registry("automation", {
		/** 换掉自动化的模板库（没有计划时的首屏同样用它）。@param {{title: string, items: object[]}[]} groups 按组排列的模板 @returns {{dispose: () => void}} 注销 */
		templates: (groups) =>
			register(
				"automation",
				Object.freeze(
					listOf(groups, "自动化模板", counts.groups).map((group, index) => {
						const where = `自动化模板第 ${index + 1} 组`;
						return Object.freeze({
							title: text(group, "title", where, limits.group),
							items: Object.freeze(
								listOf(group.items, `${where}的 items `, counts.items).map((item, at) =>
									planTemplate(item, `${where}第 ${at + 1} 项`),
								),
							),
						});
					}),
				),
			),
	});
})();
