/**
 * 测试共用的构造数据
 */

import type { PanelState } from "../panel.js";

/** 最小可用配置(原始 JSON 形态,经 parseConfig 补默认值) */
export const baseConfig = {
	gitlab: { url: "https://gitlab.example.com/", botUserId: 100 },
	projects: [{ path: "g/sprite" }],
	approvers: [4],
	members: {
		"2": { name: "作者", dingtalkUserId: "ding-author" },
		"4": { name: "审批人", dingtalkUserId: "ding-approver" },
	},
	workorders: { project: "g/workorders", deployedLabel: "₆🚀 已上线" },
	specRepo: { project: "g/release-specs" },
	observeMinutes: 0,
	batchWindowMinutes: 0,
	features: { execute: true },
};

/**
 * 构造一份待确认状态
 *
 * @param overrides 需要覆盖的字段
 * @returns 面板状态
 */
export function sampleState(overrides: Partial<PanelState> = {}): PanelState {
	return {
		v: 1,
		status: "pending_confirm",
		analyzedSha: "sha1",
		jobs: { all: ["deploy-submit-a", "deploy-submit-b"], selected: ["deploy-submit-a"] },
		analysis: {
			summary: "只改了 a 模块",
			reasons: { "deploy-submit-a": "改动在 a", "deploy-submit-b": "未改动" },
			checks: [{ level: "ok", text: "未合入 test 分支" }],
			risks: ["注意配置"],
			postActions: ["发起补缺批次"],
		},
		notified: [],
		result: "🔍 12-11 10:00 · 已完成分析",
		sequence: 1,
		...overrides,
	};
}

/**
 * 把渲染结果里指定键的勾选改成目标值,模拟组员在 GitLab 上点勾选框
 *
 * @param description MR 描述
 * @param key 勾选框键,如 `confirm`、`job:deploy-submit-a`
 * @param checked 目标值
 * @returns 新描述
 */
export function tick(description: string, key: string, checked: boolean): string {
	return description
		.split("\n")
		.map((line) => (line.includes(`<!-- ra:${key} -->`) ? line.replace(/\[[ xX]\]/, checked ? "[x]" : "[ ]") : line))
		.join("\n");
}
