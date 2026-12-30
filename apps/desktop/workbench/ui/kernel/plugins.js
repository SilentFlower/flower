/**
 * 渲染层插件内核：内置插件经 define 登记元数据与 apply(ctx)，只通过 ctx 使用内核能力。
 * 内核模块（管理页、侧栏等）经 registry 提供登记入口；renderer.js 建好内核动作后调用 activate。
 * 用户安装与开发中的外部插件由 ui/kernel/external.js 经 external 登记，启用时才加载入口模块，升级、卸载前经 undefine 撤销。
 * 随安装包提供的扩展（bundled）同样经 external 登记，但与基础插件一样不能停用、不会被撤销，且只有它们的 ctx 有 invoke。
 * 单个插件出错只跳过它并回滚已登记的项，「插件」设置页标红；停用前先过各登记项的离开确认。
 */
window.flowerPlugins = (() => {
	const storageKey = "flower.desktop.plugins.v1";
	// 插件接口版本，与主进程 plugin-manifest.mjs 的 pluginApiVersion 一致。
	const apiVersion = "1.13";
	const pluginId = /^[a-z0-9][a-z0-9-]{0,63}$/;
	const loadLimit = 5000;
	const definitions = new Map();
	// 已激活插件的作用域：登记项与监听按登记顺序记下，停用时逆序释放。
	const scopes = new Map();
	const failures = new Map();
	const listeners = new Map();
	const registries = new Map();
	// 外部插件入口模块加载后的 apply，重新启用时不再加载；loading 是正在加载的插件。
	const loaded = new Map();
	const loading = new Set();
	let core;
	// 内置插件的停用名单（页面本机存储）；外部插件（用户安装与开发中）的启停以主进程为准，记在 externalEnabled。
	let disabled = new Set();
	const externalEnabled = new Map();
	// 能力在主进程的内置插件（backend）：id → { available, enabled }，跟着工作台状态走，本机名单管不住它们。
	const backends = new Map();
	try {
		const saved = JSON.parse(window.localStorage.getItem(storageKey));
		if (Array.isArray(saved?.disabled)) disabled = new Set(saved.disabled.filter((id) => typeof id === "string"));
	} catch {
		// 记录不可读时全部启用。
	}

	// 出错原因不能为空：页面按有没有原因判断激活是否失败（new Error() 的 message 是空字符串）。
	const reason = (error) => String(error?.message ?? error) || "插件出错，没有给出原因";
	// 主进程调用出错时去掉 Electron 加在前面的调用说明，插件拿到的是原因本身。
	const remote = (promise) =>
		promise.catch((error) => {
			throw new Error(String(error?.message ?? error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, ""));
		});
	/**
	 * 外部插件（非随安装包提供）的启停在主进程；内置与随安装包提供的看本机名单。
	 * 旧名单没能迁移给主进程时（写盘失败）名单里的外部插件仍按停用算，免得升级后被停用的插件代码突然执行。
	 * @param {object} plugin 插件 @returns {boolean} 是否停用
	 */
	// 企业策略强制停用的内置功能（preload 首帧前同步交来）：不激活，「插件」页显示为停用且不能打开。
	const forced = new Set(window.flower?.policy?.disabled ?? []);
	const isDisabled = (plugin) =>
		forced.has(plugin.id) ||
		(plugin.backend ? !backends.get(plugin.id)?.enabled : disabled.has(plugin.id)) ||
		(Boolean(plugin.external) && !plugin.external.bundled && externalEnabled.get(plugin.id) === false);

	function persist() {
		try {
			window.localStorage.setItem(storageKey, JSON.stringify({ disabled: [...disabled].sort() }));
		} catch {
			console.warn("插件启用状态保存失败，只在本次运行内生效");
		}
	}

	/**
	 * 向订阅者发出事件。单个监听出错只记告警，不影响其他监听与内核。
	 * @param {"state"|"push"|"theme"|"session"|"navigate"|"plugins"|"identity"} event 事件名 @param {unknown} [payload] 事件数据 @returns {void}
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

	/** 逆序释放作用域里的登记项与监听。@param {{handles: object[], released?: boolean}} scope 插件作用域 */
	function release(scope) {
		scope.released = true;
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
		// 登记得到的句柄记进作用域；返回的注销函数只释放这一项。作用域已释放（插件停用后还在登记）时立即撤下。
		const own = (handle) => {
			if (scope.released) {
				handle.dispose();
				return () => {};
			}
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
			// 随安装包提供的扩展调到自己在主进程登记的方法；去掉 Electron 加在错误前面的调用说明，扩展拿到的是原因本身。
			...(plugin.external?.bundled && {
				invoke: (name, ...args) => remote(window.flower.extensions.invoke(plugin.id, name, args)),
			}),
			// 外部插件的网络请求与配置项：请求由主进程代发、只放行清单 network 声明的地址，返回标准 Response。
			...(plugin.external && {
				async fetch(url, init = {}) {
					// 进程间只能传可结构化克隆的值：请求头可以是 Headers，请求体可以是 Blob，先换成普通对象与 ArrayBuffer。
					const { method, headers, body } = init;
					const request = {
						...(method && { method }),
						...(headers && { headers: Object.fromEntries(new Headers(headers)) }),
						...(body !== undefined && body !== null && { body: body instanceof Blob ? await body.arrayBuffer() : body }),
					};
					const result = await remote(window.flower.plugins.fetch(plugin.id, String(url), request));
					const empty = [204, 205, 304].includes(result.status);
					return new Response(empty ? null : result.body, {
						status: result.status,
						statusText: result.statusText,
						headers: result.headers,
					});
				},
				config: Object.freeze({
					values: async () => (await remote(window.flower.plugins.config(plugin.id))).values,
					set: async (key, value) => remote(window.flower.plugins.setConfig(plugin.id, key, value)),
				}),
			}),
			/**
			 * 发系统通知（ui/kernel/entries.js）：标题前由 Flower 加插件名，窗口在前台时改成页面提示条。
			 * @param {{title?: string, body: string, session?: string, page?: string}} options 通知
			 * @returns {Promise<{shown: boolean, reason?: string}>} 是否发出与原因
			 */
			notify: (options) => window.flowerEntries.notify(options, plugin, core),
			// 企业版登录后的当前用户 { user: { id, name, avatar? } }，没有登录要求或未登录时为 undefined（ui/kernel/gate.js）。
			identity: () => window.flowerGate.identity(),
			on(event, listener) {
				if (!listeners.has(event)) listeners.set(event, new Set());
				listeners.get(event).add(listener);
				return own({ dispose: () => listeners.get(event).delete(listener) });
			},
			// 外部插件的皮肤带上 external 标记：安全启动时首帧不套用这类快照。
			theme: Object.freeze({
				register: (skin) =>
					own({ dispose: window.flowerTheme.register(plugin.external ? { ...skin, external: true } : skin) }),
			}),
			// 图标：加自己的（用「插件 id:图标名」引用），或替换精灵里已有的（盖在皮肤图标之上）；停用插件即移除、恢复。
			icons: Object.freeze({
				add: (name, svg) => own({ dispose: window.flowerTheme.addIcon(plugin.id, name, svg) }),
				replace: (name, svg) => own({ dispose: window.flowerTheme.replaceIcon(name, svg) }),
			}),
			// 插件管理（「插件」设置页用）：列出插件与启用、停用；安装、卸载等由 ui/kernel/external.js 提供。
			plugins: Object.freeze({
				list,
				setEnabled,
				// 插件自己的设置页在侧栏里用的图标，没有时为空。
				icon: (id) => window.flowerManagement?.iconOf(id),
				safe: () => Boolean(window.flowerExternal?.safe),
				// 企业策略是否允许员工装插件（开源版总是允许）。
				allowInstall: () => window.flower?.policy?.plugins?.allowInstall !== false,
				choose: () => window.flowerExternal.choose(),
				develop: () => window.flowerExternal.develop(),
				devtools: () => window.flowerExternal.devtools(),
				install: (summary) => window.flowerExternal.install(summary),
				discard: (summary) => window.flowerExternal.discard(summary),
				uninstall: (id) => window.flowerExternal.uninstall(id),
				recover: () => window.flowerExternal.recover(),
				settings: (id) => window.flowerExternal?.settings(id) ?? [],
				config: (id) => remote(window.flower.plugins.config(id)),
				setConfig: (id, key, value) => remote(window.flower.plugins.setConfig(id, key, value)),
				// 插件带的 MCP 服务与程序的连接状态（多次退出被停止的程序在「插件」页说明并可重新启动）。
				programs: () => remote(window.flower.plugins.programs()),
				restart: (id) => remote(window.flower.plugins.restart(id)),
			}),
		};
		for (const [name, methods] of registries)
			ctx[name] = Object.freeze(
				Object.fromEntries(
					Object.entries(methods).map(([method, add]) => [method, (item) => own(add(item, plugin, core))]),
				),
			);
		return Object.freeze(ctx);
	}

	/**
	 * 激活插件：apply 可返回一个收尾函数，停用时先于登记项释放调用。
	 * @param {object} plugin 插件定义 @param {(ctx: object) => unknown} [apply] 外部插件加载得到的 apply
	 * @returns {boolean} 是否激活成功
	 */
	function start(plugin, apply = plugin.apply) {
		const scope = { handles: [] };
		try {
			const cleanup = apply(context(plugin, scope));
			// 激活须同步完成：异步登记会落在停用后已释放的作用域之外，无法按作用域撤下。
			if (typeof cleanup?.then === "function") throw new Error("activate 须同步完成，不能返回 Promise");
			if (typeof cleanup === "function") scope.handles.push({ dispose: cleanup });
			scopes.set(plugin.id, scope);
			failures.delete(plugin.id);
			return true;
		} catch (error) {
			release(scope);
			failures.set(plugin.id, reason(error));
			console.warn(`插件「${plugin.name}」加载失败，已跳过`, error);
			return false;
		}
	}

	/**
	 * 加载并激活外部插件：首次启用时才加载入口模块（限时 5 秒），结果缓存；加载期间被撤销定义的不再激活。
	 * @param {object} plugin 外部插件定义 @returns {Promise<boolean>} 是否激活成功
	 */
	async function startExternal(plugin) {
		loading.add(plugin.id);
		emit("plugins");
		let timer;
		try {
			if (!loaded.has(plugin.id)) {
				const apply = await Promise.race([
					plugin.load(),
					new Promise((_resolve, reject) => {
						timer = setTimeout(() => reject(new Error(`加载超过 ${loadLimit / 1000} 秒`)), loadLimit);
					}),
				]);
				if (typeof apply !== "function") throw new Error("插件没有可激活的内容");
				if (definitions.get(plugin.id) !== plugin) return false;
				loaded.set(plugin.id, apply);
			}
			return definitions.get(plugin.id) === plugin && start(plugin, loaded.get(plugin.id));
		} catch (error) {
			if (definitions.get(plugin.id) === plugin) failures.set(plugin.id, reason(error));
			console.warn(`插件「${plugin.name}」加载失败，已跳过`, error);
			return false;
		} finally {
			clearTimeout(timer);
			loading.delete(plugin.id);
		}
	}

	/**
	 * 定义一个插件；元数据只在这里写一份。
	 * @param {{id: string, name: string, basic?: boolean, order?: number, backend?: object, apply: (ctx: object) => void}} plugin basic 为不可停用的基础插件，order 越小越先激活；
	 *   backend 给能力在主进程的插件用：{ state(工作台状态) → { available, enabled }, set(host, enabled) → Promise, consent?, official? }，启停以主进程为准，consent 是启用前要用户同意的说明，
	 *   official 给要另外下载文件的官方插件用：{ icon, description, components: { 组件 id: 卡片上的叫法 } }，单独列在「插件」页的「官方插件」里
	 * @returns {void}
	 */
	function define({ id, name, basic = false, order = 1000, backend, apply }) {
		if (typeof id !== "string" || !pluginId.test(id)) throw new Error("插件 id 只能用小写字母、数字与连字符");
		if (definitions.has(id)) throw new Error(`插件「${id}」已定义`);
		if (typeof apply !== "function") throw new Error(`插件「${id}」缺少 apply`);
		const plugin = Object.freeze({
			id,
			name: String(name || id),
			basic: Boolean(basic),
			order: Number(order) || 0,
			...(backend && { backend: Object.freeze({ ...backend }) }),
			apply,
		});
		definitions.set(id, plugin);
		if (core && !isDisabled(plugin)) {
			start(plugin);
			emit("plugins");
		}
	}

	/**
	 * 记下主进程里的启停并照着激活或撤下。同样的状态不重复处理：激活失败的不会每次状态更新都重试。
	 * @param {object} plugin 带 backend 的内置插件 @param {{available?: boolean, enabled?: boolean}} [state] 主进程的状态
	 * @returns {boolean} 是否有变化
	 */
	function follow(plugin, { available, enabled } = {}) {
		const next = { available: available === true, enabled: available === true && enabled === true };
		const before = backends.get(plugin.id);
		if (before?.available === next.available && before.enabled === next.enabled) return false;
		backends.set(plugin.id, next);
		const scope = scopes.get(plugin.id);
		if (!isDisabled(plugin)) {
			if (!scope) start(plugin);
		} else {
			if (scope) release(scope);
			scopes.delete(plugin.id);
			failures.delete(plugin.id);
		}
		return true;
	}

	/** 工作台状态更新：先让 backend 插件跟上，再通知订阅者。@param {object} state 工作台状态 @returns {void} */
	function sync(state) {
		const changed = [...definitions.values()].filter(
			(plugin) => plugin.backend && follow(plugin, plugin.backend.state(state)),
		);
		if (changed.length) emit("plugins");
		emit("state", state);
	}

	/**
	 * 登记一个外部插件（用户安装、开发中的插件或随安装包提供的扩展）。停用中的不加载、不执行任何代码；随安装包提供的不能停用。
	 * @param {{id: string, name: string, version: string, dev?: boolean, bundled?: boolean, enabled?: boolean, description?: string, kinds?: string[], load: () => Promise<(ctx: object) => unknown>}} spec
	 *   load 加载入口模块并返回 apply(ctx)；enabled 为主进程记录的启停；description 与 kinds（提供什么）只给「插件」页显示
	 * @returns {Promise<{enabled: boolean, error?: string}>} 是否已激活；激活失败时带原因
	 */
	async function external({
		id,
		name,
		version,
		dev = false,
		bundled = false,
		enabled = true,
		description = "",
		kinds = [],
		load,
	}) {
		if (!core) throw new Error("外部插件须在内核激活后登记");
		if (typeof id !== "string" || !pluginId.test(id)) throw new Error("插件 id 只能用小写字母、数字与连字符");
		if (definitions.has(id)) throw new Error(`插件「${id}」已定义`);
		if (typeof load !== "function") throw new Error(`插件「${id}」缺少 load`);
		const plugin = Object.freeze({
			id,
			name: String(name || id),
			// 随安装包提供的扩展由企业管理员决定装哪些，员工不能停用（按基础插件处理，停用名单里的记录忽略）。
			basic: Boolean(bundled),
			order: 10000,
			external: Object.freeze({
				version: String(version),
				dev: Boolean(dev),
				...(bundled && { bundled: true }),
				description: String(description),
				kinds: Object.freeze([...kinds]),
			}),
			load,
		});
		definitions.set(id, plugin);
		// 只在第一次定义时取主进程给的值：重新定义（升级、卸载失败恢复、开发重载）用的插件信息可能是切换前取的。
		if (!bundled && !externalEnabled.has(id)) externalEnabled.set(id, enabled !== false);
		if (!bundled && isDisabled(plugin)) {
			emit("plugins");
			return { enabled: false };
		}
		const started = await startExternal(plugin);
		emit("plugins");
		return started ? { enabled: true } : { enabled: false, error: failures.get(id) };
	}

	/**
	 * 撤销外部插件的定义（升级、开发重载、卸载前调用）：先按停用流程过离开确认并释放登记项。启用状态保留给同 id 的新定义。
	 * @param {string} id 插件 id
	 * @returns {Promise<boolean>} 是否已撤销；离开确认被取消或不是外部插件时为 false
	 */
	async function undefine(id) {
		const plugin = definitions.get(id);
		if (!plugin?.external || plugin.external.bundled) return false;
		const scope = scopes.get(id);
		for (const handle of scope?.handles ?? []) if (handle.release && !(await handle.release())) return false;
		if (definitions.get(id) !== plugin) return false;
		if (scope) release(scope);
		scopes.delete(id);
		failures.delete(id);
		loaded.delete(id);
		definitions.delete(id);
		emit("plugins");
		return true;
	}

	/**
	 * 卸载成功后从停用名单里去掉该插件（卸载失败时保留，重新定义仍是停用）。
	 * @param {string} id 插件 id @returns {void}
	 */
	function forget(id) {
		if (definitions.has(id)) return;
		externalEnabled.delete(id);
		if (disabled.delete(id)) persist();
	}

	/**
	 * 内核模块提供登记入口。传一个函数时插件经 ctx[name].add(item) 使用；传对象时每个键是一个方法（如 ctx.composer.addButton）。
	 * @param {string} name 入口名（如 settings、pages、sidebar、composer）
	 * @param {Function | Record<string, (item: object, plugin: object, kernel: object) => {dispose: () => void, release?: () => Promise<boolean>}>} add
	 *   登记一项，返回释放与离开确认；第三个参数是内核能力（如提示条 components.toast）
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
			if (!isDisabled(plugin) || plugin.basic) start(plugin);
		emit("plugins");
	}

	/**
	 * 启用或停用插件。停用前逐项过离开确认（如设置页有未保存的修改），任一项取消即不停用；启用时激活失败则保持停用。
	 * @param {string} id 插件 id @param {boolean} enabled 是否启用
	 * @returns {Promise<boolean>} 是否已切换
	 */
	async function setEnabled(id, enabled) {
		const plugin = definitions.get(id);
		if (!plugin || plugin.basic || forced.has(id)) return false;
		if (plugin.backend) {
			for (const handle of (!enabled && scopes.get(id)?.handles) || [])
				if (handle.release && !(await handle.release())) return false;
			try {
				await plugin.backend.set(core.host, enabled);
			} catch (error) {
				console.warn(`插件「${plugin.name}」${enabled ? "启用" : "停用"}没有保存`, error);
				return false;
			}
			follow(plugin, { available: true, enabled });
			emit("plugins");
			return !enabled || scopes.has(id);
		}
		// 外部插件的启停记在主进程（它的技能、子代理、MCP 与工具据此生效）：写成功才算切换。
		const hosted = Boolean(plugin.external);
		if (enabled) {
			if (!scopes.has(id)) {
				if (plugin.load) await startExternal(plugin);
				else start(plugin);
			}
			// 激活失败：保持停用，失败原因留在列表里。
			if (!scopes.has(id)) {
				emit("plugins");
				return false;
			}
			if (hosted) {
				try {
					await window.flower.plugins.setEnabled(id, true);
				} catch (error) {
					release(scopes.get(id));
					scopes.delete(id);
					console.warn(`插件「${plugin.name}」启用没有保存`, error);
					emit("plugins");
					return false;
				}
				externalEnabled.set(id, true);
				if (disabled.delete(id)) persist();
			} else {
				disabled.delete(id);
				persist();
			}
		} else {
			const scope = scopes.get(id);
			for (const handle of scope?.handles ?? []) if (handle.release && !(await handle.release())) return false;
			if (hosted) {
				try {
					await window.flower.plugins.setEnabled(id, false);
				} catch (error) {
					console.warn(`插件「${plugin.name}」停用没有保存`, error);
					return false;
				}
				externalEnabled.set(id, false);
			}
			if (scope) release(scope);
			scopes.delete(id);
			failures.delete(id);
			if (!hosted) {
				disabled.add(id);
				persist();
			}
		}
		emit("plugins");
		return true;
	}

	/**
	 * 升级前外部插件的启停也记在本机名单里：取出名单里不是已定义插件的 id（内置插件此时已全部定义），交主进程迁移后从名单去掉。
	 * @returns {string[]} 旧名单里的外部插件 id
	 */
	function legacyDisabled() {
		return [...disabled].filter((id) => !definitions.has(id));
	}

	/** 迁移成功后从本机名单去掉这些 id。@param {string[]} ids 已交给主进程的 id @returns {void} */
	function dropLegacy(ids) {
		let changed = false;
		for (const id of ids) changed = disabled.delete(id) || changed;
		if (changed) persist();
	}

	/**
	 * 列出已定义的插件与状态。
	 * 这台电脑用不了的 backend 插件不列；consent 为启用前要先给用户看的说明，official 为官方插件的图标、说明与组件叫法。
	 * @returns {{id: string, name: string, basic: boolean, enabled: boolean, locked?: boolean, consent?: string, official?: {icon: string, description: string, components?: Record<string, string>}, error?: string, external?: {version: string, dev: boolean, bundled?: true, description: string, kinds: string[]}, loading?: boolean}[]} 按 order 排列，外部插件在后；locked 为企业策略强制停用
	 */
	function list() {
		return (
			[...definitions.values()]
				.filter(({ id, backend }) => !backend || forced.has(id) || backends.get(id)?.available)
				// 外部插件同为 order 10000，按 id 排；内置插件同 order 时保持定义顺序。
				.sort((a, b) => a.order - b.order || (a.external && b.external ? (a.id < b.id ? -1 : 1) : 0))
				.map(({ id, name, basic, backend, external }) => ({
					id,
					name,
					basic,
					enabled: basic || !isDisabled({ id, backend, external }),
					...(forced.has(id) && { locked: true }),
					...(backend?.consent && { consent: backend.consent }),
					...(backend?.official && { official: backend.official }),
					...(failures.has(id) && { error: failures.get(id) }),
					...(external && { external }),
					...(loading.has(id) && { loading: true }),
				}))
		);
	}

	// 深浅切换或换皮肤后通知插件。
	window.addEventListener("flower-theme", () => emit("theme"));
	return Object.freeze({
		apiVersion,
		define,
		external,
		undefine,
		forget,
		registry,
		activate,
		setEnabled,
		list,
		emit,
		sync,
		legacyDisabled,
		dropLegacy,
	});
})();
