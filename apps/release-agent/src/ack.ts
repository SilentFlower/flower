/**
 * 生产 ACK 只读查询
 *
 * 生产 ACK 只有内网 APIServer,k3s 访问不到,只能经 Workbench 在 ACK Worker 上执行 kubectl。
 * Workbench 能在生产节点上执行任意命令,所以它和阿里云 AK 只放在主容器:agent 只能通过
 * release_ack_get 按白名单读取(命名空间、资源类型、资源名都校验),不能传任意命令。
 * 输出里看起来像密码、令牌的值一律打码,避免生产凭据进入模型上下文。
 */

import { execFile } from "node:child_process";
import type { AckConfig } from "./config.js";

/** agent 可以读取的资源类型;不含 secrets */
export const ACK_RESOURCES = ["pods", "deployments", "replicasets", "configmaps", "services"] as const;

/** 资源类型 */
export type AckResource = (typeof ACK_RESOURCES)[number];

/** 一次查询 */
export interface AckQuery {
	namespace: string;
	resource: string;
	/** 资源名;不传则列出命名空间内同类资源 */
	name?: string | undefined;
}

/** 执行外部命令:返回标准输出,失败时抛错 */
export type CommandRunner = (
	file: string,
	args: string[],
	options: { env: NodeJS.ProcessEnv; timeoutMs: number },
) => Promise<string>;

/** 生产 ACK 只读查询能力 */
export interface AckReader {
	get(query: AckQuery): Promise<string>;
}

/** 输出上限:列出整个命名空间的 Pod 时可能很长,超出部分截断并提示按名字查 */
const MAX_OUTPUT = 60_000;
/** 单次查询超时:Workbench 要上传临时 KubeConfig、执行、清理,通常 40~90 秒 */
const TIMEOUT_MS = 240_000;
/** Kubernetes 资源名(DNS 子域名) */
const NAME_PATTERN = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;
/** 像凭据的键名 */
const SENSITIVE_WORDS = "pass|pwd|secret|token|credential|private|access_?key|api_?key|signature";
/** 键名像凭据的环境变量或 ConfigMap 键 */
const SENSITIVE_KEY = new RegExp(SENSITIVE_WORDS, "i");
/**
 * 文本里的 `键: 值` / `键=值`:覆盖挂成文件的 YAML、properties、JDBC 参数和 `-Dkey=value`。
 * 值取引号内的内容,或到行尾、逗号、分号、& 为止;宁可多打码,不漏掉凭据。
 * 键只从词首开始匹配(否定后行断言):否则长串连续字符(如证书、base64)会在每个位置回溯,耗时变成平方级
 */
const SENSITIVE_ASSIGNMENT = new RegExp(
	`(?<![\\w.-])([\\w.-]*(?:${SENSITIVE_WORDS})[\\w.-]*["']?[ \\t]*[:=][ \\t]*)("[^"\\n]*"|'[^'\\n]*'|[^\\n"',;&]+)`,
	"gi",
);
/** 传给 ack.py 的环境变量:只给阿里云凭据和运行所需,不带 GitLab、钉钉等其它凭据 */
const PASSTHROUGH_ENV = /^(PATH|HOME|LANG|LC_ALL|TZ|ALIYUN_[A-Z_]+)$/;

/**
 * 创建 ACK 只读查询
 *
 * @param config 读取当前配置(热重读后白名单立即生效);返回 undefined 表示未开启
 * @param run 可注入的命令执行,测试用
 * @returns 查询能力
 */
export function createAckReader(config: () => AckConfig | undefined, run: CommandRunner = runCommand): AckReader {
	return {
		async get(query) {
			const ack = config();
			if (!ack) throw new Error("未配置生产 ACK 查询");
			if (!ack.namespaces.includes(query.namespace)) {
				throw new Error(`命名空间 ${query.namespace} 不在允许范围内,可查:${ack.namespaces.join("、")}`);
			}
			if (!(ACK_RESOURCES as readonly string[]).includes(query.resource)) {
				throw new Error(`不支持的资源类型 ${query.resource},可查:${ACK_RESOURCES.join("、")}`);
			}
			if (query.name !== undefined && !NAME_PATTERN.test(query.name)) {
				throw new Error(`资源名不合法:${query.name}`);
			}
			const args = [
				ack.script,
				"get",
				"--cluster",
				ack.cluster,
				"--namespace",
				query.namespace,
				"--resource",
				query.resource,
				...(query.name ? ["--name", query.name] : []),
				"--format",
				"json",
				"--keep-status",
				"--via-workbench",
				"--workbench-timeout",
				"90",
			];
			const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => PASSTHROUGH_ENV.test(key)));
			const stdout = await run("python3", args, { env, timeoutMs: TIMEOUT_MS });
			let body: unknown;
			try {
				body = JSON.parse(stdout);
			} catch {
				throw new Error("ACK 查询没有返回合法 JSON");
			}
			const text = JSON.stringify(maskSensitive(body));
			return text.length > MAX_OUTPUT ? `${text.slice(0, MAX_OUTPUT)}\n…(输出过长已截断,请带上资源名查询单个资源)` : text;
		},
	};
}

/**
 * 打码看起来像凭据的值
 *
 * 覆盖四种形态:
 * - 容器 env 的 `{name, value}`,name 像凭据时打码 value;
 * - 以键名为键的字符串值(如 ConfigMap data 的 env 形态);
 * - 挂成文件的配置文本(YAML、properties 等),逐处打码 `键: 值` / `键=值`;
 * - 字符串里嵌着的 JSON(如 `kubectl.kubernetes.io/last-applied-configuration` 注解里的完整清单),解析后递归打码。
 * 来自 Secret 的 env 只是引用(valueFrom),本身不含值,原样保留。
 *
 * @param value 解析后的 JSON
 * @returns 打码后的副本
 */
export function maskSensitive(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(maskSensitive);
	if (typeof value === "string") return maskText(value);
	if (typeof value !== "object" || value === null) return value;
	const record = value as Record<string, unknown>;
	const masked: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(record)) {
		if (key === "value" && typeof record.name === "string" && SENSITIVE_KEY.test(record.name)) {
			masked[key] = "***";
		} else if (typeof item === "string" && SENSITIVE_KEY.test(key)) {
			masked[key] = "***";
		} else {
			masked[key] = maskSensitive(item);
		}
	}
	return masked;
}

function maskText(text: string): string {
	const trimmed = text.trimStart();
	if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
		try {
			return JSON.stringify(maskSensitive(JSON.parse(text)));
		} catch {
			// 不是合法 JSON,按普通文本处理
		}
	}
	return text.replace(SENSITIVE_ASSIGNMENT, "$1***");
}

/**
 * 默认命令执行:不经 shell
 *
 * 超时用 SIGINT 而不是默认的 SIGTERM:Python 收到 SIGINT 会抛 KeyboardInterrupt 并执行 finally,
 * ack.py 才能删掉上传到 Worker 和留在本地的临时 KubeConfig(带客户端私钥);SIGTERM 会让它直接退出。
 */
export const runCommand: CommandRunner = (file, args, options) =>
	new Promise((resolve, reject) => {
		execFile(
			file,
			args,
			{
				env: options.env,
				timeout: options.timeoutMs,
				killSignal: "SIGINT",
				maxBuffer: 16 * 1024 * 1024,
				encoding: "utf8",
			},
			(error, stdout, stderr) => {
				if (error) {
					// ack.py 的错误信息已脱敏 AK;只取末尾一段,避免把整段输出塞进模型上下文
					const detail = `${stderr}\n${stdout}`.trim().slice(-800);
					const reason = error.killed ? `超过 ${Math.round(options.timeoutMs / 1000)} 秒,已中断` : "";
					reject(new Error(`ACK 查询失败:${[reason, detail || error.message].filter(Boolean).join(";")}`));
					return;
				}
				resolve(stdout);
			},
		);
	});
