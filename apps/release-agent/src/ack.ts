/**
 * 生产 ACK 查询与受守卫的滚动发布策略自愈
 *
 * 生产 ACK 只有内网 APIServer,k3s 访问不到,只能经 Workbench 在 ACK Worker 上执行 kubectl。
 * Workbench 能在生产节点上执行任意命令,所以它和阿里云 AK 只放在主容器:agent 只能通过
 * release_ack_get 按白名单读取(命名空间、资源类型、资源名都校验),不能传任意命令。
 * 输出里看起来像密码、令牌的值一律打码,避免生产凭据进入模型上下文。
 * 唯一的写操作是滚动发布卡 Pending 时临时调整 RollingUpdate 策略并在结束后恢复(PRD R18),
 * 只由编排层按守卫条件调用,agent 没有入口。
 */

import { execFile } from "node:child_process";
import type { AckConfig } from "./config.js";

/** agent 可以读取的资源类型;secrets 只保留键结构与非空状态,明文值始终打码 */
export const ACK_RESOURCES = [
	"pods",
	"deployments",
	"replicasets",
	"configmaps",
	"secrets",
	"services",
	"ingresses",
] as const;

/** 资源类型 */
export type AckResource = (typeof ACK_RESOURCES)[number];

/** 一次查询 */
export interface AckQuery {
	namespace: string;
	resource: string;
	/** 资源名;不传则列出命名空间内同类资源 */
	name?: string | undefined;
}

/** 单侧 Kubernetes Secret 键引用 */
export interface SecretRef {
	namespace: string;
	/** Secret 资源名(用 name 而非 secret,避免在日志/值班台被 maskSensitive 按键名误打码) */
	name: string;
	key: string;
	/** 可选:当 Secret 键为 JSON 对象时,按逐级对象键名提取目标字段(1~6 级) */
	jsonPath?: string[] | undefined;
}

/** 零明文 Secret 校验查询 */
export interface SecretCheckQuery {
	left: SecretRef;
	/** 可选:不传时仅核查 left 的存在性与格式;传入时同时比对一致性与去空白一致性 */
	right?: SecretRef | undefined;
}

/** 单侧 Secret 校验状态(封闭枚举) */
export type SecretSideStatus =
	| "ok"
	| "empty"
	| "binary"
	| "secret_not_found"
	| "key_not_found"
	| "invalid_base64"
	| "invalid_json"
	| "json_path_not_found"
	| "non_string_leaf";

/** 单侧 Secret 零明文元数据摘要 */
export interface SecretSideSummary {
	namespace: string;
	name: string;
	key: string;
	jsonPath?: string[] | undefined;
	secretExists: boolean;
	keyExists: boolean;
	pathExists?: boolean | undefined;
	status: SecretSideStatus;
	nonEmpty: boolean;
	byteLength?: number | undefined;
	isUtf8?: boolean | undefined;
	hasEdgeWhitespace?: boolean | undefined;
	hasNewline?: boolean | undefined;
}

/** 双侧无法比对时的原因(封闭枚举) */
export type SecretComparisonReason =
	| "left_unavailable"
	| "right_unavailable"
	| "both_unavailable"
	| "left_empty"
	| "right_empty"
	| "both_empty";

/** 双侧零明文比对结果 */
export interface SecretComparison {
	comparable: boolean;
	equal: boolean | null;
	trimmedEqual: boolean | null;
	reason?: SecretComparisonReason | undefined;
}

/** 零明文 Secret 校验结果 */
export interface SecretCheckResult {
	left: SecretSideSummary;
	right?: SecretSideSummary | undefined;
	comparison?: SecretComparison | undefined;
}

/** 执行外部命令:返回标准输出,失败时抛错 */
export type CommandRunner = (
	file: string,
	args: string[],
	options: { env: NodeJS.ProcessEnv; timeoutMs: number },
) => Promise<string>;

/** Kubernetes IntOrString 滚动策略参数值(非负整数或百分比字符串,如 0、1、25%) */
export type StrategyValue = number | string;

/** Deployment RollingUpdate 策略参数 */
export interface RollingUpdateStrategy {
	maxSurge: StrategyValue;
	maxUnavailable: StrategyValue;
}

/** Deployment 发布策略摘要 */
export type DeploymentStrategy = { type: "Recreate" } | ({ type: "RollingUpdate" } & RollingUpdateStrategy);

/** 滚动发布现场:Deployment 期望副本数、发布策略与命名空间内的 Pod 摘要 */
export interface RolloutSnapshot {
	replicas: number;
	/** Deployment 当前发布策略;测试夹具省略时按 K8s 默认 RollingUpdate(25%/25%) 处理 */
	strategy?: DeploymentStrategy | undefined;
	pods: PodSummary[];
}

/** 受控调整 Deployment RollingUpdate 滚动策略的请求 */
export interface StrategyChange {
	namespace: string;
	deployment: string;
	maxSurge: StrategyValue;
	maxUnavailable: StrategyValue;
}

/** 生产 ACK 能力 */
export interface AckReader {
	/** agent 的只读查询,返回打码后的 JSON 文本 */
	get(query: AckQuery): Promise<string>;
	/** 零明文校验 Secret 键的格式元数据与双侧一致性/隔离性,返回仅含元数据的 JSON 文本 */
	secretCheck(query: SecretCheckQuery): Promise<string>;
	/** 读取 Deployment 副本数、发布策略和命名空间 Pod 摘要(滚动发布卡住自动处理用) */
	rolloutSnapshot(namespace: string, deployment: string): Promise<RolloutSnapshot>;
	/** 调整 Deployment RollingUpdate 策略(滚动发布卡住自动处理与恢复用);beforeRun 在真正启动 ack.py 前于串行队列内复核,返回 false 时跳过执行 */
	setStrategy(change: StrategyChange, options?: { beforeRun?: () => Promise<boolean> }): Promise<boolean>;
}

/** 输出上限:单个资源(如挂了大配置文件的 ConfigMap)可能很长,超出部分截断 */
const MAX_OUTPUT = 60_000;
/** 单次查询超时:Workbench 要上传临时 KubeConfig、执行、清理,通常 40~90 秒 */
const TIMEOUT_MS = 240_000;
/** Kubernetes 资源名(DNS 子域名) */
const NAME_PATTERN = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;
/** Kubernetes RollingUpdate IntOrString 参数格式(对齐 ack.py:支持 0、0%、正整数与正百分比) */
const STRATEGY_VALUE_PATTERN = /^(?:0|[1-9][0-9]*)%?$/;
/** Kubernetes Secret 键名 */
const SECRET_KEY_PATTERN = /^[A-Za-z0-9._-]{1,253}$/;
/** 禁止参与密钥内容比对的不透明凭据键(集群拉取凭据、Helm release、TLS 证书与私钥) */
const OPAQUE_SECRET_KEYS = new Set([".dockerconfigjson", ".dockercfg", "release", "tls.key", "tls.crt", "ca.crt"]);
/** Secret JSON 嵌套路径最大深度与单段上限 */
const MAX_SECRET_JSON_DEPTH = 6;
const MAX_SECRET_JSON_PATH_SEGMENT_LEN = 128;
/** 允许透出的单侧状态与比对原因白名单(防止未知字段或原文经上游透传) */
const SECRET_SIDE_STATUSES = new Set<SecretSideStatus>([
	"ok",
	"empty",
	"binary",
	"secret_not_found",
	"key_not_found",
	"invalid_base64",
	"invalid_json",
	"json_path_not_found",
	"non_string_leaf",
]);
const SECRET_COMPARISON_REASONS = new Set<SecretComparisonReason>([
	"left_unavailable",
	"right_unavailable",
	"both_unavailable",
	"left_empty",
	"right_empty",
	"both_empty",
]);
/** 纯环境变量/属性占位符(不允许携带非空默认值,避免默认明文密钥被误放行) */
const PURE_ENV_PLACEHOLDER = /^(?:\$\{[A-Za-z_][A-Za-z0-9_.-]*(?::-?)?\}|\$\([A-Za-z_][A-Za-z0-9_]*\))$/;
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
 * 创建 ACK 查询
 *
 * 查询与删除串行执行:每次查询都要经 Workbench 在同一台 Worker 上上传临时 KubeConfig、执行、清理,
 * agent 在一轮里并发发起多个查询时会在 Worker 上排队,部分超过 90 秒失败(!1595 观察阶段)。
 *
 * @param config 读取当前配置(热重读后白名单立即生效);返回 undefined 表示未开启
 * @param run 可注入的命令执行,测试用
 * @returns 查询能力
 */
export function createAckReader(config: () => AckConfig | undefined, run: CommandRunner = runCommand): AckReader {
	let tail: Promise<unknown> = Promise.resolve();
	const serial = <T>(task: () => Promise<T>): Promise<T> => {
		const next = tail.then(task);
		tail = next.catch(() => undefined);
		return next;
	};

	const env = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => PASSTHROUGH_ENV.test(key)));
	const current = (): AckConfig => {
		const ack = config();
		if (!ack) throw new Error("未配置生产 ACK 查询");
		return ack;
	};
	const checkNamespace = (ack: AckConfig, namespace: string) => {
		if (!ack.namespaces.includes(namespace)) {
			throw new Error(`命名空间 ${namespace} 不在允许范围内,可查:${ack.namespaces.join("、")}`);
		}
	};
	const checkName = (name: string) => {
		if (!NAME_PATTERN.test(name)) throw new Error(`资源名不合法:${name}`);
	};
	const isEmptySecretRef = (ref: SecretRef | null | undefined): boolean => {
		if (!ref) return true;
		const hasCore = Boolean(ref.namespace?.trim() || ref.name?.trim() || ref.key?.trim());
		const hasPath = Array.isArray(ref.jsonPath) && ref.jsonPath.length > 0;
		return !hasCore && !hasPath;
	};
	const checkSecretRef = (ack: AckConfig, ref: SecretRef, side: "left" | "right"): SecretRef => {
		const namespace = ref.namespace?.trim() ?? "";
		const name = ref.name?.trim() ?? "";
		const key = ref.key?.trim() ?? "";
		checkNamespace(ack, namespace);
		checkName(name);
		if (!SECRET_KEY_PATTERN.test(key)) throw new Error(`${side} Secret 键名不合法:${key}`);
		if (OPAQUE_SECRET_KEYS.has(key)) throw new Error(`禁止校验不透明凭据键:${key}`);
		let jsonPath: string[] | undefined;
		if (ref.jsonPath !== undefined && ref.jsonPath !== null) {
			if (!Array.isArray(ref.jsonPath)) {
				throw new Error(`${side} jsonPath 必须为键名数组`);
			}
			// OpenAI strict schema 调工具时常把可选数组传成空数组 [],按未传处理(与 release_ack_get 的空 name 同理)
			if (ref.jsonPath.length > 0) {
				if (ref.jsonPath.length > MAX_SECRET_JSON_DEPTH) {
					throw new Error(`${side} jsonPath 深度不能超过 ${MAX_SECRET_JSON_DEPTH} 级`);
				}
				jsonPath = ref.jsonPath.map((segment) => {
					if (
						typeof segment !== "string" ||
						segment.length === 0 ||
						segment.length > MAX_SECRET_JSON_PATH_SEGMENT_LEN ||
						/[\r\n\0]/.test(segment)
					) {
						throw new Error(`${side} jsonPath 包含非法键名`);
					}
					return segment;
				});
			}
		}
		return { namespace, name, key, ...(jsonPath ? { jsonPath } : {}) };
	};
	/** 经 ack.py get 读取并解析 JSON;调用方已校验参数 */
	const fetch = async (ack: AckConfig, namespace: string, resource: AckResource, name?: string): Promise<unknown> => {
		const args = [
			ack.script,
			"get",
			"--cluster",
			ack.cluster,
			"--namespace",
			namespace,
			"--resource",
			resource,
			...(name ? ["--name", name] : []),
			"--format",
			"json",
			"--keep-status",
			"--via-workbench",
			"--workbench-timeout",
			"90",
		];
		const stdout = await serial(() => run("python3", args, { env: env(), timeoutMs: TIMEOUT_MS }));
		try {
			return JSON.parse(stdout) as unknown;
		} catch {
			throw new Error("ACK 查询没有返回合法 JSON");
		}
	};

	return {
		async get(query) {
			const ack = current();
			checkNamespace(ack, query.namespace);
			if (!(ACK_RESOURCES as readonly string[]).includes(query.resource)) {
				throw new Error(`不支持的资源类型 ${query.resource},可查:${ACK_RESOURCES.join("、")}`);
			}
			// 模型列命名空间时常把 name 传成空字符串,按没传处理;否则会被资源名校验拒掉(!1595 的 Pod 列表就是这样失败的)
			const name = query.name?.trim() || undefined;
			if (name !== undefined) checkName(name);
			const resource = query.resource as AckResource;
			const body = await fetch(ack, query.namespace, resource, name);
			let value = body;
			if (!name) {
				// 整个命名空间的完整 Pod 清单动辄几万字符，列表给摘要以免截断 JSON。
				value = {
					namespace: query.namespace,
					resource,
					note: resource === "ingresses" ? "只列出有明确域名和后端 Service 的路由" : "列表只给摘要,要看完整资源请带上 name",
					items: listItems(body).map((item) => summarize(resource, item)),
				};
			} else if (resource === "ingresses") {
				// 注解可能带旧清单或鉴权配置。点查也只交付当前规则，避免把历史域名当成线上入口。
				value = summarize(resource, body);
			} else if (resource === "secrets") {
				// 纵深防御:即使上游脚本未脱敏,主容器仍强制清掉 last-applied 注解并把所有叶子值收口为脱敏占位符
				value = sanitizeSecret(body);
			}
			const text = JSON.stringify(maskSensitive(value));
			return text.length > MAX_OUTPUT ? `${text.slice(0, MAX_OUTPUT)}\n…(输出过长已截断)` : text;
		},

		async secretCheck(query) {
			const ack = current();
			const left = checkSecretRef(ack, query.left, "left");
			const right = isEmptySecretRef(query.right) ? undefined : checkSecretRef(ack, query.right as SecretRef, "right");
			const args = [
				ack.script,
				"secret-check",
				"--cluster",
				ack.cluster,
				"--left-namespace",
				left.namespace,
				"--left-secret",
				left.name,
				// key 与 jsonPath 允许连字符开头,用 --opt=val 形式避免 Python argparse 误判为选项
				`--left-key=${left.key}`,
				...(left.jsonPath ? left.jsonPath.map((segment) => `--left-json-path=${segment}`) : []),
				...(right
					? [
							"--right-namespace",
							right.namespace,
							"--right-secret",
							right.name,
							`--right-key=${right.key}`,
							...(right.jsonPath ? right.jsonPath.map((segment) => `--right-json-path=${segment}`) : []),
						]
					: []),
				"--via-workbench",
				"--workbench-timeout",
				"90",
			];
			const stdout = await serial(() => run("python3", args, { env: env(), timeoutMs: TIMEOUT_MS }));
			let parsed: unknown;
			try {
				parsed = JSON.parse(stdout) as unknown;
			} catch {
				throw new Error("ACK 密钥校验没有返回合法 JSON");
			}
			return JSON.stringify(sanitizeSecretCheckResult(parsed, left, right));
		},

		async rolloutSnapshot(namespace, deployment) {
			const ack = current();
			checkNamespace(ack, namespace);
			checkName(deployment);
			const spec = asObject(asObject(await fetch(ack, namespace, "deployments", deployment)).spec);
			const pods = listItems(await fetch(ack, namespace, "pods")).map(summarizePod);
			// Deployment 不写 replicas 时 Kubernetes 默认 1;strategy 缺省时按 RollingUpdate(25%/25%) 处理
			return {
				replicas: typeof spec.replicas === "number" ? spec.replicas : 1,
				strategy: parseDeploymentStrategy(spec.strategy),
				pods,
			};
		},

		async setStrategy(change, options) {
			const ack = current();
			checkNamespace(ack, change.namespace);
			checkName(change.deployment);
			const maxSurge = normalizeStrategyValue(change.maxSurge, "maxSurge");
			const maxUnavailable = normalizeStrategyValue(change.maxUnavailable, "maxUnavailable", 100);
			if (isZeroStrategyValue(maxSurge) && isZeroStrategyValue(maxUnavailable)) {
				throw new Error("RollingUpdate 的 maxSurge 与 maxUnavailable 不能同时为 0");
			}
			const args = [
				ack.script,
				"set-strategy",
				"--cluster",
				ack.cluster,
				"--namespace",
				change.namespace,
				"--deployment",
				change.deployment,
				"--type",
				"RollingUpdate",
				"--max-surge",
				String(maxSurge),
				"--max-unavailable",
				String(maxUnavailable),
				"--yes",
				"--workbench-timeout",
				"90",
			];
			return serial(async () => {
				if (options?.beforeRun && !(await options.beforeRun())) return false;
				await run("python3", args, { env: env(), timeoutMs: TIMEOUT_MS });
				return true;
			});
		},
	};
}

/** Pod 摘要:判断就绪、重启和新旧版本所需的字段 */
export interface PodSummary {
	name: string;
	phase: string;
	/** 就绪容器数/容器数 */
	ready: string;
	restarts: number;
	/** 各容器镜像(去掉仓库地址,保留名字和 tag) */
	images: string[];
	createdAt: string;
	/** 已开始删除(带 deletionTimestamp) */
	deleting: boolean;
	/** 属主,如 `ReplicaSet/assistant-web-64dc7b7865` */
	owner: string | undefined;
	/** 未就绪原因:调度失败、容器等待或终止原因 */
	reasons: string[];
}

/**
 * 提取 Pod 摘要
 *
 * @param item kubectl 返回的 Pod
 * @returns 摘要
 */
export function summarizePod(item: unknown): PodSummary {
	const pod = asObject(item);
	const metadata = asObject(pod.metadata);
	const status = asObject(pod.status);
	const containers = asArray(status.containerStatuses).map(asObject);
	const reasons = [
		...asArray(status.conditions)
			.map(asObject)
			.filter((condition) => condition.status === "False" && typeof condition.reason === "string")
			.map((condition) =>
				`${String(condition.type)}:${String(condition.reason)} ${String(condition.message ?? "")}`.trim(),
			),
		...containers.flatMap((container) => {
			const state = asObject(container.state);
			const detail = asObject(state.waiting ?? state.terminated);
			return typeof detail.reason === "string" ? [`${String(container.name)}:${detail.reason}`] : [];
		}),
	];
	const owner = asObject(asArray(metadata.ownerReferences)[0]);
	return {
		name: String(metadata.name ?? ""),
		phase: String(status.phase ?? "Unknown"),
		ready: `${containers.filter((container) => container.ready === true).length}/${asArray(asObject(pod.spec).containers).length}`,
		restarts: containers.reduce((sum, container) => sum + (Number(container.restartCount) || 0), 0),
		images: asArray(asObject(pod.spec).containers).map((container) => shortImage(asObject(container).image)),
		createdAt: String(metadata.creationTimestamp ?? ""),
		deleting: metadata.deletionTimestamp !== undefined,
		owner: typeof owner.kind === "string" ? `${owner.kind}/${String(owner.name)}` : undefined,
		reasons: reasons.map((reason) => reason.slice(0, 300)),
	};
}

/** 列表查询里每类资源的摘要，Ingress 点查也使用相同的路由摘要 */
function summarize(resource: AckResource, item: unknown): unknown {
	const value = asObject(item);
	const metadata = asObject(value.metadata);
	const spec = asObject(value.spec);
	const status = asObject(value.status);
	const name = String(metadata.name ?? "");
	const templateImages = () =>
		asArray(asObject(asObject(spec.template).spec).containers).map((container) => shortImage(asObject(container).image));
	switch (resource) {
		case "pods":
			return summarizePod(item);
		case "deployments":
			return {
				name,
				replicas: spec.replicas,
				ready: status.readyReplicas ?? 0,
				updated: status.updatedReplicas ?? 0,
				available: status.availableReplicas ?? 0,
				images: templateImages(),
				conditions: asArray(status.conditions)
					.map(asObject)
					.map((condition) => `${String(condition.type)}=${String(condition.status)}(${String(condition.reason ?? "")})`),
			};
		case "replicasets": {
			const owner = asObject(asArray(metadata.ownerReferences)[0]);
			return {
				name,
				replicas: spec.replicas,
				ready: status.readyReplicas ?? 0,
				owner: typeof owner.kind === "string" ? `${owner.kind}/${String(owner.name)}` : undefined,
				revision: asObject(metadata.annotations)["deployment.kubernetes.io/revision"],
				images: templateImages(),
			};
		}
		case "configmaps":
			// 只列键名,值可能很长或含配置细节,需要时按名字查单个 ConfigMap
			return { name, keys: Object.keys(asObject(value.data)) };
		case "secrets": {
			// 列表只给名称、类型和顶层键名,查嵌套键结构(如 credentials.json)时按名字点查
			const keys = [...new Set([...Object.keys(asObject(value.data)), ...Object.keys(asObject(value.stringData))])].sort();
			return { name, type: typeof value.type === "string" ? value.type : undefined, keys };
		}
		case "services":
			return {
				name,
				type: spec.type,
				ports: asArray(spec.ports)
					.map(asObject)
					.map((port) => `${String(port.port)}/${String(port.protocol ?? "TCP")}->${String(port.targetPort ?? port.port)}`),
			};
		case "ingresses": {
			// 同一服务可能同时挂在多个入口。只标记控制器是否报过地址，避免把实际地址交给模型探测。
			const ingressClassName = typeof spec.ingressClassName === "string" ? spec.ingressClassName.trim() : "";
			const hasLoadBalancerAddress = asArray(asObject(status.loadBalancer).ingress).some((entry) => {
				const { ip, hostname } = asObject(entry);
				return [ip, hostname].some((address) => typeof address === "string" && address.trim() !== "");
			});
			// 同一个域名下不同路径可能交给不同服务。逐条保留映射，不能把所有域名和后端分别拼成两个列表。
			const routes = asArray(spec.rules).flatMap((rule) => {
				const { host, http } = asObject(rule);
				// 通配或缺省 host 无法确定用户实际访问的域名。
				if (typeof host !== "string" || !NAME_PATTERN.test(host)) return [];
				return asArray(asObject(http).paths).flatMap((entry) => {
					const { path, pathType, backend } = asObject(entry);
					const service = asObject(asObject(backend).service);
					if (typeof service.name !== "string" || !service.name) return [];
					const port = asObject(service.port);
					const portName = typeof port.name === "string" ? port.name.trim() : "";
					return [
						{
							host,
							path: typeof path === "string" ? path : undefined,
							pathType: typeof pathType === "string" ? pathType : undefined,
							service: service.name,
							port: portName || (typeof port.number === "number" ? port.number : undefined),
						},
					];
				});
			});
			return { name, ingressClassName: ingressClassName || undefined, hasLoadBalancerAddress, routes };
		}
	}
}

/**
 * 校验并规范化 RollingUpdate IntOrString 参数值(与 ack.py parse_int_or_percent 口径一致)
 *
 * @param raw 原始数值或百分比字符串
 * @param label 字段名(用于报错)
 * @param maxPercent 可选百分比上限(如 maxUnavailable 为 100)
 * @returns 规范化后的非负整数或百分比字符串
 */
export function normalizeStrategyValue(raw: StrategyValue, label: string, maxPercent?: number): StrategyValue {
	if (typeof raw === "number") {
		if (!Number.isInteger(raw) || raw < 0) {
			throw new Error(`${label} 格式不合法(须为非负整数或百分比):${String(raw)}`);
		}
		return raw;
	}
	const text = typeof raw === "string" ? raw.trim() : "";
	if (!STRATEGY_VALUE_PATTERN.test(text)) {
		throw new Error(`${label} 格式不合法(须为非负整数或百分比):${String(raw)}`);
	}
	if (text.endsWith("%")) {
		const percent = Number.parseInt(text.slice(0, -1), 10);
		if (maxPercent !== undefined && percent > maxPercent) {
			throw new Error(`${label} 百分比不能超过 ${maxPercent}%:${text}`);
		}
		return `${percent}%`;
	}
	return Number.parseInt(text, 10);
}

/**
 * 判断 RollingUpdate 参数是否等效为 0(整数 0 或 "0%")
 *
 * @param value 规范化后的策略参数值
 * @returns 是否等效为 0
 */
export function isZeroStrategyValue(value: StrategyValue): boolean {
	return value === 0 || value === "0%";
}

/**
 * 从 Kubernetes Deployment spec.strategy 解析标准策略摘要
 *
 * 未显式配置时遵循 Kubernetes 默认值:type=RollingUpdate, maxSurge="25%", maxUnavailable="25%"。
 *
 * @param raw Deployment 的 spec.strategy 对象
 * @returns 规范化后的发布策略摘要
 */
export function parseDeploymentStrategy(raw: unknown): DeploymentStrategy {
	const strategy = asObject(raw);
	if (strategy.type === "Recreate") return { type: "Recreate" };
	const rollingUpdate = asObject(strategy.rollingUpdate);
	const parseField = (value: unknown, label: string, maxPercent?: number): StrategyValue => {
		if (value === undefined || value === null) return "25%";
		if (typeof value === "number" || typeof value === "string") {
			try {
				return normalizeStrategyValue(value, label, maxPercent);
			} catch {
				return "25%";
			}
		}
		return "25%";
	};
	return {
		type: "RollingUpdate",
		maxSurge: parseField(rollingUpdate.maxSurge, "maxSurge"),
		maxUnavailable: parseField(rollingUpdate.maxUnavailable, "maxUnavailable", 100),
	};
}

/** ack.py 列表输出是数组;兼容 kubectl 原生的 `{items: []}` */
function listItems(body: unknown): unknown[] {
	return Array.isArray(body) ? body : asArray(asObject(body).items);
}

/** 镜像去掉仓库地址,只留 `名字:tag` */
function shortImage(image: unknown): string {
	const text = String(image ?? "");
	return text.slice(text.lastIndexOf("/") + 1);
}

function asObject(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function asArray(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

/**
 * 对单个 Secret 做纵深防御脱敏:移除 last-applied 注解,保留顶层与嵌套 JSON 键名,所有叶子值只允许 <REDACTED>/<EMPTY>
 *
 * @param body ack.py 返回的 Secret 对象
 * @returns 脱敏后的 Secret 副本
 */
function sanitizeSecret(body: unknown): unknown {
	const value = asObject(body);
	const cleaned: Record<string, unknown> = { ...value };
	const metadata = { ...asObject(value.metadata) };
	const annotations = asObject(metadata.annotations);
	if ("kubectl.kubernetes.io/last-applied-configuration" in annotations) {
		const nextAnnotations = { ...annotations };
		delete nextAnnotations["kubectl.kubernetes.io/last-applied-configuration"];
		if (Object.keys(nextAnnotations).length > 0) metadata.annotations = nextAnnotations;
		else delete metadata.annotations;
	}
	if (Object.keys(metadata).length > 0) cleaned.metadata = metadata;
	for (const field of ["data", "stringData"] as const) {
		if (typeof value[field] === "object" && value[field] !== null && !Array.isArray(value[field])) {
			cleaned[field] = Object.fromEntries(
				Object.entries(value[field] as Record<string, unknown>).map(([k, v]) => [k, clampSecretLeaf(v)]),
			);
		}
	}
	return cleaned;
}

/** 将 Secret 结构中的所有叶子值收敛为 <REDACTED> 或 <EMPTY>,避免任何明文透出 */
function clampSecretLeaf(value: unknown, depth = 0): unknown {
	if (depth >= 6) return "<REDACTED>";
	if (Array.isArray(value)) return value.map((item) => clampSecretLeaf(item, depth + 1));
	if (typeof value === "object" && value !== null) {
		return Object.fromEntries(
			Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, clampSecretLeaf(v, depth + 1)]),
		);
	}
	if (value === "<EMPTY>" || value === null || value === undefined) return "<EMPTY>";
	if (typeof value === "string" && value.trim() === "") return "<EMPTY>";
	return "<REDACTED>";
}

/**
 * 按严格字段白名单重建 ack.py secret-check 响应，彻底阻断未知字段或明文经上游透出
 *
 * @param body ack.py 返回的原始 JSON
 * @param left 经主容器校验的左侧引用
 * @param right 经主容器校验的右侧引用(可选)
 * @returns 仅含受控元数据字段的校验结果
 */
function sanitizeSecretCheckResult(body: unknown, left: SecretRef, right?: SecretRef): SecretCheckResult {
	const root = asObject(body);
	const sanitized: SecretCheckResult = {
		left: sanitizeSecretSide(root.left, left),
	};
	if (right) {
		sanitized.right = sanitizeSecretSide(root.right, right);
		sanitized.comparison = sanitizeSecretComparison(root.comparison);
	}
	return sanitized;
}

/** 按白名单字段重建单侧 Secret 元数据 */
function sanitizeSecretSide(raw: unknown, ref: SecretRef): SecretSideSummary {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		throw new Error("ACK 密钥校验返回格式异常");
	}
	const item = raw as Record<string, unknown>;
	const status = item.status;
	if (
		typeof item.secretExists !== "boolean" ||
		typeof item.keyExists !== "boolean" ||
		typeof item.nonEmpty !== "boolean" ||
		typeof status !== "string" ||
		!SECRET_SIDE_STATUSES.has(status as SecretSideStatus)
	) {
		throw new Error("ACK 密钥校验返回格式异常");
	}
	const summary: SecretSideSummary = {
		namespace: ref.namespace,
		name: ref.name,
		key: ref.key,
		...(ref.jsonPath ? { jsonPath: [...ref.jsonPath] } : {}),
		secretExists: item.secretExists,
		keyExists: item.keyExists,
		...(ref.jsonPath && typeof item.pathExists === "boolean" ? { pathExists: item.pathExists } : {}),
		status: status as SecretSideStatus,
		nonEmpty: item.nonEmpty,
	};
	if (typeof item.byteLength === "number" && Number.isInteger(item.byteLength) && item.byteLength >= 0) {
		summary.byteLength = item.byteLength;
	}
	if (typeof item.isUtf8 === "boolean") summary.isUtf8 = item.isUtf8;
	if (typeof item.hasEdgeWhitespace === "boolean") summary.hasEdgeWhitespace = item.hasEdgeWhitespace;
	if (typeof item.hasNewline === "boolean") summary.hasNewline = item.hasNewline;
	return summary;
}

/** 按白名单字段重建双侧比对结果 */
function sanitizeSecretComparison(raw: unknown): SecretComparison {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		throw new Error("ACK 密钥校验返回格式异常");
	}
	const item = raw as Record<string, unknown>;
	if (
		typeof item.comparable !== "boolean" ||
		(item.equal !== null && typeof item.equal !== "boolean") ||
		(item.trimmedEqual !== null && typeof item.trimmedEqual !== "boolean")
	) {
		throw new Error("ACK 密钥校验返回格式异常");
	}
	const comparison: SecretComparison = {
		comparable: item.comparable,
		equal: item.equal,
		trimmedEqual: item.trimmedEqual,
	};
	if (typeof item.reason === "string" && SECRET_COMPARISON_REASONS.has(item.reason as SecretComparisonReason)) {
		comparison.reason = item.reason as SecretComparisonReason;
	}
	return comparison;
}

/**
 * 判断字符串值是否为不带非空默认值的纯环境变量/属性占位符
 *
 * 仅放行 `${VAR}`、`${VAR:}`、`${VAR:-}`、`$(VAR)` 及外层配对引号包裹形式；
 * 带非空默认值(`${VAR:secret}`)、前后拼接或裸 `$VAR` 一律视为敏感值继续打码。
 *
 * @param raw 原始字符串值
 * @returns 是否为安全可保留的纯占位符
 */
function isPureEnvPlaceholder(raw: string): boolean {
	const trimmed = raw.trim();
	if (trimmed.length < 4 || trimmed.length > 256) return false;
	const first = trimmed[0];
	const last = trimmed[trimmed.length - 1];
	const unwrapped = (first === '"' && last === '"') || (first === "'" && last === "'") ? trimmed.slice(1, -1) : trimmed;
	return PURE_ENV_PLACEHOLDER.test(unwrapped);
}

/**
 * 打码看起来像凭据的值
 *
 * 覆盖四种形态:
 * - 容器 env 的 `{name, value}`,name 像凭据时打码 value(纯环境变量占位符原样保留);
 * - 以键名为键的字符串值(如 ConfigMap data 的 env 形态,纯环境变量占位符原样保留);
 * - 挂成文件的配置文本(YAML、properties 等),逐处打码 `键: 值` / `键=值`(纯环境变量占位符原样保留);
 * - 字符串里嵌着的 JSON(如 `kubectl.kubernetes.io/last-applied-configuration` 注解里的完整清单),解析后递归打码。
 * 来自 Secret 的 env 只是引用(valueFrom),本身不含值,原样保留;已脱敏占位符 `<REDACTED>` / `<EMPTY>` 原样保留。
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
		if (item === "<REDACTED>" || item === "<EMPTY>") {
			masked[key] = item;
		} else if (key === "value" && typeof record.name === "string" && SENSITIVE_KEY.test(record.name)) {
			masked[key] = typeof item === "string" && isPureEnvPlaceholder(item) ? item : "***";
		} else if (typeof item === "string" && SENSITIVE_KEY.test(key)) {
			masked[key] = isPureEnvPlaceholder(item) ? item : "***";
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
	return text.replace(SENSITIVE_ASSIGNMENT, (match, prefix: string, value: string) =>
		isPureEnvPlaceholder(value) ? match : `${prefix}***`,
	);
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
					// ack.py 的错误信息已脱敏 AK;再经 maskText 兜底并只取末尾一段,避免凭据或长日志进入上下文
					const detail = maskText(`${stderr}\n${stdout}`.trim().slice(-800));
					const reason = error.killed ? `超过 ${Math.round(options.timeoutMs / 1000)} 秒,已中断` : "";
					reject(new Error(`ACK 查询失败:${[reason, detail || error.message].filter(Boolean).join(";")}`));
					return;
				}
				resolve(stdout);
			},
		);
	});
