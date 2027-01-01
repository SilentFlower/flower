/**
 * 受信扩展的主进程部分：随安装包提供的扩展（resources/extensions/<id>/）若清单有 main，启动时依次 import 并调用 activate(api)。
 * api 只在这里构造；扩展登记的页面调用、工具与系统提示都挂在扩展自己的作用域上，激活失败或超时时整体撤销。
 * 扩展是企业自家代码，与 Flower 主程序同一进程、同等权限，这里只管登记与清理，不做隔离。设计见任务 12-23-desktop-enterprise-ext。
 */
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { limitMcpContent } from "@earendil-works/pi-mcp";
import { createSpool, spoolDefaultBytes } from "./audit-spool.mjs";
import { extensionSessions } from "./extension-sessions.mjs";
import { pluginApiVersion } from "./plugin-manifest.mjs";
import { writeJson } from "./storage.mjs";

const activateLimit = 10_000;
const deactivateLimit = 2_000;
const handlerName = /^[a-z][a-z0-9.-]{0,63}$/;
const toolName = /^[a-z][a-z0-9_]{0,47}$/;
// 模型侧函数名上限 64 个字符，ext__<id>__<name> 超出时登记即报错，而不是到请求时才被服务商拒绝。
const toolNameLimit = 64;
const promptLimit = 4000;
const storageLimit = 1024 ** 2;

/** 出错原因不能为空，页面按有没有原因判断是否失败。@param {unknown} error 错误 @returns {string} 原因 */
const reason = (error) => String(error?.message ?? error) || "扩展出错，没有给出原因";

/**
 * 在限时内等一个 Promise；超时抛错，原 Promise 的迟到结果不再理会。
 * @param {Promise<unknown>} promise 等待的操作 @param {number} limit 毫秒 @param {string} message 超时原因
 * @returns {Promise<unknown>} 结果
 */
export function within(promise, limit, message) {
	let timer;
	return Promise.race([
		promise,
		new Promise((_resolve, reject) => {
			timer = setTimeout(() => reject(new Error(message)), limit);
			timer.unref?.();
		}),
	]).finally(() => clearTimeout(timer));
}

/**
 * 扩展的一个 JSON 文件（存储或密钥）：读一次缓存在内存；改动在同一队列里「读出 → 修改 → 原子写回」，
 * 并发改不同的键不会互相覆盖（各自读旧快照再整份写回会丢掉对方的改动）。
 * @param {string} path 文件 @returns {{read: () => Promise<object>, update: (change: (data: object) => object) => Promise<void>}} 读与改
 */
function jsonFile(path) {
	let data;
	let queue = Promise.resolve();
	const read = async () => {
		if (!data) {
			let parsed;
			try {
				parsed = JSON.parse(await readFile(path, "utf8"));
			} catch (error) {
				if (error.code !== "ENOENT") throw new Error(`扩展数据读取失败：${error.message}`);
			}
			data = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
		}
		return data;
	};
	return {
		read,
		update(change) {
			const run = queue.then(async () => {
				const next = change(await read());
				if (Buffer.byteLength(JSON.stringify(next)) > storageLimit) throw new Error("扩展数据超过 1 MB");
				await writeJson(path, next);
				data = next;
			});
			queue = run.catch(() => {});
			return run;
		},
	};
}

/**
 * 扩展工具的结果转成模型内容：字符串即文字；对象按 MCP 结果的 { content, isError }。截断沿用 MCP 的上限。
 * @param {unknown} result run 的返回值 @returns {Promise<{content: object[], isError: boolean}>} 模型内容
 */
export async function toolResult(result) {
	const raw =
		typeof result === "string"
			? { content: [{ type: "text", text: result }] }
			: result && typeof result === "object" && Array.isArray(result.content)
				? result
				: { content: [{ type: "text", text: result === undefined ? "" : JSON.stringify(result) }] };
	const content = raw.content
		.filter((item) => item?.type === "text" && typeof item.text === "string")
		.map(({ text }) => ({ type: "text", text }));
	const { content: limited } = await limitMcpContent(content);
	return { content: limited, isError: raw.isError === true };
}

/**
 * 创建受信扩展宿主。
 * @param {object} options 选项
 * @param {{id: string, path: string, manifest?: object, error?: string}[]} options.entries 随安装包提供的扩展（按加载顺序）
 * @param {string} options.directory 本机资料目录（local-workbench），扩展数据放在其下 extensions/<id>/
 * @param {string} options.appVersion 这个安装包的版本（包里的写法；企业包是企业自己的版本），原样给扩展的 api.appVersion
 * @param {(entry: object) => void} options.log 运行日志
 * @param {typeof fetch} options.fetch 主进程的网络请求（打包后经 Electron 网络栈、跟随代理）
 * @param {{isEncryptionAvailable: () => boolean, encryptString: (text: string) => Buffer, decryptString: (data: Buffer) => string}} options.safeStorage 系统加密
 * @param {() => void} [options.onPrompts] 扩展追加的系统提示有增减时调用
 * @param {object} [options.gate] 登录关卡（login-gate.mjs）：api.identity 与 api.on("identity") 读它
 * @param {string} [options.login] 策略指定的登录扩展 id：只有它的 api 有 login
 * @param {object} [options.hooks] 事件与裁决点的登记处（extension-hooks.mjs）：api.on 的其余事件、api.intercept 与
 *   api.spool 的快照订阅登记在这里
 * @param {number} [options.spoolLimit] 每个扩展快照队列的容量（字节，企业策略 audit.bytes）
 * @param {(id: string, label: string, spec: object, directory: string) => {setKey: Function, dispose: Function}} [options.models]
 *   托管模型服务的登记（main.mjs 的 provideModels）：api.models.provide 调到这里，directory 是扩展的随包目录（规格里的图标按它解析）
 * @param {object} [options.sessions] 会话能力（extension-sessions.mjs 的 host）：api.sessions 调到这里
 * @param {number} [options.limit] 每个扩展激活的限时（毫秒），测试可调短
 * @returns {object} 扩展宿主
 */
export function createExtensionHost({
	entries,
	directory,
	appVersion,
	log,
	fetch,
	safeStorage,
	onPrompts = () => {},
	gate,
	login,
	hooks,
	spoolLimit = spoolDefaultBytes,
	models,
	sessions,
	limit = activateLimit,
}) {
	// id → { entry, scope, module }，激活成功的扩展。
	const active = new Map();
	const failures = new Map();
	// 页面调用：`${id}\n${name}` → { fn, gate }；工具：key x:<id> → name → 登记项；系统提示：登记项列表。
	const handlers = new Map();
	// 扩展这次运行里存取过的密钥原文，只在内存，给诊断包脱敏用。
	const secretValues = new Set();
	const tools = new Map();
	const prompts = [];
	let closed = false;

	/** 释放作用域里的全部登记（逆序）。@param {{handles: (() => void)[], dead?: boolean}} scope 作用域 */
	function release(scope) {
		scope.dead = true;
		for (const dispose of scope.handles.splice(0).reverse()) {
			try {
				dispose();
			} catch (error) {
				log({ category: "extension-dispose-failed", message: reason(error) });
			}
		}
	}

	/**
	 * 把一项登记挂到作用域上：作用域已撤销（激活超时后迟到的登记）时立即注销并报错。
	 * @param {object} scope 作用域 @param {() => void} dispose 注销 @returns {() => void} 只生效一次的注销
	 */
	function own(scope, dispose) {
		let done = false;
		const once = () => {
			if (done) return;
			done = true;
			const index = scope.handles.indexOf(once);
			if (index >= 0) scope.handles.splice(index, 1);
			dispose();
		};
		if (scope.dead) {
			once();
			throw new Error("扩展已停止，不能再登记");
		}
		scope.handles.push(once);
		return once;
	}

	/**
	 * 为一个扩展构造 api。
	 * @param {{id: string, path: string, manifest: object}} entry 扩展 @param {object} scope 作用域 @returns {object} api
	 */
	function api(entry, scope) {
		const { id } = entry;
		const home = join(directory, "extensions", id);
		const storage = jsonFile(join(home, "storage.json"));
		const secrets = jsonFile(join(home, "secrets.json"));
		const key = (value) => {
			if (typeof value !== "string" || !value || value.length > 200) throw new Error("键要是 1～200 个字符的文字");
			return value;
		};
		return Object.freeze({
			id,
			apiVersion: pluginApiVersion,
			appVersion,
			log(fields) {
				const extra = typeof fields === "string" ? { message: fields } : { ...fields };
				log({ ...extra, category: "extension", extension: id });
			},
			ipc: Object.freeze({
				handle(name, fn, { gate = false } = {}) {
					if (typeof name !== "string" || !handlerName.test(name))
						throw new Error("页面调用名只能用小写字母、数字、点与连字符，以字母开头，最长 64 个字符");
					if (typeof fn !== "function") throw new Error("页面调用要提供处理函数");
					const slot = `${id}\n${name}`;
					if (handlers.has(slot)) throw new Error(`页面调用「${name}」已登记`);
					const item = { fn, gate: gate === true };
					handlers.set(slot, item);
					return own(scope, () => handlers.get(slot) === item && handlers.delete(slot));
				},
			}),
			storage: Object.freeze({
				path: home,
				async get(name) {
					return (await storage.read())[key(name)];
				},
				async set(name, value) {
					const field = key(name);
					await storage.update((data) => ({ ...data, [field]: value }));
				},
				async delete(name) {
					const field = key(name);
					await storage.update(({ [field]: _removed, ...rest }) => rest);
				},
			}),
			secrets: Object.freeze({
				async get(name) {
					const sealed = (await secrets.read())[key(name)];
					if (typeof sealed !== "string") return undefined;
					const value = safeStorage.decryptString(Buffer.from(sealed, "base64"));
					secretValues.add(value);
					return value;
				},
				async set(name, value) {
					const field = key(name);
					if (typeof value !== "string") throw new Error("密钥要是文字");
					if (!safeStorage.isEncryptionAvailable()) throw new Error("本机无法加密保存");
					secretValues.add(value);
					const sealed = safeStorage.encryptString(value).toString("base64");
					await secrets.update((data) => ({ ...data, [field]: sealed }));
				},
				async delete(name) {
					const field = key(name);
					await secrets.update(({ [field]: _removed, ...rest }) => rest);
				},
			}),
			fetch: (input, init) => fetch(input, init),
			tools: Object.freeze({
				register({ name, description, inputSchema, readOnly = false, run }) {
					if (typeof name !== "string" || !toolName.test(name))
						throw new Error("工具名只能用小写字母、数字与下划线，以字母开头，最长 48 个字符");
					const full = `ext__${id.replaceAll("-", "_")}__${name}`;
					if (full.length > toolNameLimit) throw new Error(`工具全名 ${full} 超过 ${toolNameLimit} 个字符，请缩短工具名`);
					if (typeof description !== "string" || !description.trim()) throw new Error("工具要有说明 description");
					if (typeof run !== "function") throw new Error("工具要提供 run(input, context)");
					const schema =
						inputSchema && typeof inputSchema === "object" && !Array.isArray(inputSchema)
							? inputSchema
							: { type: "object", properties: {} };
					const owned = tools.get(`x:${id}`) ?? new Map();
					if (owned.has(name)) throw new Error(`工具「${name}」已登记`);
					const item = {
						name,
						toolName: full,
						description: description.trim(),
						inputSchema: schema,
						readOnly: readOnly === true,
						run,
					};
					owned.set(name, item);
					tools.set(`x:${id}`, owned);
					return own(scope, () => {
						if (owned.get(name) === item) owned.delete(name);
						if (!owned.size) tools.delete(`x:${id}`);
					});
				},
			}),
			// 当前登录身份（含令牌，扩展调企业服务用）；没有登录要求或未登录时为 undefined。
			identity: Object.freeze({ current: () => gate?.current() }),
			// 托管模型服务：员工登录后由扩展给出 Key，不用自己填；只能在 activate 里提供一次，规格见 model-library.mjs 的 parseManagedSpec。
			models: Object.freeze({
				provide(spec) {
					if (!models) throw new Error("不能提供模型服务");
					if (active.has(id)) throw new Error("模型服务只能在 activate 里提供");
					if (scope.models) throw new Error("模型服务已提供");
					// 图标是随包目录（entry.path）里的文件，不是存数据与凭据的 home。
					const handle = models(id, entry.manifest.name, spec, entry.path);
					scope.models = handle;
					own(scope, () => handle.dispose());
					return Object.freeze({
						setKey(key) {
							if (scope.dead) throw new Error("扩展已停止");
							handle.setKey(key);
						},
					});
				},
			}),
			on(event, listener) {
				if (event !== "identity") {
					if (!hooks) throw new Error(`不认识的事件 ${event}`);
					return own(scope, hooks.on(id, event, listener));
				}
				if (typeof listener !== "function") throw new Error("监听要是函数");
				return own(scope, gate?.subscribe(listener) ?? (() => {}));
			},
			// 裁决点：工具调用、模型请求与文件写入；返回 "allow"、{ deny: 理由 } 或 { ask: 理由 }（见 extension-hooks.mjs）。
			intercept(point, fn) {
				if (!hooks) throw new Error(`不认识的裁决点 ${point}`);
				return own(scope, hooks.intercept(id, point, fn));
			},
			// 快照队列：订阅后宿主把文件写入、读取与附件连同内容放进扩展自己的持久队列，扩展取一条、处理完确认一条。
			spool: Object.freeze({
				async subscribe(events) {
					if (!hooks) throw new Error("不能订阅快照");
					if (scope.spool) throw new Error("快照已订阅");
					const queue = createSpool({
						directory: join(home, "spool"),
						limit: spoolLimit,
						log: (fields) => log({ ...fields, extension: id }),
					});
					scope.spool = queue;
					own(scope, () => queue.close());
					await queue.ready;
					if (scope.dead) throw new Error("扩展已停止");
					try {
						own(scope, hooks.snapshot(id, events, queue));
					} catch (error) {
						queue.close();
						scope.spool = undefined;
						throw error;
					}
				},
				next(options) {
					if (!scope.spool) throw new Error("还没有订阅快照");
					return scope.spool.next(options);
				},
				ack(seq) {
					if (!scope.spool) throw new Error("还没有订阅快照");
					return scope.spool.ack(seq);
				},
			}),
			// 会话：派活、补记、读结果与代用户裁决，给实时语音通话这类扩展用。
			...(sessions && {
				sessions: extensionSessions(sessions, () => {
					if (scope.dead) throw new Error("扩展已停止");
					sessions.check();
				}),
			}),
			// 只有策略指定的登录扩展有 login：别的扩展不能冒充登录结果。
			...(gate &&
				id === login && {
					login: Object.freeze({
						provide: (provider) => own(scope, gate.provide(provider)),
						complete(identity) {
							if (scope.dead) throw new Error("扩展已停止");
							return gate.complete(identity);
						},
					}),
				}),
			prompts: Object.freeze({
				add(text) {
					if (typeof text !== "string" || !text.trim()) throw new Error("系统提示要是非空文字");
					const used = prompts.filter((item) => item.id === id).reduce((sum, item) => sum + item.text.length, 0);
					if (used + text.trim().length > promptLimit) throw new Error(`每个扩展追加的系统提示合计不超过 ${promptLimit} 字`);
					const item = { id, text: text.trim() };
					prompts.push(item);
					// 激活期间登记的提示等激活成功后才生效（统一通知一次）；激活失败时随作用域撤销，从未对会话可见。
					if (active.has(id)) onPrompts();
					return own(scope, () => {
						const index = prompts.indexOf(item);
						if (index < 0) return;
						prompts.splice(index, 1);
						if (active.has(id)) onPrompts();
					});
				},
			}),
		});
	}

	/**
	 * 激活一个扩展：主进程入口 import 与 activate 合计限时；出错或超时撤销它的全部登记，迟到的登记被拒。
	 * @param {object} entry 扩展 @param {number} attempt 第几次（重试时给入口地址加上次数，重新求值模块而不是拿缓存里的失败结果）
	 * @returns {Promise<void>}
	 */
	async function activate(entry, attempt) {
		const scope = { handles: [] };
		try {
			const run = (async () => {
				// 数据目录在激活里建好（api.storage.path 拿来就能用）；建不了（磁盘满、无权限）按激活失败处理。
				await mkdir(join(directory, "extensions", entry.id), { recursive: true, mode: 0o700 });
				const url = pathToFileURL(join(entry.path, ...entry.manifest.main.split("/"))).href;
				const module = await import(attempt ? `${url}?retry=${attempt}` : url);
				if (typeof module.activate !== "function") throw new Error("主进程入口没有导出 activate(api)");
				await module.activate(api(entry, scope));
				return module;
			})();
			const module = await within(run, limit, `主进程入口激活超过 ${limit / 1000} 秒`);
			if (closed) {
				release(scope);
				return;
			}
			failures.delete(entry.id);
			active.set(entry.id, { entry, scope, module });
			if (prompts.some((item) => item.id === entry.id)) onPrompts();
		} catch (error) {
			release(scope);
			failures.set(entry.id, reason(error));
			log({ category: "extension-failed", extension: entry.id, message: reason(error) });
		}
	}

	/** 依次激活全部扩展的主进程部分。 */
	async function activateAll() {
		for (const entry of entries) {
			if (closed) return;
			if (entry.error || !entry.manifest?.main) continue;
			await activate(entry, 0);
		}
	}

	let ready = activateAll();
	let attempts = 0;

	return Object.freeze({
		/** 全部扩展的主进程部分激活结束（成功或失败）；重试后是重试的结束。 */
		get ready() {
			return ready;
		},

		/**
		 * 重新激活主进程部分失败了的扩展（阻断页的「重试」，只重试必装扩展）。清单本身无效的不重试。
		 * @param {string[]} ids 要重试的扩展 id @returns {Promise<void>} 重试结束
		 */
		retry(ids) {
			const previous = ready;
			ready = (async () => {
				await previous;
				attempts++;
				for (const entry of entries)
					if (!closed && ids.includes(entry.id) && failures.has(entry.id) && !entry.error && entry.manifest?.main)
						await activate(entry, attempts);
			})();
			return ready;
		},

		/** 主进程部分激活失败的原因。@param {string} id 扩展 id @returns {string | undefined} 原因 */
		failure: (id) => failures.get(id),

		/**
		 * 页面调用的处理函数。
		 * @param {string} id 扩展 id @param {string} name 调用名 @returns {{fn: Function, gate: boolean} | undefined} 处理函数
		 */
		handler: (id, name) => handlers.get(`${id}\n${name}`),

		/** 扩展名称（审批卡与工具步骤显示）。@param {string} key 连接键 x:<id> @returns {string | undefined} 名称 */
		label(key) {
			if (!tools.has(key)) return undefined;
			return active.get(key.slice(2))?.entry.manifest.name;
		},

		/**
		 * 工具描述，与 MCP 工具描述同形，交给 worker 包装成模型工具。
		 * @returns {{key: string, server: string, tool: string, toolName: string, description: string, inputSchema: object, readOnly: boolean}[]} 描述
		 */
		tools() {
			return [...tools].flatMap(([key, owned]) =>
				[...owned.values()].map((item) => ({
					key,
					server: active.get(key.slice(2))?.entry.manifest.name ?? key.slice(2),
					tool: item.name,
					toolName: item.toolName,
					description: item.description,
					inputSchema: item.inputSchema,
					readOnly: item.readOnly,
				})),
			);
		},

		/**
		 * 执行扩展工具（审批已在调用方完成）。扩展抛错按工具错误交回模型。
		 * @param {string} key 连接键 @param {string} name 工具名 @param {object} input 参数
		 * @param {{signal: AbortSignal, session: string, workspace: string}} context 取消信号、发起会话与工作区目录
		 * @returns {Promise<{content: object[], isError: boolean}>} 模型内容
		 */
		async call(key, name, input, context) {
			const item = tools.get(key)?.get(name);
			if (!item) throw new Error("扩展工具已不可用");
			let result;
			try {
				result = await item.run(input, Object.freeze({ ...context }));
			} catch (error) {
				if (context.signal.aborted) throw error;
				// 出错文字也按 MCP 的上限截断：业务接口的长错误正文不整段进模型上下文。
				result = { content: [{ type: "text", text: reason(error) }], isError: true };
			}
			return toolResult(result);
		},

		/** 扩展保存着的与这次运行里存取过的密钥原文，只给诊断包脱敏用；解不开的跳过。@returns {Promise<string[]>} 密钥 */
		async secrets() {
			const found = new Set(secretValues);
			for (const { id } of entries) {
				const stored = await jsonFile(join(directory, "extensions", id, "secrets.json"))
					.read()
					.catch(() => ({}));
				for (const sealed of Object.values(stored)) {
					try {
						found.add(safeStorage.decryptString(Buffer.from(sealed, "base64")));
					} catch {
						// 换了电脑或账户，本来就解不开。
					}
				}
			}
			return [...found];
		},

		/**
		 * 是否有扩展要用麦克风：清单声明了 microphone 且主进程部分激活成功。
		 * @returns {boolean} 是否允许页面取麦克风
		 */
		microphone: () => [...active.values()].some(({ entry }) => entry.manifest.microphone === true),

		/** 扩展追加的系统提示，按加载顺序拼接。@returns {string} 提示 */
		prompts() {
			return prompts
				.filter((item) => active.has(item.id))
				.map((item) => item.text)
				.join("\n\n");
		},

		/**
		 * 是否有扩展要在退出时收尾（导出了 deactivate，或订阅了快照、队列里可能还有没写完的提交）：有才值得推迟退出等它。
		 * @returns {boolean} 是否要等
		 */
		needsClose: () =>
			[...active.values()].some(({ module, scope }) => typeof module.deactivate === "function" || scope.spool),

		/** 退出时逆序调用各扩展的 deactivate（各限时 2 秒）、撤销登记，并等快照队列写完已排队的改动。@returns {Promise<void>} */
		async close() {
			closed = true;
			await ready;
			const draining = [];
			for (const [id, { scope, module }] of [...active].reverse()) {
				try {
					if (typeof module.deactivate === "function")
						await within(Promise.resolve(module.deactivate()), deactivateLimit, "deactivate 超时");
				} catch (error) {
					log({ category: "extension-deactivate-failed", extension: id, message: reason(error) });
				}
				if (scope.spool) draining.push(scope.spool.close().catch(() => {}));
				release(scope);
			}
			active.clear();
			await within(Promise.all(draining), deactivateLimit, "快照队列收尾超时").catch((error) =>
				log({ category: "spool-close-failed", message: reason(error) }),
			);
		},
	});
}
