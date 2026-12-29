/**
 * orchestrator.ts 编排测试
 *
 * 用内存版 GitLab、沙箱、通知、spec 仓库和脚本化 agent 跑完整流程:
 * - AC1/AC2/AC5/AC6:分析 → 作者确认 → 审批 → 带 SHA 合并 → 只点已选 job → verify → 观察 → 完成并给工单打标;
 * - AC3:非审批人批准被拒、批准后 HEAD 变化不合并;
 * - AC4:合入过 test 时拦截并通知提单人;
 * - AC8:重启后从 MR 恢复,不重复合并、不重复点 job;
 * - AC11:只读试运行不出现批准选项、勾选被拒;
 * - AC13/AC14:钉钉卡片发送、点击鉴权、与面板双向同步、旧卡片失效、推迟提醒;
 * - AC12:同仓合批(合并顺序、job 并集只点一次、成员退出、下一批、合批窗口、仓库间并行、两阶段重启、整批失败);
 * - R17:等待条件(未满足不改面板、满足后继续、重启恢复、超时失败、点 job 前整批等待)与推迟到指定时间;
 * - A19:运行状态概览(不含检查命令)与面板结果行事件;
 * - 最新流水线不包含本次合并时不点 job。
 */

import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AckReader, DeploymentStrategy, PodSummary, RolloutSnapshot, StrategyChange } from "../ack.js";
import { SUBAGENT_PROMPTS, SYSTEM_PROMPT } from "../agent/prompts.js";
import type { StageRun } from "../agent/session.js";
import { parseConfig, type ReleaseConfig } from "../config.js";
import type { CardAction, CardApi, CardDelivery } from "../dingtalk-app.js";
import { GitlabHttpError, type Job, type MergeRequest, type Pipeline, type ReleaseGitlab } from "../gitlab.js";
import type { RobotMessage } from "../notify.js";
import {
	assessRolloutStatus,
	type BatchMember,
	cardReason,
	mergeJobOrder,
	Orchestrator,
	type OrchestratorDeps,
	planRolloutStrategySwitch,
	planRolloutVerifyRetry,
	type ReleaseOverview,
	reconcileBatchMembers,
	type SpecSource,
	sameRollingUpdateStrategy,
} from "../orchestrator.js";
import {
	type PanelState,
	parseTicks,
	type RolloutStrategyRecord,
	readState,
	renderPanel,
	replacePanel,
} from "../panel.js";
import type { Sandbox } from "../sandbox/client.js";
import { FileSessionStore } from "../session-store.js";
import { SpecRepo } from "../specs.js";
import { baseConfig, sampleState, tick } from "./fixtures.js";

const KEY = "state-key";
const PROJECT = "g/sprite";
const AUTHOR = 2;
const APPROVER = 4;

/** 内存版 GitLab */
class FakeGitlab implements ReleaseGitlab {
	mrs = new Map<number, MergeRequest>();
	pipelines: Pipeline[] = [];
	children = new Map<number, number>();
	jobs = new Map<number, Job[]>();
	merges: Array<{ iid: number; sha: string }> = [];
	plays: string[] = [];
	retries: Array<{ jobId: number; name: string; newJobId: number }> = [];
	jobTraces = new Map<number, string>();
	traceError: Error | undefined;
	retryHandler: ((job: Job, jobs: Job[]) => Job) | undefined;
	issueLabels: Array<{ project: string; iid: number; labels: string[] }> = [];
	notes: Array<{ project: string; iid: number; body: string }> = [];
	/** 合并后子流水线要再被查询几次才出现,模拟父流水线先跑 plan */
	childDelayPolls = 0;
	/** 点击后部署校验失败的 verify job */
	verifyFails = new Set<string>();
	/** 点击后 verify job 要再被列出几次才出结果,模拟滚动发布进行中 */
	verifyDelayPolls = 0;
	private readonly pendingVerify = new Map<number, { remaining: number; status: string }>();
	/** MR 所属仓库;未登记的属于 PROJECT */
	mrProject = new Map<number, string>();
	/** 合并时要等待的闸门,模拟某个仓库的上线卡住 */
	mergeGates = new Map<number, Promise<void>>();
	/** 合并成功后的回调,模拟上线途中又有 MR 获批 */
	onMerged: ((iid: number) => void) | undefined;
	private readonly pendingChildren = new Map<number, number>();
	private nextId = 100;

	/** 新建一条 prod 流水线,子流水线带打包完成后的 job */
	addPipeline(sha: string, submitStatus = "manual"): Pipeline {
		const pipeline = { id: this.nextId++, sha, status: "running" };
		const child = this.nextId++;
		this.pipelines.push(pipeline);
		this.children.set(pipeline.id, child);
		const job = (name: string, stage: string, status: string): Job => ({ id: this.nextId++, name, stage, status });
		this.jobs.set(child, [
			job("package-java", "package", "success"),
			job("deploy-submit-a", "deploy-submit", submitStatus),
			job("deploy-submit-b", "deploy-submit", submitStatus),
			job("deploy-verify-a", "deploy-verify", "created"),
			job("deploy-verify-b", "deploy-verify", "created"),
		]);
		return pipeline;
	}

	mr(iid: number): MergeRequest {
		const mr = this.mrs.get(iid);
		if (!mr) throw new Error(`MR ${iid} 不存在`);
		return mr;
	}

	async getMergeRequest(_project: string, iid: number) {
		return structuredClone(this.mr(iid));
	}
	async listMergeRequests(project: string, query: { state: string; targetBranch: string; labels?: string }) {
		return [...this.mrs.values()]
			.filter((mr) => (this.mrProject.get(mr.iid) ?? PROJECT) === project)
			.filter((mr) => mr.state === query.state && mr.targetBranch === query.targetBranch)
			.filter((mr) => !query.labels || mr.labels.includes(query.labels))
			.map((mr) => structuredClone(mr));
	}
	async updateMergeRequest(
		_project: string,
		iid: number,
		update: { description?: string; addLabels?: string[]; removeLabels?: string[] },
	) {
		const mr = this.mr(iid);
		if (update.description !== undefined) mr.description = update.description;
		mr.labels = mr.labels.filter((label) => !update.removeLabels?.includes(label));
		for (const label of update.addLabels ?? []) if (!mr.labels.includes(label)) mr.labels.push(label);
	}
	async mergeMergeRequest(_project: string, iid: number, sha: string) {
		await this.mergeGates.get(iid);
		const mr = this.mr(iid);
		if (mr.sha !== sha) throw new GitlabHttpError(409, "SHA does not match HEAD of source branch");
		mr.state = "merged";
		mr.mergeCommitSha = `merge-${iid}`;
		this.merges.push({ iid, sha });
		const pipeline = this.addPipeline(mr.mergeCommitSha);
		if (this.childDelayPolls > 0) this.pendingChildren.set(pipeline.id, this.childDelayPolls);
		this.onMerged?.(iid);
		return mr.mergeCommitSha;
	}
	async listPipelines() {
		return [...this.pipelines].sort((a, b) => b.id - a.id);
	}
	async getDownstreamPipelineId(_project: string, pipelineId: number) {
		const remaining = this.pendingChildren.get(pipelineId);
		if (remaining !== undefined && remaining > 0) {
			this.pendingChildren.set(pipelineId, remaining - 1);
			return undefined;
		}
		return this.children.get(pipelineId);
	}
	async listPipelineJobs(_project: string, pipelineId: number) {
		const jobs = this.jobs.get(pipelineId) ?? [];
		for (const job of jobs) {
			const pending = this.pendingVerify.get(job.id);
			if (!pending) continue;
			pending.remaining--;
			if (pending.remaining <= 0) {
				job.status = pending.status;
				this.pendingVerify.delete(job.id);
			}
		}
		return structuredClone(jobs);
	}
	async playJob(_project: string, jobId: number) {
		for (const jobs of this.jobs.values()) {
			const job = jobs.find((item) => item.id === jobId);
			if (!job) continue;
			job.status = "success";
			const verify = jobs.find((item) => item.name === job.name.replace("deploy-submit-", "deploy-verify-"));
			if (verify) {
				const status = this.verifyFails.has(verify.name) ? "failed" : "success";
				if (this.verifyDelayPolls > 0) {
					verify.status = "running";
					this.pendingVerify.set(verify.id, { remaining: this.verifyDelayPolls, status });
				} else {
					verify.status = status;
				}
			}
			this.plays.push(job.name);
			return structuredClone(job);
		}
		throw new Error(`job ${jobId} 不存在`);
	}
	async retryJob(_project: string, jobId: number) {
		for (const jobs of this.jobs.values()) {
			const job = jobs.find((item) => item.id === jobId);
			if (!job) continue;
			let retried: Job;
			if (this.retryHandler) {
				retried = this.retryHandler(job, jobs);
			} else {
				retried = { id: this.nextId++, name: job.name, stage: job.stage, status: "success" };
				jobs.push(retried);
				for (const item of jobs) {
					if (item.stage === "deploy-submit" && item.status === "skipped") item.status = "manual";
				}
			}
			this.retries.push({ jobId, name: job.name, newJobId: retried.id });
			return structuredClone(retried);
		}
		throw new Error(`job ${jobId} 不存在`);
	}
	async getJobTrace(_project: string, jobId: number, maxChars = 65_536) {
		if (this.traceError) throw this.traceError;
		const text = this.jobTraces.get(jobId) ?? "";
		return text.length > maxChars ? text.slice(-maxChars) : text;
	}
	async ensureLabel() {}
	async addIssueLabels(project: string, iid: number, labels: string[]) {
		this.issueLabels.push({ project, iid, labels });
	}
	async createMergeRequestNote(project: string, iid: number, body: string) {
		this.notes.push({ project, iid, body });
	}
}

/** 按命令模式返回固定结果的沙箱 */
function fakeSandbox(options: { testCommits?: string; ancestor?: boolean } = {}): Sandbox {
	return {
		async exec(command) {
			if (command.includes("--first-parent")) return { exitCode: 0, output: options.testCommits ?? "", timedOut: false };
			if (command.includes("rev-list")) return { exitCode: 0, output: "c1\n", timedOut: false };
			if (command.includes("log --no-walk"))
				return { exitCode: 0, output: "c1abc Merge branch 'test'\n", timedOut: false };
			if (command.includes("merge-base --is-ancestor")) {
				return { exitCode: options.ancestor === false ? 1 : 0, output: "", timedOut: false };
			}
			if (command.includes("diff --name-only")) return { exitCode: 0, output: "a/src/x.ts\n", timedOut: false };
			return { exitCode: 0, output: "", timedOut: false };
		},
		operations: {} as Sandbox["operations"],
	};
}

const noSpecs: SpecSource = {
	async sync() {},
	async load() {
		return { index: "", specs: [] };
	},
	async readSpec() {
		return undefined;
	},
	async lint() {
		return { ok: true, scannedFiles: 0, totalBytes: 0, errors: 0, warnings: 0, files: [], findings: [] };
	},
	async catalog() {
		return {
			updatedAt: 0,
			summary: { activeCount: 0, archivedCount: 0, totalBytes: 0, errors: 0, warnings: 0 },
			items: [],
			archived: [],
			findings: [],
		};
	},
	async readFullSpec() {
		return undefined;
	},
	async commitSpec() {
		return "commit";
	},
	async commitSpecWithReport() {
		return { commit: "commit", revision: "rev-0", totalLines: 1, warnings: [] };
	},
	async archiveSpec({ path }) {
		return { commit: "commit", archivedTo: `specs/archive/${path.replace(/^specs\//, "")}`, staleIndexLink: false };
	},
};

/** 脚本化 agent:按本阶段提供的工具调用结论工具 */
function scriptedAgent(calls: string[]) {
	return async (run: StageRun) => {
		const byName = new Map(run.tools.map((tool: AgentTool) => [tool.name, tool]));
		const call = async (name: string, params: unknown = {}) => {
			const tool = byName.get(name);
			if (!tool) return;
			calls.push(name);
			try {
				await (tool.execute as unknown as (id: string, params: unknown) => Promise<unknown>)("call-1", params);
			} catch (error) {
				calls.push(`${name}:error:${error instanceof Error ? error.message : String(error)}`);
			}
		};
		if (byName.has("release_report_analysis")) {
			await call("release_report_analysis", {
				summary: "只改了 a",
				jobs: [
					{ name: "deploy-submit-a", recommended: true, reason: "改动在 a" },
					{ name: "deploy-submit-b", recommended: false, reason: "未改动" },
					{ name: "deploy-submit-unknown", recommended: true, reason: "不存在的 job 会被忽略" },
				],
				checks: [],
				risks: ["注意配置"],
				postActions: ["发起补缺批次"],
			});
		} else if (byName.has("release_merge")) {
			await call("release_merge");
		} else if (byName.has("release_play_jobs")) {
			await call("release_play_jobs");
		} else if (byName.has("release_report_result")) {
			await call("release_report_result", { ok: true, summary: "Pod 全部 Ready,错误日志无上升" });
		} else if (byName.has("release_update_spec")) {
			calls.push("retro");
		}
	};
}

function mrPayload(
	iid: number,
	actorId: number,
	extra: { action?: string; previous?: string; current?: string; oldrev?: string },
) {
	return {
		object_kind: "merge_request",
		user: { id: actorId },
		project: { path_with_namespace: PROJECT },
		object_attributes: { iid, action: extra.action ?? "update", target_branch: "prod", oldrev: extra.oldrev },
		...(extra.current !== undefined
			? { changes: { description: { previous: extra.previous ?? "", current: extra.current } } }
			: {}),
	};
}

describe("编排", () => {
	let gitlab: FakeGitlab;
	let sent: RobotMessage[];
	let calls: string[];
	let config: ReleaseConfig;
	let eventSeq: number;

	const orchestrator = (
		sandbox: Sandbox = fakeSandbox(),
		onSend?: (message: RobotMessage) => void,
		overrides: Partial<OrchestratorDeps> = {},
	) =>
		new Orchestrator({
			config: () => config,
			gitlab,
			sandbox,
			notifier: {
				async send(message) {
					sent.push(message);
					onSend?.(message);
				},
			},
			specs: noSpecs,
			runStage: scriptedAgent(calls),
			stateKey: KEY,
			workspaceDir: "/workspace",
			sleep: async () => {},
			timings: { pollMs: 0, packageTimeoutMs: 200, deployTimeoutMs: 200 },
			...overrides,
		});

	/** 模拟某人在 GitLab 上改勾选并触发 Webhook */
	const tickAs = async (orch: Orchestrator, iid: number, actorId: number, key: string, checked: boolean) => {
		const mr = gitlab.mr(iid);
		const previous = mr.description;
		mr.description = tick(previous, key, checked);
		await orch.onMergeRequestEvent(mrPayload(iid, actorId, { previous, current: mr.description }), `evt-${eventSeq++}`);
		await orch.idle();
	};

	const state = (iid: number): PanelState | undefined => readState(gitlab.mr(iid).description, KEY);

	beforeEach(() => {
		gitlab = new FakeGitlab();
		gitlab.addPipeline("prod-base");
		sent = [];
		calls = [];
		config = parseConfig(baseConfig);
		eventSeq = 1;
		gitlab.mrs.set(1, {
			iid: 1,
			title: "修复补缺",
			description: "## 发布范围\n\n发布 a 即可\n\n[工单 588](https://gitlab.example.com/g/workorders/-/work_items/588)",
			authorId: AUTHOR,
			authorName: "作者",
			sourceBranch: "fix/a-prod",
			targetBranch: "prod",
			sha: "sha1",
			state: "opened",
			draft: false,
			detailedMergeStatus: "mergeable",
			labels: [],
			webUrl: "https://gitlab.example.com/g/sprite/-/merge_requests/1",
			mergeCommitSha: undefined,
		});
	});

	const openAndAnalyze = async (orch: Orchestrator) => {
		await orch.onMergeRequestEvent(mrPayload(1, AUTHOR, { action: "open" }), "evt-open");
		await orch.idle();
	};

	it("配置了 ack 时各阶段都注册 release_ack_get 与 release_secret_check,查询交给主容器的读取器", async () => {
		const queries: unknown[] = [];
		const secretChecks: unknown[] = [];
		const agent = scriptedAgent(calls);
		const seen: string[][] = [];
		let description: string | undefined;
		let secretCheckDescription: string | undefined;
		const ack: AckReader = {
			async get(query: unknown) {
				queries.push(query);
				return '{"kind":"Deployment"}';
			},
			async secretCheck(query: unknown) {
				secretChecks.push(query);
				return '{"left":{"secretExists":true,"keyExists":true,"status":"ok","nonEmpty":true}}';
			},
			async rolloutSnapshot() {
				throw new Error("本用例不读滚动发布现场");
			},
			async setStrategy() {
				throw new Error("本用例不改滚动策略");
			},
		};
		const runStage = async (run: StageRun) => {
			seen.push(run.tools.map((tool) => tool.name));
			const tool = run.tools.find((item) => item.name === "release_ack_get");
			description = tool?.description;
			await (tool?.execute as unknown as (id: string, params: unknown) => Promise<unknown>)?.("call-ack", {
				namespace: "acme-sprite",
				resource: "deployments",
				name: "chat",
			});
			const checkTool = run.tools.find((item) => item.name === "release_secret_check");
			secretCheckDescription = checkTool?.description;
			await (checkTool?.execute as unknown as (id: string, params: unknown) => Promise<unknown>)?.("call-secret-check", {
				left: { namespace: "acme-sprite", name: "assistant-knowledge-iqs", key: "hmac-secret" },
				right: { namespace: "acme-sprite", name: "assistant-knowledge-iqs", key: "esc-hmac-secret" },
			});
			await agent(run);
		};
		await openAndAnalyze(orchestrator(fakeSandbox(), undefined, { ack, runStage }));
		expect(seen[0]).not.toContain("release_ack_get");
		expect(seen[0]).not.toContain("release_secret_check");

		config = parseConfig({ ...baseConfig, ack: { script: "/opt/ack.py", cluster: "c1", namespaces: ["acme-sprite"] } });
		seen.length = 0;
		gitlab.mr(1).sha = "sha2";
		gitlab.mr(1).description = "## 发布范围\n\n发布 a 即可";
		const second = orchestrator(fakeSandbox(), undefined, { ack, runStage });
		await second.onMergeRequestEvent(mrPayload(1, AUTHOR, { action: "open" }), "evt-open-2");
		await second.idle();
		expect(seen[0]).toContain("release_ack_get");
		expect(seen[0]).toContain("release_secret_check");
		expect(description).toContain("ingresses");
		expect(description).toContain("hasLoadBalancerAddress");
		expect(secretCheckDescription).toContain("零明文");
		expect(queries).toEqual([{ namespace: "acme-sprite", resource: "deployments", name: "chat" }]);
		expect(secretChecks).toEqual([
			{
				left: { namespace: "acme-sprite", name: "assistant-knowledge-iqs", key: "hmac-secret" },
				right: { namespace: "acme-sprite", name: "assistant-knowledge-iqs", key: "esc-hmac-secret" },
			},
		]);
	});

	it("主协调和能查 ACK 的角色统一以线上 Ingress 核实入口并具备零明文密钥校验提示，代码检查只提供线索", () => {
		for (const prompt of [SYSTEM_PROMPT, SUBAGENT_PROMPTS.ops_inspector, SUBAGENT_PROMPTS.log_analyst]) {
			expect(prompt).toContain("ingresses");
			expect(prompt).toContain("ingressClassName");
			expect(prompt).toContain("hasLoadBalancerAddress");
			expect(prompt).toContain("目标 Service");
			expect(prompt).toContain("入口未核实");
			expect(prompt).toContain("release_secret_check");
		}
		expect(SUBAGENT_PROMPTS.code_inspector).toContain("仓库域名只作线索");
		expect(SUBAGENT_PROMPTS.code_inspector).not.toContain("release_secret_check");
	});

	it("主协调和代码核查明确区分本 MR 增量缺陷与全站存量配置现状,不将存量全局问题转嫁为拦截", () => {
		expect(SYSTEM_PROMPT).toContain("存量全局问题不转嫁给业务 MR");
		expect(SYSTEM_PROMPT).toContain("全局模拟登录开关");
		expect(SYSTEM_PROMPT).toContain("不得仅因「新增了接口使存量问题多了一个可调目标」就判为加重并拦截");
		expect(SUBAGENT_PROMPTS.code_inspector).toContain("明确区分本 MR 新引入的缺陷与全站既有存量配置/网络现状");
	});

	it("主协调和代码核查明确不将本 MR 未改动的存量公共链路回显/透传及调用方自传签名地址回显判为拦截", () => {
		expect(SYSTEM_PROMPT).toContain("存量公共链路行为不转嫁给业务 MR");
		expect(SYSTEM_PROMPT).toContain("泄露服务端密钥/内部令牌/他人凭据");
		expect(SYSTEM_PROMPT).toContain("调用方自身传入的临时签名下载地址经既有入参字段原样回显");
		expect(SUBAGENT_PROMPTS.code_inspector).toContain("本 MR 未改动的公共框架/上下游既有回显透传行为");
	});

	it("主协调系统提示明确区分「源分支混入 test 提交」与「功能分支向 test 提测合入」,禁止反向误拦", () => {
		expect(SYSTEM_PROMPT).toContain("源分支混入 test 提交(从 test 拉出或反向 merge 了 test)");
		expect(SYSTEM_PROMPT).toContain("是否混入 test 提交以系统确定性硬检查为准");
		expect(SYSTEM_PROMPT).toContain("不得因源分支曾合并到 test 而拦截");
	});

	describe("重新检查", () => {
		/** 第一次分析报一条拦截检查,之后按正常脚本分析 */
		const blockFirstAnalysis = () => {
			let blockOnce = true;
			const agent = scriptedAgent(calls);
			return async (run: StageRun) => {
				const report = run.tools.find((tool) => tool.name === "release_report_analysis");
				if (report && blockOnce) {
					blockOnce = false;
					await (report.execute as unknown as (id: string, params: unknown) => Promise<unknown>)("call-1", {
						summary: "代码评审意见未解决",
						jobs: [{ name: "deploy-submit-a", recommended: true, reason: "改动在 a" }],
						checks: [{ level: "block", text: "代码评审意见未解决" }],
						risks: [],
						postActions: [],
					});
					return;
				}
				await agent(run);
			};
		};

		it("已拦截时作者和审批人都可勾重新检查按当前提交重跑;无关成员被拒绝", async () => {
			const orch = orchestrator(fakeSandbox(), undefined, { runStage: blockFirstAnalysis() });
			await openAndAnalyze(orch);
			expect(state(1)?.status).toBe("blocked");
			expect(gitlab.mr(1).description).toContain("<!-- ra:recheck -->");

			await tickAs(orch, 1, 8, "recheck", true);
			expect(state(1)?.status).toBe("blocked");
			expect(state(1)?.result).toContain("只有 MR 作者、白名单成员或审批人可以重新检查");

			await tickAs(orch, 1, AUTHOR, "recheck", true);
			expect(state(1)?.status).toBe("pending_confirm");
			expect(state(1)?.analyzedSha).toBe("sha1");
			expect(gitlab.mr(1).description).not.toContain("<!-- ra:recheck -->");
		});

		it("已驳回时只有审批人可勾重新检查;作者勾重新检查被拒绝,审批人重查后覆盖驳回回到待确认", async () => {
			const orch = orchestrator();
			await openAndAnalyze(orch);
			await tickAs(orch, 1, APPROVER, "reject", true);
			expect(state(1)?.status).toBe("rejected");

			await tickAs(orch, 1, AUTHOR, "recheck", true);
			expect(state(1)?.status).toBe("rejected");
			expect(state(1)?.result).toContain("已驳回状态只有审批人可以重新检查");

			await tickAs(orch, 1, APPROVER, "recheck", true);
			expect(state(1)?.status).toBe("pending_confirm");
			expect(state(1)?.confirmed).toBeUndefined();
		});

		it("对话通道 release_recheck:已拦截时作者可触发完整重跑,已驳回时作者仍被代码守卫拒绝", async () => {
			let blockOnce = true;
			let rejectError: unknown;
			const orch = orchestrator(fakeSandbox(), undefined, {
				runStage: async (run) => {
					if (run.session.stage === "analyze") {
						const report = run.tools.find((t) => t.name === "release_report_analysis");
						await (report?.execute as unknown as (id: string, params: unknown) => Promise<unknown>)("c-an", {
							summary: blockOnce ? "首次拦截" : "重查通过",
							jobs: [{ name: "deploy-submit-a", recommended: true, reason: "改动在 a" }],
							checks: blockOnce ? [{ level: "block", text: "首次拦截" }] : [{ level: "ok", text: "检查通过" }],
							risks: [],
							postActions: [],
						});
						blockOnce = false;
						return;
					}
					if (run.session.stage === "chat") {
						const recheck = run.tools.find((t) => t.name === "release_recheck");
						const reply = run.tools.find((t) => t.name === "release_reply");
						try {
							await (recheck?.execute as unknown as (id: string, params: unknown) => Promise<unknown>)("c-re", {
								reason: "环境已处理请重查",
							});
						} catch (error) {
							rejectError = error;
						}
						await (reply?.execute as unknown as (id: string, params: unknown) => Promise<unknown>)("c-rep", {
							message: "已处理",
						});
					}
				},
			});

			await openAndAnalyze(orch);
			expect(state(1)?.status).toBe("blocked");

			// 已拦截时作者经对话调用 release_recheck 触发完整重查,通过后回到待确认
			await orch.onNoteEvent(
				{
					object_kind: "note",
					user: { id: AUTHOR, name: "作者" },
					project: { path_with_namespace: PROJECT },
					merge_request: { iid: 1, target_branch: "prod" },
					object_attributes: { id: 9101, noteable_type: "MergeRequest", note: "/ra 请重新检查", system: false },
				},
				"u-chat-recheck-blocked",
			);
			await orch.idle();
			expect(rejectError).toBeUndefined();
			expect(state(1)?.status).toBe("pending_confirm");

			// 已驳回时作者经对话调用 release_recheck 仍被代码守卫拒绝
			await tickAs(orch, 1, APPROVER, "reject", true);
			expect(state(1)?.status).toBe("rejected");
			await orch.onNoteEvent(
				{
					object_kind: "note",
					user: { id: AUTHOR, name: "作者" },
					project: { path_with_namespace: PROJECT },
					merge_request: { iid: 1, target_branch: "prod" },
					object_attributes: { id: 9102, noteable_type: "MergeRequest", note: "/ra 请重新检查", system: false },
				},
				"u-chat-recheck-rejected",
			);
			await orch.idle();
			expect(String(rejectError)).toContain("当前提交处于已驳回状态");
			expect(state(1)?.status).toBe("rejected");
		});
	});

	it("完整一单:分析 → 确认 → 批准 → 合并 → 只点已选 job → 完成并给工单打标", async () => {
		const orch = orchestrator();
		await openAndAnalyze(orch);
		expect(state(1)).toMatchObject({ status: "pending_confirm", jobs: { selected: ["deploy-submit-a"] } });
		expect(state(1)?.jobs.all).toEqual(["deploy-submit-a", "deploy-submit-b"]);
		expect(gitlab.mr(1).labels).toEqual([config.labels.pending_confirm]);
		expect(gitlab.mr(1).description).toContain("## 发布范围");

		await tickAs(orch, 1, AUTHOR, "confirm", true);
		expect(state(1)?.status).toBe("pending_approval");
		expect(sent.at(-1)?.atUserIds).toEqual(["ding-approver"]);

		await tickAs(orch, 1, APPROVER, "approve", true);
		expect(gitlab.merges).toEqual([{ iid: 1, sha: "sha1" }]);
		expect(gitlab.plays).toEqual(["deploy-submit-a"]);
		expect(state(1)?.status).toBe("done");
		expect(gitlab.mr(1).labels).toEqual([config.labels.done]);
		expect(gitlab.issueLabels).toEqual([{ project: "g/workorders", iid: 588, labels: ["₆🚀 已上线"] }]);
		const done = sent.at(-1);
		expect(done?.atUserIds).toEqual(["ding-author", "ding-approver"]);
		expect(done?.text).toContain("发起补缺批次");
	});

	it("面板记录进入当前状态的时间与合并时刻;上线单快照随写回更新,内容不变不重写", async () => {
		let clock = Date.parse("2026-12-12T02:00:00.000Z");
		const saved: Array<{ project: string; release: ReleaseOverview }> = [];
		const orch = orchestrator(fakeSandbox(), undefined, {
			now: () => new Date(clock),
			archive: {
				async save(project, release) {
					saved.push({ project, release });
				},
			},
		});
		await openAndAnalyze(orch);
		expect(state(1)?.since).toBe("2026-12-12T02:00:00.000Z");

		clock += 60_000;
		await tickAs(orch, 1, AUTHOR, "confirm", true);
		expect(state(1)?.since).toBe("2026-12-12T02:01:00.000Z");
		const confirmed = saved.at(-1)?.release;
		expect(confirmed).toMatchObject({
			status: "pending_approval",
			approvers: ["审批人"],
			next: "审批人可在 GitLab MR 面板或钉钉卡片中批准或驳回。",
			analysis: { summary: "只改了 a", risks: ["注意配置"] },
		});
		// 概览经过同样的内容时不重复写
		const before = saved.length;
		await orch.overview();
		expect(saved).toHaveLength(before);

		clock += 60_000;
		await tickAs(orch, 1, APPROVER, "approve", true);
		expect(state(1)).toMatchObject({ status: "done", mergedAt: "2026-12-12T02:02:00.000Z" });
		expect(saved.at(-1)).toMatchObject({
			project: PROJECT,
			release: { iid: 1, status: "done", mergedAt: "2026-12-12T02:02:00.000Z", next: "上线完成。" },
		});
	});

	it("拦截时记下依据所在的会话与工具调用;重新检查后回到待确认时清掉", async () => {
		let sessions = 0;
		const agent = scriptedAgent(calls);
		const runStage = async (run: StageRun) => {
			run.onBegin?.(`sess-${++sessions}`);
			const block = run.tools.find((tool) => tool.name === "release_block");
			if (block && run.tools.some((tool) => tool.name === "release_merge")) {
				await (block.execute as unknown as (id: string, params: unknown) => Promise<unknown>)("call-9", {
					reason: "生产缺少必填配置",
				});
				return;
			}
			await agent(run);
		};
		const orch = orchestrator(fakeSandbox(), undefined, { runStage });
		await openAndAnalyze(orch);
		await tickAs(orch, 1, AUTHOR, "confirm", true);
		await tickAs(orch, 1, APPROVER, "approve", true);
		expect(state(1)).toMatchObject({ status: "blocked", evidence: { sessionId: "sess-2", toolCallId: "call-9" } });
		const [group] = await orch.overview();
		expect(group?.releases[0]).toMatchObject({
			status: "blocked",
			evidence: { sessionId: "sess-2", toolCallId: "call-9" },
			next: "请作者处理后推新提交,会重新分析;作者、白名单成员或审批人也可以在面板勾「重新检查」。",
		});

		await tickAs(orch, 1, APPROVER, "recheck", true);
		expect(state(1)?.status).toBe("pending_confirm");
		expect(state(1)?.evidence).toBeUndefined();
	});

	it("分析带拦截项时依据记在分析那次上报上", async () => {
		const runStage = async (run: StageRun) => {
			run.onBegin?.("sess-analyze");
			const report = run.tools.find((tool) => tool.name === "release_report_analysis");
			await (report?.execute as unknown as (id: string, params: unknown) => Promise<unknown>)("call-report", {
				summary: "删除了在用接口",
				jobs: [{ name: "deploy-submit-a", recommended: true, reason: "改动在 a" }],
				checks: [{ level: "block", text: "删除了在用接口" }],
				risks: [],
				postActions: [],
			});
		};
		await openAndAnalyze(orchestrator(fakeSandbox(), undefined, { runStage }));
		expect(state(1)).toMatchObject({
			status: "blocked",
			evidence: { sessionId: "sess-analyze", toolCallId: "call-report" },
		});
	});

	it("非审批人勾选批准被拒绝,不会合并", async () => {
		const orch = orchestrator();
		await openAndAnalyze(orch);
		await tickAs(orch, 1, AUTHOR, "confirm", true);
		await tickAs(orch, 1, AUTHOR, "approve", true);
		expect(state(1)?.status).toBe("pending_approval");
		expect(state(1)?.result).toContain("只有审批人可以批准");
		expect(gitlab.merges).toEqual([]);
	});

	it("批准后源分支有新提交时不合并,退回待确认", async () => {
		const orch = orchestrator();
		await openAndAnalyze(orch);
		await tickAs(orch, 1, AUTHOR, "confirm", true);
		const mr = gitlab.mr(1);
		const previous = mr.description;
		mr.description = tick(previous, "approve", true);
		await orch.onMergeRequestEvent(mrPayload(1, APPROVER, { previous, current: mr.description }), "evt-approve");
		// 审批事件已处理、上线还没开始时推了新提交
		mr.sha = "sha2";
		await orch.idle();
		expect(gitlab.merges).toEqual([]);
		expect(state(1)?.status).toBe("pending_confirm");
		expect(state(1)?.approved).toBeUndefined();
	});

	it("源分支合入过 test 时拦截并通知提单人", async () => {
		const orch = orchestrator(fakeSandbox({ testCommits: "c1\n" }));
		await openAndAnalyze(orch);
		expect(state(1)?.status).toBe("blocked");
		expect(state(1)?.analysis.checks.find((check) => check.level === "block")?.text).toContain("混入 test 分支提交");
		expect(sent.at(-1)?.atUserIds).toEqual(["ding-author"]);
		await tickAs(orch, 1, AUTHOR, "confirm", true);
		expect(state(1)?.status).toBe("blocked");
	});

	it("只读试运行:面板没有批准选项,勾选被拒绝", async () => {
		config = { ...config, features: { execute: false } };
		const orch = orchestrator();
		await openAndAnalyze(orch);
		expect(gitlab.mr(1).description).not.toContain("<!-- ra:approve -->");
		expect(gitlab.mr(1).description).toContain("只读试运行");
		// 组员手动在描述里加一个勾选框也不会被受理
		const mr = gitlab.mr(1);
		const previous = mr.description;
		mr.description = previous.replace(
			"<!-- release-agent:state",
			"- [x] 确认 <!-- ra:confirm -->\n<!-- release-agent:state",
		);
		await orch.onMergeRequestEvent(mrPayload(1, AUTHOR, { previous, current: mr.description }), "evt-shadow");
		await orch.idle();
		expect(state(1)?.status).toBe("pending_confirm");
		expect(state(1)?.result).toContain("只读试运行");
	});

	it("重启后从 MR 恢复:已合并、已点 job 的单子不会重复合并或点 job", async () => {
		const mr = gitlab.mr(1);
		mr.state = "merged";
		mr.mergeCommitSha = "merge-1";
		const pipeline = gitlab.addPipeline("merge-1");
		const child = gitlab.children.get(pipeline.id) as number;
		const jobs = gitlab.jobs.get(child) as Job[];
		for (const job of jobs) if (job.name.endsWith("-a")) job.status = "success";
		const submitA = jobs.find((job) => job.name === "deploy-submit-a") as Job;
		const deploying = sampleState({
			status: "deploying",
			confirmed: { userId: AUTHOR, at: "x", sha: "sha1" },
			approved: { userId: APPROVER, at: "x", sha: "sha1", eventUuid: "e" },
			mergeCommitSha: "merge-1",
			pipelineId: pipeline.id,
			played: { "deploy-submit-a": submitA.id },
		});
		mr.description = replacePanel(
			mr.description,
			renderPanel(deploying, { authorName: "作者", executeEnabled: true }, KEY),
		);
		mr.labels = [config.labels.in_progress];

		const orch = orchestrator();
		await orch.reconcile();
		await orch.idle();
		expect(gitlab.merges).toEqual([]);
		expect(gitlab.plays).toEqual([]);
		expect(state(1)?.status).toBe("done");
	});

	it("最新 prod 流水线不包含本次合并时不点 job", async () => {
		const orch = orchestrator(fakeSandbox({ ancestor: false }));
		await openAndAnalyze(orch);
		await tickAs(orch, 1, AUTHOR, "confirm", true);
		// 合并后又有一条不包含本次合并的流水线排在最前(模拟异常的流水线顺序)
		const merge = gitlab.mergeMergeRequest.bind(gitlab);
		gitlab.mergeMergeRequest = async (project, iid, sha) => {
			const result = await merge(project, iid, sha);
			gitlab.addPipeline("unrelated-sha");
			return result;
		};
		await tickAs(orch, 1, APPROVER, "approve", true);
		expect(gitlab.merges).toEqual([{ iid: 1, sha: "sha1" }]);
		expect(gitlab.plays).toEqual([]);
		expect(state(1)?.status).toBe("failed");
		expect(sent.at(-1)?.atUserIds).toEqual(["ding-approver"]);
	});

	it("篡改状态标记伪造批准不会触发上线", async () => {
		const orch = orchestrator();
		await openAndAnalyze(orch);
		const mr = gitlab.mr(1);
		const previous = mr.description;
		const forged = sampleState({
			status: "queued",
			approved: { userId: APPROVER, at: "x", sha: "sha1", eventUuid: "forged" },
			sequence: 99,
		});
		mr.description = replacePanel(
			previous,
			renderPanel(forged, { authorName: "作者", executeEnabled: true }, "wrong-key"),
		);
		await orch.onMergeRequestEvent(mrPayload(1, AUTHOR, { previous, current: mr.description }), "evt-forge");
		await orch.reconcile();
		await orch.idle();
		expect(gitlab.merges).toEqual([]);
		expect(state(1)?.status).toBe("pending_confirm");
	});

	it("CHK-001:合并后子流水线延迟生成时继续等待,最终正常上线", async () => {
		gitlab.childDelayPolls = 3;
		const orch = orchestrator();
		await openAndAnalyze(orch);
		await tickAs(orch, 1, AUTHOR, "confirm", true);
		await tickAs(orch, 1, APPROVER, "approve", true);
		expect(gitlab.plays).toEqual(["deploy-submit-a"]);
		expect(state(1)?.status).toBe("done");
	});

	it("CHK-002:多个 job 逐个上线,全部通过后才完成", async () => {
		const orch = orchestrator();
		await openAndAnalyze(orch);
		await tickAs(orch, 1, AUTHOR, "job:deploy-submit-b", true);
		await tickAs(orch, 1, AUTHOR, "confirm", true);
		await tickAs(orch, 1, APPROVER, "approve", true);
		expect(gitlab.plays).toEqual(["deploy-submit-a", "deploy-submit-b"]);
		expect(calls.filter((call) => call === "release_play_jobs")).toHaveLength(1);
		expect(state(1)?.status).toBe("done");
	});

	it("CHK-002:第一个 job 部署校验失败时停止,后续 job 不再点击", async () => {
		gitlab.verifyFails.add("deploy-verify-a");
		const orch = orchestrator();
		await openAndAnalyze(orch);
		await tickAs(orch, 1, AUTHOR, "job:deploy-submit-b", true);
		await tickAs(orch, 1, AUTHOR, "confirm", true);
		await tickAs(orch, 1, APPROVER, "approve", true);
		expect(gitlab.plays).toEqual(["deploy-submit-a"]);
		expect(state(1)?.status).toBe("failed");
		expect(state(1)?.result).toContain("未点击的 job:deploy-submit-b");
		expect(sent.at(-1)?.atUserIds).toEqual(["ding-approver"]);
	});

	it("CHK-003:审批人驳回后进入复盘", async () => {
		const orch = orchestrator();
		await openAndAnalyze(orch);
		await tickAs(orch, 1, AUTHOR, "confirm", true);
		await tickAs(orch, 1, APPROVER, "reject", true);
		expect(state(1)?.status).toBe("rejected");
		expect(sent.at(-1)?.atUserIds).toEqual(["ding-author"]);
		expect(calls).toContain("retro");
	});

	it("CHK-004:发通知期间作者改了描述,写回面板后作者的修改仍在", async () => {
		const orch = orchestrator(fakeSandbox(), (message) => {
			if (message.title.includes("待审批")) gitlab.mr(1).description += "\n\n作者补充:需要先执行 SQL";
		});
		await openAndAnalyze(orch);
		await tickAs(orch, 1, AUTHOR, "confirm", true);
		expect(state(1)?.status).toBe("pending_approval");
		expect(gitlab.mr(1).description).toContain("作者补充:需要先执行 SQL");
	});

	it("只读试运行:检查不通过也只写面板,不在群里发通知", async () => {
		config = { ...config, features: { execute: false } };
		const orch = orchestrator(fakeSandbox({ testCommits: "c1\n" }));
		await openAndAnalyze(orch);
		expect(state(1)?.status).toBe("blocked");
		expect(gitlab.mr(1).labels).toEqual([config.labels.blocked]);
		expect(sent).toEqual([]);
	});

	it("草稿 MR 不写面板,转为正式 MR 后由对账补做分析", async () => {
		gitlab.mr(1).draft = true;
		const orch = orchestrator();
		await openAndAnalyze(orch);
		await orch.reconcile();
		await orch.idle();
		expect(state(1)).toBeUndefined();
		expect(gitlab.mr(1).labels).toEqual([]);
		gitlab.mr(1).draft = false;
		await orch.reconcile();
		await orch.idle();
		expect(state(1)?.status).toBe("pending_confirm");
	});

	it("FBK-002:重启恢复时按批准时间而不是 MR 更新时间排队", async () => {
		const template = structuredClone(gitlab.mr(1));
		const queued = (iid: number, at: string): MergeRequest => {
			const approvedState = sampleState({
				status: "queued",
				confirmed: { userId: AUTHOR, at, sha: `sha-${iid}` },
				approved: { userId: APPROVER, at, sha: `sha-${iid}`, eventUuid: `e-${iid}` },
				analyzedSha: `sha-${iid}`,
			});
			return {
				...structuredClone(template),
				iid,
				sha: `sha-${iid}`,
				description: renderPanel(approvedState, { authorName: "作者", executeEnabled: true }, KEY),
				labels: [config.labels.in_progress],
			};
		};
		gitlab.mrs.clear();
		// 列表顺序里 MR 3 在前,但 MR 2 先获批准
		gitlab.mrs.set(3, queued(3, "2026-12-11T03:00:00.000Z"));
		gitlab.mrs.set(2, queued(2, "2026-12-11T02:00:00.000Z"));
		const orch = orchestrator();
		await orch.reconcile();
		await orch.idle();
		expect(gitlab.merges.map((merge) => merge.iid)).toEqual([2, 3]);
	});

	describe("等待与定时(R17)", () => {
		const START = Date.parse("2026-12-11T02:00:00.000Z");
		let clock: number;
		let ready: number;
		let checks: string[];

		/** 已批准等待上线的 MR(批准时间早于合批窗口) */
		const queuedMr = (iid: number): MergeRequest => {
			const at = "2026-12-11T01:00:00.000Z";
			const approvedState = sampleState({
				status: "queued",
				analyzedSha: `sha-${iid}`,
				confirmed: { userId: AUTHOR, at, sha: `sha-${iid}` },
				approved: { userId: APPROVER, at, sha: `sha-${iid}`, eventUuid: `e-${iid}` },
			});
			return {
				...structuredClone(gitlab.mr(1)),
				iid,
				sha: `sha-${iid}`,
				description: renderPanel(approvedState, { authorName: "作者", executeEnabled: true }, KEY),
				labels: [config.labels.in_progress],
			};
		};
		/** 检查命令 check-ready 的退出码由 ready 决定,其余命令沿用默认沙箱 */
		const sandbox: Sandbox = {
			...fakeSandbox(),
			async exec(command, cwd, timeout) {
				if (command !== "check-ready") return fakeSandbox().exec(command, cwd, timeout);
				checks.push(command);
				return { exitCode: ready, output: "还有 1 个长任务在跑", timedOut: false };
			},
		};
		const execute = (tool: AgentTool, params: unknown) =>
			(tool.execute as unknown as (id: string, params: unknown) => Promise<unknown>)("call-1", params);
		/** 第一次出现 marker 工具的会话(release_merge 为合并前,release_play_jobs 为点 job 前)调用 first,之后照常上线 */
		const firstSession = (marker: string, first: (tools: Map<string, AgentTool>) => Promise<void>) => {
			const agent = scriptedAgent(calls);
			let done = false;
			return async (run: StageRun) => {
				if (!done && run.tools.some((tool) => tool.name === marker)) {
					done = true;
					await first(new Map(run.tools.map((tool) => [tool.name, tool])));
					return;
				}
				await agent(run);
			};
		};
		const round = async (orch: Orchestrator) => {
			await orch.reconcile();
			await orch.idle();
		};

		beforeEach(() => {
			clock = START;
			ready = 1;
			checks = [];
			gitlab.mrs.set(2, queuedMr(2));
			gitlab.mrs.delete(1);
		});

		it("条件未满足时按间隔再查且不改面板,满足后继续合并上线;重启后从面板恢复等待", async () => {
			const runStage = firstSession("release_merge", async (tools) => {
				await execute(tools.get("release_wait_until") as AgentTool, {
					command: "check-ready",
					intervalMinutes: 5,
					timeoutMinutes: 30,
					reason: "等长任务跑完",
				});
			});
			const deps = { now: () => new Date(clock), runStage };
			let orch = orchestrator(sandbox, undefined, deps);
			await round(orch);
			expect(state(2)).toMatchObject({
				status: "deferred",
				deferUntil: "2026-12-11T02:05:00.000Z",
				wait: { command: "check-ready", intervalMinutes: 5, deadline: "2026-12-11T02:30:00.000Z", reason: "等长任务跑完" },
			});
			expect(gitlab.mr(2).description).toContain("上线状态:⏳ 等待条件");
			expect(sent.find((message) => message.title.includes("已推迟"))?.text).toContain("等长任务跑完");
			expect(checks).toEqual([]);

			clock = START + 5 * 60_000;
			await round(orch);
			expect(checks).toHaveLength(1);
			const description = gitlab.mr(2).description;
			clock = START + 6 * 60_000;
			await round(orch);
			expect(checks).toHaveLength(1);
			expect(gitlab.mr(2).description).toBe(description);

			// 重启后内存里的下次检查时间丢失:按面板里的等待条件立即检查一次
			ready = 0;
			orch = orchestrator(sandbox, undefined, deps);
			await round(orch);
			expect(checks).toHaveLength(2);
			expect(gitlab.merges.map((merge) => merge.iid)).toEqual([2]);
			expect(state(2)?.status).toBe("done");
			expect(state(2)?.wait).toBeUndefined();
		});

		it("运行状态概览只给等待原因和最晚时间,不给检查命令;面板结果行变化推送到实时事件", async () => {
			const runStage = firstSession("release_merge", async (tools) => {
				await execute(tools.get("release_wait_until") as AgentTool, {
					command: "check-ready --token=$GITLAB_READ_TOKEN",
					intervalMinutes: 5,
					timeoutMinutes: 30,
					reason: "等长任务跑完",
				});
			});
			const panels: Array<{ iid: number; status: string; result: string }> = [];
			const orch = orchestrator(sandbox, undefined, {
				now: () => new Date(clock),
				runStage,
				activity: { publishPanel: (change) => panels.push(change) },
			});
			await round(orch);
			const [sprite] = await orch.overview();
			expect(sprite?.releases).toEqual([
				expect.objectContaining({
					iid: 2,
					status: "deferred",
					active: true,
					wait: { reason: "等长任务跑完", deadline: "2026-12-11T02:30:00.000Z" },
				}),
			]);
			expect(JSON.stringify(sprite)).not.toContain("check-ready");
			expect(panels.at(-1)).toMatchObject({ iid: 2, status: "deferred" });
			expect(panels.at(-1)?.result).toContain("等待条件:等长任务跑完");
		});

		it("到最晚时间仍不满足:上线失败并通知审批人,不合并", async () => {
			const runStage = firstSession("release_merge", async (tools) => {
				await execute(tools.get("release_wait_until") as AgentTool, {
					command: "check-ready",
					intervalMinutes: 5,
					timeoutMinutes: 10,
					reason: "等长任务跑完",
				});
			});
			const orch = orchestrator(sandbox, undefined, { now: () => new Date(clock), runStage });
			await round(orch);
			clock = START + 5 * 60_000;
			await round(orch);
			expect(state(2)?.status).toBe("deferred");
			clock = START + 11 * 60_000;
			await round(orch);
			expect(checks).toHaveLength(2);
			expect(state(2)?.status).toBe("failed");
			expect(state(2)?.result).toContain("仍未满足:等长任务跑完");
			expect(state(2)?.result).toContain("还有 1 个长任务在跑");
			expect(sent.find((message) => message.title.includes("上线失败"))?.atUserIds).toEqual(["ding-approver"]);
			expect(gitlab.merges).toEqual([]);
		});

		it("点 job 前登记等待:整批推迟、已合并不重复合并,满足后点 job 上线", async () => {
			const runStage = firstSession("release_play_jobs", async (tools) => {
				await execute(tools.get("release_wait_until") as AgentTool, {
					command: "check-ready",
					intervalMinutes: 2,
					timeoutMinutes: 60,
					reason: "等底座先发布",
				});
			});
			const orch = orchestrator(sandbox, undefined, { now: () => new Date(clock), runStage });
			await round(orch);
			expect(gitlab.merges.map((merge) => merge.iid)).toEqual([2]);
			expect(state(2)).toMatchObject({ status: "deferred", mergeCommitSha: "merge-2", wait: { reason: "等底座先发布" } });
			expect(gitlab.plays).toEqual([]);

			ready = 0;
			clock = START + 2 * 60_000;
			await round(orch);
			expect(gitlab.merges).toHaveLength(1);
			expect(gitlab.plays).toEqual(["deploy-submit-a"]);
			expect(state(2)?.status).toBe("done");
		});

		it("推迟到指定时间:时间不合法时报错让 agent 修正,到点前不执行,到点后继续", async () => {
			const errors: string[] = [];
			const runStage = firstSession("release_merge", async (tools) => {
				const deferUntil = tools.get("release_defer_until") as AgentTool;
				for (const at of [
					"今晚八点",
					"2026-12-11T09:00:00+08:00",
					"2026-12-15T12:00:00+08:00",
					"2026-12-11T12:00:00+08:00",
				]) {
					try {
						await execute(deferUntil, { at, reason: "业务要求晚上再上" });
						break;
					} catch (error) {
						errors.push(error instanceof Error ? error.message : String(error));
					}
				}
			});
			const orch = orchestrator(sandbox, undefined, { now: () => new Date(clock), runStage });
			await round(orch);
			expect(errors).toEqual([
				"at 不是合法时间,请用带时区的 ISO 8601,如 2026-12-11T20:00:00+08:00",
				"at 必须晚于当前时间",
				"最多推迟到 72 小时以后",
			]);
			expect(state(2)).toMatchObject({ status: "deferred", deferUntil: "2026-12-11T04:00:00.000Z" });
			expect(state(2)?.wait).toBeUndefined();
			expect(state(2)?.result).toContain("推迟到 12-11 12:00:业务要求晚上再上");

			clock = Date.parse("2026-12-11T03:59:00.000Z");
			await round(orch);
			expect(gitlab.merges).toEqual([]);
			clock = Date.parse("2026-12-11T04:00:00.000Z");
			await round(orch);
			expect(gitlab.merges.map((merge) => merge.iid)).toEqual([2]);
			expect(state(2)?.status).toBe("done");
		});

		it("推迟带可选 recovery 时拆分展示在面板、概览与钉钉通知,压平换行并去重,恢复后自动清空", async () => {
			const runStage = firstSession("release_merge", async (tools) => {
				const defer = tools.get("release_defer") as AgentTool;
				await execute(defer, {
					minutes: 10,
					reason: "缺 Chat ASR 生产配置\n且平台 !1112 未部署",
					recovery: "将生产配置改为 300000ms/7400000B/75s\n并等平台 !1112 生效",
				});
			});
			const orch = orchestrator(sandbox, undefined, { now: () => new Date(clock), runStage });
			await round(orch);

			expect(state(2)).toMatchObject({
				status: "deferred",
				recovery: "将生产配置改为 300000ms/7400000B/75s 并等平台 !1112 生效",
			});
			expect(state(2)?.result).toContain("推迟 10 分钟:缺 Chat ASR 生产配置 且平台 !1112 未部署");
			expect(gitlab.mr(2).description).toContain("> 恢复条件:将生产配置改为 300000ms/7400000B/75s 并等平台 !1112 生效");
			const deferredNotice = sent.find((message) => message.title.includes("已推迟"))?.text ?? "";
			expect(deferredNotice).toContain("- 推迟 10 分钟:缺 Chat ASR 生产配置 且平台 !1112 未部署");
			expect(deferredNotice).toContain("- 恢复条件:将生产配置改为 300000ms/7400000B/75s 并等平台 !1112 生效");

			const [sprite] = await orch.overview();
			expect(sprite?.releases[0]).toMatchObject({
				iid: 2,
				status: "deferred",
				recovery: "将生产配置改为 300000ms/7400000B/75s 并等平台 !1112 生效",
			});

			// 推迟到点恢复并上线后,recovery 必须清空
			clock = START + 10 * 60_000;
			await round(orch);
			expect(state(2)?.status).toBe("done");
			expect(state(2)?.recovery).toBeUndefined();
			expect(gitlab.mr(2).description).not.toContain("> 恢复条件:");
		});

		it("recovery 与 reason 完全重复时自动省略,不重复展示", async () => {
			const runStage = firstSession("release_merge", async (tools) => {
				const deferUntil = tools.get("release_defer_until") as AgentTool;
				await execute(deferUntil, {
					at: "2026-12-11T12:00:00+08:00",
					reason: "等平台 !1112 部署生效",
					recovery: "等平台 !1112 部署生效",
				});
			});
			const orch = orchestrator(sandbox, undefined, { now: () => new Date(clock), runStage });
			await round(orch);

			expect(state(2)?.status).toBe("deferred");
			expect(state(2)?.recovery).toBeUndefined();
			expect(gitlab.mr(2).description).not.toContain("> 恢复条件:");
		});
	});

	describe("滚动发布卡 Pending 策略自愈与自动恢复(R18)", () => {
		const NOW = Date.parse("2026-12-11T02:00:00.000Z");
		let snapshots: number;
		let strategyCalls: StrategyChange[];
		let liveStrategy: DeploymentStrategy;
		let snapshotError: Error | undefined;
		let setStrategyError: Error | ((change: StrategyChange, attempt: number) => Error | undefined) | undefined;
		let strategyAttempt: number;

		const pod = (
			name: string,
			owner: string,
			tag: string,
			phase: string,
			createdAt: string,
			extra: Partial<PodSummary> = {},
		): PodSummary => ({
			name,
			phase,
			ready: phase === "Running" ? "1/1" : "0/1",
			restarts: 0,
			images: [`ai-acme-workflow:prod-${tag}-202612110958`],
			createdAt,
			deleting: false,
			owner: `ReplicaSet/${owner}`,
			reasons: phase === "Pending" ? ["PodScheduled:Unschedulable 0/13 nodes are available: 13 Insufficient memory."] : [],
			...extra,
		});
		let customSnapshot: ((pollIndex: number) => Promise<RolloutSnapshot>) | undefined;
		let beforeSetStrategyHook: ((change: StrategyChange) => Promise<void>) | undefined;
		const ack: AckReader = {
			async get() {
				return "{}";
			},
			async secretCheck() {
				return "{}";
			},
			async rolloutSnapshot() {
				snapshots++;
				if (snapshotError) throw snapshotError;
				if (customSnapshot) return customSnapshot(snapshots);
				// 默认模拟完整两轮滚动:poll 1 切 0/1;poll 2 旧 #1 排流后新 #1 Ready + 新 #2 Pending;poll 3 新版 2/2 Ready
				if (snapshots >= 3) {
					return {
						replicas: 2,
						strategy: liveStrategy,
						pods: [
							pod("new-1", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:55:00Z"),
							pod("new-2", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:57:00Z"),
						],
					};
				}
				if (snapshots === 2 && strategyCalls.length > 0) {
					return {
						replicas: 2,
						strategy: liveStrategy,
						pods: [
							pod("new-1", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:55:00Z"),
							pod("old-2", "ai-acme-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:10:00Z", {
								deleting: true,
								ready: "0/1",
							}),
							pod("new-2", "ai-acme-workflow-7c9d", "merge-2", "Pending", "2026-12-11T01:58:00Z"),
						],
					};
				}
				return {
					replicas: 2,
					strategy: liveStrategy,
					pods: [
						pod("old-2", "ai-acme-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:10:00Z"),
						pod("old-1", "ai-acme-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:00:00Z"),
						pod("new-1", "ai-acme-workflow-7c9d", "merge-2", "Pending", "2026-12-11T01:55:00Z"),
					],
				};
			},
			async setStrategy(change, options) {
				if (beforeSetStrategyHook) await beforeSetStrategyHook(change);
				if (options?.beforeRun && !(await options.beforeRun())) return false;
				strategyAttempt++;
				const err = typeof setStrategyError === "function" ? setStrategyError(change, strategyAttempt) : setStrategyError;
				if (err) throw err;
				strategyCalls.push(change);
				liveStrategy = { type: "RollingUpdate", maxSurge: change.maxSurge, maxUnavailable: change.maxUnavailable };
				return true;
			},
		};
		const recovery = (job: string, execute = true) =>
			parseConfig({
				...baseConfig,
				features: { execute },
				ack: { script: "/opt/ack.py", cluster: "c1", namespaces: ["acme-ai"] },
				rolloutRecovery: [{ project: PROJECT, job, namespace: "acme-ai", deployment: "ai-acme-workflow" }],
			});
		const run = async (overrides: Partial<OrchestratorDeps> = {}) => {
			const orch = orchestrator(fakeSandbox(), undefined, { ack, now: () => new Date(NOW), ...overrides });
			await orch.reconcile();
			await orch.idle();
			return orch;
		};

		beforeEach(() => {
			snapshots = 0;
			strategyCalls = [];
			liveStrategy = { type: "RollingUpdate", maxSurge: 1, maxUnavailable: 0 };
			snapshotError = undefined;
			setStrategyError = undefined;
			strategyAttempt = 0;
			customSnapshot = undefined;
			beforeSetStrategyHook = undefined;
			gitlab.verifyDelayPolls = 2;
			const at = "2026-12-11T01:00:00.000Z";
			const queuedState = sampleState({
				status: "queued",
				analyzedSha: "sha-2",
				confirmed: { userId: AUTHOR, at, sha: "sha-2" },
				approved: { userId: APPROVER, at, sha: "sha-2", eventUuid: "e-2" },
			});
			gitlab.mrs.set(2, {
				...structuredClone(gitlab.mr(1)),
				iid: 2,
				sha: "sha-2",
				description: renderPanel(queuedState, { authorName: "作者", executeEnabled: true }, KEY),
				labels: [config.labels.in_progress],
			});
			gitlab.mrs.delete(1);
		});

		it("集成回归 1(完整两轮滚动自愈):卡 Unschedulable 临时切 0/1 → CI 提前绿灯继续等 2/2 就绪 → 条件恢复 1/0 → 观察完成", async () => {
			config = recovery("deploy-submit-a");
			let clock = NOW;
			await run({
				now: () => new Date(clock),
				sleep: async () => {
					clock += 60_000;
				},
				timings: { pollMs: 60_000, packageTimeoutMs: 600_000, deployTimeoutMs: 20 * 60_000 },
			});
			expect(strategyCalls).toEqual([
				{ namespace: "acme-ai", deployment: "ai-acme-workflow", maxSurge: 0, maxUnavailable: 1 },
				{ namespace: "acme-ai", deployment: "ai-acme-workflow", maxSurge: 1, maxUnavailable: 0 },
			]);
			expect(liveStrategy).toEqual({ type: "RollingUpdate", maxSurge: 1, maxUnavailable: 0 });
			expect(state(2)?.status).toBe("done");
			expect(state(2)?.rollout?.strategy).toMatchObject({
				original: { maxSurge: 1, maxUnavailable: 0 },
				temporary: { maxSurge: 0, maxUnavailable: 1 },
				pending: "new-1",
				appliedAt: "2026-12-11T02:00:00.000Z",
			});
			expect(state(2)?.rollout?.strategy?.restoredAt).toBeDefined();
			expect(gitlab.mr(2).description).toContain(
				"已临时调整 ai-acme-workflow 滚动策略为 maxSurge=0/maxUnavailable=1,并于",
			);
			expect(gitlab.mr(2).description).toContain("恢复为 1/0");
			const notice = sent.find((message) => message.title.includes("发布卡住已自动处理"));
			expect(notice?.atUserIds).toEqual(["ding-approver"]);
			expect(notice?.text).toContain("acme-ai/ai-acme-workflow");
		});

		it("没登记的 job 不读现场、不改策略", async () => {
			config = recovery("deploy-submit-b");
			await run();
			expect(snapshots).toBe(0);
			expect(strategyCalls).toEqual([]);
			expect(state(2)?.status).toBe("done");
		});

		it("常规首次部署读取现场失败保持既有 fail-open 降级,不影响部署校验", async () => {
			config = recovery("deploy-submit-a");
			snapshotError = new Error("Workbench 超时");
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			await run();
			warn.mockRestore();
			expect(strategyCalls).toEqual([]);
			expect(state(2)?.rollout).toBeUndefined();
			expect(state(2)?.status).toBe("done");
		});

		it("复现 !1148:CI verify 提前通过且旧 Pod 优雅退出中占资源 → 不切策略,等待新版 2/2 就绪后再进观察", async () => {
			config = recovery("deploy-submit-a");
			gitlab.verifyDelayPolls = 1;
			let clock = NOW;
			const descriptions: string[] = [];
			const update = gitlab.updateMergeRequest.bind(gitlab);
			gitlab.updateMergeRequest = async (project, iid, change) => {
				if (change.description) descriptions.push(change.description);
				await update(project, iid, change);
			};
			customSnapshot = async (poll) => {
				if (poll <= 3) {
					return {
						replicas: 2,
						strategy: liveStrategy,
						pods: [
							pod("new-1", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:58:00Z"),
							pod("new-2", "ai-acme-workflow-7c9d", "merge-2", "Pending", "2026-12-11T01:59:00Z"),
							pod("old-1", "ai-acme-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:00:00Z", {
								deleting: true,
								ready: "0/1",
							}),
							pod("old-2", "ai-acme-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:10:00Z"),
						],
					};
				}
				return {
					replicas: 2,
					strategy: liveStrategy,
					pods: [
						pod("new-1", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:58:00Z"),
						pod("new-2", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:59:00Z"),
						pod("old-2", "ai-acme-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:10:00Z", { deleting: true }),
					],
				};
			};
			await run({
				now: () => new Date(clock),
				sleep: async () => {
					clock += 60_000;
				},
				timings: { pollMs: 60_000, packageTimeoutMs: 600_000, deployTimeoutMs: 20 * 60_000 },
			});
			expect(snapshots).toBe(4);
			expect(strategyCalls).toEqual([]);
			const waitProgressWrites = descriptions.filter((text) =>
				text.includes("部署校验已通过,等待 acme-ai/ai-acme-workflow 新版副本就绪(1/2"),
			);
			expect(waitProgressWrites).toHaveLength(1);
			expect(state(2)?.status).toBe("done");
		});

		it("集成回归 2(复现 !1155 重试上线自愈):带历史 rollout.deleted 的失败单重试时,首轮读失败/inconclusive 绝不提前放行,自动切 0/1 并恢复 1/0 完成上线", async () => {
			config = recovery("deploy-submit-a");
			const pipeline = gitlab.addPipeline("merge-2", "success");
			const childId = gitlab.children.get(pipeline.id) as number;
			const childJobs = gitlab.jobs.get(childId) ?? [];
			const submitJob = childJobs.find((j) => j.name === "deploy-submit-a") as Job;
			const verifyJob = childJobs.find((j) => j.name === "deploy-verify-a") as Job;
			submitJob.status = "success";
			verifyJob.status = "success";

			const failedState = sampleState({
				status: "failed",
				analyzedSha: "sha-2",
				confirmed: { userId: AUTHOR, at: "2026-12-11T01:00:00.000Z", sha: "sha-2" },
				approved: { userId: APPROVER, at: "2026-12-11T01:00:00.000Z", sha: "sha-2", eventUuid: "e-2" },
				mergeCommitSha: "merge-2",
				pipelineId: pipeline.id,
				played: { "deploy-submit-a": submitJob.id },
				playedPipelines: { "deploy-submit-a": pipeline.id },
				rollout: {
					deployment: "ai-acme-workflow",
					deleted: [{ pod: "old-dw47q", pending: "new-w7694", at: "2026-12-11T01:55:00.000Z" }],
				},
				result: "❌ 超时仅 1/2 副本就绪",
			});
			const mr2 = gitlab.mr(2);
			mr2.state = "merged";
			mr2.mergeCommitSha = "merge-2";
			mr2.labels = [config.labels.failed];
			mr2.description = renderPanel(failedState, { authorName: "作者", executeEnabled: true }, KEY);

			let clock = NOW;
			customSnapshot = async (poll) => {
				// 首轮 Workbench 瞬态报错 + 次轮重建间隙 inconclusive:因重试单锁定了新版就绪守卫,绝不能提前放行
				if (poll === 1) throw new Error("Workbench 首轮超时");
				if (poll === 2) {
					return {
						replicas: 2,
						strategy: liveStrategy,
						pods: [pod("old-6d76q", "ai-acme-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:10:00Z")],
					};
				}
				// 第 3 轮看到 !1155 真实死锁态(1 新 Ready + 1 旧 Running + 1 新 Pending 满 2 分钟)→ 触发切 0/1
				if (strategyCalls.length === 0) {
					return {
						replicas: 2,
						strategy: liveStrategy,
						pods: [
							pod("new-w7694", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:54:00Z"),
							pod("old-6d76q", "ai-acme-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:10:00Z"),
							pod("new-dnvbl", "ai-acme-workflow-7c9d", "merge-2", "Pending", "2026-12-11T01:56:00Z"),
						],
					};
				}
				// 切 0/1 后 K8s 排流 old-6d76q 并调度 new-dnvbl 就绪
				return {
					replicas: 2,
					strategy: liveStrategy,
					pods: [
						pod("new-w7694", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:54:00Z"),
						pod("new-dnvbl", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:56:00Z"),
					],
				};
			};

			const orch = orchestrator(fakeSandbox(), undefined, {
				ack,
				now: () => new Date(clock),
				sleep: async () => {
					clock += 60_000;
				},
				timings: { pollMs: 60_000, packageTimeoutMs: 600_000, deployTimeoutMs: 20 * 60_000 },
			});
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			// 审批人在面板勾选「重试上线」
			const prevDesc = mr2.description;
			const checkedDesc = tick(prevDesc, "retry-deploy", true);
			mr2.description = checkedDesc;
			await orch.onMergeRequestEvent(
				mrPayload(2, APPROVER, { action: "update", previous: prevDesc, current: checkedDesc }),
				"evt-retry-1155",
			);
			await orch.idle();
			warn.mockRestore();

			expect(gitlab.plays).toEqual([]); // 不重复点击已成功的 submit job
			expect(strategyCalls).toEqual([
				{ namespace: "acme-ai", deployment: "ai-acme-workflow", maxSurge: 0, maxUnavailable: 1 },
				{ namespace: "acme-ai", deployment: "ai-acme-workflow", maxSurge: 1, maxUnavailable: 0 },
			]);
			expect(liveStrategy).toEqual({ type: "RollingUpdate", maxSurge: 1, maxUnavailable: 0 });
			expect(state(2)?.status).toBe("done");
			// 历史 deleted 审计记录完整保留,同时补齐新的 strategy 切换与恢复记录
			expect(state(2)?.rollout?.deleted).toEqual([
				{ pod: "old-dw47q", pending: "new-w7694", at: "2026-12-11T01:55:00.000Z" },
			]);
			expect(state(2)?.rollout?.strategy?.pending).toBe("new-dnvbl");
			expect(state(2)?.rollout?.strategy?.restoredAt).toBeDefined();
			expect(state(2)?.retryPackageOnDeploy).toBeUndefined();
		});

		it("集成回归 3(恢复遇瞬态失败、持续失败超时告警、以及外部已改写策略不覆盖)", async () => {
			// 3a: 2/2 就绪后首次恢复 1/0 抛错 → 留在轮询重试恢复成功后才进 observing → done
			config = recovery("deploy-submit-a");
			let clock = NOW;
			let restoreFailsLeft = 1;
			setStrategyError = (change) => {
				if (change.maxSurge === 1 && change.maxUnavailable === 0 && restoreFailsLeft > 0) {
					restoreFailsLeft--;
					return new Error("Workbench 恢复瞬态超时");
				}
				return undefined;
			};
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			await run({
				now: () => new Date(clock),
				sleep: async () => {
					clock += 60_000;
				},
				timings: { pollMs: 60_000, packageTimeoutMs: 600_000, deployTimeoutMs: 20 * 60_000 },
			});
			expect(state(2)?.status).toBe("done");
			expect(liveStrategy).toEqual({ type: "RollingUpdate", maxSurge: 1, maxUnavailable: 0 });
			expect(state(2)?.rollout?.strategy?.restoredAt).toBeDefined();

			// 3b: 恢复前现网策略已被运维人工改为 Recreate → 保留现网绝不覆盖,记 restoreSkippedReason 并正常完成
			snapshots = 0;
			strategyCalls = [];
			strategyAttempt = 0;
			setStrategyError = undefined;
			liveStrategy = { type: "RollingUpdate", maxSurge: 1, maxUnavailable: 0 };
			gitlab.verifyDelayPolls = 2;
			const queuedState2 = sampleState({
				status: "queued",
				analyzedSha: "sha-2b",
				confirmed: { userId: AUTHOR, at: "2026-12-11T01:00:00.000Z", sha: "sha-2b" },
				approved: { userId: APPROVER, at: "2026-12-11T01:00:00.000Z", sha: "sha-2b", eventUuid: "e-2b" },
			});
			gitlab.mrs.set(2, {
				...structuredClone(gitlab.mr(2)),
				state: "opened",
				sha: "sha-2b",
				mergeCommitSha: undefined,
				description: renderPanel(queuedState2, { authorName: "作者", executeEnabled: true }, KEY),
				labels: [config.labels.in_progress],
			});
			customSnapshot = async (poll) => {
				if (poll === 1) {
					return {
						replicas: 2,
						strategy: liveStrategy,
						pods: [
							pod("old-1", "ai-acme-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:00:00Z"),
							pod("old-2", "ai-acme-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:10:00Z"),
							pod("new-1", "ai-acme-workflow-7c9d", "merge-2", "Pending", "2026-12-11T01:55:00Z"),
						],
					};
				}
				// 切 0/1 后模拟运维人工改成了 Recreate
				liveStrategy = { type: "Recreate" };
				return {
					replicas: 2,
					strategy: liveStrategy,
					pods: [
						pod("new-1", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:55:00Z"),
						pod("new-2", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:57:00Z"),
					],
				};
			};
			clock = NOW;
			await run({
				now: () => new Date(clock),
				sleep: async () => {
					clock += 60_000;
				},
				timings: { pollMs: 60_000, packageTimeoutMs: 600_000, deployTimeoutMs: 20 * 60_000 },
			});
			expect(strategyCalls).toEqual([
				{ namespace: "acme-ai", deployment: "ai-acme-workflow", maxSurge: 0, maxUnavailable: 1 },
			]);
			expect(liveStrategy).toEqual({ type: "Recreate" });
			expect(state(2)?.status).toBe("done");
			expect(state(2)?.rollout?.strategy?.restoreSkippedReason).toContain("Recreate");

			// 3c: 2/2 就绪后持续恢复失败至 deadline → 超时失败并明确提示策略未恢复
			snapshots = 0;
			strategyCalls = [];
			strategyAttempt = 0;
			customSnapshot = undefined;
			liveStrategy = { type: "RollingUpdate", maxSurge: 1, maxUnavailable: 0 };
			setStrategyError = (change) =>
				change.maxSurge === 1 && change.maxUnavailable === 0 ? new Error("Workbench 持久故障") : undefined;
			gitlab.verifyDelayPolls = 1;
			gitlab.mrs.set(2, {
				...structuredClone(gitlab.mr(2)),
				state: "opened",
				sha: "sha-2c",
				mergeCommitSha: undefined,
				description: renderPanel(
					sampleState({
						status: "queued",
						analyzedSha: "sha-2c",
						confirmed: { userId: AUTHOR, at: "2026-12-11T01:00:00.000Z", sha: "sha-2c" },
						approved: { userId: APPROVER, at: "2026-12-11T01:00:00.000Z", sha: "sha-2c", eventUuid: "e-2c" },
					}),
					{ authorName: "作者", executeEnabled: true },
					KEY,
				),
				labels: [config.labels.in_progress],
			});
			const observePrompts: string[] = [];
			clock = NOW;
			await run({
				now: () => new Date(clock),
				sleep: async () => {
					clock += 60_000;
				},
				timings: { pollMs: 60_000, packageTimeoutMs: 600_000, deployTimeoutMs: 180_000 },
				runStage: async (stageRun) => {
					if (stageRun.session.stage === "observe") observePrompts.push(stageRun.prompt);
					await scriptedAgent(calls)(stageRun);
				},
			});
			warn.mockRestore();
			expect(state(2)?.status).toBe("failed");
			expect(state(2)?.rollout?.strategy?.restoredAt).toBeUndefined();
			expect(observePrompts.some((p) => p.includes("自动恢复 acme-ai/ai-acme-workflow 原滚动策略失败"))).toBe(true);
		});

		it("集成回归 4(切换瞬态失败、已落地不重切、以及 WAL 落盘后重启补切与恢复)", async () => {
			config = recovery("deploy-submit-a");
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

			// 4a: 首次切 0/1 抛错且现网仍 1/0 → 下轮复用原 WAL 重试成功并最终恢复 1/0
			let failFirstSwitch = true;
			setStrategyError = (change) => {
				if (change.maxSurge === 0 && failFirstSwitch) {
					failFirstSwitch = false;
					return new Error("Workbench 上传超时");
				}
				return undefined;
			};
			let clock = NOW;
			customSnapshot = async (poll) => {
				if (poll <= 2) {
					return {
						replicas: 2,
						strategy: liveStrategy,
						pods: [
							pod("old-1", "ai-acme-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:00:00Z"),
							pod("old-2", "ai-acme-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:10:00Z"),
							pod("new-1", "ai-acme-workflow-7c9d", "merge-2", "Pending", "2026-12-11T01:55:00Z"),
						],
					};
				}
				return {
					replicas: 2,
					strategy: liveStrategy,
					pods: [
						pod("new-1", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:55:00Z"),
						pod("new-2", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:57:00Z"),
					],
				};
			};
			await run({
				now: () => new Date(clock),
				sleep: async () => {
					clock += 60_000;
				},
				timings: { pollMs: 60_000, packageTimeoutMs: 600_000, deployTimeoutMs: 20 * 60_000 },
			});
			expect(strategyCalls).toEqual([
				{ namespace: "acme-ai", deployment: "ai-acme-workflow", maxSurge: 0, maxUnavailable: 1 },
				{ namespace: "acme-ai", deployment: "ai-acme-workflow", maxSurge: 1, maxUnavailable: 0 },
			]);
			expect(state(2)?.status).toBe("done");
			expect(state(2)?.rollout?.strategy?.restoredAt).toBeDefined();

			// 4b: 首次切 0/1 抛错但实际 patch 已落地(现网变为 0/1)→ 下轮不重复切,就绪后恢复 1/0
			snapshots = 0;
			strategyCalls = [];
			strategyAttempt = 0;
			liveStrategy = { type: "RollingUpdate", maxSurge: 1, maxUnavailable: 0 };
			setStrategyError = (change) => {
				if (change.maxSurge === 0) {
					// 模拟 kubectl patch 已生效但清理阶段抛错
					liveStrategy = { type: "RollingUpdate", maxSurge: 0, maxUnavailable: 1 };
					return new Error("写入已生效，但清理临时凭证失败");
				}
				return undefined;
			};
			gitlab.mrs.set(2, {
				...structuredClone(gitlab.mr(2)),
				state: "opened",
				sha: "sha-4b",
				mergeCommitSha: undefined,
				description: renderPanel(
					sampleState({
						status: "queued",
						analyzedSha: "sha-4b",
						confirmed: { userId: AUTHOR, at: "2026-12-11T01:00:00.000Z", sha: "sha-4b" },
						approved: { userId: APPROVER, at: "2026-12-11T01:00:00.000Z", sha: "sha-4b", eventUuid: "e-4b" },
					}),
					{ authorName: "作者", executeEnabled: true },
					KEY,
				),
				labels: [config.labels.in_progress],
			});
			clock = NOW;
			await run({
				now: () => new Date(clock),
				sleep: async () => {
					clock += 60_000;
				},
				timings: { pollMs: 60_000, packageTimeoutMs: 600_000, deployTimeoutMs: 20 * 60_000 },
			});
			expect(strategyCalls).toEqual([
				{ namespace: "acme-ai", deployment: "ai-acme-workflow", maxSurge: 1, maxUnavailable: 0 },
			]);
			expect(liveStrategy).toEqual({ type: "RollingUpdate", maxSurge: 1, maxUnavailable: 0 });
			expect(state(2)?.status).toBe("done");
			expect(state(2)?.rollout?.strategy?.restoredAt).toBeDefined();

			// 4c: 写前记账 WAL 后、启动 ack.py 前进程重启(面板已有未恢复 WAL,但现网仍为 1/0)→ 重启后复用原 WAL 完成切 0/1 并恢复 1/0
			snapshots = 0;
			strategyCalls = [];
			strategyAttempt = 0;
			setStrategyError = undefined;
			liveStrategy = { type: "RollingUpdate", maxSurge: 1, maxUnavailable: 0 };
			const p4c = gitlab.addPipeline("merge-4c", "success");
			const c4c = gitlab.children.get(p4c.id) as number;
			const jobs4c = gitlab.jobs.get(c4c) ?? [];
			const submit4c = jobs4c.find((j) => j.name === "deploy-submit-a") as Job;
			const verify4c = jobs4c.find((j) => j.name === "deploy-verify-a") as Job;
			submit4c.status = "success";
			verify4c.status = "success";
			gitlab.mrs.set(2, {
				...structuredClone(gitlab.mr(2)),
				state: "merged",
				sha: "sha-4c",
				mergeCommitSha: "merge-4c",
				description: renderPanel(
					sampleState({
						status: "deploying",
						analyzedSha: "sha-4c",
						confirmed: { userId: AUTHOR, at: "2026-12-11T01:00:00.000Z", sha: "sha-4c" },
						approved: { userId: APPROVER, at: "2026-12-11T01:00:00.000Z", sha: "sha-4c", eventUuid: "e-4c" },
						mergeCommitSha: "merge-4c",
						pipelineId: p4c.id,
						played: { "deploy-submit-a": submit4c.id },
						playedPipelines: { "deploy-submit-a": p4c.id },
						rollout: {
							deployment: "ai-acme-workflow",
							strategy: {
								original: { maxSurge: 1, maxUnavailable: 0 },
								temporary: { maxSurge: 0, maxUnavailable: 1 },
								pending: "new-1",
								appliedAt: "2026-12-11T01:59:00.000Z",
							},
						},
					}),
					{ authorName: "作者", executeEnabled: true },
					KEY,
				),
				labels: [config.labels.in_progress],
			});
			customSnapshot = async (poll) => {
				if (poll === 1) {
					return {
						replicas: 2,
						strategy: liveStrategy,
						pods: [
							pod("old-1", "ai-acme-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:00:00Z"),
							pod("old-2", "ai-acme-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:10:00Z"),
							pod("new-1", "ai-acme-workflow-7c9d", "merge-4c", "Pending", "2026-12-11T01:55:00Z"),
						],
					};
				}
				return {
					replicas: 2,
					strategy: liveStrategy,
					pods: [
						pod("new-1", "ai-acme-workflow-7c9d", "merge-4c", "Running", "2026-12-11T01:55:00Z"),
						pod("new-2", "ai-acme-workflow-7c9d", "merge-4c", "Running", "2026-12-11T01:57:00Z"),
					],
				};
			};
			clock = NOW;
			await run({
				now: () => new Date(clock),
				sleep: async () => {
					clock += 60_000;
				},
				timings: { pollMs: 60_000, packageTimeoutMs: 600_000, deployTimeoutMs: 20 * 60_000 },
			});
			warn.mockRestore();
			expect(strategyCalls).toEqual([
				{ namespace: "acme-ai", deployment: "ai-acme-workflow", maxSurge: 0, maxUnavailable: 1 },
				{ namespace: "acme-ai", deployment: "ai-acme-workflow", maxSurge: 1, maxUnavailable: 0 },
			]);
			expect(state(2)?.status).toBe("done");
			expect(state(2)?.rollout?.strategy?.appliedAt).toBe("2026-12-11T01:59:00.000Z");
			expect(state(2)?.rollout?.strategy?.restoredAt).toBeDefined();
		});

		it("集成回归 5(排队期中止撤销 WAL、切换后中止/推迟条件恢复、失败单重启对账与只读试运行守卫)", async () => {
			// 5a: 排队期间审批人推迟 → beforeRun 拦截不改策略、撤销 WAL、绝不覆盖 deferred/recovery;恢复后可正常切 0/1 并恢复 1/0
			config = recovery("deploy-submit-a");
			gitlab.verifyDelayPolls = 2;
			beforeSetStrategyHook = async () => {
				const current = state(2);
				if (current) {
					gitlab.mr(2).description = replacePanel(
						gitlab.mr(2).description,
						renderPanel(
							{
								...current,
								status: "deferred",
								deferUntil: new Date(NOW + 3_600_000).toISOString(),
								recovery: "排队切策略期间被审批人中止",
								sequence: current.sequence + 1,
							},
							{ authorName: "作者", executeEnabled: true },
							KEY,
						),
					);
				}
			};
			await run();
			expect(strategyCalls).toEqual([]);
			expect(liveStrategy).toEqual({ type: "RollingUpdate", maxSurge: 1, maxUnavailable: 0 });
			expect(state(2)?.status).toBe("deferred");
			expect(state(2)?.recovery).toBe("排队切策略期间被审批人中止");
			expect(state(2)?.rollout).toBeUndefined();
			expect(sent.some((m) => m.title.includes("发布卡住已自动处理"))).toBe(false);

			// 5b: 切 0/1 生效后审批人推迟 → 绝不覆盖 deferred/recovery,同时自动恢复 1/0 并写入 restoredAt
			beforeSetStrategyHook = undefined;
			snapshots = 0;
			strategyCalls = [];
			strategyAttempt = 0;
			let clock = NOW;
			let deferredAfterSwitch = false;
			const deferredState = state(2);
			if (deferredState) {
				gitlab.mr(2).description = replacePanel(
					gitlab.mr(2).description,
					renderPanel(
						{
							...deferredState,
							status: "deploying",
							deferUntil: undefined,
							recovery: undefined,
							sequence: deferredState.sequence + 1,
						},
						{ authorName: "作者", executeEnabled: true },
						KEY,
					),
				);
			}
			customSnapshot = async () => ({
				replicas: 2,
				strategy: liveStrategy,
				pods: [
					pod("old-1", "ai-acme-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:00:00Z"),
					pod("old-2", "ai-acme-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:10:00Z"),
					pod("new-1", "ai-acme-workflow-7c9d", "merge-2", "Pending", "2026-12-11T01:55:00Z"),
				],
			});
			await run({
				now: () => new Date(clock),
				sleep: async () => {
					clock += 60_000;
					if (!deferredAfterSwitch && strategyCalls.length === 1) {
						deferredAfterSwitch = true;
						const current = state(2);
						if (current) {
							gitlab.mr(2).description = replacePanel(
								gitlab.mr(2).description,
								renderPanel(
									{
										...current,
										status: "deferred",
										deferUntil: new Date(clock + 3_600_000).toISOString(),
										recovery: "切策略后审批人决定推迟到晚间",
										sequence: current.sequence + 1,
									},
									{ authorName: "作者", executeEnabled: true },
									KEY,
								),
							);
						}
					}
				},
				timings: { pollMs: 60_000, packageTimeoutMs: 600_000, deployTimeoutMs: 20 * 60_000 },
			});
			expect(strategyCalls).toEqual([
				{ namespace: "acme-ai", deployment: "ai-acme-workflow", maxSurge: 0, maxUnavailable: 1 },
				{ namespace: "acme-ai", deployment: "ai-acme-workflow", maxSurge: 1, maxUnavailable: 0 },
			]);
			expect(liveStrategy).toEqual({ type: "RollingUpdate", maxSurge: 1, maxUnavailable: 0 });
			expect(state(2)?.status).toBe("deferred");
			expect(state(2)?.recovery).toBe("切策略后审批人决定推迟到晚间");
			expect(state(2)?.rollout?.strategy?.restoredAt).toBeDefined();

			// 5c: 失败单遗留未恢复 0/1 策略时:只读试运行(execute=false)重启对账严禁写入,开启执行后重启对账自动恢复 1/0
			snapshots = 0;
			strategyCalls = [];
			liveStrategy = { type: "RollingUpdate", maxSurge: 0, maxUnavailable: 1 };
			customSnapshot = async () => ({
				replicas: 2,
				strategy: liveStrategy,
				pods: [pod("new-1", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:55:00Z")],
			});
			const mr2 = gitlab.mr(2);
			mr2.state = "merged";
			mr2.labels = [config.labels.failed];
			mr2.description = renderPanel(
				sampleState({
					status: "failed",
					analyzedSha: "sha-2",
					confirmed: { userId: AUTHOR, at: "2026-12-11T01:00:00.000Z", sha: "sha-2" },
					approved: { userId: APPROVER, at: "2026-12-11T01:00:00.000Z", sha: "sha-2", eventUuid: "e-2" },
					mergeCommitSha: "merge-2",
					rollout: {
						deployment: "ai-acme-workflow",
						strategy: {
							original: { maxSurge: 1, maxUnavailable: 0 },
							temporary: { maxSurge: 0, maxUnavailable: 1 },
							pending: "new-1",
							appliedAt: "2026-12-11T02:00:00.000Z",
						},
					},
					result: "❌ 超时失败",
				}),
				{ authorName: "作者", executeEnabled: false },
				KEY,
			);
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			config = recovery("deploy-submit-a", false);
			await run();
			expect(strategyCalls).toEqual([]);
			expect(liveStrategy).toEqual({ type: "RollingUpdate", maxSurge: 0, maxUnavailable: 1 });
			expect(state(2)?.rollout?.strategy?.restoredAt).toBeUndefined();

			config = recovery("deploy-submit-a", true);
			await run();
			warn.mockRestore();
			expect(strategyCalls).toEqual([
				{ namespace: "acme-ai", deployment: "ai-acme-workflow", maxSurge: 1, maxUnavailable: 0 },
			]);
			expect(liveStrategy).toEqual({ type: "RollingUpdate", maxSurge: 1, maxUnavailable: 0 });
			expect(state(2)?.status).toBe("failed");
			expect(state(2)?.rollout?.strategy?.restoredAt).toBeDefined();
		});

		it("集成回归 6(CI verify 失败自动恢复原策略 + 人工收口失败单补恢复 + 既有 verify 未通过超时/中止回归)", async () => {
			// 6a: 切 0/1 后 CI verify 失败 → 返回前自动条件恢复 1/0
			config = recovery("deploy-submit-a");
			gitlab.verifyDelayPolls = 2;
			gitlab.verifyFails.add("deploy-verify-a");
			customSnapshot = async () => ({
				replicas: 2,
				strategy: liveStrategy,
				pods: [
					pod("old-1", "ai-acme-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:00:00Z"),
					pod("old-2", "ai-acme-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:10:00Z"),
					pod("new-1", "ai-acme-workflow-7c9d", "merge-2", "Pending", "2026-12-11T01:55:00Z"),
				],
			});
			await run();
			expect(state(2)?.status).toBe("failed");
			expect(strategyCalls).toEqual([
				{ namespace: "acme-ai", deployment: "ai-acme-workflow", maxSurge: 0, maxUnavailable: 1 },
				{ namespace: "acme-ai", deployment: "ai-acme-workflow", maxSurge: 1, maxUnavailable: 0 },
			]);
			expect(liveStrategy).toEqual({ type: "RollingUpdate", maxSurge: 1, maxUnavailable: 0 });
			expect(state(2)?.rollout?.strategy?.restoredAt).toBeDefined();

			// 6b: 审批人勾选「标记已人工处理」收口遗留未恢复策略的失败单 → 异步条件恢复 1/0
			gitlab.verifyFails.clear();
			snapshots = 0;
			strategyCalls = [];
			liveStrategy = { type: "RollingUpdate", maxSurge: 0, maxUnavailable: 1 };
			const mr2 = gitlab.mr(2);
			mr2.state = "merged";
			mr2.labels = [config.labels.failed];
			mr2.description = renderPanel(
				sampleState({
					status: "failed",
					analyzedSha: "sha-2",
					confirmed: { userId: AUTHOR, at: "2026-12-11T01:00:00.000Z", sha: "sha-2" },
					approved: { userId: APPROVER, at: "2026-12-11T01:00:00.000Z", sha: "sha-2", eventUuid: "e-2" },
					mergeCommitSha: "merge-2",
					rollout: {
						deployment: "ai-acme-workflow",
						strategy: {
							original: { maxSurge: 1, maxUnavailable: 0 },
							temporary: { maxSurge: 0, maxUnavailable: 1 },
							pending: "new-1",
							appliedAt: "2026-12-11T02:00:00.000Z",
						},
					},
					result: "❌ 部署失败",
				}),
				{ authorName: "作者", executeEnabled: true },
				KEY,
			);
			const orch = orchestrator(fakeSandbox(), undefined, { ack, now: () => new Date(NOW) });
			const prevDesc = mr2.description;
			const resolvedDesc = tick(prevDesc, "resolve-failed", true);
			mr2.description = resolvedDesc;
			await orch.onMergeRequestEvent(
				mrPayload(2, APPROVER, { action: "update", previous: prevDesc, current: resolvedDesc }),
				"evt-resolve-2",
			);
			await orch.idle();
			expect(state(2)?.status).toBe("done");
			expect(strategyCalls).toEqual([
				{ namespace: "acme-ai", deployment: "ai-acme-workflow", maxSurge: 1, maxUnavailable: 0 },
			]);
			expect(state(2)?.rollout?.strategy?.restoredAt).toBeDefined();

			// 6c: verify 始终未通过且 ACK 观测到 1/2 未就绪 → 超时原因写明 verify 未完成,不误报「部署校验已通过」
			snapshots = 0;
			strategyCalls = [];
			liveStrategy = { type: "RollingUpdate", maxSurge: 1, maxUnavailable: 0 };
			gitlab.verifyDelayPolls = 99;
			gitlab.mrs.set(2, {
				...structuredClone(gitlab.mr(2)),
				state: "opened",
				sha: "sha-6c",
				mergeCommitSha: undefined,
				description: renderPanel(
					sampleState({
						status: "queued",
						analyzedSha: "sha-6c",
						confirmed: { userId: AUTHOR, at: "2026-12-11T01:00:00.000Z", sha: "sha-6c" },
						approved: { userId: APPROVER, at: "2026-12-11T01:00:00.000Z", sha: "sha-6c", eventUuid: "e-6c" },
					}),
					{ authorName: "作者", executeEnabled: true },
					KEY,
				),
				labels: [config.labels.in_progress],
			});
			let clock = NOW;
			const observePrompts: string[] = [];
			customSnapshot = async () => ({
				replicas: 2,
				strategy: liveStrategy,
				pods: [
					pod("new-1", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:58:00Z"),
					pod("new-2", "ai-acme-workflow-7c9d", "merge-2", "Pending", "2026-12-11T01:59:00Z"),
					pod("old-1", "ai-acme-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:00:00Z", { deleting: true }),
				],
			});
			await run({
				now: () => new Date(clock),
				sleep: async () => {
					clock += 60_000;
				},
				timings: { pollMs: 60_000, packageTimeoutMs: 600_000, deployTimeoutMs: 120_000 },
				runStage: async (stageRun) => {
					if (stageRun.session.stage === "observe") observePrompts.push(stageRun.prompt);
					await scriptedAgent(calls)(stageRun);
				},
			});
			expect(state(2)?.status).toBe("failed");
			expect(observePrompts.some((p) => p.includes("verify job 在时限内没有完成"))).toBe(true);
			expect(observePrompts.some((p) => p.includes("部署校验已通过,但"))).toBe(false);
		});

		it("红队回归(P1-2/3/4/5 + P2-1):人工收口恢复失败后重启可补恢复、旧后台恢复不干扰重试部署、异步关开关拦写、无历史记录重试不提前放行且 observe 注入策略事实", async () => {
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

			// P1-2: 人工收口(failed → done)时后台恢复遇到 Workbench 失败 → 重启后 reconcile() 扫描 done 标签仍能发现并补恢复 1/0
			config = recovery("deploy-submit-a");
			liveStrategy = { type: "RollingUpdate", maxSurge: 0, maxUnavailable: 1 };
			customSnapshot = async () => ({
				replicas: 2,
				strategy: liveStrategy,
				pods: [pod("new-1", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:55:00Z")],
			});
			const mr2 = gitlab.mr(2);
			mr2.state = "merged";
			mr2.mergeCommitSha = "merge-2";
			mr2.labels = [config.labels.failed];
			mr2.description = renderPanel(
				sampleState({
					status: "failed",
					analyzedSha: "sha-2",
					confirmed: { userId: AUTHOR, at: "2026-12-11T01:00:00.000Z", sha: "sha-2" },
					approved: { userId: APPROVER, at: "2026-12-11T01:00:00.000Z", sha: "sha-2", eventUuid: "e-2" },
					mergeCommitSha: "merge-2",
					rollout: {
						deployment: "ai-acme-workflow",
						strategy: {
							original: { maxSurge: 1, maxUnavailable: 0 },
							temporary: { maxSurge: 0, maxUnavailable: 1 },
							pending: "new-1",
							appliedAt: "2026-12-11T02:00:00.000Z",
						},
					},
					result: "❌ 部署失败",
				}),
				{ authorName: "作者", executeEnabled: true },
				KEY,
			);
			setStrategyError = new Error("Workbench 人工收口后瞬态故障");
			const orch1 = orchestrator(fakeSandbox(), undefined, { ack, now: () => new Date(NOW) });
			const prevDesc = mr2.description;
			const resolvedDesc = tick(prevDesc, "resolve-failed", true);
			mr2.description = resolvedDesc;
			await orch1.onMergeRequestEvent(
				mrPayload(2, APPROVER, { action: "update", previous: prevDesc, current: resolvedDesc }),
				"evt-resolve-p12",
			);
			await orch1.idle();
			expect(state(2)?.status).toBe("done");
			expect(mr2.labels).toContain(config.labels.done);
			expect(state(2)?.rollout?.strategy?.restoredAt).toBeUndefined();
			expect(liveStrategy).toEqual({ type: "RollingUpdate", maxSurge: 0, maxUnavailable: 1 });

			// 模拟重启:新建 Orchestrator 调用 reconcile(),从 merged+done 找回未恢复策略并补完恢复
			setStrategyError = undefined;
			await run();
			expect(strategyCalls).toEqual([
				{ namespace: "acme-ai", deployment: "ai-acme-workflow", maxSurge: 1, maxUnavailable: 0 },
			]);
			expect(liveStrategy).toEqual({ type: "RollingUpdate", maxSurge: 1, maxUnavailable: 0 });
			expect(state(2)?.rollout?.strategy?.restoredAt).toBeDefined();

			// P1-3: reconcile() 为失败单排入后台恢复后,排队期间审批人触发「重试上线」切回 deploying → 旧后台任务必须让位,绝不误恢复 1/0
			snapshots = 0;
			strategyCalls = [];
			liveStrategy = { type: "RollingUpdate", maxSurge: 0, maxUnavailable: 1 };
			mr2.state = "merged";
			mr2.labels = [config.labels.failed];
			mr2.description = renderPanel(
				sampleState({
					status: "failed",
					analyzedSha: "sha-2",
					confirmed: { userId: AUTHOR, at: "2026-12-11T01:00:00.000Z", sha: "sha-2" },
					approved: { userId: APPROVER, at: "2026-12-11T01:00:00.000Z", sha: "sha-2", eventUuid: "e-2" },
					mergeCommitSha: "merge-2",
					rollout: {
						deployment: "ai-acme-workflow",
						strategy: {
							original: { maxSurge: 1, maxUnavailable: 0 },
							temporary: { maxSurge: 0, maxUnavailable: 1 },
							pending: "new-1",
							appliedAt: "2026-12-11T02:00:00.000Z",
						},
					},
					result: "❌ 部署失败",
				}),
				{ authorName: "作者", executeEnabled: true },
				KEY,
			);
			beforeSetStrategyHook = async () => {
				// 模拟后台恢复排队期间,审批人点击重试上线把批次重新置为 deploying
				const current = state(2);
				if (current && current.status === "failed") {
					mr2.description = replacePanel(
						mr2.description,
						renderPanel(
							{ ...current, status: "deploying", sequence: current.sequence + 1 },
							{ authorName: "作者", executeEnabled: true },
							KEY,
						),
					);
				}
			};
			await run();
			expect(strategyCalls).toEqual([]);
			expect(liveStrategy).toEqual({ type: "RollingUpdate", maxSurge: 0, maxUnavailable: 1 });
			expect(state(2)?.rollout?.strategy?.restoredAt).toBeUndefined();

			// P1-4: beforeRun 异步读取成员期间热更新 features.execute=false → 紧邻命令启动前的二次复核拦截写入
			beforeSetStrategyHook = undefined;
			snapshots = 0;
			strategyCalls = [];
			liveStrategy = { type: "RollingUpdate", maxSurge: 0, maxUnavailable: 1 };
			mr2.labels = [config.labels.failed];
			mr2.description = renderPanel(
				sampleState({
					status: "failed",
					analyzedSha: "sha-2",
					confirmed: { userId: AUTHOR, at: "2026-12-11T01:00:00.000Z", sha: "sha-2" },
					approved: { userId: APPROVER, at: "2026-12-11T01:00:00.000Z", sha: "sha-2", eventUuid: "e-2" },
					mergeCommitSha: "merge-2",
					rollout: {
						deployment: "ai-acme-workflow",
						strategy: {
							original: { maxSurge: 1, maxUnavailable: 0 },
							temporary: { maxSurge: 0, maxUnavailable: 1 },
							pending: "new-1",
							appliedAt: "2026-12-11T02:00:00.000Z",
						},
					},
					result: "❌ 部署失败",
				}),
				{ authorName: "作者", executeEnabled: true },
				KEY,
			);
			const origGetMr = gitlab.getMergeRequest.bind(gitlab);
			let flipInBeforeRun = false;
			beforeSetStrategyHook = async () => {
				flipInBeforeRun = true;
			};
			gitlab.getMergeRequest = async (projectPath, iid) => {
				const res = await origGetMr(projectPath, iid);
				if (flipInBeforeRun) {
					flipInBeforeRun = false;
					config = recovery("deploy-submit-a", false);
				}
				return res;
			};
			await run();
			gitlab.getMergeRequest = origGetMr;
			beforeSetStrategyHook = undefined;
			expect(strategyCalls).toEqual([]);
			expect(liveStrategy).toEqual({ type: "RollingUpdate", maxSurge: 0, maxUnavailable: 1 });

			// P1-5 + P2-1: 无历史 rollout 的已合并失败单(submit 曾失败)点击重试上线 → guardedPlay 清理 retryPackageOnDeploy 后
			// 立即模拟进程重启,新建编排器 reconcile() 续跑 waitForDeploy 时首轮遇 ACK 瞬态失败仍凭持久化 strictRolloutGuard
			// 锁定守卫不提前放行,完成切 0/1 与恢复 1/0,且 observe 阶段 prompt 注入策略自愈事实
			config = recovery("deploy-submit-a", true);
			snapshots = 0;
			strategyCalls = [];
			liveStrategy = { type: "RollingUpdate", maxSurge: 1, maxUnavailable: 0 };
			const pRetry = gitlab.addPipeline("merge-retry", "manual");
			gitlab.verifyDelayPolls = 0; // CI verify 立即绿灯
			mr2.state = "merged";
			mr2.mergeCommitSha = "merge-retry";
			mr2.labels = [config.labels.failed];
			mr2.description = renderPanel(
				sampleState({
					status: "failed",
					analyzedSha: "sha-retry",
					confirmed: { userId: AUTHOR, at: "2026-12-11T01:00:00.000Z", sha: "sha-retry" },
					approved: { userId: APPROVER, at: "2026-12-11T01:00:00.000Z", sha: "sha-retry", eventUuid: "e-retry" },
					mergeCommitSha: "merge-retry",
					pipelineId: pRetry.id,
					result: "❌ submit 阶段失败",
				}),
				{ authorName: "作者", executeEnabled: true },
				KEY,
			);
			const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
			const origListJobs = gitlab.listPipelineJobs.bind(gitlab);
			let crashOnceAfterPlay = false;
			const origPlayJob = gitlab.playJob.bind(gitlab);
			gitlab.playJob = async (projectPath, jobId) => {
				const res = await origPlayJob(projectPath, jobId);
				crashOnceAfterPlay = true;
				return res;
			};
			gitlab.listPipelineJobs = async (projectPath, pid) => {
				if (crashOnceAfterPlay) {
					crashOnceAfterPlay = false;
					throw new Error("模拟 submit 成功后进程重启中断");
				}
				return origListJobs(projectPath, pid);
			};
			const orchBeforeRestart = orchestrator(fakeSandbox(), undefined, { ack, now: () => new Date(NOW) });
			const retryPrev = mr2.description;
			const retryChecked = tick(retryPrev, "retry-deploy", true);
			mr2.description = retryChecked;
			await orchBeforeRestart.onMergeRequestEvent(
				mrPayload(2, APPROVER, { action: "update", previous: retryPrev, current: retryChecked }),
				"evt-retry-p15",
			);
			await orchBeforeRestart.idle();
			gitlab.playJob = origPlayJob;
			gitlab.listPipelineJobs = origListJobs;
			errSpy.mockRestore();

			// 确认 guardedPlay 已清掉一次性 retryPackageOnDeploy,但持久化保留了 strictRolloutGuard
			expect(state(2)?.status).toBe("deploying");
			expect(state(2)?.played?.["deploy-submit-a"]).toBeDefined();
			expect(state(2)?.retryPackageOnDeploy).toBeUndefined();
			expect(state(2)?.strictRolloutGuard).toBe(true);

			// 进程重启:新建 Orchestrator 对账续跑 waitForDeploy
			let clock = NOW;
			const observePrompts: string[] = [];
			customSnapshot = async (poll) => {
				if (poll === 1) throw new Error("Workbench 重启后首轮瞬态失败");
				if (strategyCalls.length === 0) {
					return {
						replicas: 2,
						strategy: liveStrategy,
						pods: [
							pod("old-1", "ai-acme-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:00:00Z"),
							pod("old-2", "ai-acme-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:10:00Z"),
							pod("new-1", "ai-acme-workflow-7c9d", "merge-re", "Pending", "2026-12-11T01:55:00Z"),
						],
					};
				}
				return {
					replicas: 2,
					strategy: liveStrategy,
					pods: [
						pod("new-1", "ai-acme-workflow-7c9d", "merge-re", "Running", "2026-12-11T01:55:00Z"),
						pod("new-2", "ai-acme-workflow-7c9d", "merge-re", "Running", "2026-12-11T01:57:00Z"),
					],
				};
			};
			await run({
				now: () => new Date(clock),
				sleep: async () => {
					clock += 60_000;
				},
				timings: { pollMs: 60_000, packageTimeoutMs: 600_000, deployTimeoutMs: 20 * 60_000 },
				runStage: async (stageRun) => {
					if (stageRun.session.stage === "observe") observePrompts.push(stageRun.prompt);
					await scriptedAgent(calls)(stageRun);
				},
			});
			warn.mockRestore();

			expect(strategyCalls).toEqual([
				{ namespace: "acme-ai", deployment: "ai-acme-workflow", maxSurge: 0, maxUnavailable: 1 },
				{ namespace: "acme-ai", deployment: "ai-acme-workflow", maxSurge: 1, maxUnavailable: 0 },
			]);
			expect(state(2)?.status).toBe("done");
			expect(state(2)?.strictRolloutGuard).toBeUndefined();
			expect(observePrompts.some((p) => p.includes("滚动策略自愈(ai-acme-workflow)") && p.includes("恢复为 1/0"))).toBe(
				true,
			);
		});

		it("planRolloutVerifyRetry 精准识别慢退出/启动中/已全量就绪,拒绝纯容量死锁与异常新版 Pod", () => {
			// 1. 新版已全量 2/2 Ready 且零重启 → 允许重跑只读 verify
			expect(
				planRolloutVerifyRetry({
					deployment: "ai-acme-workflow",
					replicas: 2,
					marker: "merge-2",
					pods: [
						pod("new-1", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:55:00Z"),
						pod("new-2", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:57:00Z"),
					],
				})?.reason,
			).toContain("2/2 就绪");

			// 2. 旧 Pod 仍在 deleting 优雅排空,新 Pod 正常等待资源释放 → 允许重跑只读 verify
			expect(
				planRolloutVerifyRetry({
					deployment: "ai-acme-workflow",
					replicas: 2,
					marker: "merge-2",
					pods: [
						pod("new-1", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:55:00Z"),
						pod("old-2", "ai-acme-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:10:00Z", {
							deleting: true,
							ready: "0/1",
						}),
						pod("new-2", "ai-acme-workflow-7c9d", "merge-2", "Pending", "2026-12-11T01:58:00Z"),
					],
				})?.reason,
			).toContain("旧 Pod 仍在优雅退出");

			// 3. 旧 Pod 已全部退完、至少 1 个新版已就绪且其余新版已调度启动中(无 Pending/无重启) → 允许重跑只读 verify
			expect(
				planRolloutVerifyRetry({
					deployment: "ai-acme-workflow",
					replicas: 2,
					marker: "merge-2",
					pods: [
						pod("new-1", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:55:00Z"),
						pod("new-2", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:58:00Z", {
							ready: "0/1",
							reasons: ["ContainersReady:ContainersNotReady"],
						}),
					],
				})?.reason,
			).toContain("旧 Pod 已退完,新版副本启动就绪中(1/2)");

			// 反例 A: 纯容量死锁(无 deleting 旧 Pod 且新 Pod 卡 Pending) → 绝不重试
			expect(
				planRolloutVerifyRetry({
					deployment: "ai-acme-workflow",
					replicas: 2,
					marker: "merge-2",
					pods: [
						pod("old-1", "ai-acme-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:00:00Z"),
						pod("old-2", "ai-acme-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:10:00Z"),
						pod("new-1", "ai-acme-workflow-7c9d", "merge-2", "Pending", "2026-12-11T01:55:00Z"),
					],
				}),
			).toBeUndefined();

			// 反例 B: 新版 Pod 已有重启或崩溃/镜像拉取失败,即便旧 Pod 正在退出也绝不重试
			expect(
				planRolloutVerifyRetry({
					deployment: "ai-acme-workflow",
					replicas: 2,
					marker: "merge-2",
					pods: [
						pod("new-1", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:55:00Z", { restarts: 1 }),
						pod("old-2", "ai-acme-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:10:00Z", {
							deleting: true,
							ready: "0/1",
						}),
					],
				}),
			).toBeUndefined();
			expect(
				planRolloutVerifyRetry({
					deployment: "ai-acme-workflow",
					replicas: 2,
					marker: "merge-2",
					pods: [
						pod("new-1", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:55:00Z"),
						pod("new-2", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:58:00Z", {
							ready: "0/1",
							reasons: ["ai-acme-workflow:CrashLoopBackOff"],
						}),
					],
				}),
			).toBeUndefined();

			// 反例 C: 没有任何新版就绪(newReady=0)且仍有旧 Pod Running → 绝不重试
			expect(
				planRolloutVerifyRetry({
					deployment: "ai-acme-workflow",
					replicas: 2,
					marker: "merge-2",
					pods: [
						pod("old-2", "ai-acme-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:10:00Z"),
						pod("new-1", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:55:00Z", { ready: "0/1" }),
					],
				}),
			).toBeUndefined();
		});

		it("集成回归 7(只读 deploy-verify 自愈):旧 Pod 慢排空致 verify 提前失败时保留 0/1 并自动重跑校验成功;崩溃/超上限/submit 失败/canceled 不误重试", async () => {
			// 7a: 复现 !1187 —— 切 0/1 后,旧 Pod 2 优雅排空期间 verify 提前失败 → 保留 0/1 并自动重跑只读 verify → 排空完成 2/2 就绪并恢复 1/0 → done
			config = recovery("deploy-submit-a");
			gitlab.verifyDelayPolls = 2;
			gitlab.verifyFails.add("deploy-verify-a");
			let clock = NOW;
			let verifyRetryCount = 0;
			gitlab.retryHandler = (job, jobs) => {
				verifyRetryCount++;
				const retried = { id: 950 + verifyRetryCount, name: job.name, stage: job.stage, status: "success" };
				jobs.push(retried);
				return retried;
			};
			customSnapshot = async () => {
				if (strategyCalls.length === 0) {
					return {
						replicas: 2,
						strategy: liveStrategy,
						pods: [
							pod("old-1", "ai-acme-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:00:00Z"),
							pod("old-2", "ai-acme-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:10:00Z"),
							pod("new-1", "ai-acme-workflow-7c9d", "merge-2", "Pending", "2026-12-11T01:55:00Z"),
						],
					};
				}
				if (verifyRetryCount === 0) {
					// verify 失败瞬间:old-2 正在 deleting 优雅排空,new-1 已 Ready,new-2 Pending 等资源释放
					return {
						replicas: 2,
						strategy: liveStrategy,
						pods: [
							pod("new-1", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:55:00Z"),
							pod("old-2", "ai-acme-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:10:00Z", {
								deleting: true,
								ready: "0/1",
							}),
							pod("new-2", "ai-acme-workflow-7c9d", "merge-2", "Pending", "2026-12-11T01:58:00Z"),
						],
					};
				}
				return {
					replicas: 2,
					strategy: liveStrategy,
					pods: [
						pod("new-1", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:55:00Z"),
						pod("new-2", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:58:00Z"),
					],
				};
			};
			await run({
				now: () => new Date(clock),
				sleep: async () => {
					clock += 60_000;
				},
				timings: { pollMs: 60_000, packageTimeoutMs: 600_000, deployTimeoutMs: 20 * 60_000 },
			});
			expect(gitlab.retries.map((item) => item.name)).toEqual(["deploy-verify-a"]);
			expect(gitlab.plays).toEqual(["deploy-submit-a"]);
			expect(strategyCalls).toEqual([
				{ namespace: "acme-ai", deployment: "ai-acme-workflow", maxSurge: 0, maxUnavailable: 1 },
				{ namespace: "acme-ai", deployment: "ai-acme-workflow", maxSurge: 1, maxUnavailable: 0 },
			]);
			expect(state(2)?.status).toBe("done");
			expect(state(2)?.rollout?.strategy?.restoredAt).toBeDefined();

			// 7b: 连续自动重跑 2 次只读 verify 仍失败 → 达上限后停止重试、恢复 1/0 并带出重试次数进入诊断失败
			gitlab.retries = [];
			gitlab.plays = [];
			snapshots = 0;
			strategyCalls = [];
			liveStrategy = { type: "RollingUpdate", maxSurge: 1, maxUnavailable: 0 };
			verifyRetryCount = 0;
			gitlab.verifyDelayPolls = 2;
			gitlab.verifyFails.add("deploy-verify-a");
			gitlab.retryHandler = (job, jobs) => {
				verifyRetryCount++;
				const retried = { id: 970 + verifyRetryCount, name: job.name, stage: job.stage, status: "failed" };
				jobs.push(retried);
				return retried;
			};
			gitlab.mrs.set(2, {
				...structuredClone(gitlab.mr(2)),
				state: "opened",
				sha: "sha-7b",
				mergeCommitSha: undefined,
				description: renderPanel(
					sampleState({
						status: "queued",
						analyzedSha: "sha-7b",
						confirmed: { userId: AUTHOR, at: "2026-12-11T01:00:00.000Z", sha: "sha-7b" },
						approved: { userId: APPROVER, at: "2026-12-11T01:00:00.000Z", sha: "sha-7b", eventUuid: "e-7b" },
					}),
					{ authorName: "作者", executeEnabled: true },
					KEY,
				),
				labels: [config.labels.in_progress],
			});
			const observe7bPrompts: string[] = [];
			customSnapshot = async () => {
				if (strategyCalls.length === 0) {
					return {
						replicas: 2,
						strategy: liveStrategy,
						pods: [
							pod("old-1", "ai-acme-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:00:00Z"),
							pod("old-2", "ai-acme-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:10:00Z"),
							pod("new-1", "ai-acme-workflow-7c9d", "merge-2", "Pending", "2026-12-11T01:55:00Z"),
						],
					};
				}
				return {
					replicas: 2,
					strategy: liveStrategy,
					pods: [
						pod("new-1", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:55:00Z"),
						pod("new-2", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:58:00Z"),
					],
				};
			};
			clock = NOW;
			await run({
				now: () => new Date(clock),
				sleep: async () => {
					clock += 60_000;
				},
				timings: { pollMs: 60_000, packageTimeoutMs: 600_000, deployTimeoutMs: 20 * 60_000 },
				runStage: async (stageRun) => {
					if (stageRun.session.stage === "observe") observe7bPrompts.push(stageRun.prompt);
					await scriptedAgent(calls)(stageRun);
				},
			});
			expect(gitlab.retries.map((item) => item.name)).toEqual(["deploy-verify-a", "deploy-verify-a"]);
			expect(state(2)?.status).toBe("failed");
			expect(liveStrategy).toEqual({ type: "RollingUpdate", maxSurge: 1, maxUnavailable: 0 });
			expect(
				observe7bPrompts.some((p) => p.includes("只读校验自愈重试已达上限(deploy-verify-a 已自动重跑 2 次仍失败)")),
			).toBe(true);

			// 7c: deploy-verify 被人工 canceled → 即便 ACK 现网 2/2 健康就绪也绝不自动重试,且在查 ACK 前直接拒绝
			gitlab.retries = [];
			gitlab.verifyFails.clear();
			gitlab.verifyDelayPolls = 0;
			gitlab.retryHandler = undefined;
			snapshots = 0;
			strategyCalls = [];
			liveStrategy = { type: "RollingUpdate", maxSurge: 1, maxUnavailable: 0 };
			customSnapshot = async () => ({
				replicas: 2,
				strategy: liveStrategy,
				pods: [
					pod("new-1", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:55:00Z"),
					pod("new-2", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:58:00Z"),
				],
			});
			const origPlay = gitlab.playJob.bind(gitlab);
			gitlab.playJob = async (p, jid) => {
				const played = await origPlay(p, jid);
				for (const list of gitlab.jobs.values()) {
					const v = list.find((item) => item.name === "deploy-verify-a");
					if (v) v.status = "canceled";
				}
				return played;
			};
			gitlab.mrs.set(2, {
				...structuredClone(gitlab.mr(2)),
				state: "opened",
				sha: "sha-7c",
				mergeCommitSha: undefined,
				description: renderPanel(
					sampleState({
						status: "queued",
						analyzedSha: "sha-7c",
						confirmed: { userId: AUTHOR, at: "2026-12-11T01:00:00.000Z", sha: "sha-7c" },
						approved: { userId: APPROVER, at: "2026-12-11T01:00:00.000Z", sha: "sha-7c", eventUuid: "e-7c" },
					}),
					{ authorName: "作者", executeEnabled: true },
					KEY,
				),
				labels: [config.labels.in_progress],
			});
			await run();
			gitlab.playJob = origPlay;
			expect(snapshots).toBe(0);
			expect(gitlab.retries).toEqual([]);
			expect(state(2)?.status).toBe("failed");

			// 7d: deploy-submit-a 本身失败(非 verify 失败) → 即便 ACK 现网 2/2 健康就绪也绝不自动重试,且在查 ACK 前直接拒绝
			gitlab.retries = [];
			snapshots = 0;
			strategyCalls = [];
			liveStrategy = { type: "RollingUpdate", maxSurge: 1, maxUnavailable: 0 };
			gitlab.playJob = async (p, jid) => {
				const played = await origPlay(p, jid);
				for (const list of gitlab.jobs.values()) {
					const s = list.find((item) => item.name === "deploy-submit-a");
					if (s) s.status = "failed";
				}
				return played;
			};
			gitlab.mrs.set(2, {
				...structuredClone(gitlab.mr(2)),
				state: "opened",
				sha: "sha-7d",
				mergeCommitSha: undefined,
				description: renderPanel(
					sampleState({
						status: "queued",
						analyzedSha: "sha-7d",
						confirmed: { userId: AUTHOR, at: "2026-12-11T01:00:00.000Z", sha: "sha-7d" },
						approved: { userId: APPROVER, at: "2026-12-11T01:00:00.000Z", sha: "sha-7d", eventUuid: "e-7d" },
					}),
					{ authorName: "作者", executeEnabled: true },
					KEY,
				),
				labels: [config.labels.in_progress],
			});
			await run();
			gitlab.playJob = origPlay;
			expect(snapshots).toBe(0);
			expect(gitlab.retries).toEqual([]);
			expect(state(2)?.status).toBe("failed");
		});

		it("红队回归(P1-1/P1-2/P1-3/P2-1):热切只读不点后续 job、重跑前异常仍恢复策略、临近超时跳过重跑、未达上限提前停止不误报", async () => {
			// A(P1-1): 多 job 批 [deploy-submit-a, deploy-submit-b],在 A 等待期间热切 features.execute=false 且无待恢复策略 → 不点 B
			config = recovery("deploy-submit-a");
			gitlab.retries = [];
			gitlab.plays = [];
			gitlab.verifyFails.clear();
			gitlab.verifyDelayPolls = 1;
			snapshots = 0;
			strategyCalls = [];
			liveStrategy = { type: "RollingUpdate", maxSurge: 1, maxUnavailable: 0 };
			customSnapshot = async () => {
				config = { ...config, features: { execute: false } };
				return {
					replicas: 2,
					strategy: liveStrategy,
					pods: [
						pod("new-1", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:55:00Z"),
						pod("new-2", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:58:00Z"),
					],
				};
			};
			gitlab.mrs.set(2, {
				...structuredClone(gitlab.mr(2)),
				state: "opened",
				sha: "sha-rt-a",
				mergeCommitSha: undefined,
				description: renderPanel(
					sampleState({
						status: "queued",
						analyzedSha: "sha-rt-a",
						jobs: { all: ["deploy-submit-a", "deploy-submit-b"], selected: ["deploy-submit-a", "deploy-submit-b"] },
						confirmed: { userId: AUTHOR, at: "2026-12-11T01:00:00.000Z", sha: "sha-rt-a" },
						approved: { userId: APPROVER, at: "2026-12-11T01:00:00.000Z", sha: "sha-rt-a", eventUuid: "e-rt-a" },
					}),
					{ authorName: "作者", executeEnabled: true },
					KEY,
				),
				labels: [config.labels.in_progress],
			});
			await run();
			expect(gitlab.plays).toEqual(["deploy-submit-a"]);
			expect(state(2)?.status).toBe("deploying");

			// B(P1-2): 已切 0/1 后 verify 失败且 ACK 健康,重跑前 loadMembers 遇一次 GitLab 异常 → 不逃出异常,立即恢复 1/0 并带诊断失败收口
			config = recovery("deploy-submit-a");
			gitlab.retries = [];
			gitlab.plays = [];
			gitlab.verifyDelayPolls = 2;
			gitlab.verifyFails.add("deploy-verify-a");
			snapshots = 0;
			strategyCalls = [];
			liveStrategy = { type: "RollingUpdate", maxSurge: 1, maxUnavailable: 0 };
			let failLoadMembersOnce = false;
			const origGetMr = gitlab.getMergeRequest.bind(gitlab);
			gitlab.getMergeRequest = async (p, iid) => {
				if (failLoadMembersOnce) {
					failLoadMembersOnce = false;
					throw new Error("GitLab 502 temporary");
				}
				return origGetMr(p, iid);
			};
			customSnapshot = async () => {
				if (strategyCalls.length === 0) {
					return {
						replicas: 2,
						strategy: liveStrategy,
						pods: [
							pod("old-1", "ai-acme-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:00:00Z"),
							pod("old-2", "ai-acme-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:10:00Z"),
							pod("new-1", "ai-acme-workflow-7c9d", "merge-2", "Pending", "2026-12-11T01:55:00Z"),
						],
					};
				}
				failLoadMembersOnce = true;
				return {
					replicas: 2,
					strategy: liveStrategy,
					pods: [
						pod("new-1", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:55:00Z"),
						pod("new-2", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:58:00Z"),
					],
				};
			};
			gitlab.mrs.set(2, {
				...structuredClone(gitlab.mr(2)),
				state: "opened",
				sha: "sha-rt-b",
				mergeCommitSha: undefined,
				description: renderPanel(
					sampleState({
						status: "queued",
						analyzedSha: "sha-rt-b",
						confirmed: { userId: AUTHOR, at: "2026-12-11T01:00:00.000Z", sha: "sha-rt-b" },
						approved: { userId: APPROVER, at: "2026-12-11T01:00:00.000Z", sha: "sha-rt-b", eventUuid: "e-rt-b" },
					}),
					{ authorName: "作者", executeEnabled: true },
					KEY,
				),
				labels: [config.labels.in_progress],
			});
			let clock = NOW;
			const warnB = vi.spyOn(console, "warn").mockImplementation(() => {});
			const observeBPrompts: string[] = [];
			await run({
				now: () => new Date(clock),
				sleep: async () => {
					clock += 60_000;
				},
				timings: { pollMs: 60_000, packageTimeoutMs: 600_000, deployTimeoutMs: 20 * 60_000 },
				runStage: async (stageRun) => {
					if (stageRun.session.stage === "observe") observeBPrompts.push(stageRun.prompt);
					await scriptedAgent(calls)(stageRun);
				},
			});
			gitlab.getMergeRequest = origGetMr;
			warnB.mockRestore();
			expect(gitlab.retries).toEqual([]);
			expect(strategyCalls).toEqual([
				{ namespace: "acme-ai", deployment: "ai-acme-workflow", maxSurge: 0, maxUnavailable: 1 },
				{ namespace: "acme-ai", deployment: "ai-acme-workflow", maxSurge: 1, maxUnavailable: 0 },
			]);
			expect(liveStrategy).toEqual({ type: "RollingUpdate", maxSurge: 1, maxUnavailable: 0 });
			expect(state(2)?.status).toBe("failed");
			expect(observeBPrompts.some((p) => p.includes("重跑前复核批次状态失败:GitLab 502 temporary"))).toBe(true);

			// C(P1-3): 最后一次轮询时 verify 失败且 ACK 健康,但剩余时间不足一个 pollMs → 跳过重跑,不拉起孤儿 verify job,恢复 1/0
			config = recovery("deploy-submit-a");
			gitlab.retries = [];
			gitlab.plays = [];
			gitlab.verifyDelayPolls = 2;
			gitlab.verifyFails.add("deploy-verify-a");
			snapshots = 0;
			strategyCalls = [];
			liveStrategy = { type: "RollingUpdate", maxSurge: 1, maxUnavailable: 0 };
			clock = NOW;
			customSnapshot = async () => {
				if (strategyCalls.length === 0) {
					return {
						replicas: 2,
						strategy: liveStrategy,
						pods: [
							pod("old-1", "ai-acme-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:00:00Z"),
							pod("old-2", "ai-acme-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:10:00Z"),
							pod("new-1", "ai-acme-workflow-7c9d", "merge-2", "Pending", "2026-12-11T01:55:00Z"),
						],
					};
				}
				// 模拟 ACK 查询耗尽剩余时间,当前已临近部署 deadline
				clock = NOW + 2 * 60_000 - 10_000;
				return {
					replicas: 2,
					strategy: liveStrategy,
					pods: [
						pod("new-1", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:55:00Z"),
						pod("new-2", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:58:00Z"),
					],
				};
			};
			gitlab.mrs.set(2, {
				...structuredClone(gitlab.mr(2)),
				state: "opened",
				sha: "sha-rt-c",
				mergeCommitSha: undefined,
				description: renderPanel(
					sampleState({
						status: "queued",
						analyzedSha: "sha-rt-c",
						confirmed: { userId: AUTHOR, at: "2026-12-11T01:00:00.000Z", sha: "sha-rt-c" },
						approved: { userId: APPROVER, at: "2026-12-11T01:00:00.000Z", sha: "sha-rt-c", eventUuid: "e-rt-c" },
					}),
					{ authorName: "作者", executeEnabled: true },
					KEY,
				),
				labels: [config.labels.in_progress],
			});
			const observeCPrompts: string[] = [];
			await run({
				now: () => new Date(clock),
				sleep: async () => {
					clock += 60_000;
				},
				timings: { pollMs: 60_000, packageTimeoutMs: 600_000, deployTimeoutMs: 2 * 60_000 },
				runStage: async (stageRun) => {
					if (stageRun.session.stage === "observe") observeCPrompts.push(stageRun.prompt);
					await scriptedAgent(calls)(stageRun);
				},
			});
			expect(gitlab.retries).toEqual([]);
			expect(liveStrategy).toEqual({ type: "RollingUpdate", maxSurge: 1, maxUnavailable: 0 });
			expect(state(2)?.status).toBe("failed");
			expect(observeCPrompts.some((p) => p.includes("已接近部署等待上限,跳过自动重跑只读校验"))).toBe(true);

			// D(P2-1): 第 1 次自动重跑失败后新版 Pod 发生重启(不再健康) → 提前停止重试,诊断不误报「已达上限」
			config = recovery("deploy-submit-a");
			gitlab.retries = [];
			gitlab.plays = [];
			gitlab.verifyDelayPolls = 2;
			gitlab.verifyFails.add("deploy-verify-a");
			snapshots = 0;
			strategyCalls = [];
			liveStrategy = { type: "RollingUpdate", maxSurge: 1, maxUnavailable: 0 };
			let dRetries = 0;
			gitlab.retryHandler = (job, jobs) => {
				dRetries++;
				const retried = { id: 990 + dRetries, name: job.name, stage: job.stage, status: "failed" };
				jobs.push(retried);
				return retried;
			};
			customSnapshot = async () => {
				if (strategyCalls.length === 0) {
					return {
						replicas: 2,
						strategy: liveStrategy,
						pods: [
							pod("old-1", "ai-acme-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:00:00Z"),
							pod("old-2", "ai-acme-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:10:00Z"),
							pod("new-1", "ai-acme-workflow-7c9d", "merge-2", "Pending", "2026-12-11T01:55:00Z"),
						],
					};
				}
				if (dRetries === 0) {
					return {
						replicas: 2,
						strategy: liveStrategy,
						pods: [
							pod("new-1", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:55:00Z"),
							pod("old-2", "ai-acme-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:10:00Z", {
								deleting: true,
								ready: "0/1",
							}),
							pod("new-2", "ai-acme-workflow-7c9d", "merge-2", "Pending", "2026-12-11T01:58:00Z"),
						],
					};
				}
				return {
					replicas: 2,
					strategy: liveStrategy,
					pods: [
						pod("new-1", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:55:00Z", { restarts: 1 }),
						pod("new-2", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:58:00Z"),
					],
				};
			};
			gitlab.mrs.set(2, {
				...structuredClone(gitlab.mr(2)),
				state: "opened",
				sha: "sha-rt-d",
				mergeCommitSha: undefined,
				description: renderPanel(
					sampleState({
						status: "queued",
						analyzedSha: "sha-rt-d",
						confirmed: { userId: AUTHOR, at: "2026-12-11T01:00:00.000Z", sha: "sha-rt-d" },
						approved: { userId: APPROVER, at: "2026-12-11T01:00:00.000Z", sha: "sha-rt-d", eventUuid: "e-rt-d" },
					}),
					{ authorName: "作者", executeEnabled: true },
					KEY,
				),
				labels: [config.labels.in_progress],
			});
			clock = NOW;
			const observeDPrompts: string[] = [];
			await run({
				now: () => new Date(clock),
				sleep: async () => {
					clock += 60_000;
				},
				timings: { pollMs: 60_000, packageTimeoutMs: 600_000, deployTimeoutMs: 20 * 60_000 },
				runStage: async (stageRun) => {
					if (stageRun.session.stage === "observe") observeDPrompts.push(stageRun.prompt);
					await scriptedAgent(calls)(stageRun);
				},
			});
			expect(gitlab.retries.map((item) => item.name)).toEqual(["deploy-verify-a"]);
			expect(liveStrategy).toEqual({ type: "RollingUpdate", maxSurge: 1, maxUnavailable: 0 });
			expect(state(2)?.status).toBe("failed");
			expect(
				observeDPrompts.some(
					(p) =>
						p.includes("只读校验自动重跑已停止(deploy-verify-a 已自动重跑 1 次仍失败,当前状态不再满足安全重跑条件)") &&
						!p.includes("已达上限"),
				),
			).toBe(true);

			// E(第 2 轮 P1-1): 在 guardedPlay 查询流水线准备点第二个 job(B)的窗口内热切 execute=false → 不点 B 且保留 deploying 暂停态(不误判 failed)
			config = recovery("deploy-submit-a");
			gitlab.retries = [];
			gitlab.plays = [];
			gitlab.verifyFails.clear();
			gitlab.verifyDelayPolls = 0;
			gitlab.retryHandler = undefined;
			snapshots = 0;
			strategyCalls = [];
			liveStrategy = { type: "RollingUpdate", maxSurge: 1, maxUnavailable: 0 };
			customSnapshot = async () => ({
				replicas: 2,
				strategy: liveStrategy,
				pods: [
					pod("new-1", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:55:00Z"),
					pod("new-2", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:58:00Z"),
				],
			});
			const origListJobs = gitlab.listPipelineJobs.bind(gitlab);
			let afterReadyListCalls = 0;
			let hotDisabledInGuardedPlay = false;
			gitlab.listPipelineJobs = async (p, pid) => {
				const list = await origListJobs(p, pid);
				// 第 1 次为 waitForPackage(B),第 2 次已进入 guardedPlay(B) 内部查询,在此时热切只读可精准命中 guardedPlay 的 ReadOnlyExecutionError
				if (
					gitlab.plays.includes("deploy-submit-a") &&
					snapshots >= 1 &&
					list.some((j) => j.name === "deploy-verify-a" && j.status === "success")
				) {
					afterReadyListCalls++;
					if (afterReadyListCalls === 2) {
						hotDisabledInGuardedPlay = true;
						config = { ...config, features: { execute: false } };
					}
				}
				return list;
			};
			gitlab.mrs.set(2, {
				...structuredClone(gitlab.mr(2)),
				state: "opened",
				sha: "sha-rt-e",
				mergeCommitSha: undefined,
				description: renderPanel(
					sampleState({
						status: "queued",
						analyzedSha: "sha-rt-e",
						jobs: { all: ["deploy-submit-a", "deploy-submit-b"], selected: ["deploy-submit-a", "deploy-submit-b"] },
						confirmed: { userId: AUTHOR, at: "2026-12-11T01:00:00.000Z", sha: "sha-rt-e" },
						approved: { userId: APPROVER, at: "2026-12-11T01:00:00.000Z", sha: "sha-rt-e", eventUuid: "e-rt-e" },
					}),
					{ authorName: "作者", executeEnabled: true },
					KEY,
				),
				labels: [config.labels.in_progress],
			});
			await run();
			gitlab.listPipelineJobs = origListJobs;
			expect(hotDisabledInGuardedPlay).toBe(true);
			expect(gitlab.plays).toEqual(["deploy-submit-a"]);
			expect(state(2)?.status).toBe("deploying");

			// F(第 2 轮 P1-3): 重跑前剩余 35s(pollMs=30s),retryJob 耗时 6s 后仅剩 29s → 休眠收敛为 29s 并核对重跑成功结果,不越界误报超时
			config = recovery("deploy-submit-a");
			gitlab.retries = [];
			gitlab.plays = [];
			gitlab.verifyDelayPolls = 1;
			gitlab.verifyFails.add("deploy-verify-a");
			snapshots = 0;
			strategyCalls = [];
			liveStrategy = { type: "RollingUpdate", maxSurge: 1, maxUnavailable: 0 };
			const sleepCalls: number[] = [];
			clock = NOW;
			let fRetried = false;
			gitlab.retryHandler = (job, jobs) => {
				fRetried = true;
				// 模拟重跑接口及面板写回耗时 6s,剩余时间从 35s 降至 29s(< pollMs 30s)
				clock += 6_000;
				const retried = { id: 995, name: job.name, stage: job.stage, status: "success" };
				jobs.push(retried);
				return retried;
			};
			customSnapshot = async () => {
				if (!fRetried) {
					// 模拟首轮 verify 失败时距离 deadline(60s) 恰好还剩 35s
					clock = NOW + 25_000;
				}
				return {
					replicas: 2,
					strategy: liveStrategy,
					pods: [
						pod("new-1", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:55:00Z"),
						pod("new-2", "ai-acme-workflow-7c9d", "merge-2", "Running", "2026-12-11T01:58:00Z"),
					],
				};
			};
			gitlab.mrs.set(2, {
				...structuredClone(gitlab.mr(2)),
				state: "opened",
				sha: "sha-rt-f",
				mergeCommitSha: undefined,
				description: renderPanel(
					sampleState({
						status: "queued",
						analyzedSha: "sha-rt-f",
						confirmed: { userId: AUTHOR, at: "2026-12-11T01:00:00.000Z", sha: "sha-rt-f" },
						approved: { userId: APPROVER, at: "2026-12-11T01:00:00.000Z", sha: "sha-rt-f", eventUuid: "e-rt-f" },
					}),
					{ authorName: "作者", executeEnabled: true },
					KEY,
				),
				labels: [config.labels.in_progress],
			});
			await run({
				now: () => new Date(clock),
				sleep: async (ms) => {
					sleepCalls.push(ms);
					clock += ms;
				},
				timings: { pollMs: 30_000, packageTimeoutMs: 600_000, deployTimeoutMs: 60_000 },
			});
			expect(gitlab.retries.map((item) => item.name)).toEqual(["deploy-verify-a"]);
			expect(sleepCalls).toContain(29_000);
			expect(state(2)?.status).toBe("done");
		});
	});

	describe("Flower Trellis 1.0 Spec 生命周期编排(发现 / 体检 / 门禁更新 / 审批人归档)", () => {
		it("全阶段只读检索读取;retro 注入体检提示、强制同版本完整读取后方可覆盖且无归档权限;审批人对话可跨阶段命中、精确单文件体检并无损归档,非审批人被隔离", async () => {
			const tmp = mkdtempSync(join(tmpdir(), "release-agent-orch-spec-"));
			try {
				const remote = join(tmp, "remote.git");
				const seed = join(tmp, "seed");
				execSync(`git init -q --bare -b main ${remote}`);
				execSync(`git init -q -b main ${seed}`);
				const git = (cmd: string) => execSync(`git -c user.name=t -c user.email=t@t ${cmd}`, { cwd: seed });
				git("commit -q --allow-empty -m init");
				git(`push -q ${remote} main`);

				const specRepo = new SpecRepo(join(tmp, "clone"), remote, "main", "token");
				const concurrentRepo = new SpecRepo(join(tmp, "clone-concurrent"), remote, "main", "token");
				await specRepo.sync();
				await concurrentRepo.sync();
				await specRepo.commitSpec({
					path: "specs/observe-workflow.md",
					content: [
						"---",
						"title: workflow 观察期慢退出排查",
						"kind: sop",
						"stages: [observe]",
						`projects: [${PROJECT}]`,
						"triggers: [慢退出]",
						"---",
						"观察到 deleting:true 时区分慢退出与容量死锁。",
						"参考 `src/orchestrator.ts:120`。",
					].join("\n"),
					reason: "初始化观察规则(含硬编码行号触发 warn)",
				});
				await specRepo.commitSpec({
					path: "specs/index.md",
					content: "# 索引\n- [workflow 观察](./observe-workflow.md)\n",
					reason: "初始化索引",
				});

				// 全部在回调中采集观测结果,待 orch.idle() 后在测试主体外统一断言(避免任何断言失败被异常捕获吞掉)
				const observations = {
					stagesSeen: [] as string[],
					callbackErrors: [] as string[],
					analyzeTools: [] as string[],
					analyzeFindOut: "",
					analyzeReadOut: "",
					retroPrompt: "",
					retroTools: [] as string[],
					retroLintAll: "",
					retroLintMissing: "",
					retroBlindOverwriteErr: "",
					retroPartialOverwriteErr: "",
					retroCrossRevReadOut: "",
					retroCrossRevOverwriteErr: "",
					retroUpdateOut: "",
					authorTools: [] as string[],
					approverPrompt: "",
					approverTools: [] as string[],
					approverUnreadArchiveErr: "",
					approverArchiveOut: "",
				};

				const orch = orchestrator(fakeSandbox(), undefined, {
					specs: specRepo,
					runStage: async (stageRun) => {
						observations.stagesSeen.push(`${stageRun.session.stage}:${stageRun.session.role ?? ""}`);
						const byName = new Map(stageRun.tools.map((t) => [t.name, t]));
						const invokeText = async (name: string, id: string, params: unknown): Promise<string> => {
							const target = byName.get(name);
							if (!target) throw new Error(`missing tool ${name}`);
							const out = await target.execute(id, params);
							return (out.content[0] as { text: string }).text;
						};
						const captureError = async (fn: () => Promise<unknown>): Promise<string> => {
							try {
								await fn();
								return "";
							} catch (error) {
								return error instanceof Error ? error.message : String(error);
							}
						};
						try {
							if (stageRun.session.stage === "analyze") {
								observations.analyzeTools = [...byName.keys()];
								observations.analyzeFindOut = await invokeText("release_find_spec", "c-find", { query: "慢退出" });
								observations.analyzeReadOut = await invokeText("release_read_spec", "c-read", {
									path: "specs/observe-workflow.md",
								});
								await scriptedAgent(calls)(stageRun);
								return { sessionId: "s-1", requestId: "r-1", text: "ok" };
							}
							if (stageRun.session.stage === "retro") {
								observations.retroPrompt = stageRun.prompt;
								observations.retroTools = [...byName.keys()];
								observations.retroLintAll = await invokeText("release_lint_specs", "c-lint", {});
								observations.retroLintMissing = await invokeText("release_lint_specs", "c-lint-miss", {
									path: "specs/does-not-exist.md",
								});

								// 1) 未读原文盲覆被拒
								observations.retroBlindOverwriteErr = await captureError(() =>
									invokeText("release_update_spec", "c-blind", {
										path: "specs/observe-workflow.md",
										content: "---\ntitle: workflow 观察期慢退出排查\nstages: [observe]\n---\n盲写覆盖",
										reason: "测试防盲覆",
									}),
								);

								// 2) 只读 1~3 行局部片段仍禁止全文覆盖
								await invokeText("release_read_spec", "c-part-1", {
									path: "specs/observe-workflow.md",
									startLine: 1,
									endLine: 3,
								});
								observations.retroPartialOverwriteErr = await captureError(() =>
									invokeText("release_update_spec", "c-part-upd", {
										path: "specs/observe-workflow.md",
										content: "---\ntitle: workflow 观察期慢退出排查\nstages: [observe]\n---\n局部读后盲覆",
										reason: "测试局部读拦截",
									}),
								);

								// 3) 另一会话中途更新该文件 → 续读剩余行发现版本变化并清空旧片段,仍禁止基于拼接版本覆盖
								await concurrentRepo.commitSpec({
									path: "specs/observe-workflow.md",
									content: [
										"---",
										"title: workflow 观察期慢退出排查",
										"kind: sop",
										"stages: [observe]",
										`projects: [${PROJECT}]`,
										"triggers: [慢退出]",
										"---",
										"观察到 deleting:true 时区分慢退出与容量死锁(并发补充)。",
										"参考 `src/orchestrator.ts:120`。",
									].join("\n"),
									reason: "模拟并发会话更新",
								});
								await specRepo.sync();
								observations.retroCrossRevReadOut = await invokeText("release_read_spec", "c-part-2", {
									path: "specs/observe-workflow.md",
									startLine: 4,
									endLine: 9,
								});
								observations.retroCrossRevOverwriteErr = await captureError(() =>
									invokeText("release_update_spec", "c-cross-upd", {
										path: "specs/observe-workflow.md",
										content: "---\ntitle: workflow 观察期慢退出排查\nstages: [observe]\n---\n跨版本拼接覆盖",
										reason: "测试跨版本拦截",
									}),
								);

								// 4) 补读新版本 1~3 行(与 4~9 行同版本连续覆盖 1..9)后原地精炼成功
								await invokeText("release_read_spec", "c-full-new", {
									path: "specs/observe-workflow.md",
									startLine: 1,
									endLine: 3,
								});
								observations.retroUpdateOut = await invokeText("release_update_spec", "c-upd", {
									path: "specs/observe-workflow.md",
									content: [
										"---",
										"title: workflow 观察期慢退出排查",
										"kind: sop",
										"stages: [observe]",
										`projects: [${PROJECT}]`,
										"triggers: [慢退出]",
										"---",
										"观察到 deleting:true 时区分慢退出与容量死锁(并发补充)。",
									].join("\n"),
									reason: "去掉硬编码行号",
								});
								return { sessionId: "s-1", requestId: "r-2", text: "retro done" };
							}
							if (stageRun.session.stage === "chat") {
								if (stageRun.session.role === "author") {
									observations.authorTools = [...byName.keys()];
									await invokeText("release_reply", "c-reply", { message: "作者只读回复" });
									return { sessionId: "s-1", requestId: "r-3", text: "ok" };
								}
								observations.approverPrompt = stageRun.prompt;
								observations.approverTools = [...byName.keys()];
								// 即使首轮提示注入了正文,未显式调用 release_read_spec 完整读原文仍不得直接归档
								observations.approverUnreadArchiveErr = await captureError(() =>
									invokeText("release_archive_spec", "c-arch-unread", {
										path: "specs/observe-workflow.md",
										reason: "未读先归档测试",
									}),
								);
								await invokeText("release_read_spec", "c-read-arch", { path: "specs/observe-workflow.md" });
								observations.approverArchiveOut = await invokeText("release_archive_spec", "c-arch", {
									path: "specs/observe-workflow.md",
									reason: "已下沉为 orchestrator 就绪守卫代码",
								});
								await invokeText("release_reply", "c-reply2", { message: "已归档" });
								return { sessionId: "s-1", requestId: "r-4", text: "ok" };
							}
							await scriptedAgent(calls)(stageRun);
							return { sessionId: "s-1", requestId: "r-x", text: "ok" };
						} catch (error) {
							observations.callbackErrors.push(error instanceof Error ? error.message : String(error));
							throw error;
						}
					},
				});

				// 触发 analyze
				await orch.onMergeRequestEvent(mrPayload(1, AUTHOR, { action: "open" }), "evt-open-spec");
				await orch.idle();

				// 审批人驳回触发 retro
				const prevApproval = renderPanel(
					sampleState({ status: "pending_approval", analyzedSha: "sha-1" }),
					{ authorName: "作者", executeEnabled: true },
					KEY,
				);
				gitlab.mr(1).description = tick(prevApproval, "reject", true);
				await orch.onMergeRequestEvent(
					mrPayload(1, APPROVER, { previous: prevApproval, current: gitlab.mr(1).description }),
					"evt-reject-retro",
				);
				await orch.idle();

				// 切到 failed 态测试作者与审批人对话权限及跨阶段 spec 命中
				gitlab.mr(1).description = renderPanel(
					sampleState({ status: "failed", analyzedSha: "sha-1" }),
					{ authorName: "作者", executeEnabled: true },
					KEY,
				);
				await orch.onNoteEvent(
					{
						object_kind: "note",
						project: { path_with_namespace: PROJECT },
						user: { id: AUTHOR, name: "作者" },
						merge_request: { iid: 1, target_branch: "prod" },
						object_attributes: { id: 901, noteable_type: "MergeRequest", note: "@上线助手 慢退出怎么回事", system: false },
					},
					"evt-note-author",
				);
				await orch.idle();

				await orch.onNoteEvent(
					{
						object_kind: "note",
						project: { path_with_namespace: PROJECT },
						user: { id: APPROVER, name: "审批人" },
						merge_request: { iid: 1, target_branch: "prod" },
						object_attributes: {
							id: 902,
							noteable_type: "MergeRequest",
							note: "@上线助手 把慢退出这条 spec 归档",
							system: false,
						},
					},
					"evt-note-approver",
				);
				await orch.idle();

				// 所有断言在回调外统一执行,绝不被 runStage 异常兜底吞掉
				expect(observations.callbackErrors).toEqual([]);
				expect(observations.stagesSeen).toEqual(["analyze:", "retro:", "chat:author", "chat:approver"]);

				// analyze 阶段权限与按需检索
				expect(observations.analyzeTools).toContain("release_find_spec");
				expect(observations.analyzeTools).toContain("release_read_spec");
				expect(observations.analyzeTools).not.toContain("release_lint_specs");
				expect(observations.analyzeTools).not.toContain("release_update_spec");
				expect(observations.analyzeTools).not.toContain("release_archive_spec");
				expect(observations.analyzeFindOut).toContain("specs/observe-workflow.md");
				expect(observations.analyzeReadOut).toContain("区分慢退出与容量死锁");

				// retro 阶段权限、体检提示、防假成功、防盲覆/局部读/跨版本续读
				expect(observations.retroPrompt).toContain("Spec 体检提示");
				expect(observations.retroTools).toContain("release_find_spec");
				expect(observations.retroTools).toContain("release_read_spec");
				expect(observations.retroTools).toContain("release_lint_specs");
				expect(observations.retroTools).toContain("release_update_spec");
				expect(observations.retroTools).not.toContain("release_archive_spec");
				expect(observations.retroLintAll).toContain("hardcoded-line-ref");
				expect(observations.retroLintMissing).toContain("未在活跃 spec 中找到");
				expect(observations.retroBlindOverwriteErr).toContain("release_read_spec");
				expect(observations.retroPartialOverwriteErr).toContain("仅读取了部分行区间");
				expect(observations.retroCrossRevReadOut).toContain("版本已变化");
				expect(observations.retroCrossRevOverwriteErr).toContain("仅读取了部分行区间");
				expect(observations.retroUpdateOut).toContain("已提交");

				// 作者只读隔离 vs 审批人跨阶段命中 + 须先完整读取后方可归档
				expect(observations.authorTools).toContain("release_find_spec");
				expect(observations.authorTools).toContain("release_read_spec");
				expect(observations.authorTools).not.toContain("release_lint_specs");
				expect(observations.authorTools).not.toContain("release_update_spec");
				expect(observations.authorTools).not.toContain("release_archive_spec");

				expect(observations.approverPrompt).toContain("workflow 观察期慢退出排查");
				expect(observations.approverTools).toContain("release_lint_specs");
				expect(observations.approverTools).toContain("release_archive_spec");
				expect(observations.approverUnreadArchiveErr).toContain("release_read_spec");
				expect(observations.approverArchiveOut).toContain("specs/archive/observe-workflow.md");
				expect(observations.approverArchiveOut).toContain("specs/index.md");

				const finalLoaded = await specRepo.load();
				expect(finalLoaded.specs.some((s) => s.path === "specs/observe-workflow.md")).toBe(false);
				expect(await specRepo.readSpec("specs/archive/observe-workflow.md")).toBeDefined();
				expect(sent.some((m) => m.text.includes("specs/archive/observe-workflow.md"))).toBe(true);
			} finally {
				rmSync(tmp, { recursive: true, force: true });
			}
		});

		it("specCatalog 与 specFile 经 specLane 串行读取,同步瞬态失败时降级返回本地目录并附带 syncError", async () => {
			let shouldFailSync = false;
			let syncCount = 0;
			const specs: SpecSource = {
				...noSpecs,
				async sync() {
					syncCount += 1;
					if (shouldFailSync) throw new Error("gitlab unreachable");
				},
				async catalog(context) {
					expect(context?.projects).toContain(PROJECT);
					return {
						updatedAt: 1,
						commit: "8a2160f",
						summary: { activeCount: 1, archivedCount: 0, totalBytes: 120, errors: 0, warnings: 0 },
						items: [
							{
								path: "specs/index.md",
								group: "index",
								title: "索引",
								isIndex: true,
								stages: [],
								projects: [],
								jobs: [],
								paths: [],
								keywords: [],
								triggers: [],
								lines: 5,
								bytes: 120,
								errors: 0,
								warnings: 0,
								revision: "rev-1",
							},
						],
						archived: [],
						findings: [],
					};
				},
				async readFullSpec(path) {
					if (path !== "specs/index.md") return undefined;
					return {
						path,
						group: "index",
						title: "索引",
						isIndex: true,
						archived: false,
						revision: "rev-1",
						lines: 5,
						bytes: 120,
						truncated: false,
						raw: "# 索引\n",
						body: "# 索引\n",
					};
				},
			};
			const fixedNow = new Date("2026-12-18T10:00:00Z");
			const orch = orchestrator(fakeSandbox(), undefined, { specs, now: () => fixedNow });

			const ok = await orch.specCatalog();
			expect(syncCount).toBe(1);
			expect(ok.updatedAt).toBe(fixedNow.getTime());
			expect(ok.syncError).toBeUndefined();
			expect(ok.items).toHaveLength(1);

			shouldFailSync = true;
			const degraded = await orch.specCatalog({ refresh: true });
			expect(syncCount).toBe(2);
			expect(degraded.syncError).toContain("gitlab unreachable");
			expect(degraded.items).toHaveLength(1);

			const file = await orch.specFile("specs/index.md");
			expect(file?.raw).toBe("# 索引\n");
			expect(await orch.specFile("specs/missing.md")).toBeUndefined();
		});

		it("上线 done 终态顺手清理纯机械病灶:无机械病灶零开销、独立短会话受白名单与原子写上限约束且无 12h 等待、同指纹防空转", async () => {
			const root = mkdtempSync(join(tmpdir(), "ra-orch-spec-tidy-"));
			try {
				const remote = join(root, "remote.git");
				execSync(`git init --bare -b main "${remote}"`, { stdio: "ignore" });
				const seed = join(root, "seed");
				execSync(`git clone -q "${remote}" "${seed}"`, { stdio: "ignore" });
				mkdirSync(join(seed, "specs"), { recursive: true });
				writeFileSync(join(seed, "specs", "index.md"), "# 索引\n- [仅非机械](./non-mech.md)\n", "utf8");
				writeFileSync(
					join(seed, "specs", "non-mech.md"),
					"---\ntitle: 非机械阶段错\nstages: [deploy]\n---\n含非法阶段,不可由无人值守猜测修改。\n",
					"utf8",
				);
				execSync("git add .", { cwd: seed });
				execSync('git -c user.name=t -c user.email=t@t commit -q -m "init non-mech"', { cwd: seed });
				execSync("git push -q origin HEAD:main", { cwd: seed });

				config = parseConfig({ ...baseConfig, ack: { script: "/opt/ack.py", cluster: "c1", namespaces: ["acme-sprite"] } });
				const realSpecs = new SpecRepo(join(root, "clone"), remote, "main", "token");
				const tidyRuns: Array<{
					prompt: string;
					tools: string[];
					sessionId?: string;
					enableSubagents?: boolean;
				}> = [];
				const guardErrors = {
					outOfWhitelist: "",
					unreadTarget: "",
					unfixedRejected: "",
					secondWriteRejected: "",
					concurrentSameTargetRejected: "",
				};
				let tidyBehavior: "fix" | "noop" = "fix";
				let failLintOnce = false;

				const wrappedSpecs: SpecSource = {
					sync: () => realSpecs.sync(),
					load: () => realSpecs.load(),
					readSpec: (p, s, e) => realSpecs.readSpec(p, s, e),
					async lint(ctx) {
						if (failLintOnce) {
							failLintOnce = false;
							throw new Error("git lint transient");
						}
						return realSpecs.lint(ctx);
					},
					catalog: (ctx) => realSpecs.catalog(ctx),
					readFullSpec: (p) => realSpecs.readFullSpec(p),
					commitSpec: (input) => realSpecs.commitSpec(input),
					commitSpecWithReport: (input, ctx) => realSpecs.commitSpecWithReport(input, ctx),
					archiveSpec: (input) => realSpecs.archiveSpec(input),
				};

				const ack: AckReader = {
					async get() {
						return "{}";
					},
					async secretCheck() {
						return "{}";
					},
					async rolloutSnapshot() {
						throw new Error("unused");
					},
					async setStrategy() {
						throw new Error("unused");
					},
				};

				const orch = orchestrator(fakeSandbox(), undefined, {
					specs: wrappedSpecs,
					ack,
					runStage: async (stageRun) => {
						if (stageRun.session.stage === "spec-tidy") {
							const byName = new Map(stageRun.tools.map((t) => [t.name, t]));
							tidyRuns.push({
								prompt: stageRun.prompt,
								tools: [...byName.keys()],
								sessionId: stageRun.session.sessionId,
								enableSubagents: stageRun.enableSubagents,
							});
							const invoke = async (name: string, id: string, params: Record<string, unknown>) => {
								const tool = byName.get(name);
								if (!tool) throw new Error(`missing tool ${name}`);
								const res = await tool.execute(id, params);
								return res.content.map((c) => ("text" in c ? c.text : "")).join("\n");
							};
							const capture = async (fn: () => Promise<unknown>) => {
								try {
									await fn();
									return "";
								} catch (error) {
									return error instanceof Error ? error.message : String(error);
								}
							};

							if (tidyBehavior === "fix") {
								// 1) 写白名单外文件被硬拒绝
								guardErrors.outOfWhitelist = await capture(() =>
									invoke("release_update_spec", "c-out", {
										path: "specs/non-mech.md",
										content: "---\ntitle: 越界\nstages: [observe]\n---\n禁止修改",
										reason: "越界测试",
									}),
								);
								// 2) 未读先写目标文件被硬拒绝
								guardErrors.unreadTarget = await capture(() =>
									invoke("release_update_spec", "c-unread", {
										path: "specs/mech-a.md",
										content: "---\ntitle: 机械清理\nstages: [observe]\n---\n正文",
										reason: "未读先写测试",
									}),
								);
								// 3) 读取后若未实际消除机械病灶(仍含行号),被 rejectMechanicalWarnings 硬门禁拒绝
								await invoke("release_read_spec", "c-r1", { path: "specs/mech-a.md" });
								guardErrors.unfixedRejected = await capture(() =>
									invoke("release_update_spec", "c-unfixed", {
										path: "specs/mech-a.md",
										content:
											"---\ntitle: 机械清理样例\nstages: [observe]\n---\n改字但仍留 `apps/release-agent/src/orchestrator.ts:120`\n",
										reason: "测试未清净病灶拦截",
									}),
								);
								// 4) 并发两次修复同一目标 specs/mech-a.md:严格 1 次成功修净并移出可写集,另 1 次原子被拒
								const [r1, r2] = await Promise.all([
									capture(() =>
										invoke("release_update_spec", "c-race1", {
											path: "specs/mech-a.md",
											content: "---\ntitle: 机械清理样例\nstages: [observe]\n---\n改用符号名 orchestrator.ts 说明。\n",
											reason: "去掉硬编码源码行号",
										}),
									),
									capture(() =>
										invoke("release_update_spec", "c-race2", {
											path: "specs/mech-a.md",
											content: "---\ntitle: 机械清理样例\nstages: [observe]\n---\n并发第二次尝试。\n",
											reason: "并发重复覆写测试",
										}),
									),
								]);
								const raceFailures = [r1, r2].filter((msg) => msg.length > 0);
								expect(raceFailures).toHaveLength(1);
								guardErrors.concurrentSameTargetRejected = raceFailures[0] ?? "";
								// 5) 已修净的 specs/mech-a.md 不得再被二次无关覆写
								guardErrors.secondWriteRejected = await capture(() =>
									invoke("release_update_spec", "c-second", {
										path: "specs/mech-a.md",
										content: "---\ntitle: 机械清理样例\nstages: [observe]\n---\n已修净后再写无关内容。\n",
										reason: "二次覆写拦截测试",
									}),
								);
								// 6) 完整读取并补齐 specs/index.md 索引链接
								await invoke("release_read_spec", "c-r2", { path: "specs/index.md" });
								await invoke("release_update_spec", "c-w2", {
									path: "specs/index.md",
									content: "# 索引\n- [仅非机械](./non-mech.md)\n- [机械清理样例](./mech-a.md)\n",
									reason: "补齐未入索引链接",
								});
							}
							return { sessionId: "spec-tidy-s1", requestId: "req-tidy", text: "顺手清理完成" };
						}
						await scriptedAgent(calls)(stageRun);
						return undefined;
					},
				});

				// 移除 beforeEach 预置的未分析 MR !1,避免默认 fakeSandbox 祖先检测干扰后续独立 mergeOnly 单据
				gitlab.mrs.delete(1);

				const completeMergeOnlyMr = async (iid: number, title: string, desc: string) => {
					const approved = renderPanel(
						sampleState({
							status: "queued",
							analyzedSha: `sha-${iid}`,
							mergeOnly: true,
							jobs: { all: [], selected: [] },
							approved: {
								userId: APPROVER,
								at: "2026-12-21T00:00:00.000Z",
								sha: `sha-${iid}`,
								eventUuid: `evt-approve-${iid}`,
							},
						}),
						{ authorName: "作者", executeEnabled: true },
						KEY,
					);
					gitlab.mrs.set(iid, {
						iid,
						title,
						description: `${desc}\n\n${approved}`,
						authorId: AUTHOR,
						authorName: "作者",
						sourceBranch: `fix/mr-${iid}`,
						targetBranch: "prod",
						sha: `sha-${iid}`,
						state: "opened",
						draft: false,
						detailedMergeStatus: "mergeable",
						labels: [],
						webUrl: `https://gitlab.example.com/g/sprite/-/merge_requests/${iid}`,
						mergeCommitSha: undefined,
					});
					await orch.reconcile();
					await orch.idle();
					expect(state(iid)?.status, state(iid)?.result).toBe("done");
				};

				// 场景 1: 只有 non-mech(invalid-stage) → 零 LLM 调用
				await completeMergeOnlyMr(10, "普通上线 10", "机密需求描述:NEVER_LEAK_10");
				expect(tidyRuns).toHaveLength(0);

				// 推入纯机械病灶(反引号内硬编码行号 + 未入索引)
				writeFileSync(
					join(seed, "specs", "mech-a.md"),
					"---\ntitle: 机械清理样例\nstages: [observe]\n---\n见 `apps/release-agent/src/orchestrator.ts:120-130`\n",
					"utf8",
				);
				execSync("git add .", { cwd: seed });
				execSync('git -c user.name=t -c user.email=t@t commit -q -m "add mech-a"', { cwd: seed });
				execSync("git push -q origin HEAD:main", { cwd: seed });

				// 场景 2: 终态 lint 瞬态故障不影响 done 且不记指纹
				failLintOnce = true;
				await completeMergeOnlyMr(11, "普通上线 11", "机密需求描述:NEVER_LEAK_11");
				expect(tidyRuns).toHaveLength(0);

				// 场景 3: 紧接着的下一次 done 立即触发独立 spec-tidy 会话并完成修复
				await completeMergeOnlyMr(12, "普通上线 12", "机密需求描述:NEVER_LEAK_12");
				expect(tidyRuns).toHaveLength(1);
				expect(tidyRuns[0]?.sessionId).toBeUndefined();
				expect(tidyRuns[0]?.enableSubagents).toBe(false);
				expect(tidyRuns[0]?.tools).toContain("release_update_spec");
				expect(tidyRuns[0]?.tools).not.toContain("release_archive_spec");
				expect(tidyRuns[0]?.tools).not.toContain("release_ack_get");
				expect(tidyRuns[0]?.tools).not.toContain("release_secret_check");
				expect(tidyRuns[0]?.prompt).not.toContain("NEVER_LEAK_12");
				expect(tidyRuns[0]?.prompt).not.toContain("普通上线 12");
				expect(guardErrors.outOfWhitelist).toContain("白名单");
				expect(guardErrors.unreadTarget).toContain("尚未完整读取");
				expect(guardErrors.unfixedRejected).toContain("仍残留纯机械病灶");
				expect(guardErrors.concurrentSameTargetRejected).toContain("禁止二次无关覆写");
				expect(guardErrors.secondWriteRejected).toContain("禁止二次无关覆写");
				expect(sent.some((m) => m.text.includes("上线终态已顺手清理 Spec 机械病灶"))).toBe(true);

				// 场景 4: 清理完成后再次 done 零 LLM 开销
				await completeMergeOnlyMr(13, "普通上线 13", "无病灶");
				expect(tidyRuns).toHaveLength(1);

				// 场景 5(P1-1 回归): 推入 3 篇未修净病灶(含各自索引,避免混入 index.md)后模型未修净 → 再推入第 4 篇排序靠后的病灶,
				// 按文件指纹去重应跳过前 3 篇失败项,但绝不饿死第 4 篇新增病灶
				execSync("git pull --rebase -q origin main", { cwd: seed });
				writeFileSync(
					join(seed, "specs", "index.md"),
					`${[
						"# 索引",
						"- [仅非机械](./non-mech.md)",
						"- [机械清理样例](./mech-a.md)",
						"- [卡住1](./s1.md)",
						"- [卡住2](./s2.md)",
						"- [卡住3](./s3.md)",
					].join("\n")}\n`,
					"utf8",
				);
				for (const idx of [1, 2, 3]) {
					writeFileSync(
						join(seed, "specs", `s${idx}.md`),
						`---\ntitle: 卡住 ${idx}\nstages: [observe]\n---\n见 [断链](./missing-${idx}.md)\n`,
						"utf8",
					);
				}
				execSync("git add .", { cwd: seed });
				execSync('git -c user.name=t -c user.email=t@t commit -q -m "add 3 stuck specs"', { cwd: seed });
				execSync("git push -q origin HEAD:main", { cwd: seed });

				tidyBehavior = "noop";
				await completeMergeOnlyMr(14, "普通上线 14", "尝试清理前 3 篇");
				expect(tidyRuns).toHaveLength(2);
				expect(tidyRuns[1]?.prompt).toContain("specs/s1.md");
				expect(tidyRuns[1]?.prompt).toContain("specs/s3.md");
				// 前 3 篇均未修净且无新病灶 → 同指纹跳过,不空转烧 Token
				await completeMergeOnlyMr(15, "普通上线 15", "同指纹跳过");
				expect(tidyRuns).toHaveLength(2);

				// 新增排序靠后的第 4 篇断链 specs/z4.md → 必须被立刻选中,不被前 3 篇未修净项饿死
				writeFileSync(
					join(seed, "specs", "index.md"),
					`${[
						"# 索引",
						"- [仅非机械](./non-mech.md)",
						"- [机械清理样例](./mech-a.md)",
						"- [卡住1](./s1.md)",
						"- [卡住2](./s2.md)",
						"- [卡住3](./s3.md)",
						"- [新增4](./z4.md)",
					].join("\n")}\n`,
					"utf8",
				);
				writeFileSync(
					join(seed, "specs", "z4.md"),
					"---\ntitle: 新增 4\nstages: [observe]\n---\n见 [断链](./missing-4.md)\n",
					"utf8",
				);
				execSync("git add .", { cwd: seed });
				execSync('git -c user.name=t -c user.email=t@t commit -q -m "add 4th spec z4"', { cwd: seed });
				execSync("git push -q origin HEAD:main", { cwd: seed });
				await completeMergeOnlyMr(16, "普通上线 16", "第 4 篇新增病灶不被饿死");
				expect(tidyRuns).toHaveLength(3);
				expect(tidyRuns[2]?.prompt).toContain("specs/z4.md");
				expect(tidyRuns[2]?.prompt).not.toContain("- `specs/s1.md`");

				// 场景 6: shutdown() 后不再入队
				writeFileSync(
					join(seed, "specs", "z5.md"),
					"---\ntitle: 停机前新病灶\nstages: [observe]\n---\n见 `apps/release-agent/src/specs.ts:88`\n",
					"utf8",
				);
				execSync("git add .", { cwd: seed });
				execSync('git -c user.name=t -c user.email=t@t commit -q -m "add z5"', { cwd: seed });
				execSync("git push -q origin HEAD:main", { cwd: seed });
				await orch.shutdown();
				await completeMergeOnlyMr(17, "停机后上线 17", "不应再起 spec-tidy");
				expect(tidyRuns).toHaveLength(3);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});

		it("红队回归(P1-1/P1-3/P1-5 + 审批人体检摘要):瞬态重试清读取覆盖、热切只读拦在途写入、retro 仅允许审批人插话", async () => {
			const root = mkdtempSync(join(tmpdir(), "ra-orch-spec-tidy-rt-"));
			try {
				const remote = join(root, "remote.git");
				execSync(`git init --bare -b main "${remote}"`, { stdio: "ignore" });
				const seed = join(root, "seed");
				execSync(`git clone -q "${remote}" "${seed}"`, { stdio: "ignore" });
				mkdirSync(join(seed, "specs"), { recursive: true });
				writeFileSync(join(seed, "specs", "index.md"), "# 索引\n- [样例](./a.md)\n", "utf8");
				writeFileSync(
					join(seed, "specs", "a.md"),
					"---\ntitle: 样例\nstages: [observe]\n---\n参考 `apps/release-agent/src/specs.ts:12`\n",
					"utf8",
				);
				execSync("git add .", { cwd: seed });
				execSync('git -c user.name=t -c user.email=t@t commit -q -m "init"', { cwd: seed });
				execSync("git push -q origin HEAD:main", { cwd: seed });

				const realSpecs = new SpecRepo(join(root, "clone"), remote, "main", "token");
				let flipReadOnlyDuringSync = false;
				const wrappedSpecs: SpecSource = {
					async sync() {
						await realSpecs.sync();
						if (flipReadOnlyDuringSync) {
							flipReadOnlyDuringSync = false;
							config = { ...config, features: { execute: false } };
						}
					},
					load: () => realSpecs.load(),
					readSpec: (p, s, e) => realSpecs.readSpec(p, s, e),
					lint: (ctx) => realSpecs.lint(ctx),
					catalog: (ctx) => realSpecs.catalog(ctx),
					readFullSpec: (p) => realSpecs.readFullSpec(p),
					commitSpec: (input) => realSpecs.commitSpec(input),
					commitSpecWithReport: async (input, ctx) => {
						// P1-2: 模拟 commitSpecWithReport 内 sync/commit 之后、git push 之前热切为只读
						if (flipReadOnlyDuringSync) {
							flipReadOnlyDuringSync = false;
							const origBeforePush = input.beforePush;
							return realSpecs.commitSpecWithReport(
								{
									...input,
									beforePush: () => {
										config = { ...config, features: { execute: false } };
										origBeforePush?.();
									},
								},
								ctx,
							);
						}
						return realSpecs.commitSpecWithReport(input, ctx);
					},
					archiveSpec: (input) => realSpecs.archiveSpec(input),
				};
				const initialRemoteHead = execSync(`git --git-dir="${remote}" rev-parse refs/heads/main`, {
					encoding: "utf8",
				}).trim();
				let tidyAttempt = 0;
				let retryBlindWriteErr = "";
				let hotDisabledBeforePushErr = "";
				let approverChatPrompt = "";
				let authorChatPrompt = "";
				let authorChatTools: string[] = [];
				let retroPrompt = "";
				let releaseRetro!: () => void;
				let retroStartedResolve!: () => void;
				const retroGate = new Promise<void>((resolve) => {
					releaseRetro = resolve;
				});
				const retroStarted = new Promise<void>((resolve) => {
					retroStartedResolve = resolve;
				});
				const activeSessions = new Set<string>();
				const steered: Array<{ sessionId: string; input: string }> = [];

				const orch = orchestrator(fakeSandbox(), undefined, {
					specs: wrappedSpecs,
					timings: { pollMs: 0, packageTimeoutMs: 200, deployTimeoutMs: 200, stageRetryDelayMs: 0 },
					runtime: {
						isActive: (sid) => activeSessions.has(sid),
						steer: async (sid, input) => {
							steered.push({ sessionId: sid, input });
							return true;
						},
						shutdown: async () => {},
					},
					runStage: async (stageRun) => {
						const sid = stageRun.session.sessionId ?? `sid-${stageRun.session.stage}-${Date.now()}`;
						stageRun.onBegin?.(sid);
						const byName = new Map(stageRun.tools.map((t) => [t.name, t]));
						const invoke = async (name: string, id: string, params: Record<string, unknown>) => {
							const tool = byName.get(name);
							if (!tool) throw new Error(`missing tool ${name}`);
							const res = await tool.execute(id, params);
							return res.content.map((c) => ("text" in c ? c.text : "")).join("\n");
						};
						if (stageRun.session.stage === "spec-tidy") {
							tidyAttempt++;
							if (tidyAttempt === 1) {
								// P1-1: 首次完整读取后遇瞬态 503
								await invoke("release_read_spec", "c-r0", { path: "specs/a.md" });
								throw new Error("阶段会话结束,状态 failed:HTTP 503 overloaded");
							}
							// 第二次重试不得继承第一次的 readCoverage
							try {
								await invoke("release_update_spec", "c-blind", {
									path: "specs/a.md",
									content: "---\ntitle: 样例\nstages: [observe]\n---\n盲写\n",
									reason: "测试盲写拦截",
								});
							} catch (error) {
								retryBlindWriteErr = error instanceof Error ? error.message : String(error);
							}
							// 重新完整读取后,模拟在 commitSpecWithReport 已过入口检查、紧邻 git push 前热重载将 features.execute 切为 false → P1-2 阻断推送并自动回滚
							await invoke("release_read_spec", "c-r1", { path: "specs/a.md" });
							flipReadOnlyDuringSync = true;
							try {
								await invoke("release_update_spec", "c-ro", {
									path: "specs/a.md",
									content: "---\ntitle: 样例\nstages: [observe]\n---\n改用符号名 specs.ts 说明。\n",
									reason: "推送前热切只读测试",
								});
							} catch (error) {
								hotDisabledBeforePushErr = error instanceof Error ? error.message : String(error);
							}
							config = { ...config, features: { execute: true } };
							return { sessionId: sid, requestId: "req-tidy-2", text: "done" };
						}
						if (stageRun.session.stage === "retro") {
							retroPrompt = stageRun.prompt;
							activeSessions.add(sid);
							retroStartedResolve();
							await retroGate;
							activeSessions.delete(sid);
							return { sessionId: sid, requestId: "req-retro", text: "retro ok" };
						}
						if (stageRun.session.stage === "chat") {
							if (stageRun.session.role === "approver") approverChatPrompt = stageRun.prompt;
							if (stageRun.session.role === "author") {
								authorChatPrompt = stageRun.prompt;
								// P2-1: 仅采集工具名,断言放在 orch.idle() 外层执行避免被阶段异常兜底吞掉
								authorChatTools = [...byName.keys()];
							}
							await invoke("release_reply", "c-reply", { message: "ok" });
							return { sessionId: sid, requestId: "req-chat", text: "ok" };
						}
						await scriptedAgent(calls)(stageRun);
						return undefined;
					},
				});

				// 先移除预置 MR !1 以免祖先检查阻断 MR !20;触发 mergeOnly done 验证 P1-1 与 P1-3
				const savedMr1 = structuredClone(gitlab.mr(1));
				gitlab.mrs.delete(1);
				const approved20 = renderPanel(
					sampleState({
						status: "queued",
						analyzedSha: "sha-20",
						mergeOnly: true,
						jobs: { all: [], selected: [] },
						approved: {
							userId: APPROVER,
							at: "2026-12-21T00:00:00.000Z",
							sha: "sha-20",
							eventUuid: "evt-approve-20",
						},
					}),
					{ authorName: "作者", executeEnabled: true },
					KEY,
				);
				gitlab.mrs.set(20, {
					iid: 20,
					title: "验证重试与热重载",
					description: approved20,
					authorId: AUTHOR,
					authorName: "作者",
					sourceBranch: "fix/mr-20",
					targetBranch: "prod",
					sha: "sha-20",
					state: "opened",
					draft: false,
					detailedMergeStatus: "mergeable",
					labels: [],
					webUrl: "https://gitlab.example.com/g/sprite/-/merge_requests/20",
					mergeCommitSha: undefined,
				});
				await orch.reconcile();
				await orch.idle();
				expect(state(20)?.status, state(20)?.result).toBe("done");
				expect(tidyAttempt).toBe(2);
				expect(retryBlindWriteErr).toContain("尚未完整读取");
				expect(hotDisabledBeforePushErr).toContain("features.execute=false");
				// 确认远端裸仓 HEAD 与本地克隆 HEAD 均未推进,且工作区已干净回滚
				const remoteHeadAfterAbort = execSync(`git --git-dir="${remote}" rev-parse refs/heads/main`, {
					encoding: "utf8",
				}).trim();
				const localHeadAfterAbort = execSync("git rev-parse HEAD", {
					cwd: join(root, "clone"),
					encoding: "utf8",
				}).trim();
				expect(remoteHeadAfterAbort).toBe(initialRemoteHead);
				expect(localHeadAfterAbort).toBe(initialRemoteHead);
				expect(execSync("git status --porcelain", { cwd: join(root, "clone"), encoding: "utf8" }).trim()).toBe("");

				// 恢复 MR !1 并触发 retro,测试 P1-5(作者消息不得 steer retro,审批人可 steer)
				gitlab.mrs.set(1, savedMr1);
				const prevApproval = renderPanel(
					sampleState({ status: "pending_approval", analyzedSha: "sha1", sequence: 10 }),
					{ authorName: "作者", executeEnabled: true },
					KEY,
				);
				gitlab.mr(1).description = tick(prevApproval, "reject", true);
				await orch.onMergeRequestEvent(
					mrPayload(1, APPROVER, { previous: prevApproval, current: gitlab.mr(1).description }),
					"evt-retro-steer",
				);
				await retroStarted;
				const makeNote = (noteId: number, actorId: number, actorName: string, note: string) => ({
					object_kind: "note",
					project: { path_with_namespace: PROJECT },
					user: { id: actorId, name: actorName },
					merge_request: { iid: 1, target_branch: "prod" },
					object_attributes: { id: noteId, noteable_type: "MergeRequest", note, system: false },
				});
				// 作者发评论:不触发 steer,而是排队走独立 author 对话
				const authorNotePromise = orch.onNoteEvent(
					makeNote(991, AUTHOR, "作者", "@上线助手 帮改下 spec"),
					"evt-author-during-retro",
				);
				// 审批人发评论:允许直接 steer retro
				await orch.onNoteEvent(
					makeNote(992, APPROVER, "审批人", "@上线助手 顺手把行号也清了"),
					"evt-approver-during-retro",
				);
				expect(steered).toHaveLength(1);
				expect(steered[0]?.input).toContain("审批人");
				releaseRetro();
				await authorNotePromise;
				await orch.idle();

				// 复盘结束后再由审批人发一条独立对话,验证自动注入 Spec 体检提示(作者对话不注入)
				await orch.onNoteEvent(makeNote(993, APPROVER, "审批人", "@上线助手 看看 spec 健康度"), "evt-approver-chat-lint");
				await orch.idle();
				expect(retroPrompt).toContain("顺手清理纯机械病灶");
				expect(authorChatTools.length).toBeGreaterThan(0);
				expect(authorChatTools).not.toContain("release_update_spec");
				expect(authorChatTools).not.toContain("release_archive_spec");
				expect(authorChatPrompt).not.toContain("Spec 体检提示");
				expect(approverChatPrompt).toContain("Spec 体检提示");
				expect(approverChatPrompt).toContain("纯机械病灶");
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});
	});

	describe("钉钉卡片(AC13、AC14)", () => {
		let deliveries: CardDelivery[];
		let updates: Array<{ outTrackId: string; params: Record<string, string> }>;
		const cards: CardApi = {
			async deliver(card) {
				deliveries.push(card);
			},
			async update(outTrackId, params) {
				updates.push({ outTrackId, params });
			},
			async sendGroupMarkdown() {},
			async sendNoticeCard() {},
		};
		let clicks: number;
		const click = (orch: Orchestrator, card: CardDelivery | undefined, userId: string, action: string) =>
			orch
				.onCardAction({
					messageId: `msg-${clicks++}`,
					userId,
					outTrackId: card?.outTrackId ?? "",
					action,
				} satisfies CardAction)
				.then(async (result) => {
					await orch.idle();
					return result;
				});

		beforeEach(() => {
			deliveries = [];
			updates = [];
			clicks = 1;
			config = parseConfig({
				...baseConfig,
				members: { ...baseConfig.members, "7": { name: "路人", dingtalkUserId: "ding-other" } },
				dingtalkApp: { robotCode: "robot", cardTemplateId: "tpl.schema", openConversationId: "cid==" },
			});
		});

		it("分析完成后给提单人发待确认卡片,不再发群消息", async () => {
			const orch = orchestrator(fakeSandbox(), undefined, { cards });
			await openAndAnalyze(orch);
			expect(deliveries).toHaveLength(1);
			expect(deliveries[0]).toMatchObject({
				cardTemplateId: "tpl.schema",
				openConversationId: "cid==",
				robotCode: "robot",
				atUserIds: { "ding-author": "作者" },
				cardParamMap: {
					lastMessage: "请 作者 确认上线 !1",
					type: "待 作者 确认",
					amount: "deploy-submit-a",
					mrUrl: "https://gitlab.example.com/g/sprite/-/merge_requests/1",
					statusUrl: "",
					status: "",
				},
			});
			// 提示写明谁来点;说明以摘要开头,不再贴 MR 网址(整张卡片点击打开 MR)
			expect(deliveries[0]?.cardParamMap.hint).toContain("请提单人 作者 点「同意」确认上线");
			expect(deliveries[0]?.cardParamMap.reason?.split("\n")[0]).toBe("只改了 a");
			expect(deliveries[0]?.cardParamMap.reason).not.toContain("http");
			expect(deliveries[0]?.cardParamMap.createTime).toMatch(/^提单人 作者 · \d{2}-\d{2} \d{2}:\d{2}$/);
			expect(gitlab.mr(1).description).not.toContain("查看值班台");
			expect(state(1)?.card).toEqual({ outTrackId: deliveries[0]?.outTrackId, kind: "confirm" });
			expect(sent).toEqual([]);
		});

		it("配置 statusUrl 时待确认卡片、待审批卡片与 MR 面板均附带对应 MR 值班台直达链接", async () => {
			config = parseConfig({ ...config, statusUrl: "https://ra.example.com/" });
			const orch = orchestrator(fakeSandbox(), undefined, { cards });
			await openAndAnalyze(orch);

			expect(deliveries[0]?.cardParamMap.statusUrl).toBe("https://ra.example.com/#mr/sprite_1");
			expect(deliveries[0]?.cardParamMap.reason).not.toContain("http");
			expect(gitlab.mr(1).description).toContain("· [查看值班台](https://ra.example.com/#mr/sprite_1)");

			expect(await click(orch, deliveries[0], "ding-author", "agree")).toEqual({ status: "agree" });
			expect(deliveries[1]?.cardParamMap.statusUrl).toBe("https://ra.example.com/#mr/sprite_1");
			expect(deliveries[1]?.cardParamMap.reason).not.toContain("http");
			expect(gitlab.mr(1).description).toContain("· [查看值班台](https://ra.example.com/#mr/sprite_1)");
		});

		it("首次分析期间收到二次 MR 事件或定时对账,只跑一次分析且只发一张待确认卡片", async () => {
			let started!: () => void;
			let release!: () => void;
			const firstStarted = new Promise<void>((resolve) => {
				started = resolve;
			});
			const allowFinish = new Promise<void>((resolve) => {
				release = resolve;
			});
			let analyzeCalls = 0;
			const orch = orchestrator(fakeSandbox(), undefined, {
				cards,
				runStage: async (run) => {
					if (run.session.stage === "analyze") {
						analyzeCalls++;
						if (analyzeCalls === 1) {
							started();
							await allowFinish;
						}
						const report = run.tools.find((t) => t.name === "release_report_analysis");
						await report?.execute("c-analyze", {
							summary: "只改了 a",
							jobs: [{ name: "deploy-submit-a", recommended: true, reason: "改动在 a" }],
							checks: [],
							risks: [],
							postActions: ["验证"],
						});
					}
				},
			});
			const first = orch.onMergeRequestEvent(mrPayload(1, AUTHOR, { action: "open" }), "evt-open-dup");
			await firstStarted;
			// 首次分析尚未写回面板时,模拟 GitLab 二次事件与定时对账重入
			await orch.onMergeRequestEvent(mrPayload(1, AUTHOR, { action: "update" }), "evt-update-dup");
			await orch.reconcile();
			release();
			await first;
			await orch.idle();
			expect(analyzeCalls).toBe(1);
			expect(deliveries).toHaveLength(1);
		});

		it("提单人点同意:面板变待审批,待确认卡片显示已确认,审批人收到待审批卡片", async () => {
			const orch = orchestrator(fakeSandbox(), undefined, { cards });
			await openAndAnalyze(orch);
			expect(await click(orch, deliveries[0], "ding-author", "agree")).toEqual({ status: "agree" });
			expect(state(1)?.status).toBe("pending_approval");
			expect(updates).toContainEqual({
				outTrackId: deliveries[0]?.outTrackId,
				params: { status: "agree", type: "已确认", hint: "等待审批人批准" },
			});
			expect(deliveries[1]?.atUserIds).toEqual({ "ding-approver": "审批人" });
			expect(deliveries[1]?.cardParamMap).toMatchObject({
				lastMessage: "请 审批人 审批上线 !1",
				type: "待 审批人 审批",
			});
			expect(deliveries[1]?.cardParamMap.hint).toContain("请审批人 审批人 点「同意」批准上线");
			expect(state(1)?.card).toEqual({ outTrackId: deliveries[1]?.outTrackId, kind: "approval" });
		});

		it("既不是作者也不在白名单的人点卡片:状态不变,群里 @点击人说明原因", async () => {
			const orch = orchestrator(fakeSandbox(), undefined, { cards });
			await openAndAnalyze(orch);
			expect(await click(orch, deliveries[0], "ding-other", "agree")).toEqual({});
			expect(state(1)?.status).toBe("pending_confirm");
			expect(sent.at(-1)?.atUserIds).toEqual(["ding-other"]);
			expect(sent.at(-1)?.text).toContain("只有 MR 作者或白名单成员可以确认上线");
			expect(await click(orch, deliveries[0], "ding-stranger", "agree")).toEqual({});
			expect(sent.at(-1)?.text).toContain("不在上线助手的成员名单里");
		});

		it("在 GitLab 面板确认后卡片同步为已确认,再点旧卡片提示已失效", async () => {
			const orch = orchestrator(fakeSandbox(), undefined, { cards });
			await openAndAnalyze(orch);
			await tickAs(orch, 1, AUTHOR, "confirm", true);
			expect(updates).toContainEqual({
				outTrackId: deliveries[0]?.outTrackId,
				params: { status: "agree", type: "已确认", hint: "等待审批人批准" },
			});
			expect(await click(orch, deliveries[0], "ding-author", "agree")).toEqual({});
			expect(sent.at(-1)?.text).toContain("已失效");
		});

		it("推新提交重新分析后,旧的待确认卡片标为作废并发新卡片", async () => {
			const orch = orchestrator(fakeSandbox(), undefined, { cards });
			await openAndAnalyze(orch);
			gitlab.mr(1).sha = "sha2";
			await orch.onMergeRequestEvent(mrPayload(1, AUTHOR, { oldrev: "sha1" }), "evt-push");
			await orch.idle();
			expect(updates[0]?.outTrackId).toBe(deliveries[0]?.outTrackId);
			expect(updates[0]?.params).toMatchObject({ status: "reject", type: "已作废" });
			expect(deliveries).toHaveLength(2);
			expect(state(1)?.card?.outTrackId).toBe(deliveries[1]?.outTrackId);
		});

		it("同提交显式重查后,旧的待确认卡片也先标为作废再发新卡片", async () => {
			const orch = orchestrator(fakeSandbox(), undefined, {
				cards,
				runStage: async (run) => {
					if (run.session.stage === "analyze") {
						const report = run.tools.find((t) => t.name === "release_report_analysis");
						await report?.execute("c-analyze", {
							summary: "只改了 a",
							jobs: [{ name: "deploy-submit-a", recommended: true, reason: "改动在 a" }],
							checks: [],
							risks: [],
							postActions: ["验证"],
						});
					} else if (run.session.stage === "chat") {
						const recheck = run.tools.find((t) => t.name === "release_recheck");
						await recheck?.execute("c-recheck", { reason: "补充描述后复查" });
					}
				},
			});
			await openAndAnalyze(orch);
			expect(deliveries).toHaveLength(1);
			await orch.onNoteEvent(
				{
					object_kind: "note",
					user: { id: AUTHOR, name: "作者" },
					project: { path_with_namespace: "g/sprite" },
					merge_request: { iid: 1, target_branch: "prod" },
					object_attributes: { id: 9001, noteable_type: "MergeRequest", note: "/ra 请重新分析", system: false },
				},
				"note-recheck-same-sha",
			);
			await orch.idle();
			expect(updates[0]?.outTrackId).toBe(deliveries[0]?.outTrackId);
			expect(updates[0]?.params).toMatchObject({ status: "reject", type: "已作废" });
			expect(deliveries).toHaveLength(2);
			expect(state(1)?.card?.outTrackId).toBe(deliveries[1]?.outTrackId);
		});

		it("同一次点击被钉钉重推时只处理一次", async () => {
			const orch = orchestrator(fakeSandbox(), undefined, { cards });
			await openAndAnalyze(orch);
			const action = {
				messageId: "same",
				userId: "ding-author",
				outTrackId: deliveries[0]?.outTrackId ?? "",
				action: "agree",
			};
			expect(await orch.onCardAction(action)).toEqual({ status: "agree" });
			expect(await orch.onCardAction(action)).toEqual({});
		});

		it("审批卡片点同意开始上线并完成,点拒绝即驳回", async () => {
			const orch = orchestrator(fakeSandbox(), undefined, { cards });
			await openAndAnalyze(orch);
			await click(orch, deliveries[0], "ding-author", "agree");
			expect(await click(orch, deliveries[1], "ding-approver", "agree")).toEqual({ status: "agree" });
			expect(gitlab.merges).toEqual([{ iid: 1, sha: "sha1" }]);
			expect(state(1)?.status).toBe("done");
			expect(updates).toContainEqual({
				outTrackId: deliveries[1]?.outTrackId,
				params: { status: "agree", type: "已批准", hint: "已开始上线,进度见 MR 面板" },
			});

			gitlab.mrs.set(2, { ...structuredClone(gitlab.mr(1)), iid: 2, state: "opened", description: "发布 a" });
			await orch.onMergeRequestEvent(mrPayload(2, AUTHOR, { action: "open" }), "evt-open-2");
			await orch.idle();
			const confirmCard = deliveries.find((card) => card.outTrackId.includes("-2-confirm-"));
			await click(orch, confirmCard, "ding-author", "agree");
			const approvalCard = deliveries.find((card) => card.outTrackId.includes("-2-approval-"));
			expect(await click(orch, approvalCard, "ding-approver", "reject")).toEqual({ status: "reject" });
			expect(state(2)?.status).toBe("rejected");
		});

		it("审批人在待确认卡片点同意:直接批准上线,确认卡片显示已批准,不再发待审批卡片", async () => {
			const orch = orchestrator(fakeSandbox(), undefined, { cards });
			await openAndAnalyze(orch);
			expect(await click(orch, deliveries[0], "ding-approver", "agree")).toEqual({ status: "agree" });
			expect(gitlab.merges).toEqual([{ iid: 1, sha: "sha1" }]);
			expect(state(1)?.status).toBe("done");
			expect(state(1)?.confirmed?.userId).toBe(APPROVER);
			expect(deliveries).toHaveLength(1);
			expect(updates).toContainEqual({
				outTrackId: deliveries[0]?.outTrackId,
				params: { status: "agree", type: "已批准", hint: "已开始上线,进度见 MR 面板" },
			});
		});

		it("推迟时群里 @提单人并写明原因", async () => {
			const agent = scriptedAgent(calls);
			const orch = orchestrator(fakeSandbox(), undefined, {
				cards,
				runStage: async (run) => {
					const defer = run.tools.find((tool) => tool.name === "release_defer");
					if (run.tools.some((tool) => tool.name === "release_merge") && defer) {
						await (defer.execute as unknown as (id: string, params: unknown) => Promise<unknown>)("call-1", {
							minutes: 30,
							reason: "生产库还没有 c_reasoning 列",
						});
						return;
					}
					await agent(run);
				},
			});
			await openAndAnalyze(orch);
			await click(orch, deliveries[0], "ding-author", "agree");
			await click(orch, deliveries[1], "ding-approver", "agree");
			expect(state(1)?.status).toBe("deferred");
			const deferred = sent.find((message) => message.title.includes("已推迟"));
			expect(deferred?.atUserIds).toEqual(["ding-author"]);
			expect(deferred?.text).toContain("生产库还没有 c_reasoning 列");
		});
	});

	describe("同仓合批(AC12)", () => {
		const A = "deploy-submit-a";
		const B = "deploy-submit-b";

		/** 构造一张已批准、等待上线的 MR;description 为面板外的作者内容 */
		const approvedMr = (iid: number, at: string, overrides: Partial<PanelState> = {}, description = ""): MergeRequest => {
			const approvedState = sampleState({
				status: "queued",
				analyzedSha: `sha-${iid}`,
				confirmed: { userId: AUTHOR, at, sha: `sha-${iid}` },
				approved: { userId: APPROVER, at, sha: `sha-${iid}`, eventUuid: `e-${iid}` },
				...overrides,
			});
			return {
				iid,
				title: `MR ${iid}`,
				description: replacePanel(
					description,
					renderPanel(approvedState, { authorName: "作者", executeEnabled: true }, KEY),
				),
				authorId: AUTHOR,
				authorName: "作者",
				sourceBranch: `fix/${iid}`,
				targetBranch: "prod",
				sha: `sha-${iid}`,
				state: "opened",
				draft: false,
				detailedMergeStatus: "mergeable",
				labels: [config.labels.in_progress],
				webUrl: `https://gitlab.example.com/g/sprite/-/merge_requests/${iid}`,
				mergeCommitSha: undefined,
			};
		};
		const workorder = (iid: number) => `[工单 ${iid}](https://gitlab.example.com/g/workorders/-/work_items/${iid})`;
		const both = { all: [A, B], selected: [A, B] };

		/** 把一张 MR 改成"已由本服务合并"的样子,并补上它的合并流水线 */
		const mergedMr = (mr: MergeRequest, overrides: Partial<PanelState>): MergeRequest => {
			const current = readState(mr.description, KEY) as PanelState;
			const merged = { ...current, mergeCommitSha: `merge-${mr.iid}`, ...overrides };
			return {
				...mr,
				state: "merged",
				mergeCommitSha: `merge-${mr.iid}`,
				description: replacePanel(mr.description, renderPanel(merged, { authorName: "作者", executeEnabled: true }, KEY)),
			};
		};

		beforeEach(() => {
			gitlab.mrs.clear();
		});

		it("窗口内批准的两单按批准顺序合并,job 取并集各点一次,整批只观察一次、只发一条汇总", async () => {
			gitlab.mrs.set(3, approvedMr(3, "2026-12-11T02:01:00.000Z", { jobs: both }, workorder(601)));
			gitlab.mrs.set(2, approvedMr(2, "2026-12-11T02:00:00.000Z", {}, workorder(600)));
			const orch = orchestrator();
			await orch.reconcile();
			await orch.idle();

			expect(gitlab.merges.map((merge) => merge.iid)).toEqual([2, 3]);
			expect(gitlab.plays).toEqual([A, B]);
			expect(calls.filter((call) => call === "release_merge")).toHaveLength(2);
			expect(calls.filter((call) => call === "release_play_jobs")).toHaveLength(1);
			expect(calls.filter((call) => call === "release_report_result")).toHaveLength(1);
			for (const iid of [2, 3]) {
				expect(state(iid)).toMatchObject({ status: "done", batch: { members: [2, 3], jobs: [A, B] } });
				expect(gitlab.mr(iid).labels).toEqual([config.labels.done]);
				expect(gitlab.mr(iid).description).toContain("同批上线:!2、!3");
			}
			const results = sent.filter((message) => message.title.includes("已上线"));
			expect(results).toHaveLength(1);
			expect(results[0]?.title).toContain("!2、!3");
			expect(results[0]?.atUserIds).toEqual(["ding-author", "ding-approver"]);
			expect(results[0]?.text).toContain("!3 发布后动作:发起补缺批次");
			expect(gitlab.issueLabels.map((item) => item.iid).sort()).toEqual([600, 601]);
		});

		it("批内一单批准后 HEAD 变化:它退回待确认并退出本批,另一单照常上线", async () => {
			gitlab.mrs.set(2, approvedMr(2, "2026-12-11T02:00:00.000Z"));
			gitlab.mrs.set(3, { ...approvedMr(3, "2026-12-11T02:01:00.000Z"), sha: "sha-3-new" });
			const orch = orchestrator();
			await orch.reconcile();
			await orch.idle();

			expect(gitlab.merges.map((merge) => merge.iid)).toEqual([2]);
			expect(state(3)).toMatchObject({ status: "pending_confirm" });
			expect(state(3)?.batch).toBeUndefined();
			expect(state(2)).toMatchObject({ status: "done", batch: { members: [2] } });
			expect(gitlab.mr(2).description).not.toContain("同批上线");
		});

		it("批次开始执行后才批准的单子进入下一批", async () => {
			gitlab.mrs.set(2, approvedMr(2, "2026-12-11T02:00:00.000Z"));
			gitlab.onMerged = (iid) => {
				if (iid === 2) gitlab.mrs.set(3, approvedMr(3, new Date().toISOString()));
			};
			const orch = orchestrator();
			await orch.reconcile();
			await orch.idle();

			expect(gitlab.merges.map((merge) => merge.iid)).toEqual([2, 3]);
			expect(gitlab.plays).toEqual([A, A]);
			expect(state(2)).toMatchObject({ status: "done", batch: { members: [2] } });
			expect(state(3)).toMatchObject({ status: "done", batch: { members: [3] } });
			expect(sent.filter((message) => message.title.includes("已上线"))).toHaveLength(2);
		});

		it("合批窗口从最近一次批准算起,到点后才成批", async () => {
			config = { ...config, batchWindowMinutes: 3 };
			let clock = Date.parse("2026-12-11T02:02:00.000Z");
			const sleeps: number[] = [];
			gitlab.mrs.set(2, approvedMr(2, "2026-12-11T02:00:00.000Z"));
			gitlab.mrs.set(3, approvedMr(3, "2026-12-11T02:01:00.000Z"));
			const orch = orchestrator(fakeSandbox(), undefined, {
				now: () => new Date(clock),
				sleep: async (ms) => {
					sleeps.push(ms);
					clock += Math.max(ms, 1000);
				},
			});
			await orch.reconcile();
			await orch.idle();

			// 最近一次批准在 02:01,窗口 3 分钟,02:02 时还要等 2 分钟
			expect(sleeps[0]).toBe(2 * 60_000);
			expect(gitlab.merges.map((merge) => merge.iid)).toEqual([2, 3]);
			expect(state(2)?.batch?.members).toEqual([2, 3]);
		});

		it("不同仓库各有一条上线线:一个仓库卡住时另一个仓库照常上线", async () => {
			config = parseConfig({ ...baseConfig, projects: [{ path: PROJECT }, { path: "g/platform" }] });
			gitlab.mrs.set(2, approvedMr(2, "2026-12-11T02:00:00.000Z"));
			gitlab.mrs.set(5, approvedMr(5, "2026-12-11T02:01:00.000Z"));
			gitlab.mrProject.set(5, "g/platform");
			let release = () => {};
			gitlab.mergeGates.set(
				2,
				new Promise<void>((resolve) => {
					release = resolve;
				}),
			);
			const orch = orchestrator();
			await orch.reconcile();

			await vi.waitFor(() => expect(state(5)?.status).toBe("done"));
			expect(state(2)?.status).toBe("merging");
			release();
			await orch.idle();
			expect(state(2)?.status).toBe("done");
		});

		it("合并阶段中途重启:已合并的成员不重复合并,剩下的继续合并后整批上线", async () => {
			const batch = { id: "2@x", members: [2, 3] };
			gitlab.mrs.set(2, mergedMr(approvedMr(2, "2026-12-11T02:00:00.000Z"), { status: "deploying", batch }));
			gitlab.mrs.set(3, approvedMr(3, "2026-12-11T02:01:00.000Z", { batch }));
			gitlab.addPipeline("merge-2");
			const orch = orchestrator();
			await orch.reconcile();
			await orch.idle();

			expect(gitlab.merges.map((merge) => merge.iid)).toEqual([3]);
			expect(gitlab.plays).toEqual([A]);
			expect(state(2)).toMatchObject({ status: "done", batch: { members: [2, 3] } });
			expect(state(3)?.status).toBe("done");
		});

		it("点 job 阶段中途重启:已点的 job 不重复点,继续点下一个", async () => {
			const pipeline = gitlab.addPipeline("merge-3");
			const jobs = gitlab.jobs.get(gitlab.children.get(pipeline.id) as number) as Job[];
			for (const job of jobs) if (job.name.endsWith("-a")) job.status = "success";
			const submitA = jobs.find((job) => job.name === A) as Job;
			const progress: Partial<PanelState> = {
				status: "deploying",
				batch: { id: "2@x", members: [2, 3], jobs: [A, B] },
				pipelineId: pipeline.id,
				played: { [A]: submitA.id },
			};
			gitlab.mrs.set(2, mergedMr(approvedMr(2, "2026-12-11T02:00:00.000Z"), progress));
			gitlab.mrs.set(3, mergedMr(approvedMr(3, "2026-12-11T02:01:00.000Z", { jobs: both }), progress));
			const orch = orchestrator();
			await orch.reconcile();
			await orch.idle();

			expect(gitlab.merges).toEqual([]);
			expect(gitlab.plays).toEqual([B]);
			expect(state(2)?.status).toBe("done");
			expect(state(3)?.status).toBe("done");
		});

		it("CHK-001:合并前和批次上线前的会话能看到各成员分析时记录的前置条件和风险", async () => {
			const ddl = { level: "warn" as const, text: "先单独执行 70_chat_message_reasoning.sql 并回填执行凭证" };
			const base = sampleState().analysis;
			gitlab.mrs.set(2, approvedMr(2, "2026-12-11T02:00:00.000Z", { analysis: { ...base, checks: [ddl] } }));
			gitlab.mrs.set(
				3,
				approvedMr(3, "2026-12-11T02:01:00.000Z", { analysis: { ...base, risks: ["缺列会影响普通聊天"] } }),
			);
			const prompts: string[] = [];
			const agent = scriptedAgent(calls);
			const orch = orchestrator(fakeSandbox(), undefined, {
				runStage: async (run) => {
					prompts.push(run.prompt);
					await agent(run);
				},
			});
			await orch.reconcile();
			await orch.idle();

			const preMerge = prompts.find((prompt) => prompt.includes("## 阶段:pre-merge") && prompt.includes("MR:!2 "));
			expect(preMerge).toContain("!2 签名审批:源提交 sha-2 已确认并批准");
			expect(preMerge).toContain("普通人工验收");
			expect(preMerge).toContain(`!2 分析检查:⚠️ ${ddl.text}`);
			const preDeploy = prompts.find((prompt) => prompt.includes("## 阶段:pre-deploy"));
			expect(preDeploy).toContain("!2 签名审批:源提交 sha-2 已确认并批准");
			expect(preDeploy).toContain("!3 签名审批:源提交 sha-3 已确认并批准");
			expect(preDeploy).toContain(`!2 分析检查:⚠️ ${ddl.text}`);
			expect(preDeploy).toContain("!3 风险:缺列会影响普通聊天");
			expect(preDeploy).toContain("### !2 MR 2");
			expect(preDeploy).toContain("两者都确认不了时调用 release_defer");
		});

		it("推迟到期后按本次签名复查，旧的人工验收警告保留为风险", async () => {
			const at = "2026-12-11T02:00:00.000Z";
			const warning = "请用含修复的版本完成人工验收，核实 PDF 正文和翻页";
			const analysis = { ...sampleState().analysis, checks: [{ level: "warn" as const, text: warning }] };
			const mr = approvedMr(2, at, { analysis }, "待测试环境人工验收，验收后由负责人决定是否上线。");
			gitlab.mrs.set(
				2,
				mergedMr(mr, {
					status: "deferred",
					deferUntil: at,
					batch: { id: "2@x", members: [2], jobs: [A] },
					result: "推迟 20 分钟，等待验收记录",
					sessionId: "previous-release",
				}),
			);
			gitlab.addPipeline("merge-2");
			const agent = scriptedAgent(calls);
			const stages: StageRun[] = [];
			const orch = orchestrator(fakeSandbox(), undefined, {
				now: () => new Date(at),
				runStage: async (run) => {
					stages.push(run);
					await agent(run);
				},
			});
			await orch.reconcile();
			await orch.idle();
			const deploy = stages.find((run) => run.prompt.includes("## 阶段:pre-deploy"));
			expect(deploy?.prompt).toContain("!2 签名审批:源提交 sha-2 已确认并批准");
			expect(deploy?.prompt).toContain(warning);
			expect(deploy?.prompt).toContain("普通人工验收");
			expect(deploy?.prompt).toContain("不得仅因此推迟");
			expect(deploy?.prompt).toContain("生产 DDL");
			expect(deploy?.prompt).toContain("审批人明确要求");
			expect(gitlab.merges).toEqual([]);
			expect(gitlab.plays).toEqual([A]);
			expect(state(2)?.status).toBe("done");
		});

		it("合批中普通验收风险和必需的生产 DDL 并存时，仍能因缺列推迟整批", async () => {
			const at = "2026-12-11T02:00:00.000Z";
			const base = sampleState().analysis;
			const prerequisite = "生产 DDL 尚未执行，新版查询必需的列不存在";
			gitlab.mrs.set(2, approvedMr(2, at, { analysis: { ...base, risks: ["待浏览器人工验收"] } }));
			gitlab.mrs.set(3, approvedMr(3, at, { analysis: { ...base, checks: [{ level: "warn", text: prerequisite }] } }));
			const agent = scriptedAgent(calls);
			let prompt = "";
			const orch = orchestrator(fakeSandbox(), undefined, {
				runStage: async (run) => {
					if (run.session.stage !== "pre-deploy") return agent(run);
					prompt = run.prompt;
					const defer = run.tools.find((tool) => tool.name === "release_defer");
					await defer?.execute("wait-for-ddl", { minutes: 10, reason: prerequisite });
				},
			});
			await orch.reconcile();
			await orch.idle();
			expect(prompt).toContain("!2 风险:待浏览器人工验收");
			expect(prompt).toContain(`!3 分析检查:⚠️ ${prerequisite}`);
			expect(prompt).toContain("批准不能代替生产依赖的核实");
			for (const iid of [2, 3]) {
				expect(state(iid)?.status).toBe("deferred");
				expect(state(iid)?.result).toContain(prerequisite);
			}
			expect(gitlab.plays).toEqual([]);
		});

		it("整批失败:成员都标失败,只发一条失败通知、只复盘一次,后续 job 不再点击", async () => {
			gitlab.verifyFails.add("deploy-verify-a");
			gitlab.mrs.set(2, approvedMr(2, "2026-12-11T02:00:00.000Z"));
			gitlab.mrs.set(3, approvedMr(3, "2026-12-11T02:01:00.000Z", { jobs: both }));
			const orch = orchestrator();
			await orch.reconcile();
			await orch.idle();

			expect(gitlab.plays).toEqual([A]);
			for (const iid of [2, 3]) {
				expect(state(iid)?.status).toBe("failed");
				expect(state(iid)?.result).toContain(`未点击的 job:${B}`);
			}
			const failures = sent.filter((message) => message.title.includes("上线失败"));
			expect(failures).toHaveLength(1);
			expect(failures[0]?.atUserIds).toEqual(["ding-approver"]);
			expect(calls.filter((call) => call === "retro")).toHaveLength(1);
		});

		it("单 MR 或退化为 1 个已合并 MR 时沿用该 MR 自身 release 会话,0 个已合并 MR 直接退出不建 batch 会话", async () => {
			// 场景 A: 两单入批,一单批准后 HEAD 变化退出,仅剩 !2 合并 → 沿用 !2 自己的 release 会话
			const sid2 = "aaaaaaaa-2-release-20261211100000-0002";
			gitlab.mrs.set(2, approvedMr(2, "2026-12-11T02:00:00.000Z", { sessionId: sid2 }));
			gitlab.mrs.set(3, { ...approvedMr(3, "2026-12-11T02:01:00.000Z"), sha: "sha-3-moved" });
			const seen: Array<{ stage: string; sessionStage?: string; sessionId?: string; batchId?: string }> = [];
			const baseAgent = scriptedAgent(calls);
			const orch = orchestrator(fakeSandbox(), undefined, {
				runStage: async (run) => {
					seen.push({
						stage: run.session.stage,
						sessionStage: run.session.sessionStage,
						sessionId: run.session.sessionId,
						batchId: run.session.batchId,
					});
					await baseAgent(run);
				},
			});
			await orch.reconcile();
			await orch.idle();

			expect(seen.map((s) => s.stage)).toEqual(["pre-merge", "pre-deploy", "observe"]);
			expect(seen.every((s) => s.sessionId === sid2 && s.sessionStage === "release" && s.batchId === undefined)).toBe(
				true,
			);

			// 场景 B: 两单都在合并前退出(0 个已合并 MR) → 不进部署,不创建任何 batch 会话
			gitlab.mrs.clear();
			gitlab.plays.length = 0;
			seen.length = 0;
			gitlab.mrs.set(4, { ...approvedMr(4, "2026-12-11T02:00:00.000Z"), sha: "sha-4-moved" });
			gitlab.mrs.set(5, { ...approvedMr(5, "2026-12-11T02:01:00.000Z"), sha: "sha-5-moved" });
			await orch.reconcile();
			await orch.idle();
			expect(seen).toHaveLength(0);
			expect(gitlab.plays).toHaveLength(0);
		});

		it("多 MR 合批(≥2)使用独立 batch 会话贯通 pre-deploy → observe → retro,跨重启按 (project, batchId, batchIids) 精确恢复且隔离单 MR 对话", async () => {
			const storeDir = mkdtempSync(join(tmpdir(), "ra-batch-sess-"));
			try {
				const store = new FileSessionStore(storeDir);
				const sid2 = "bbbbbbbb-2-release-20261211100000-0002";
				const sid3 = "bbbbbbbb-3-release-20261211100000-0003";
				gitlab.mrs.set(2, approvedMr(2, "2026-12-11T02:00:00.000Z", { sessionId: sid2 }));
				gitlab.mrs.set(3, approvedMr(3, "2026-12-11T02:01:00.000Z", { jobs: both, sessionId: sid3 }));
				gitlab.verifyFails.add("deploy-verify-a");

				const runs: Array<{
					stage: string;
					sessionId?: string;
					sessionStage?: string;
					batchId?: string;
					batchIids?: number[];
					prompt: string;
				}> = [];
				const baseAgent = scriptedAgent(calls);
				const persistStage = async (run: StageRun) => {
					const sid = run.session.sessionId ?? "fallback";
					const existing = await store.read(sid);
					if (!existing) {
						store.begin({
							sessionId: sid,
							project: run.session.project,
							iid: run.session.iid,
							stage: run.session.sessionStage ?? run.session.stage,
							...(run.session.batchId ? { batchId: run.session.batchId } : {}),
							...(run.session.batchIids ? { batchIids: run.session.batchIids } : {}),
							startedAt: new Date().toISOString(),
						});
					}
					store.recordRequest(
						sid,
						`req-${runs.length}`,
						{ stage: run.session.stage, trigger: "stage", startedAt: new Date().toISOString() },
						{ batchId: run.session.batchId, batchIids: run.session.batchIids },
					);
					run.onBegin?.(sid);
					runs.push({
						stage: run.session.stage,
						sessionId: sid,
						sessionStage: run.session.sessionStage,
						batchId: run.session.batchId,
						batchIids: run.session.batchIids,
						prompt: run.prompt,
					});
					await baseAgent(run);
					await store.save(
						{ host: "h", subject: { kind: "service", id: "s" }, sessionId: sid },
						{
							version: 1,
							workspaceId: run.session.project,
							lastSequence: runs.length,
							artifacts: [],
							operations: [],
							requests: [],
							messages: [],
						},
					);
				};

				const orch1 = orchestrator(fakeSandbox(), undefined, { sessions: store, runStage: persistStage });
				await orch1.reconcile();
				await orch1.idle();

				const preMergeRuns = runs.filter((r) => r.stage === "pre-merge");
				expect(preMergeRuns.map((r) => r.sessionId)).toEqual([sid2, sid3]);

				// pre-deploy / observe(诊断) / retro 全部落在同一个独立 batch 会话上,绝不污染 !2 或 !3 的私有会话
				const batchRuns = runs.filter((r) => ["pre-deploy", "observe", "retro"].includes(r.stage));
				expect(batchRuns.map((r) => r.stage)).toEqual(["pre-deploy", "observe", "retro"]);
				const batchSessionId = batchRuns[0]?.sessionId;
				expect(batchSessionId).toMatch(/-2-batch-/);
				expect(batchSessionId).not.toBe(sid2);
				expect(batchSessionId).not.toBe(sid3);
				for (const item of batchRuns) {
					expect(item.sessionId).toBe(batchSessionId);
					expect(item.sessionStage).toBe("batch");
					expect(item.batchIids).toEqual([2, 3]);
					expect(item.batchId).toBeTruthy();
					expect(item.prompt).toContain("## 合批上下文");
				}
				// 全批成员的 evidence 都指向独立 batch 会话,供值班台「追查原因」定位
				for (const iid of [2, 3]) {
					expect(state(iid)?.evidence?.sessionId).toBe(batchSessionId);
					expect(state(iid)?.sessionId).toBe(iid === 2 ? sid2 : sid3);
				}

				// 跨重启恢复:新 Orchestrator 实例传入同一 FileSessionStore,在 observing 恢复时复用同一个 batch 会话
				const batchId = state(2)?.batch?.id as string;
				for (const iid of [2, 3]) {
					const cur = state(iid) as PanelState;
					gitlab.mrs.set(iid, {
						...gitlab.mr(iid),
						labels: [config.labels.in_progress],
						description: replacePanel(
							gitlab.mr(iid).description,
							renderPanel(
								{ ...cur, status: "observing", observeSince: "2026-12-11T02:00:00.000Z" },
								{ authorName: "作者", executeEnabled: true },
								KEY,
							),
						),
					});
				}
				const recoveredRuns: Array<{ stage: string; sessionId?: string; prompt: string }> = [];
				const orch2 = orchestrator(fakeSandbox(), undefined, {
					sessions: store,
					runStage: async (run) => {
						recoveredRuns.push({ stage: run.session.stage, sessionId: run.session.sessionId, prompt: run.prompt });
						await baseAgent(run);
					},
				});
				await orch2.reconcile();
				await orch2.idle();
				expect(recoveredRuns).toHaveLength(1);
				expect(recoveredRuns[0]?.stage).toBe("observe");
				expect(recoveredRuns[0]?.sessionId).toBe(batchSessionId);
				expect(recoveredRuns[0]?.prompt).toContain("## 续跑说明");
				expect(recoveredRuns[0]?.prompt).toContain("同一合批");

				// MR 人类对话留在 !2 自己的 release 会话,只注入只读合批进度摘要,不串写到 batch 会话
				const chatRuns: Array<{ sessionId?: string; prompt: string }> = [];
				const orchChat = orchestrator(fakeSandbox(), undefined, {
					sessions: store,
					runStage: async (run) => {
						chatRuns.push({ sessionId: run.session.sessionId, prompt: run.prompt });
						return { sessionId: run.session.sessionId ?? sid2, requestId: "r-c", text: "合批已完成" };
					},
				});
				await orchChat.onNoteEvent(
					{
						object_kind: "note",
						user: { id: AUTHOR },
						project: { path_with_namespace: PROJECT },
						merge_request: { iid: 2, target_branch: "prod" },
						object_attributes: { id: 9001, noteable_type: "MergeRequest", system: false, note: "/ra 这批进展如何?" },
					},
					"u-batch-chat",
				);
				await orchChat.idle();
				expect(chatRuns).toHaveLength(1);
				expect(chatRuns[0]?.sessionId).toBe(sid2);
				expect(chatRuns[0]?.prompt).toContain("## 所属合批进度(只读)");
				expect(chatRuns[0]?.prompt).toContain(`批次 ID:${batchId}`);
			} finally {
				rmSync(storeDir, { recursive: true, force: true });
			}
		});

		it("逆序审批 + 未合入祖先强守卫 + 第三方共有提交 AC12 对照:祖先阻塞后拦截依赖单,独立单仅提示并照常上线;祖先合并后依赖单放行", async () => {
			// 关系设定:
			// - !101(sha-101) 是 !102(sha-102) 的未合入祖先;!102 在 02:00 先获批,!101 在 02:01 后获批(逆序审批)
			// - !103(sha-103) 在 02:02 获批,与 !101 共享第三方未合入提交 base-x,但互不为祖先(AC12 对照)
			let mr101Merged = false;
			const depSandbox: Sandbox = {
				async exec(command) {
					if (command.includes("--first-parent")) return { exitCode: 0, output: "", timedOut: false };
					if (command.includes("merge-base --is-ancestor")) {
						// isUnmergedAncestor 检查 isAncestor(anc, origin/prod) 与 isAncestor(anc, desc)
						if (command.includes("'sha-101' 'origin/prod'")) {
							return { exitCode: mr101Merged ? 0 : 1, output: "", timedOut: false };
						}
						if (command.includes("'sha-101' 'sha-102'")) {
							return { exitCode: 0, output: "", timedOut: false };
						}
						if (command.includes("'origin/prod'")) {
							// 其余 sha 都尚未合入 prod
							return { exitCode: 1, output: "", timedOut: false };
						}
						// latestPipelineContaining 检查 merge-* 是否是最新流水线提交的祖先
						if (command.includes("'merge-")) {
							return { exitCode: 0, output: "", timedOut: false };
						}
						return { exitCode: 1, output: "", timedOut: false };
					}
					if (command.includes("rev-list")) {
						if (command.includes("sha-101")) return { exitCode: 0, output: "sha-101\nbase-x\n", timedOut: false };
						if (command.includes("sha-102")) return { exitCode: 0, output: "sha-102\nsha-101\nbase-x\n", timedOut: false };
						if (command.includes("sha-103")) return { exitCode: 0, output: "sha-103\nbase-x\n", timedOut: false };
						return { exitCode: 0, output: "", timedOut: false };
					}
					if (command.includes("diff --name-only")) return { exitCode: 0, output: "shared/a.ts\n", timedOut: false };
					return { exitCode: 0, output: "", timedOut: false };
				},
				operations: {} as Sandbox["operations"],
			};

			// 子场景 1: !101 在 pre-merge 被拦截 → 第一轮 !102 先推迟退出,!103 收到共有提交提示但照常合并上线;
			// 到点唤醒后 !102 见到 !101 已拦截(停止等待人工修复),直接拦截而绝不无限推迟、绝不偷带 !101 代码合并
			let clock = Date.parse("2026-12-11T02:10:00.000Z");
			gitlab.mrs.set(102, approvedMr(102, "2026-12-11T02:00:00.000Z"));
			gitlab.mrs.set(101, approvedMr(101, "2026-12-11T02:01:00.000Z"));
			gitlab.mrs.set(103, approvedMr(103, "2026-12-11T02:02:00.000Z"));

			const preMergePrompts: Array<{ iid: number; prompt: string }> = [];
			const baseAgent = scriptedAgent(calls);
			const orch = orchestrator(depSandbox, undefined, {
				now: () => new Date(clock),
				runStage: async (run) => {
					if (run.session.stage === "pre-merge") {
						preMergePrompts.push({ iid: run.session.iid, prompt: run.prompt });
						if (run.session.iid === 101) {
							const block = run.tools.find((t) => t.name === "release_block") as AgentTool;
							await block.execute("blk-101", { reason: "发现高危数据风险" });
							return;
						}
					}
					await baseAgent(run);
				},
			});
			await orch.reconcile();
			await orch.idle();

			// !102 推迟退出,!101 被拦截,!103 收到共有提交复查提示但独立上线成功(AC12 不破)
			expect(gitlab.merges.map((m) => m.iid)).toEqual([103]);
			expect(state(102)?.status).toBe("deferred");
			expect(state(102)?.batch).toBeUndefined();
			expect(state(101)?.status).toBe("blocked");
			expect(state(103)?.status).toBe("done");
			const mr103Prompt = preMergePrompts.find((p) => p.iid === 103)?.prompt ?? "";
			expect(mr103Prompt).toContain("共有未合入提交(base-x)");
			expect(mr103Prompt).toContain("同批更早的 MR !101 已退出本批(blocked");

			// 推进时间超过 !102 推迟时间:唤醒后重检发现祖先 !101 处于 blocked → !102 转为 blocked,不再合并
			clock += 5 * 60_000;
			await orch.reconcile();
			await orch.idle();
			expect(state(102)?.status).toBe("blocked");
			expect(state(102)?.result).toContain("!101(blocked)");
			expect(gitlab.merges.map((m) => m.iid)).toEqual([103]);

			// 子场景 2: 祖先 !101 正常合并后,推迟的 !102 到点唤醒即可顺利合并上线
			gitlab.mrs.clear();
			gitlab.merges.length = 0;
			gitlab.plays.length = 0;
			mr101Merged = false;
			clock = Date.parse("2026-12-11T03:10:00.000Z");
			gitlab.mrs.set(102, approvedMr(102, "2026-12-11T03:00:00.000Z"));
			gitlab.mrs.set(101, approvedMr(101, "2026-12-11T03:01:00.000Z"));
			gitlab.onMerged = (iid) => {
				if (iid === 101) mr101Merged = true;
			};
			const orch2 = orchestrator(depSandbox, undefined, { now: () => new Date(clock) });
			await orch2.reconcile();
			await orch2.idle();
			expect(gitlab.merges.map((m) => m.iid)).toEqual([101]);
			expect(state(101)?.status).toBe("done");
			expect(state(102)?.status).toBe("deferred");

			clock += 5 * 60_000;
			await orch2.reconcile();
			await orch2.idle();
			expect(gitlab.merges.map((m) => m.iid)).toEqual([101, 102]);
			expect(state(102)?.status).toBe("done");
		});

		it("跨流水线局部写失败恢复:按 per-job playedPipelines 对账补齐落后成员,不因新流水线出现而重复点击已点 job", async () => {
			// Pipeline 1 上 Job A 已点击且 verify 成功;写回 !2 后崩溃导致 !3 漏写;重启前 prod 又产生了 Pipeline 2(A/B 均 manual)
			const pipe1 = gitlab.addPipeline("merge-3");
			const jobs1 = gitlab.jobs.get(gitlab.children.get(pipe1.id) as number) as Job[];
			const submitA1 = jobs1.find((j) => j.name === A) as Job;
			const verifyA1 = jobs1.find((j) => j.name === "deploy-verify-a") as Job;
			submitA1.status = "success";
			verifyA1.status = "success";

			const pipe2 = gitlab.addPipeline("merge-3");
			const batch = { id: "2@cross-pipe", members: [2, 3], jobs: [A, B] };
			// !2 已记录 pipe1 的 A,!3 漏写了 played 与 pipelineId
			gitlab.mrs.set(
				2,
				mergedMr(approvedMr(2, "2026-12-11T02:00:00.000Z", { jobs: both }), {
					status: "deploying",
					batch,
					pipelineId: pipe1.id,
					played: { [A]: submitA1.id },
					playedPipelines: { [A]: pipe1.id },
				}),
			);
			gitlab.mrs.set(
				3,
				mergedMr(approvedMr(3, "2026-12-11T02:01:00.000Z", { jobs: both }), {
					status: "deploying",
					batch,
				}),
			);

			const orch = orchestrator();
			await orch.reconcile();
			await orch.idle();

			// 绝不重复点 Pipeline 2 的 A,只点 Pipeline 2 的 B,且两张 MR 最终记录各自的 per-job pipelineId
			expect(gitlab.plays).toEqual([B]);
			for (const iid of [2, 3]) {
				expect(state(iid)).toMatchObject({
					status: "done",
					pipelineId: pipe2.id,
					playedPipelines: { [A]: pipe1.id, [B]: pipe2.id },
				});
				expect(state(iid)?.played?.[A]).toBe(submitA1.id);
				expect(state(iid)?.played?.[B]).toBeDefined();
			}
		});

		it("批内对账冲突(不同 jobId 或 deferred/deploying 状态分裂)直接暂停标失败并通知审批人,绝不盲目点 job", async () => {
			// 场景 A: 同一 job 记录了不同的 jobId
			const pipe1 = gitlab.addPipeline("merge-3");
			const batch = { id: "2@conflict", members: [2, 3], jobs: [A, B] };
			gitlab.mrs.set(
				2,
				mergedMr(approvedMr(2, "2026-12-11T02:00:00.000Z", { jobs: both }), {
					status: "deploying",
					batch,
					pipelineId: pipe1.id,
					played: { [A]: 9001 },
					playedPipelines: { [A]: pipe1.id },
				}),
			);
			gitlab.mrs.set(
				3,
				mergedMr(approvedMr(3, "2026-12-11T02:01:00.000Z", { jobs: both }), {
					status: "deploying",
					batch,
					pipelineId: pipe1.id,
					played: { [A]: 9002 },
					playedPipelines: { [A]: pipe1.id },
				}),
			);
			const orch = orchestrator();
			await orch.reconcile();
			await orch.idle();

			expect(gitlab.plays).toEqual([]);
			expect(state(2)?.status).toBe("failed");
			expect(state(3)?.status).toBe("failed");
			expect(state(2)?.result).toContain("批内状态对账冲突");
			expect(sent.filter((m) => m.title.includes("上线失败"))).toHaveLength(1);
			expect(sent.find((m) => m.title.includes("上线失败"))?.atUserIds).toEqual(["ding-approver"]);

			// 场景 B: postpone 中途崩溃导致 !2 为 deferred、!3 为 deploying(状态分裂)
			gitlab.mrs.clear();
			sent.length = 0;
			const batchSplit = { id: "2@split", members: [2, 3], jobs: [A] };
			gitlab.mrs.set(
				2,
				mergedMr(approvedMr(2, "2026-12-11T02:00:00.000Z"), {
					status: "deferred",
					deferUntil: "2026-12-11T05:00:00.000Z",
					batch: batchSplit,
				}),
			);
			gitlab.mrs.set(
				3,
				mergedMr(approvedMr(3, "2026-12-11T02:01:00.000Z"), {
					status: "deploying",
					batch: batchSplit,
				}),
			);
			const orch2 = orchestrator(fakeSandbox(), undefined, { now: () => new Date("2026-12-11T02:10:00.000Z") });
			await orch2.reconcile();
			await orch2.idle();

			expect(gitlab.plays).toEqual([]);
			expect(state(2)?.status).toBe("failed");
			expect(state(3)?.status).toBe("failed");
			expect(state(2)?.result).toContain("状态歧义");
		});

		it("合并中途重启(mid-merging):先全量收敛所有 merging 成员,再锁定统一合批成员与单一 batch 会话", async () => {
			// !2 已是 deploying,!3 面板卡在 merging 但 GitLab 上已经 merged
			const batch = { id: "2@mid-merge", members: [2, 3] };
			gitlab.mrs.set(2, mergedMr(approvedMr(2, "2026-12-11T02:00:00.000Z"), { status: "deploying", batch }));
			const mr3 = approvedMr(3, "2026-12-11T02:01:00.000Z", { jobs: both, status: "merging", batch });
			gitlab.mrs.set(3, { ...mr3, state: "merged", mergeCommitSha: "merge-3" });
			gitlab.addPipeline("merge-3");

			const seenBatchSessions: Array<{ stage: string; sessionId?: string; batchIids?: number[] }> = [];
			const baseAgent = scriptedAgent(calls);
			const orch = orchestrator(fakeSandbox(), undefined, {
				runStage: async (run) => {
					seenBatchSessions.push({
						stage: run.session.stage,
						sessionId: run.session.sessionId,
						batchIids: run.session.batchIids,
					});
					await baseAgent(run);
				},
			});
			await orch.reconcile();
			await orch.idle();

			expect(gitlab.merges).toHaveLength(0);
			expect(gitlab.plays).toEqual([A, B]);
			expect(seenBatchSessions.map((s) => s.stage)).toEqual(["pre-deploy", "observe"]);
			expect(seenBatchSessions[0]?.batchIids).toEqual([2, 3]);
			expect(seenBatchSessions[1]?.sessionId).toBe(seenBatchSessions[0]?.sessionId);
			expect(state(2)?.status).toBe("done");
			expect(state(3)?.status).toBe("done");
		});

		it("终态局部写中断补齐(不重复发通知/不重复观察且补打关联工单)与 GitLab 已点 job 核验不匹配暂停", async () => {
			// 场景 A: finishDone 写完 !2 后崩溃导致 !3 停在 observing → 重启静默补齐 !3 为 done,不重跑 observe、不重发群通知,且幂等补打全部关联工单标签
			const pipe1 = gitlab.addPipeline("merge-3");
			const jobs1 = gitlab.jobs.get(gitlab.children.get(pipe1.id) as number) as Job[];
			const submitA1 = jobs1.find((j) => j.name === A) as Job;
			submitA1.status = "success";
			const batch = { id: "2@done-partial", members: [2, 3], jobs: [A] };
			gitlab.mrs.set(2, {
				...mergedMr(approvedMr(2, "2026-12-11T02:00:00.000Z", {}, workorder(701)), {
					status: "done",
					batch,
					pipelineId: pipe1.id,
					played: { [A]: submitA1.id },
					playedPipelines: { [A]: pipe1.id },
					notified: ["done"],
					result: "✅ 12-11 10:10 · 已上线:线上正常",
				}),
				labels: [config.labels.done],
			});
			gitlab.mrs.set(
				3,
				mergedMr(approvedMr(3, "2026-12-11T02:01:00.000Z", {}, workorder(702)), {
					status: "observing",
					batch,
					pipelineId: pipe1.id,
					played: { [A]: submitA1.id },
					playedPipelines: { [A]: pipe1.id },
					observeSince: "2026-12-11T02:05:00.000Z",
				}),
			);
			const orch = orchestrator();
			await orch.reconcile();
			await orch.idle();
			expect(state(3)?.status).toBe("done");
			expect(state(3)?.result).toBe("✅ 12-11 10:10 · 已上线:线上正常");
			expect(calls).toEqual([]);
			expect(sent).toEqual([]);
			expect(gitlab.issueLabels.map((item) => item.iid).sort()).toEqual([701, 702]);

			// 场景 B: 面板记录的 jobId 在对应 GitLab 流水线上不存在 → 拒绝继续点 job,暂停标失败并通知审批人
			gitlab.mrs.clear();
			sent.length = 0;
			const batchBadJob = { id: "2@bad-job", members: [2, 3], jobs: [A, B] };
			for (const iid of [2, 3]) {
				gitlab.mrs.set(
					iid,
					mergedMr(approvedMr(iid, `2026-12-11T02:0${iid}:00.000Z`, { jobs: both }), {
						status: "deploying",
						batch: batchBadJob,
						pipelineId: pipe1.id,
						played: { [A]: 999999 },
						playedPipelines: { [A]: pipe1.id },
					}),
				);
			}
			const orch2 = orchestrator();
			await orch2.reconcile();
			await orch2.idle();
			expect(gitlab.plays).toEqual([]);
			expect(state(2)?.status).toBe("failed");
			expect(state(3)?.status).toBe("failed");
			expect(state(2)?.result).toContain("与 GitLab 流水线核验不一致");
			expect(sent.filter((m) => m.title.includes("上线失败"))).toHaveLength(1);
		});

		it("依赖预检异常时 fail-closed 自动推迟,绝不放行依赖已拦截祖先的 MR 合并", async () => {
			// 场景 A: preflight 拉取同仓 opened MR 列表时 GitLab 500 → !102 自动推迟 2 分钟,不合并
			const blocked101 = {
				...approvedMr(101, "2026-12-11T02:00:00.000Z", { status: "blocked" }),
				labels: [config.labels.blocked],
			};
			gitlab.mrs.set(101, blocked101);
			gitlab.mrs.set(102, approvedMr(102, "2026-12-11T02:01:00.000Z"));
			let listCount = 0;
			const origList = gitlab.listMergeRequests.bind(gitlab);
			vi.spyOn(gitlab, "listMergeRequests").mockImplementation(async (project, query) => {
				if (query.state === "opened") {
					listCount++;
					// 第 1 次 reconcile(),第 2 次 activeReleases(),第 3 次 preflightMergeDependencies() 模拟故障
					if (listCount === 3) throw new Error("GitLab 502 Bad Gateway");
				}
				return origList(project, query);
			});
			const clock = Date.parse("2026-12-11T02:10:00.000Z");
			const orch1 = orchestrator(fakeSandbox(), undefined, { now: () => new Date(clock) });
			await orch1.reconcile();
			await orch1.idle();
			expect(gitlab.merges).toEqual([]);
			expect(state(102)?.status).toBe("deferred");
			expect(state(102)?.result).toContain("合并前依赖预检失败");
			await orch1.shutdown();

			// 场景 B: git merge-base --is-ancestor 返回 exitCode 128 异常 → 同样 fail-closed 推迟,不合并
			vi.restoreAllMocks();
			gitlab.mrs.clear();
			gitlab.mrs.set(101, blocked101);
			gitlab.mrs.set(102, approvedMr(102, "2026-12-11T02:01:00.000Z"));
			const brokenGitSandbox: Sandbox = {
				...fakeSandbox(),
				async exec(command) {
					if (command.includes("merge-base --is-ancestor")) {
						return { exitCode: 128, output: "fatal: Not a valid commit name", timedOut: false };
					}
					return fakeSandbox().exec(command, "/workspace");
				},
			};
			const orch2 = orchestrator(brokenGitSandbox, undefined, { now: () => new Date(clock) });
			await orch2.reconcile();
			await orch2.idle();
			expect(gitlab.merges).toEqual([]);
			expect(state(102)?.status).toBe("deferred");
			expect(state(102)?.result).toContain("合并前依赖预检失败");
			await orch2.shutdown();
		});

		it("批次状态分裂(一单已 failed、一单停在到期或未到期 deferred)立即收敛不空转,并放行后续排队单", async () => {
			// 场景 A: !101=failed, !102=已到期 deferred, !103=queued
			const batch = { id: "101@split-fail", members: [101, 102], jobs: [A] };
			gitlab.mrs.set(101, {
				...mergedMr(approvedMr(101, "2026-12-11T02:00:00.000Z"), {
					status: "failed",
					batch,
					notified: ["failed"],
					result: "❌ 12-11 10:02 · 等待条件超时",
				}),
				labels: [config.labels.failed],
			});
			gitlab.mrs.set(
				102,
				mergedMr(approvedMr(102, "2026-12-11T02:01:00.000Z"), {
					status: "deferred",
					deferUntil: "2026-12-11T02:02:00.000Z",
					batch,
				}),
			);
			gitlab.mrs.set(103, approvedMr(103, "2026-12-11T02:03:00.000Z"));
			let listReads = 0;
			const origList = gitlab.listMergeRequests.bind(gitlab);
			vi.spyOn(gitlab, "listMergeRequests").mockImplementation(async (project, query) => {
				listReads++;
				return origList(project, query);
			});
			const orch1 = orchestrator(fakeSandbox(), undefined, { now: () => new Date("2026-12-11T02:10:00.000Z") });
			await orch1.reconcile();
			await orch1.idle();
			await new Promise((r) => setTimeout(r, 30));
			await orch1.shutdown();

			expect(state(101)?.status).toBe("failed");
			expect(state(102)?.status).toBe("failed");
			expect(state(103)?.status).toBe("done");
			expect(gitlab.merges.map((m) => m.iid)).toEqual([103]);
			// 绝无 0ms 定时空转(正常只需个位数/十余次列表查询)
			expect(listReads).toBeLessThan(20);

			// 场景 B: !102 为尚未到期的 deferred,也能立即收敛 !102 为 failed 并放行 !103
			vi.restoreAllMocks();
			gitlab.mrs.clear();
			gitlab.merges.length = 0;
			gitlab.mrs.set(101, {
				...mergedMr(approvedMr(101, "2026-12-11T02:00:00.000Z"), {
					status: "failed",
					batch,
					notified: ["failed"],
					result: "❌ 12-11 10:02 · 等待条件超时",
				}),
				labels: [config.labels.failed],
			});
			gitlab.mrs.set(
				102,
				mergedMr(approvedMr(102, "2026-12-11T02:01:00.000Z"), {
					status: "deferred",
					deferUntil: "2026-12-11T05:00:00.000Z",
					batch,
				}),
			);
			gitlab.mrs.set(103, approvedMr(103, "2026-12-11T02:03:00.000Z"));
			const orch2 = orchestrator(fakeSandbox(), undefined, { now: () => new Date("2026-12-11T02:10:00.000Z") });
			await orch2.reconcile();
			await orch2.idle();
			await orch2.shutdown();
			expect(state(102)?.status).toBe("failed");
			expect(state(103)?.status).toBe("done");
		});

		it("旧版无 playedPipelines 的跨流水线多 job 状态平滑升级,不误判早期 job 失败", async () => {
			// 旧版在 pipe1 点了 A,随后在 pipe2 点了 B(两者均已 verify 通过),但状态里只有标量 pipelineId=pipe2.id
			const pipe1 = gitlab.addPipeline("merge-3");
			const jobs1 = gitlab.jobs.get(gitlab.children.get(pipe1.id) as number) as Job[];
			const submitA1 = jobs1.find((j) => j.name === A) as Job;
			submitA1.status = "success";
			(jobs1.find((j) => j.name === "deploy-verify-a") as Job).status = "success";

			const pipe2 = gitlab.addPipeline("merge-3");
			const jobs2 = gitlab.jobs.get(gitlab.children.get(pipe2.id) as number) as Job[];
			const submitB2 = jobs2.find((j) => j.name === B) as Job;
			submitB2.status = "success";
			(jobs2.find((j) => j.name === "deploy-verify-b") as Job).status = "success";

			const batch = { id: "2@legacy-cross", members: [2, 3], jobs: [A, B] };
			for (const iid of [2, 3]) {
				gitlab.mrs.set(
					iid,
					mergedMr(approvedMr(iid, `2026-12-11T02:0${iid}:00.000Z`, { jobs: both }), {
						status: "deploying",
						batch,
						pipelineId: pipe2.id,
						played: { [A]: submitA1.id, [B]: submitB2.id },
					}),
				);
			}
			const orch = orchestrator();
			await orch.reconcile();
			await orch.idle();
			expect(gitlab.plays).toEqual([]);
			expect(state(2)?.status).toBe("done");
			expect(state(3)?.status).toBe("done");
		});

		it("核心解死锁:已合并但未点任何 job 的推迟批次,允许吸收同仓新批准修复 MR 并入同一批次重新检查上线", async () => {
			// !2 已合并进 prod 但因缺配置停在 deferred(未到点、未点过任何 job),!3 是同仓新批准的补 Deployment 配置修复 MR
			const batch = { id: "2@deferred-base", members: [2], jobs: [A] };
			gitlab.mrs.set(
				2,
				mergedMr(approvedMr(2, "2026-12-11T02:00:00.000Z", { jobs: { all: [A, B], selected: [A] } }), {
					status: "deferred",
					deferUntil: "2026-12-11T05:00:00.000Z",
					recovery: "在 k8s/prod/chat.deployment.yaml 补齐 ASR 环境变量",
					batch,
					result: "⏸️ 12-11 10:00 · 推迟 10 分钟:Chat ASR 生产配置仍为旧值",
				}),
			);
			gitlab.mrs.set(3, approvedMr(3, "2026-12-11T02:05:00.000Z", { jobs: { all: [A, B], selected: [A, B] } }));
			// 新流水线建在 merge-3 上,且假定沙箱 git merge-base --is-ancestor 判定 merge-2 是 merge-3 的祖先
			const seenStages: Array<{ stage: string; prompt: string }> = [];
			const baseAgent = scriptedAgent(calls);
			const orch = orchestrator(fakeSandbox(), undefined, {
				now: () => new Date("2026-12-11T02:10:00.000Z"),
				runStage: async (run) => {
					seenStages.push({ stage: run.session.stage, prompt: run.prompt });
					await baseAgent(run);
				},
			});
			await orch.reconcile();
			await orch.idle();

			// !3 成功合并并并入 !2 所在批次,job 取并集 [A, B],最终整批在最新流水线一次性上线完成
			expect(gitlab.merges).toEqual([{ iid: 3, sha: "sha-3" }]);
			expect(gitlab.plays).toEqual([A, B]);
			expect(state(2)?.status).toBe("done");
			expect(state(3)?.status).toBe("done");
			expect(state(2)?.recovery).toBeUndefined();
			expect(state(2)?.deferUntil).toBeUndefined();
			expect(state(2)?.batch).toEqual({ id: "2@deferred-base", members: [2, 3], jobs: [A, B] });
			expect(state(3)?.batch).toEqual({ id: "2@deferred-base", members: [2, 3], jobs: [A, B] });
			const preMerge = seenStages.find((s) => s.prompt.includes("## 阶段:pre-merge"))?.prompt ?? "";
			expect(preMerge).toContain("同仓存在已合并但尚未点 job 的推迟批次(!2)");
			const preDeploy = seenStages.find((s) => s.prompt.includes("## 阶段:pre-deploy"))?.prompt ?? "";
			expect(preDeploy).toContain("合并提交:merge-2、merge-3");
			expect(preDeploy).toContain("随本次发布 job 一并 apply 的 Deployment 清单改动");
		});

		it("已合并推迟批次若已点过 job(played 非空),严守不吸收同仓新批准 MR", async () => {
			const pipe1 = gitlab.addPipeline("merge-2");
			const jobs1 = gitlab.jobs.get(gitlab.children.get(pipe1.id) as number) as Job[];
			const submitA = jobs1.find((j) => j.name === A) as Job;
			submitA.status = "success";
			(jobs1.find((j) => j.name === "deploy-verify-a") as Job).status = "success";

			gitlab.mrs.set(
				2,
				mergedMr(approvedMr(2, "2026-12-11T02:00:00.000Z", { jobs: both }), {
					status: "deferred",
					deferUntil: "2026-12-11T05:00:00.000Z",
					batch: { id: "2@partial-played", members: [2], jobs: [A, B] },
					pipelineId: pipe1.id,
					played: { [A]: submitA.id },
					playedPipelines: { [A]: pipe1.id },
				}),
			);
			gitlab.mrs.set(3, approvedMr(3, "2026-12-11T02:05:00.000Z", { jobs: { all: [A, B], selected: [B] } }));

			const orch = orchestrator(fakeSandbox(), undefined, { now: () => new Date("2026-12-11T02:10:00.000Z") });
			await orch.reconcile();
			await orch.idle();

			// 已点过 A,不能中途吸收 !3
			expect(gitlab.merges).toEqual([]);
			expect(gitlab.plays).toEqual([]);
			expect(state(2)?.status).toBe("deferred");
			expect(state(3)?.status).toBe("queued");
		});

		it("吸收尝试中若新单在 pre-merge 被拦截未合并,原推迟批保持原状态与推迟时间不变", async () => {
			const originalDeferUntil = "2026-12-11T05:00:00.000Z";
			const originalRecovery = "补齐 Chat ASR 生产配置";
			gitlab.mrs.set(
				2,
				mergedMr(approvedMr(2, "2026-12-11T02:00:00.000Z", { jobs: { all: [A, B], selected: [A] } }), {
					status: "deferred",
					deferUntil: originalDeferUntil,
					recovery: originalRecovery,
					batch: { id: "2@untouched", members: [2], jobs: [A] },
					result: "⏸️ 12-11 10:00 · 推迟 10 分钟:缺配置",
				}),
			);
			gitlab.mrs.set(3, approvedMr(3, "2026-12-11T02:05:00.000Z", { jobs: { all: [A, B], selected: [A] } }));

			const stages: string[] = [];
			const orch = orchestrator(fakeSandbox(), undefined, {
				now: () => new Date("2026-12-11T02:10:00.000Z"),
				runStage: async (run) => {
					stages.push(run.session.stage);
					const block = run.tools.find((tool) => tool.name === "release_block");
					if (block) {
						await (block.execute as unknown as (id: string, params: unknown) => Promise<unknown>)("call-b", {
							reason: "配置格式有误",
						});
					}
				},
			});
			await orch.reconcile();
			await orch.idle();

			expect(gitlab.merges).toEqual([]);
			expect(stages).toContain("pre-merge");
			expect(stages).not.toContain("pre-deploy");
			expect(state(3)?.status).toBe("blocked");
			expect(state(2)).toMatchObject({
				status: "deferred",
				deferUntil: originalDeferUntil,
				recovery: originalRecovery,
				result: "⏸️ 12-11 10:00 · 推迟 10 分钟:缺配置",
			});
		});
	});

	describe("主协调持久会话、按仓并发与双入口分级对话纠偏", () => {
		const notePayload = (
			iid: number,
			actorId: number,
			note: string,
			options: { noteId?: number; project?: string } = {},
		) => ({
			object_kind: "note",
			user: { id: actorId },
			project: { path_with_namespace: options.project ?? PROJECT },
			merge_request: { iid, target_branch: "prod" },
			object_attributes: {
				id: options.noteId ?? eventSeq++,
				noteable_type: "MergeRequest",
				system: false,
				note,
			},
		});

		it("合并前拦截撤销批准，复盘和对话不再显示签名审批，豁免后可重新批准", async () => {
			const agent = scriptedAgent(calls);
			const attempts: PanelState[] = [];
			const chats: string[] = [];
			let retro = "";
			const orch = orchestrator(fakeSandbox(), undefined, {
				runStage: async (run) => {
					const tool = (name: string) => run.tools.find((item) => item.name === name);
					if (run.session.stage === "pre-merge") {
						const queued = state(1);
						if (queued) attempts.push(queued);
						if (attempts.length === 1) {
							await tool("release_block")?.execute("block", { reason: "配置需复核" });
							return;
						}
					}
					if (run.session.stage === "retro") retro = run.prompt;
					if (run.session.stage === "chat") {
						chats.push(run.prompt);
						if (run.session.role === "approver") {
							await tool("release_clear_block")?.execute("clear", { reason: "配置已核实" });
						}
						await tool("release_reply")?.execute("reply", { message: "已核实" });
						return;
					}
					await agent(run);
				},
			});
			await openAndAnalyze(orch);
			await tickAs(orch, 1, AUTHOR, "confirm", true);
			await tickAs(orch, 1, APPROVER, "approve", true);
			expect(attempts[0]).toMatchObject({ status: "queued", approved: { userId: APPROVER, sha: "sha1" } });
			expect(state(1)?.status).toBe("blocked");
			expect(state(1)?.approved).toBeUndefined();
			expect(parseTicks(gitlab.mr(1).description)).toMatchObject({ confirm: true, approve: false });
			expect(retro).toContain("上线被拦截:配置需复核");
			expect(retro).not.toContain("!1 签名审批:");

			await orch.onNoteEvent(notePayload(1, APPROVER, "/ra 豁免非硬拦截"), "clear");
			await orch.idle();
			expect(chats[0]).toContain("上线状态:blocked");
			expect(chats[0]).not.toContain("!1 签名审批:");
			expect(state(1)?.status).toBe("pending_approval");
			expect(state(1)?.confirmed).toEqual(attempts[0]?.confirmed);
			expect(state(1)?.approved).toBeUndefined();
			expect(parseTicks(gitlab.mr(1).description)).toMatchObject({ confirm: true, approve: false });
			await orch.onNoteEvent(notePayload(1, AUTHOR, "/ra 当前进度"), "pending");
			await orch.idle();
			expect(chats[1]).toContain("上线状态:pending_approval");
			expect(chats[1]).not.toContain("!1 签名审批:");
			expect(gitlab.merges).toEqual([]);
			expect(gitlab.plays).toEqual([]);

			await tickAs(orch, 1, APPROVER, "approve", true);
			expect(attempts[1]).toMatchObject({ status: "queued", approved: { userId: APPROVER, sha: "sha1" } });
			expect(attempts[1]?.approved?.eventUuid).not.toBe(attempts[0]?.approved?.eventUuid);
			expect(gitlab.merges).toEqual([{ iid: 1, sha: "sha1" }]);
			expect(gitlab.plays).toEqual(["deploy-submit-a"]);
			expect(state(1)?.status).toBe("done");
			expect(state(1)?.waivedBlocks).toBeUndefined();
		});

		it("合并前拦截后复盘仅只读不开放写 spec;豁免后持久化同提交豁免事实并透传到合并前/部署前,同提交重查保留且新提交自动作废,人工驳回保留复盘写权限", async () => {
			expect(SYSTEM_PROMPT).toContain("业务审核/策略/模型的误判、误放或召回率边界权衡不拦截");
			const agent = scriptedAgent(calls);
			const preMergePrompts: string[] = [];
			const preDeployPrompts: string[] = [];
			const retroRecords: Array<{ prompt: string; tools: string[] }> = [];
			let preMergeCount = 0;

			const orch = orchestrator(fakeSandbox(), undefined, {
				runStage: async (run) => {
					const tool = (name: string) => run.tools.find((item) => item.name === name);
					if (run.session.stage === "pre-merge") {
						preMergePrompts.push(run.prompt);
						preMergeCount += 1;
						if (preMergeCount === 1) {
							await tool("release_block")?.execute("blk-cfg", { reason: "生产审核规则已启用,边界场景可能误放" });
							return;
						}
					}
					if (run.session.stage === "pre-deploy") {
						preDeployPrompts.push(run.prompt);
					}
					if (run.session.stage === "retro") {
						retroRecords.push({ prompt: run.prompt, tools: run.tools.map((item) => item.name) });
						return;
					}
					if (run.session.stage === "chat") {
						if (run.session.role === "approver") {
							await tool("release_clear_block")?.execute("clr-cfg", { reason: "风险可控,允许带规则直接上线" });
						}
						await tool("release_reply")?.execute("r-cfg", { message: "已豁免" });
						return;
					}
					await agent(run);
				},
			});

			await openAndAnalyze(orch);
			await tickAs(orch, 1, AUTHOR, "confirm", true);
			await tickAs(orch, 1, APPROVER, "approve", true);

			// 1. pre-merge 拦截触发的 retro 仅只读:不开放 release_update_spec,保留只读体检/查询工具并明确只读任务提示
			expect(state(1)?.status).toBe("blocked");
			expect(retroRecords).toHaveLength(1);
			expect(retroRecords[0]?.tools).not.toContain("release_update_spec");
			expect(retroRecords[0]?.tools).toContain("release_lint_specs");
			expect(retroRecords[0]?.prompt).toContain("不开放 `release_update_spec` 写权限");

			// 2. 审批人豁免非硬拦截:即使 analysis.checks 无 block 项,也持久化原拦截原因与豁免理由
			await orch.onNoteEvent(notePayload(1, APPROVER, "/ra 这个边界风险可接受,带规则直接上"), "waive-1");
			await orch.idle();
			expect(state(1)?.status).toBe("pending_approval");
			expect(state(1)?.waivedBlocks).toEqual([
				expect.objectContaining({
					actorName: "审批人",
					sha: "sha1",
					reason: "风险可控,允许带规则直接上线",
					blockedReason: "生产审核规则已启用,边界场景可能误放",
				}),
			]);

			// 3. 同一 SHA 审批人重新批准:pre-merge 与 pre-deploy 均收到同提交豁免事实与遵守规则,终态 done 后自动清空
			await tickAs(orch, 1, APPROVER, "approve", true);
			expect(preMergePrompts).toHaveLength(2);
			expect(preMergePrompts[1]).toContain(
				"!1 审批人已豁免非硬拦截(审批人):风险可控,允许带规则直接上线(原拦截:生产审核规则已启用,边界场景可能误放)",
			);
			expect(preMergePrompts[1]).toContain("不得再以同一非硬风险理由重复标记 level=block 或调用 release_block");
			expect(preDeployPrompts).toHaveLength(1);
			expect(preDeployPrompts[0]).toContain("!1 审批人已豁免非硬拦截(审批人):风险可控,允许带规则直接上线");
			expect(state(1)?.status).toBe("done");
			expect(state(1)?.waivedBlocks).toBeUndefined();

			// 4. 新 MR 验证:同提交重查保留并向 analyze 注入豁免事实,推新提交 sha-p2 自动作废豁免;审批人驳回的 retro 仍开放写 spec
			gitlab.mrs.set(2, {
				iid: 2,
				title: "feat: 策略边界校验",
				description: "上线后验证",
				state: "opened",
				draft: false,
				sourceBranch: "feat/policy",
				targetBranch: "prod",
				sha: "sha-p1",
				authorId: AUTHOR,
				authorName: "作者",
				webUrl: "https://gitlab.example.com/mr/2",
				labels: [],
				detailedMergeStatus: "mergeable",
				mergeCommitSha: undefined,
			});
			const mr2AnalyzePrompts: string[] = [];
			const mr2RetroTools: string[][] = [];
			let blockMr2Analyze = true;
			let chatAction: "clear" | "recheck" = "clear";
			const orch2 = orchestrator(fakeSandbox(), undefined, {
				runStage: async (run) => {
					const tool = (name: string) => run.tools.find((item) => item.name === name);
					if (run.session.stage === "analyze") {
						mr2AnalyzePrompts.push(run.prompt);
						await tool("release_report_analysis")?.execute("an-2", {
							summary: "策略调整",
							jobs: [{ name: "deploy-submit-a", recommended: true, reason: "改动服务 A" }],
							checks: blockMr2Analyze ? [{ level: "block", text: "策略边界需确认" }] : [{ level: "ok", text: "通过" }],
							risks: [],
							postActions: [],
						});
						blockMr2Analyze = false;
						return;
					}
					if (run.session.stage === "retro") {
						mr2RetroTools.push(run.tools.map((item) => item.name));
						return;
					}
					if (run.session.stage === "chat") {
						if (chatAction === "clear") {
							await tool("release_clear_block")?.execute("clr-2", { reason: "策略边界已接受" });
						} else {
							await tool("release_recheck")?.execute("recheck-2", { reason: "同提交复查" });
						}
						await tool("release_reply")?.execute("r-2", { message: "已处理" });
						return;
					}
					await agent(run);
				},
			});

			await orch2.onMergeRequestEvent(mrPayload(2, AUTHOR, { action: "open" }), "mr2-open");
			await orch2.idle();
			expect(state(2)?.status).toBe("blocked");

			chatAction = "clear";
			await orch2.onNoteEvent(notePayload(2, APPROVER, "/ra 接受该边界,豁免放行"), "mr2-waive");
			await orch2.idle();
			expect(state(2)?.status).toBe("pending_confirm");
			expect(state(2)?.waivedBlocks).toEqual([
				expect.objectContaining({ sha: "sha-p1", reason: "策略边界已接受", blockedReason: "策略边界需确认" }),
			]);

			// 同 SHA 触发重新分析:analyze 收到同提交豁免事实,且分析完成后仍保留同提交 waivedBlocks
			chatAction = "recheck";
			await orch2.onNoteEvent(notePayload(2, APPROVER, "/ra 同提交重查一次"), "mr2-recheck");
			await orch2.idle();
			expect(mr2AnalyzePrompts).toHaveLength(2);
			expect(mr2AnalyzePrompts[1]).toContain("!2 审批人已豁免非硬拦截(审批人):策略边界已接受(原拦截:策略边界需确认)");
			expect(state(2)?.waivedBlocks).toEqual([
				expect.objectContaining({ sha: "sha-p1", reason: "策略边界已接受", blockedReason: "策略边界需确认" }),
			]);

			// 推新提交 sha-p2:旧 SHA 豁免彻底作废,既不传入 analyze 也不保留在状态里
			gitlab.mr(2).sha = "sha-p2";
			await orch2.onMergeRequestEvent(mrPayload(2, AUTHOR, { oldrev: "sha-p1" }), "mr2-new-sha");
			await orch2.idle();
			expect(mr2AnalyzePrompts).toHaveLength(3);
			expect(mr2AnalyzePrompts[2]).not.toContain("!2 审批人已豁免非硬拦截");
			expect(state(2)?.waivedBlocks).toBeUndefined();

			// 审批人驳回触发的 retro 仍保有 release_update_spec 写权限
			await tickAs(orch2, 2, AUTHOR, "confirm", true);
			await tickAs(orch2, 2, APPROVER, "reject", true);
			expect(state(2)?.status).toBe("rejected");
			expect(mr2RetroTools.at(-1)).toContain("release_update_spec");
		});

		it("红队回归(P1-4/P1-5):只读复盘期间审批人豁免指令不被 steer 吞掉;作者补充分析不覆写原始拦截原因", async () => {
			const agent = scriptedAgent(calls);
			const activeSessions = new Set<string>();
			const steered: Array<{ sid: string; text: string }> = [];
			let retroStartedResolve!: () => void;
			const retroStarted = new Promise<void>((resolve) => {
				retroStartedResolve = resolve;
			});
			let releaseRetro!: () => void;
			const retroGate = new Promise<void>((resolve) => {
				releaseRetro = resolve;
			});
			const chatToolsSeen: string[][] = [];

			const orch = orchestrator(fakeSandbox(), undefined, {
				runStage: async (run) => {
					const sid = run.session.sessionId ?? "s-rt-p14";
					run.onBegin?.(sid);
					const tool = (name: string) => run.tools.find((item) => item.name === name);
					if (run.session.stage === "pre-merge") {
						await tool("release_block")?.execute("blk-p14", { reason: "生产视觉水印规则已启用" });
						return { sessionId: sid, requestId: "req-pm", text: "blocked" };
					}
					if (run.session.stage === "retro") {
						activeSessions.add(sid);
						retroStartedResolve();
						await retroGate;
						activeSessions.delete(sid);
						return { sessionId: sid, requestId: "req-retro", text: "retro done" };
					}
					if (run.session.stage === "chat") {
						chatToolsSeen.push(run.tools.map((item) => item.name));
						if (run.session.role === "author") {
							// P1-5: 作者补充分析且上报无 block 项,触发代码守卫覆写 result,但不得丢掉原拦截原因
							await tool("release_report_analysis")?.execute("rep-au", {
								summary: "作者补充说明",
								jobs: [{ name: "deploy-submit-a", recommended: true, reason: "改动 A" }],
								checks: [{ level: "ok", text: "补充完成" }],
								risks: [],
								postActions: [],
							});
							await tool("release_reply")?.execute("r-au", { message: "已补充" });
							return { sessionId: sid, requestId: "req-chat-au", text: "ok" };
						}
						if (run.session.role === "approver") {
							await tool("release_clear_block")?.execute("clr-ap", { reason: "审批人接受该窄边界风险" });
							await tool("release_reply")?.execute("r-ap", { message: "已豁免" });
							return { sessionId: sid, requestId: "req-chat-ap", text: "ok" };
						}
					}
					await agent(run);
					return { sessionId: sid, requestId: "req-def", text: "ok" };
				},
				runtime: {
					isActive: (sid) => activeSessions.has(sid),
					steer: async (sid, text) => {
						if (!activeSessions.has(sid)) return false;
						steered.push({ sid, text });
						return true;
					},
					shutdown: async () => {},
				},
			});

			await openAndAnalyze(orch);
			await tickAs(orch, 1, AUTHOR, "confirm", true);
			// 直接投递 approve 事件而不先 idle(),以便卡在只读 retro 运行中验证 P1-4
			const mr1 = gitlab.mr(1);
			const prevDesc = mr1.description;
			mr1.description = tick(prevDesc, "approve", true);
			await orch.onMergeRequestEvent(
				mrPayload(1, APPROVER, { previous: prevDesc, current: mr1.description }),
				"evt-p14-approve",
			);
			await retroStarted;
			expect(state(1)?.status).toBe("blocked");
			expect(state(1)?.blockedReason).toBe("生产视觉水印规则已启用");

			// P1-4 & P1-5: 在只读 retro 运行期间,先由作者发补充分析,再由审批人发豁免指令 → 均不走 steer 吞掉,依次进入独立授权 chat
			const authorNote = orch.onNoteEvent(notePayload(1, AUTHOR, "/ra 补充说明背景"), "evt-p15-author");
			const approverNote = orch.onNoteEvent(notePayload(1, APPROVER, "/ra 风险可接受,豁免放行"), "evt-p14-approver");
			// 稍等一个微任务确认 handleHumanTurn 已经过 steer 判定分支且未触发 steer
			await Promise.resolve();
			await Promise.resolve();
			expect(steered).toEqual([]);

			releaseRetro();
			await Promise.all([authorNote, approverNote]);
			await orch.idle();

			expect(steered).toEqual([]);
			expect(chatToolsSeen.some((tools) => tools.includes("release_clear_block"))).toBe(true);
			expect(state(1)?.status).toBe("pending_approval");
			expect(state(1)?.blockedReason).toBeUndefined();
			expect(state(1)?.waivedBlocks).toEqual([
				expect.objectContaining({
					actorName: "审批人",
					sha: "sha1",
					reason: "审批人接受该窄边界风险",
					blockedReason: "生产视觉水印规则已启用",
				}),
			]);
		});

		it.each(["sha1", "old"])("豁免旧版拦截面板时清掉残留批准，只保留有效确认（%s）", async (confirmedSha) => {
			const at = "2026-12-11T02:00:00.000Z";
			const legacy = sampleState({
				status: "blocked",
				confirmed: { userId: AUTHOR, at, sha: confirmedSha },
				approved: { userId: APPROVER, at, sha: "sha1", eventUuid: "old" },
			});
			gitlab.mr(1).description = renderPanel(legacy, { authorName: "作者", executeEnabled: true }, KEY);
			let prompt = "";
			const orch = orchestrator(fakeSandbox(), undefined, {
				runStage: async (run) => {
					prompt = run.prompt;
					await run.tools.find((tool) => tool.name === "release_clear_block")?.execute("clear", { reason: "已核实" });
					await run.tools.find((tool) => tool.name === "release_reply")?.execute("reply", { message: "已豁免" });
				},
			});
			await orch.onNoteEvent(notePayload(1, APPROVER, "/ra 解除拦截"), "legacy");
			await orch.idle();
			const valid = confirmedSha === gitlab.mr(1).sha;
			expect(state(1)?.status).toBe(valid ? "pending_approval" : "pending_confirm");
			expect(state(1)?.approved).toBeUndefined();
			expect(parseTicks(gitlab.mr(1).description)).toMatchObject({ confirm: valid, approve: false });
			expect(prompt).not.toContain("!1 签名审批:");
			if (!valid) {
				await tickAs(orch, 1, AUTHOR, "confirm", true);
				expect(state(1)?.status).toBe("pending_approval");
				expect(state(1)?.confirmed?.sha).toBe("sha1");
			}
		});

		/**
		 * 从持久化面板恢复对话，核对旧记录是否仍适用于当前 MR。
		 * @param status 面板状态
		 * @param mismatch 指定失配的提交字段，empty 表示所有提交均为空
		 * @param jobs 本单的任务列表
		 * @returns 本轮对话提示
		 */
		const chatFacts = async (status: PanelState["status"], mismatch?: string, jobs = sampleState().jobs) => {
			const at = "2026-12-11T02:00:00.000Z";
			const currentSha = mismatch === "empty" ? "" : "sha1";
			const sha = (stage: string) => (stage === mismatch ? "old" : currentSha);
			const mr = gitlab.mr(1);
			mr.sha = sha("head");
			mr.description = renderPanel(
				sampleState({
					status,
					jobs,
					analyzedSha: sha("analyzed"),
					confirmed: { userId: AUTHOR, at, sha: sha("confirmed") },
					approved: { userId: APPROVER, at, sha: sha("approved"), eventUuid: "e-1" },
				}),
				{ authorName: mr.authorName, executeEnabled: true },
				KEY,
			);
			let prompt = "";
			const orch = orchestrator(fakeSandbox(), undefined, {
				runStage: async (run) => {
					prompt = run.prompt;
					await run.tools.find((tool) => tool.name === "release_reply")?.execute("chat", { message: "已核实" });
				},
			});
			await orch.onNoteEvent(notePayload(1, AUTHOR, "/ra 当前进度"), "chat-stale");
			await orch.idle();
			expect(prompt).toContain("!1 风险:注意配置");
			return prompt;
		};

		it.each([
			"head",
			"analyzed",
			"confirmed",
			"approved",
			"empty",
		])("提交不一致或为空时保留警告并省略签名审批（%s）", async (mismatch) => {
			expect(await chatFacts("deferred", mismatch)).not.toContain("!1 签名审批:");
		});

		it.each([
			"pending_confirm",
			"pending_approval",
			"blocked",
			"rejected",
		] as const)("旧版 %s 面板残留批准也不输出签名审批", async (status) => {
			expect(await chatFacts(status)).not.toContain("!1 签名审批:");
		});

		it("审批有效时，空 job 列表明确显示为无", async () => {
			const prompt = await chatFacts("deferred", undefined, { all: [], selected: [] });
			expect(prompt).toContain("!1 签名审批:源提交 sha1 已确认并批准，已选 job 为 无");
		});

		it("分析建议归入第 3 步，合并前和部署前都要求推迟结论前置并将恢复条件拆到可选 recovery", async () => {
			const prompts = new Map<string, string>();
			const toolSchemas = new Map<string, Record<string, { description?: string }>>();
			const agent = scriptedAgent(calls);
			const orch = orchestrator(fakeSandbox(), undefined, {
				runStage: async (run) => {
					prompts.set(run.session.stage, run.prompt);
					for (const item of run.tools) {
						const props = (item.parameters as { properties?: Record<string, { description?: string }> }).properties;
						if (props) toolSchemas.set(item.name, props);
					}
					await agent(run);
				},
			});
			await openAndAnalyze(orch);
			await tickAs(orch, 1, APPROVER, "approve", true);
			expect(prompts.get("analyze")).toMatch(/\n3\. .*普通人工验收.*\n4\. /);
			expect(prompts.get("analyze")).toContain("复用现网已启用外部服务/OSS 配置");
			expect(prompts.get("analyze")).toContain("按实际发布顺序排列");
			expect(prompts.get("analyze")).toContain("summary 30~70 字一句话写清改动与放行结论");
			expect(toolSchemas.get("release_report_analysis")?.summary?.description).toContain("结论前置");
			expect(toolSchemas.get("release_report_analysis")?.jobs?.description).toContain("按实际发布顺序排列");
			for (const stage of ["pre-merge", "pre-deploy"]) {
				expect(prompts.get(stage)).toContain(
					"reason 只写一句话核心卡点（结论前置、20~60 字），具体待办或放行条件填在可选 recovery",
				);
				expect(prompts.get(stage)).toContain("区分可核实真前置与沙箱不可直验的复用型外部权限/连通性");
				expect(prompts.get(stage)).toContain("审批人恢复放行");
			}
			expect(prompts.get("pre-deploy")).toContain("先调用 release_reorder_jobs 调整尚未点击 job 的顺序");
			expect(prompts.get("pre-deploy")).toContain("确实无法继续时调用 release_fail");
			for (const name of ["release_defer", "release_defer_until", "release_wait_until"]) {
				expect(toolSchemas.get(name)?.reason?.description).toContain("结论前置");
				expect(toolSchemas.get(name)?.reason?.description).toContain("外部接口授权");
				expect(toolSchemas.get(name)?.recovery?.description).toContain("恢复条件");
			}
			expect(toolSchemas.get("release_block")?.reason?.description).toContain("结论前置");
			expect(toolSchemas.get("release_fail")?.reason?.description).toContain("结论前置");
			expect(toolSchemas.get("release_report_result")?.summary?.description).toContain("结论前置");
		});

		it("分析按发布顺序上报非字典序 job 时去重保序,面板、阶段提示、群通知与点击顺序全链路一致", async () => {
			const prompts = new Map<string, string>();
			const invoke = async (tools: AgentTool[], name: string, params: unknown = {}) => {
				const tool = tools.find((item) => item.name === name);
				if (!tool) throw new Error(`缺少工具 ${name}`);
				await (tool.execute as unknown as (id: string, input: unknown) => Promise<unknown>)("call-1", params);
			};
			const orch = orchestrator(fakeSandbox(), undefined, {
				runStage: async (run) => {
					prompts.set(run.session.stage, run.prompt);
					if (run.session.stage === "analyze") {
						await invoke(run.tools, "release_report_analysis", {
							summary: "先发 b 再发 a",
							jobs: [
								{ name: "deploy-submit-b", recommended: true, reason: "先发 b" },
								{ name: "deploy-submit-a", recommended: true, reason: "b 就绪后再发 a" },
								{ name: "deploy-submit-b", recommended: true, reason: "重复项应去重" },
							],
							checks: [],
							risks: [],
							postActions: [],
						});
						return;
					}
					if (run.session.stage === "pre-merge") {
						await invoke(run.tools, "release_merge", {});
						return;
					}
					if (run.session.stage === "pre-deploy") {
						await invoke(run.tools, "release_play_jobs", {});
						return;
					}
					if (run.session.stage === "observe") {
						await invoke(run.tools, "release_report_result", { ok: true, summary: "正常" });
					}
				},
			});
			await openAndAnalyze(orch);
			expect(state(1)?.jobs.selected).toEqual(["deploy-submit-b", "deploy-submit-a"]);
			expect(gitlab.mr(1).description).toContain("发布顺序:deploy-submit-b → deploy-submit-a");

			await tickAs(orch, 1, AUTHOR, "confirm", true);
			await tickAs(orch, 1, APPROVER, "approve", true);

			expect(prompts.get("pre-merge")).toContain("- 已选 job(按点击顺序):deploy-submit-b → deploy-submit-a");
			expect(prompts.get("pre-deploy")).toContain("- 已选 job(按点击顺序):deploy-submit-b → deploy-submit-a");
			expect(prompts.get("pre-deploy")).toContain("已选 job 为 deploy-submit-b → deploy-submit-a");
			expect(gitlab.plays).toEqual(["deploy-submit-b", "deploy-submit-a"]);
			expect(sent.some((item) => item.text.includes("job:deploy-submit-b → deploy-submit-a"))).toBe(true);
		});

		it("单 MR 跨阶段(analyze → pre-merge → pre-deploy → observe)复用同一个 PanelState.sessionId", async () => {
			const seenSessions: Array<{ stage: string; sessionId?: string }> = [];
			const baseAgent = scriptedAgent(calls);
			const orch = orchestrator(fakeSandbox(), undefined, {
				runStage: async (run) => {
					seenSessions.push({ stage: run.session.stage, sessionId: run.session.sessionId });
					await baseAgent(run);
				},
			});
			await openAndAnalyze(orch);
			const boundId = state(1)?.sessionId;
			expect(boundId).toMatch(/release-/);
			await tickAs(orch, 1, AUTHOR, "confirm", true);
			await tickAs(orch, 1, APPROVER, "approve", true);

			expect(state(1)?.status).toBe("done");
			expect(state(1)?.sessionId).toBe(boundId);
			expect(seenSessions.map((item) => item.stage)).toEqual(["analyze", "pre-merge", "pre-deploy", "observe"]);
			expect(new Set(seenSessions.map((item) => item.sessionId)).size).toBe(1);
			expect(seenSessions[0]?.sessionId).toBe(boundId);
		});

		it("按仓库并发分析:A 仓长分析不阻塞 B 仓分析", async () => {
			config = parseConfig({
				...baseConfig,
				projects: [{ path: "g/sprite" }, { path: "g/platform" }],
			});
			gitlab.mrs.set(2, {
				...gitlab.mr(1),
				iid: 2,
				title: "平台改动",
				webUrl: "https://gitlab.example.com/g/platform/-/merge_requests/2",
			});
			gitlab.mrProject.set(2, "g/platform");

			let releaseSprite!: () => void;
			let spriteStarted!: () => void;
			const spriteGate = new Promise<void>((resolve) => {
				releaseSprite = resolve;
			});
			const spriteRunning = new Promise<void>((resolve) => {
				spriteStarted = resolve;
			});
			const finished: string[] = [];
			const baseAgent = scriptedAgent(calls);
			const orch = orchestrator(fakeSandbox(), undefined, {
				runStage: async (run) => {
					if (run.session.project === "g/sprite") {
						spriteStarted();
						await spriteGate;
					}
					await baseAgent(run);
					finished.push(run.session.project);
				},
			});

			const p1 = orch.onMergeRequestEvent(mrPayload(1, AUTHOR, { action: "open" }), "e-1");
			await spriteRunning;
			await orch.onMergeRequestEvent(
				{
					...mrPayload(2, AUTHOR, { action: "open" }),
					project: { path_with_namespace: "g/platform" },
				},
				"e-2",
			);
			// 等待 B 仓在 A 仓仍卡住期间先行完成
			await new Promise((r) => setTimeout(r, 30));
			expect(finished).toEqual(["g/platform"]);
			expect(state(2)?.status).toBe("pending_confirm");

			releaseSprite();
			await p1;
			await orch.idle();
			expect(finished).toEqual(["g/platform", "g/sprite"]);
			expect(state(1)?.status).toBe("pending_confirm");
		});

		it("阶段瞬态异常无副作用时自动重试 1 次成功;已产生副作用则绝不重试", async () => {
			let attempts = 0;
			const baseAgent = scriptedAgent(calls);
			const orch1 = orchestrator(fakeSandbox(), undefined, {
				timings: { pollMs: 0, packageTimeoutMs: 200, deployTimeoutMs: 200, stageRetryDelayMs: 0 },
				runStage: async (run) => {
					attempts += 1;
					if (attempts === 1) throw new Error("阶段会话结束,状态 failed:HTTP 503 overloaded");
					await baseAgent(run);
				},
			});
			await openAndAnalyze(orch1);
			expect(attempts).toBe(2);
			expect(state(1)?.status).toBe("pending_confirm");

			// 已有副作用(调用了 reportAnalysis)后再抛 503,不能重试
			let mutatedAttempts = 0;
			gitlab.mr(1).description = "原始描述";
			const orch2 = orchestrator(fakeSandbox(), undefined, {
				timings: { pollMs: 0, packageTimeoutMs: 200, deployTimeoutMs: 200, stageRetryDelayMs: 0 },
				runStage: async (run) => {
					mutatedAttempts += 1;
					await baseAgent(run);
					throw new Error("阶段会话结束,状态 failed:HTTP 503");
				},
			});
			await openAndAnalyze(orch2);
			expect(mutatedAttempts).toBe(1);
		});

		it("GitLab MR 评论分级权限:普通成员仅只读,作者不能在同一提交上解除拦截,审批人可豁免非硬拦截但绝不能在对话里合并或跳过硬规则", async () => {
			config = parseConfig({
				...baseConfig,
				members: {
					...baseConfig.members,
					"8": { name: "普通成员", dingtalkUserId: "ding-member" },
				},
			});
			const seenChatTools: Record<string, string[]> = {};
			const orch = orchestrator(fakeSandbox(), undefined, {
				runStage: async (run) => {
					const names = run.tools.map((t) => t.name);
					const invoke = async (toolName: string, callId: string, params: unknown) => {
						const found = run.tools.find((t) => t.name === toolName);
						if (!found) throw new Error(`missing tool ${toolName}`);
						return (found.execute as unknown as (id: string, p: unknown) => Promise<unknown>)(callId, params);
					};
					if (run.session.stage === "analyze") {
						await invoke("release_report_analysis", "c-an", {
							summary: "发现非硬拦截项",
							jobs: [{ name: "deploy-submit-a", recommended: true, reason: "改动在 a" }],
							checks: [{ level: "block", text: "疑似缺少降级配置" }],
							risks: ["风险 1"],
							postActions: [],
						});
						return;
					}
					if (run.session.stage === "chat") {
						seenChatTools[run.session.role ?? "unknown"] = names;
						if (run.session.role === "member") {
							await invoke("release_reply", "c-m", { message: "这是只读诊断答复" });
							return;
						}
						if (run.session.role === "author") {
							// 即使模型尝试重新上报不带 block 的分析,代码守卫也绝不允许作者在同一 SHA 上解除 blocked
							const res = await invoke("release_report_analysis", "c-au", {
								summary: "作者解释降级配置已默认开启",
								jobs: [{ name: "deploy-submit-a", recommended: true, reason: "改动在 a" }],
								checks: [{ level: "ok", text: "降级配置已说明" }],
								risks: [],
								postActions: [],
							});
							await invoke("release_reply", "c-au-r", { message: JSON.stringify(res) });
							return;
						}
						if (run.session.role === "approver") {
							await invoke("release_clear_block", "c-ap", { reason: "已核实灰度开关关闭" });
							await invoke("release_reply", "c-ap-r", { message: "已豁免非硬拦截并转入待确认" });
						}
					}
				},
			});

			await openAndAnalyze(orch);
			expect(state(1)?.status).toBe("blocked");

			// 普通评论与机器人自身评论不触发
			await orch.onNoteEvent(notePayload(1, AUTHOR, "普通 code review 评论"), "u-ignore-1");
			await orch.onNoteEvent(notePayload(1, config.gitlab.botUserId, "/ra 机器人自言自语"), "u-ignore-2");
			await orch.idle();
			expect(gitlab.notes).toHaveLength(0);

			// 1. 普通成员:仅有只读检索/读取 spec 与 release_reply(无任何写/状态修改工具)
			await orch.onNoteEvent(notePayload(1, 8, "/ra 为什么被拦截?"), "u-member");
			await orch.idle();
			expect(seenChatTools.member).toEqual(["release_find_spec", "release_read_spec", "release_reply"]);
			expect(gitlab.notes.at(-1)?.body).toBe("这是只读诊断答复");
			expect(state(1)?.status).toBe("blocked");

			// 2. 作者:无 release_clear_block,且无法借 release_report_analysis 在同一提交上解除拦截
			await orch.onNoteEvent(notePayload(1, AUTHOR, "@上线助手 降级配置默认开了,帮我放行"), "u-author");
			await orch.idle();
			expect(seenChatTools.author).not.toContain("release_clear_block");
			expect(seenChatTools.author).not.toContain("release_merge");
			expect(seenChatTools.author).not.toContain("release_play_jobs");
			expect(state(1)?.status).toBe("blocked");
			expect(gitlab.notes.at(-1)?.body).toContain("非审批人无法在同一提交上解除拦截");

			// 3. 审批人:有 release_clear_block(仍绝无 release_merge / release_play_jobs),豁免后放行到待确认
			await orch.onNoteEvent(notePayload(1, APPROVER, "/ra 已核实灰度开关关闭,豁免放行"), "u-approver");
			await orch.idle();
			expect(seenChatTools.approver).toContain("release_clear_block");
			expect(seenChatTools.approver).not.toContain("release_merge");
			expect(seenChatTools.approver).not.toContain("release_play_jobs");
			expect(state(1)?.status).toBe("pending_confirm");
			expect(state(1)?.evidence).toBeUndefined();
			expect(state(1)?.analysis.checks.some((c) => c.level === "block")).toBe(false);
			expect(state(1)?.analysis.checks.some((c) => c.level === "warn" && c.text.includes("审批人 审批人 已豁免"))).toBe(
				true,
			);
			expect(gitlab.merges).toEqual([]);
		});

		it("硬规则守卫:合入过 test 分支的拦截即使审批人调用 release_clear_block 也被代码层拒绝", async () => {
			let clearError: unknown;
			const sandboxWithTestMerge = fakeSandbox({
				testCommits: "c1\n",
			});
			const orch = orchestrator(sandboxWithTestMerge, undefined, {
				runStage: async (run) => {
					if (run.session.stage === "analyze") {
						const report = run.tools.find((t) => t.name === "release_report_analysis");
						if (!report) throw new Error("missing release_report_analysis");
						await (report.execute as unknown as (id: string, p: unknown) => Promise<unknown>)("c-an", {
							summary: "测试",
							jobs: [{ name: "deploy-submit-a", recommended: true, reason: "a" }],
							checks: [],
							risks: [],
							postActions: [],
						});
						return;
					}
					if (run.session.stage === "chat") {
						const clear = run.tools.find((t) => t.name === "release_clear_block");
						if (!clear) throw new Error("missing release_clear_block");
						try {
							await (clear.execute as unknown as (id: string, p: unknown) => Promise<unknown>)("c-clear", {
								reason: "强行豁免",
							});
						} catch (error) {
							clearError = error;
						}
					}
				},
			});
			await openAndAnalyze(orch);
			expect(state(1)?.status).toBe("blocked");
			await orch.onNoteEvent(notePayload(1, APPROVER, "/ra 豁免一下"), "u-hard");
			await orch.idle();
			expect(String(clearError)).toContain("不可豁免的硬规则拦截");
			expect(state(1)?.status).toBe("blocked");
		});

		it("钉钉 @上线助手:支持唯一活跃单自动命中、多仓同号歧义提示、未显式调 release_reply 时自动兜底回复,以及非法群/非成员拦截", async () => {
			config = parseConfig({
				...baseConfig,
				projects: [{ path: "g/sprite" }, { path: "g/platform" }],
				dingtalkApp: { robotCode: "bot", cardTemplateId: "tpl", openConversationId: "cid-ok" },
			});
			const baseAgent = scriptedAgent(calls);
			const orch = orchestrator(fakeSandbox(), undefined, {
				runStage: async (run) => {
					if (run.session.stage === "chat") {
						return { sessionId: run.session.sessionId ?? "s", requestId: "r", text: "兜底答复:当前等待作者确认" };
					}
					await baseAgent(run);
				},
			});
			await openAndAnalyze(orch);

			// 非配置群忽略
			await orch.onBotMessage({
				messageId: "m-other-group",
				senderStaffId: "ding-approver",
				senderNick: "审批人",
				conversationId: "cid-other",
				conversationType: "2",
				text: "什么情况",
			});
			await orch.idle();
			expect(sent.filter((m) => m.text.includes("兜底答复"))).toHaveLength(0);

			// 非成员被拒
			await orch.onBotMessage({
				messageId: "m-stranger",
				senderStaffId: "ding-stranger",
				senderNick: "路人",
				conversationId: "cid-ok",
				conversationType: "2",
				text: "帮我看下",
			});
			expect(sent.at(-1)?.text).toContain("不在上线助手的成员名单里");

			// 唯一活跃单自动命中 + 兜底回复
			await orch.onBotMessage({
				messageId: "m-auto",
				senderStaffId: "ding-author",
				senderNick: "作者",
				conversationId: "cid-ok",
				conversationType: "2",
				text: "现在什么状态?",
			});
			await orch.idle();
			expect(sent.at(-1)?.text).toContain("[sprite!1] 兜底答复:当前等待作者确认");

			// 两个仓库都有 !1 时,仅写 !1 提示歧义并要求带仓库短名
			gitlab.mrs.set(2, {
				...gitlab.mr(1),
				iid: 1,
				title: "平台 MR 1",
				webUrl: "https://gitlab.example.com/g/platform/-/merge_requests/1",
			});
			const origGet = gitlab.getMergeRequest.bind(gitlab);
			vi.spyOn(gitlab, "getMergeRequest").mockImplementation(async (project, iid) => {
				const mr2 = gitlab.mrs.get(2);
				if (project === "g/platform" && iid === 1 && mr2) return structuredClone(mr2);
				return origGet(project, iid);
			});
			await orch.onBotMessage({
				messageId: "m-ambig",
				senderStaffId: "ding-approver",
				senderNick: "审批人",
				conversationId: "cid-ok",
				conversationType: "2",
				text: "!1 查一下",
			});
			expect(sent.at(-1)?.text).toContain("多个仓库都存在 !1");
		});

		it("运行中插话安全边界:analyze 期间允许 steer 并回传最终结论;pre-merge 期间绝不 steer", async () => {
			let releaseAnalyze!: () => void;
			let analyzeRunning!: () => void;
			const analyzeGate = new Promise<void>((resolve) => {
				releaseAnalyze = resolve;
			});
			const analyzeStarted = new Promise<void>((resolve) => {
				analyzeRunning = resolve;
			});

			let releasePreMerge!: () => void;
			let preMergeRunning!: () => void;
			const preMergeGate = new Promise<void>((resolve) => {
				releasePreMerge = resolve;
			});
			const preMergeStarted = new Promise<void>((resolve) => {
				preMergeRunning = resolve;
			});

			const steeredCalls: Array<{ sessionId: string; input: string }> = [];
			const activeSet = new Set<string>();
			const baseAgent = scriptedAgent(calls);
			const orch = orchestrator(fakeSandbox(), undefined, {
				runtime: {
					isActive: (sid) => activeSet.has(sid),
					steer: async (sid, input) => {
						steeredCalls.push({ sessionId: sid, input });
						return true;
					},
					shutdown: async () => {},
				},
				runStage: async (run) => {
					const sid = run.session.sessionId ?? "sid";
					activeSet.add(sid);
					try {
						if (run.session.stage === "analyze") {
							analyzeRunning();
							await analyzeGate;
							await baseAgent(run);
							return { sessionId: sid, requestId: "r-an", text: "分析已结合插话完成" };
						}
						if (run.session.stage === "pre-merge") {
							preMergeRunning();
							await preMergeGate;
							await baseAgent(run);
							return { sessionId: sid, requestId: "r-pm", text: "已合并" };
						}
						if (run.session.stage === "chat") {
							return { sessionId: sid, requestId: "r-chat", text: "排队后的独立对话答复" };
						}
						await baseAgent(run);
					} finally {
						activeSet.delete(sid);
					}
				},
			});

			// 1. analyze 期间作者评论 → 安全 steer
			const openPromise = orch.onMergeRequestEvent(mrPayload(1, AUTHOR, { action: "open" }), "e-open");
			await analyzeStarted;
			await orch.onNoteEvent(notePayload(1, AUTHOR, "/ra 这个接口是灰度开关控制的"), "u-steer-an");
			expect(steeredCalls).toHaveLength(1);
			expect(steeredCalls[0]?.input).toContain("灰度开关控制");
			expect(gitlab.notes.at(-1)?.body).toContain("已转达给正在运行的上线助手");
			releaseAnalyze();
			await openPromise;
			await orch.idle();
			expect(gitlab.notes.at(-1)?.body).toBe("分析已结合插话完成");

			// 2. pre-merge 期间即使审批人评论也绝不 steer,而是等排队独立处理
			await tickAs(orch, 1, AUTHOR, "confirm", true);
			const approvePromise = tickAs(orch, 1, APPROVER, "approve", true);
			await preMergeStarted;
			const chatDuringMerge = orch.onNoteEvent(notePayload(1, APPROVER, "/ra 顺便看下配置"), "u-no-steer");
			await new Promise((r) => setTimeout(r, 20));
			expect(steeredCalls).toHaveLength(1);
			releasePreMerge();
			await Promise.all([approvePromise, chatDuringMerge]);
			await orch.idle();
			expect(gitlab.notes.at(-1)?.body).toBe("排队后的独立对话答复");
		});

		it("人工逃生阀:审批人通过对话终止已合并推迟单并立即释放同仓队列,非审批人无权调用 release_fail", async () => {
			// !1 已合并且已点过 deploy-submit-a 后卡在 deferred(无法吸收 !2),!2 在 queued 被挡住
			const pipe1 = gitlab.addPipeline("merge-1");
			const jobs1 = gitlab.jobs.get(gitlab.children.get(pipe1.id) as number) as Job[];
			const submitA = jobs1.find((j) => j.name === "deploy-submit-a") as Job;
			submitA.status = "success";
			(jobs1.find((j) => j.name === "deploy-verify-a") as Job).status = "success";

			const mr1Base = gitlab.mr(1);
			const state1 = sampleState({
				status: "deferred",
				analyzedSha: "sha1",
				confirmed: { userId: AUTHOR, at: "2026-12-11T02:00:00.000Z", sha: "sha1" },
				approved: { userId: APPROVER, at: "2026-12-11T02:00:00.000Z", sha: "sha1", eventUuid: "u1" },
				mergeCommitSha: "merge-1",
				batch: { id: "1@stuck", members: [1], jobs: ["deploy-submit-a", "deploy-submit-b"] },
				pipelineId: pipe1.id,
				played: { "deploy-submit-a": submitA.id },
				playedPipelines: { "deploy-submit-a": pipe1.id },
				deferUntil: "2026-12-11T05:00:00.000Z",
				recovery: "手工核查后继续",
				result: "⏸️ 12-11 10:00 · 推迟 30 分钟:等待人工处理",
			});
			gitlab.mrs.set(1, {
				...mr1Base,
				state: "merged",
				mergeCommitSha: "merge-1",
				description: replacePanel("发布 a", renderPanel(state1, { authorName: "作者", executeEnabled: true }, KEY)),
			});

			const state2 = sampleState({
				status: "queued",
				analyzedSha: "sha2",
				confirmed: { userId: AUTHOR, at: "2026-12-11T02:01:00.000Z", sha: "sha2" },
				approved: { userId: APPROVER, at: "2026-12-11T02:01:00.000Z", sha: "sha2", eventUuid: "u2" },
				jobs: { all: ["deploy-submit-a", "deploy-submit-b"], selected: ["deploy-submit-a"] },
			});
			gitlab.mrs.set(2, {
				...mr1Base,
				iid: 2,
				title: "后续单 !2",
				sha: "sha2",
				state: "opened",
				webUrl: "https://gitlab.example.com/g/sprite/-/merge_requests/2",
				description: replacePanel("发布 a", renderPanel(state2, { authorName: "作者", executeEnabled: true }, KEY)),
			});

			const seenToolsByRole: Record<string, string[]> = {};
			const baseAgent = scriptedAgent(calls);
			const orch = orchestrator(fakeSandbox(), undefined, {
				now: () => new Date("2026-12-11T02:10:00.000Z"),
				runStage: async (run) => {
					if (run.session.stage === "chat") {
						const names = run.tools.map((tool) => tool.name);
						if (run.prompt.includes("发言人:作者")) {
							seenToolsByRole.author = names;
							const reply = run.tools.find((t) => t.name === "release_reply");
							await (reply?.execute as unknown as (id: string, params: unknown) => Promise<unknown>)("c-r1", {
								message: "非审批人无法终止",
							});
							return;
						}
						seenToolsByRole.approver = names;
						const fail = run.tools.find((t) => t.name === "release_fail");
						expect(fail).toBeDefined();
						const result = await (fail?.execute as unknown as (id: string, params: unknown) => Promise<unknown>)("c-abort", {
							reason: "人工接管,释放队列",
						});
						expect(JSON.stringify(result)).toContain("已释放同仓上线队列");
						const reply = run.tools.find((t) => t.name === "release_reply");
						await (reply?.execute as unknown as (id: string, params: unknown) => Promise<unknown>)("c-r2", {
							message: "已终止 !1 并释放队列",
						});
						return;
					}
					await baseAgent(run);
				},
			});

			// 1. 非审批人(作者)对话不能看到 release_fail
			await orch.onNoteEvent(notePayload(1, AUTHOR, "/ra 帮我终止 !1", { noteId: 7001 }), "u-abort-author");
			await orch.idle();
			expect(seenToolsByRole.author).not.toContain("release_fail");
			expect(state(1)?.status).toBe("deferred");
			expect(state(2)?.status).toBe("queued");

			// 2. 审批人对话调用 release_fail 终止 !1,!1 清掉推迟字段退出 inflight,!2 立刻自动合并并上线完成
			await orch.onNoteEvent(notePayload(1, APPROVER, "/ra 终止 !1 我自己接管", { noteId: 7002 }), "u-abort-approver");
			await orch.idle();
			expect(seenToolsByRole.approver).toContain("release_fail");
			expect(state(1)?.status).toBe("failed");
			expect(state(1)?.deferUntil).toBeUndefined();
			expect(state(1)?.recovery).toBeUndefined();
			expect(state(1)?.result).toContain("终止自动上线:人工接管,释放队列");
			expect(gitlab.merges).toEqual([{ iid: 2, sha: "sha2" }]);
			expect(state(2)?.status).toBe("done");
		});

		it("pre-deploy 进行中审批人发消息纠偏:等推迟写盘后再读最新状态并注册 release_resume,恢复理由透传到下一轮 pre-deploy 且上线后清理", async () => {
			let preDeployCount = 0;
			let preDeployEntered!: () => void;
			let releasePreDeploy!: () => void;
			const entered = new Promise<void>((resolve) => {
				preDeployEntered = resolve;
			});
			const gate = new Promise<void>((resolve) => {
				releasePreDeploy = resolve;
			});
			let chatPrompt = "";
			let chatTools: string[] = [];
			let secondPreDeployPrompt = "";
			const baseAgent = scriptedAgent(calls);
			const invoke = async (tools: AgentTool[], name: string, params: unknown = {}) => {
				const tool = tools.find((item) => item.name === name);
				if (!tool) throw new Error(`缺少工具 ${name}`);
				await (tool.execute as unknown as (id: string, input: unknown) => Promise<unknown>)("call-1", params);
			};

			const orch = orchestrator(fakeSandbox(), undefined, {
				runStage: async (run) => {
					if (run.session.stage === "pre-deploy") {
						preDeployCount += 1;
						if (preDeployCount === 1) {
							preDeployEntered();
							await gate;
							await invoke(run.tools, "release_defer", {
								minutes: 30,
								reason: "外部接口权限未核实",
								recovery: "负责人确认后恢复",
							});
							return;
						}
						secondPreDeployPrompt = run.prompt;
						await invoke(run.tools, "release_play_jobs", {});
						return;
					}
					if (run.session.stage === "chat") {
						chatPrompt = run.prompt;
						chatTools = run.tools.map((item) => item.name);
						await invoke(run.tools, "release_resume", { reason: "审批人放行上线,不用管 H0 外部权限" });
						await invoke(run.tools, "release_reply", { message: "已按审批人要求恢复上线" });
						return;
					}
					await baseAgent(run);
				},
			});

			await openAndAnalyze(orch);
			await tickAs(orch, 1, AUTHOR, "confirm", true);
			const approvePromise = tickAs(orch, 1, APPROVER, "approve", true);

			// 1. 等第 1 轮 pre-deploy 进入运行(此时状态仍为 deploying)
			await entered;
			expect(state(1)?.status).toBe("deploying");

			// 2. 在 pre-deploy 还未结束时,审批人在钉钉发消息要求放行上线
			const chatPromise = orch.onBotMessage({
				messageId: "msg-race-1",
				senderStaffId: "ding-approver",
				senderNick: "审批人",
				conversationId: "conv-1",
				conversationType: "2",
				text: "!1 放行上线不用管H0",
			});
			// 给微任务一点时间确认 chat 已排在 sessionLane 上等待,没有抢跑读旧 deploying 状态
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(chatTools).toEqual([]);

			// 3. 放行第 1 轮 pre-deploy 写入 deferred 后,chat 拿到最新 deferred 状态和 release_resume 工具并恢复上线
			releasePreDeploy();
			await Promise.all([approvePromise, chatPromise]);
			await orch.idle();

			expect(chatPrompt).toContain("- 上线状态:deferred");
			expect(chatPrompt).toContain("处于 deferred 状态时,经核验的审批人明确要求放行");
			expect(chatTools).toContain("release_resume");
			expect(preDeployCount).toBe(2);
			expect(secondPreDeployPrompt).toContain("!1 审批人恢复放行(审批人):审批人放行上线,不用管 H0 外部权限");
			expect(gitlab.plays).toEqual(["deploy-submit-a"]);
			expect(state(1)?.status).toBe("done");
			expect(state(1)?.resumed).toBeUndefined();
		});

		it("pre-deploy 顺序自愈:发现签批顺序不合理时先调 release_reorder_jobs 重排并当轮直接按新顺序上线,同时守死不能增减或移动已点 job", async () => {
			const guardErrors: string[] = [];
			const invoke = async (tools: AgentTool[], name: string, params: unknown = {}) => {
				const tool = tools.find((item) => item.name === name);
				if (!tool) throw new Error(`缺少工具 ${name}`);
				return await (tool.execute as unknown as (id: string, input: unknown) => Promise<unknown>)("call-1", params);
			};
			const orch = orchestrator(fakeSandbox(), undefined, {
				runStage: async (run) => {
					if (run.session.stage === "analyze") {
						await invoke(run.tools, "release_report_analysis", {
							summary: "旧顺序先 a 后 b",
							jobs: [
								{ name: "deploy-submit-a", recommended: true, reason: "a" },
								{ name: "deploy-submit-b", recommended: true, reason: "b" },
							],
							checks: [],
							risks: [],
							postActions: [],
						});
						return;
					}
					if (run.session.stage === "pre-merge") {
						await invoke(run.tools, "release_merge", {});
						return;
					}
					if (run.session.stage === "pre-deploy") {
						// 硬守卫校验:不能增减或重复 job
						for (const bad of [
							["deploy-submit-a"],
							["deploy-submit-a", "deploy-submit-b", "deploy-submit-c"],
							["deploy-submit-a", "deploy-submit-a"],
						]) {
							try {
								await invoke(run.tools, "release_reorder_jobs", { jobs: bad, reason: "非法改动集合" });
							} catch (error) {
								guardErrors.push(error instanceof Error ? error.message : String(error));
							}
						}
						// 合法重排:同集合调换顺序 → 当轮直接点 job
						await invoke(run.tools, "release_reorder_jobs", {
							jobs: ["deploy-submit-b", "deploy-submit-a"],
							reason: "需先发 b 提供保护再发 a",
						});
						await invoke(run.tools, "release_play_jobs", {});
						return;
					}
					if (run.session.stage === "observe") {
						await invoke(run.tools, "release_report_result", { ok: true, summary: "正常" });
					}
				},
			});

			await openAndAnalyze(orch);
			expect(state(1)?.jobs.selected).toEqual(["deploy-submit-a", "deploy-submit-b"]);
			await tickAs(orch, 1, AUTHOR, "confirm", true);
			await tickAs(orch, 1, APPROVER, "approve", true);

			expect(guardErrors).toHaveLength(3);
			expect(guardErrors[0]).toContain("只能调整已批准 job 的先后顺序");
			expect(guardErrors[1]).toContain("只能调整已批准 job 的先后顺序");
			expect(guardErrors[2]).toContain("重复 job");
			expect(gitlab.plays).toEqual(["deploy-submit-b", "deploy-submit-a"]);
			expect(state(1)?.jobs.selected).toEqual(["deploy-submit-b", "deploy-submit-a"]);
			expect(state(1)?.batch?.jobs).toEqual(["deploy-submit-b", "deploy-submit-a"]);
			expect(state(1)?.status).toBe("done");
		});

		it("审批人对话可对已推迟单重排未点 job 并恢复上线,已点击 job 不可移动且非审批人不可见 release_reorder_jobs", async () => {
			// 先建已点过 deploy-submit-a 的旧流水线 !2(校验已点 job 顺序不可移动),再建 !1 的最新 prod 流水线(a/b 均为 manual)
			const pipe2 = gitlab.addPipeline("merge-2");
			const jobs2 = gitlab.jobs.get(gitlab.children.get(pipe2.id) as number) as Job[];
			const submitA2 = jobs2.find((j) => j.name === "deploy-submit-a") as Job;
			submitA2.status = "success";
			(jobs2.find((j) => j.name === "deploy-verify-a") as Job).status = "success";
			const state2 = sampleState({
				status: "deferred",
				analyzedSha: "sha2",
				confirmed: { userId: AUTHOR, at: "2026-12-11T02:00:00.000Z", sha: "sha2" },
				approved: { userId: APPROVER, at: "2026-12-11T02:00:00.000Z", sha: "sha2", eventUuid: "u2" },
				mergeCommitSha: "merge-2",
				batch: { id: "2@played", members: [2], jobs: ["deploy-submit-a", "deploy-submit-b"] },
				jobs: { all: ["deploy-submit-a", "deploy-submit-b"], selected: ["deploy-submit-a", "deploy-submit-b"] },
				pipelineId: pipe2.id,
				played: { "deploy-submit-a": submitA2.id },
				playedPipelines: { "deploy-submit-a": pipe2.id },
				deferUntil: "2026-12-11T05:00:00.000Z",
				result: "⏸️ 12-11 10:00 · 推迟 30 分钟:等待",
			});
			gitlab.mrs.set(2, {
				...gitlab.mr(1),
				iid: 2,
				sha: "sha2",
				state: "merged",
				mergeCommitSha: "merge-2",
				description: replacePanel("发布 2", renderPanel(state2, { authorName: "作者", executeEnabled: true }, KEY)),
			});
			gitlab.addPipeline("merge-1");
			const state1 = sampleState({
				status: "deferred",
				analyzedSha: "sha1",
				confirmed: { userId: AUTHOR, at: "2026-12-11T02:00:00.000Z", sha: "sha1" },
				approved: { userId: APPROVER, at: "2026-12-11T02:00:00.000Z", sha: "sha1", eventUuid: "u1" },
				mergeCommitSha: "merge-1",
				batch: { id: "1@defer", members: [1], jobs: ["deploy-submit-a", "deploy-submit-b"] },
				jobs: { all: ["deploy-submit-a", "deploy-submit-b"], selected: ["deploy-submit-a", "deploy-submit-b"] },
				deferUntil: "2026-12-11T05:00:00.000Z",
				result: "⏸️ 12-11 10:00 · 推迟 30 分钟:顺序需调整",
			});
			gitlab.mrs.set(1, {
				...gitlab.mr(1),
				state: "merged",
				mergeCommitSha: "merge-1",
				description: replacePanel("发布 a 和 b", renderPanel(state1, { authorName: "作者", executeEnabled: true }, KEY)),
			});

			const seenByRole: Record<string, string[]> = {};
			let playedGuardError = "";
			const baseAgent = scriptedAgent(calls);
			const invoke = async (tools: AgentTool[], name: string, params: unknown = {}) => {
				const tool = tools.find((item) => item.name === name);
				if (!tool) throw new Error(`缺少工具 ${name}`);
				return await (tool.execute as unknown as (id: string, input: unknown) => Promise<unknown>)("call-1", params);
			};

			const orch = orchestrator(fakeSandbox(), undefined, {
				runStage: async (run) => {
					if (run.session.stage === "chat") {
						const role = run.session.role ?? "unknown";
						seenByRole[role] = run.tools.map((t) => t.name);
						if (role === "approver" && run.session.iid === 2) {
							try {
								await invoke(run.tools, "release_reorder_jobs", {
									jobs: ["deploy-submit-b", "deploy-submit-a"],
									reason: "尝试移动已点过的 a",
								});
							} catch (error) {
								playedGuardError = error instanceof Error ? error.message : String(error);
							}
							await invoke(run.tools, "release_reply", { message: "已确认已点 job 不能移动" });
							return;
						}
						if (role === "approver" && run.session.iid === 1) {
							await invoke(run.tools, "release_reorder_jobs", {
								jobs: ["deploy-submit-b", "deploy-submit-a"],
								reason: "先发 b 再发 a",
							});
							await invoke(run.tools, "release_resume", { reason: "顺序已调整,恢复上线" });
							await invoke(run.tools, "release_reply", { message: "已重排并恢复" });
							return;
						}
						await invoke(run.tools, "release_reply", { message: "ok" });
						return;
					}
					await baseAgent(run);
				},
			});

			// 1. 非审批人(作者)对话看不到 release_reorder_jobs
			await orch.onNoteEvent(notePayload(1, AUTHOR, "/ra 改下顺序", { noteId: 8001 }), "u-reorder-author");
			await orch.idle();
			expect(seenByRole.author).not.toContain("release_reorder_jobs");

			// 2. 已点过 deploy-submit-a 的 !2 拒绝移动已点 job
			await orch.onNoteEvent(notePayload(2, APPROVER, "/ra 把 b 调到 a 前面", { noteId: 8002 }), "u-reorder-played");
			await orch.idle();
			expect(playedGuardError).toContain("已点击过的 job");

			// 3. 审批人重排 !1 并恢复上线 → runBatch 保留新顺序并按 b → a 点击完成
			await orch.onNoteEvent(notePayload(1, APPROVER, "/ra 先发 b 再发 a 并恢复", { noteId: 8003 }), "u-reorder-ok");
			await orch.idle();
			expect(seenByRole.approver).toContain("release_reorder_jobs");
			expect(gitlab.plays).toEqual(["deploy-submit-b", "deploy-submit-a"]);
			expect(state(1)?.status).toBe("done");
		});

		describe("跨仓依赖编排与事件驱动唤醒", () => {
			const PLATFORM = "g/platform";
			const makeMr = (projectPath: string, iid: number, title: string, description: string): MergeRequest => {
				gitlab.mrProject.set(iid, projectPath);
				const mr: MergeRequest = {
					iid,
					title,
					description,
					authorId: AUTHOR,
					authorName: "作者",
					sourceBranch: `feat/mr-${iid}`,
					targetBranch: "prod",
					sha: `sha-${iid}`,
					state: "opened",
					draft: false,
					detailedMergeStatus: "mergeable",
					labels: [],
					webUrl: `https://gitlab.example.com/${projectPath}/-/merge_requests/${iid}`,
					mergeCommitSha: undefined,
				};
				gitlab.mrs.set(iid, mr);
				return mr;
			};
			const projectEvent = (
				projectPath: string,
				iid: number,
				actorId: number,
				extra: { action?: string; previous?: string; current?: string },
			) => ({
				object_kind: "merge_request",
				user: { id: actorId },
				project: { path_with_namespace: projectPath },
				object_attributes: { iid, action: extra.action ?? "update", target_branch: "prod" },
				...(extra.current !== undefined
					? { changes: { description: { previous: extra.previous ?? "", current: extra.current } } }
					: {}),
			});
			const tickProject = async (
				orch: Orchestrator,
				projectPath: string,
				iid: number,
				actorId: number,
				key: string,
				checked: boolean,
			) => {
				const mr = gitlab.mr(iid);
				const previous = mr.description;
				mr.description = tick(previous, key, checked);
				await orch.onMergeRequestEvent(
					projectEvent(projectPath, iid, actorId, { previous, current: mr.description }),
					`evt-dep-${eventSeq++}`,
				);
				await orch.idle();
			};
			const noteForProject = (projectPath: string, iid: number, actorId: number, note: string, noteId: number) => ({
				object_kind: "note",
				user: { id: actorId, name: actorId === APPROVER ? "审批人" : "作者" },
				project: { path_with_namespace: projectPath },
				object_attributes: { id: noteId, noteable_type: "MergeRequest", note, system: false },
				merge_request: { iid, target_branch: "prod" },
			});

			beforeEach(() => {
				config = parseConfig({
					...baseConfig,
					projects: [{ path: PROJECT }, { path: PLATFORM }],
					batchWindowMinutes: 0,
				});
			});

			it("分析阶段注入跨仓活跃 MR(含同工单标记),合法 dependsOn 写入面板与钉钉卡片,非法项降级为 warn,overview 透出 workorders", async () => {
				makeMr(
					PROJECT,
					10,
					"前端支持半屏打开",
					"关联 [工单 614](https://gitlab.example.com/g/workorders/-/work_items/614)",
				);
				makeMr(
					PLATFORM,
					20,
					"后端生成半屏链接",
					"关联 [工单 614](https://gitlab.example.com/g/workorders/-/work_items/614)",
				);
				const analyzePrompts: Record<number, string> = {};
				const baseAgent = scriptedAgent(calls);
				const orch = orchestrator(fakeSandbox(), undefined, {
					runStage: async (run) => {
						if (run.session.stage === "analyze") {
							analyzePrompts[run.session.iid] = run.prompt;
							if (run.session.iid === 20) {
								const report = run.tools.find((t) => t.name === "release_report_analysis");
								await (report?.execute as unknown as (id: string, p: unknown) => Promise<unknown>)("c-an-20", {
									summary: "后端改为商城商品 ID 链接",
									jobs: [{ name: "deploy-submit-a", recommended: true, reason: "改动在 a" }],
									checks: [],
									risks: [],
									postActions: [],
									dependsOn: [
										{ project: "sprite", iid: 10, until: "deployed", reason: "前端需先支持半屏打开" },
										{ project: "g/unknown", iid: 99, reason: "不存在的仓" },
									],
								});
								return;
							}
						}
						await baseAgent(run);
					},
				});

				await orch.onMergeRequestEvent(projectEvent(PROJECT, 10, AUTHOR, { action: "open" }), "evt-open-10");
				await orch.idle();
				await orch.onMergeRequestEvent(projectEvent(PLATFORM, 20, AUTHOR, { action: "open" }), "evt-open-20");
				await orch.idle();

				expect(analyzePrompts[20]).toContain("[同工单 #614] g/sprite!10");
				expect(state(20)?.dependsOn).toEqual([
					{ project: PROJECT, iid: 10, until: "deployed", reason: "前端需先支持半屏打开" },
				]);
				expect(state(20)?.analysis.checks.some((c) => c.level === "warn" && c.text.includes("g/unknown!99"))).toBe(true);
				expect(gitlab.mr(20).description).toContain("<!-- ra:dep:g/sprite#10 -->");
				expect(cardReason(state(20) as PanelState, "approval")).toContain("🔗 前置依赖:sprite!10(部署校验通过)");

				const ov = await orch.overview();
				const plat20 = ov.find((p) => p.project === PLATFORM)?.releases.find((r) => r.iid === 20);
				expect(plat20?.dependsOn).toHaveLength(1);
				expect(plat20?.workorders).toEqual([614]);
			});

			it("合并前守卫不阻塞同仓无关 MR;上游进 observing 立即唤醒 deployed 依赖,done 依赖待上游完成才唤醒", async () => {
				config = parseConfig({
					...baseConfig,
					projects: [{ path: PROJECT }, { path: PLATFORM }],
					batchWindowMinutes: 0,
					observeMinutes: 10,
				});
				makeMr(PROJECT, 10, "上游前端 Web", "先发 Web");
				makeMr(PLATFORM, 20, "下游依赖 deployed", "等前端部署");
				makeMr(PLATFORM, 21, "同仓无依赖单", "独立改动");
				makeMr(PLATFORM, 22, "下游依赖 done", "等前端观察完成");

				let releaseObserve!: () => void;
				const observeGate = new Promise<void>((resolve) => {
					releaseObserve = resolve;
				});
				let gated10 = false;
				const baseAgent = scriptedAgent(calls);
				const orch = orchestrator(fakeSandbox(), undefined, {
					sleep: async (ms) => {
						// 只拦截上游 !10 自己的 10 分钟观察等待,验证 !10 处于 observing 时 deployed(!20) 立即唤醒完成而 done(!22) 仍等待
						if (!gated10 && ms >= 60_000 && state(10)?.status === "observing") {
							gated10 = true;
							await observeGate;
						}
					},
					runStage: async (run) => {
						if (run.session.stage === "analyze") {
							const report = run.tools.find((t) => t.name === "release_report_analysis");
							const deps =
								run.session.iid === 20
									? [{ project: PROJECT, iid: 10, until: "deployed", reason: "等前端部署" }]
									: run.session.iid === 22
										? [{ project: PROJECT, iid: 10, until: "done", reason: "等前端观察通过" }]
										: undefined;
							await (report?.execute as unknown as (id: string, p: unknown) => Promise<unknown>)("c-an", {
								summary: `单 !${run.session.iid}`,
								jobs: [{ name: "deploy-submit-a", recommended: true, reason: "a" }],
								checks: [],
								risks: [],
								postActions: [],
								...(deps ? { dependsOn: deps } : {}),
							});
							return;
						}
						await baseAgent(run);
					},
				});

				for (const [proj, id] of [
					[PROJECT, 10],
					[PLATFORM, 20],
					[PLATFORM, 21],
					[PLATFORM, 22],
				] as const) {
					await orch.onMergeRequestEvent(projectEvent(proj, id, AUTHOR, { action: "open" }), `open-${id}`);
				}
				await orch.idle();

				// 同时批准下游 !20、同仓独立单 !21 和 done 依赖单 !22
				await tickProject(orch, PLATFORM, 20, APPROVER, "approve", true);
				await tickProject(orch, PLATFORM, 22, APPROVER, "approve", true);
				await tickProject(orch, PLATFORM, 21, APPROVER, "approve", true);

				// !20 / !22 在合并前挂起(未合并进 prod),同仓无依赖 !21 照常合并部署完成
				expect(state(20)?.status).toBe("deferred");
				expect(state(20)?.mergeCommitSha).toBeUndefined();
				expect(state(20)?.waitDeps?.[0]?.iid).toBe(10);
				expect(state(22)?.status).toBe("deferred");
				expect(state(21)?.status).toBe("done");
				expect(gitlab.merges.map((m) => m.iid)).toEqual([21]);

				// 批准上游 !10:它部署校验通过进入 observing 后被 observeGate 暂停
				const mr10 = gitlab.mr(10);
				const prev10 = mr10.description;
				mr10.description = tick(prev10, "approve", true);
				await orch.onMergeRequestEvent(
					projectEvent(PROJECT, 10, APPROVER, { previous: prev10, current: mr10.description }),
					"approve-10",
				);

				// 轮询等待 !20 被事件驱动唤醒并完成(此时 !10 仍停在 observing)
				for (let k = 0; k < 40 && state(20)?.status !== "done"; k++) {
					await new Promise((r) => setTimeout(r, 15));
				}
				expect(state(10)?.status).toBe("observing");
				expect(state(20)?.status).toBe("done");
				// !22 要求 until=done,此时必须仍停在 deferred
				expect(state(22)?.status).toBe("deferred");

				// 放开 !10 观察期进入 done → 事件驱动立刻唤醒 !22 并上线完成
				releaseObserve();
				await orch.idle();
				expect(state(10)?.status).toBe("done");
				expect(state(22)?.status).toBe("done");
			});

			it("上游进入 blocked/closed 时下游保持 deferred 保留审批并去重 @审批人+提单人,修复上线后自动唤醒", async () => {
				makeMr(PROJECT, 10, "上游前端", "先发");
				makeMr(PLATFORM, 20, "下游后端", "等前端");
				let block10 = false;
				const baseAgent = scriptedAgent(calls);
				const orch = orchestrator(fakeSandbox(), undefined, {
					runStage: async (run) => {
						if (run.session.stage === "analyze") {
							const report = run.tools.find((t) => t.name === "release_report_analysis");
							await (report?.execute as unknown as (id: string, p: unknown) => Promise<unknown>)("c-an", {
								summary: `单 !${run.session.iid}`,
								jobs: [{ name: "deploy-submit-a", recommended: true, reason: "a" }],
								checks: run.session.iid === 10 && block10 ? [{ level: "block", text: "上游发现严重问题" }] : [],
								risks: [],
								postActions: [],
								...(run.session.iid === 20
									? { dependsOn: [{ project: PROJECT, iid: 10, until: "deployed", reason: "等上游" }] }
									: {}),
							});
							return;
						}
						await baseAgent(run);
					},
				});

				await orch.onMergeRequestEvent(projectEvent(PROJECT, 10, AUTHOR, { action: "open" }), "o-10");
				await orch.onMergeRequestEvent(projectEvent(PLATFORM, 20, AUTHOR, { action: "open" }), "o-20");
				await orch.idle();
				await tickProject(orch, PLATFORM, 20, APPROVER, "approve", true);
				expect(state(20)?.status).toBe("deferred");
				const beforeAlertCount = sent.length;

				// 上游 !10 推新提交触发拦截 → 事件驱动唤醒 !20,保持 deferred 保留审批并同时 @审批人 与提单人
				block10 = true;
				gitlab.mr(10).sha = "sha-10-bad";
				await orch.onMergeRequestEvent(
					{
						...projectEvent(PROJECT, 10, AUTHOR, { action: "update" }),
						object_attributes: { iid: 10, action: "update", target_branch: "prod", oldrev: "sha-10" },
					},
					"push-10-bad",
				);
				await orch.idle();

				expect(state(10)?.status).toBe("blocked");
				expect(state(20)?.status).toBe("deferred");
				expect(state(20)?.approved).toBeDefined();
				const abnormalMsgs = sent.slice(beforeAlertCount).filter((m) => m.text.includes("前置单异常"));
				expect(abnormalMsgs).toHaveLength(1);
				expect(abnormalMsgs[0]?.atUserIds).toEqual(expect.arrayContaining(["ding-approver", "ding-author"]));

				// 再次触发对账且上游仍为同一异常状态时,不重复发送相同异常群通知
				await orch.reconcile();
				await orch.idle();
				expect(sent.slice(beforeAlertCount).filter((m) => m.text.includes("前置单异常"))).toHaveLength(1);

				// 上游修复后重新上线完成 → 下游 !20 自动唤醒并完成
				block10 = false;
				gitlab.mr(10).sha = "sha-10-ok";
				await orch.onMergeRequestEvent(
					{
						...projectEvent(PROJECT, 10, AUTHOR, { action: "update" }),
						object_attributes: { iid: 10, action: "update", target_branch: "prod", oldrev: "sha-10-bad" },
					},
					"push-10-ok",
				);
				await orch.idle();
				await tickProject(orch, PROJECT, 10, APPROVER, "approve", true);
				expect(state(10)?.status).toBe("done");
				expect(state(20)?.status).toBe("done");
			});

			it("release_wait_mr 防环拒绝、release_set_deps 角色守卫、release_resume 豁免不循环推迟及重启 reconcile 恢复", async () => {
				makeMr(PROJECT, 10, "上游单", "上游");
				makeMr(PLATFORM, 20, "下游单", "下游");
				let cycleErr = "";
				let setDepsNonApproverErr = "";
				let waitMrCalled = false;
				const baseAgent = scriptedAgent(calls);
				const orch = orchestrator(fakeSandbox(), undefined, {
					runStage: async (run) => {
						if (run.session.stage === "analyze") {
							const report = run.tools.find((t) => t.name === "release_report_analysis");
							await (report?.execute as unknown as (id: string, p: unknown) => Promise<unknown>)("c-an", {
								summary: `单 !${run.session.iid}`,
								jobs: [{ name: "deploy-submit-a", recommended: true, reason: "a" }],
								checks: [],
								risks: [],
								postActions: [],
								// 让 !10 先依赖 !20,测试 !20 反向依赖 !10 时触发循环依赖拦截
								...(run.session.iid === 10
									? { dependsOn: [{ project: PLATFORM, iid: 20, until: "deployed", reason: "反向测试环" }] }
									: {}),
							});
							return;
						}
						if (run.session.stage === "pre-merge" && run.session.iid === 20 && !waitMrCalled) {
							const waitTool = run.tools.find((t) => t.name === "release_wait_mr");
							try {
								await (waitTool?.execute as unknown as (id: string, p: unknown) => Promise<unknown>)("c-cyc", {
									deps: [{ project: PROJECT, iid: 10, until: "deployed", reason: "构成环" }],
									reason: "测试防环",
								});
							} catch (error) {
								cycleErr = error instanceof Error ? error.message : String(error);
							}
							// 解除 !10 的反向依赖(只发事件、不等待整机 idle 避免与当前 pre-merge 互锁),再调用 release_wait_mr 应成功挂起并同步 dependsOn
							const mr10 = gitlab.mr(10);
							const prev10 = mr10.description;
							mr10.description = tick(prev10, "dep:g/platform#20", false);
							await orch.onMergeRequestEvent(
								projectEvent(PROJECT, 10, AUTHOR, { previous: prev10, current: mr10.description }),
								`evt-dep-${eventSeq++}`,
							);
							waitMrCalled = true;
							await (waitTool?.execute as unknown as (id: string, p: unknown) => Promise<unknown>)("c-wait", {
								deps: [{ project: PROJECT, iid: 10, until: "deployed", reason: "等上游 10" }],
								reason: "等上游 10 先部署",
							});
							return;
						}
						if (run.session.stage === "chat") {
							if (run.prompt.includes("作者尝试改已批准依赖")) {
								const setTool = run.tools.find((t) => t.name === "release_set_deps");
								expect(setTool).toBeUndefined();
								setDepsNonApproverErr = "author-denied";
								return;
							}
							if (run.prompt.includes("审批人豁免放行")) {
								const resumeTool = run.tools.find((t) => t.name === "release_resume");
								await (resumeTool?.execute as unknown as (id: string, p: unknown) => Promise<unknown>)("c-res", {
									reason: "前端已确认兼容,直接放行后端",
								});
								return;
							}
						}
						await baseAgent(run);
					},
				});

				await orch.onMergeRequestEvent(projectEvent(PLATFORM, 20, AUTHOR, { action: "open" }), "o-20");
				await orch.onMergeRequestEvent(projectEvent(PROJECT, 10, AUTHOR, { action: "open" }), "o-10");
				await orch.idle();
				await tickProject(orch, PLATFORM, 20, APPROVER, "approve", true);

				expect(cycleErr).toContain("存在循环依赖");
				expect(state(20)?.status).toBe("deferred");
				expect(state(20)?.dependsOn?.[0]?.iid).toBe(10);
				expect(state(20)?.waitDeps?.[0]?.iid).toBe(10);

				// 作者在已批准 deferred 状态下看不到 release_set_deps
				await orch.onNoteEvent(noteForProject(PLATFORM, 20, AUTHOR, "/ra 作者尝试改已批准依赖", 9101), "n-9101");
				await orch.idle();
				expect(setDepsNonApproverErr).toBe("author-denied");

				// 审批人调用 release_resume 豁免等待 → 记入 waivedDeps,runBatch 不再重复挂起,!20 顺利合并上线完成
				await orch.onNoteEvent(noteForProject(PLATFORM, 20, APPROVER, "/ra 审批人豁免放行", 9102), "n-9102");
				await orch.idle();
				expect(state(20)?.status).toBe("done");

				// 重启恢复:新 Orchestrator 对账时发现上游 !30 已 done、下游 !40 仍 deferred(waitDeps=[!30]) → 自动唤醒完成 !40
				makeMr(PROJECT, 30, "上游已完成", "已完成");
				makeMr(PLATFORM, 40, "下游重启待唤醒", "重启恢复");
				const s30 = sampleState({ status: "done", mergeCommitSha: "m30", analyzedSha: "sha-30" });
				gitlab.mr(30).state = "merged";
				gitlab.mr(30).description = replacePanel(
					"上游",
					renderPanel(s30, { authorName: "作者", executeEnabled: true }, KEY),
				);
				const s40 = sampleState({
					status: "deferred",
					analyzedSha: "sha-40",
					confirmed: { userId: AUTHOR, at: "2026-12-16T08:00:00Z", sha: "sha-40" },
					approved: { userId: APPROVER, at: "2026-12-16T08:00:00Z", sha: "sha-40", eventUuid: "u-40" },
					dependsOn: [{ project: PROJECT, iid: 30, until: "deployed", reason: "等 30" }],
					waitDeps: [{ project: PROJECT, iid: 30, until: "deployed", reason: "等 30" }],
					deferUntil: "2020-01-01T00:00:00Z",
				});
				gitlab.mr(40).description = replacePanel(
					"下游",
					renderPanel(s40, { authorName: "作者", executeEnabled: true }, KEY),
				);

				const restarted = orchestrator(fakeSandbox());
				await restarted.reconcile();
				await restarted.idle();
				expect(state(40)?.status).toBe("done");
			});

			it("对话 release_set_deps:待审批下作者调整前置依赖退回待确认,已推迟等待前置单时审批人清空依赖立即恢复上线", async () => {
				makeMr(PROJECT, 10, "上游单", "上游");
				makeMr(PLATFORM, 20, "下游单", "下游");
				const baseAgent = scriptedAgent(calls);
				const orch = orchestrator(fakeSandbox(), undefined, {
					runStage: async (run) => {
						if (run.session.stage === "chat") {
							const setTool = run.tools.find((t) => t.name === "release_set_deps");
							if (run.prompt.includes("作者补充前置依赖")) {
								await (setTool?.execute as unknown as (id: string, p: unknown) => Promise<unknown>)("c-set-1", {
									deps: [{ project: PROJECT, iid: 10, until: "deployed", reason: "等上游 10" }],
									reason: "补绑前端前置单",
								});
								return;
							}
							if (run.prompt.includes("审批人清空前置依赖")) {
								await (setTool?.execute as unknown as (id: string, p: unknown) => Promise<unknown>)("c-set-2", {
									deps: [],
									reason: "不再依赖前端",
								});
								return;
							}
						}
						await baseAgent(run);
					},
				});

				await orch.onMergeRequestEvent(projectEvent(PROJECT, 10, AUTHOR, { action: "open" }), "s-o-10");
				await orch.onMergeRequestEvent(projectEvent(PLATFORM, 20, AUTHOR, { action: "open" }), "s-o-20");
				await orch.idle();
				await tickProject(orch, PLATFORM, 20, AUTHOR, "confirm", true);
				expect(state(20)?.status).toBe("pending_approval");

				// 作者在 pending_approval 下通过对话补绑前置依赖 → 状态退回 pending_confirm 重新确认
				await orch.onNoteEvent(noteForProject(PLATFORM, 20, AUTHOR, "/ra 作者补充前置依赖", 9201), "n-9201");
				await orch.idle();
				expect(state(20)?.status).toBe("pending_confirm");
				expect(state(20)?.confirmed).toBeUndefined();
				expect(state(20)?.dependsOn).toEqual([{ project: PROJECT, iid: 10, until: "deployed", reason: "等上游 10" }]);

				// 审批人批准 → 合并前守卫挂起为 deferred
				await tickProject(orch, PLATFORM, 20, APPROVER, "approve", true);
				expect(state(20)?.status).toBe("deferred");
				expect(state(20)?.waitDeps?.[0]?.iid).toBe(10);

				// 审批人通过对话清空前置依赖 → 自动恢复排队并完成合并上线
				await orch.onNoteEvent(noteForProject(PLATFORM, 20, APPROVER, "/ra 审批人清空前置依赖", 9202), "n-9202");
				await orch.idle();
				expect(state(20)?.dependsOn).toBeUndefined();
				expect(state(20)?.status).toBe("done");
			});

			it("P0-1 回归:旧依赖复检查询上游期间审批人执行 release_fail,复检返回后绝不覆盖 failed 或点击发布 job", async () => {
				makeMr(PROJECT, 101, "上游单101", "上游");
				makeMr(PLATFORM, 201, "下游已合并待上游", "下游");
				const s101 = sampleState({ status: "done", mergeCommitSha: "m101", analyzedSha: "sha-101" });
				gitlab.mr(101).state = "merged";
				gitlab.mr(101).description = replacePanel(
					"上游",
					renderPanel(s101, { authorName: "作者", executeEnabled: true }, KEY),
				);
				const s201 = sampleState({
					status: "deferred",
					analyzedSha: "sha-201",
					mergeCommitSha: "m201",
					confirmed: { userId: AUTHOR, at: "2026-12-16T08:00:00Z", sha: "sha-201" },
					approved: { userId: APPROVER, at: "2026-12-16T08:00:00Z", sha: "sha-201", eventUuid: "u-201" },
					dependsOn: [{ project: PROJECT, iid: 101, until: "deployed", reason: "等 101" }],
					waitDeps: [{ project: PROJECT, iid: 101, until: "deployed", reason: "等 101" }],
					deferUntil: "2026-12-16T08:10:00Z",
				});
				gitlab.mr(201).state = "merged";
				gitlab.mr(201).mergeCommitSha = "m201";
				gitlab.mr(201).labels = [config.labels.in_progress];
				gitlab.mr(201).description = replacePanel(
					"下游",
					renderPanel(s201, { authorName: "作者", executeEnabled: true }, KEY),
				);
				let upstreamReadStarted!: () => void;
				const upstreamReadHit = new Promise<void>((resolve) => {
					upstreamReadStarted = resolve;
				});
				let releaseUpstreamRead!: () => void;
				const upstreamReadGate = new Promise<void>((resolve) => {
					releaseUpstreamRead = resolve;
				});
				const origGetMr = gitlab.getMergeRequest.bind(gitlab);
				let interceptOnce = true;
				gitlab.getMergeRequest = async (projectPath, iid) => {
					if (interceptOnce && projectPath === PROJECT && iid === 101) {
						interceptOnce = false;
						upstreamReadStarted();
						await upstreamReadGate;
					}
					return origGetMr(projectPath, iid);
				};
				const baseAgent = scriptedAgent(calls);
				let failDoneResolve!: () => void;
				const failDone = new Promise<void>((resolve) => {
					failDoneResolve = resolve;
				});
				const orch = orchestrator(fakeSandbox(), undefined, {
					now: () => new Date("2026-12-16T08:05:00Z"),
					runStage: async (run) => {
						if (run.session.stage === "chat" && run.prompt.includes("终止201")) {
							const failTool = run.tools.find((t) => t.name === "release_fail");
							await (failTool?.execute as unknown as (id: string, p: unknown) => Promise<unknown>)("c-fail-201", {
								reason: "人工止损终止",
							});
							failDoneResolve();
							return;
						}
						await baseAgent(run);
					},
				});
				const recPromise = orch.reconcile();
				await upstreamReadHit;
				await orch.onNoteEvent(noteForProject(PLATFORM, 201, APPROVER, "/ra 终止201", 9301), "n-9301");
				await failDone;
				releaseUpstreamRead();
				await recPromise;
				await orch.idle();
				gitlab.getMergeRequest = origGetMr;
				expect(state(201)?.status).toBe("failed");
				expect(gitlab.plays).toHaveLength(0);
			});

			it("P0-3 回归:同仓新批准 MR 绝不吸收带有跨仓 waitDeps 的已合并推迟批次", async () => {
				makeMr(PROJECT, 102, "上游未完成102", "上游");
				makeMr(PLATFORM, 202, "已合并等跨仓上游", "下游202");
				makeMr(PLATFORM, 203, "同仓新批准单", "下游203");
				const s102 = sampleState({ status: "pending_confirm", analyzedSha: "sha-102" });
				gitlab.mr(102).description = replacePanel(
					"上游",
					renderPanel(s102, { authorName: "作者", executeEnabled: true }, KEY),
				);
				const s202 = sampleState({
					status: "deferred",
					analyzedSha: "sha-202",
					mergeCommitSha: "m202",
					confirmed: { userId: AUTHOR, at: "2026-12-16T08:00:00Z", sha: "sha-202" },
					approved: { userId: APPROVER, at: "2026-12-16T08:00:00Z", sha: "sha-202", eventUuid: "u-202" },
					waitDeps: [{ project: PROJECT, iid: 102, until: "done", reason: "等 102 观察完" }],
					deferUntil: "2026-12-16T08:15:00Z",
				});
				gitlab.mr(202).state = "merged";
				gitlab.mr(202).mergeCommitSha = "m202";
				gitlab.mr(202).labels = [config.labels.in_progress];
				gitlab.mr(202).description = replacePanel(
					"下游202",
					renderPanel(s202, { authorName: "作者", executeEnabled: true }, KEY),
				);
				const orchAbsorb = orchestrator(fakeSandbox(), undefined, {
					now: () => new Date("2026-12-16T08:05:00Z"),
				});
				await orchAbsorb.onMergeRequestEvent(projectEvent(PLATFORM, 203, AUTHOR, { action: "open" }), "o-203");
				await orchAbsorb.idle();
				await tickProject(orchAbsorb, PLATFORM, 203, APPROVER, "approve", true);
				expect(state(202)?.status).toBe("deferred");
				expect(state(202)?.waitDeps?.[0]?.iid).toBe(102);
				expect(gitlab.plays).toHaveLength(0);
			});

			it("P0-2/P1-4 回归:stepMerge 期间审批人补绑未上线依赖由 guardedMerge 拦下不合并,且已批准单对话不暴露 release_report_analysis", async () => {
				makeMr(PROJECT, 103, "未上线前置103", "上游");
				makeMr(PLATFORM, 204, "合并期间被补绑依赖", "下游204");
				let stepMergeEntered!: () => void;
				const stepMergeHit = new Promise<void>((resolve) => {
					stepMergeEntered = resolve;
				});
				let releaseStepMerge!: () => void;
				const stepMergeGate = new Promise<void>((resolve) => {
					releaseStepMerge = resolve;
				});
				let setDepsDoneResolve!: () => void;
				const setDepsDone = new Promise<void>((resolve) => {
					setDepsDoneResolve = resolve;
				});
				let authorHadReportToolOnApproved = false;
				const baseAgent = scriptedAgent(calls);
				const orchGuard = orchestrator(fakeSandbox(), undefined, {
					now: () => new Date("2026-12-16T08:05:00Z"),
					runStage: async (run) => {
						if (run.session.stage === "chat" && run.prompt.includes("补绑103")) {
							const setTool = run.tools.find((t) => t.name === "release_set_deps");
							await (setTool?.execute as unknown as (id: string, p: unknown) => Promise<unknown>)("c-set-204", {
								deps: [{ project: PROJECT, iid: 103, until: "deployed", reason: "刚补绑的前置单" }],
								reason: "紧急补绑",
							});
							setDepsDoneResolve();
							return;
						}
						if (run.session.stage === "chat" && run.prompt.includes("作者补充分析")) {
							authorHadReportToolOnApproved = run.tools.some((t) => t.name === "release_report_analysis");
							return;
						}
						await baseAgent(run);
					},
				});
				await orchGuard.onMergeRequestEvent(projectEvent(PROJECT, 103, AUTHOR, { action: "open" }), "o-103");
				await orchGuard.onMergeRequestEvent(projectEvent(PLATFORM, 204, AUTHOR, { action: "open" }), "o-204");
				await orchGuard.idle();
				// 在 stepMerge 调用 crossRepoActiveFacts(拉取 PROJECT 活跃单)时暂停,模拟模型合并前对话补绑依赖的真实并发窗口
				const origListMrs = gitlab.listMergeRequests.bind(gitlab);
				let pauseCrossFactsOnce = true;
				gitlab.listMergeRequests = async (projectPath, query) => {
					if (pauseCrossFactsOnce && projectPath === PROJECT && query.state === "opened") {
						pauseCrossFactsOnce = false;
						stepMergeEntered();
						await stepMergeGate;
					}
					return origListMrs(projectPath, query);
				};
				const approve204 = tickProject(orchGuard, PLATFORM, 204, APPROVER, "approve", true);
				await stepMergeHit;
				await orchGuard.onNoteEvent(noteForProject(PLATFORM, 204, APPROVER, "/ra 补绑103", 9302), "n-9302");
				await setDepsDone;
				gitlab.listMergeRequests = origListMrs;
				releaseStepMerge();
				await approve204;
				await orchGuard.idle();
				expect(gitlab.merges.some((m) => m.iid === 204)).toBe(false);
				expect(state(204)?.status).toBe("deferred");
				expect(state(204)?.waitDeps?.[0]?.iid).toBe(103);
				await orchGuard.onNoteEvent(noteForProject(PLATFORM, 204, AUTHOR, "/ra 作者补充分析", 9303), "n-9303");
				await orchGuard.idle();
				expect(authorHadReportToolOnApproved).toBe(false);
			});

			it("冷启动未来 deferUntil 立即唤醒、告警失败重试与单条去重、503 不丢合法依赖、重设依赖清旧豁免", async () => {
				// 1) 冷启动时 deferUntil 仍在未来 10 分钟,但停机期间上游已 done → reconcile 立即唤醒完成
				makeMr(PROJECT, 110, "停机期间完成", "上游");
				makeMr(PLATFORM, 210, "冷启动待唤醒", "下游");
				const s110 = sampleState({ status: "done", mergeCommitSha: "m110", analyzedSha: "sha-110" });
				gitlab.mr(110).state = "merged";
				gitlab.mr(110).description = replacePanel(
					"上游",
					renderPanel(s110, { authorName: "作者", executeEnabled: true }, KEY),
				);
				const s210 = sampleState({
					status: "deferred",
					analyzedSha: "sha-210",
					confirmed: { userId: AUTHOR, at: "2026-12-16T08:00:00Z", sha: "sha-210" },
					approved: { userId: APPROVER, at: "2026-12-16T08:00:00Z", sha: "sha-210", eventUuid: "u-210" },
					dependsOn: [{ project: PROJECT, iid: 110, until: "deployed", reason: "等 110" }],
					waitDeps: [{ project: PROJECT, iid: 110, until: "deployed", reason: "等 110" }],
					deferUntil: "2026-12-16T08:15:00Z",
				});
				gitlab.mr(210).description = replacePanel(
					"下游",
					renderPanel(s210, { authorName: "作者", executeEnabled: true }, KEY),
				);
				const orchCold = orchestrator(fakeSandbox(), undefined, {
					now: () => new Date("2026-12-16T08:05:00Z"),
				});
				await orchCold.reconcile();
				await orchCold.idle();
				expect(state(210)?.status).toBe("done");

				// 2) 异常告警发送失败后下次复检自动重试;单条去重不会在另一上游恢复时重发 A 的告警
				makeMr(PROJECT, 111, "上游A", "上游A");
				makeMr(PROJECT, 112, "上游B", "上游B");
				makeMr(PLATFORM, 211, "等AB下游", "下游211");
				const setMrState = (iid: number, st: PanelState) => {
					gitlab.mr(iid).description = replacePanel(
						`mr-${iid}`,
						renderPanel(st, { authorName: "作者", executeEnabled: true }, KEY),
					);
				};
				setMrState(111, sampleState({ status: "blocked", analyzedSha: "sha-111" }));
				setMrState(112, sampleState({ status: "pending_confirm", analyzedSha: "sha-112" }));
				setMrState(
					211,
					sampleState({
						status: "deferred",
						analyzedSha: "sha-211",
						confirmed: { userId: AUTHOR, at: "2026-12-16T08:00:00Z", sha: "sha-211" },
						approved: { userId: APPROVER, at: "2026-12-16T08:00:00Z", sha: "sha-211", eventUuid: "u-211" },
						dependsOn: [
							{ project: PROJECT, iid: 111, until: "deployed", reason: "等A" },
							{ project: PROJECT, iid: 112, until: "deployed", reason: "等B" },
						],
						waitDeps: [
							{ project: PROJECT, iid: 111, until: "deployed", reason: "等A" },
							{ project: PROJECT, iid: 112, until: "deployed", reason: "等B" },
						],
						deferUntil: "2026-12-16T08:04:00Z",
					}),
				);
				let clockMs = Date.parse("2026-12-16T08:05:00Z");
				let failNextNotify = true;
				const alertMsgs: RobotMessage[] = [];
				const orchAlert = orchestrator(fakeSandbox(), undefined, {
					now: () => new Date(clockMs),
					notifier: {
						send: async (msg) => {
							if (failNextNotify) {
								failNextNotify = false;
								throw new Error("钉钉临时超时");
							}
							alertMsgs.push(msg);
						},
					},
				});
				// 首次告警发送失败 → 不记去重
				await orchAlert.reconcile();
				await orchAlert.idle();
				expect(alertMsgs).toHaveLength(0);
				// 推进 11 分钟复检 → 自动重试发送 A 异常告警成功
				clockMs += 11 * 60_000;
				await orchAlert.reconcile();
				await orchAlert.idle();
				expect(alertMsgs).toHaveLength(1);
				// B 也进入 blocked → 仅就新增异常 B 告警 1 次
				setMrState(112, sampleState({ status: "blocked", analyzedSha: "sha-112", sequence: 2 }));
				clockMs += 11 * 60_000;
				await orchAlert.reconcile();
				await orchAlert.idle();
				expect(alertMsgs).toHaveLength(2);
				// B 恢复为 pending_confirm,A 仍 blocked → 不应重复给 A 刷第 3 条告警
				setMrState(112, sampleState({ status: "pending_confirm", analyzedSha: "sha-112", sequence: 3 }));
				clockMs += 11 * 60_000;
				await orchAlert.reconcile();
				await orchAlert.idle();
				expect(alertMsgs).toHaveLength(2);

				// 3) GitLab 临时 503 时分析上报保留合法依赖并给出 warn,不静默丢弃
				makeMr(PROJECT, 113, "上游503", "上游");
				makeMr(PLATFORM, 213, "分析期遇503", "下游");
				const origGet = gitlab.getMergeRequest.bind(gitlab);
				let throw503Once = true;
				gitlab.getMergeRequest = async (projectPath, iid) => {
					if (throw503Once && projectPath === PROJECT && iid === 113) {
						throw503Once = false;
						throw new GitlabHttpError(503, "Service Unavailable");
					}
					return origGet(projectPath, iid);
				};
				const baseAgent = scriptedAgent(calls);
				const orch503 = orchestrator(fakeSandbox(), undefined, {
					runStage: async (run) => {
						if (run.session.stage === "analyze" && run.session.iid === 213) {
							const reportTool = run.tools.find((t) => t.name === "release_report_analysis");
							await (reportTool?.execute as unknown as (id: string, p: unknown) => Promise<unknown>)("c-an-213", {
								summary: "依赖 113",
								jobs: [{ name: "deploy-submit-a", recommended: true, reason: "需要" }],
								checks: [],
								risks: [],
								postActions: [],
								dependsOn: [{ project: PROJECT, iid: 113, until: "deployed", reason: "前端先上" }],
							});
							return;
						}
						await baseAgent(run);
					},
				});
				await orch503.onMergeRequestEvent(projectEvent(PLATFORM, 213, AUTHOR, { action: "open" }), "o-213");
				await orch503.idle();
				gitlab.getMergeRequest = origGet;
				expect(state(213)?.dependsOn).toEqual([{ project: PROJECT, iid: 113, until: "deployed", reason: "前端先上" }]);
				expect(state(213)?.analysis.checks.some((c) => c.level === "warn" && c.text.includes("暂未核实前置依赖"))).toBe(
					true,
				);

				// 4) 审批人豁免后又用 release_set_deps 升级里程碑(deployed → done) → 必须清掉旧豁免,不会跳过新依赖
				makeMr(PROJECT, 114, "上游未完成114", "上游");
				makeMr(PLATFORM, 214, "升级依赖里程碑", "下游");
				setMrState(114, sampleState({ status: "pending_confirm", analyzedSha: "sha-114" }));
				setMrState(
					214,
					sampleState({
						status: "queued",
						analyzedSha: "sha-214",
						confirmed: { userId: AUTHOR, at: "2026-12-16T08:00:00Z", sha: "sha-214" },
						approved: { userId: APPROVER, at: "2026-12-16T08:00:00Z", sha: "sha-214", eventUuid: "u-214" },
						dependsOn: [{ project: PROJECT, iid: 114, until: "deployed", reason: "原 deployed" }],
						resumed: {
							actorName: "审批人",
							at: "2026-12-16T08:01:00Z",
							reason: "原豁免",
							waivedDeps: [`${PROJECT}#114`],
						},
					}),
				);
				const orchWaive = orchestrator(fakeSandbox(), undefined, {
					runStage: async (run) => {
						if (run.session.stage === "chat" && run.prompt.includes("升级114")) {
							const setTool = run.tools.find((t) => t.name === "release_set_deps");
							await (setTool?.execute as unknown as (id: string, p: unknown) => Promise<unknown>)("c-up-214", {
								deps: [{ project: PROJECT, iid: 114, until: "done", reason: "升级为必须观察完成" }],
								reason: "改为严控",
							});
							return;
						}
						await baseAgent(run);
					},
				});
				await orchWaive.onNoteEvent(noteForProject(PLATFORM, 214, APPROVER, "/ra 升级114", 9310), "n-9310");
				await orchWaive.idle();
				expect(state(214)?.resumed?.waivedDeps).toBeUndefined();
				await orchWaive.reconcile();
				await orchWaive.idle();
				expect(gitlab.merges.some((m) => m.iid === 214)).toBe(false);
				expect(state(214)?.status).toBe("deferred");
			});
		});
	});

	describe("仅合并不部署(mergeOnly)", () => {
		const notePayload = (iid: number, actorId: number, note: string) => ({
			object_kind: "note",
			user: { id: actorId },
			project: { path_with_namespace: PROJECT },
			merge_request: { iid, target_branch: "prod" },
			object_attributes: {
				id: eventSeq++,
				noteable_type: "MergeRequest",
				system: false,
				note,
			},
		});

		it("analyze 校验冲突与静默空选,确认/审批卡片显示仅合并不部署,合并后跳过部署与观察并照常打标", async () => {
			config = parseConfig({
				...baseConfig,
				dingtalkApp: { robotCode: "bot-1", cardTemplateId: "tpl-1", openConversationId: "conv-1" },
			});
			const deliveries: CardDelivery[] = [];
			const cardApi: CardApi = {
				async deliver(card) {
					deliveries.push(card);
				},
				async update() {},
				async sendGroupMarkdown() {},
				async sendNoticeCard() {},
			};
			const stages: string[] = [];
			let conflictError = "";
			let silentEmptyError = "";
			const orch = orchestrator(fakeSandbox(), undefined, {
				cards: cardApi,
				runStage: async (run) => {
					stages.push(run.session.stage);
					if (run.session.stage === "analyze") {
						const reportTool = run.tools.find((t) => t.name === "release_report_analysis");
						if (!reportTool) throw new Error("missing release_report_analysis");
						const exec = reportTool.execute as unknown as (id: string, params: unknown) => Promise<unknown>;
						try {
							await exec("c-conflict", {
								summary: "矛盾上报",
								jobs: [{ name: "deploy-submit-a", recommended: true, reason: "a" }],
								mergeOnly: true,
								checks: [],
								risks: [],
								postActions: [],
							});
						} catch (error) {
							conflictError = error instanceof Error ? error.message : String(error);
						}
						try {
							await exec("c-empty", {
								summary: "静默空选",
								jobs: [
									{ name: "deploy-submit-a", recommended: false, reason: "未改动" },
									{ name: "deploy-submit-b", recommended: false, reason: "未改动" },
								],
								checks: [],
								risks: [],
								postActions: [],
							});
						} catch (error) {
							silentEmptyError = error instanceof Error ? error.message : String(error);
						}
						await exec("c-ok", {
							summary: "仅新增索引 SQL 脚本，无需部署服务",
							jobs: [
								{ name: "deploy-submit-a", recommended: false, reason: "未改动" },
								{ name: "deploy-submit-b", recommended: false, reason: "未改动" },
							],
							mergeOnly: true,
							checks: [{ level: "warn", text: "合并后由运维用 psql 单独执行索引脚本" }],
							risks: [],
							postActions: ["运维执行 SQL 后核对索引有效性"],
						});
						return;
					}
					if (run.session.stage === "pre-merge") {
						expect(run.prompt).toContain("仅合并不部署");
						const mergeTool = run.tools.find((t) => t.name === "release_merge");
						await (mergeTool?.execute as unknown as (id: string, params: unknown) => Promise<unknown>)("c-merge", {});
					}
				},
			});

			await openAndAnalyze(orch);
			expect(conflictError).toContain("mergeOnly=true 时不能同时将任何 job 设为 recommended=true");
			expect(silentEmptyError).toContain("显式传 mergeOnly=true");
			expect(state(1)?.status).toBe("pending_confirm");
			expect(state(1)?.mergeOnly).toBe(true);
			expect(state(1)?.jobs.selected).toEqual([]);
			expect(deliveries[0]?.cardParamMap.amount).toBe("仅合并不部署");

			// 提单人在钉钉待确认卡片点同意 → 正常进入待审批且审批卡片显示「仅合并不部署」
			const confirmCard = deliveries[0] as CardDelivery;
			const confirmRes = await orch.onCardAction({
				messageId: "m-confirm-mo",
				userId: "ding-author",
				outTrackId: confirmCard.outTrackId,
				action: "agree",
			});
			expect(confirmRes).toEqual({ status: "agree" });
			expect(state(1)?.status).toBe("pending_approval");
			expect(deliveries[1]?.cardParamMap.amount).toBe("仅合并不部署");

			// 审批人点同意 → 合并后跳过 pre-deploy / playJob / observe 直接 done,照常给工单打标
			const approveCard = deliveries[1] as CardDelivery;
			const approveRes = await orch.onCardAction({
				messageId: "m-approve-mo",
				userId: "ding-approver",
				outTrackId: approveCard.outTrackId,
				action: "agree",
			});
			await orch.idle();
			expect(approveRes).toEqual({ status: "agree" });
			expect(stages).toEqual(["analyze", "pre-merge"]);
			expect(gitlab.merges).toHaveLength(1);
			expect(gitlab.plays).toEqual([]);
			expect(state(1)?.status).toBe("done");
			expect(state(1)?.result).toContain("仅合并不部署");
			expect(gitlab.issueLabels).toEqual([{ project: "g/workorders", iid: 588, labels: ["₆🚀 已上线"] }]);
			const doneMsg = sent.at(-1);
			expect(doneMsg?.text).toContain("job:仅合并不部署");
			expect(doneMsg?.text).toContain("已合并（仅合并不部署）");
			expect(doneMsg?.text).toContain("发布后动作:运维执行 SQL 后核对索引有效性");
		});

		it("崩溃恢复:仅合并不部署单在已合并(deploying)中断后,重启对账幂等收口到 done 并补打工单标", async () => {
			const mr1 = gitlab.mr(1);
			mr1.state = "merged";
			mr1.mergeCommitSha = "merge-mo-1";
			mr1.labels = [config.labels.in_progress];
			const crashed = sampleState({
				status: "deploying",
				analyzedSha: "sha1",
				jobs: { all: ["deploy-submit-a"], selected: [] },
				mergeOnly: true,
				confirmed: { userId: AUTHOR, at: "2026-12-17T07:00:00Z", sha: "sha1" },
				approved: { userId: APPROVER, at: "2026-12-17T07:01:00Z", sha: "sha1", eventUuid: "u-mo" },
				mergeCommitSha: "merge-mo-1",
				mergedAt: "2026-12-17T07:02:00Z",
			});
			mr1.description = replacePanel(
				mr1.description,
				renderPanel(crashed, { authorName: "作者", executeEnabled: true }, KEY),
			);

			const orch = orchestrator();
			await orch.reconcile();
			await orch.idle();
			expect(gitlab.plays).toEqual([]);
			expect(state(1)?.status).toBe("done");
			expect(gitlab.issueLabels).toEqual([{ project: "g/workorders", iid: 588, labels: ["₆🚀 已上线"] }]);
		});

		it("合批隔离:队列里仅合并不部署单与普通部署单先后排队时分批执行,互不拖累", async () => {
			config = parseConfig({ ...baseConfig, batchWindowMinutes: 1 });
			gitlab.mrs.set(2, {
				...gitlab.mr(1),
				iid: 2,
				title: "业务服务改动",
				description: "改动 a",
				sourceBranch: "fix/b-prod",
				sha: "sha2",
				webUrl: "https://gitlab.example.com/g/sprite/-/merge_requests/2",
			});
			const s1 = sampleState({
				status: "queued",
				analyzedSha: "sha1",
				jobs: { all: ["deploy-submit-a"], selected: [] },
				mergeOnly: true,
				confirmed: { userId: AUTHOR, at: "2026-12-17T07:00:00Z", sha: "sha1" },
				approved: { userId: APPROVER, at: "2026-12-17T07:00:10Z", sha: "sha1", eventUuid: "u-1" },
			});
			const s2 = sampleState({
				status: "queued",
				analyzedSha: "sha2",
				jobs: { all: ["deploy-submit-a"], selected: ["deploy-submit-a"] },
				confirmed: { userId: AUTHOR, at: "2026-12-17T07:00:20Z", sha: "sha2" },
				approved: { userId: APPROVER, at: "2026-12-17T07:00:30Z", sha: "sha2", eventUuid: "u-2" },
			});
			gitlab.mr(1).description = replacePanel(
				gitlab.mr(1).description,
				renderPanel(s1, { authorName: "作者", executeEnabled: true }, KEY),
			);
			gitlab.mr(2).description = replacePanel(
				gitlab.mr(2).description,
				renderPanel(s2, { authorName: "作者", executeEnabled: true }, KEY),
			);

			const orch = orchestrator();
			await orch.reconcile();
			await orch.idle();
			expect(state(1)?.status).toBe("done");
			expect(state(2)?.status).toBe("done");
			expect(state(1)?.batch?.members).toEqual([1]);
			expect(state(2)?.batch?.members).toEqual([2]);
			expect(gitlab.plays).toEqual(["deploy-submit-a"]);
		});

		it("对话重上报可从具体 job 切换为 mergeOnly(不回弹旧 job),且已确认 mergeOnly 被拦截豁免后保留确认", async () => {
			const orch = orchestrator(fakeSandbox(), undefined, {
				runStage: async (run) => {
					if (run.session.stage === "chat") {
						if (run.prompt.includes("改成仅合并")) {
							const reportTool = run.tools.find((t) => t.name === "release_report_analysis");
							await (reportTool?.execute as unknown as (id: string, p: unknown) => Promise<unknown>)("c-chat-mo", {
								summary: "确认为纯 SQL，改仅合并不部署",
								jobs: [
									{ name: "deploy-submit-a", recommended: false, reason: "不涉及" },
									{ name: "deploy-submit-b", recommended: false, reason: "不涉及" },
								],
								mergeOnly: true,
								checks: [],
								risks: [],
								postActions: [],
							});
							return;
						}
						if (run.prompt.includes("豁免拦截")) {
							const clearTool = run.tools.find((t) => t.name === "release_clear_block");
							await (clearTool?.execute as unknown as (id: string, p: unknown) => Promise<unknown>)("c-clear", {
								reason: "审批人确认可放行",
							});
							return;
						}
					}
					if (run.session.stage === "pre-merge") {
						const blockTool = run.tools.find((t) => t.name === "release_block");
						await (blockTool?.execute as unknown as (id: string, p: unknown) => Promise<unknown>)("c-block", {
							reason: "合并前人工复核项",
						});
						return;
					}
					await scriptedAgent(calls)(run);
				},
			});

			await openAndAnalyze(orch);
			expect(state(1)?.jobs.selected).toEqual(["deploy-submit-a"]);

			// 作者对话纠偏切为仅合并不部署:必须清空旧 selected 而不是沿用 previous.jobs.selected
			await orch.onNoteEvent(notePayload(1, AUTHOR, "@上线助手 改成仅合并"), "n-mo-1");
			await orch.idle();
			expect(state(1)?.mergeOnly).toBe(true);
			expect(state(1)?.jobs.selected).toEqual([]);

			// 已确认的仅合并不部署单在 pre-merge 被拦截后,审批人豁免应保留确认直接回到 pending_approval
			await tickAs(orch, 1, AUTHOR, "confirm", true);
			expect(state(1)?.status).toBe("pending_approval");
			await tickAs(orch, 1, APPROVER, "approve", true);
			expect(state(1)?.status).toBe("blocked");
			expect(state(1)?.confirmed?.sha).toBe("sha1");

			await orch.onNoteEvent(notePayload(1, APPROVER, "@上线助手 豁免拦截"), "n-mo-2");
			await orch.idle();
			expect(state(1)?.status).toBe("pending_approval");
			expect(state(1)?.mergeOnly).toBe(true);
			expect(state(1)?.confirmed?.sha).toBe("sha1");
		});
	});

	describe("失败单可见性、打包瞬态自愈与重试上线", () => {
		const notePayload = (iid: number, actorId: number, note: string) => ({
			object_kind: "note",
			user: { id: actorId },
			project: { path_with_namespace: PROJECT },
			merge_request: { iid, target_branch: "prod" },
			object_attributes: {
				id: eventSeq++,
				noteable_type: "MergeRequest",
				system: false,
				note,
			},
		});

		it("overview 纳入近 7 天内已合并失败单,超过 7 天仅归档不进入当前值班台列表", async () => {
			const now = new Date("2026-12-17T12:00:00Z");
			const twoDaysAgo = new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000).toISOString();
			const eightDaysAgo = new Date(now.getTime() - 8 * 24 * 60 * 60 * 1000).toISOString();

			const mr1 = gitlab.mr(1);
			mr1.state = "merged";
			mr1.mergeCommitSha = "merge-1";
			mr1.labels = [config.labels.failed];
			mr1.description = replacePanel(
				mr1.description,
				renderPanel(
					sampleState({
						status: "failed",
						since: twoDaysAgo,
						approved: { userId: APPROVER, at: twoDaysAgo, sha: "sha1", eventUuid: "u1" },
						mergeCommitSha: "merge-1",
						result: "❌ 12-15 12:00 · 打包失败",
					}),
					{ authorName: "作者", executeEnabled: true },
					KEY,
				),
			);

			gitlab.mrs.set(2, {
				...gitlab.mr(1),
				iid: 2,
				title: "8 天前失败单",
				state: "merged",
				mergeCommitSha: "merge-2",
				labels: [config.labels.failed],
				description: renderPanel(
					sampleState({
						status: "failed",
						since: eightDaysAgo,
						approved: { userId: APPROVER, at: eightDaysAgo, sha: "sha2", eventUuid: "u2" },
						mergeCommitSha: "merge-2",
						result: "❌ 12-09 12:00 · 打包失败",
					}),
					{ authorName: "作者", executeEnabled: true },
					KEY,
				),
			});

			const archived: ReleaseOverview[] = [];
			const orch = orchestrator(fakeSandbox(), undefined, {
				now: () => now,
				archive: {
					async save(_project, release) {
						archived.push(release);
					},
				},
			});

			const groups = await orch.overview();
			const list = groups[0]?.releases ?? [];
			expect(list.map((r) => r.iid)).toEqual([1]);
			expect(list[0]?.status).toBe("failed");
			expect(list[0]?.next).toContain("重试上线");
			expect(list[0]?.next).toContain("标记已人工处理");
			// 8 天前的失败单仍会写入归档快照,只是不出现在值班台当前列表
			expect(archived.map((r) => r.iid).sort()).toEqual([1, 2]);
		});

		it("打包遇到瞬态网络故障自动重试(最多 2 次)成功后继续完成部署", async () => {
			let attempt = 0;
			gitlab.onMerged = () => {
				const latest = gitlab.pipelines.at(-1);
				if (!latest) return;
				const child = gitlab.children.get(latest.id);
				if (!child) return;
				const jobs = gitlab.jobs.get(child) ?? [];
				const pkg = jobs.find((j) => j.name === "package-java");
				if (pkg) {
					pkg.status = "failed";
					gitlab.jobTraces.set(pkg.id, "dial tcp 10.0.0.2:443: connect: no route to host");
				}
				for (const item of jobs) {
					if (item.stage === "deploy-submit") item.status = "skipped";
				}
			};
			gitlab.retryHandler = (job, jobs) => {
				attempt++;
				const nextId = 900 + attempt;
				if (attempt === 1) {
					const failedAgain: Job = { id: nextId, name: job.name, stage: job.stage, status: "failed" };
					gitlab.jobTraces.set(nextId, "ERROR: net/http: TLS handshake timeout");
					jobs.push(failedAgain);
					return failedAgain;
				}
				const ok: Job = { id: nextId, name: job.name, stage: job.stage, status: "success" };
				jobs.push(ok);
				for (const item of jobs) {
					if (item.stage === "deploy-submit" && item.status === "skipped") item.status = "manual";
				}
				return ok;
			};

			const orch = orchestrator();
			await openAndAnalyze(orch);
			await tickAs(orch, 1, AUTHOR, "confirm", true);
			await tickAs(orch, 1, APPROVER, "approve", true);

			expect(gitlab.retries).toHaveLength(2);
			expect(gitlab.plays).toEqual(["deploy-submit-a"]);
			expect(state(1)?.status).toBe("done");
		});

		it("打包遇到非瞬态编译错误、读日志异常或取消时不自动重试;瞬态重试超过 2 次仍失败则明确报错", async () => {
			// 场景 A: 编译错误不重试
			gitlab.onMerged = () => {
				const child = gitlab.children.get(gitlab.pipelines.at(-1)?.id ?? 0);
				const jobs = child ? (gitlab.jobs.get(child) ?? []) : [];
				const pkg = jobs.find((j) => j.name === "package-java");
				if (pkg) {
					pkg.status = "failed";
					gitlab.jobTraces.set(pkg.id, "src/index.ts(10,3): error TS2322: Type mismatch");
				}
			};
			const orch1 = orchestrator();
			await openAndAnalyze(orch1);
			await tickAs(orch1, 1, AUTHOR, "confirm", true);
			await tickAs(orch1, 1, APPROVER, "approve", true);
			expect(gitlab.retries).toHaveLength(0);
			expect(state(1)?.status).toBe("failed");

			// 场景 B: 读日志失败不盲目重试
			gitlab.mrs.set(2, {
				...gitlab.mr(1),
				iid: 2,
				state: "opened",
				mergeCommitSha: undefined,
				labels: [],
				description: "b",
			});
			gitlab.traceError = new Error("500 trace unavailable");
			const orch2 = orchestrator();
			await orch2.onMergeRequestEvent(mrPayload(2, AUTHOR, { action: "open" }), `evt-${eventSeq++}`);
			await orch2.idle();
			await tickAs(orch2, 2, AUTHOR, "confirm", true);
			await tickAs(orch2, 2, APPROVER, "approve", true);
			expect(gitlab.retries).toHaveLength(0);
			expect(state(2)?.status).toBe("failed");

			// 场景 C: 瞬态错误连续 3 次(初始 + 2 次重试)后停止并写明重试次数
			gitlab.traceError = undefined;
			gitlab.mrs.set(3, {
				...gitlab.mr(1),
				iid: 3,
				state: "opened",
				mergeCommitSha: undefined,
				labels: [],
				description: "c",
			});
			let seq = 1000;
			gitlab.onMerged = () => {
				const child = gitlab.children.get(gitlab.pipelines.at(-1)?.id ?? 0);
				const jobs = child ? (gitlab.jobs.get(child) ?? []) : [];
				const pkg = jobs.find((j) => j.name === "package-java");
				if (pkg) {
					pkg.status = "failed";
					gitlab.jobTraces.set(pkg.id, "runner system failure");
				}
			};
			gitlab.retryHandler = (job, jobs) => {
				const id = ++seq;
				const failed: Job = { id, name: job.name, stage: job.stage, status: "failed" };
				gitlab.jobTraces.set(id, "no route to host");
				jobs.push(failed);
				return failed;
			};
			const orch3 = orchestrator();
			await orch3.onMergeRequestEvent(mrPayload(3, AUTHOR, { action: "open" }), `evt-${eventSeq++}`);
			await orch3.idle();
			await tickAs(orch3, 3, AUTHOR, "confirm", true);
			await tickAs(orch3, 3, APPROVER, "approve", true);
			expect(gitlab.retries).toHaveLength(2);
			expect(state(3)?.status).toBe("failed");
			expect(state(3)?.result).toContain("已自动重试 2 次仍失败");
		});

		it("已合并失败单面板勾选「重试上线」可主动重跑失败打包并完成部署,且多 job 重试不重复点击已成功 job", async () => {
			// 1. 打包遇非瞬态失败进入 failed → 作者在面板勾选「重试上线」→ 主动重跑打包 job 并成功收口
			gitlab.onMerged = () => {
				const child = gitlab.children.get(gitlab.pipelines.at(-1)?.id ?? 0);
				const jobs = child ? (gitlab.jobs.get(child) ?? []) : [];
				const pkg = jobs.find((j) => j.name === "package-java");
				if (pkg) {
					pkg.status = "failed";
					gitlab.jobTraces.set(pkg.id, "harbor auth failed");
				}
				for (const item of jobs) {
					if (item.stage === "deploy-submit") item.status = "skipped";
				}
			};
			const orch = orchestrator();
			await openAndAnalyze(orch);
			await tickAs(orch, 1, AUTHOR, "confirm", true);
			await tickAs(orch, 1, APPROVER, "approve", true);
			expect(state(1)?.status).toBe("failed");
			expect(gitlab.mr(1).labels).toContain(config.labels.failed);
			expect(gitlab.retries).toHaveLength(0);

			// 作者在面板勾选「重试上线」
			await tickAs(orch, 1, AUTHOR, "retry-deploy", true);
			expect(gitlab.retries).toHaveLength(1);
			expect(gitlab.plays).toEqual(["deploy-submit-a"]);
			expect(state(1)?.status).toBe("done");
			expect(state(1)?.retryPackageOnDeploy).toBeUndefined();
			expect(gitlab.mr(1).labels).toContain(config.labels.done);
			expect(gitlab.mr(1).labels).not.toContain(config.labels.failed);
			expect(gitlab.issueLabels).toEqual([{ project: "g/workorders", iid: 588, labels: ["₆🚀 已上线"] }]);

			// 2. 多 job 断点重试:deploy-submit-a 已成功,deploy-submit-b 失败后在新流水线重试,绝不重点 deploy-submit-a
			const oldPipeline = gitlab.addPipeline("merge-2");
			const oldChild = gitlab.children.get(oldPipeline.id) as number;
			const oldJobs = gitlab.jobs.get(oldChild) ?? [];
			const oldSubmitA = oldJobs.find((j) => j.name === "deploy-submit-a") as Job;
			const oldVerifyA = oldJobs.find((j) => j.name === "deploy-verify-a") as Job;
			const oldSubmitB = oldJobs.find((j) => j.name === "deploy-submit-b") as Job;
			oldSubmitA.status = "success";
			oldVerifyA.status = "success";
			oldSubmitB.status = "failed";

			// 新 prod 流水线出现,deploy-submit-b 处于可点 manual
			gitlab.addPipeline("merge-2");

			gitlab.mrs.set(2, {
				...gitlab.mr(1),
				iid: 2,
				title: "多 job 断点重试",
				state: "merged",
				mergeCommitSha: "merge-2",
				labels: [config.labels.failed],
				description: renderPanel(
					sampleState({
						status: "failed",
						jobs: { all: ["deploy-submit-a", "deploy-submit-b"], selected: ["deploy-submit-a", "deploy-submit-b"] },
						confirmed: { userId: AUTHOR, at: "2026-12-17T08:00:00Z", sha: "sha2" },
						approved: { userId: APPROVER, at: "2026-12-17T08:01:00Z", sha: "sha2", eventUuid: "u-2" },
						mergeCommitSha: "merge-2",
						pipelineId: oldPipeline.id,
						played: { "deploy-submit-a": oldSubmitA.id, "deploy-submit-b": oldSubmitB.id },
						playedPipelines: { "deploy-submit-a": oldPipeline.id, "deploy-submit-b": oldPipeline.id },
					}),
					{ authorName: "作者", executeEnabled: true },
					KEY,
				),
			});

			gitlab.plays = [];
			await tickAs(orch, 2, APPROVER, "retry-deploy", true);
			expect(gitlab.plays).toEqual(["deploy-submit-b"]);
			expect(state(2)?.status).toBe("done");
		});

		it("审批人勾选「标记已人工处理」或对话调用 release_resolve_failed 可收口失败单、打工单标并唤醒下游;作者不可注册收口工具", async () => {
			// 上游 !1 为已合并失败单,下游 !2 依赖 !1 达到 done 并处于 deferred
			const mr1 = gitlab.mr(1);
			mr1.state = "merged";
			mr1.mergeCommitSha = "merge-1";
			mr1.labels = [config.labels.failed];
			mr1.description = replacePanel(
				mr1.description,
				renderPanel(
					sampleState({
						status: "failed",
						confirmed: { userId: AUTHOR, at: "2026-12-17T08:00:00Z", sha: "sha1" },
						approved: { userId: APPROVER, at: "2026-12-17T08:01:00Z", sha: "sha1", eventUuid: "u-1" },
						mergeCommitSha: "merge-1",
					}),
					{ authorName: "作者", executeEnabled: true },
					KEY,
				),
			);

			gitlab.mrs.set(2, {
				...gitlab.mr(1),
				iid: 2,
				title: "下游依赖单",
				sha: "sha2",
				state: "opened",
				mergeCommitSha: undefined,
				labels: [config.labels.in_progress],
				description: renderPanel(
					sampleState({
						status: "deferred",
						confirmed: { userId: AUTHOR, at: "2026-12-17T08:00:00Z", sha: "sha2" },
						approved: { userId: APPROVER, at: "2026-12-17T08:02:00Z", sha: "sha2", eventUuid: "u-2" },
						dependsOn: [{ project: PROJECT, iid: 1, until: "done", reason: "等 !1 完成" }],
						waitDeps: [{ project: PROJECT, iid: 1, until: "done", reason: "等 !1 完成" }],
						deferUntil: "2026-12-17T10:00:00Z",
					}),
					{ authorName: "作者", executeEnabled: true },
					KEY,
				),
			});

			const authorTools: string[] = [];
			const approverTools: string[] = [];
			const orch = orchestrator(fakeSandbox(), undefined, {
				runStage: async (run) => {
					if (run.session.stage === "chat") {
						const names = run.tools.map((t) => t.name);
						if (run.prompt.includes("作者查一下")) {
							authorTools.push(...names);
							const reply = run.tools.find((t) => t.name === "release_reply");
							await (reply?.execute as unknown as (id: string, p: unknown) => Promise<unknown>)("c-r1", {
								message: "作者只能重试上线,不能直接标记已人工处理",
							});
							return;
						}
						if (run.prompt.includes("我已手工处理完成")) {
							approverTools.push(...names);
							const resolveTool = run.tools.find((t) => t.name === "release_resolve_failed");
							await (resolveTool?.execute as unknown as (id: string, p: unknown) => Promise<unknown>)("c-res", {
								reason: "已在集群手工完成部署并验收",
							});
							return;
						}
					}
					await scriptedAgent(calls)(run);
				},
			});

			// 启动对账使下游进入状态缓存并监听上游事件唤醒
			await orch.reconcile();
			await orch.idle();

			// 作者对话:开放 release_retry_deploy,绝不开放 release_resolve_failed
			await orch.onNoteEvent(notePayload(1, AUTHOR, "@上线助手 作者查一下"), "n-fail-1");
			await orch.idle();
			expect(authorTools).toContain("release_retry_deploy");
			expect(authorTools).not.toContain("release_resolve_failed");
			expect(state(1)?.status).toBe("failed");

			// 审批人对话调用 release_resolve_failed → !1 转 done、换标签、打工单标,并唤醒下游 !2 完成上线
			await orch.onNoteEvent(notePayload(1, APPROVER, "@上线助手 我已手工处理完成"), "n-fail-2");
			await orch.idle();
			expect(approverTools).toContain("release_retry_deploy");
			expect(approverTools).toContain("release_resolve_failed");
			expect(state(1)?.status).toBe("done");
			expect(gitlab.mr(1).labels).toContain(config.labels.done);
			expect(gitlab.mr(1).labels).not.toContain(config.labels.failed);
			expect(gitlab.issueLabels).toContainEqual({ project: "g/workorders", iid: 588, labels: ["₆🚀 已上线"] });
			expect(state(2)?.status).toBe("done");
		});

		it("最新 prod 流水线尚未生成子流水线或无匹配 job 时,availableJobs 在窗口内顺延取最近可用流水线", async () => {
			// 最新流水线仍在跑 plan-pipeline(尚未生成下游子流水线)
			gitlab.pipelines.push({ id: 900, sha: "prod-plan-running", status: "running" });
			// 次新流水线有子流水线但不含匹配 deployJobPattern 的 job
			gitlab.pipelines.push({ id: 899, sha: "prod-non-deploy", status: "success" });
			gitlab.children.set(899, 8991);
			gitlab.jobs.set(8991, [{ id: 8992, name: "lint-only", stage: "test", status: "success" }]);

			const orch = orchestrator();
			await openAndAnalyze(orch);

			expect(state(1)?.jobs.all).toEqual(["deploy-submit-a", "deploy-submit-b"]);
			expect(state(1)?.jobs.selected).toEqual(["deploy-submit-a"]);
		});

		it("连续超过 5 条 prod 流水线均无 deploy job 时停止顺延,避免无限回扫", async () => {
			for (let offset = 1; offset <= 5; offset++) {
				gitlab.pipelines.push({ id: 900 + offset, sha: `prod-empty-${offset}`, status: "running" });
			}

			const orch = orchestrator();
			await openAndAnalyze(orch);

			expect(state(1)?.jobs.all).toEqual([]);
			expect(state(1)?.jobs.selected).toEqual([]);
		});
	});
});

describe("合并 job 顺序", () => {
	it("保留各成员的先后关系,没有约束的按首次出现排列", () => {
		expect(mergeJobOrder([["chat", "web"], ["web"]])).toEqual(["chat", "web"]);
		expect(
			mergeJobOrder([
				["admin", "gateway", "web"],
				["chat", "web"],
			]),
		).toEqual(["admin", "gateway", "chat", "web"]);
	});

	it("顺序冲突时以先批准的为准", () => {
		expect(
			mergeJobOrder([
				["a", "b"],
				["b", "a"],
			]),
		).toEqual(["a", "b"]);
	});

	it("空列表返回空", () => {
		expect(mergeJobOrder([])).toEqual([]);
		expect(mergeJobOrder([[], ["a"]])).toEqual(["a"]);
	});
});

describe("批内成员状态对账 reconcileBatchMembers", () => {
	const member = (iid: number, overrides: Partial<PanelState>): BatchMember => ({
		mr: {
			iid,
			title: `MR ${iid}`,
			description: "",
			authorId: 2,
			authorName: "作者",
			sourceBranch: `fix/${iid}`,
			targetBranch: "prod",
			sha: `sha-${iid}`,
			state: "merged",
			draft: false,
			detailedMergeStatus: "mergeable",
			labels: [],
			webUrl: `https://gitlab.example.com/g/sprite/-/merge_requests/${iid}`,
			mergeCommitSha: `merge-${iid}`,
		},
		state: sampleState({ status: "deploying", mergeCommitSha: `merge-${iid}`, ...overrides }),
	});

	it("局部写失败时合并各成员的 per-job played/playedPipelines、rollout 与最早 observeSince,并标出 needsHeal", () => {
		const res = reconcileBatchMembers(
			[
				member(2, {
					status: "observing",
					pipelineId: 20,
					played: { a: 101, b: 202 },
					playedPipelines: { a: 10, b: 20 },
					observeSince: "2026-12-11T02:10:00.000Z",
					rollout: {
						deployment: "svc",
						deleted: [{ pod: "svc-old-1", pending: "svc-new-1", at: "2026-12-11T02:05:00.000Z" }],
						strategy: {
							original: { maxSurge: 1, maxUnavailable: 0 },
							temporary: { maxSurge: 0, maxUnavailable: 1 },
							pending: "svc-new-2",
							appliedAt: "2026-12-11T02:06:00.000Z",
							restoredAt: "2026-12-11T02:09:00.000Z",
						},
					},
				}),
				member(3, {
					status: "deploying",
					pipelineId: 10,
					played: { a: 101 },
					rollout: {
						deployment: "svc",
						strategy: {
							original: { maxSurge: 1, maxUnavailable: 0 },
							temporary: { maxSurge: 0, maxUnavailable: 1 },
							pending: "svc-new-2",
							appliedAt: "2026-12-11T02:06:00.000Z",
						},
					},
				}),
			],
			["a", "b"],
		);
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.status).toBe("observing");
		expect(res.played).toEqual({ a: 101, b: 202 });
		expect(res.playedPipelines).toEqual({ a: 10, b: 20 });
		expect(res.pipelineId).toBe(20);
		expect(res.observeSince).toBe("2026-12-11T02:10:00.000Z");
		expect(res.rollout?.deleted).toHaveLength(1);
		expect(res.rollout?.strategy?.restoredAt).toBe("2026-12-11T02:09:00.000Z");
		expect(res.needsHeal).toBe(true);
	});

	it("检测 jobId 冲突、pipelineId 冲突、done/failed 冲突、deferred/deploying 歧义与未点 job 提前 observing", () => {
		expect(
			reconcileBatchMembers(
				[
					member(2, { played: { a: 101 }, playedPipelines: { a: 10 } }),
					member(3, { played: { a: 102 }, playedPipelines: { a: 10 } }),
				],
				["a"],
			).ok,
		).toBe(false);

		expect(
			reconcileBatchMembers(
				[
					member(2, { played: { a: 101 }, playedPipelines: { a: 10 } }),
					member(3, { played: { a: 101 }, playedPipelines: { a: 11 } }),
				],
				["a"],
			).ok,
		).toBe(false);

		expect(reconcileBatchMembers([member(2, { status: "done" }), member(3, { status: "failed" })], ["a"]).ok).toBe(false);

		expect(reconcileBatchMembers([member(2, { status: "deferred" }), member(3, { status: "deploying" })], ["a"]).ok).toBe(
			false,
		);

		expect(
			reconcileBatchMembers(
				[member(2, { status: "observing", played: { a: 101 } }), member(3, { status: "deploying" })],
				["a", "b"],
			).ok,
		).toBe(false);

		// 不同非空 batch.id 报冲突;一方为 undefined 允许补齐
		expect(
			reconcileBatchMembers(
				[
					member(2, { batch: { id: "2@new", members: [2, 3], jobs: ["a"] } }),
					member(3, { batch: { id: "old-batch", members: [2, 3], jobs: ["a"] } }),
				],
				["a"],
			).ok,
		).toBe(false);
		expect(
			reconcileBatchMembers(
				[member(2, { batch: { id: "2@new", members: [2, 3], jobs: ["a"] } }), member(3, { batch: undefined })],
				["a"],
			).ok,
		).toBe(true);
	});
});

describe("滚动发布卡 Pending 策略切换判定", () => {
	const NOW = Date.parse("2026-12-11T10:05:00.000Z");
	const pod = (
		name: string,
		version: "old" | "new",
		phase: string,
		createdAt: string,
		extra: Partial<PodSummary> = {},
	): PodSummary => ({
		name,
		phase,
		ready: phase === "Running" ? "1/1" : "0/1",
		restarts: 0,
		images: [`ai-acme-workflow:prod-${version === "new" ? "31296a03" : "aaaaaaaa"}-2026`],
		createdAt,
		deleting: false,
		owner: `ReplicaSet/ai-acme-workflow-${version === "new" ? "7c9d" : "5b6f"}`,
		reasons: phase === "Pending" ? ["PodScheduled:Unschedulable 0/13 nodes are available: 13 Insufficient memory."] : [],
		...extra,
	});
	const defaultStrategy: DeploymentStrategy = { type: "RollingUpdate", maxSurge: 1, maxUnavailable: 0 };
	const plan = (
		pods: PodSummary[],
		options: {
			replicas?: number;
			strategy?: DeploymentStrategy | undefined;
			strategyRecord?: RolloutStrategyRecord | undefined;
			ignoreActiveStrategy?: boolean;
		} = {},
	) =>
		planRolloutStrategySwitch({
			deployment: "ai-acme-workflow",
			replicas: options.replicas ?? 2,
			strategy: "strategy" in options ? options.strategy : defaultStrategy,
			pods,
			marker: "31296a03",
			pendingMinutes: 2,
			strategyRecord: options.strategyRecord,
			ignoreActiveStrategy: options.ignoreActiveStrategy,
			now: NOW,
		});
	const old1 = pod("old-1", "old", "Running", "2026-12-10T09:00:00Z");
	const old2 = pod("old-2", "old", "Running", "2026-12-10T09:10:00Z");
	const newReady1 = pod("new-1", "new", "Running", "2026-12-11T10:00:00Z");
	const stuck = pod("new-1", "new", "Pending", "2026-12-11T10:02:00Z");
	const stuck2 = pod("new-2", "new", "Pending", "2026-12-11T10:02:30Z");

	it("2 副本 RollingUpdate(1/0、默认 25%/25% 或 1/0%)卡 Unschedulable 满分钟数:返回切 0/1 计划", () => {
		expect(plan([old2, old1, stuck])).toEqual({
			original: { maxSurge: 1, maxUnavailable: 0 },
			target: { maxSurge: 0, maxUnavailable: 1 },
			pending: "new-1",
		});
		// 1 新 Ready + 1 旧 Ready + 1 新 Pending(复现 !1155 第 2 轮死锁)同样触发
		expect(plan([newReady1, old2, stuck2])).toEqual({
			original: { maxSurge: 1, maxUnavailable: 0 },
			target: { maxSurge: 0, maxUnavailable: 1 },
			pending: "new-2",
		});
		// 缺省 strategy 按 K8s 默认 25%/25% 处理,2 副本 floor(25%*2)=0 → 允许切 0/1
		expect(plan([old1, old2, stuck], { strategy: undefined })).toEqual({
			original: { maxSurge: "25%", maxUnavailable: "25%" },
			target: { maxSurge: 0, maxUnavailable: 1 },
			pending: "new-1",
		});
		// 原策略含 "0%" 原样保留以便恢复
		expect(plan([old1, old2, stuck], { strategy: { type: "RollingUpdate", maxSurge: 1, maxUnavailable: "0%" } })).toEqual(
			{
				original: { maxSurge: 1, maxUnavailable: "0%" },
				target: { maxSurge: 0, maxUnavailable: 1 },
				pending: "new-1",
			},
		);
	});

	it("Pending 未满分钟数、非调度失败(ImagePullBackOff)、没有在跑的旧 Pod 或 Ready 总数不足 2:均不切策略", () => {
		expect(plan([old1, old2, pod("new-1", "new", "Pending", "2026-12-11T10:04:00Z")])).toBeUndefined();
		expect(plan([old1, old2, pod("new-1", "new", "Running", "2026-12-11T10:00:00Z")])).toBeUndefined();
		// 已调度但拉镜像失败不属于资源调度死锁,严禁切策略驱逐健康旧 Pod
		expect(
			plan([old1, old2, pod("new-1", "new", "Pending", "2026-12-11T10:02:00Z", { reasons: ["app:ImagePullBackOff"] })]),
		).toBeUndefined();
		expect(plan([pod("old-1", "old", "Failed", "2026-12-10T09:00:00Z"), newReady1, stuck2])).toBeUndefined();
		// 当前仅有 1 个 Ready 副本时不切 0/1,防止打成 0 可用
		expect(plan([old1, pod("old-2", "old", "Running", "2026-12-10T09:10:00Z", { ready: "0/1" }), stuck])).toBeUndefined();
	});

	it("单副本、Recreate、已允许 maxUnavailable>=1 或存在未恢复记录:不切策略", () => {
		expect(plan([old1, stuck], { replicas: 1 })).toBeUndefined();
		expect(plan([old1, old2, stuck], { strategy: { type: "Recreate" } })).toBeUndefined();
		expect(
			plan([old1, old2, stuck], { strategy: { type: "RollingUpdate", maxSurge: 0, maxUnavailable: 1 } }),
		).toBeUndefined();
		// 4 副本 25% 折算 maxUnavailable=1,无需切换
		expect(plan([old1, old2, stuck], { replicas: 4, strategy: undefined })).toBeUndefined();
		const active = {
			original: { maxSurge: 1, maxUnavailable: 0 },
			temporary: { maxSurge: 0, maxUnavailable: 1 },
			pending: "new-1",
			appliedAt: "2026-12-11T10:03:00Z",
		};
		expect(plan([old1, old2, stuck], { strategyRecord: active })).toBeUndefined();
		// 显式核对未落地 WAL 时允许复用重算
		expect(plan([old1, old2, stuck], { strategyRecord: active, ignoreActiveStrategy: true })).toBeDefined();
		// 已恢复的记录不阻断后续再次切换
		expect(
			plan([old1, old2, stuck], { strategyRecord: { ...active, restoredAt: "2026-12-11T10:04:00Z" } }),
		).toBeDefined();
	});

	it("有旧 Pod 正在删除(deleting: true):等其优雅退出,不叠加切策略", () => {
		expect(
			plan([old1, pod("old-2", "old", "Running", "2026-12-10T09:10:00Z", { deleting: true }), newReady1, stuck2]),
		).toBeUndefined();
	});

	it("同前缀的其它 Deployment(如 xxx-v3)的 Pod 不算", () => {
		const v3Old = pod("v3-old", "old", "Running", "2026-12-10T08:00:00Z", {
			owner: "ReplicaSet/ai-acme-workflow-v3-abc12",
		});
		const v3Stuck = pod("v3-new", "new", "Pending", "2026-12-11T10:00:00Z", {
			owner: "ReplicaSet/ai-acme-workflow-v3-def34",
		});
		expect(plan([old1, old2, v3Stuck])).toBeUndefined();
		expect(plan([v3Old, old1, old2, stuck])).toMatchObject({ pending: "new-1" });
	});

	it("sameRollingUpdateStrategy 精确比对完整策略与规范化值", () => {
		expect(
			sameRollingUpdateStrategy(
				{ type: "RollingUpdate", maxSurge: "1", maxUnavailable: "0" },
				{ maxSurge: 1, maxUnavailable: 0 },
			),
		).toBe(true);
		expect(
			sameRollingUpdateStrategy(
				{ type: "RollingUpdate", maxSurge: 0, maxUnavailable: 2 },
				{ maxSurge: 0, maxUnavailable: 1 },
			),
		).toBe(false);
		expect(sameRollingUpdateStrategy({ type: "Recreate" }, { maxSurge: 0, maxUnavailable: 1 })).toBe(false);
	});

	it("assessRolloutStatus 准确区分 complete / in_progress / inconclusive", () => {
		const assess = (pods: PodSummary[], replicas = 2) =>
			assessRolloutStatus({ deployment: "ai-acme-workflow", replicas, pods, marker: "31296a03" });
		const newReady1 = pod("new-1", "new", "Running", "2026-12-11T10:00:00Z");
		const newReady2 = pod("new-2", "new", "Running", "2026-12-11T10:01:00Z");
		const newBooting = pod("new-2", "new", "Running", "2026-12-11T10:01:00Z", { ready: "0/1" });
		const oldDeleting = pod("old-1", "old", "Running", "2026-12-10T09:00:00Z", { deleting: true, ready: "0/1" });

		// 新版 2/2 Ready(即使旧 Pod 正在退出)即视为完成
		expect(assess([newReady1, newReady2, oldDeleting])).toMatchObject({ state: "complete", newReady: 2, oldDeleting: 1 });
		// 1/2 新版 Ready + 1 新版 Pending + 1 旧版 deleting → in_progress
		expect(assess([newReady1, stuck, oldDeleting, old2])).toMatchObject({
			state: "in_progress",
			newReady: 1,
			newPending: 1,
			oldDeleting: 1,
			oldRunning: 1,
		});
		// 新版 Running 但容器 0/1 未就绪 → in_progress
		expect(assess([newReady1, newBooting])).toMatchObject({ state: "in_progress", newReady: 1 });
		// 无活跃新版 Pod(已被更新版本替换或非 SHA 镜像)→ inconclusive
		expect(assess([old1, old2])).toMatchObject({ state: "inconclusive", newReady: 0 });
		expect(assess([pod("new-old", "new", "Running", "2026-12-11T10:00:00Z", { deleting: true })])).toMatchObject({
			state: "inconclusive",
		});
		// replicas=0 直接 complete
		expect(assess([], 0)).toMatchObject({ state: "complete" });
	});
});

describe("卡片说明", () => {
	it("剥离 Markdown 标记、摘要与要点空行分层、按 ⛔→⚠️→💡 排序且最多 3 条,不腰斩英文标识,待确认不列风险", () => {
		const state = sampleState({
			analysis: {
				summary: "仅在 `chat.deployment.yaml` 补齐 **ASR 三项限值**，详见 [工单 624](https://example.com/624)",
				reasons: {},
				checks: [
					{ level: "ok", text: "可以合并" },
					{
						level: "warn",
						text: "点 job 前核对最新流水线清单已包含三项生产配置环境变量 SPRITE_CHAT_ASR_TIMEOUT_AND_LIMITS_CHECK_EXTRA",
					},
					{ level: "block", text: "合入过 `test` 分支" },
					{ level: "warn", text: `先执行 70 号 SQL\n${"很长的说明".repeat(20)}` },
				],
				risks: ["开关打开后才会触发", "需要补回归"],
				postActions: [],
			},
		});
		const approvalText = cardReason(state, "approval");
		expect(approvalText).not.toContain("`");
		expect(approvalText).not.toContain("**");
		expect(approvalText).not.toContain("https://");
		const [summary, body] = approvalText.split("\n\n");
		expect(summary).toBe("仅在 chat.deployment.yaml 补齐 ASR 三项限值，详见 工单 624");
		const lines = (body ?? "").split("\n");
		// ⛔ 排在最前,其次 ⚠️,最多 3 条要点 + 1 行省略提示
		expect(lines).toHaveLength(4);
		expect(lines[0]).toBe("⛔ 合入过 test 分支");
		// 截断时不能把末尾英文变量名腰斩成 SPRITE…
		expect(lines[1]).toMatch(/^⚠️ 点 job 前核对最新流水线清单已包含三项生产配置环境变量…$/);
		expect(lines[2]).toMatch(/^⚠️ 先执行 70 号 SQL 很长的说明.*…$/);
		expect(lines[3]).toBe("…另有 2 条，点卡片看详情");

		const confirmText = cardReason(state, "confirm");
		expect(confirmText).not.toContain("💡");
		expect(confirmText).not.toContain("…另有");

		const cleanOnly = sampleState({
			analysis: {
				summary: "纯文案修改，无前置依赖",
				reasons: {},
				checks: [{ level: "ok", text: "ok" }],
				risks: [],
				postActions: [],
			},
		});
		expect(cardReason(cleanOnly, "confirm")).toBe("纯文案修改，无前置依赖");
	});
});
