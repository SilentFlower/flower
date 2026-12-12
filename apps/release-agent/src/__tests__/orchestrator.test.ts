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

import type { AgentTool } from "@earendil-works/pi-agent-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AckReader, PodDeletion, PodSummary } from "../ack.js";
import type { StageRun } from "../agent/session.js";
import { parseConfig, type ReleaseConfig } from "../config.js";
import type { CardAction, CardApi, CardDelivery } from "../dingtalk-app.js";
import { GitlabHttpError, type Job, type MergeRequest, type Pipeline, type ReleaseGitlab } from "../gitlab.js";
import type { RobotMessage } from "../notify.js";
import {
	cardReason,
	mergeJobOrder,
	Orchestrator,
	type OrchestratorDeps,
	planRolloutRecovery,
	type ReleaseOverview,
	type SpecSource,
} from "../orchestrator.js";
import { type PanelState, readState, renderPanel, replacePanel } from "../panel.js";
import type { Sandbox } from "../sandbox/client.js";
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
	async commitSpec() {
		return "commit";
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

	it("配置了 ack 时各阶段都注册 release_ack_get,查询交给主容器的读取器", async () => {
		const queries: unknown[] = [];
		const agent = scriptedAgent(calls);
		const seen: string[][] = [];
		const ack: AckReader = {
			async get(query: unknown) {
				queries.push(query);
				return '{"kind":"Deployment"}';
			},
			async rolloutSnapshot() {
				throw new Error("本用例不读滚动发布现场");
			},
			async deletePod() {
				throw new Error("本用例不删 Pod");
			},
		};
		const runStage = async (run: StageRun) => {
			seen.push(run.tools.map((tool) => tool.name));
			const tool = run.tools.find((item) => item.name === "release_ack_get");
			await (tool?.execute as unknown as (id: string, params: unknown) => Promise<unknown>)?.("call-ack", {
				namespace: "xhgj-sprite",
				resource: "deployments",
				name: "chat",
			});
			await agent(run);
		};
		await openAndAnalyze(orchestrator(fakeSandbox(), undefined, { ack, runStage }));
		expect(seen[0]).not.toContain("release_ack_get");

		config = parseConfig({ ...baseConfig, ack: { script: "/opt/ack.py", cluster: "c1", namespaces: ["xhgj-sprite"] } });
		seen.length = 0;
		gitlab.mr(1).sha = "sha2";
		gitlab.mr(1).description = "## 发布范围\n\n发布 a 即可";
		const second = orchestrator(fakeSandbox(), undefined, { ack, runStage });
		await second.onMergeRequestEvent(mrPayload(1, AUTHOR, { action: "open" }), "evt-open-2");
		await second.idle();
		expect(seen[0]).toContain("release_ack_get");
		expect(queries).toEqual([{ namespace: "xhgj-sprite", resource: "deployments", name: "chat" }]);
	});

	describe("审批人重新检查", () => {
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

		it("已拦截时审批人勾重新检查:按当前提交重新分析,不再拦截则回到待确认;非审批人被拒绝", async () => {
			const orch = orchestrator(fakeSandbox(), undefined, { runStage: blockFirstAnalysis() });
			await openAndAnalyze(orch);
			expect(state(1)?.status).toBe("blocked");
			expect(gitlab.mr(1).description).toContain("<!-- ra:recheck -->");

			await tickAs(orch, 1, AUTHOR, "recheck", true);
			expect(state(1)?.status).toBe("blocked");
			expect(state(1)?.result).toContain("只有审批人可以重新检查");

			await tickAs(orch, 1, APPROVER, "recheck", true);
			expect(state(1)?.status).toBe("pending_confirm");
			expect(state(1)?.analyzedSha).toBe("sha1");
			expect(gitlab.mr(1).description).not.toContain("<!-- ra:recheck -->");
		});

		it("已驳回时审批人勾重新检查:同一提交的新分析覆盖驳回,回到待确认", async () => {
			const orch = orchestrator();
			await openAndAnalyze(orch);
			await tickAs(orch, 1, APPROVER, "reject", true);
			expect(state(1)?.status).toBe("rejected");

			await tickAs(orch, 1, APPROVER, "recheck", true);
			expect(state(1)?.status).toBe("pending_confirm");
			expect(state(1)?.confirmed).toBeUndefined();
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
			next: "请作者处理后推新提交,会重新分析;审批人也可以在面板勾「重新检查」。",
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
		expect(state(1)?.analysis.checks.find((check) => check.level === "block")?.text).toContain("合入过 test");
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
	});

	describe("滚动发布卡 Pending 自动处理(R18)", () => {
		const NOW = Date.parse("2026-12-11T02:00:00.000Z");
		let snapshots: number;
		let deletions: PodDeletion[];
		let snapshotError: Error | undefined;
		let deleteError: Error | undefined;

		const pod = (name: string, owner: string, tag: string, phase: string, createdAt: string): PodSummary => ({
			name,
			phase,
			ready: phase === "Running" ? "1/1" : "0/1",
			restarts: 0,
			images: [`ai-xhgj-workflow:prod-${tag}-202612110958`],
			createdAt,
			deleting: false,
			owner: `ReplicaSet/${owner}`,
			reasons: phase === "Pending" ? ["PodScheduled:Unschedulable 0/5 nodes are available: Insufficient memory."] : [],
		});
		const ack: AckReader = {
			async get() {
				return "{}";
			},
			async rolloutSnapshot() {
				snapshots++;
				if (snapshotError) throw snapshotError;
				return {
					replicas: 2,
					pods: [
						pod("old-2", "ai-xhgj-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:10:00Z"),
						pod("old-1", "ai-xhgj-workflow-5b6f", "aaaaaaaa", "Running", "2026-12-10T09:00:00Z"),
						// 合并提交 merge-2 的前 8 位就是 merge-2
						pod("new-1", "ai-xhgj-workflow-7c9d", "merge-2", "Pending", "2026-12-11T01:55:00Z"),
					],
				};
			},
			async deletePod(deletion) {
				if (deleteError) throw deleteError;
				deletions.push(deletion);
			},
		};
		const recovery = (job: string) =>
			parseConfig({
				...baseConfig,
				ack: { script: "/opt/ack.py", cluster: "c1", namespaces: ["xhgj-ai"] },
				rolloutRecovery: [{ project: PROJECT, job, namespace: "xhgj-ai", deployment: "ai-xhgj-workflow" }],
			});
		const run = async () => {
			const orch = orchestrator(fakeSandbox(), undefined, { ack, now: () => new Date(NOW) });
			await orch.reconcile();
			await orch.idle();
		};

		beforeEach(() => {
			snapshots = 0;
			deletions = [];
			snapshotError = undefined;
			deleteError = undefined;
			gitlab.verifyDelayPolls = 3;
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

		it("登记的 job 等校验时新 Pod Pending 超时:删最早的旧 Pod,面板常驻记录并通知审批人;之后按记录不再删第二个", async () => {
			config = recovery("deploy-submit-a");
			await run();
			expect(deletions).toEqual([
				{ namespace: "xhgj-ai", deployment: "ai-xhgj-workflow", pod: "old-1", marker: "merge-2", pendingMinutes: 2 },
			]);
			// 第二次轮询读到面板里的删除记录:副本数 2 只允许删 1 个
			expect(snapshots).toBeGreaterThanOrEqual(2);
			expect(state(2)?.rollout).toEqual({
				deployment: "ai-xhgj-workflow",
				deleted: [{ pod: "old-1", pending: "new-1", at: "2026-12-11T02:00:00.000Z" }],
			});
			expect(state(2)?.status).toBe("done");
			expect(gitlab.mr(2).description).toContain("新 Pod new-1 一直 Pending,已自动删除旧 Pod old-1");
			const notice = sent.find((message) => message.title.includes("发布卡住已自动处理"));
			expect(notice?.atUserIds).toEqual(["ding-approver"]);
			expect(notice?.text).toContain("xhgj-ai/ai-xhgj-workflow");
		});

		it("没登记的 job 不读现场、不删 Pod", async () => {
			config = recovery("deploy-submit-b");
			await run();
			expect(snapshots).toBe(0);
			expect(deletions).toEqual([]);
			expect(state(2)?.status).toBe("done");
		});

		it("读取现场失败只记日志,不影响部署校验", async () => {
			config = recovery("deploy-submit-a");
			snapshotError = new Error("Workbench 超时");
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			await run();
			warn.mockRestore();
			expect(deletions).toEqual([]);
			expect(state(2)?.rollout).toBeUndefined();
			expect(state(2)?.status).toBe("done");
		});

		it("删除失败:保留记录不再重试,结果行写明失败,部署校验照常", async () => {
			config = recovery("deploy-submit-a");
			deleteError = new Error("ACK 查询失败:Pod 是新版本,拒绝删除");
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			const descriptions: string[] = [];
			const orch = orchestrator(fakeSandbox(), () => {}, { ack, now: () => new Date(NOW) });
			const update = gitlab.updateMergeRequest.bind(gitlab);
			gitlab.updateMergeRequest = async (project, iid, change) => {
				if (change.description) descriptions.push(change.description);
				await update(project, iid, change);
			};
			await orch.reconcile();
			await orch.idle();
			warn.mockRestore();
			expect(descriptions.some((text) => text.includes("自动删除旧 Pod old-1 失败"))).toBe(true);
			expect(state(2)?.rollout?.deleted).toHaveLength(1);
			expect(sent.some((message) => message.title.includes("发布卡住已自动处理"))).toBe(false);
			expect(state(2)?.status).toBe("done");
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
					type: "待确认",
					amount: "deploy-submit-a",
					mrUrl: "https://gitlab.example.com/g/sprite/-/merge_requests/1",
					status: "",
				},
			});
			// 提示写明谁来点;说明以摘要开头,不再贴 MR 网址(整张卡片点击打开 MR)
			expect(deliveries[0]?.cardParamMap.hint).toContain("请 作者 点「同意」确认上线");
			expect(deliveries[0]?.cardParamMap.reason?.split("\n")[0]).toBe("只改了 a");
			expect(deliveries[0]?.cardParamMap.reason).not.toContain("http");
			expect(deliveries[0]?.cardParamMap.createTime).toMatch(/^提单人 作者 · \d{2}-\d{2} \d{2}:\d{2}$/);
			expect(state(1)?.card).toEqual({ outTrackId: deliveries[0]?.outTrackId, kind: "confirm" });
			expect(sent).toEqual([]);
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
			expect(preMerge).toContain(`!2 分析检查:⚠️ ${ddl.text}`);
			const preDeploy = prompts.find((prompt) => prompt.includes("## 阶段:pre-deploy"));
			expect(preDeploy).toContain(`!2 分析检查:⚠️ ${ddl.text}`);
			expect(preDeploy).toContain("!3 风险:缺列会影响普通聊天");
			expect(preDeploy).toContain("### !2 MR 2");
			expect(preDeploy).toContain("两者都确认不了时调用 release_defer");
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

			// 1. 普通成员:只有 release_reply
			await orch.onNoteEvent(notePayload(1, 8, "/ra 为什么被拦截?"), "u-member");
			await orch.idle();
			expect(seenChatTools.member).toEqual(["release_reply"]);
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

describe("滚动发布卡 Pending 判定", () => {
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
		images: [`ai-xhgj-workflow:prod-${version === "new" ? "31296a03" : "aaaaaaaa"}-2026`],
		createdAt,
		deleting: false,
		owner: `ReplicaSet/ai-xhgj-workflow-${version === "new" ? "7c9d" : "5b6f"}`,
		reasons: [],
		...extra,
	});
	const plan = (pods: PodSummary[], replicas = 2, deleted: Array<{ pod: string; pending: string }> = []) =>
		planRolloutRecovery({
			deployment: "ai-xhgj-workflow",
			replicas,
			pods,
			marker: "31296a03",
			pendingMinutes: 2,
			deleted,
			now: NOW,
		});
	const old1 = pod("old-1", "old", "Running", "2026-12-10T09:00:00Z");
	const old2 = pod("old-2", "old", "Running", "2026-12-10T09:10:00Z");
	const stuck = pod("new-1", "new", "Pending", "2026-12-11T10:02:00Z");

	it("新 Pod Pending 超过分钟数且旧 Pod 在跑:删创建最早的旧 Pod", () => {
		expect(plan([old2, old1, stuck])).toEqual({ pod: "old-1", pending: "new-1" });
	});

	it("Pending 未到分钟数、没有 Pending、没有在跑的旧 Pod:都不处理", () => {
		expect(plan([old1, pod("new-1", "new", "Pending", "2026-12-11T10:04:00Z")])).toBeUndefined();
		expect(plan([old1, pod("new-1", "new", "Running", "2026-12-11T10:00:00Z")])).toBeUndefined();
		expect(plan([pod("old-1", "old", "Failed", "2026-12-10T09:00:00Z"), stuck])).toBeUndefined();
	});

	it("上一次删除时 Pending 的新 Pod 还没 Running:不删第二个", () => {
		const second = pod("new-2", "new", "Pending", "2026-12-11T10:01:00Z");
		expect(plan([old1, old2, stuck, second], 3, [{ pod: "old-0", pending: "new-1" }])).toBeUndefined();
		const running = pod("new-1", "new", "Running", "2026-12-11T10:02:00Z");
		expect(plan([old1, old2, running, second], 3, [{ pod: "old-0", pending: "new-1" }])).toEqual({
			pod: "old-1",
			pending: "new-2",
		});
	});

	it("累计删除不超过副本数减一,单副本从不删", () => {
		const running = pod("new-1", "new", "Running", "2026-12-11T10:02:00Z");
		const second = pod("new-2", "new", "Pending", "2026-12-11T10:01:00Z");
		expect(plan([old1, running, second], 2, [{ pod: "old-0", pending: "new-1" }])).toBeUndefined();
		expect(plan([old1, stuck], 1)).toBeUndefined();
	});

	it("有旧 Pod 正在删除:等它结束再判断", () => {
		expect(
			plan([old1, pod("old-2", "old", "Running", "2026-12-10T09:10:00Z", { deleting: true }), stuck]),
		).toBeUndefined();
	});

	it("同前缀的其它 Deployment(如 xxx-v3)的 Pod 不算", () => {
		const v3Old = pod("v3-old", "old", "Running", "2026-12-10T08:00:00Z", {
			owner: "ReplicaSet/ai-xhgj-workflow-v3-abc12",
		});
		const v3Stuck = pod("v3-new", "new", "Pending", "2026-12-11T10:00:00Z", {
			owner: "ReplicaSet/ai-xhgj-workflow-v3-def34",
		});
		expect(plan([old1, v3Stuck])).toBeUndefined();
		expect(plan([v3Old, old1, stuck])).toEqual({ pod: "old-1", pending: "new-1" });
	});
});

describe("卡片说明", () => {
	it("一句摘要加最多 4 条要点,每条压成一行;多出的只写条数;待确认卡片不列风险", () => {
		const state = sampleState({
			analysis: {
				summary: "只改了 chat 与 web",
				reasons: {},
				checks: [
					{ level: "ok", text: "可以合并" },
					{ level: "warn", text: `先执行 70 号 SQL\n${"很长的说明".repeat(30)}` },
					{ level: "block", text: "合入过 test" },
					{ level: "warn", text: "第三条" },
					{ level: "warn", text: "第四条" },
				],
				risks: ["开关打开后才会触发", "需要补回归"],
				postActions: [],
			},
		});
		const approval = cardReason(state, "approval").split("\n");
		expect(approval[0]).toBe("只改了 chat 与 web");
		expect(approval[1]).toMatch(/^⚠️ 先执行 70 号 SQL 很长的说明.*…$/);
		expect(approval[2]).toBe("⛔ 合入过 test");
		expect(approval).toHaveLength(6);
		expect(approval[5]).toBe("…另有 2 条,点卡片在 MR 面板查看");
		expect(cardReason(state, "confirm")).not.toContain("💡");
	});
});
