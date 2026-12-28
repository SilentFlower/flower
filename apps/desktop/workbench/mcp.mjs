import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
	createMcpToolName,
	limitMcpContent,
	McpAuthRequiredError,
	McpClient,
	normalizeMcpInputSchema,
	StdioTransport,
	StreamableHttpTransport,
	toLlmContent,
	validateMcpServerConfig,
} from "@earendil-works/pi-mcp";
import {
	authorizeMcp,
	createMcpAuthProvider,
	McpOAuthAuthorizationRequiredError,
	McpOAuthProvider,
	OAuthCallbackServer,
} from "@earendil-works/pi-mcp/oauth";
import { readJson, writeJson } from "./storage.mjs";

const namePattern = /^[A-Za-z0-9_-]{1,32}$/;
const idPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/;
const workspacePattern = /^[a-f\d]{64}$/;
const serverLimit = 50;
const configLimit = 256 * 1024;
// 首轮按需连接最多等这么久，慢的服务本轮不提供工具，后台继续连接。
const connectWait = 10_000;
// 连接失败后至少隔这么久才重试，避免每轮请求都重新拉起失败的进程。
const retryAfter = 30_000;
// 插件程序的看护：意外退出或启动失败后按这些间隔自动重启，窗口期内退出这么多次即停止。
const crashBackoff = [1_000, 5_000, 15_000];
const crashWindow = 10 * 60_000;
const crashLimit = 3;
const signInTimeout = 5 * 60_000;
const clientName = "Flower Desktop";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

// 配置值里的 ${VAR} 在连接时从 Main 环境展开，保存时保持原样。
const expand = (value) => value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, key) => process.env[key] ?? "");

/**
 * 从粘贴或外部文件的 JSON 中取出服务表。接受 `{ mcpServers }`、VS Code 的 `{ servers }` 或直接的服务表。
 * @param {unknown} parsed 已解析的 JSON
 * @returns {Record<string, unknown>} 服务名到配置
 */
export function serverMap(parsed) {
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("MCP 配置必须是 JSON 对象。");
	const map = parsed.mcpServers ?? parsed.servers ?? parsed;
	if (!map || typeof map !== "object" || Array.isArray(map)) throw new Error("MCP 配置中没有服务表。");
	return map;
}

// 其他应用的配置文件里还有偏好等设置，只认显式的 mcpServers，不能像粘贴的 JSON 那样把整份文件当作服务表。
const importMap = (parsed) =>
	parsed?.mcpServers && typeof parsed.mcpServers === "object" && !Array.isArray(parsed.mcpServers)
		? parsed.mcpServers
		: {};

/**
 * 校验一条外部配置，转成 Flower 保存的结构。密钥字段单独返回，由调用方加密。
 * @param {string} name 服务名
 * @param {unknown} raw 配置
 * @returns {{ server?: object, secret?: object, error?: string }} 结果
 */
export function convertServer(name, raw) {
	if (!namePattern.test(name)) return { error: `「${name}」：名称只能包含字母、数字、下划线和连字符，最多 32 个字符。` };
	const result = validateMcpServerConfig(name, raw);
	if (result.kind === "invalid") return { error: `「${name}」：${result.error}` };
	const { config } = result;
	if (result.kind === "stdio")
		return {
			server: {
				name,
				transport: "stdio",
				enabled: config.enabled !== false,
				command: config.command,
				args: [...(config.args ?? [])],
				...(config.cwd && { cwd: config.cwd }),
			},
			secret: { env: { ...(config.env ?? {}) }, headers: {} },
		};
	const { clientSecret, ...oauth } = config.oauth ?? {};
	return {
		server: {
			name,
			transport: "http",
			enabled: config.enabled !== false,
			url: config.url,
			...(config.oauth && { oauthConfig: oauth }),
		},
		secret: { env: {}, headers: { ...(config.headers ?? {}) }, ...(clientSecret && { clientSecret }) },
	};
}

/** WSL 共享目录拆成发行版和 Linux 路径。 */
function wslLocation(root) {
	if (process.platform !== "win32") return undefined;
	const match = /^\\\\(?:wsl\$|wsl\.localhost)\\([^\\]+)(.*)$/i.exec(root);
	return match && { distribution: match[1], path: match[2].replaceAll("\\", "/") || "/" };
}

/**
 * Main 中的 MCP 管理器：保存全局服务、核对工作区 `.mcp.json` 的信任、按需连接并调用工具。
 * 密钥与 OAuth 令牌用 safeStorage 加密，只在 Main 中解密，不交给 worker 或渲染层。
 * @param {object} options 依赖
 * @param {string} options.directory 资料目录
 * @param {object} options.safeStorage Electron safeStorage
 * @param {(url: string) => Promise<void>} options.openExternal 打开系统浏览器
 * @param {typeof fetch} [options.fetch] HTTP 传输使用的 fetch，正式应用传入 Electron net.fetch 以走系统代理
 * @param {string} options.home 用户主目录，也是全局 stdio 服务的工作目录
 * @param {string} options.version 应用版本
 * @param {() => void} [options.onChange] 服务状态变化
 * @param {(entry: object) => void} [options.log] 运行日志：连接与登录失败时记录服务名、传输方式、主机名与错误说明
 * @returns MCP 管理接口
 */
export function createMcpManager({
	directory,
	safeStorage,
	openExternal,
	fetch,
	home,
	version,
	onChange = () => {},
	log,
	pluginServers = () => [],
}) {
	const serversPath = join(directory, "mcp-servers.json");
	const trustPath = join(directory, "mcp-trust.json");
	const connections = new Map();
	const refreshLocks = new Map();
	let writes = Promise.resolve();
	let closed = false;
	// 插件服务的启停同步排队执行（见 syncPlugins）。
	let pluginSync = Promise.resolve();
	// 插件程序（插件带的本机命令）的退出记录：连接键 → { fingerprint, times }，换了指纹（改配置、升级）重新计数。
	const crashes = new Map();

	const encryptable = () =>
		safeStorage.isEncryptionAvailable() && safeStorage.getSelectedStorageBackend?.() !== "basic_text";
	const seal = (value) => safeStorage.encryptString(JSON.stringify(value)).toString("base64");
	const open = (value) => (value ? JSON.parse(safeStorage.decryptString(Buffer.from(value, "base64"))) : undefined);

	async function readServers() {
		const stored = await readJson(serversPath).catch(() => {
			throw new Error("MCP 配置文件无法读取。");
		});
		if (stored === undefined) return [];
		if (stored?.schemaVersion !== 1 || !Array.isArray(stored.servers)) throw new Error("MCP 配置文件格式无效。");
		return stored.servers.filter((server) => idPattern.test(server?.id) && namePattern.test(server.name));
	}

	function modify(apply) {
		const next = writes.then(async () => {
			const servers = await readServers();
			const result = await apply(servers);
			await writeJson(serversPath, { schemaVersion: 1, servers });
			return result;
		});
		writes = next.catch(() => {});
		return next;
	}

	function secretOf(server) {
		try {
			return open(server.secret) ?? { env: {}, headers: {} };
		} catch {
			throw new Error(`「${server.name}」保存的密钥无法解密，请重新填写。`);
		}
	}

	function sealedSecret(secret) {
		const empty =
			!Object.keys(secret.env ?? {}).length && !Object.keys(secret.headers ?? {}).length && !secret.clientSecret;
		if (empty) return undefined;
		if (!encryptable()) throw new Error("当前系统无法加密保存密钥，不能保存含环境变量或请求头的 MCP 服务。");
		return seal(secret);
	}

	function publicServer(server) {
		let secret = { env: {}, headers: {} };
		let broken;
		try {
			if (server.secret) secret = secretOf(server);
		} catch (error) {
			// 资料目录换了电脑或账户后密钥解不开：只把这一项标为失败，其余服务照常列出，用户可以重填或删除。
			broken = error.message;
		}
		const connection = connections.get(`g:${server.id}`);
		return {
			id: server.id,
			name: server.name,
			transport: server.transport,
			enabled: server.enabled,
			source: server.source,
			...(server.transport === "stdio"
				? { command: server.command, args: server.args, cwd: server.cwd }
				: { url: server.url }),
			// 只回显键名，值不离开 Main。
			envKeys: Object.keys(secret.env ?? {}),
			headerKeys: Object.keys(secret.headers ?? {}),
			signedIn: hasTokens(server),
			status: broken ? "failed" : server.enabled ? (connection?.state ?? "idle") : "disabled",
			error: broken ?? (server.enabled ? connection?.error : undefined),
			tools:
				connection?.state === "connected"
					? connection.tools.map(({ name, description, annotations }) => ({
							name,
							description: description ?? "",
							readOnly: annotations?.readOnlyHint === true,
						}))
					: [],
		};
	}

	// 登录开始时就会保存客户端注册信息，只有拿到访问令牌才算已登录。
	function hasTokens(server) {
		try {
			return Boolean(open(server.oauth)?.tokens?.access_token);
		} catch {
			return false;
		}
	}

	/**
	 * 插件程序意外退出或启动失败后：10 分钟内不到 3 次时按 1、5、15 秒在后台重启，到 3 次即停止（状态 stopped），
	 * 等用户在「插件」页重新启动。远程服务与用户自己的 MCP 服务不在此列（照旧在下次用到时重连）。
	 * @param {object} target 连接目标 @param {object} connection 退出的连接 @returns {void}
	 */
	function supervise(target, connection) {
		if (!target.plugin || target.server.transport !== "stdio" || closed) return;
		const now = Date.now();
		const record =
			crashes.get(target.key)?.fingerprint === connection.fingerprint
				? crashes.get(target.key)
				: { fingerprint: connection.fingerprint, times: [] };
		record.times = [...record.times.filter((time) => now - time < crashWindow), now];
		crashes.set(target.key, record);
		if (record.times.length >= crashLimit) {
			connection.state = "stopped";
			connection.error = `插件程序多次退出，已停止${connection.error ? `：${connection.error}` : ""}`;
			log?.({ category: "plugin-program-stopped", server: target.label });
			return;
		}
		const timer = setTimeout(
			() => {
				const current = pluginServers().find((item) => item.key === target.key);
				if (closed || !current || connections.get(target.key) !== connection) return;
				connection.failedAt = 0;
				void connect(current).catch(() => {});
			},
			crashBackoff[record.times.length - 1],
		);
		timer.unref?.();
	}

	function closeConnection(key) {
		const connection = connections.get(key);
		connections.delete(key);
		void connection?.client?.close().catch(() => {});
	}

	function oauthStore(id) {
		return {
			async load() {
				const server = (await readServers()).find((item) => item.id === id);
				return server?.oauth ? open(server.oauth) : undefined;
			},
			save: (state) =>
				modify((servers) => {
					const server = servers.find((item) => item.id === id);
					if (!server) return;
					if (!encryptable()) throw new Error("当前系统无法加密保存登录凭据。");
					server.oauth = seal(state);
				}),
			// 同一进程内串行刷新令牌即可，Flower 是单实例应用。
			withRefreshLock(fn) {
				const next = (refreshLocks.get(id) ?? Promise.resolve()).then(fn);
				refreshLocks.set(
					id,
					next.catch(() => {}),
				);
				return next;
			},
		};
	}

	function oauthSettings(server, secret) {
		const { authServerMetadataUrl, ...rest } = server.oauthConfig ?? {};
		return {
			...rest,
			...(authServerMetadataUrl && { authServerMetadataUrl: new URL(authServerMetadataUrl) }),
			...(secret?.clientSecret && { clientSecret: secret.clientSecret }),
		};
	}

	/** 连接目标：全局服务或已信任的工作区服务。 */
	function globalTarget(server) {
		const secret = secretOf(server);
		return { key: `g:${server.id}`, id: server.id, label: server.name, server, secret, cwd: home };
	}

	function transportFor(target, onChallenge) {
		const { server, secret } = target;
		// 插件提供的服务：传输配置由主进程算好（配置项已展开、命令换成自带运行时）。不走 ${VAR} 展开，
		// 子进程也不继承宿主环境，免得第三方插件拿到宿主环境里的凭据。
		if (target.plugin) {
			if (server.transport === "http")
				return new StreamableHttpTransport({ url: server.url, headers: server.headers ?? {}, ...(fetch && { fetch }) });
			return new StdioTransport({
				command: server.command,
				args: server.args,
				cwd: server.cwd,
				env: server.env,
				inheritEnv: false,
				stderr: "pipe",
			});
		}
		if (server.transport === "http") {
			const headers = Object.fromEntries(Object.entries(secret.headers ?? {}).map(([key, value]) => [key, expand(value)]));
			const store = target.id ? oauthStore(target.id) : undefined;
			const provider =
				store &&
				createMcpAuthProvider({
					serverUrl: server.url,
					store,
					settings: () => oauthSettings(server, secret),
					clientName,
					onChallenge,
				});
			// pi-mcp 到期前的主动刷新固定使用全局 fetch，不跟随代理设置。注入 fetch 时改为发送已保存的令牌，
			// 过期由服务返回 401，再经传输层注入的 fetch 刷新；共用 pi-mcp 的刷新去重与跨进程锁。
			const authProvider =
				provider && fetch
					? {
							...provider,
							token: async () => {
								await provider.settled();
								return (await store.load())?.tokens?.access_token;
							},
						}
					: provider;
			return new StreamableHttpTransport({
				url: server.url,
				headers,
				...(fetch && { fetch }),
				...(authProvider && { authProvider }),
			});
		}
		const env = Object.fromEntries(Object.entries(secret.env ?? {}).map(([key, value]) => [key, expand(value)]));
		const args = (server.args ?? []).map(expand);
		const wsl = target.workspaceRoot && wslLocation(target.workspaceRoot);
		if (wsl) {
			// 工作区里的命令属于 Linux 侧，经 wsl.exe 在对应目录启动；环境变量以 env 前缀带入。
			const system = join(process.env.SystemRoot || "C:\\Windows", "System32", "wsl.exe");
			const assignments = Object.entries(env).map(([key, value]) => `${key}=${value}`);
			return new StdioTransport({
				command: system,
				args: ["--distribution", wsl.distribution, "--cd", wsl.path, "--", "env", ...assignments, server.command, ...args],
				stderr: "pipe",
			});
		}
		return new StdioTransport({
			command: server.command,
			args,
			cwd: server.cwd ? expand(server.cwd) : target.cwd,
			env,
			stderr: "pipe",
		});
	}

	function signature(target) {
		// 插件服务带上代码标识（stamp）：升级或开发重载后命令与地址不变也算新连接。
		return sha256(JSON.stringify([target.server, target.secret, target.workspaceRoot ?? "", target.stamp ?? ""]));
	}

	function connect(target) {
		// 退出收尾开始后不再新建连接（tools() 的异步读取可能在 closeAll 之后才走到这里）。
		if (closed) return Promise.resolve();
		const existing = connections.get(target.key);
		const fingerprint = signature(target);
		if (existing && existing.fingerprint === fingerprint) {
			if (["connecting", "connected", "needs-login", "stopped"].includes(existing.state)) return existing.ready;
			if (existing.state === "failed" && Date.now() - existing.failedAt < retryAfter) return existing.ready;
		}
		if (existing) closeConnection(target.key);
		const client = new McpClient({ name: clientName, version, requestTimeoutMs: (target.server.timeout ?? 60) * 1000 });
		let challenged = false;
		const transport = transportFor(target, () => {
			challenged = true;
		});
		const connection = { client, fingerprint, label: target.label, state: "connecting", tools: [], error: undefined };
		const refresh = async () => {
			connection.tools = (await client.listTools()).slice(0, 200);
			onChange();
		};
		connection.ready = (async () => {
			try {
				await client.connect(transport);
				await refresh();
				client.onNotification("notifications/tools/list_changed", () => void refresh().catch(() => {}));
				client.onClose(() => {
					if (connections.get(target.key) !== connection) return;
					connection.state = "failed";
					// 看护的插件程序由看护定时器按退避重启，取工具时不提前拉起；其余服务下次用到时重连。
					connection.failedAt = target.plugin && target.server.transport === "stdio" ? Date.now() : 0;
					connection.error = "连接已断开。";
					supervise(target, connection);
					onChange();
				});
				connection.state = "connected";
			} catch (error) {
				const login =
					error instanceof McpOAuthAuthorizationRequiredError || (challenged && error instanceof McpAuthRequiredError);
				connection.state = login ? "needs-login" : "failed";
				connection.failedAt = Date.now();
				const stderr = transport instanceof StdioTransport ? transport.stderr.slice(-2048).trim() : "";
				connection.error = login
					? undefined
					: [error instanceof Error ? error.message : String(error), stderr].filter(Boolean).join("\n");
				// 日志不含本机命令的 stderr，它可能回显参数或环境变量。
				log?.({
					category: "mcp-failed",
					server: target.label,
					transport: target.server.transport,
					...(target.server.transport === "http" && { host: URL.parse(target.server.url)?.host }),
					kind: login ? "needs-login" : "failed",
					...(!login && { message: error instanceof Error ? error.message : String(error) }),
				});
				void client.close().catch(() => {});
				// 主动关闭（停用、改配置、退出）中断的启动不算崩溃。
				if (!login && connections.get(target.key) === connection) supervise(target, connection);
			}
			onChange();
		})();
		connections.set(target.key, connection);
		onChange();
		return connection.ready;
	}

	/** 读取工作区根目录的 `.mcp.json`，不启动任何服务。 */
	async function workspaceFile(workspace) {
		// 直接对话的文件夹不是项目，AI 写在里面的 .mcp.json 不当作配置；信任按编号记，它的编号又是共用的。
		if (workspace.direct) return { exists: false };
		let bytes;
		try {
			bytes = await readFile(join(workspace.root, ".mcp.json"));
		} catch (error) {
			if (error.code === "ENOENT") return { exists: false };
			return { exists: true, error: "无法读取工作区的 .mcp.json。" };
		}
		if (bytes.length > configLimit) return { exists: true, error: "工作区的 .mcp.json 超过大小上限。" };
		const digest = sha256(bytes);
		let map;
		try {
			map = serverMap(JSON.parse(bytes.toString("utf8")));
		} catch (error) {
			return { exists: true, sha256: digest, error: error.message };
		}
		const servers = Object.entries(map)
			.slice(0, serverLimit)
			.map(([name, raw]) => ({ name, ...convertServer(name, raw) }));
		return { exists: true, sha256: digest, servers };
	}

	async function trusted(workspaceId) {
		const stored = await readJson(trustPath).catch(() => undefined);
		const entry = stored?.schemaVersion === 1 ? stored.workspaces?.[workspaceId] : undefined;
		return typeof entry?.sha256 === "string" ? entry.sha256 : undefined;
	}

	async function workspaceTargets(workspace) {
		const file = await workspaceFile(workspace);
		if (!file.sha256 || !file.servers || (await trusted(workspace.id)) !== file.sha256) return [];
		return file.servers
			.filter(({ server }) => server?.enabled)
			.map(({ name, server, secret }) => ({
				key: `w:${workspace.id}:${name}`,
				label: `ws-${name}`.slice(0, 32),
				server,
				secret,
				cwd: workspace.root,
				workspaceRoot: workspace.root,
			}));
	}

	return {
		/**
		 * 各服务保存着的密钥原文，只给诊断包脱敏用：环境变量与请求头的值（含展开 ${VAR} 后实际发出的）、客户端密钥与登录令牌。
		 * 解不开的跳过；工作区配置只看已信任的，没信任的不会被连接。
		 * @param {object[]} workspaces 已授权的工作区 @returns {Promise<string[]>} 密钥
		 */
		async secrets(workspaces) {
			const found = [];
			const collect = (secret) => {
				// 「Bearer 令牌」这样的请求头，令牌单独出现时也要认得。
				for (const value of [...Object.values(secret?.env ?? {}), ...Object.values(secret?.headers ?? {})])
					found.push(value, expand(value), ...expand(value).split(/\s+/));
				if (secret?.clientSecret) found.push(secret.clientSecret);
			};
			for (const server of await readServers().catch(() => [])) {
				try {
					collect(secretOf(server));
					const { tokens, ...rest } = open(server.oauth) ?? {};
					found.push(tokens?.access_token, tokens?.refresh_token, tokens?.id_token, rest.clientInformation?.client_secret);
				} catch {
					// 换了电脑或账户，本来就解不开。
				}
			}
			for (const target of pluginServers()) collect(target.secret);
			for (const workspace of workspaces)
				for (const target of await workspaceTargets(workspace).catch(() => [])) collect(target.secret);
			return found.filter((value) => typeof value === "string");
		},

		/** 全局服务列表，含连接状态与工具。 */
		async list() {
			return (await readServers()).map(publicServer);
		},

		/**
		 * 新增或修改一个全局服务。修改时 `keepSecrets` 为真则沿用已保存的密钥。
		 * @param {object} input 表单内容
		 * @returns {Promise<object>} 保存后的服务
		 */
		save(input) {
			const name = typeof input?.name === "string" ? input.name.trim() : "";
			const raw =
				input?.transport === "http"
					? { type: "http", url: input.url, headers: input.headers ?? {} }
					: {
							command: input?.command,
							args: input?.args ?? [],
							env: input?.env ?? {},
							...(input?.cwd && { cwd: input.cwd }),
						};
			const converted = convertServer(name, raw);
			if (converted.error) throw new Error(converted.error);
			return modify((servers) => {
				const current = input.id ? servers.find((server) => server.id === input.id) : undefined;
				if (input.id && !current) throw new Error("没有找到这个 MCP 服务。");
				if (servers.some((server) => server.name === name && server !== current))
					throw new Error(`已有名为「${name}」的服务。`);
				if (!current && servers.length >= serverLimit) throw new Error("MCP 服务数量已达到上限。");
				const next = {
					id: current?.id ?? randomUUID(),
					...converted.server,
					enabled: input.enabled !== false,
					source: current?.source ?? (typeof input.source === "string" ? input.source : "manual"),
					secret: input.keepSecrets && current ? current.secret : sealedSecret(converted.secret),
					...(current?.oauth && current.url === converted.server.url && { oauth: current.oauth }),
				};
				if (current) servers[servers.indexOf(current)] = next;
				else servers.push(next);
				closeConnection(`g:${next.id}`);
				return publicServer(next);
			});
		},

		/**
		 * 从粘贴的 JSON 添加服务。重名或无效的条目逐条报告，其余照常保存。
		 * @param {string} text JSON 文本
		 * @param {string} [source] 来源标记
		 * @returns {Promise<{ added: string[], errors: string[] }>} 结果
		 */
		async addFromJson(text, source = "manual") {
			if (typeof text !== "string" || text.length > configLimit) throw new Error("MCP 配置过长。");
			let map;
			try {
				map = serverMap(JSON.parse(text));
			} catch (error) {
				throw new Error(error instanceof SyntaxError ? "MCP 配置不是有效的 JSON。" : error.message);
			}
			return this.addServers(Object.entries(map), source);
		},

		/** 批量保存已转换的条目，供粘贴与导入共用。 */
		addServers(entries, source) {
			return modify((servers) => {
				const added = [];
				const errors = [];
				for (const [name, raw] of entries) {
					const converted = convertServer(name, raw);
					if (converted.error) errors.push(converted.error);
					else if (servers.some((server) => server.name === name)) errors.push(`已有名为「${name}」的服务，未导入。`);
					else if (servers.length >= serverLimit) errors.push(`「${name}」：MCP 服务数量已达到上限。`);
					else {
						try {
							servers.push({ id: randomUUID(), ...converted.server, source, secret: sealedSecret(converted.secret) });
							added.push(name);
						} catch (error) {
							errors.push(`「${name}」：${error.message}`);
						}
					}
				}
				return { added, errors };
			});
		},

		/**
		 * 读取本机其他应用的 MCP 配置，只列出名称和类型，供勾选导入。
		 * @param {Record<string, string>} sources 应用名到配置文件路径
		 * @returns {Promise<object[]>} 可导入的条目
		 */
		async importPreview(sources) {
			const existing = new Set((await readServers()).map(({ name }) => name));
			const rows = [];
			for (const [app, path] of Object.entries(sources)) {
				let map;
				try {
					map = importMap(JSON.parse(await readFile(path, "utf8")));
				} catch {
					continue;
				}
				for (const [name, raw] of Object.entries(map).slice(0, serverLimit)) {
					const { server, error } = convertServer(name, raw);
					rows.push({ app, name, transport: server?.transport, error, exists: existing.has(name) });
				}
			}
			return rows;
		},

		/**
		 * 按勾选结果导入。配置在 Main 中重新读取，密钥不经渲染层往返。
		 * @param {Record<string, string>} sources 应用名到配置文件路径
		 * @param {{ app: string, name: string, as?: string }[]} picks 勾选的条目，重名时可用 as 改名
		 * @returns {Promise<{ added: string[], errors: string[] }>} 结果
		 */
		async importServers(sources, picks) {
			const entries = [];
			const errors = [];
			for (const [app, path] of Object.entries(sources)) {
				// 重名的服务可以改名导入：`as` 是保存时使用的新名称。
				const wanted = picks
					.filter((pick) => pick.app === app)
					.map((pick) => ({ name: pick.name, as: typeof pick.as === "string" ? pick.as.trim() : "" }));
				if (!wanted.length) continue;
				let map;
				try {
					map = importMap(JSON.parse(await readFile(path, "utf8")));
				} catch {
					errors.push(`无法读取 ${app} 的配置。`);
					continue;
				}
				for (const pick of wanted) if (pick.name in map) entries.push([pick.as || pick.name, map[pick.name], app]);
			}
			const results = await Promise.all(
				[...new Set(entries.map(([, , app]) => app))].map((app) =>
					this.addServers(
						entries.filter((entry) => entry[2] === app).map(([name, raw]) => [name, raw]),
						`import:${app}`,
					),
				),
			);
			return {
				added: results.flatMap(({ added }) => added),
				errors: [...errors, ...results.flatMap((result) => result.errors)],
			};
		},

		/** 删除服务并断开连接。 */
		remove(id) {
			return modify((servers) => {
				const index = servers.findIndex((server) => server.id === id);
				if (index < 0) return false;
				servers.splice(index, 1);
				closeConnection(`g:${id}`);
				return true;
			});
		},

		/** 启用或停用服务，停用时断开连接。 */
		toggle(id, enabled) {
			return modify((servers) => {
				const server = servers.find((item) => item.id === id);
				if (!server) throw new Error("没有找到这个 MCP 服务。");
				server.enabled = enabled === true;
				closeConnection(`g:${id}`);
				return publicServer(server);
			});
		},

		/** 立即连接一个全局服务，供 MCP 页查看工具列表。 */
		async refresh(id) {
			const server = (await readServers()).find((item) => item.id === id);
			if (!server?.enabled) return;
			closeConnection(`g:${id}`);
			await connect(globalTarget(server));
		},

		/** 工作区 `.mcp.json` 的内容摘要与信任状态，不启动任何服务。 */
		async workspaceConfig(workspace) {
			const file = await workspaceFile(workspace);
			const trust = file.sha256 ? await trusted(workspace.id) : undefined;
			return {
				exists: file.exists,
				error: file.error,
				sha256: file.sha256,
				trusted: Boolean(file.sha256) && trust === file.sha256,
				changed: Boolean(trust) && trust !== file.sha256,
				servers: (file.servers ?? []).map(({ name, server, error }) => ({
					name,
					error,
					transport: server?.transport,
					summary: server ? (server.transport === "http" ? server.url : [server.command, ...server.args].join(" ")) : "",
				})),
			};
		},

		/**
		 * 信任工作区当前版本的 `.mcp.json`。只有用户看到的那个版本才会被信任，文件之后再改需要重新确认。
		 * @param {object} workspace 工作区
		 * @param {string} digest 用户确认时看到的 sha256
		 */
		async trustWorkspace(workspace, digest) {
			if (!workspacePattern.test(workspace?.id)) throw new Error("请选择已授权的工作区。");
			const file = await workspaceFile(workspace);
			if (!file.sha256 || file.sha256 !== digest) throw new Error("工作区的 .mcp.json 已变化，请重新查看后再确认。");
			const stored = (await readJson(trustPath).catch(() => undefined)) ?? {};
			const workspaces = stored.schemaVersion === 1 && stored.workspaces ? stored.workspaces : {};
			workspaces[workspace.id] = { sha256: digest, trustedAt: Date.now() };
			await writeJson(trustPath, { schemaVersion: 1, workspaces });
			for (const key of [...connections.keys()]) if (key.startsWith(`w:${workspace.id}:`)) closeConnection(key);
			onChange();
		},

		/**
		 * 为一次请求准备工具：连接启用的全局服务和已信任的工作区服务。
		 * 运行时读取历史、估算用量时也会授权，此时传 `wait: false`，只返回已连接的工具并在后台发起连接。
		 * @param {object} workspace 会话工作区
		 * @param {{ wait?: boolean }} [options] 是否等待连接，最多 10 秒
		 * @returns {Promise<object[]>} 工具描述，交给 worker 包装成模型工具
		 */
		async tools(workspace, { wait = true } = {}) {
			if (closed) return [];
			const servers = (await readServers().catch(() => [])).filter((server) => server.enabled);
			const targets = [];
			for (const server of servers) {
				try {
					targets.push(globalTarget(server));
				} catch {
					// 密钥无法解密的服务在 MCP 页显示错误，本轮不提供。
				}
			}
			targets.push(...(await workspaceTargets(workspace)));
			targets.push(...pluginServers());
			const connecting = Promise.allSettled(targets.map(connect));
			if (wait) await Promise.race([connecting, delay(connectWait)]);
			const taken = new Set();
			return targets.flatMap((target) => {
				const connection = connections.get(target.key);
				if (connection?.state !== "connected") return [];
				return connection.tools.map((tool) => {
					const toolName = createMcpToolName(target.label, tool.name, (name) => taken.has(name));
					taken.add(toolName);
					return {
						key: target.key,
						server: target.label,
						tool: tool.name,
						toolName,
						// 插件服务带上连接指纹：审批通过后核对，插件换了版本或配置就不执行旧调用。
						...(target.plugin && { revision: connection.fingerprint }),
						description: tool.description ?? tool.title ?? tool.name,
						inputSchema: normalizeMcpInputSchema(tool.inputSchema ?? {}),
						readOnly: tool.annotations?.readOnlyHint === true,
					};
				});
			});
		},

		/**
		 * 插件提供的服务的只读列表（MCP 设置页「插件提供」分组）：随插件启停，不能在这里编辑或单独启停。
		 * @returns {{key: string, plugin: string, source: string, state: string, tools: string[], error?: string}[]} 服务
		 */
		pluginList() {
			return pluginServers().map((target) => {
				const connection = connections.get(target.key);
				return {
					key: target.key,
					id: target.plugin.id,
					plugin: target.plugin.name,
					source: target.plugin.source,
					state: connection?.state ?? "idle",
					tools: (connection?.tools ?? []).map((tool) => tool.name),
					...(connection?.error && { error: connection.error }),
				};
			});
		},

		/**
		 * 插件启停或配置变化后：关闭已不在当前插件目标里的连接（停用、卸载或配置改动换了指纹的），等它们关完，
		 * 再在后台连上当前的插件服务。对话取工具时不等连接（只给已连上的），不预先连上的话启用插件或改配置后的下一轮拿不到工具。
		 * @returns {Promise<void>} 关闭完成（不等新连接）
		 */
		syncPlugins() {
			// 串行：前一次还在等旧连接关完时又启停插件，后一次按那时的目标重新核对；连接前重读目标，不按关闭前的快照连上已停用的。
			const run = pluginSync.then(async () => {
				const current = new Map(pluginServers().map((target) => [target.key, signature(target)]));
				const stale = [...connections].filter(
					([key, connection]) => key.startsWith("p:") && current.get(key) !== connection.fingerprint,
				);
				for (const [key] of stale) connections.delete(key);
				// 停用、卸载撤下的服务清掉退出记录，重新启用从零计数。
				for (const key of crashes.keys()) if (!current.has(key)) crashes.delete(key);
				await Promise.allSettled(stale.map(([, connection]) => connection.client?.close()));
				if (stale.length) onChange();
				if (!closed) for (const target of pluginServers()) void connect(target).catch(() => {});
			});
			pluginSync = run.catch(() => {});
			return run;
		},

		/**
		 * 「插件」页的「重新启动」：清掉这个插件各程序的退出记录，已停止的立即重新连接。
		 * @param {string} id 插件 id @returns {void}
		 */
		restartPlugin(id) {
			for (const target of pluginServers().filter((item) => item.plugin.id === id)) {
				crashes.delete(target.key);
				const existing = connections.get(target.key);
				if (existing?.state !== "stopped") continue;
				existing.state = "failed";
				existing.failedAt = 0;
				void connect(target).catch(() => {});
			}
		},

		/** 是否还有连接（退出时据此决定要不要等它们关完）。@returns {boolean} 有连接 */
		open: () => connections.size > 0,

		/** 连接的指纹（插件工具的版本绑定）。@param {string} key 连接键 @returns {string | undefined} 指纹 */
		revision: (key) => connections.get(key)?.fingerprint,

		/** 按连接键找到服务名，供审批卡与规则使用。 */
		label(key) {
			return connections.get(key)?.label;
		},

		/**
		 * 调用工具。结果转成模型内容并截断到 20KB。
		 * @param {string} key 连接键
		 * @param {string} tool 工具名
		 * @param {Record<string, unknown>} args 参数
		 * @param {AbortSignal} signal 取消信号
		 * @returns {Promise<{ content: object[], isError: boolean }>} 结果
		 */
		async call(key, tool, args, signal) {
			const connection = connections.get(key);
			if (connection?.state !== "connected") throw new Error("MCP 服务未连接，请稍后重试。");
			const result = await connection.client.callTool(tool, args, { signal });
			const { content } = await limitMcpContent(toLlmContent(result));
			return { content, isError: result.isError === true };
		},

		/**
		 * 用系统浏览器登录 HTTP 服务。最长等待 5 分钟，可取消。
		 * @param {string} id 服务 ID
		 * @param {AbortSignal} [signal] 取消信号
		 */
		async signIn(id, signal) {
			const server = (await readServers()).find((item) => item.id === id);
			if (server?.transport !== "http") throw new Error("只有 HTTP 服务需要登录。");
			const settings = oauthSettings(server, secretOf(server));
			const timeout = AbortSignal.timeout(signInTimeout);
			const limit = AbortSignal.any([timeout, ...(signal ? [signal] : [])]);
			const callback = await OAuthCallbackServer.listen(settings.callbackPort ? { port: settings.callbackPort } : {});
			let authorizationUrl;
			const provider = new McpOAuthProvider({
				serverUrl: server.url,
				redirectUrl: callback.redirectUrl,
				clientMetadata: { client_name: clientName },
				...(settings.clientId && { clientId: settings.clientId }),
				...(settings.clientSecret && { clientSecret: settings.clientSecret }),
				store: oauthStore(id),
				onRedirect: (url) => {
					authorizationUrl = url;
				},
			});
			// 登录的每个请求都经注入的 fetch 发出：正式应用走 Electron 网络栈，跟随系统代理。
			const flow = {
				serverUrl: server.url,
				fetch,
				signal: limit,
				...(settings.scope && { scope: settings.scope }),
				...(settings.authServerMetadataUrl && { authorizationServerMetadataUrl: settings.authServerMetadataUrl }),
			};
			try {
				if ((await authorizeMcp(provider, flow)) === "REDIRECT") {
					// 先登记回调再打开浏览器：已登录的身份服务会立即跳回，回调服务不缓存未登记的 state，早到的回调会被拒绝。
					const state = await provider.state();
					const answered = callback.waitForCallback(state);
					// 打开浏览器失败时 finally 关闭回调服务会拒绝这个等待，先标记已处理。
					answered.catch(() => {});
					// 回调服务不接受取消信号，用 race 让取消和超时及时生效；创建时已取消则立即结束。
					const aborted = new Promise((_, reject) => {
						if (limit.aborted) reject(limit.reason);
						else limit.addEventListener("abort", () => reject(limit.reason), { once: true });
					});
					// 登录完成后超时仍会触发，避免成为未处理的拒绝。
					aborted.catch(() => {});
					await Promise.race([openExternal(authorizationUrl.href), aborted]);
					const response = await Promise.race([answered, aborted]);
					await authorizeMcp(provider, {
						...flow,
						authorizationCode: response.code,
						...(response.iss && { iss: response.iss }),
					});
				}
			} catch (error) {
				log?.({
					category: "mcp-failed",
					server: server.name,
					transport: "http",
					host: URL.parse(server.url)?.host,
					kind: "sign-in",
					message: signal?.aborted ? "cancelled" : timeout.aborted ? "timeout" : String(error?.message ?? error),
				});
				if (signal?.aborted) throw new Error("已取消登录。");
				if (timeout.aborted) throw new Error("登录超时，请重试。");
				throw error;
			} finally {
				await callback.close();
			}
			await this.refresh(id);
		},

		/** 清除登录凭据并断开连接。 */
		async signOut(id) {
			await modify((servers) => {
				const server = servers.find((item) => item.id === id);
				if (server) delete server.oauth;
			});
			closeConnection(`g:${id}`);
			onChange();
		},

		/** 退出应用时关闭全部连接；stdio 进程由 pi-mcp 按进程树结束。 */
		async closeAll() {
			closed = true;
			await Promise.allSettled([...connections.values()].map(({ client }) => client.close()));
			connections.clear();
		},
	};
}
