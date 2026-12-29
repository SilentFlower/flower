/**
 * panel.ts 单元测试
 *
 * 覆盖:状态签名与篡改识别、面板与作者内容往返不变、勾选解析与渲染一致、只读试运行的面板形态。
 */

import { describe, expect, it } from "vitest";
import { decodeState, encodeState, extractPanel, parseTicks, readState, renderPanel, replacePanel } from "../panel.js";
import { sampleState } from "./fixtures.js";

const KEY = "test-key";

describe("状态签名", () => {
	it("签名正确时解码出原状态", () => {
		const state = sampleState();
		expect(decodeState(encodeState(state, KEY), KEY)).toEqual(state);
	});

	it("组员改了标记内容时校验失败", () => {
		const token = encodeState(sampleState(), KEY);
		const [, signature] = token.split(".");
		const forged = Buffer.from(
			JSON.stringify(sampleState({ status: "queued", approved: { userId: 1, at: "x", sha: "sha1", eventUuid: "u" } })),
		).toString("base64url");
		expect(decodeState(`${forged}.${signature}`, KEY)).toBeUndefined();
	});

	it("密钥不同时校验失败", () => {
		expect(decodeState(encodeState(sampleState(), KEY), "other")).toBeUndefined();
	});
});

describe("面板与作者内容", () => {
	const author = "## 发布范围\n\n发布 knowledge 即可\n\n[工单 588](https://example.com/g/wo/-/work_items/588)";

	it("插入面板后能原样拆回作者内容", () => {
		const panel = renderPanel(sampleState(), { authorName: "作者", executeEnabled: true }, KEY);
		const description = replacePanel(author, panel);
		expect(description.startsWith(panel)).toBe(true);
		expect(extractPanel(description).rest).toBe(author);
	});

	it("替换面板不改动作者内容", () => {
		const first = replacePanel(author, renderPanel(sampleState(), { authorName: "甲", executeEnabled: true }, KEY));
		const second = replacePanel(
			first,
			renderPanel(
				sampleState({ status: "pending_approval", sequence: 2 }),
				{ authorName: "甲", executeEnabled: true },
				KEY,
			),
		);
		expect(extractPanel(second).rest).toBe(author);
		expect(readState(second, KEY)?.status).toBe("pending_approval");
	});

	it("空描述时只有面板", () => {
		const panel = renderPanel(sampleState(), { authorName: "甲", executeEnabled: true }, KEY);
		expect(replacePanel("", panel)).toBe(panel);
	});

	it("传入 statusUrl 时面板首行附带值班台链接,未传入时不显示", () => {
		const withLink = renderPanel(
			sampleState(),
			{ authorName: "甲", executeEnabled: true, statusUrl: "https://ra.example.com/#mr/sprite_1" },
			KEY,
		);
		expect(withLink).toContain(
			"> **上线状态:🟡 待确认** · 提单人:甲 · [查看值班台](https://ra.example.com/#mr/sprite_1)",
		);
		expect(extractPanel(replacePanel(author, withLink)).rest).toBe(author);
		expect(readState(withLink, KEY)?.status).toBe("pending_confirm");

		const withoutLink = renderPanel(sampleState(), { authorName: "甲", executeEnabled: true }, KEY);
		expect(withoutLink).toContain("> **上线状态:🟡 待确认** · 提单人:甲\n");
		expect(withoutLink).not.toContain("查看值班台");
	});
});

describe("勾选框", () => {
	it("渲染结果解析出的勾选与状态一致", () => {
		const description = renderPanel(
			sampleState({ confirmed: { userId: 2, at: "x", sha: "sha1" }, status: "pending_approval" }),
			{ authorName: "甲", executeEnabled: true },
			KEY,
		);
		const ticks = parseTicks(description);
		expect(ticks?.jobs.get("deploy-submit-a")).toBe(true);
		expect(ticks?.jobs.get("deploy-submit-b")).toBe(false);
		expect(ticks?.confirm).toBe(true);
		expect(ticks?.approve).toBe(false);
		expect(ticks?.reject).toBe(false);
	});

	it("改了可见文字也能按行尾键识别", () => {
		const description = renderPanel(sampleState(), { authorName: "甲", executeEnabled: true }, KEY).replace(
			"- [ ] ✅ 确认上线(MR 作者或白名单成员)",
			"- [x] 随便改的文字",
		);
		expect(parseTicks(description)?.confirm).toBe(true);
	});

	it("只读试运行时没有操作勾选框", () => {
		const description = renderPanel(sampleState(), { authorName: "甲", executeEnabled: false }, KEY);
		const ticks = parseTicks(description);
		expect(ticks?.confirm).toBeUndefined();
		expect(ticks?.approve).toBeUndefined();
		expect(description).toContain("只读试运行");
	});
});

describe("合批", () => {
	it("多个成员时显示同批 MR 和发布顺序,单个成员时不显示", () => {
		const batch = { id: "2@x", members: [2, 3], jobs: ["deploy-submit-a", "deploy-submit-b"] };
		const description = renderPanel(sampleState({ batch }), { authorName: "甲", executeEnabled: true }, KEY);
		expect(description).toContain("> 同批上线:!2、!3 · 发布顺序:deploy-submit-a → deploy-submit-b");
		expect(readState(description, KEY)?.batch).toEqual(batch);
		const single = renderPanel(
			sampleState({ batch: { id: "2@x", members: [2] } }),
			{ authorName: "甲", executeEnabled: true },
			KEY,
		);
		expect(single).not.toContain("同批上线");
	});
});

describe("推迟恢复条件", () => {
	it("推迟状态带 recovery 时在面板结果行下方单行展示,非推迟状态不展示", () => {
		const deferred = renderPanel(
			sampleState({
				status: "deferred",
				result: "⏸️ 12-15 11:31 · 推迟 10 分钟:缺 Chat ASR 生产配置",
				recovery: "将 assistant-chat-config 改为 300s\n并等平台 !1112 生效",
			}),
			{ authorName: "甲", executeEnabled: true },
			KEY,
		);
		expect(deferred).toContain(
			"> ⏸️ 12-15 11:31 · 推迟 10 分钟:缺 Chat ASR 生产配置\n> 恢复条件:将 assistant-chat-config 改为 300s 并等平台 !1112 生效",
		);
		expect(readState(deferred, KEY)?.recovery).toBe("将 assistant-chat-config 改为 300s\n并等平台 !1112 生效");

		const deploying = renderPanel(
			sampleState({
				status: "deploying",
				result: "🚀 12-15 11:41 · 已点击 job",
				recovery: "不应展示的旧恢复条件",
			}),
			{ authorName: "甲", executeEnabled: true },
			KEY,
		);
		expect(deploying).not.toContain("恢复条件:");
	});
});

describe("发布顺序展示与解析", () => {
	it("按已选 job 执行顺序优先渲染,未选 job 排在后面,多 job 时展示发布顺序并记录解析行序", () => {
		const description = renderPanel(
			sampleState({
				jobs: {
					all: ["deploy-submit-admin", "deploy-submit-chat", "deploy-submit-gateway", "deploy-submit-web"],
					selected: ["deploy-submit-gateway", "deploy-submit-admin", "deploy-submit-web"],
				},
				analysis: {
					summary: "按网关、后端、前端顺序发布",
					reasons: {
						"deploy-submit-gateway": "先发网关",
						"deploy-submit-admin": "再发后端",
						"deploy-submit-web": "最后发前端",
						"deploy-submit-chat": "无改动",
					},
					checks: [],
					risks: [],
					postActions: [],
				},
			}),
			{ authorName: "甲", executeEnabled: true },
			KEY,
		);
		expect(description).toContain("发布顺序:deploy-submit-gateway → deploy-submit-admin → deploy-submit-web");
		const ticks = parseTicks(description);
		expect(ticks?.jobOrderExplicit).toBe(true);
		expect(ticks?.jobOrder).toEqual([
			"deploy-submit-gateway",
			"deploy-submit-admin",
			"deploy-submit-web",
			"deploy-submit-chat",
		]);
		expect(ticks?.jobs.get("deploy-submit-gateway")).toBe(true);
		expect(ticks?.jobs.get("deploy-submit-chat")).toBe(false);

		const single = renderPanel(sampleState(), { authorName: "甲", executeEnabled: true }, KEY);
		expect(single).not.toContain("发布顺序:");
		expect(parseTicks(single)?.jobOrder).toEqual(["deploy-submit-a", "deploy-submit-b"]);
	});

	it("旧版不含行序标记的面板解析时 jobOrderExplicit 为 false", () => {
		const legacy = renderPanel(sampleState(), { authorName: "甲", executeEnabled: true }, KEY).replace(
			" <!-- ra:jobs:ordered -->",
			"",
		);
		expect(parseTicks(legacy)?.jobOrderExplicit).toBe(false);
	});
});

describe("跨仓前置依赖渲染与解析", () => {
	it("声明 dependsOn 时在 job 下方渲染前置依赖勾选区并往返保留签名字段,无前置依赖时不渲染", () => {
		const withoutDeps = renderPanel(sampleState(), { authorName: "甲", executeEnabled: true }, KEY);
		expect(withoutDeps).not.toContain("**前置依赖**");
		expect(parseTicks(withoutDeps)?.deps.size).toBe(0);

		const state = sampleState({
			status: "deferred",
			dependsOn: [
				{ project: "digital-ai-projects/acme-ai-sprite", iid: 1657, until: "deployed", reason: "前端先上" },
				{ project: "digital-ai-projects/acme-ai-sprite", iid: 1658, until: "done", reason: "需观察通过" },
			],
			waitDeps: [{ project: "digital-ai-projects/acme-ai-sprite", iid: 1657, until: "deployed", reason: "前端先上" }],
			resumed: {
				actorName: "审批人",
				at: "2026-12-16T09:00:00Z",
				reason: "豁免等待",
				waivedDeps: ["digital-ai-projects/acme-ai-sprite#1658"],
			},
		});
		const description = renderPanel(state, { authorName: "甲", executeEnabled: true }, KEY);
		expect(description).toContain("上线状态:⏳ 等待条件");
		expect(description).toContain("**前置依赖**");
		expect(description).toContain(
			"- [x] `acme-ai-sprite!1657`(部署校验通过):前端先上 <!-- ra:dep:digital-ai-projects/acme-ai-sprite#1657 -->",
		);
		expect(description).toContain(
			"- [x] `acme-ai-sprite!1658`(观察完成):需观察通过 <!-- ra:dep:digital-ai-projects/acme-ai-sprite#1658 -->",
		);
		const ticks = parseTicks(description);
		expect(ticks?.deps.get("digital-ai-projects/acme-ai-sprite#1657")).toBe(true);
		expect(ticks?.deps.get("digital-ai-projects/acme-ai-sprite#1658")).toBe(true);
		const decoded = readState(description, KEY);
		expect(decoded?.dependsOn).toEqual(state.dependsOn);
		expect(decoded?.waitDeps).toEqual(state.waitDeps);
		expect(decoded?.resumed?.waivedDeps).toEqual(["digital-ai-projects/acme-ai-sprite#1658"]);
	});

	it("支持渲染、解析与签名往返仅合并不部署标记(含空 job 列表与同批横幅)", () => {
		const normal = renderPanel(sampleState(), { authorName: "甲", executeEnabled: true }, KEY);
		expect(normal).toContain("- [ ] `仅合并不部署`:");
		expect(normal).toContain("<!-- ra:merge-only -->");
		expect(parseTicks(normal)?.mergeOnly).toBe(false);

		const mergeOnlyState = sampleState({
			jobs: { all: ["deploy-submit-a", "deploy-submit-b"], selected: [] },
			mergeOnly: true,
			batch: { id: "1@t", members: [1, 2], jobs: [] },
		});
		const rendered = renderPanel(mergeOnlyState, { authorName: "甲", executeEnabled: true }, KEY);
		expect(rendered).toContain("**发布的 job**(按行序依次发布,批准前作者或白名单成员可增减或调整行序) · 仅合并不部署");
		expect(rendered).toContain("> 同批上线:!1、!2 · 仅合并不部署");
		expect(rendered).toContain("- [x] `仅合并不部署`:");
		expect(rendered).toContain("- [ ] `deploy-submit-a`");
		expect(parseTicks(rendered)?.mergeOnly).toBe(true);
		expect(readState(rendered, KEY)?.mergeOnly).toBe(true);

		// 旧版面板不含 ra:merge-only 行时解析为 undefined
		const legacy = rendered.replace(/^.*<!-- ra:merge-only -->\n?/m, "");
		expect(parseTicks(legacy)?.mergeOnly).toBeUndefined();
	});

	it("已合并失败单展示重试上线与标记已人工处理勾选框,仅合并不部署与未合并失败单按规则隐藏", () => {
		const mergedFailed = sampleState({
			status: "failed",
			approved: { userId: 4, at: "2026-12-17T08:00:00Z", sha: "sha1", eventUuid: "u-1" },
			mergeCommitSha: "m1",
			retryPackageOnDeploy: true,
		});
		const panel = renderPanel(mergedFailed, { authorName: "甲", executeEnabled: true }, KEY);
		expect(panel).toContain("<!-- ra:retry-deploy -->");
		expect(panel).toContain("<!-- ra:resolve-failed -->");
		const ticks = parseTicks(panel);
		expect(ticks?.retryDeploy).toBe(false);
		expect(ticks?.resolveFailed).toBe(false);
		expect(readState(panel, KEY)?.retryPackageOnDeploy).toBe(true);

		// 勾选后 parseTicks 能识别
		const checkedRetry = panel.replace("- [ ] 🔁", "- [x] 🔁");
		expect(parseTicks(checkedRetry)?.retryDeploy).toBe(true);
		const checkedResolve = panel.replace("- [ ] ✅ 标记已人工处理", "- [x] ✅ 标记已人工处理");
		expect(parseTicks(checkedResolve)?.resolveFailed).toBe(true);

		// 仅合并不部署的已合并失败单不展示「重试上线」,但保留「标记已人工处理」
		const mergeOnlyFailed = renderPanel(
			sampleState({
				status: "failed",
				jobs: { all: ["deploy-submit-a"], selected: [] },
				mergeOnly: true,
				approved: { userId: 4, at: "2026-12-17T08:00:00Z", sha: "sha1", eventUuid: "u-1" },
				mergeCommitSha: "m1",
			}),
			{ authorName: "甲", executeEnabled: true },
			KEY,
		);
		expect(mergeOnlyFailed).not.toContain("<!-- ra:retry-deploy -->");
		expect(mergeOnlyFailed).toContain("<!-- ra:resolve-failed -->");

		// 未合并失败单、只读模式和非失败状态不展示这两个勾选框
		const unmergedFailed = renderPanel(
			sampleState({ status: "failed" }),
			{ authorName: "甲", executeEnabled: true },
			KEY,
		);
		expect(unmergedFailed).not.toContain("<!-- ra:retry-deploy -->");
		expect(unmergedFailed).not.toContain("<!-- ra:resolve-failed -->");

		const readOnly = renderPanel(mergedFailed, { authorName: "甲", executeEnabled: false }, KEY);
		expect(readOnly).not.toContain("<!-- ra:retry-deploy -->");
		expect(readOnly).not.toContain("<!-- ra:resolve-failed -->");
	});

	it("向后兼容旧版 rollout.deleted,并正确往返渲染 rollout.strategy(待恢复 / 已恢复 / 冲突保留)", () => {
		const legacy = sampleState({
			status: "failed",
			rollout: {
				deployment: "ai-acme-workflow",
				deleted: [{ pod: "old-dw47q", pending: "new-w7694", at: "2026-12-20T09:04:59.491Z" }],
			},
		});
		const legacyRendered = renderPanel(legacy, { authorName: "甲", executeEnabled: true }, KEY);
		expect(legacyRendered).toContain("新 Pod new-w7694 一直 Pending,已自动删除旧 Pod old-dw47q");
		expect(readState(legacyRendered, KEY)?.rollout).toEqual(legacy.rollout);

		const pendingRestore = sampleState({
			status: "deploying",
			rollout: {
				deployment: "ai-acme-workflow",
				deleted: legacy.rollout?.deleted,
				strategy: {
					original: { maxSurge: 1, maxUnavailable: 0 },
					temporary: { maxSurge: 0, maxUnavailable: 1 },
					pending: "new-dnvbl",
					appliedAt: "2026-12-20T09:10:00.000Z",
				},
			},
		});
		const pendingRendered = renderPanel(pendingRestore, { authorName: "甲", executeEnabled: true }, KEY);
		expect(pendingRendered).toContain("已自动删除旧 Pod old-dw47q");
		expect(pendingRendered).toContain(
			"新 Pod new-dnvbl 一直 Pending,已临时调整 ai-acme-workflow 滚动策略为 maxSurge=0/maxUnavailable=1(原 1/0,待恢复)",
		);
		expect(readState(pendingRendered, KEY)?.rollout).toEqual(pendingRestore.rollout);

		const restored = sampleState({
			status: "done",
			rollout: {
				deployment: "ai-acme-workflow",
				strategy: {
					original: { maxSurge: 1, maxUnavailable: "0%" },
					temporary: { maxSurge: 0, maxUnavailable: 1 },
					pending: "new-dnvbl",
					appliedAt: "2026-12-20T09:10:00.000Z",
					restoredAt: "2026-12-20T09:14:00.000Z",
				},
			},
		});
		const restoredRendered = renderPanel(restored, { authorName: "甲", executeEnabled: true }, KEY);
		expect(restoredRendered).toContain("已临时调整 ai-acme-workflow 滚动策略为 maxSurge=0/maxUnavailable=1,并于");
		expect(restoredRendered).toContain("恢复为 1/0%");
		expect(readState(restoredRendered, KEY)?.rollout).toEqual(restored.rollout);

		const conflicted = sampleState({
			status: "failed",
			rollout: {
				deployment: "ai-acme-workflow",
				strategy: {
					original: { maxSurge: 1, maxUnavailable: 0 },
					temporary: { maxSurge: 0, maxUnavailable: 1 },
					pending: "new-dnvbl",
					appliedAt: "2026-12-20T09:10:00.000Z",
					restoredAt: "2026-12-20T09:15:00.000Z",
					restoreSkippedReason: "现网策略为 Recreate,非临时策略 0/1",
				},
			},
		});
		const conflictedRendered = renderPanel(conflicted, { authorName: "甲", executeEnabled: true }, KEY);
		expect(conflictedRendered).toContain(
			"恢复时检测到现网策略已变更(现网策略为 Recreate,非临时策略 0/1),已保留现网未覆盖",
		);
		expect(readState(conflictedRendered, KEY)?.rollout).toEqual(conflicted.rollout);
	});

	it("支持签名往返保留同提交非硬拦截豁免记录 waivedBlocks", () => {
		const state = sampleState({
			status: "pending_approval",
			analyzedSha: "sha1",
			waivedBlocks: [
				{
					actorName: "审批人",
					at: "2026-12-29T07:00:00.000Z",
					sha: "sha1",
					reason: "可接受窄边界风险,带配置直接上线",
					blockedReason: "生产审核规则已启用",
				},
			],
		});
		const rendered = renderPanel(state, { authorName: "甲", executeEnabled: true }, KEY);
		expect(readState(rendered, KEY)?.waivedBlocks).toEqual(state.waivedBlocks);
	});
});
