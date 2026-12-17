/**
 * transition.ts 单元测试
 *
 * 覆盖 AC2/AC3/AC11 的判定:作者或白名单成员确认、审批人批准/驳回、非授权勾选复位、确认后改 job、
 * 批准前 HEAD 变化、推新提交重新分析、审批人重新检查、只读试运行拒绝勾选、状态标记被改动时恢复。
 */

import { describe, expect, it } from "vitest";
import { type PanelState, renderPanel } from "../panel.js";
import { type DecideContext, decide, type PanelEvent } from "../transition.js";
import { sampleState, tick } from "./fixtures.js";

const KEY = "test-key";
const AUTHOR = 2;
const APPROVER = 4;
const OTHER = 9;
// 审批人同时在白名单里,与生产配置一致
const context: DecideContext = { approvers: [APPROVER], confirmers: [APPROVER], executeEnabled: true };

function render(state: PanelState): string {
	return renderPanel(state, { authorName: "作者", executeEnabled: true }, KEY);
}

function event(overrides: Partial<PanelEvent>): PanelEvent {
	return {
		uuid: "uuid-1",
		actorId: AUTHOR,
		authorId: AUTHOR,
		newCommits: false,
		changedDescription: undefined,
		stateIntact: true,
		headSha: "sha1",
		now: "2026-12-11T02:00:00.000Z",
		...overrides,
	};
}

describe("作者确认", () => {
	it("作者勾选确认后进入待审批并通知审批人", () => {
		const state = sampleState();
		const decision = decide(state, event({ changedDescription: tick(render(state), "confirm", true) }), context);
		expect(decision.kind).toBe("update");
		if (decision.kind !== "update") return;
		expect(decision.state.status).toBe("pending_approval");
		expect(decision.state.confirmed).toEqual({ userId: AUTHOR, at: "2026-12-11T02:00:00.000Z", sha: "sha1" });
		expect(decision.notify).toBe("approval");
	});

	it("既不是作者也不在白名单的人勾选确认被拒绝,状态不变", () => {
		const state = sampleState();
		const decision = decide(
			state,
			event({ actorId: OTHER, changedDescription: tick(render(state), "confirm", true) }),
			context,
		);
		expect(decision.kind).toBe("update");
		if (decision.kind !== "update") return;
		expect(decision.state.status).toBe("pending_confirm");
		expect(decision.state.result).toContain("只有 MR 作者或白名单成员可以确认上线");
		expect(decision.notify).toBeUndefined();
	});

	it("白名单成员可以替作者确认;同时是审批人时不再在群里 @ 自己", () => {
		const state = sampleState();
		const decision = decide(
			state,
			event({ actorId: APPROVER, changedDescription: tick(render(state), "confirm", true) }),
			context,
		);
		expect(decision.kind).toBe("update");
		if (decision.kind !== "update") return;
		expect(decision.state.status).toBe("pending_approval");
		expect(decision.state.confirmed?.userId).toBe(APPROVER);
		expect(decision.state.result).toContain("白名单成员已确认");
		expect(decision.notify).toBeUndefined();
	});

	it("已拦截的单子不能确认", () => {
		const state = sampleState({ status: "blocked" });
		const decision = decide(state, event({ changedDescription: tick(render(state), "confirm", true) }), context);
		expect(decision.kind === "update" && decision.state.result).toContain("上线前检查未通过");
	});

	it("作者确认后又改 job,回到待确认", () => {
		const state = sampleState({ status: "pending_approval", confirmed: { userId: AUTHOR, at: "x", sha: "sha1" } });
		const decision = decide(
			state,
			event({ changedDescription: tick(render(state), "job:deploy-submit-b", true) }),
			context,
		);
		expect(decision.kind).toBe("update");
		if (decision.kind !== "update") return;
		expect(decision.state.status).toBe("pending_confirm");
		expect(decision.state.confirmed).toBeUndefined();
		expect(decision.state.jobs.selected).toEqual(["deploy-submit-a", "deploy-submit-b"]);
	});

	it("审批人不在白名单时不能替作者确认", () => {
		const state = sampleState();
		const decision = decide(
			state,
			event({ actorId: APPROVER, changedDescription: tick(render(state), "confirm", true) }),
			{ ...context, confirmers: [] },
		);
		expect(decision.kind === "update" && decision.state.status).toBe("pending_confirm");
		expect(decision.kind === "update" && decision.state.result).toContain("只有 MR 作者或白名单成员可以确认上线");
	});

	it("既不是作者也不在白名单的人改 job 被拒绝", () => {
		const state = sampleState();
		const decision = decide(
			state,
			event({ actorId: OTHER, changedDescription: tick(render(state), "job:deploy-submit-b", true) }),
			context,
		);
		expect(decision.kind === "update" && decision.state.jobs.selected).toEqual(["deploy-submit-a"]);
		expect(decision.kind === "update" && decision.state.result).toContain("只有 MR 作者或白名单成员可以调整 job");
	});

	it("白名单成员可以调整 job", () => {
		const state = sampleState();
		const decision = decide(
			state,
			event({ actorId: APPROVER, changedDescription: tick(render(state), "job:deploy-submit-b", true) }),
			context,
		);
		expect(decision.kind === "update" && decision.state.jobs.selected).toEqual(["deploy-submit-a", "deploy-submit-b"]);
		expect(decision.kind === "update" && decision.state.result).toContain("白名单成员调整了 job");
	});
});

describe("审批", () => {
	const confirmed = () =>
		sampleState({ status: "pending_approval", confirmed: { userId: AUTHOR, at: "x", sha: "sha1" } });

	it("审批人批准后排队上线并记录 SHA 与事件", () => {
		const state = confirmed();
		const decision = decide(
			state,
			event({ actorId: APPROVER, uuid: "evt-9", changedDescription: tick(render(state), "approve", true) }),
			context,
		);
		expect(decision.kind).toBe("update");
		if (decision.kind !== "update") return;
		expect(decision.state.status).toBe("queued");
		expect(decision.state.approved).toMatchObject({ userId: APPROVER, sha: "sha1", eventUuid: "evt-9" });
		expect(decision.enqueueRelease).toBe(true);
	});

	it("审批人在待确认时直接批准:同时记下确认和批准并排队上线", () => {
		const state = sampleState();
		const decision = decide(
			state,
			event({ actorId: APPROVER, uuid: "evt-direct", changedDescription: tick(render(state), "approve", true) }),
			context,
		);
		expect(decision.kind).toBe("update");
		if (decision.kind !== "update") return;
		expect(decision.state.status).toBe("queued");
		expect(decision.state.confirmed).toMatchObject({ userId: APPROVER, sha: "sha1" });
		expect(decision.state.approved).toMatchObject({ userId: APPROVER, sha: "sha1", eventUuid: "evt-direct" });
		expect(decision.state.result).toContain("审批人直接批准");
		expect(decision.enqueueRelease).toBe(true);
	});

	it("作者在待确认时勾批准被拒绝", () => {
		const state = sampleState();
		const decision = decide(state, event({ changedDescription: tick(render(state), "approve", true) }), context);
		expect(decision.kind === "update" && decision.state.status).toBe("pending_confirm");
		expect(decision.kind === "update" && decision.state.result).toContain("只有审批人可以批准");
	});

	it("分析后有新提交时不能直接批准", () => {
		const state = sampleState();
		const decision = decide(
			state,
			event({ actorId: APPROVER, headSha: "sha2", changedDescription: tick(render(state), "approve", true) }),
			context,
		);
		expect(decision.kind === "update" && decision.state.status).toBe("pending_confirm");
		expect(decision.kind === "update" && decision.state.result).toContain("等重新分析完成后再批准");
	});

	it("非审批人批准被拒绝", () => {
		const state = confirmed();
		const decision = decide(state, event({ changedDescription: tick(render(state), "approve", true) }), context);
		expect(decision.kind === "update" && decision.state.status).toBe("pending_approval");
		expect(decision.kind === "update" && decision.enqueueRelease).toBeFalsy();
	});

	it("确认后 HEAD 变化时不批准,退回待确认", () => {
		const state = confirmed();
		const decision = decide(
			state,
			event({ actorId: APPROVER, headSha: "sha2", changedDescription: tick(render(state), "approve", true) }),
			context,
		);
		expect(decision.kind === "update" && decision.state.status).toBe("pending_confirm");
		expect(decision.kind === "update" && decision.enqueueRelease).toBeFalsy();
	});

	it("审批人驳回后通知提单人", () => {
		const state = confirmed();
		const decision = decide(
			state,
			event({ actorId: APPROVER, changedDescription: tick(render(state), "reject", true) }),
			context,
		);
		expect(decision.kind === "update" && decision.state.status).toBe("rejected");
		expect(decision.kind === "update" && decision.notify).toBe("rejected");
	});

	it("非审批人驳回被拒绝", () => {
		const state = confirmed();
		const decision = decide(state, event({ changedDescription: tick(render(state), "reject", true) }), context);
		expect(decision.kind === "update" && decision.state.status).toBe("pending_approval");
	});

	it("一次勾选多项操作整体拒绝", () => {
		const state = confirmed();
		const description = tick(tick(render(state), "approve", true), "reject", true);
		const decision = decide(state, event({ actorId: APPROVER, changedDescription: description }), context);
		expect(decision.kind === "update" && decision.state.result).toContain("一次只能勾选一项操作");
	});

	it("已开始合并后不能撤回批准", () => {
		const state = sampleState({
			status: "deploying",
			confirmed: { userId: AUTHOR, at: "x", sha: "sha1" },
			approved: { userId: APPROVER, at: "x", sha: "sha1", eventUuid: "e" },
			mergeCommitSha: "m1",
		});
		const decision = decide(
			state,
			event({ actorId: APPROVER, changedDescription: tick(render(state), "approve", false) }),
			context,
		);
		expect(decision.kind === "update" && decision.state.status).toBe("deploying");
	});
});

describe("重新检查", () => {
	const approvals = {
		confirmed: { userId: AUTHOR, at: "x", sha: "sha1" },
		approved: { userId: APPROVER, at: "x", sha: "sha1", eventUuid: "e" },
	};

	it("已拦截、已驳回时面板上有「重新检查」且文案区分角色,其它状态和已合并时没有", () => {
		const blockedPanel = render(sampleState({ status: "blocked" }));
		const rejectedPanel = render(sampleState({ status: "rejected" }));
		expect(blockedPanel).toContain("<!-- ra:recheck -->");
		expect(blockedPanel).toContain("MR 作者、白名单成员或审批人");
		expect(rejectedPanel).toContain("<!-- ra:recheck -->");
		expect(rejectedPanel).toContain("(审批人,按当前提交重新分析)");
		expect(render(sampleState({ status: "deferred" }))).not.toContain("<!-- ra:recheck -->");
		expect(render(sampleState({ status: "pending_confirm" }))).not.toContain("<!-- ra:recheck -->");
		expect(render(sampleState({ status: "blocked", mergeCommitSha: "m1" }))).not.toContain("<!-- ra:recheck -->");
	});

	it.each(["blocked", "rejected"] as const)("审批人在 %s 时勾重新检查:按当前提交重新分析", (status) => {
		const state = sampleState({ status });
		const decision = decide(
			state,
			event({ actorId: APPROVER, changedDescription: tick(render(state), "recheck", true) }),
			context,
		);
		expect(decision).toEqual({
			kind: "analyze",
			result: "🔁 12-11 10:00 · 审批人要求重新检查,正在按当前提交重新分析",
			recheck: true,
		});
	});

	it("已拦截时作者和白名单成员勾重新检查:强制按当前提交重新分析且不带覆写驳回标记", () => {
		const state = sampleState({ status: "blocked" });
		const byAuthor = decide(state, event({ changedDescription: tick(render(state), "recheck", true) }), context);
		expect(byAuthor).toEqual({
			kind: "analyze",
			result: "🔁 12-11 10:00 · 作者要求重新检查,正在按当前提交重新分析",
			force: true,
		});

		const byConfirmer = decide(
			state,
			event({ actorId: OTHER, changedDescription: tick(render(state), "recheck", true) }),
			{ ...context, confirmers: [APPROVER, OTHER] },
		);
		expect(byConfirmer).toEqual({
			kind: "analyze",
			result: "🔁 12-11 10:00 · 白名单成员要求重新检查,正在按当前提交重新分析",
			force: true,
		});
	});

	it("已拦截时无关成员勾重新检查被拒绝,已驳回时非审批人(含作者和白名单)勾重新检查被拒绝", () => {
		const blocked = sampleState({ status: "blocked" });
		const outsider = decide(
			blocked,
			event({ actorId: OTHER, changedDescription: tick(render(blocked), "recheck", true) }),
			context,
		);
		expect(outsider.kind === "update" && outsider.state.status).toBe("blocked");
		expect(outsider.kind === "update" && outsider.state.result).toContain("只有 MR 作者、白名单成员或审批人可以重新检查");

		const rejected = sampleState({ status: "rejected" });
		const byAuthor = decide(rejected, event({ changedDescription: tick(render(rejected), "recheck", true) }), context);
		expect(byAuthor.kind === "update" && byAuthor.state.status).toBe("rejected");
		expect(byAuthor.kind === "update" && byAuthor.state.result).toContain("已驳回状态只有审批人可以重新检查");

		const byConfirmer = decide(
			rejected,
			event({ actorId: OTHER, changedDescription: tick(render(rejected), "recheck", true) }),
			{ ...context, confirmers: [APPROVER, OTHER] },
		);
		expect(byConfirmer.kind === "update" && byConfirmer.state.status).toBe("rejected");
		expect(byConfirmer.kind === "update" && byConfirmer.state.result).toContain("已驳回状态只有审批人可以重新检查");
	});

	it("排队中的单子伪造「重新检查」勾选被拒绝", () => {
		const state = sampleState({ status: "queued", ...approvals });
		// 用已拦截时的面板伪造勾选:除重新检查外其余勾选与当前状态一致
		const forged = tick(render(sampleState({ status: "blocked", ...approvals })), "recheck", true);
		const decision = decide(state, event({ actorId: APPROVER, changedDescription: forged }), context);
		expect(decision.kind === "update" && decision.state.status).toBe("queued");
		expect(decision.kind === "update" && decision.state.result).toContain("当前状态不能重新检查");
	});
});

describe("其它事件", () => {
	it("没有状态时需要分析", () => {
		expect(decide(undefined, event({}), context).kind).toBe("analyze");
	});

	it("合并前推新提交需要重新分析,提示为正在重新分析", () => {
		const state = sampleState({ status: "queued", approved: { userId: APPROVER, at: "x", sha: "sha1", eventUuid: "e" } });
		const decision = decide(state, event({ newCommits: true }), context);
		expect(decision.kind).toBe("analyze");
		if (decision.kind === "analyze") {
			expect(decision.result).toContain("检测到新提交,正在重新分析");
			expect(decision.result).not.toContain("已重新分析");
		}
	});

	it("只读试运行期间勾选被拒绝", () => {
		const state = sampleState();
		const decision = decide(state, event({ changedDescription: tick(render(state), "confirm", true) }), {
			...context,
			executeEnabled: false,
		});
		expect(decision.kind === "update" && decision.state.result).toContain("只读试运行");
		expect(decision.kind === "update" && decision.state.status).toBe("pending_confirm");
	});

	it("只改了作者内容时忽略", () => {
		const state = sampleState();
		expect(decide(state, event({ changedDescription: `${render(state)}\n\n补充说明` }), context).kind).toBe("ignore");
	});

	it("状态标记被改动时按当前状态恢复", () => {
		const state = sampleState();
		const decision = decide(state, event({ changedDescription: render(state), stateIntact: false }), context);
		expect(decision.kind === "update" && decision.state.result).toContain("状态标记被改动");
	});

	it("面板被删除时恢复", () => {
		const decision = decide(sampleState(), event({ changedDescription: "作者重写了描述" }), context);
		expect(decision.kind === "update" && decision.state.result).toContain("面板被删除");
	});
});

describe("job 发布顺序保留与调整", () => {
	const swapLines = (description: string, firstKey: string, secondKey: string): string => {
		const lines = description.split("\n");
		const first = lines.findIndex((line) => line.includes(`<!-- ra:${firstKey} -->`));
		const second = lines.findIndex((line) => line.includes(`<!-- ra:${secondKey} -->`));
		if (first === -1 || second === -1) throw new Error("未找到待调换的勾选行");
		[lines[first], lines[second]] = [lines[second] as string, lines[first] as string];
		return lines.join("\n");
	};

	it("作者增减 job 勾选时保留原执行顺序,不会洗回字典序", () => {
		const state = sampleState({
			jobs: {
				all: ["deploy-submit-admin", "deploy-submit-gateway", "deploy-submit-web"],
				selected: ["deploy-submit-gateway", "deploy-submit-admin"],
			},
		});
		const decision = decide(
			state,
			event({ changedDescription: tick(render(state), "job:deploy-submit-web", true) }),
			context,
		);
		expect(decision.kind).toBe("update");
		if (decision.kind !== "update") return;
		expect(decision.state.jobs.selected).toEqual(["deploy-submit-gateway", "deploy-submit-admin", "deploy-submit-web"]);
	});

	it("作者调整面板行序时更新发布顺序;待审批时调序会退回待确认", () => {
		const pending = sampleState({
			jobs: {
				all: ["deploy-submit-admin", "deploy-submit-gateway", "deploy-submit-web"],
				selected: ["deploy-submit-admin", "deploy-submit-gateway", "deploy-submit-web"],
			},
		});
		const reordered = swapLines(render(pending), "job:deploy-submit-admin", "job:deploy-submit-gateway");
		const d1 = decide(pending, event({ changedDescription: reordered }), context);
		expect(d1.kind).toBe("update");
		if (d1.kind !== "update") return;
		expect(d1.state.jobs.selected).toEqual(["deploy-submit-gateway", "deploy-submit-admin", "deploy-submit-web"]);
		expect(d1.state.result).toContain("调整了 job 顺序");

		const approval = sampleState({
			status: "pending_approval",
			confirmed: { userId: AUTHOR, at: "x", sha: "sha1" },
			jobs: pending.jobs,
		});
		const d2 = decide(
			approval,
			event({ changedDescription: swapLines(render(approval), "job:deploy-submit-admin", "job:deploy-submit-gateway") }),
			context,
		);
		expect(d2.kind).toBe("update");
		if (d2.kind !== "update") return;
		expect(d2.state.status).toBe("pending_confirm");
		expect(d2.state.confirmed).toBeUndefined();
		expect(d2.state.jobs.selected).toEqual(["deploy-submit-gateway", "deploy-submit-admin", "deploy-submit-web"]);
		expect(d2.state.result).toContain("调整了 job 顺序,请重新确认");
	});

	it("非授权成员或锁定状态调换 job 行序会被拒绝", () => {
		const pending = sampleState({
			jobs: {
				all: ["deploy-submit-a", "deploy-submit-b"],
				selected: ["deploy-submit-b", "deploy-submit-a"],
			},
		});
		const swapped = swapLines(render(pending), "job:deploy-submit-b", "job:deploy-submit-a");
		const d1 = decide(pending, event({ actorId: OTHER, changedDescription: swapped }), context);
		expect(d1.kind === "update" && d1.state.jobs.selected).toEqual(["deploy-submit-b", "deploy-submit-a"]);
		expect(d1.kind === "update" && d1.state.result).toContain("只有 MR 作者或白名单成员可以调整 job");

		const queued = sampleState({
			status: "queued",
			confirmed: { userId: AUTHOR, at: "x", sha: "sha1" },
			approved: { userId: APPROVER, at: "x", sha: "sha1", eventUuid: "u1" },
			jobs: pending.jobs,
		});
		const d2 = decide(
			queued,
			event({ changedDescription: swapLines(render(queued), "job:deploy-submit-b", "job:deploy-submit-a") }),
			context,
		);
		expect(d2.kind === "update" && d2.state.jobs.selected).toEqual(["deploy-submit-b", "deploy-submit-a"]);
		expect(d2.kind === "update" && d2.state.result).toContain("当前状态下 job 选择已锁定");
	});

	it("兼容旧版字典序面板:仅勾批准不误报调序,补勾 job 时仍保留原 selected 顺序", () => {
		const state = sampleState({
			status: "pending_approval",
			confirmed: { userId: AUTHOR, at: "x", sha: "sha1" },
			jobs: {
				all: ["deploy-submit-a", "deploy-submit-b", "deploy-submit-c"],
				selected: ["deploy-submit-b", "deploy-submit-a"],
			},
		});
		// 模拟旧版面板:无 ra:jobs:ordered 标记,且勾选行按 jobs.all 字典序排列
		const legacyPanel = swapLines(
			render(state).replace(" <!-- ra:jobs:ordered -->", ""),
			"job:deploy-submit-b",
			"job:deploy-submit-a",
		);
		const approveOnly = decide(
			state,
			event({ actorId: APPROVER, changedDescription: tick(legacyPanel, "approve", true) }),
			{ ...context, confirmers: [] },
		);
		expect(approveOnly.kind).toBe("update");
		if (approveOnly.kind !== "update") return;
		expect(approveOnly.state.status).toBe("queued");
		expect(approveOnly.state.jobs.selected).toEqual(["deploy-submit-b", "deploy-submit-a"]);

		const addJob = decide(state, event({ changedDescription: tick(legacyPanel, "job:deploy-submit-c", true) }), context);
		expect(addJob.kind).toBe("update");
		if (addJob.kind !== "update") return;
		expect(addJob.state.jobs.selected).toEqual(["deploy-submit-b", "deploy-submit-a", "deploy-submit-c"]);
	});

	it("作者、白名单或审批人可在批准前取消勾选前置依赖,待审批下移除退回待确认;无关成员、锁定状态与手写伪造行均不生效", () => {
		const dep1 = { project: "g/sprite", iid: 1657, until: "deployed" as const, reason: "前端先上" };
		const dep2 = { project: "g/sprite", iid: 1658, until: "done" as const, reason: "观察完成" };
		const pending = sampleState({ dependsOn: [dep1, dep2] });

		// 作者在待确认下取消勾选第一条前置依赖
		const d1 = decide(
			pending,
			event({ actorId: AUTHOR, changedDescription: tick(render(pending), "dep:g/sprite#1657", false) }),
			context,
		);
		expect(d1.kind).toBe("update");
		if (d1.kind !== "update") return;
		expect(d1.state.dependsOn).toEqual([dep2]);
		expect(d1.state.result).toContain("作者移除了前置依赖");

		// 审批人(即使不在 confirmers 中)在待审批下移除前置依赖会清空确认并退回待确认
		const approval = sampleState({
			status: "pending_approval",
			confirmed: { userId: AUTHOR, at: "x", sha: "sha1" },
			notified: ["confirm", "approval"],
			dependsOn: [dep1],
		});
		const d2 = decide(
			approval,
			event({ actorId: APPROVER, changedDescription: tick(render(approval), "dep:g/sprite#1657", false) }),
			{ ...context, confirmers: [] },
		);
		expect(d2.kind).toBe("update");
		if (d2.kind !== "update") return;
		expect(d2.state.status).toBe("pending_confirm");
		expect(d2.state.confirmed).toBeUndefined();
		expect(d2.state.dependsOn).toBeUndefined();
		expect(d2.state.notified).not.toContain("approval");
		expect(d2.state.result).toContain("审批人移除了前置依赖,请重新确认");

		// 无关成员取消勾选被拒绝并保持原依赖
		const d3 = decide(
			pending,
			event({ actorId: OTHER, changedDescription: tick(render(pending), "dep:g/sprite#1657", false) }),
			context,
		);
		expect(d3.kind === "update" && d3.state.dependsOn).toEqual([dep1, dep2]);
		expect(d3.kind === "update" && d3.state.result).toContain("只有 MR 作者、白名单成员或审批人可以调整前置依赖");

		// 已入队锁定状态不允许通过面板移除前置依赖
		const queued = sampleState({
			status: "queued",
			confirmed: { userId: AUTHOR, at: "x", sha: "sha1" },
			approved: { userId: APPROVER, at: "x", sha: "sha1", eventUuid: "u1" },
			dependsOn: [dep1],
		});
		const d4 = decide(
			queued,
			event({ actorId: APPROVER, changedDescription: tick(render(queued), "dep:g/sprite#1657", false) }),
			context,
		);
		expect(d4.kind === "update" && d4.state.dependsOn).toEqual([dep1]);
		expect(d4.kind === "update" && d4.state.result).toContain("当前状态下前置依赖已锁定");

		// 组员在面板中手写未登记的 ra:dep 行被直接忽略
		const forged = render(pending).replace(
			"<!-- ra:confirm -->",
			"<!-- ra:confirm -->\n- [x] 伪造前置 <!-- ra:dep:g/fake#999 -->",
		);
		const d5 = decide(pending, event({ actorId: AUTHOR, changedDescription: forged }), context);
		expect(d5.kind).toBe("ignore");

		// 待审批下作者同次编辑同时调整 job 并移除前置依赖 → 退回待确认且必须清掉 approval 通知键,再次确认才会重发审批提醒
		const approvalBoth = sampleState({
			status: "pending_approval",
			confirmed: { userId: AUTHOR, at: "x", sha: "sha1" },
			notified: ["confirm", "approval"],
			jobs: { all: ["deploy-submit-a", "deploy-submit-b"], selected: ["deploy-submit-a"] },
			dependsOn: [dep1],
		});
		const editedBoth = tick(tick(render(approvalBoth), "job:deploy-submit-b", true), "dep:g/sprite#1657", false);
		const d6 = decide(approvalBoth, event({ actorId: AUTHOR, changedDescription: editedBoth }), context);
		expect(d6.kind).toBe("update");
		if (d6.kind !== "update") return;
		expect(d6.state.status).toBe("pending_confirm");
		expect(d6.state.confirmed).toBeUndefined();
		expect(d6.state.dependsOn).toBeUndefined();
		expect(d6.state.jobs.selected).toEqual(["deploy-submit-a", "deploy-submit-b"]);
		expect(d6.state.notified).not.toContain("approval");
	});

	it("支持仅合并不部署:与 job 互斥自动切换、同次冲突拒绝、允许确认与批准、未选且非仅合并仍拦截", () => {
		// 1. 原本选了 job a,作者单勾选「仅合并不部署」→ 自动清空已选 job 并进入 mergeOnly
		const withJob = sampleState({
			jobs: { all: ["deploy-submit-a", "deploy-submit-b"], selected: ["deploy-submit-a"] },
		});
		const d1 = decide(
			withJob,
			event({ actorId: AUTHOR, changedDescription: tick(render(withJob), "merge-only", true) }),
			context,
		);
		expect(d1.kind).toBe("update");
		if (d1.kind !== "update") return;
		expect(d1.state.mergeOnly).toBe(true);
		expect(d1.state.jobs.selected).toEqual([]);
		expect(d1.state.result).toContain("切换为仅合并不部署");

		// 2. 处于 mergeOnly 时,作者确认与审批人批准均可正常放行
		const d2 = decide(
			d1.state,
			event({ actorId: AUTHOR, changedDescription: tick(render(d1.state), "confirm", true) }),
			context,
		);
		expect(d2.kind).toBe("update");
		if (d2.kind !== "update") return;
		expect(d2.state.status).toBe("pending_approval");
		expect(d2.state.mergeOnly).toBe(true);
		expect(d2.notify).toBe("approval");

		const d3 = decide(
			d2.state,
			event({ actorId: APPROVER, changedDescription: tick(render(d2.state), "approve", true) }),
			context,
		);
		expect(d3.kind).toBe("update");
		if (d3.kind !== "update") return;
		expect(d3.state.status).toBe("queued");
		expect(d3.enqueueRelease).toBe(true);
		expect(d3.state.mergeOnly).toBe(true);

		// 审批人也可在待确认状态直接批准仅合并不部署单
		const dDirect = decide(
			d1.state,
			event({ actorId: APPROVER, changedDescription: tick(render(d1.state), "approve", true) }),
			context,
		);
		expect(dDirect.kind === "update" && dDirect.state.status).toBe("queued");
		expect(dDirect.kind === "update" && dDirect.enqueueRelease).toBe(true);

		// 3. 处于 mergeOnly 时,作者直接勾选具体 job(不必手动取消 mergeOnly)→ 自动退出 mergeOnly 并选中该 job
		const d4 = decide(
			d1.state,
			event({ actorId: AUTHOR, changedDescription: tick(render(d1.state), "job:deploy-submit-b", true) }),
			context,
		);
		expect(d4.kind).toBe("update");
		if (d4.kind !== "update") return;
		expect(d4.state.mergeOnly).toBeUndefined();
		expect(d4.state.jobs.selected).toEqual(["deploy-submit-b"]);

		// 4. 待审批下切换为仅合并不部署 → 退回待确认并清掉 approval 通知键
		const approval = sampleState({
			status: "pending_approval",
			confirmed: { userId: AUTHOR, at: "x", sha: "sha1" },
			notified: ["confirm", "approval"],
			jobs: { all: ["deploy-submit-a", "deploy-submit-b"], selected: ["deploy-submit-a"] },
		});
		const d5 = decide(
			approval,
			event({ actorId: AUTHOR, changedDescription: tick(render(approval), "merge-only", true) }),
			context,
		);
		expect(d5.kind).toBe("update");
		if (d5.kind !== "update") return;
		expect(d5.state.status).toBe("pending_confirm");
		expect(d5.state.confirmed).toBeUndefined();
		expect(d5.state.mergeOnly).toBe(true);
		expect(d5.state.jobs.selected).toEqual([]);
		expect(d5.state.notified).not.toContain("approval");

		// 5. 同次编辑同时勾选「仅合并不部署」并新增具体 job → 拒绝并保持原状态
		const empty = sampleState({ jobs: { all: ["deploy-submit-a", "deploy-submit-b"], selected: [] } });
		const conflict = tick(tick(render(empty), "merge-only", true), "job:deploy-submit-a", true);
		const d6 = decide(empty, event({ actorId: AUTHOR, changedDescription: conflict }), context);
		expect(d6.kind === "update" && d6.state.result).toContain("不能同时选择发布 job 和「仅合并不部署」");
		expect(d6.kind === "update" && d6.state.mergeOnly).toBeUndefined();
		expect(d6.kind === "update" && d6.state.jobs.selected).toEqual([]);

		// 6. 取消「仅合并不部署」后未选任何 job 再点确认 → 仍拦截
		const d7 = decide(
			d1.state,
			event({ actorId: AUTHOR, changedDescription: tick(render(d1.state), "merge-only", false) }),
			context,
		);
		expect(d7.kind).toBe("update");
		if (d7.kind !== "update") return;
		expect(d7.state.mergeOnly).toBeUndefined();
		const d8 = decide(
			d7.state,
			event({ actorId: AUTHOR, changedDescription: tick(render(d7.state), "confirm", true) }),
			context,
		);
		expect(d8.kind === "update" && d8.state.status).toBe("pending_confirm");
		expect(d8.kind === "update" && d8.state.result).toContain("至少选择一个 job");

		// 7. 无关成员勾选「仅合并不部署」被拒绝
		const d9 = decide(
			empty,
			event({ actorId: OTHER, changedDescription: tick(render(empty), "merge-only", true) }),
			context,
		);
		expect(d9.kind === "update" && d9.state.mergeOnly).toBeUndefined();
		expect(d9.kind === "update" && d9.state.result).toContain("只有 MR 作者或白名单成员可以调整 job");
	});

	it("已合并失败单:重试上线允许作者/白名单/审批人触发并禁止同时改选 job,标记已人工处理仅审批人可用", () => {
		const failed = sampleState({
			status: "failed",
			confirmed: { userId: AUTHOR, at: "x", sha: "sha1" },
			approved: { userId: APPROVER, at: "x", sha: "sha1", eventUuid: "u1" },
			mergeCommitSha: "merge-1",
		});

		// 作者、白名单成员、审批人均可勾选「重试上线」
		expect(
			decide(failed, event({ actorId: AUTHOR, changedDescription: tick(render(failed), "retry-deploy", true) }), context),
		).toEqual({ kind: "retryDeploy", actorLabel: "作者" });
		expect(
			decide(failed, event({ actorId: OTHER, changedDescription: tick(render(failed), "retry-deploy", true) }), {
				...context,
				confirmers: [APPROVER, OTHER],
			}),
		).toEqual({ kind: "retryDeploy", actorLabel: "白名单成员" });
		expect(
			decide(
				failed,
				event({ actorId: APPROVER, changedDescription: tick(render(failed), "retry-deploy", true) }),
				context,
			),
		).toEqual({ kind: "retryDeploy", actorLabel: "审批人" });

		// 无关成员勾选「重试上线」被拒绝
		const outsiderRetry = decide(
			failed,
			event({ actorId: OTHER, changedDescription: tick(render(failed), "retry-deploy", true) }),
			context,
		);
		expect(outsiderRetry.kind === "update" && outsiderRetry.state.status).toBe("failed");
		expect(outsiderRetry.kind === "update" && outsiderRetry.state.result).toContain(
			"只有 MR 作者、白名单成员或审批人可以重试上线",
		);

		// 重试上线时严禁同次改选 job
		const editAndRetry = tick(tick(render(failed), "job:deploy-submit-b", true), "retry-deploy", true);
		const rejectedEdit = decide(failed, event({ actorId: AUTHOR, changedDescription: editAndRetry }), context);
		expect(rejectedEdit.kind === "update" && rejectedEdit.state.jobs.selected).toEqual(["deploy-submit-a"]);
		expect(rejectedEdit.kind === "update" && rejectedEdit.state.result).toContain("当前状态下 job 选择已锁定");

		// 标记已人工处理仅审批人可用;作者、白名单、无关成员一律拒绝
		expect(
			decide(
				failed,
				event({ actorId: APPROVER, changedDescription: tick(render(failed), "resolve-failed", true) }),
				context,
			),
		).toEqual({ kind: "resolveFailed", actorLabel: "审批人" });
		const authorResolve = decide(
			failed,
			event({ actorId: AUTHOR, changedDescription: tick(render(failed), "resolve-failed", true) }),
			context,
		);
		expect(authorResolve.kind === "update" && authorResolve.state.status).toBe("failed");
		expect(authorResolve.kind === "update" && authorResolve.state.result).toContain("只有审批人可以标记已人工处理");

		// 同时勾选「重试上线」和「标记已人工处理」被拒绝
		const both = tick(tick(render(failed), "retry-deploy", true), "resolve-failed", true);
		const rejectedBoth = decide(failed, event({ actorId: APPROVER, changedDescription: both }), context);
		expect(rejectedBoth.kind === "update" && rejectedBoth.state.result).toContain("一次只能勾选一项操作");

		// 仅合并不部署单伪造勾选「重试上线」被拒绝
		const mergeOnlyFailed = sampleState({
			status: "failed",
			jobs: { all: ["deploy-submit-a"], selected: [] },
			mergeOnly: true,
			confirmed: { userId: AUTHOR, at: "x", sha: "sha1" },
			approved: { userId: APPROVER, at: "x", sha: "sha1", eventUuid: "u1" },
			mergeCommitSha: "merge-1",
		});
		const forgedRetry = render(mergeOnlyFailed).replace(
			"<!-- ra:resolve-failed -->",
			"<!-- ra:resolve-failed -->\n- [x] 伪造重试 <!-- ra:retry-deploy -->",
		);
		const rejectedMergeOnly = decide(
			mergeOnlyFailed,
			event({ actorId: APPROVER, changedDescription: forgedRetry }),
			context,
		);
		expect(rejectedMergeOnly.kind === "update" && rejectedMergeOnly.state.result).toContain("当前状态不能重试上线");
	});
});
