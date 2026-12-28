import { createHmac, randomUUID } from "node:crypto";
import { brand } from "./brand.mjs";
import { readJson, writeJson } from "./storage.mjs";

const platforms = { wecom: "企业微信", feishu: "飞书", dingtalk: "钉钉" };
const statusNames = { succeeded: "已完成", failed: "失败", denied: "已拒绝", interrupted: "已中断", test: "测试" };
// 企业微信 markdown 正文上限按 UTF-8 字节计；飞书、钉钉按整个请求体计。
const wecomLimit = 4096;
const feishuLimit = 20000;
const dingtalkLimit = 20000;
// 截断提示与钉钉落款带助手名字（企业版按策略换），用到时才读：模块加载早于 Main 按策略换名字。
const truncated = () => `\n\n……内容过长，完整内容请在 ${brand.name} 中查看。`;
// 钉钉消息固定落款：机器人用「自定义关键词」时，把关键词设为助手名字（开源版是 Flower）就能收到。
const dingtalkFooter = () => `\n\n——来自 ${brand.name} 自动化`;
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);
const platformErrors = {
	wecom: {
		93000: "Webhook 地址无效，或机器人已被移出群。",
		45009: "发送太频繁：企业微信每个机器人每分钟最多 20 条。",
	},
	feishu: {
		19021: "签名校验失败，请检查签名密钥。",
		19022: "本机 IP 不在机器人的 IP 白名单内。",
		19024: "消息不含机器人设置的关键词。",
		11232: "发送太频繁，请稍后再试。",
	},
	dingtalk: {
		300001: "Webhook 地址无效，或机器人已被删除、重置；外部群不支持自定义机器人。",
		300005: "Webhook 地址无效，或机器人已被删除、重置；外部群不支持自定义机器人。",
		400102: "机器人已停用，请群管理员在钉钉里启用。",
		400106: "机器人不存在，请确认它还在群里。",
		410100: "发送太频繁：钉钉每个机器人每分钟最多 20 条，超出后限流 10 分钟。",
		130101: "发送太频繁：钉钉每个机器人每分钟最多 20 条，超出后限流 10 分钟。",
		460101: "消息太长，钉钉拒收。",
		430101: "消息含钉钉认为不安全的链接。",
	},
};
// 钉钉的加签、关键词、IP 白名单校验未通过都返回 310000，只能按 errmsg 区分；errmsg 有中文和英文两种写法。
const dingtalkGuards = [
	[/签名|sign/i, "加签校验失败，请检查加签密钥；密钥无误时检查本机时间是否准确。"],
	[/关键词|keyword/i, () => `消息不含机器人的关键词：请在钉钉机器人的安全设置里把关键词设为 ${brand.name}。`],
	[/白名单|whitelist/i, "本机 IP 不在机器人的 IP 白名单内。"],
];

/**
 * 从官方 Webhook 主机名识别平台。
 * @param {string} url Webhook 地址
 * @returns {"wecom" | "feishu" | "dingtalk" | ""} 无法识别时为空
 */
export function channelType(url) {
	const host = URL.parse(String(url ?? "").trim())?.hostname;
	if (host === "qyapi.weixin.qq.com") return "wecom";
	if (host === "open.feishu.cn" || host === "open.larksuite.com") return "feishu";
	if (host === "oapi.dingtalk.com") return "dingtalk";
	return "";
}

/** 校验 Webhook 地址：https，或本机回环地址上的 http。@returns {URL} 解析结果 */
function webhookAddress(text) {
	const url = URL.parse(text);
	if (!url) throw new Error("请填写 Webhook 地址。");
	if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback.has(url.hostname)))
		throw new Error("Webhook 地址必须以 https:// 开头。");
	return url;
}

/** 列表显示的打码地址：主机名加 Key 末 4 位（企业微信取 key 参数，钉钉取 access_token 参数，飞书取路径最后一段）。 */
function addressHint(type, url) {
	const key = { wecom: "key", dingtalk: "access_token" }[type];
	const tail = (key ? url.searchParams.get(key) : url.pathname.split("/").at(-1)) || url.href;
	return `${url.hostname} · ••••${tail.slice(-4)}`;
}

/** 「12 月 10 日 09:00」，按本机时间。 */
function startText(at) {
	const date = new Date(at);
	const pad = (value) => String(value).padStart(2, "0");
	return `${date.getMonth() + 1} 月 ${date.getDate()} 日 ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * 回复超过上限时按码点截断并注明，二分查找能放下的最长前缀，避免把中文或表情截成乱码。
 * @param {string} text 回复
 * @param {(text: string) => number} size 放入这段文字后的字节数
 * @param {number} limit 上限
 * @returns {string} 放得下的文字
 */
function fitText(text, size, limit) {
	if (size(text) <= limit) return text;
	const points = Array.from(text);
	let low = 0;
	let high = points.length;
	while (low < high) {
		const middle = Math.ceil((low + high) / 2);
		if (size(points.slice(0, middle).join("") + truncated()) <= limit) low = middle;
		else high = middle - 1;
	}
	return points.slice(0, low).join("") + truncated();
}

/**
 * 组装推送请求体。钉钉的签名放在地址上（见 dingtalkAddress），不在请求体里。
 * @param {"wecom" | "feishu" | "dingtalk"} type 平台
 * @param {{title: string, status: string, workspace: string, at: number, text?: string}} notice 计划名、状态、工作区、开始时刻与回复
 * @param {{secret?: string, now: number}} options 飞书签名密钥与当前时刻
 * @returns {object} 请求体
 */
export function noticeBody(type, notice, { secret, now }) {
	const status = statusNames[notice.status] ?? notice.status;
	const text = notice.text?.trim() || "没有回复内容。";
	if (type === "wecom") {
		const color = notice.status === "succeeded" ? "info" : notice.status === "test" ? "comment" : "warning";
		const head = `**${notice.title}** · <font color="${color}">${status}</font>\n> 工作区：${notice.workspace}\n> 开始：${startText(notice.at)}\n\n`;
		const body = fitText(text, (part) => Buffer.byteLength(head + part), wecomLimit);
		return { msgtype: "markdown", markdown: { content: head + body } };
	}
	if (type === "dingtalk") {
		const title = `${notice.title} · ${status}`;
		// 钉钉 Markdown 对单个换行的处理不稳定，段落之间一律空一行；截断提示在落款之前，落款始终保留。
		const head = `#### ${title}\n\n> 工作区：${notice.workspace}\n\n> 开始：${startText(notice.at)}\n\n`;
		const build = (body) => ({ msgtype: "markdown", markdown: { title, text: head + body + dingtalkFooter() } });
		return build(fitText(text, (part) => Buffer.byteLength(JSON.stringify(build(part))), dingtalkLimit));
	}
	const template = notice.status === "succeeded" ? "green" : notice.status === "test" ? "grey" : "red";
	const signature = {};
	if (secret) {
		// 飞书签名：以「时间戳\n密钥」为 HMAC-SHA256 的密钥，对空消息签名后 base64。
		signature.timestamp = String(Math.floor(now / 1000));
		signature.sign = createHmac("sha256", `${signature.timestamp}\n${secret}`).update("").digest("base64");
	}
	const build = (body) => ({
		...signature,
		msg_type: "interactive",
		card: {
			config: { wide_screen_mode: true },
			header: { template, title: { tag: "plain_text", content: `${notice.title} · ${status}` } },
			elements: [
				{ tag: "markdown", content: `**工作区**：${notice.workspace}\n**开始**：${startText(notice.at)}` },
				{ tag: "hr" },
				{ tag: "markdown", content: body },
			],
		},
	});
	return build(fitText(text, (part) => Buffer.byteLength(JSON.stringify(build(part))), feishuLimit));
}

/**
 * 钉钉加签：以密钥为 HMAC-SHA256 的密钥，对「毫秒时间戳\n密钥」签名后 base64，与时间戳一起放在地址参数里。
 * @param {URL} url Webhook 地址
 * @param {string} secret 加签密钥（SEC 开头）
 * @param {number} now 当前时刻（毫秒）
 * @returns {URL} 带 timestamp 与 sign 的新地址
 */
function dingtalkAddress(url, secret, now) {
	const signed = new URL(url);
	const timestamp = String(now);
	signed.searchParams.set("timestamp", timestamp);
	// 由 searchParams 做 URL 编码，base64 里的 +、/、= 才不会被钉钉误读。
	signed.searchParams.set("sign", createHmac("sha256", secret).update(`${timestamp}\n${secret}`).digest("base64"));
	return signed;
}

/**
 * 推送渠道：企业微信、飞书与钉钉群机器人。地址与签名密钥用 safeStorage 加密保存，只在 Main 中解密。
 * @param {object} options
 * @param {string} options.path 保存文件
 * @param {object} options.safeStorage Electron safeStorage
 * @param {typeof fetch} options.fetch 出站请求（正式应用为 Electron net.fetch，跟随代理设置）
 * @param {() => number} [options.clock] 当前时刻，用于飞书、钉钉签名
 * @param {number} [options.timeout] 单次推送超时（毫秒）
 * @returns 渠道的列表、保存、删除、测试与发送
 */
export function createNotifyChannels({ path, safeStorage, fetch, clock = Date.now, timeout = 10_000 }) {
	let channels;
	let pending = Promise.resolve();

	// 与模型 Key 相同：basic_text 后端等于明文，视为不可用。
	const sealable = () =>
		safeStorage?.isEncryptionAvailable?.() === true && safeStorage.getSelectedStorageBackend?.() !== "basic_text";

	async function load() {
		if (channels) return channels;
		const stored = await readJson(path);
		channels = Array.isArray(stored?.channels) ? stored.channels : [];
		return channels;
	}

	/** 串行修改并写盘，失败时不改内存。 */
	function mutate(action) {
		const operation = pending.then(async () => {
			const next = structuredClone(await load());
			const result = action(next);
			await writeJson(path, { version: 1, channels: next });
			channels = next;
			return result;
		});
		pending = operation.catch(() => {});
		return operation;
	}

	function find(list, id) {
		const channel = list.find((entry) => entry.id === id);
		if (!channel) throw new Error("推送渠道已删除。");
		return channel;
	}

	function open(channel) {
		try {
			if (!sealable()) throw new Error();
			return JSON.parse(safeStorage.decryptString(Buffer.from(channel.sealed, "base64")));
		} catch {
			throw new Error("无法读取推送地址，请重新编辑这个渠道。");
		}
	}

	/** 表单值与已保存值合并：地址、密钥留空表示沿用。@returns {{type: string, url: URL, secret: string}} */
	function target(input, prior) {
		const type = input?.type;
		if (!Object.hasOwn(platforms, type)) throw new Error("请选择企业微信、飞书或钉钉。");
		const url = typeof input.url === "string" ? input.url.trim() : "";
		const secret = typeof input.secret === "string" ? input.secret.trim() : "";
		if (url.length > 2048 || secret.length > 256) throw new Error("地址或密钥太长。");
		const saved = (url && (secret || type === "wecom")) || !prior ? {} : open(prior);
		const address = url || saved.url;
		if (!address) throw new Error("请填写 Webhook 地址。");
		return { type, url: webhookAddress(address), secret: type === "wecom" ? "" : secret || saved.secret || "" };
	}

	async function deliver({ type, url, secret }, notice) {
		const platform = platforms[type];
		const host = url.hostname;
		const now = clock();
		const address = type === "dingtalk" && secret ? dingtalkAddress(url, secret, now) : url;
		let response;
		try {
			response = await fetch(address.href, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(noticeBody(type, notice, { secret, now })),
				signal: AbortSignal.timeout(timeout),
				redirect: "error",
			});
		} catch (error) {
			if (error?.name === "TimeoutError") throw new Error(`推送超时：${Math.ceil(timeout / 1000)} 秒内没有响应。`);
			// 错误原文可能带完整地址（钉钉还带签名），换成主机名，不把 Key 带进界面和日志。
			const reason = String(error?.cause?.message || error?.message || error)
				.replaceAll(address.href, host)
				.replaceAll(url.href, host);
			throw new Error(`无法连接 ${host}：${reason.slice(0, 120)}`);
		}
		if (!response.ok) throw new Error(`${platform}返回 HTTP ${response.status}。`);
		const reply = await response.json().catch(() => undefined);
		// 飞书用 code/msg（旧格式 StatusCode/StatusMessage），企业微信与钉钉用 errcode/errmsg。
		const feishu = type === "feishu";
		const code = feishu ? (reply?.code ?? reply?.StatusCode) : reply?.errcode;
		if (code === 0) return;
		if (code === undefined) throw new Error(`${platform}返回了无法识别的响应。`);
		const message = String(feishu ? (reply.msg ?? reply.StatusMessage ?? "") : (reply.errmsg ?? ""));
		if (type === "dingtalk" && code === 310000) {
			const guard = dingtalkGuards.find(([pattern]) => pattern.test(message));
			if (guard) throw new Error(typeof guard[1] === "function" ? guard[1]() : guard[1]);
		}
		throw new Error(platformErrors[type][code] ?? `${platform}返回错误 ${code}：${message.slice(0, 120)}`);
	}

	return {
		/** 各渠道的推送地址与加签密钥原文，只给诊断包脱敏用；解不开的跳过。@returns {Promise<string[]>} 密钥 */
		async secrets() {
			return (await load()).flatMap((channel) => {
				try {
					const { url, secret } = open(channel);
					return [url, secret].filter(Boolean);
				} catch {
					return [];
				}
			});
		},
		/** @returns {Promise<{id: string, name: string, type: string, hint: string}[]>} 不含地址与密钥 */
		async list() {
			return (await load()).map(({ id, name, type, hint }) => ({ id, name, type, hint }));
		},
		/**
		 * 新建或编辑渠道。编辑时地址、密钥留空沿用原值；企业微信不保存签名密钥。
		 * @param {string | undefined} id 渠道 ID，新建时为空
		 * @param {{name: string, type: string, url?: string, secret?: string}} input 表单
		 * @returns {Promise<string>} 渠道 ID
		 */
		save(id, input) {
			const name = typeof input?.name === "string" ? input.name.trim() : "";
			if (!name || name.length > 40) return Promise.reject(new Error("请填写渠道名称（不超过 40 字）。"));
			if (!sealable()) return Promise.reject(new Error("系统凭据保护不可用，无法保存推送地址。"));
			return mutate((list) => {
				const prior = id === undefined ? undefined : find(list, id);
				const { type, url, secret } = target(input, prior);
				const sealed = safeStorage
					.encryptString(JSON.stringify({ url: url.href, ...(secret && { secret }) }))
					.toString("base64");
				const channel = { id: prior?.id ?? randomUUID(), name, type, hint: addressHint(type, url), sealed };
				if (prior) list[list.indexOf(prior)] = channel;
				else list.push(channel);
				return channel.id;
			});
		},
		/** @param {string} id 渠道 ID @returns {Promise<void>} */
		remove(id) {
			return mutate((list) => {
				list.splice(list.indexOf(find(list, id)), 1);
			});
		},
		/**
		 * 发送测试消息。传入表单时用表单当前值，留空的地址、密钥沿用已保存的渠道。
		 * @param {string | undefined} id 渠道 ID
		 * @param {object} [input] 表单
		 * @returns {Promise<void>} 失败时抛出中文原因
		 */
		async test(id, input) {
			const prior = id === undefined ? undefined : find(await load(), id);
			if (!input && !prior) throw new Error("请填写 Webhook 地址。");
			const destination = input ? target(input, prior) : { ...open(prior), type: prior.type };
			if (!(destination.url instanceof URL)) destination.url = webhookAddress(destination.url);
			await deliver(destination, {
				title: `${brand.name} 推送测试`,
				status: "test",
				workspace: brand.product,
				at: clock(),
				text: "这是一条测试消息，收到即表示渠道可用。",
			});
		},
		/**
		 * 推送一次运行结果。
		 * @param {string} id 渠道 ID
		 * @param {{title: string, status: string, workspace: string, at: number, text?: string}} notice 消息内容
		 * @returns {Promise<{type: string}>} 平台；失败时抛出中文原因
		 */
		async send(id, notice) {
			const channel = find(await load(), id);
			const { url, secret } = open(channel);
			await deliver({ type: channel.type, url: webhookAddress(url), secret }, notice);
			return { type: channel.type };
		},
	};
}
