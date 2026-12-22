/**
 * 渲染层插件内核：内置插件经 define 登记元数据与 apply(ctx)，只通过 ctx 使用内核能力。
 * 内核模块（管理页、侧栏等）经 registry 提供登记入口；renderer.js 建好内核动作后调用 activate。
 * 单个插件出错只跳过它并回滚已登记的项，「插件」设置页标红；停用前先过各登记项的离开确认。
 */
window.flowerPlugins = (() => {
	const storageKey = "flower.desktop.plugins.v1";
	const definitions = new Map();
	// 已激活插件的作用域：登记项与监听按登记顺序记下，停用时逆序释放。
	const scopes = new Map();
	const failures = new Map();
	const listeners = new Map();
	const registries = new Map();
	let core;
	let disabled = new Set();
	try {
		const saved = JSON.parse(window.localStorage.getItem(storageKey));
		if (Array.isArray(saved?.disabled)) disabled = new Set(saved.disabled.filter((id) => typeof id === "string"));
	} catch {
		// 记录不可读时全部启用。
	}

	function persist() {
		try {
			window.localStorage.setItem(storageKey, JSON.stringify({ disabled: [...disabled].sort() }));
		} catch {
			console.warn("插件启用状态保存失败，只在本次运行内生效");
		}
	}

	/**
	 * 向订阅者发出事件。单个监听出错只记告警，不影响其他监听与内核。
	 * @param {"state"|"push"|"theme"|"session"|"navigate"|"plugins"} event 事件名 @param {unknown} [payload] 事件数据 @returns {void}
	 */
	function emit(event, payload) {
		for (const listener of [...(listeners.get(event) ?? [])]) {
			try {
				listener(payload);
			} catch (error) {
				console.warn(`插件监听「${event}」出错`, error);
			}
		}
	}

	/** 逆序释放作用域里的登记项与监听。@param {{handles: object[]}} scope 插件作用域 */
	function release(scope) {
		for (const handle of scope.handles.splice(0).reverse()) {
			try {
				handle.dispose();
			} catch (error) {
				console.warn("插件登记项释放出错", error);
			}
		}
	}

	/** 本插件的本机存储，键名带插件前缀。@param {string} id 插件 id @returns {object} 读写入口 */
	function storage(id) {
		const key = (name) => `flower.plugin.${id}.${name}`;
		return Object.freeze({
			get(name) {
				try {
					return JSON.parse(window.localStorage.getItem(key(name)));
				} catch {
					return null;
				}
			},
			set: (name, value) => window.localStorage.setItem(key(name), JSON.stringify(value)),
			remove: (name) => window.localStorage.removeItem(key(name)),
		});
	}

	function context(plugin, scope) {
		// 登记得到的句柄记进作用域；返回的注销函数只释放这一项。
		const own = (handle) => {
			scope.handles.push(handle);
			return () => {
				const index = scope.handles.indexOf(handle);
				if (index < 0) return;
				scope.handles.splice(index, 1);
				handle.dispose();
			};
		};
		const ctx = {
			id: plugin.id,
			state: () => core.state(),
			host: core.host,
			actions: core.actions,
			components: core.components,
			storage: storage(plugin.id),
			on(event, listener) {
				if (!listeners.has(event)) listeners.set(event, new Set());
				listeners.get(event).add(listener);
				return own({ dispose: () => listeners.get(event).delete(listener) });
			},
			theme: Object.freeze({ register: (skin) => own({ dispose: window.flowerTheme.register(skin) }) }),
			// 替换精灵里的图标，盖在皮肤图标之上；停用插件即恢复。
			icons: Object.freeze({ replace: (name, svg) => own({ dispose: window.flowerTheme.replaceIcon(name, svg) }) }),
			// 插件管理（「插件」设置页用）：列出插件与启用、停用。
			plugins: Object.freeze({ list, setEnabled }),
		};
		for (const [name, methods] of registries)
			ctx[name] = Object.freeze(
				Object.fromEntries(Object.entries(methods).map(([method, add]) => [method, (item) => own(add(item, plugin))])),
			);
		return Object.freeze(ctx);
	}

	function start(plugin) {
		const scope = { handles: [] };
		try {
			plugin.apply(context(plugin, scope));
			scopes.set(plugin.id, scope);
			failures.delete(plugin.id);
		} catch (error) {
			release(scope);
			failures.set(plugin.id, String(error?.message ?? error));
			console.warn(`插件「${plugin.name}」加载失败，已跳过`, error);
		}
	}

	/**
	 * 定义一个插件；元数据只在这里写一份。
	 * @param {{id: string, name: string, basic?: boolean, order?: number, apply: (ctx: object) => void}} plugin basic 为不可停用的基础插件，order 越小越先激活
	 * @returns {void}
	 */
	function define({ id, name, basic = false, order = 1000, apply }) {
		if (typeof id !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id))
			throw new Error("插件 id 只能用小写字母、数字与连字符");
		if (definitions.has(id)) throw new Error(`插件「${id}」已定义`);
		if (typeof apply !== "function") throw new Error(`插件「${id}」缺少 apply`);
		const plugin = Object.freeze({
			id,
			name: String(name || id),
			basic: Boolean(basic),
			order: Number(order) || 0,
			apply,
		});
		definitions.set(id, plugin);
		if (core && !disabled.has(id)) {
			start(plugin);
			emit("plugins");
		}
	}

	/**
	 * 内核模块提供登记入口。传一个函数时插件经 ctx[name].add(item) 使用；传对象时每个键是一个方法（如 ctx.composer.addButton）。
	 * @param {string} name 入口名（如 settings、pages、sidebar、composer）
	 * @param {Function | Record<string, (item: object, plugin: object) => {dispose: () => void, release?: () => Promise<boolean>}>} add 登记一项，返回释放与离开确认
	 * @returns {void}
	 */
	function registry(name, add) {
		if (core) throw new Error("登记入口须在插件激活前提供");
		registries.set(name, typeof add === "function" ? { add } : add);
	}

	/**
	 * 按 order 激活全部未停用的插件。只调用一次。
	 * @param {{state: () => object, host: object, actions: object, components: object}} kernel 内核能力
	 * @returns {void}
	 */
	function activate(kernel) {
		if (core) return;
		core = Object.freeze(kernel);
		for (const plugin of [...definitions.values()].sort((a, b) => a.order - b.order))
			if (!disabled.has(plugin.id) || plugin.basic) start(plugin);
		emit("plugins");
	}

	/**
	 * 启用或停用插件。停用前逐项过离开确认（如设置页有未保存的修改），任一项取消即不停用；启用时激活失败则保持停用。
	 * @param {string} id 插件 id @param {boolean} enabled 是否启用
	 * @returns {Promise<boolean>} 是否已切换
	 */
	async function setEnabled(id, enabled) {
		const plugin = definitions.get(id);
		if (!plugin || plugin.basic) return false;
		if (enabled) {
			if (!scopes.has(id)) start(plugin);
			// 激活失败：保持停用，失败原因留在列表里。
			if (!scopes.has(id)) {
				emit("plugins");
				return false;
			}
			disabled.delete(id);
			persist();
		} else {
			const scope = scopes.get(id);
			for (const handle of scope?.handles ?? []) if (handle.release && !(await handle.release())) return false;
			if (scope) release(scope);
			scopes.delete(id);
			failures.delete(id);
			disabled.add(id);
			persist();
		}
		emit("plugins");
		return true;
	}

	/** 列出已定义的插件与状态。@returns {{id: string, name: string, basic: boolean, enabled: boolean, error?: string}[]} 按 order 排列 */
	function list() {
		return [...definitions.values()]
			.sort((a, b) => a.order - b.order)
			.map(({ id, name, basic }) => ({
				id,
				name,
				basic,
				enabled: basic || !disabled.has(id),
				...(failures.has(id) && { error: failures.get(id) }),
			}));
	}

	// 深浅切换或换皮肤后通知插件。
	window.addEventListener("flower-theme", () => emit("theme"));
	return Object.freeze({ define, registry, activate, setEnabled, list, emit });
})();
