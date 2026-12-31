window.flowerShortcuts = (() => {
	/** 全局快捷键。帮助对话框与设置栏目共用这份清单，按键对应的操作由 renderer.js 执行。 */
	const table = Object.freeze([
		{ action: "new", key: "n", label: "新建会话" },
		{ action: "sidebar", key: "b", label: "折叠或展开侧栏" },
		{ action: "panel", key: "j", label: "打开或关闭右栏" },
		{ action: "search", key: "k", label: "搜索会话" },
		{ action: "settings", key: ",", label: "打开设置" },
		{ action: "help", key: "/", label: "查看快捷键" },
		// 数字键单独匹配（见 match），动作名为 switch-session-1～9；这一行只用于帮助与设置清单。
		{ action: "switch-session", key: "1…9", label: "切到侧栏第 1～9 个会话（按住片刻显示序号）" },
	]);

	// 插件快捷键（ctx.shortcuts.add）只能是 Mod+Shift+字母，按物理键位（event.code）认：单修饰键与文字编辑（Ctrl+A/C/V/X/Z/Y）
	// 和内置快捷键冲突；Windows 上 Ctrl+Alt 等于 AltGr，会吃掉欧洲键盘输入的字符。
	// 保留：Z 重做、V 无格式粘贴、I 开发者工具、U Linux 输入 Unicode、F 微软拼音繁简切换。
	const reserved = new Set(["Z", "V", "I", "U", "F"]);
	const pluginKey = /^Mod\+Shift\+([A-Z])$/;
	// 按登记顺序：同一按键先登记的生效，它撤下后轮到下一个。
	const plugins = [];
	/** 某个字母上生效的插件快捷键。@param {string} letter 大写字母 @returns {object | undefined} 登记 */
	const holder = (letter) => plugins.find((entry) => entry.letter === letter);
	/** 登记变化：帮助对话框与设置栏目的清单重画（renderer.js 监听）。@returns {void} */
	const changed = () => window.dispatchEvent?.(new window.Event("flower-shortcuts"));

	/**
	 * 判断按键是否为全局快捷键。macOS 只认 Cmd，其余平台只认 Ctrl，避免截获 macOS 文本框的 Ctrl 编辑键。
	 * 输入法组字、按住不放的重复、已被其他处理器接管的按键，以及带 Alt 的组合都不算；带 Shift 的只认插件快捷键。
	 * 主键盘的数字键按物理位置认：AZERTY 等布局不按 Shift 时键值不是数字。小键盘只在输出数字时认，
	 * 关掉 Num Lock 时它是 End、Home、方向键等编辑键，Ctrl 加这些键要留给文本框。
	 * @param {KeyboardEvent} event 按键事件
	 * @param {boolean} mac 是否为 macOS
	 * @returns {string | undefined} 命中的动作，数字键为 switch-session-1～9，插件快捷键为 plugin-<字母>
	 */
	function match(event, mac) {
		if (event.isComposing || event.keyCode === 229 || event.repeat || event.defaultPrevented) return;
		if (event.altKey) return;
		if (mac ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey) return;
		// 带 Shift 的只认插件登记的 Mod+Shift+字母，动作名为 plugin-<字母>。
		if (event.shiftKey) {
			const letter = /^Key([A-Z])$/.exec(event.code ?? "")?.[1];
			return letter && holder(letter) ? `plugin-${letter}` : undefined;
		}
		const digit =
			/^Digit([1-9])$/.exec(event.code ?? "")?.[1] ??
			(/^Numpad[1-9]$/.test(event.code ?? "") && /^[1-9]$/.test(event.key) ? event.key : undefined);
		if (digit) return `switch-session-${digit}`;
		const key = event.key?.toLowerCase();
		return table.find((entry) => entry.key === key)?.action;
	}

	/**
	 * 补发按下事件被吃掉的快捷键。搜狗等输入法会在按下到达窗口前吞掉 Ctrl+, 之类的组合，只放行抬起：
	 * 记下窗口收到过按下的按键，抬起时若没见过同一按键的按下，就按抬起事件判断是否为快捷键。
	 * 先松开 Ctrl 再松开字符键时抬起不带修饰键，无法确认是快捷键，不补发。
	 * @param {boolean} mac 是否为 macOS
	 * @returns {{down(event: KeyboardEvent): void, up(event: KeyboardEvent): string | undefined, reset(): void}} 按下记录、抬起判断与清空
	 */
	function tracker(mac) {
		const pressed = new Set();
		return {
			down(event) {
				pressed.add(event.code);
			},
			up(event) {
				if (pressed.delete(event.code)) return;
				return match(event, mac);
			},
			// 窗口失焦时抬起可能落在别处，清空记录，免得残留的按下记录挡住下一次补发。
			reset() {
				pressed.clear();
			},
		};
	}

	/**
	 * 按平台写出某个动作的按键。
	 * @param {string} action 动作
	 * @param {boolean} mac 是否为 macOS
	 * @returns {{keys: string[], aria: string}} 显示用的按键与 aria-keyshortcuts 值
	 */
	function keys(action, mac) {
		const { key } = table.find((entry) => entry.action === action);
		return { keys: [mac ? "⌘" : "Ctrl", key.toUpperCase()], aria: `${mac ? "Meta" : "Control"}+${key.toUpperCase()}` };
	}

	// 只用于展示的现有按键（D3）：输入框与右栏的按键由各自组件处理，这里不参与匹配。mod 按平台写成 Ctrl 或 ⌘。
	const reference = Object.freeze([
		{
			group: "输入框",
			items: [
				{ label: "发送；运行中直接插话", combos: [["Enter"]] },
				{ label: "运行中排到下一轮", combos: [["mod", "Enter"]] },
				{ label: "换行", combos: [["Shift", "Enter"]] },
				{ label: "召回本会话已发的输入", combos: [["↑"], ["↓"]] },
				{ label: "召回后恢复原来的草稿", combos: [["Esc"]] },
				{
					label: "调整排队消息的顺序",
					combos: [
						["alt", "↑"],
						["alt", "↓"],
					],
				},
			],
		},
		{
			group: "右栏",
			items: [
				{ label: "提交 Git 变更", combos: [["mod", "Enter"]] },
				{ label: "文件树展开与折叠", combos: [["→"], ["←"]] },
				{ label: "在源码中查找", combos: [["mod", "F"]] },
			],
		},
	]);

	/**
	 * 按平台列出全部快捷键分组：「全局」来自 table，「输入框」「右栏」来自 reference。
	 * @param {boolean} mac 是否为 macOS
	 * @returns {{group: string, items: {label: string, combos: string[][]}[]}[]} 分组清单
	 */
	function groups(mac) {
		const names = { mod: mac ? "⌘" : "Ctrl", alt: mac ? "⌥" : "Alt", Enter: mac ? "Return" : "Enter" };
		// 只有和修饰键一起按的 Enter 在 macOS 写成 Return，单独的 Enter 保持原样。
		const platform = (combo) => combo.map((key) => (key === "Enter" && combo.length === 1 ? key : (names[key] ?? key)));
		// 插件分组只列生效的（被占用或保留而未生效的不列），标题后标插件名。
		const active = plugins.filter((entry) => holder(entry.letter) === entry);
		return [
			{ group: "全局", items: table.map(({ action, label }) => ({ label, combos: [keys(action, mac).keys] })) },
			...reference.map(({ group, items }) => ({
				group,
				items: items.map(({ label, combos }) => ({ label, combos: combos.map(platform) })),
			})),
			...(active.length
				? [
						{
							group: "插件",
							items: active.map(({ title, letter, plugin }) => ({
								label: `${title} · ${plugin.name}`,
								combos: [[names.mod, "Shift", letter]],
							})),
						},
					]
				: []),
		];
	}

	/**
	 * 在容器中按「全局」「输入框」「右栏」（有插件快捷键时加「插件」）分组写出快捷键清单。帮助对话框与设置栏目共用。
	 * @param {HTMLElement} container 清单容器
	 * @param {boolean} mac 是否为 macOS
	 * @returns {void}
	 */
	function render(container, mac) {
		const { element } = window.flowerUI;
		container.replaceChildren(
			...groups(mac).map(({ group, items }) => {
				const section = element("section", "shortcut-group");
				const list = element("dl", "shortcut-list");
				for (const { label, combos } of items) {
					const cell = element("dd");
					combos.forEach((combo, index) => {
						if (index) cell.append(element("span", "shortcut-or", "/"));
						cell.append(...combo.map((key) => element("kbd", "", key)));
					});
					list.append(element("dt", "", label), cell);
				}
				section.append(element("h3", "", group), list);
				return section;
			}),
		);
	}

	/**
	 * 是否只按下了快捷键的修饰键（Windows 为 Ctrl，macOS 为 Cmd），用于按住片刻显示会话序号。
	 * @param {KeyboardEvent} event 按键事件
	 * @param {boolean} mac 是否为 macOS
	 * @returns {boolean} 是否
	 */
	const modifierOnly = (event, mac) => event.key === (mac ? "Meta" : "Control");

	/**
	 * 执行插件快捷键。插件的 onPress 出错只告警（同步抛错与返回被拒绝的 Promise 都算）。
	 * @param {string} action match 给出的 plugin-<字母> @returns {boolean} 是否有生效的登记
	 */
	function press(action) {
		const entry = holder(/^plugin-([A-Z])$/.exec(action)?.[1]);
		if (!entry) return false;
		const fail = (error) => console.warn(`插件「${entry.plugin.name}」的快捷键「${entry.title}」出错`, error);
		try {
			entry.onPress()?.catch?.(fail);
		} catch (error) {
			fail(error);
		}
		return true;
	}

	window.flowerPlugins?.registry("shortcuts", {
		/**
		 * 登记插件快捷键。保留键或已被占用时这一条不生效：提示并告警，插件其余照常。
		 * @param {{id: string, key: string, title: string, onPress: () => void}} item 快捷键，key 为 "Mod+Shift+<A-Z>"
		 * @param {{id: string, name: string}} plugin 登记的插件
		 * @param {{components?: {toast?: Function}}} [kernel] 内核能力（提示条）
		 * @returns {{dispose: () => void}} 注销
		 */
		add({ id, key, title, onPress } = {}, plugin, kernel) {
			if (typeof id !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id))
				throw new Error("快捷键 id 只能用小写字母、数字与连字符");
			if (plugins.some((entry) => entry.plugin.id === plugin.id && entry.id === id))
				throw new Error(`快捷键「${id}」已登记`);
			const letter = pluginKey.exec(String(key ?? ""))?.[1];
			if (!letter) throw new Error('快捷键只能是 "Mod+Shift+<A-Z>"（Mod 在 macOS 为 Cmd，其余平台为 Ctrl）');
			const label = String(title ?? "").trim();
			if (!label || [...label].length > 40) throw new Error("快捷键要有标题 title，最多 40 字");
			if (typeof onPress !== "function") throw new Error("快捷键要提供 onPress");
			const owner = holder(letter);
			if (reserved.has(letter) || owner) {
				const combo = `${window.flower?.platform === "darwin" ? "Cmd" : "Ctrl"}+Shift+${letter}`;
				const text = owner
					? `插件「${plugin.name}」的快捷键 ${combo} 与「${owner.plugin.name}」冲突，未生效`
					: `插件「${plugin.name}」的快捷键 ${combo} 是保留键，未生效`;
				console.warn(text);
				kernel?.components?.toast?.(text, { tone: "error" });
				if (!owner) return { dispose() {} };
			}
			const entry = { id, letter, title: label, onPress, plugin: { id: plugin.id, name: plugin.name } };
			plugins.push(entry);
			changed();
			return {
				dispose() {
					plugins.splice(plugins.indexOf(entry), 1);
					changed();
				},
			};
		},
	});

	return { table, reference, match, tracker, keys, groups, render, modifierOnly, press };
})();
