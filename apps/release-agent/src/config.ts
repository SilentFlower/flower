/**
 * 配置与凭据
 *
 * 公司差异全部来自配置文件(ConfigMap 挂载,只读),代码里不出现具体仓库、成员或地址。
 * 配置文件每次处理前按 mtime 判断是否重读,改 ConfigMap 后无需重启(PRD R13)。
 * 凭据只从环境变量读,启动期缺失直接失败。
 */

import { readFileSync, statSync } from "node:fs";

/** 上线状态对应的标签键 */
export type LabelKey =
	| "pending_confirm"
	| "pending_approval"
	| "in_progress"
	| "done"
	| "failed"
	| "blocked"
	| "rejected";

/** 单个业务仓库的上线配置 */
export interface ProjectConfig {
	/** 仓库路径,如 `group/repo` */
	path: string;
	/** 上线目标分支 */
	targetBranch: string;
	/** test 分支名,用于"是否合入过 test"检查 */
	testBranch: string;
	/** 子流水线里可上线 job 的名称正则 */
	deployJobPattern: string;
}

/** 成员信息(键为 GitLab 用户 id) */
export interface MemberConfig {
	name: string;
	/** 钉钉 userId,用于群机器人精确 @ */
	dingtalkUserId: string;
}

/** 上线 agent 的完整配置 */
export interface ReleaseConfig {
	gitlab: {
		url: string;
		botUserId: number /** 机器人 GitLab 用户名,用于识别 MR 评论中的 @ 唤醒 */;
		botUsername?: string;
	};
	projects: ProjectConfig[];
	/** 可以批准、驳回的 GitLab 用户 id */
	approvers: number[];
	/** 除 MR 作者外,可以调整 job 和确认上线的 GitLab 用户 id(白名单);默认为空 */
	confirmers: number[];
	members: Record<string, MemberConfig>;
	/** 工单项目与上线成功后打的标签;未配置时不打标 */
	workorders: { project: string; deployedLabel: string } | undefined;
	/** spec 所在的私有仓库 */
	specRepo: { project: string; branch: string };
	/** 部署成功后的观察时长(分钟) */
	observeMinutes: number;
	/** 合批窗口(分钟):同一仓库最近一次批准后再等这么久才成批;0 表示不等待 */
	batchWindowMinutes: number;
	/** 功能开关;execute=false 为只读试运行 */
	features: { execute: boolean };
	/** 钉钉企业内部应用的卡片投放配置;未配置时待确认、待审批仍走群机器人消息 */
	dingtalkApp: { robotCode: string; cardTemplateId: string; openConversationId: string } | undefined;
	/** 生产 ACK 只读查询;未配置时不注册 release_ack_get */
	ack: AckConfig | undefined;
	/** 滚动发布卡 Pending 自动切换滚动策略与恢复的登记项;默认为空,不做任何处理 */
	rolloutRecovery: RolloutRecoveryConfig[];
	/** 运行状态网页根地址(MR 面板、确认/批准卡片与群通知附带对应 MR 值班台直达链接);未配置时不附带 */
	statusUrl?: string | undefined;
	labels: Record<LabelKey, string>;
}

/** 滚动发布卡 Pending 自动处理的登记项(PRD R18):只有正在等部署校验的 job 命中时才处理 */
export interface RolloutRecoveryConfig {
	/** 仓库路径 */
	project: string;
	/** deploy job 名,如 `deploy-submit-workflow` */
	job: string;
	namespace: string;
	deployment: string;
	/** 新 Pod Pending 超过这么多分钟才处理 */
	pendingMinutes: number;
}

/** 生产 ACK 只读查询配置:查询在主容器里经 Workbench 执行,agent 只能按白名单读 */
export interface AckConfig {
	/** aliyun-ops 的 ack.py 路径 */
	script: string;
	/** ACK 集群 id */
	cluster: string;
	/** 允许查询的命名空间 */
	namespaces: string[];
}

/** 标签默认名称 */
export const DEFAULT_LABELS: Record<LabelKey, string> = {
	pending_confirm: "🟡 上线-待确认",
	pending_approval: "🟠 上线-待审批",
	in_progress: "🔵 上线-进行中",
	done: "✅ 上线-已完成",
	failed: "❌ 上线-失败",
	blocked: "⛔ 上线-已拦截",
	rejected: "⚪ 上线-已驳回",
};

/** 标签底色:深色底配白字,与 emoji 同色系 */
export const LABEL_COLORS: Record<LabelKey, string> = {
	pending_confirm: "#8a6d00",
	pending_approval: "#9a4a00",
	in_progress: "#1f4e8c",
	done: "#1e6b3a",
	failed: "#8b1e1e",
	blocked: "#5c2a2a",
	rejected: "#4a4a4a",
};

/**
 * 校验并规范化配置
 *
 * @param raw JSON.parse 后的原始值
 * @returns 校验通过的配置
 * @throws 字段缺失或类型不符时抛错,错误信息指明字段路径
 */
export function parseConfig(raw: unknown): ReleaseConfig {
	const root = asRecord(raw, "配置");
	const gitlab = asRecord(root.gitlab, "gitlab");
	const projects = asArray(root.projects, "projects").map((item, index) => {
		const project = asRecord(item, `projects[${index}]`);
		const pattern =
			optionalString(project.deployJobPattern, `projects[${index}].deployJobPattern`) ?? "^(fc-)?deploy-submit-";
		// 提前编译一次,坏正则在加载期就暴露,而不是在上线途中才失败
		new RegExp(pattern);
		return {
			path: asString(project.path, `projects[${index}].path`),
			targetBranch: optionalString(project.targetBranch, `projects[${index}].targetBranch`) ?? "prod",
			testBranch: optionalString(project.testBranch, `projects[${index}].testBranch`) ?? "test",
			deployJobPattern: pattern,
		};
	});
	if (projects.length === 0) throw new Error("配置 projects 不能为空");
	const approvers = asArray(root.approvers, "approvers").map((value, index) => asInteger(value, `approvers[${index}]`));
	if (approvers.length === 0) throw new Error("配置 approvers 不能为空");
	const confirmers = asArray(root.confirmers ?? [], "confirmers").map((value, index) =>
		asInteger(value, `confirmers[${index}]`),
	);
	const members: Record<string, MemberConfig> = {};
	for (const [id, value] of Object.entries(asRecord(root.members ?? {}, "members"))) {
		const member = asRecord(value, `members.${id}`);
		members[id] = {
			name: asString(member.name, `members.${id}.name`),
			dingtalkUserId: asString(member.dingtalkUserId, `members.${id}.dingtalkUserId`),
		};
	}
	const workordersRaw = root.workorders === undefined ? undefined : asRecord(root.workorders, "workorders");
	const specRepo = asRecord(root.specRepo, "specRepo");
	const dingtalkAppRaw = root.dingtalkApp === undefined ? undefined : asRecord(root.dingtalkApp, "dingtalkApp");
	const ackRaw = root.ack === undefined ? undefined : asRecord(root.ack, "ack");
	const rolloutRecovery = asArray(root.rolloutRecovery ?? [], "rolloutRecovery").map((item, index) => {
		const entry = asRecord(item, `rolloutRecovery[${index}]`);
		const field = `rolloutRecovery[${index}]`;
		const pendingMinutes =
			entry.pendingMinutes === undefined ? 2 : asInteger(entry.pendingMinutes, `${field}.pendingMinutes`);
		if (pendingMinutes < 1) throw new Error(`配置 ${field}.pendingMinutes 必须是正整数`);
		return {
			project: asString(entry.project, `${field}.project`),
			job: asString(entry.job, `${field}.job`),
			namespace: asString(entry.namespace, `${field}.namespace`),
			deployment: asString(entry.deployment, `${field}.deployment`),
			pendingMinutes,
		};
	});
	const features = asRecord(root.features ?? {}, "features");
	const labels = { ...DEFAULT_LABELS };
	for (const [key, value] of Object.entries(asRecord(root.labels ?? {}, "labels"))) {
		if (!(key in DEFAULT_LABELS)) throw new Error(`配置 labels.${key} 不是已知状态`);
		labels[key as LabelKey] = asString(value, `labels.${key}`);
	}
	return {
		gitlab: {
			url: asString(gitlab.url, "gitlab.url").replace(/\/+$/, ""),
			botUserId: asInteger(gitlab.botUserId, "gitlab.botUserId"),
			...(gitlab.botUsername !== undefined ? { botUsername: asString(gitlab.botUsername, "gitlab.botUsername") } : {}),
		},
		projects,
		approvers,
		confirmers,
		members,
		workorders: workordersRaw
			? {
					project: asString(workordersRaw.project, "workorders.project"),
					deployedLabel: asString(workordersRaw.deployedLabel, "workorders.deployedLabel"),
				}
			: undefined,
		specRepo: {
			project: asString(specRepo.project, "specRepo.project"),
			branch: optionalString(specRepo.branch, "specRepo.branch") ?? "main",
		},
		observeMinutes: root.observeMinutes === undefined ? 10 : asInteger(root.observeMinutes, "observeMinutes"),
		batchWindowMinutes:
			root.batchWindowMinutes === undefined ? 3 : asNonNegative(root.batchWindowMinutes, "batchWindowMinutes"),
		features: { execute: features.execute === true },
		dingtalkApp: dingtalkAppRaw
			? {
					robotCode: asString(dingtalkAppRaw.robotCode, "dingtalkApp.robotCode"),
					cardTemplateId: asString(dingtalkAppRaw.cardTemplateId, "dingtalkApp.cardTemplateId"),
					openConversationId: asString(dingtalkAppRaw.openConversationId, "dingtalkApp.openConversationId"),
				}
			: undefined,
		ack: ackRaw
			? {
					script: asString(ackRaw.script, "ack.script"),
					cluster: asString(ackRaw.cluster, "ack.cluster"),
					namespaces: asArray(ackRaw.namespaces, "ack.namespaces").map((value, index) =>
						asString(value, `ack.namespaces[${index}]`),
					),
				}
			: undefined,
		rolloutRecovery,
		statusUrl: optionalString(root.statusUrl, "statusUrl")?.replace(/\/+$/, "") || undefined,
		labels,
	};
}

/**
 * 按 mtime 热重读的配置来源
 *
 * ConfigMap 更新通过符号链接切换实现,stat 跟随链接后 mtime 会变化。
 * 新内容校验失败时保留上一份有效配置并告警,避免改坏配置让服务停摆。
 */
export class ConfigStore {
	private cached: ReleaseConfig | undefined;
	private cachedMtime = -1;

	/**
	 * @param path 配置文件路径
	 */
	constructor(private readonly path: string) {}

	/**
	 * 读取当前配置
	 *
	 * @returns 最新的有效配置
	 * @throws 首次加载就失败时抛错(启动期 fail-fast)
	 */
	current(): ReleaseConfig {
		const mtime = statSync(this.path).mtimeMs;
		if (this.cached && mtime === this.cachedMtime) return this.cached;
		try {
			this.cached = parseConfig(JSON.parse(readFileSync(this.path, "utf8")));
			this.cachedMtime = mtime;
		} catch (error) {
			if (!this.cached) throw error;
			console.warn("[release-agent] 配置重读失败,继续使用上一份配置:", error instanceof Error ? error.message : error);
			this.cachedMtime = mtime;
		}
		return this.cached;
	}
}

/** 主容器需要的凭据与路径 */
export interface ServeSecrets {
	gitlabToken: string;
	webhookSecret: string;
	stateKey: string;
	/** 钉钉自定义机器人;只在没有配置钉钉应用时用来发群通知 */
	robot: { webhook: string; secret: string } | undefined;
	sandboxUrl: string;
	sandboxToken: string;
	configPath: string;
	/** 主容器私有目录:spec 仓库 clone、pi 会话等 */
	stateDir: string;
	/** 沙箱里的工作区根目录(两个容器挂同一个 PVC 时路径一致) */
	workspaceDir: string;
	port: number;
	/** 钉钉企业内部应用凭据;两项都配置才启用卡片和应用机器人群通知 */
	dingtalkApp: { clientId: string; clientSecret: string } | undefined;
}

/**
 * 读取主容器凭据
 *
 * @param env 进程环境
 * @returns 凭据与路径
 * @throws 必填项缺失时抛错
 */
export function readServeSecrets(env: NodeJS.ProcessEnv): ServeSecrets {
	return {
		gitlabToken: requireEnv(env, "GITLAB_BOT_TOKEN"),
		webhookSecret: requireEnv(env, "GITLAB_WEBHOOK_SECRET"),
		stateKey: requireEnv(env, "RELEASE_STATE_KEY"),
		robot:
			env.DINGTALK_ROBOT_WEBHOOK && env.DINGTALK_ROBOT_SECRET
				? { webhook: env.DINGTALK_ROBOT_WEBHOOK, secret: env.DINGTALK_ROBOT_SECRET }
				: undefined,
		sandboxUrl: env.SANDBOX_URL ?? "http://127.0.0.1:4820",
		sandboxToken: requireEnv(env, "SANDBOX_EXEC_TOKEN"),
		configPath: env.RELEASE_AGENT_CONFIG ?? "/etc/release-agent/release-agent.json",
		stateDir: env.RELEASE_AGENT_STATE_DIR ?? "/var/lib/release-agent",
		workspaceDir: env.SANDBOX_WORKSPACE ?? "/workspace",
		port: Number.parseInt(env.PORT ?? "3000", 10),
		dingtalkApp:
			env.DINGTALK_APP_CLIENT_ID && env.DINGTALK_APP_CLIENT_SECRET
				? { clientId: env.DINGTALK_APP_CLIENT_ID, clientSecret: env.DINGTALK_APP_CLIENT_SECRET }
				: undefined,
	};
}

/**
 * 读取必填环境变量
 *
 * @param env 进程环境
 * @param name 变量名
 * @returns 非空值
 */
export function requireEnv(env: NodeJS.ProcessEnv, name: string): string {
	const value = env[name];
	if (!value) throw new Error(`${name} 环境变量未配置`);
	return value;
}

function asRecord(value: unknown, field: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error(`配置 ${field} 必须是对象`);
	}
	return value as Record<string, unknown>;
}

function asArray(value: unknown, field: string): unknown[] {
	if (!Array.isArray(value)) throw new Error(`配置 ${field} 必须是数组`);
	return value;
}

function asString(value: unknown, field: string): string {
	if (typeof value !== "string" || value.trim() === "") throw new Error(`配置 ${field} 必须是非空字符串`);
	return value;
}

function optionalString(value: unknown, field: string): string | undefined {
	return value === undefined ? undefined : asString(value, field);
}

function asInteger(value: unknown, field: string): number {
	if (typeof value !== "number" || !Number.isInteger(value)) throw new Error(`配置 ${field} 必须是整数`);
	return value;
}

function asNonNegative(value: unknown, field: string): number {
	const number = asInteger(value, field);
	if (number < 0) throw new Error(`配置 ${field} 不能为负数`);
	return number;
}
