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
 * - 最新流水线不包含本次合并时不点 job。
 */

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StageRun } from "../agent/session.js";
import { parseConfig, type ReleaseConfig } from "../config.js";
import type { CardAction, CardApi, CardDelivery } from "../dingtalk-app.js";
import { GitlabHttpError, type Job, type MergeRequest, type Pipeline, type ReleaseGitlab } from "../gitlab.js";
import type { RobotMessage } from "../notify.js";
import { mergeJobOrder, Orchestrator, type OrchestratorDeps, type SpecSource } from "../orchestrator.js";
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
		const ack = {
			async get(query: unknown) {
				queries.push(query);
				return '{"kind":"Deployment"}';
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
				cardParamMap: { amount: "deploy-submit-a", status: "" },
			});
			expect(deliveries[0]?.cardParamMap.type).toContain("待确认");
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
				params: { status: "agree", type: "已确认,等待审批" },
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
				params: { status: "agree", type: "已确认,等待审批" },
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
			expect(updates[0]?.params.type).toContain("已作废");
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
				params: { status: "agree", type: "已批准,开始上线" },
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
				params: { status: "agree", type: "已批准,开始上线" },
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
