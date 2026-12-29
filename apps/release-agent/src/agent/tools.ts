/**
 * agent 可调用的 release_* 工具
 *
 * 工具只是薄包装,真正的守卫在编排层的处理函数里(合并必须有真实批准且 SHA 一致、
 * 只在最新流水线点已批准的 job 等)。每个阶段只注册该阶段需要的工具。
 * 守卫拒绝时抛错,pi 会把错误作为工具结果交给模型。
 * 工具直接声明为 pi-agent-core 的 AgentTool:共享运行时(@flower-ai/agent-runtime)的原生授权只接受这种形态。
 */

import type { AgentTool } from "@earendil-works/pi-agent-core";
import * as Type from "typebox";
import { ACK_RESOURCES, type SecretCheckQuery } from "../ack.js";
import type { CheckItem, DepMilestone } from "../panel.js";
import type { Stage } from "../specs.js";

/** agent 上报或登记的单条跨仓前置依赖入参 */
export interface DepInput {
	project: string;
	iid: number;
	until?: DepMilestone | undefined;
	reason: string;
}

/** 分析阶段的上报内容 */
export interface AnalysisReport {
	summary: string;
	jobs: Array<{ name: string; recommended: boolean; reason: string }>;
	/** 可选:明确判定本次改动只需合并到目标分支、无需触发任何服务发布 job(如纯 SQL/文档/脚本) */
	mergeOnly?: boolean | undefined;
	checks: CheckItem[];
	risks: string[];
	postActions: string[];
	/** 可选:本 MR 依赖先上线的其它受管仓库 prod MR 列表 */
	dependsOn?: DepInput[] | undefined;
}

/** 观察阶段的上报内容 */
export interface ResultReport {
	ok: boolean;
	summary: string;
	diagnosis?: string | undefined;
}

/** 各工具对应的处理函数;未提供的工具不注册 */
export interface StageHandlers {
	reportAnalysis?(report: AnalysisReport): Promise<string>;
	merge?(): Promise<string>;
	/** 调整尚未点击的已批准 job 点击顺序(严禁增减 job,已点过的 job 不可移动) */
	reorderJobs?(jobs: string[], reason: string): Promise<string>;
	playJobs?(): Promise<string>;
	defer?(minutes: number, reason: string, recovery?: string): Promise<string>;
	/** 推迟到指定时间 */
	deferUntil?(input: { at: string; reason: string; recovery?: string | undefined }): Promise<string>;
	/** 登记等待条件,满足后自动继续 */
	waitUntil?(input: {
		command: string;
		intervalMinutes: number;
		timeoutMinutes: number;
		reason: string;
		recovery?: string | undefined;
	}): Promise<string>;
	/** 登记跨仓前置 MR 等待,上游达标后事件驱动自动唤醒 */
	waitMr?(input: { deps: DepInput[]; reason: string; recovery?: string | undefined }): Promise<string>;
	/** 新增、调整或清空跨仓前置依赖列表 */
	setDeps?(input: { deps: DepInput[]; reason: string }): Promise<string>;
	block?(reason: string): Promise<string>;
	fail?(reason: string): Promise<string>;
	reportResult?(report: ResultReport): Promise<string>;
	/** 只读按需检索活跃 spec(全阶段与人类对话可用) */
	findSpec?(query: {
		query?: string | undefined;
		stage?: Stage | undefined;
		project?: string | undefined;
		jobs?: string[] | undefined;
		paths?: string[] | undefined;
		limit?: number | undefined;
	}): Promise<string>;
	/** 只读按路径与可选行号区间读取 spec 原文(全阶段与人类对话可用) */
	readSpec?(input: { path: string; startLine?: number | undefined; endLine?: number | undefined }): Promise<string>;
	/** 只读执行确定性 spec 健康体检(retro 与审批人对话可用) */
	lintSpecs?(input?: { path?: string | undefined }): Promise<string>;
	updateSpec?(input: { path: string; content: string; reason: string }): Promise<string>;
	/** 审批人专属:将过时/被替代的活跃 spec 无损归档至 specs/archive/ */
	archiveSpec?(input: { path: string; reason: string }): Promise<string>;
	/** 生产 ACK 只读查询;配置了 ack 时各阶段都注册 */
	ackGet?(query: { namespace: string; resource: string; name?: string | undefined }): Promise<string>;
	/** 生产 Secret 零明文一致性/隔离性与格式校验;配置了 ack 时各阶段都注册 */
	ackSecretCheck?(query: SecretCheckQuery): Promise<string>;
	/** 审批人豁免非硬规则拦截并放行到待确认/待审批;硬规则由编排层代码守卫拒绝 */
	clearBlock?(reason: string): Promise<string>;
	/** 向当前人类对话的原渠道(GitLab MR 评论或钉钉群)回复 */
	reply?(message: string): Promise<string>;
	/** 触发一次完整的重新分析与检查 */
	recheck?(reason: string): Promise<string>;
	/** 审批人提前结束推迟/等待状态,恢复该单继续走上线流程 */
	resume?(reason: string): Promise<string>;
	/** 作者/白名单/审批人触发已合并失败单重试部署(沿原已批准 job 集合,不改选 job) */
	retryDeploy?(reason: string): Promise<string>;
	/** 审批人将已合并失败单标记为人工处理完成并移出值班台待处理 */
	resolveFailed?(reason: string): Promise<string>;
}

/**
 * 声明一个工具
 *
 * 按参数 schema 推导 execute 的参数类型;放进同一数组时擦除泛型(运行时按 schema 校验参数后才调用 execute)。
 * 沙箱里的 pi 内置工具(createBashTool 等)也经它放进工具列表。
 *
 * @param definition 工具定义
 * @returns 工具
 */
export function tool<TParameters extends object>(definition: AgentTool<TParameters>): AgentTool {
	return definition as unknown as AgentTool;
}

const checkSchema = Type.Object({
	level: Type.Union([Type.Literal("ok"), Type.Literal("warn"), Type.Literal("block")]),
	text: Type.String({
		description:
			"一句话检查结论（结论前置，建议 20~60 字）：直接写查到了什么、缺什么或需确认什么；不要以 spec 路径、文件路径、代码行号或完整环境变量名开头，也不要堆反引号，详细排查留在会话回复里。",
	}),
});

/** 单条跨仓前置依赖参数结构(供分析上报、等待前置单和对话调整共用) */
const depInputSchema = Type.Object({
	project: Type.String({
		description: "受管上游仓库路径或唯一短仓名(如 digital-ai-projects/acme-ai-sprite 或 acme-ai-sprite)",
	}),
	iid: Type.Number({ description: "上游 prod MR 编号(正整数)" }),
	until: Type.Optional(
		Type.Union([Type.Literal("deployed"), Type.Literal("done")], {
			description: "放行节点:默认 deployed(上游部署校验全过进入 observing/done 即放行);高风险联动才填 done(须观察完成)",
		}),
	),
	reason: Type.String({ description: "一句话说明为什么要等这张上游 MR 先上线(建议 40 字以内)" }),
});

/** 三种等待方式共用同一结论口径：展示在值班台单行卡片、面板结果行和通知首行，必须结论前置且精炼。 */
const waitReason = Type.String({
	description:
		"一句话核心推迟原因（结论前置，建议 20~60 字）：直接写卡在哪个可闭环的生产依赖缺失、强制规则或经核验的审批人要求（如「缺 Chat ASR 生产配置，且平台 !1112 尚未部署」）。不要以 MR 号、提交 SHA、流水线号、已通过的检查项、spec 路径或「不以人工验收为由」开头；已批准的普通验收建议，以及复用现网已启用配置但只读沙箱本就无法直验的外部接口授权、动态域名连通或已有 OSS 桶子前缀策略，均不构成推迟理由。",
});

/** 推迟/等待的可选恢复条件或需处理事项：给需要介入的人看，与简短结论分离。 */
const waitRecovery = Type.Optional(
	Type.String({
		description:
			"可选，1~2 句具体的恢复条件或需处理动作（如要改的配置项与数值、等待部署的目标服务，建议 80 字以内）。只写待办与放行条件，不要重复已通过项或写排查过程，详细证据留在会话回复里。",
	}),
);

/** 单侧 Kubernetes Secret 键引用参数结构(仅接受集群内资源引用,禁止传入明文) */
const secretRefSchema = Type.Object({
	namespace: Type.String({ description: "Secret 所在命名空间(须在配置白名单内)" }),
	name: Type.String({ description: "Secret 资源名" }),
	key: Type.String({ description: "Secret 顶层键名(不支持 .dockerconfigjson、tls.*、release 等不透明键)" }),
	jsonPath: Type.Optional(
		Type.Array(Type.String(), {
			description: "可选:当该键值为 JSON 对象(如 credentials.json)时,按逐级键名数组定位目标字段(1~6 级)",
		}),
	),
});

/**
 * 按处理函数创建工具
 *
 * @param handlers 当前阶段的处理函数
 * @returns 工具定义
 */
export function createReleaseTools(handlers: StageHandlers): AgentTool[] {
	const tools: AgentTool[] = [];
	const text = (value: string) => ({ content: [{ type: "text" as const, text: value }], details: undefined });

	const {
		reportAnalysis,
		merge,
		reorderJobs,
		playJobs,
		defer,
		deferUntil,
		waitUntil,
		waitMr,
		setDeps,
		block,
		fail,
		reportResult,
		findSpec,
		readSpec,
		lintSpecs,
		updateSpec,
		archiveSpec,
		ackGet,
		ackSecretCheck,
		clearBlock,
		reply,
		recheck,
		resume,
		retryDeploy,
		resolveFailed,
	} = handlers;

	if (ackGet) {
		tools.push(
			tool({
				name: "release_ack_get",
				label: "查询生产 ACK",
				description: [
					"只读查询生产 ACK 集群里的资源,返回 JSON(含 status;看起来像密码、令牌的值已打码)。",
					"沙箱访问不到生产 APIServer,也没有 Workbench,不要在 bash 里用 ack.py,查 ACK 一律用本工具。",
					`resource 可选 ${ACK_RESOURCES.join("、")}。namespace 只能是配置允许的命名空间。`,
					"核对生产域名时查 ingresses，按目标 Service 和请求路径匹配 routes。点查和列表均给出路由、可选的 ingressClassName 和是否报告负载均衡地址的标记 hasLoadBalancerAddress。",
					"核对生产 Secret 键或工作流账号凭据绑定时可查 secrets：列表返回名称、类型和顶层键名；带 name 点查返回脱敏后的键结构(普通键为 <REDACTED>/<EMPTY>，JSON 对象键如 credentials.json 保留嵌套键名、叶子值均为 <REDACTED>/<EMPTY>)，严禁在回复或日志中输出任何疑似凭据内容。",
					"其它资源省略 name 时列出摘要(Pod 给阶段、就绪、重启、镜像和未就绪原因，Deployment 给副本与条件，ConfigMap 只给键名)，带 name 才给完整资源。",
					"查询在服务端依次执行,不要并发发起多个查询。",
				].join("\n"),
				parameters: Type.Object({
					namespace: Type.String(),
					resource: Type.String(),
					name: Type.Optional(Type.String()),
				}),
				async execute(_id, params) {
					return text(await ackGet(params));
				},
			}),
		);
	}
	if (ackSecretCheck) {
		tools.push(
			tool({
				name: "release_secret_check",
				label: "零明文校验生产 Secret",
				description: [
					"只读、零明文校验生产 ACK 集群内 Kubernetes Secret 键的格式元数据与双侧一致性/隔离性。",
					"适用场景:核对两个服务共享密钥是否逐字节一致(含跨允许命名空间)、核对新旧调用方是否使用独立凭据(equal=false)、排查 Secret 键是否存在首尾空白或末尾换行符污染(hasEdgeWhitespace/hasNewline/trimmedEqual)。",
					"只接受集群内 Secret 引用(left 必填,right 可选),绝不接受明文字面量,也绝不返回任何明文或哈希。",
					"省略 right 时仅检查 left 的存在性、非空性、字节长度、首尾空白与换行;传入 right 时同时返回 comparison(任一侧缺失或为空时 comparable=false、equal=null,避免空值误判为已隔离)。",
					"与 release_ack_get 共用串行通道,不要并发发起多个查询。",
				].join("\n"),
				parameters: Type.Object({
					left: secretRefSchema,
					right: Type.Optional(secretRefSchema),
				}),
				async execute(_id, params) {
					return text(await ackSecretCheck(params));
				},
			}),
		);
	}
	if (reportAnalysis) {
		tools.push(
			tool({
				name: "release_report_analysis",
				label: "上报上线分析",
				description: [
					"上报本 MR 的上线分析,写入 MR 面板与钉钉确认/审批卡片。分析阶段必须且只能调用一次,作为本阶段的结论。",
					"jobs 必须覆盖提示里给出的全部可选 job,recommended 表示是否建议本次发布,reason 写一句简短依据。",
					"若本次改动确实无需部署任何服务、只需合并到目标分支(如纯 SQL 维护脚本、文档、离线脚本),所有 job 均设 recommended=false 并显式传 mergeOnly=true;反之需要部署任意服务时不要传 mergeOnly=true。",
					"checks 只写你根据 spec 和代码判断出的检查项;level=block 会拦截 MR,只用于系统提示里拦截标准所列的严重问题,其余写 warn。",
					"risks 写上线风险，postActions 写发布后需要提单人做的事，没有就传空数组。普通人工验收和测试覆盖建议写入这两项，和必须先满足的生产依赖分开。",
					"所有上报字段面向提单人与审批人快速决策：务必结论前置、用短句人话写清重点，不要重复 MR 号、SHA、已在 jobs 列出的完整 job 名，也不要堆反引号、spec 路径或代码行号；完整排查过程与行号证据留在会话正文。",
				].join("\n"),
				parameters: Type.Object({
					summary: Type.String({
						description:
							"一句话总体结论（结论前置，建议 30~70 字）：写清改了什么、能否直接上线或核心前置；不要重复 MR 号、SHA、diff 命令或完整 job 名，不要用反引号。",
					}),
					jobs: Type.Array(
						Type.Object({
							name: Type.String(),
							recommended: Type.Boolean(),
							reason: Type.String({ description: "一句简短依据（建议 30 字以内）" }),
						}),
						{
							description:
								"按实际发布顺序排列：服务会按 recommended=true 项在数组中的先后顺序逐个点击 job（前一个 verify 通过才点下一个）。存在跨组件依赖顺序时（如先网关、再后端、最后前端），必须把先发布的放前面，不要照抄「可选 job」的字典序。",
						},
					),
					mergeOnly: Type.Optional(
						Type.Boolean({
							description:
								"可选:仅当本次改动明确无需触发任何服务发布 job、只需合并到目标分支(如纯 SQL 脚本、文档、注释或离线工具)时传 true(此时所有 job 的 recommended 必须为 false)。",
						}),
					),
					checks: Type.Array(checkSchema),
					risks: Type.Array(
						Type.String({ description: "一句核心风险与影响（结论前置，建议 50 字以内，不以文件名或行号开头）" }),
					),
					postActions: Type.Array(Type.String({ description: "一句发布后需谁验证或观察什么（建议 60 字以内）" })),
					dependsOn: Type.Optional(
						Type.Array(depInputSchema, {
							description:
								"可选:本 MR 强依赖先上线的其它受管仓库 prod MR 列表(仅填已知事实中真实存在的上游 MR;上游尚未提 prod MR 时不填此字段,改写进 checks/risks)。",
						}),
					),
				}),
				async execute(_id, params) {
					return text(await reportAnalysis(params));
				},
			}),
		);
	}
	if (merge) {
		tools.push(
			tool({
				name: "release_merge",
				label: "合并 MR",
				description:
					"用审批时记录的 SHA 合并本 MR。服务会再次校验批准记录和源分支 HEAD,不一致时拒绝合并并退回待确认。确认没有需要推迟或拦截的情况后调用。",
				parameters: Type.Object({}),
				async execute() {
					return text(await merge());
				},
			}),
		);
	}
	if (reorderJobs) {
		tools.push(
			tool({
				name: "release_reorder_jobs",
				label: "调整发布顺序",
				description:
					"在不增减任何已批准 job、也不改动已点击 job 的前提下，调整尚未点击的已批准 job 执行顺序。用于修正签批时顺序不符合组件依赖（如后端排在网关前、前端排在后端前）实现自愈；调用后可在同一轮直接调用 release_play_jobs。",
				parameters: Type.Object({
					jobs: Type.Array(Type.String(), {
						description:
							"完整的已批准 job 列表，按目标点击顺序排列；必须与当前已批准 job 集合完全一致、不能增减或重复，且已点击过的 job 必须保持在最前原位置。",
					}),
					reason: Type.String({
						description: "一句简短说明调整原因（如「先发新版网关提供鉴权保护再发后端」）",
					}),
				}),
				async execute(_id, params) {
					return text(await reorderJobs(params.jobs, params.reason));
				},
			}),
		);
	}
	if (playJobs) {
		tools.push(
			tool({
				name: "release_play_jobs",
				label: "点击上线 job",
				description:
					"开始上线:在包含本次合并的最新 prod 流水线里点击第一个已批准的 deploy job。job 列表由审批锁定,不能增减;后续 job 由服务在前一个部署校验通过后依次点击,任一失败即停止,所以本阶段只需调用一次。流水线尚未打包完成时会返回错误,此时调用 release_defer 稍后重试。",
				parameters: Type.Object({}),
				async execute() {
					return text(await playJobs());
				},
			}),
		);
	}
	if (defer) {
		tools.push(
			tool({
				name: "release_defer",
				label: "推迟上线",
				description: "有具体上线前置条件未满足或审批人明确要求等待时调用，服务会在指定分钟后重查。",
				parameters: Type.Object({
					minutes: Type.Number({ description: "推迟分钟数,1 到 240" }),
					reason: waitReason,
					recovery: waitRecovery,
				}),
				async execute(_id, params) {
					return text(await defer(params.minutes, params.reason, params.recovery));
				},
			}),
		);
	}
	if (deferUntil) {
		tools.push(
			tool({
				name: "release_defer_until",
				label: "推迟到指定时间",
				description:
					"要等到某个时间点再执行时调用(如「今晚 20:00 后再上」),服务到点后重新执行当前步骤。at 用带时区的 ISO 8601,如 2026-12-11T20:00:00+08:00;必须晚于现在,最多 72 小时以后。",
				parameters: Type.Object({ at: Type.String(), reason: waitReason, recovery: waitRecovery }),
				async execute(_id, params) {
					return text(await deferUntil(params));
				},
			}),
		);
	}
	if (waitUntil) {
		tools.push(
			tool({
				name: "release_wait_until",
				label: "等待条件满足",
				description: [
					"要等某个条件满足再执行时调用(如长任务跑完、依赖服务先上线)。服务每隔 intervalMinutes 分钟在沙箱里用 bash 执行 command(不消耗模型),",
					"退出码 0 表示条件已满足,自动重新执行当前步骤;超过 timeoutMinutes 仍不满足则上线失败并通知审批人。",
					"command 必须是只读检查,工作目录是沙箱工作区根目录,路径写绝对路径;凭据用环境变量引用(如 $GITLAB_READ_TOKEN),不要写字面值,命令会记在 MR 面板里。",
					"intervalMinutes 取 1 到 60,timeoutMinutes 最多 1440。单次执行超过 120 秒按未满足处理。",
				].join("\n"),
				parameters: Type.Object({
					command: Type.String(),
					intervalMinutes: Type.Number(),
					timeoutMinutes: Type.Number(),
					reason: waitReason,
					recovery: waitRecovery,
				}),
				async execute(_id, params) {
					return text(await waitUntil(params));
				},
			}),
		);
	}
	if (waitMr) {
		tools.push(
			tool({
				name: "release_wait_mr",
				label: "等待前置单",
				description: [
					"依赖其它受管仓库的一张或多张 prod MR 先上线时调用(优先于 release_wait_until 轮询 ACK)。",
					"服务会校验目标仓库受管、MR 存在且不成环,挂起当前单(合并前不合入 prod、不阻塞同仓其它无关单),并在上游达到目标节点(默认 deployed 即部署校验通过进入 observing/done)后事件驱动秒级唤醒。",
					"若上游进入 failed/blocked/rejected 或关闭,服务保持当前单暂停并立刻通知审批人与提单人。",
				].join("\n"),
				parameters: Type.Object({
					deps: Type.Array(depInputSchema, { minItems: 1, description: "至少一项受管仓库前置 MR" }),
					reason: waitReason,
					recovery: waitRecovery,
				}),
				async execute(_id, params) {
					return text(await waitMr(params));
				},
			}),
		);
	}
	if (setDeps) {
		tools.push(
			tool({
				name: "release_set_deps",
				label: "设置前置依赖",
				description: [
					"新增、替换或清空当前未合并 MR 的跨仓前置依赖列表(传空数组表示清空全部前置依赖)。",
					"服务会校验角色权限、目标仓库受管、MR 存在且不成环;待审批状态下改动会退回待确认重新确认。",
				].join("\n"),
				parameters: Type.Object({
					deps: Type.Array(depInputSchema, { description: "完整的新前置依赖列表;传空数组表示清空" }),
					reason: Type.String({ description: "一句简短说明变更前置依赖的原因" }),
				}),
				async execute(_id, params) {
					return text(await setDeps(params));
				},
			}),
		);
	}
	if (block) {
		tools.push(
			tool({
				name: "release_block",
				label: "拦截上线",
				description: "发现严重问题(见系统提示的拦截标准)时调用,MR 会被标为已拦截并通知提单人修复;非严重问题不要调用。",
				parameters: Type.Object({
					reason: Type.String({
						description: "一句话拦截原因（结论前置，建议 60 字以内，只写严重问题和修复方向；详细证据留在会话回复里）",
					}),
				}),
				async execute(_id, params) {
					return text(await block(params.reason));
				},
			}),
		);
	}
	if (fail) {
		tools.push(
			tool({
				name: "release_fail",
				label: "终止上线",
				description:
					"已合并但无法继续上线，或审批人明确要求终止自动跟进时调用，将上线单(或整批)标为已终止并释放同仓队列，reason 写清原因。",
				parameters: Type.Object({
					reason: Type.String({
						description: "一句话失败原因（结论前置，建议 80 字以内，写明失败环节和核心报错；详细排查留在会话回复里）",
					}),
				}),
				async execute(_id, params) {
					return text(await fail(params.reason));
				},
			}),
		);
	}
	if (reportResult) {
		tools.push(
			tool({
				name: "release_report_result",
				label: "上报上线结果",
				description:
					"观察结束后上报结论,本阶段必须且只能调用一次。ok=true 表示服务可用且正常;ok=false 只用于拿到了服务异常的证据,diagnosis 写清失败环节、证据和建议。查询失败、证据不全不算失败,写进 summary。",
				parameters: Type.Object({
					ok: Type.Boolean(),
					summary: Type.String({
						description: "一两句话的上线结论（结论前置，建议 80 字以内；未核实项或提醒简短附在句尾，详细指标留在会话回复里）",
					}),
					diagnosis: Type.Optional(Type.String()),
				}),
				async execute(_id, params) {
					return text(await reportResult(params));
				},
			}),
		);
	}
	if (findSpec) {
		tools.push(
			tool({
				name: "release_find_spec",
				label: "检索上线经验",
				description: [
					"按关键词、阶段、仓库、job 或改动路径主动检索私有 spec 仓库中的活跃经验文档(自动跳过 specs/archive/)。",
					"当排查中遇到日志错误特征、异常现象或 specs/index.md 中提到的主题未在首轮提示里展开时,先调用本工具定位候选文档及命中章节行号,再用 release_read_spec 按需读取。",
				].join("\n"),
				parameters: Type.Object({
					query: Type.Optional(Type.String({ description: "检索关键词或错误/现象描述" })),
					stage: Type.Optional(
						Type.Union(
							[
								Type.Literal("analyze"),
								Type.Literal("pre-merge"),
								Type.Literal("pre-deploy"),
								Type.Literal("observe"),
								Type.Literal("retro"),
							],
							{ description: "可选:按运行阶段筛选" },
						),
					),
					project: Type.Optional(
						Type.String({ description: "可选:按仓库全路径筛选(如 digital-ai-projects/acme-ai-platform)" }),
					),
					jobs: Type.Optional(Type.Array(Type.String(), { description: "可选:按相关 job 名筛选" })),
					paths: Type.Optional(Type.Array(Type.String(), { description: "可选:按改动文件路径匹配 paths/applies_to" })),
					limit: Type.Optional(Type.Number({ description: "可选:最多返回条数(1~20,默认 5)" })),
				}),
				async execute(_id, params) {
					return text(await findSpec(params));
				},
			}),
		);
	}
	if (readSpec) {
		tools.push(
			tool({
				name: "release_read_spec",
				label: "读取上线经验",
				description: [
					"只读读取私有 spec 仓库中的单篇 Markdown 文档(返回 1-based 行号与当前内容版本 rev)。",
					"path 必须是 specs/ 下的 .md(可按需只读查阅 specs/archive/ 下的历史归档)。单次最多返回 200 行/8000 字,可用 startLine/endLine 分页续读。",
					"覆盖或归档已有 spec 前必须先经本工具完整读取同一版本的全部行(1~totalLines)。",
				].join("\n"),
				parameters: Type.Object({
					path: Type.String({ description: "相对仓库路径,如 specs/platform/workflow-pending.md 或 specs/index.md" }),
					startLine: Type.Optional(Type.Number({ description: "可选:起始 1-based 行号(默认 1)" })),
					endLine: Type.Optional(Type.Number({ description: "可选:结束 1-based 行号(默认从 startLine 起最多 200 行)" })),
				}),
				async execute(_id, params) {
					return text(await readSpec(params));
				},
			}),
		);
	}
	if (lintSpecs) {
		tools.push(
			tool({
				name: "release_lint_specs",
				label: "体检上线经验",
				description: [
					"对私有 spec 仓库中的活跃文档执行确定性健康体检(自动跳过 specs/archive/)。",
					"检查项包括:单文件体积预算(提醒 200 行/10 KB,红线 400 行/20 KB)、相对链接断链、缺失 title 或非法 stages、静态 ASCII 目录树、硬编码源码行号、未知受管项目、重复标题与未入 specs/index.md 的条目。",
				].join("\n"),
				parameters: Type.Object({
					path: Type.Optional(Type.String({ description: "可选:只查看指定 spec 文件的体检结果,省略则扫描全仓" })),
				}),
				async execute(_id, params) {
					return text(await lintSpecs(params));
				},
			}),
		);
	}
	if (updateSpec) {
		tools.push(
			tool({
				name: "release_update_spec",
				label: "更新上线经验",
				description: [
					"新增或原地覆盖一条活跃 spec,经写前门禁与并发版本校验后提交到私有 spec 仓库并通知审批人。",
					"path 必须是 specs/ 下的活跃 .md(禁止直写 specs/archive/,归档请用 release_archive_spec);覆盖已有文件前须先经 release_read_spec 读取原文。",
					"除 specs/index.md 外,content 开头必须有 front matter(兼容 Trellis 1.0 扩展字段):",
					"---",
					"title: 一句话标题",
					"kind: sop              # 可选: sop / spec / guide",
					"stages: [analyze, pre-merge, pre-deploy, observe, retro]",
					"projects: [group/repo]",
					"jobs: [deploy-submit-xxx]",
					"paths: [some/dir/**]   # 也兼容 applies_to",
					"triggers: [高权触发词] # 可选: 命中即高置信度召回",
					"keywords: [关键词]     # 也兼容 tags",
					"---",
					"遵循原地覆盖禁尾部追加原则:单文件目标 ≤200 行/10 KB,超过 400 行/20 KB 红线、存在相对断链或非法 front matter 会被硬门禁拒绝;不要写静态 ASCII 目录树或源码行号。",
				].join("\n"),
				parameters: Type.Object({ path: Type.String(), content: Type.String(), reason: Type.String() }),
				async execute(_id, params) {
					return text(await updateSpec(params));
				},
			}),
		);
	}
	if (archiveSpec) {
		tools.push(
			tool({
				name: "release_archive_spec",
				label: "归档过期经验",
				description: [
					"审批人专属:将已失效、已下线或被代码守卫/其它活 spec 等价替代的活跃 spec 无损归档至 specs/archive/(git mv 保留完整历史,自动退出日常路由与体检)。",
					"归档前须先经 release_read_spec 完整读取原文以核实内容与可替代性;禁止归档 specs/index.md;必须在 reason 中写清失效或可替代依据(如已被哪项代码守卫或哪篇 spec 承接)。归档后若提示 specs/index.md 存在遗留链接,请顺手调用 release_update_spec 清理索引。",
				].join("\n"),
				parameters: Type.Object({
					path: Type.String({ description: "待归档的活跃 spec 路径,如 specs/platform/old-rule.md" }),
					reason: Type.String({ description: "归档原因与可替代依据(已下线 / 哪项代码守卫或哪篇 spec 已等价覆盖)" }),
				}),
				async execute(_id, params) {
					return text(await archiveSpec(params));
				},
			}),
		);
	}
	if (clearBlock) {
		tools.push(
			tool({
				name: "release_clear_block",
				label: "豁免非硬拦截",
				description: [
					"审批人专属:豁免当前 MR 的非硬规则拦截项,把拦截项降级为告警并把同提交豁免记录写入签名面板(供后续分析/合并前/部署前阶段遵守,避免以同一非硬风险反复拦截),同时把状态放行到待确认(或已同 SHA 确认时放行到待审批)。",
					"服务会先在代码层复核全部硬规则(MR 处于打开状态、非草稿、HEAD SHA 未变化、未混入 test 分支提交、无合并冲突),任一硬规则不满足会拒绝豁免。",
					"本工具只放行到确认/审批环节,不会直接批准、合并或点 job。",
				].join("\n"),
				parameters: Type.Object({ reason: Type.String({ description: "审批人豁免理由与核实依据" }) }),
				async execute(_id, params) {
					return text(await clearBlock(params.reason));
				},
			}),
		);
	}
	if (recheck) {
		tools.push(
			tool({
				name: "release_recheck",
				label: "重新分析检查",
				description:
					"安排一次完整的重新分析与上线前检查(异步更新面板)。适用于外部条件已变更、新提交未触发分析或审批人要求按最新上下文重跑检查。",
				parameters: Type.Object({ reason: Type.String({ description: "重新检查的原因" }) }),
				async execute(_id, params) {
					return text(await recheck(params.reason));
				},
			}),
		);
	}
	if (resume) {
		tools.push(
			tool({
				name: "release_resume",
				label: "恢复推迟上线",
				description:
					"审批人专属:提前结束已批准 MR(或同批)的推迟/等待状态,立即恢复上线流程;reason 会签名写入状态并透传给下一轮 pre-merge/pre-deploy,使后续复查遵守审批人本次放行或豁免指令。",
				parameters: Type.Object({
					reason: Type.String({ description: "提前恢复的原因及审批人明确放行/豁免的非硬前置项（供下一轮复查遵守）" }),
				}),
				async execute(_id, params) {
					return text(await resume(params.reason));
				},
			}),
		);
	}
	if (retryDeploy) {
		tools.push(
			tool({
				name: "release_retry_deploy",
				label: "重试失败上线",
				description:
					"作者、白名单成员或审批人可用:对已合并且处于 failed 状态的上线单(及同批失败成员),严格沿用原已批准 job 集合与防重点击守卫重试部署;若最新流水线存在失败的打包 job,进入部署后会自动先重试一次打包。",
				parameters: Type.Object({
					reason: Type.String({ description: "重试上线的原因或已修复的前提" }),
				}),
				async execute(_id, params) {
					return text(await retryDeploy(params.reason));
				},
			}),
		);
	}
	if (resolveFailed) {
		tools.push(
			tool({
				name: "release_resolve_failed",
				label: "标记已人工处理",
				description:
					"审批人专属:将已合并且处于 failed 状态的上线单(及同批失败成员)标记为已人工处理完成(转 done、摘除 failed 标签并移出值班台待处理,照常给关联工单打标与唤醒跨仓下游单)。仅当审批人明确确认已人工部署完成或已随后续单上线时调用。",
				parameters: Type.Object({
					reason: Type.String({ description: "人工处理完成或随后续单上线的说明" }),
				}),
				async execute(_id, params) {
					return text(await resolveFailed(params.reason));
				},
			}),
		);
	}
	if (reply) {
		tools.push(
			tool({
				name: "release_reply",
				label: "回复对话消息",
				description:
					"向触发本次人类对话的原渠道(GitLab MR 评论或钉钉群)发送简明、结构化的中文回复。正文不要泄露凭据或令牌。",
				parameters: Type.Object({ message: Type.String({ description: "发送给用户的中文回复内容" }) }),
				async execute(_id, params) {
					return text(await reply(params.message));
				},
			}),
		);
	}
	return tools;
}
