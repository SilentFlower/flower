/**
 * 外部插件（用户安装的插件）在页面里的加载与安装流程。renderer.js 激活内置插件后调用 start；
 * 「插件」设置页经 ctx.plugins 调用选择、安装与卸载。页面代码经 flower-plugin://<id>/<stamp>/ 读取，
 * stamp 每次安装都不同，浏览器因此会执行新代码。设计见任务 12-22-desktop-plugin-install 的 design.md 第 3.4 节。
 */
window.flowerExternal = (() => {
	const kernel = window.flowerPlugins;
	const host = window.flower.plugins;
	// id → 主进程给的插件信息，升级失败、卸载失败时用来重新定义。
	const entries = new Map();
	let safe = false;
	// 旧停用名单本次运行已交给主进程（恢复安全启动时重新加载不再交）。
	let migrated = false;
	// 本页已把随安装包提供的扩展的结果报给主进程。
	let reported = false;
	// 本页第一次加载已经结束（含失败）。
	let loaded = false;
	let queue = Promise.resolve();
	let notify = () => {};
	const message = (error) =>
		String(error?.message ?? error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");

	// 插件样式表的登记入口（ctx.styles.add）：插在皮肤样式表之前，皮肤始终最后生效；停用即移除。
	kernel.registry("styles", (href) => {
		if (typeof href !== "string" || !href) throw new Error("样式表地址无效");
		const link = document.createElement("link");
		link.rel = "stylesheet";
		link.href = href;
		link.dataset.plugin = "true";
		document.head.insertBefore(link, document.head.querySelector("link[data-skin]"));
		return { dispose: () => link.remove() };
	});

	// 插件给 AI 加的工具（ctx.tools.register）：描述整份交给主进程，调用经审批后由主进程发回本页执行。
	// 插件 id → Map(工具名 → { item, instance })；instance 每次登记都不同，主进程据此判断审批期间插件是否重新登记过。
	const pageTools = new Map();
	let instances = 0;
	const toolName = /^[a-z][a-z0-9_]{0,47}$/;
	// 调用编号 → 中止控制（主进程通知取消或超时时中止）。
	const running = new Map();

	/** 把一个插件当前的工具描述交给主进程（同一轮里多次登记只交一次）。@param {string} id 插件 id */
	const publishTools = (() => {
		const due = new Set();
		return (id) => {
			if (due.has(id)) return;
			due.add(id);
			queueMicrotask(() => {
				due.delete(id);
				const descriptors = [...(pageTools.get(id)?.values() ?? [])].map(({ item, instance }) => ({
					name: item.name,
					description: item.description,
					inputSchema: item.inputSchema,
					readOnly: item.readOnly === true,
					...(item.timeout !== undefined && { timeout: item.timeout }),
					instance,
				}));
				host.tools(id, descriptors).catch((error) => console.warn(`插件「${id}」的工具没能交给主进程`, error));
			});
		};
	})();

	kernel.registry("tools", {
		register(item, plugin) {
			if (!plugin.external) throw new Error("只有外部插件可以登记工具");
			if (typeof item?.name !== "string" || !toolName.test(item.name))
				throw new Error("工具名只能用小写字母、数字与下划线，以字母开头，最长 48 个字符");
			if (typeof item.description !== "string" || !item.description.trim()) throw new Error("工具要有说明 description");
			if (typeof item.run !== "function") throw new Error("工具要提供 run(input, context)");
			if (item.timeout !== undefined && !(Number.isInteger(item.timeout) && item.timeout >= 1 && item.timeout <= 600))
				throw new Error("工具的 timeout 要是 1～600 秒");
			const owned = pageTools.get(plugin.id) ?? new Map();
			if (owned.has(item.name)) throw new Error(`工具「${item.name}」已登记`);
			const entry = { item, instance: ++instances };
			owned.set(item.name, entry);
			pageTools.set(plugin.id, owned);
			publishTools(plugin.id);
			return {
				dispose() {
					if (owned.get(item.name) !== entry) return;
					owned.delete(item.name);
					if (!owned.size) pageTools.delete(plugin.id);
					publishTools(plugin.id);
				},
			};
		},
	});

	/**
	 * 执行主进程发来的工具调用，结果整理成可跨进程传的 { content, isError }；运行中被取消时不再交回。
	 * @param {{callId: string, id: string, name: string, instance: number, input: object, session: string}} call 调用
	 * @returns {Promise<void>}
	 */
	async function runTool({ callId, id, name, instance, input, session }) {
		const entry = pageTools.get(id)?.get(name);
		const controller = new AbortController();
		running.set(callId, controller);
		let result;
		try {
			if (!entry) throw new Error("插件工具已不可用");
			// 主进程按某次登记审批的调用：期间撤下又重新登记（开发重载、替换工具）时不执行新代码。
			if (entry.instance !== instance) throw new Error("插件工具已更新，请重试");
			const value = await entry.item.run(input ?? {}, Object.freeze({ signal: controller.signal, session }));
			result =
				typeof value === "string"
					? { content: [{ type: "text", text: value }] }
					: Array.isArray(value?.content)
						? {
								content: value.content
									.filter((part) => part?.type === "text" && typeof part.text === "string")
									.map(({ text }) => ({ type: "text", text })),
								isError: value.isError === true,
							}
						: { content: [{ type: "text", text: value === undefined ? "" : JSON.stringify(value) }] };
		} catch (error) {
			result = { content: [{ type: "text", text: message(error) || "插件工具出错，没有给出原因" }], isError: true };
		} finally {
			running.delete(callId);
		}
		if (controller.signal.aborted) return;
		await host.toolResult(callId, result).catch((error) => console.warn("插件工具的结果没能交回", error));
	}

	/**
	 * 启动加载、安装、卸载与恢复串行执行：免得启动时还没登记完的旧版本与刚提交的新版本交错定义同一个插件。
	 * @param {() => Promise<unknown>} task 操作 @returns {Promise<unknown>} 结果
	 */
	function serial(task) {
		const run = queue.then(task, task);
		queue = run.catch(() => {});
		return run;
	}

	/** 清单里写明插件提供什么，「插件」页做成标签。@param {object} [manifest] 插件清单，读取失败的没有 @returns {string[]} 如「皮肤」「AI 工具」 */
	function kindsOf(manifest) {
		const given = manifest?.contributes ?? {};
		return [
			manifest?.themes?.length && "皮肤",
			manifest?.renderer && "界面",
			given.skills && "技能",
			given.agents && "子代理",
			given.mcpServers && "AI 工具",
			given.models && "模型服务",
		].filter(Boolean);
	}

	/**
	 * 在内核里定义一个外部插件：入口模块、样式表与清单里的皮肤都按插件根地址解析，启用时才加载入口模块。
	 * 包内路径逐段编码后再拼地址，请求的路径与校验过的文件一致。
	 * @param {{id: string, name: string, version: string, stamp: string, bundled?: boolean, manifest?: object, error?: string}} entry 主进程给的插件信息
	 * @returns {Promise<{enabled: boolean, error?: string}>} 激活结果；定义本身出错也按激活失败返回
	 */
	async function define(entry) {
		entries.set(entry.id, entry);
		const base = `flower-plugin://${entry.id}/${entry.stamp}/`;
		const url = (path) => base + path.split("/").map(encodeURIComponent).join("/");
		try {
			return await kernel.external({
				id: entry.id,
				name: entry.name,
				version: entry.version,
				dev: Boolean(entry.dev),
				bundled: Boolean(entry.bundled),
				enabled: entry.enabled !== false,
				description: entry.manifest?.description,
				kinds: kindsOf(entry.manifest),
				async load() {
					if (entry.error) throw new Error(entry.error);
					const { manifest } = entry;
					// 企业策略不允许用户插件的页面代码时只加载它的皮肤与样式表：页面里只剩随包扩展与内置代码，
					// 扩展的页面调用才不会被第三方代码冒用。
					const code = manifest.renderer && (entry.bundled || window.flower.policy?.plugins?.allowPageCode !== false);
					const module = code ? await import(url(manifest.renderer)) : undefined;
					if (module && typeof module.activate !== "function") throw new Error("入口模块没有导出 activate(ctx)");
					return (ctx) => {
						for (const path of manifest.styles) ctx.styles.add(url(path));
						for (const theme of manifest.themes) ctx.theme.register({ ...theme, ...(theme.css && { css: url(theme.css) }) });
						return module?.activate(ctx);
					};
				},
			});
		} catch (error) {
			return { enabled: false, error: message(error) || "插件定义失败" };
		}
	}

	/** 换回替换前选中的皮肤（撤销旧定义时注销皮肤会回落 Flower）。@param {string} id 皮肤 id */
	function restoreSkin(id) {
		const theme = window.flowerTheme;
		if (theme.skin === id || !theme.skins.some((skin) => skin.id === id)) return;
		try {
			theme.use(id);
		} catch (error) {
			console.warn("恢复皮肤失败", error);
		}
	}

	/**
	 * 取列表并逐个定义外部插件；加载期间留标记，卡死或崩溃时下次启动据此跳过。结束后核对皮肤快照。
	 * 随安装包提供的扩展先定义，且不受安全启动影响（安全启动只为跳过用户自己装的插件）。
	 */
	async function load() {
		let marked = false;
		const outcomes = [];
		try {
			// 升级前外部插件的停用记在页面本机名单里：先交主进程（只迁移一次），迁移前主进程不发布外部插件的能力。
			// 迁移写盘失败不挡加载：名单留在本机（这些插件仍按停用算），下次启动再交。
			if (!migrated) {
				const legacy = kernel.legacyDisabled();
				try {
					await host.migrateDisabled(legacy);
					kernel.dropLegacy(legacy);
					migrated = true;
				} catch (error) {
					console.warn("旧的插件停用名单没能交给主进程，下次启动再试", error);
				}
			}
			const result = await host.list();
			safe = result.safe;
			for (const text of result.notices ?? []) notify(text);
			for (const entry of result.plugins.filter((item) => item.bundled && !entries.has(item.id))) {
				const outcome = await define(entry);
				outcomes.push({ id: entry.id, ...(outcome.error && { error: outcome.error }) });
				// 目录名不是合法 id、与内置插件重名时内核不收这条定义，「插件」页里没有它，改用提示说明原因。
				// 按「有没有这个随包扩展的定义」判断：与内置插件重名时列表里有同 id 的内置插件。
				if (outcome.error && !kernel.list().some(({ id, external }) => id === entry.id && external?.bundled))
					notify(`随安装包提供的扩展「${entry.name}」未能加载：${entry.error ?? outcome.error}`, { tone: "error" });
			}
			report(outcomes);
			if (safe) {
				// 「插件」设置页可能已经画好，通知它补上安全启动的说明与恢复入口。
				kernel.emit("plugins");
				notify("上次启动加载插件时出错，本次没有加载外部插件。", {
					tone: "error",
					action: { label: "重新加载插件", run: () => void recover() },
				});
				return;
			}
			const fresh = result.plugins.filter(({ id, bundled }) => !bundled && !entries.has(id));
			if (!fresh.length) return;
			await host.loading(true);
			marked = true;
			// 逐个加载，激活顺序固定（按 id）；单个插件出错或超时只标红它自己。
			for (const entry of fresh) await define(entry);
		} catch (error) {
			console.warn("外部插件加载失败", error);
		} finally {
			// 取列表就失败时也要报：没报上来的必装扩展按没加载算，停在阻断页而不是一直等。
			report(outcomes);
			if (marked) await host.loading(false).catch((error) => console.warn("插件加载标记清除失败", error));
			window.flowerTheme.settle();
			loaded = true;
			reveal();
		}
	}

	/** 随包扩展加载完、关卡也开放了，才露出企业版的工作台：早一步会闪出开源版的首页。@returns {void} */
	function reveal() {
		if (loaded && window.flowerGate.state() === "open") window.flowerTheme.reveal();
	}

	/**
	 * 本页第一次加载完随安装包提供的扩展后，把各自的结果报给主进程（带本次加载的序号）：必装扩展的页面部分据此判断，
	 * 全都成功才开放工作台。之后的加载（安全启动后恢复）不再报。
	 * @param {{id: string, error?: string}[]} outcomes 结果
	 */
	function report(outcomes) {
		if (reported) return;
		reported = true;
		void window.flower.extensions
			.ready(window.flower.policy?.load, outcomes)
			.catch((error) => console.warn("随安装包提供的扩展结果没能报给主进程", error));
	}

	// 开发重载：每个插件只留最新一次改动（排队期间又改了就跳过旧的）；重载失败期间记住原来选中的皮肤，恢复后换回。
	const latest = new Map();
	const heldSkins = new Map();

	/**
	 * 开发中的插件文件变了：换新地址标识重新定义（离开确认被取消时这次跳过，下次改动再重载）。
	 * @param {object} entry 主进程给的新插件信息 @returns {Promise<void>}
	 */
	function changed(entry) {
		latest.set(entry.id, entry);
		return serial(async () => {
			if (latest.get(entry.id) !== entry) return;
			latest.delete(entry.id);
			if (safe || !entries.get(entry.id)?.dev) return;
			const skin = heldSkins.get(entry.id) ?? window.flowerTheme.skin;
			if (!(await kernel.undefine(entry.id))) return;
			await define(entry);
			// 皮肤还没回来（清单写坏、入口出错）就先记着；期间用户换了别的皮肤则作废。
			const theme = window.flowerTheme;
			if (theme.skins.some((item) => item.id === skin)) {
				heldSkins.delete(entry.id);
				if (theme.skin === "flower") restoreSkin(skin);
			} else if (skin !== "flower" && theme.skin === "flower") heldSkins.set(entry.id, skin);
			else heldSkins.delete(entry.id);
		});
	}
	window.flower.subscribe((message) => {
		if (message?.kind === "plugin-changed") void changed(message.plugin);
		else if (message?.kind === "plugin-tool-call") void runTool(message);
		else if (message?.kind === "plugin-tool-cancel") running.get(message.callId)?.abort(new Error("已取消"));
	});

	/**
	 * 加载全部外部插件（renderer.js 激活内置插件后调用一次）。
	 * @param {{toast: (text: string, options?: object) => void}} options 提示
	 * @returns {Promise<void>}
	 */
	function start({ toast }) {
		notify = toast;
		return serial(load);
	}

	/**
	 * 安全启动后恢复：主进程改回正常后在本页加载外部插件，不重新加载页面（右栏没保存的编辑不受影响）。
	 * @returns {Promise<void>}
	 */
	function recover() {
		return serial(async () => {
			if (!safe) return;
			await host.recover();
			await load();
			// 没有插件要加载时也要让「插件」页去掉安全启动的说明。
			kernel.emit("plugins");
		});
	}

	/**
	 * 确认后安装：替换前先撤销旧定义（离开确认可取消），新版本激活成功才删旧版，激活失败恢复旧版（新装的则不装）。
	 * 停用中的插件不执行代码，直接确认。确认或恢复写盘失败时如实返回。
	 * @param {{token: string, id: string}} summary choose 返回的摘要
	 * @returns {Promise<{ok: boolean, enabled?: boolean, error?: string, warning?: string, kept?: string, cancelled?: boolean}>} 结果；kept 为确实恢复了的旧版本
	 */
	function install(summary) {
		return serial(async () => {
			const previous = entries.get(summary.id);
			const skin = window.flowerTheme.skin;
			if (previous && !(await kernel.undefine(summary.id))) {
				await host.cancel(summary.token);
				return { ok: false, cancelled: true };
			}
			let installed;
			try {
				installed = await host.commit(summary.token);
			} catch (error) {
				if (previous) await define(previous);
				restoreSkin(skin);
				return { ok: false, error: message(error) };
			}
			const result = await define(installed);
			// 开发中的插件出错也留着并继续监视，作者改好文件后自动重新加载；没有旧版本可恢复，也不用确认。
			if (installed.dev)
				return result.error
					? { ok: true, enabled: false, warning: `加载失败（${result.error}），改好文件后会自动重新加载` }
					: { ok: true, enabled: result.enabled };
			if (result.error) {
				await kernel.undefine(installed.id);
				entries.delete(installed.id);
				let restored;
				try {
					restored = await host.rollback(installed.id);
				} catch (error) {
					// 恢复写不进入口文件：主进程仍记着新安装。把它按加载失败留在列表里（不再执行代码），
					// 升级的下次启动会恢复旧版本；新装的记录还在，要提示用户卸载。
					await define({ ...installed, error: result.error });
					return {
						ok: false,
						error: previous
							? `${result.error}；恢复旧版本也失败了（${message(error)}），重启后会恢复到 ${previous.version}`
							: `${result.error}；没能撤销安装记录（${message(error)}），插件仍在列表里，请卸载`,
					};
				}
				if (restored) {
					const back = await define(restored);
					restoreSkin(skin);
					if (back.error)
						return { ok: false, error: `${result.error}；旧版本 ${restored.version} 也没能加载：${back.error}` };
					return { ok: false, error: result.error, kept: restored.version };
				}
				return { ok: false, error: result.error };
			}
			restoreSkin(skin);
			try {
				await host.finalize(installed.id);
			} catch (error) {
				return {
					ok: true,
					enabled: result.enabled,
					warning: `安装结果没能记下（${message(error)}），下次启动会恢复到 ${previous?.version ?? "安装前"}`,
				};
			}
			return { ok: true, enabled: result.enabled };
		});
	}

	/**
	 * 卸载：先撤销定义（离开确认可取消），主进程删除成功后再清掉停用记录与本机存储；删除失败时按原启用状态重新定义。
	 * @param {string} id 插件 id @returns {Promise<{ok: boolean, error?: string}>} 结果
	 */
	function uninstall(id) {
		return serial(async () => {
			const entry = entries.get(id);
			const skin = window.flowerTheme.skin;
			if (!entry || !(await kernel.undefine(id))) return { ok: false };
			try {
				await host.uninstall(id);
			} catch (error) {
				await define(entry);
				restoreSkin(skin);
				return { ok: false, error: message(error) };
			}
			entries.delete(id);
			kernel.forget(id);
			// 移除后不再恢复它的皮肤、不再处理排着的重载（之后重新加载同 id 的插件从头开始）。
			heldSkins.delete(id);
			latest.delete(id);
			const prefix = `flower.plugin.${id}.`;
			for (let index = window.localStorage.length - 1; index >= 0; index--) {
				const key = window.localStorage.key(index);
				if (key?.startsWith(prefix)) window.localStorage.removeItem(key);
			}
			return { ok: true };
		});
	}

	return Object.freeze({
		reveal,
		start,
		install,
		uninstall,
		recover,
		/** 选择插件包并校验，返回确认框用的摘要；取消选择为空。@returns {Promise<object | undefined>} 摘要 */
		choose: () => host.install(),
		/** 选择开发中的插件文件夹并校验，返回确认框用的摘要；确认后同样经 install 加载。@returns {Promise<object | undefined>} 摘要 */
		develop: () => host.develop(),
		/**
		 * 插件清单里的配置项（「插件」页据此显示「配置」）。@param {string} id 插件 id
		 * @returns {{key: string, label: string, type: string, description?: string, options?: string[]}[]} 配置项
		 */
		settings: (id) => entries.get(id)?.manifest?.contributes?.settings ?? [],
		/**
		 * 启用中的插件提供的模型服务商预填项（「添加服务商」里列出，添加后归用户，停用插件不影响已添加的服务商）。
		 * @returns {{name: string, api: string, baseUrl: string, models: string[], plugin: string}[]} 预填项
		 */
		models() {
			const enabled = new Set(
				kernel
					.list()
					.filter((plugin) => plugin.enabled)
					.map((plugin) => plugin.id),
			);
			return [...entries.values()]
				.filter((entry) => enabled.has(entry.id))
				.flatMap((entry) => (entry.manifest?.contributes?.models ?? []).map((model) => ({ ...model, plugin: entry.name })));
		},
		/** 打开开发者工具（只在加载了开发中的插件时有效）。@returns {Promise<void>} */
		devtools: () => host.devtools(),
		/** 放弃确认框里的安装。@param {{token: string}} summary 摘要 @returns {Promise<void>} */
		discard: (summary) => host.cancel(summary.token),
		/** 本次是否为安全启动且还没恢复（没有加载外部插件）。 */
		get safe() {
			return safe;
		},
	});
})();
