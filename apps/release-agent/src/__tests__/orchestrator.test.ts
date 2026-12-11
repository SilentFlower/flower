/**
 * orchestrator.ts 编排测试
 *
 * 用内存版 GitLab、沙箱、通知、spec 仓库和脚本化 agent 跑完整流程:
 * - AC1/AC2/AC5/AC6:分析 → 作者确认 → 审批 → 带 SHA 合并 → 只点已选 job → verify → 观察 → 完成并给工单打标;
 * - AC3:非审批人批准被拒、批准后 HEAD 变化不合并;
 * - AC4:合入过 test 时拦截并通知提单人;
 * - AC8:重启后从 MR 恢复,不重复合并、不重复点 job;
 * - AC11:只读试运行不出现批准选项、勾选被拒;
 * - 最新流水线不包含本次合并时不点 job。
 */

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it } from "vitest";
import type { StageRun } from "../agent/session.js";
import { parseConfig, type ReleaseConfig } from "../config.js";
import { GitlabHttpError, type Job, type MergeRequest, type Pipeline, type ReleaseGitlab } from "../gitlab.js";
import type { RobotMessage } from "../notify.js";
import { Orchestrator, type SpecSource } from "../orchestrator.js";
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
	/** 合并后子流水线要再被查询几次才出现,模拟父流水线先跑 plan */
	childDelayPolls = 0;
	/** 点击后部署校验失败的 verify job */
	verifyFails = new Set<string>();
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
	async listMergeRequests(_project: string, query: { state: string; targetBranch: string; labels?: string }) {
		return [...this.mrs.values()]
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
		const mr = this.mr(iid);
		if (mr.sha !== sha) throw new GitlabHttpError(409, "SHA does not match HEAD of source branch");
		mr.state = "merged";
		mr.mergeCommitSha = `merge-${iid}`;
		this.merges.push({ iid, sha });
		const pipeline = this.addPipeline(mr.mergeCommitSha);
		if (this.childDelayPolls > 0) this.pendingChildren.set(pipeline.id, this.childDelayPolls);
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
		return structuredClone(this.jobs.get(pipelineId) ?? []);
	}
	async playJob(_project: string, jobId: number) {
		for (const jobs of this.jobs.values()) {
			const job = jobs.find((item) => item.id === jobId);
			if (!job) continue;
			job.status = "success";
			const verify = jobs.find((item) => item.name === job.name.replace("deploy-submit-", "deploy-verify-"));
			if (verify) verify.status = this.verifyFails.has(verify.name) ? "failed" : "success";
			this.plays.push(job.name);
			return structuredClone(job);
		}
		throw new Error(`job ${jobId} 不存在`);
	}
	async ensureLabel() {}
	async addIssueLabels(project: string, iid: number, labels: string[]) {
		this.issueLabels.push({ project, iid, labels });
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
		const byName = new Map(run.tools.map((tool: ToolDefinition) => [tool.name, tool]));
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

	const orchestrator = (sandbox: Sandbox = fakeSandbox(), onSend?: (message: RobotMessage) => void) =>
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
});
