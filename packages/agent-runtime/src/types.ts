import type { Agent, AgentMessage, AgentTool, StreamFn } from "@earendil-works/pi-agent-core";
import type {
	Api,
	AssistantMessage,
	ImageContent,
	Model,
	SimpleStreamOptions,
	TextContent,
	TranscriptContext,
} from "@earendil-works/pi-ai";

/** 由宿主核验并绑定到访问入口的主体。 */
export interface RuntimeSubject {
	readonly kind: "service" | "employee";
	readonly id: string;
}

/** 会话持久化与调度使用的分区键。 */
export interface SessionScope {
	readonly host: string;
	readonly subject: RuntimeSubject;
	readonly sessionId: string;
	/** 子会话与父会话的关联；仅子会话有，宿主据此按角色授权。 */
	readonly parent?: SubagentLink;
}

/** 子代理的运行方式：前台等待、本次请求结束前收回、或比父请求活得更久。 */
export type SubagentMode = "foreground" | "async" | "background";

/** 子会话与父会话的关联，由运行时生成并持久化。 */
export interface SubagentLink {
	/** 父会话。 */
	readonly sessionId: string;
	/** 派发批次，一次 subagent 工具调用对应一个批次。 */
	readonly runId: string;
	/** 派发它的父会话工具调用。 */
	readonly toolCallId: string;
	/** 子会话 ID，也是批次内的子任务标识。 */
	readonly childId: string;
	/** 宿主声明的角色名。 */
	readonly role: string;
	/** 显式指定的模型 ID；缺省沿用父会话模型。 */
	readonly model?: string;
	/** 父会话指定的推理档位（宿主声明的取值之一）；缺省按子会话所用模型的设置。 */
	readonly thinking?: string;
}

/** 宿主声明的子代理角色。提示词与工具由宿主在授权子会话时按角色装配。 */
export interface SubagentRole {
	readonly name: string;
	readonly description: string;
}

/** 子代理上限。宿主只能调低默认值，超时可在允许范围内设默认。 */
export interface SubagentLimits {
	/** 单次派发的子任务数。 */
	readonly maxTasks: number;
	/** 同一父会话同时运行的子会话数，超出的排队。 */
	readonly maxConcurrent: number;
	/** 单个结果返回给模型的字符数。 */
	readonly maxResultChars: number;
	/** 一次返回或一次回送的合计字符数。 */
	readonly maxTotalResultChars: number;
	/** 单批整体超时秒数。 */
	readonly timeoutSeconds: number;
	/** fork 父对话快照的字符数。 */
	readonly forkChars: number;
}

/** 父会话授权上开启子代理。缺省时不提供子代理工具。 */
export interface SubagentPolicy {
	readonly roles: readonly SubagentRole[];
	/** 允许的运行方式，缺省为前台与请求内异步。 */
	readonly modes?: readonly SubagentMode[];
	/** 是否允许带父对话快照，缺省不允许。 */
	readonly fork?: boolean;
	/** 允许显式指定的模型 ID；缺省只能沿用父会话模型。 */
	readonly models?: readonly string[];
	/** 允许父会话为子代理指定的推理档位；缺省不提供该参数。宿主在授权子会话时按 link.thinking 取档。 */
	readonly thinking?: readonly string[];
	readonly limits?: Partial<SubagentLimits>;
	/** 是否给子会话提供 report_to_parent，让子代理中途向父会话汇报进度或提问。缺省不提供。 */
	readonly report?: boolean;
	/** 是否允许一批子任务以 id 与 after 声明依赖，按依赖调度并把前置结果交给后一步。缺省不允许。 */
	readonly workflow?: boolean;
}

/** 子代理当前一轮的状态。 */
export type SubagentStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled" | "interrupted" | "timed_out";

/** 子代理中途交给父会话的一条汇报。 */
export interface SubagentReport {
	readonly id: string;
	/** progress 为进度，question 为需要父会话回应的问题。 */
	readonly kind: "progress" | "question";
	readonly text: string;
	/** 汇报时刻，毫秒时间戳。 */
	readonly at: number;
	/** 是否已进入父会话模型的上下文。 */
	delivered: boolean;
}

/** 父会话快照中的子代理记录。 */
export interface SubagentRecord {
	link: SubagentLink;
	title?: string;
	/** 派发时的任务原文。 */
	task: string;
	mode: SubagentMode;
	status: SubagentStatus;
	/** 发起当前一轮的父请求；续跑时更新。 */
	requestId: string;
	/** 结果是否已交给父会话模型。 */
	delivered: boolean;
	/** 创建时刻，毫秒时间戳。 */
	createdAt: number;
	/** 当前一轮结束时刻，毫秒时间戳。 */
	endedAt?: number;
	/** 子会话最后一条回复正文，按单个结果上限截断。 */
	result?: string;
	failure?: RuntimeFailure;
	/** 工作流中模型给这一步的编号；不是工作流时缺省。 */
	stepId?: string;
	/** 须先成功的同批子代理（childId），缺省表示没有前置步骤。 */
	after?: string[];
	/** 中途汇报，按时间顺序，最多保留最近 50 条。 */
	reports?: SubagentReport[];
}

/** 宿主与模型共用的子代理控制。不指定批次与子任务时作用于该父会话的全部子代理。 */
export type SubagentControl = {
	readonly runId?: string;
	readonly childId?: string;
} & (
	| { readonly action: "stop" }
	| { readonly action: "steer"; readonly steerId: string; readonly message: string }
	| { readonly action: "follow_up"; readonly message: string }
	| { readonly action: "resume"; readonly message: string; readonly mode?: SubagentMode }
);

/** 宿主范围内的资料引用，正文与凭据由宿主按次读取。 */
export interface RuntimeAttachment {
	readonly id: string;
	readonly name: string;
}

/** 宿主同一条模型路径也负责接收上下文摘要请求。 */
export type RuntimeModelStream = (
	model: Model<Api>,
	context: TranscriptContext,
	options?: SimpleStreamOptions & { readonly purpose?: "summary" },
) => ReturnType<StreamFn>;

/** 宿主为原生运行提供的自动压缩设置。缺省时只按输入预算触发，与此前一致。 */
export interface CompactionPolicy {
	/** 为 false 时不自动压缩：超出输入预算或服务报告上下文超长时，以 CONTEXT_FULL_MESSAGE 失败。默认 true。 */
	readonly auto?: boolean;
	/** 触发比例（占模型上下文窗口），取 0.5～0.9，超出范围按缺省处理；实际触发线不超过输入预算。 */
	readonly threshold?: number;
}

/** 宿主为一个会话提供的当前权限与 pi 运行能力。 */
export type SessionGrant = {
	readonly workspaceId: string;
	/**
	 * 描述一次工具调用：展示目标（例如文件名）与可选的一句说明。异常或类型不对视为没有。
	 * @param toolName 工具名
	 * @param args 模型给出的工具参数
	 * @returns 字符串等同只给展示目标；长度上限见 ToolDescription
	 */
	describeTool?(toolName: string, args: unknown): string | ToolDescription | undefined;
	/** 开启子代理。子会话的授权中声明此项不生效，子代理不能再派子代理。 */
	readonly subagents?: SubagentPolicy;
} & (
	| {
			readonly model: Model<Api>;
			readonly streamFn: RuntimeModelStream;
			readonly tools: readonly AgentTool[];
			/** 执行时读取本次已授权的附件。@param refs 有序资料引用 @param signal 本轮取消信号 @returns 模型可读内容 */
			readAttachments?(refs: readonly RuntimeAttachment[], signal: AbortSignal): Promise<(TextContent | ImageContent)[]>;
			readonly systemPrompt?: string;
			/**
			 * 运行因模型错误失败、且不是上下文窗口错误时，为请求记录生成可展示的失败说明。
			 * 抛错、返回非字符串或空串时使用默认说明「模型运行失败」。
			 * @param message 以 error 结束的最后一条助手消息
			 * @returns 失败说明，最长保留 200 字符
			 */
			describeFailure?(message: AssistantMessage): string | undefined;
			/** 自动压缩设置；子会话授权同样适用。 */
			readonly compaction?: CompactionPolicy;
	  }
	| {
			/** 队首复核通过后按次装配 SDK 会话。 */
			createExecution(context: RuntimeExecutionContext): RuntimeExecution | Promise<RuntimeExecution>;
	  }
);

/** 共享核心为宿主执行器提供的已授权运行上下文。 */
export interface RuntimeExecutionContext {
	readonly messages: readonly AgentMessage[];
	readonly attachments?: readonly RuntimeAttachment[];
	readonly providerSessionId: string;
	readonly signal: AbortSignal;
	/** 运行时提供的工具（如子代理工具）。原生执行自动加入，宿主执行器需自行注册。 */
	readonly tools?: readonly AgentTool[];
}

/** 宿主 SDK 适配。调度、取消与持久化由共享核心负责。 */
export interface RuntimeExecution {
	/** 提交本次提示。 */
	prompt(input: string): Promise<void>;
	/** 订阅底层 pi 事件并返回注销函数。 */
	subscribe(listener: Parameters<Agent["subscribe"]>[0]): () => void;
	/** 请求停止当前执行。 */
	abort(): void | Promise<void>;
	/** 等待 SDK 执行和监听器收敛。 */
	waitForIdle(): Promise<void>;
	/** 取得本次运行收敛后的消息。 */
	getMessages(): readonly AgentMessage[];
	/**
	 * 把用户插话排入当前运行，在当前一步结束后送入模型。宿主不支持时缺省。
	 * @param input 插话原文
	 * @param attachments 插话附带的资料引用
	 * @returns 已排入执行体后兑现
	 */
	steer?(input: string, attachments?: readonly RuntimeAttachment[]): Promise<void>;
	/**
	 * 执行体空闲后追加一条消息并继续运行，用于在本次请求结束前送入子代理结果。缺省时不开放请求内异步。
	 * @param message 追加的消息
	 * @returns 消息已送入且运行开始后兑现
	 */
	followUp?(message: AgentMessage): Promise<void>;
	/**
	 * 把一条只给模型看的消息排入当前运行，在当前一步结束后送入。运行已在收尾时可能不再送入，
	 * 运行时按收敛后的消息判定是否送达。宿主不支持时缺省，消息改在下次请求开头送入。
	 * @param message 排入的消息
	 */
	inject?(message: AgentMessage): void;
	/** 释放本轮 SDK 生命周期资源。 */
	dispose?(): void | Promise<void>;
}

/** 从接收到最终处置的请求状态。 */
export type RequestStatus = "queued" | "running" | "cancelling" | TerminalStatus;

/** 请求终态，重启仅恢复已保存的记录。 */
export type TerminalStatus = "succeeded" | "failed" | "denied" | "cancelled" | "interrupted";

/** 工具返回给宿主的文本与调用标识。 */
export interface ToolResult {
	toolName: string;
	toolCallId: string;
	text: string[];
	isError: boolean;
}

/** 补记进会话的一轮问答。 */
export interface RecordedTurn {
	/** 用户的话。 */
	input: string;
	/** 回答。 */
	text: string;
	/** 开始时刻，毫秒时间戳。 */
	startedAt: number;
	/** 结束时刻，毫秒时间戳。 */
	endedAt: number;
}

/** 宿主对一次工具调用的描述。 */
export interface ToolDescription {
	/** 展示目标，例如文件名或命令原文，最多保留 1000 字。 */
	target?: string;
	/** 给用户看的一句说明，最多保留 120 字。只用于展示，不作为审批依据。 */
	label?: string;
}

/** 一次工具调用的展示摘要。不保存工具参数原文，避免大参数进入会话记录。 */
export interface ToolStep {
	toolCallId: string;
	toolName: string;
	/** 宿主给出的展示目标，例如文件名。 */
	target?: string;
	/** 宿主给出的一句说明，例如这条命令要做什么。 */
	label?: string;
	/** 开始时回复正文的长度，宿主据此把步骤与中途说的话按先后排开；早期记录缺省。 */
	textOffset?: number;
	/** 开始时刻，毫秒时间戳。 */
	startedAt: number;
	/** 结束时刻，未收到工具结果时缺省。 */
	endedAt?: number;
	isError?: boolean;
}

/** 已送达当前运行的用户插话。 */
export interface SteerRecord {
	/** 宿主提交插话时给出的标识，用于对应送达事件。 */
	steerId: string;
	input: string;
	attachments?: readonly RuntimeAttachment[];
	/** 送达时刻，毫秒时间戳。 */
	at: number;
	/** 送达时回复正文的长度，宿主据此把插话显示在回复的对应位置。 */
	textOffset: number;
}

/** 可展示的稳定错误分类，独立于 pi 和宿主异常细节。 */
export type FailureCode = "invalid-input" | "denied" | "not-found" | "storage" | "agent-error";

/** 展示给宿主的错误类别与说明。 */
export interface RuntimeFailure {
	code: FailureCode;
	message: string;
}

/** 持久化请求，以及截至当前已提交的输出。 */
export interface RequestRecord {
	requestId: string;
	workspaceId: string;
	input: string;
	attachments?: readonly RuntimeAttachment[];
	status: RequestStatus;
	runId?: string;
	/** 原生 pi 成功请求的用户消息在完整 messages 中的位置。 */
	userMessageIndex?: number;
	text: string;
	toolResults: ToolResult[];
	/** 按开始顺序记录的工具步骤，早期记录缺省。 */
	steps?: ToolStep[];
	/** 开始运行的时刻，毫秒时间戳。 */
	startedAt?: number;
	/** 进入终态的时刻，毫秒时间戳。重启时补记的中断不写入。 */
	endedAt?: number;
	/** 按送达顺序记录的插话，早期记录与没有插话的请求缺省。 */
	steers?: SteerRecord[];
	failure?: RuntimeFailure;
}

/** 未完成请求在归档中附带的工具回执。只在模型投影时转成会话数据。 */
interface ArchivedToolReceipt {
	role: "flowerToolReceipt";
	requestId: string;
	timestamp: number;
	content: string;
}

/** 交给父会话模型的子代理结果。只在模型投影时转成会话数据。 */
interface SubagentResultMessage {
	role: "flowerSubagentResult";
	timestamp: number;
	content: string;
	/** 本条消息带入的中途汇报 ID，运行时据此标记已送达。 */
	reports?: readonly string[];
}

declare module "@earendil-works/pi-agent-core" {
	interface CustomAgentMessages {
		flowerToolReceipt: ArchivedToolReceipt;
		flowerSubagentResult: SubagentResultMessage;
	}
}

/** 由宿主保管的外部操作记录。 */
export interface ExternalOperation {
	id: string;
	status: "confirmed" | "needs-verification";
	result?: string;
}

/** 模型续接检查点，through 是已归纳的非系统模型消息数。 */
export interface ContextCheckpoint {
	through: number;
	summary: string;
	/** 产生方式：运行中超出窗口自动压缩，或用户手动压缩；早期检查点没有此字段。 */
	trigger?: "auto" | "manual";
}

/** 当前授权模型对会话的本地占用估算。 */
export interface RuntimeContextUsage {
	tokens: number;
	limit: number;
	/** 自动压缩的实际触发线（tokens）：设置的比例与输入预算取小；关闭自动压缩时没有。 */
	compactAt?: number;
	estimated: true;
}

/** 存储中的可恢复会话。版本号与事件序号随记录提交。 */
export interface SessionSnapshot {
	version: 1;
	/** 首条已提交请求绑定的工作区。 */
	readonly workspaceId: string;
	lastSequence: number;
	requests: RequestRecord[];
	messages: AgentMessage[];
	contextCheckpoint?: ContextCheckpoint;
	artifacts: string[];
	operations: ExternalOperation[];
	/** 本会话派出的子代理，未派发过时缺省。 */
	subagents?: SubagentRecord[];
	/** 子会话所属的父会话，顶层会话缺省。 */
	parent?: SubagentLink;
}

/** 早期快照只在请求记录中保存工作区，读取时恢复会话级绑定。 */
export type StoredSessionSnapshot = Omit<SessionSnapshot, "workspaceId"> & { readonly workspaceId?: string };

/** 宿主负责按 scope 分区存储。单个分区由一个活动运行时写入。 */
export interface SessionStore {
	/**
	 * 读取一个分区的已提交记录。
	 * @param scope 已授权的会话分区
	 * @returns 会话记录，首次访问时为空
	 */
	load(scope: SessionScope): Promise<StoredSessionSnapshot | undefined>;

	/**
	 * 原子提交该分区的完整快照。
	 * @param scope 已授权的会话分区
	 * @param snapshot 待提交的会话记录
	 * @returns 提交完成后兑现的 Promise
	 */
	save(scope: SessionScope, snapshot: SessionSnapshot): Promise<void>;
}

/** 运行时向宿主发送的会话事件。 */
export type RuntimeEvent = {
	sessionId: string;
	requestId: string;
	runId?: string;
	sequence: number;
	/** 提交时刻，毫秒时间戳。 */
	at: number;
	/** 子会话发出的事件带上与父会话的关联。 */
	parent?: SubagentLink;
} & (
	| { type: "queued"; position: number }
	| { type: "started" }
	| { type: "cancelling" }
	| { type: "text_delta"; delta: string }
	| {
			type: "tool_started";
			toolName: string;
			toolCallId: string;
			target?: string;
			label?: string;
			/** 开始时回复正文的长度，与步骤记录里的相同。 */
			textOffset: number;
	  }
	| { type: "steered"; steerId: string }
	| ({ type: "tool_result" } & ToolResult)
	| { type: "terminal"; status: TerminalStatus; failure?: RuntimeFailure }
);

/** 运行时内存中空闲会话的驱逐策略。驱逐只释放内存缓存，不删除持久化存储，下次访问时从 SessionStore 恢复。 */
export interface SessionCachePolicy {
	/**
	 * 内存中最多保留的空闲会话数（含已结束的子会话）。
	 * 缺省为 256；设为 0 表示空闲后立即释放；仅非负整数生效，其它值按缺省处理。
	 */
	readonly maxIdleSessions?: number;
	/**
	 * 空闲会话在内存中的最长驻留时长（毫秒），超期后释放内存；缺省不按时长驱逐。
	 * 仅正整数生效，其它值按缺省处理。
	 */
	readonly idleTtlMs?: number;
}

/** 宿主为运行时提供的配置。 */
export interface RuntimeOptions {
	readonly host: string;
	readonly store: SessionStore;
	/** 空闲会话内存驱逐策略；缺省最多保留 256 个空闲会话。 */
	readonly sessionCache?: SessionCachePolicy;

	/**
	 * 按当前身份和会话授权，接收请求和启动运行时分别复核。
	 * @param scope 所请求的会话分区
	 * @param access 为 "records" 时只读取会话记录（历史、子代理列表），运行时只用到 workspaceId，
	 *   宿主可以不准备工具与提示；身份与会话的核对不能省。缺省为完整授权
	 * @returns 授权能力，拒绝时为空
	 */
	authorize(scope: SessionScope, access?: "records"): SessionGrant | undefined | Promise<SessionGrant | undefined>;
}

/** 宿主绑定主体后使用的会话端口。 */
export interface SubjectRuntime {
	/**
	 * 按接收顺序提交输入。
	 * @param sessionId 当前主体可访问的会话
	 * @param input 本次模型输入
	 * @param attachments 本次请求的资料引用
	 * @returns 已提交的请求记录
	 */
	submit(sessionId: string, input: string, attachments?: readonly RuntimeAttachment[]): Promise<RequestRecord>;

	/**
	 * 取消队列中的请求，已开始时返回它的当前状态。
	 * @param sessionId 当前主体可访问的会话
	 * @param requestId 入队时分配的请求 ID
	 * @returns 请求的最新记录
	 */
	cancelQueued(sessionId: string, requestId: string): Promise<RequestRecord>;

	/**
	 * 对当前运行发起取消。
	 * @param sessionId 当前主体可访问的会话
	 * @param runId 运行开始时分配的运行 ID
	 * @returns 取消中的记录，已结束时返回终态
	 */
	cancelRunning(sessionId: string, runId: string): Promise<RequestRecord>;

	/**
	 * 查看已持久化的会话。进程重启后恢复历史和中断状态。
	 * @param sessionId 当前主体可访问的会话
	 * @returns 当前会话快照
	 */
	getSession(sessionId: string): Promise<SessionSnapshot>;

	/** 估算会话当前模型可见的历史，运行中包含本轮已有的消息。@param sessionId 本主体会话 @returns 当前窗口与估算，缺少模型时为空 */
	getContextUsage(sessionId: string): Promise<RuntimeContextUsage | undefined>;

	/**
	 * 向运行中的请求插话。送达后请求记录追加插话并发出 steered 事件；运行在送达前结束时不记录。
	 * @param sessionId 当前主体可访问的会话
	 * @param runId 运行开始时分配的运行 ID
	 * @param steerId 宿主为本次插话分配的标识
	 * @param input 插话原文
	 * @param attachments 插话附带的资料引用
	 * @returns 已排入当前运行后兑现；运行已结束或执行体不支持插话时拒绝
	 */
	steer(
		sessionId: string,
		runId: string,
		steerId: string,
		input: string,
		attachments?: readonly RuntimeAttachment[],
	): Promise<void>;

	/**
	 * 在会话空闲时把迄今的对话归纳为检查点摘要。压缩期间不调度新请求，完成后照常调度。
	 * @param sessionId 当前主体可访问的会话
	 * @param signal 调用方的取消信号
	 * @returns 写入了新检查点时为 true，没有可归纳的新对话时为 false；失败、取消时拒绝且检查点不变
	 */
	compact(sessionId: string, signal?: AbortSignal): Promise<boolean>;

	/**
	 * 在会话空闲时补记一轮已经完成的问答（如语音通话里直接答完的），之后的请求看得到。不调模型、不发事件。
	 * @param sessionId 当前主体可访问的会话，还没有记录的也可以
	 * @param turn 问答与起止时刻
	 * @returns 状态为成功的请求记录；运行中、有排队、文字为空或宿主执行体不支持时拒绝
	 */
	appendTurn(sessionId: string, turn: RecordedTurn): Promise<RequestRecord>;

	/**
	 * 在会话空闲时移除最后一轮：成功的问答，或没开始过工具、没有插话的未完成请求。删除其请求记录与本轮模型消息，
	 * 整份落盘但不发事件，供宿主实现「重新回答」与原处「重试」。
	 * 检查点已包含这一轮时一并删除；本轮派出或续跑的子代理标为已送达，不再带入之后的请求。
	 * @param sessionId 当前主体可访问的会话
	 * @param requestId 宿主看到的最后一轮请求，会话已变化时拒绝
	 * @returns 被移除的请求记录；运行中、有排队或子代理未结束、目标不是最后一轮、未完成且做过操作、宿主执行体不支持时拒绝
	 */
	removeLastTurn(sessionId: string, requestId: string): Promise<RequestRecord>;

	/**
	 * 列出父会话派出的子代理。
	 * @param sessionId 当前主体可访问的父会话
	 * @returns 子代理记录，未派发过时为空
	 */
	listSubagents(sessionId: string): Promise<SubagentRecord[]>;

	/**
	 * 经父会话读取一个子会话的完整记录。
	 * @param sessionId 当前主体可访问的父会话
	 * @param childId 子会话 ID
	 * @returns 子会话快照
	 */
	getSubagent(sessionId: string, childId: string): Promise<SessionSnapshot>;

	/**
	 * 控制父会话的子代理，与模型可用的控制动作共用实现。宿主发起的续跑结果在父会话下次请求时带入。
	 * 宿主删除父会话前应以不带目标的 stop 停止全部子代理；会话没有子代理时该调用返回空数组。
	 * @param sessionId 当前主体可访问的父会话
	 * @param control 控制动作与目标
	 * @returns 受影响的子代理记录
	 */
	controlSubagent(sessionId: string, control: SubagentControl): Promise<SubagentRecord[]>;

	/**
	 * 释放指定会话及其已结束子会话的内存缓存，不修改也不删除持久化记录。
	 * 会话正在运行、有排队请求或有未结束子代理时跳过；已完全停稳的存储故障会话可借此手动清理，
	 * 下次访问时自动从 SessionStore 重新加载（与进程重启恢复语义一致）。
	 * @param sessionId 当前主体下的会话标识
	 * @returns 是否从内存中释放了该会话或至少一个已结束的子会话
	 */
	evictSession(sessionId: string): Promise<boolean>;
}

/** 用于宿主绑定已核验主体的共享运行时。 */
export interface AgentRuntime {
	/**
	 * 绑定主体，事件发送给该主体的请求观察者。
	 * @param subject 已由宿主核验的主体
	 * @param onEvent 接收该绑定所提交请求的事件
	 * @returns 已隔离的会话端口
	 */
	bindSubject(subject: RuntimeSubject, onEvent: (event: RuntimeEvent) => void): SubjectRuntime;
}
