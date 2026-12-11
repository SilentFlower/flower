/**
 * 通知、事件解析、工单链接、HTTP 入口、配置的单元测试
 */

import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ConfigStore, parseConfig } from "../config.js";
import { parseMergeRequestEvent } from "../events.js";
import { buildBatchMessage, buildMessage, createRobotNotifier, robotSign, selectNotifier } from "../notify.js";
import { createReleaseServer } from "../server.js";
import { extractWorkorderIids } from "../workorders.js";
import { baseConfig } from "./fixtures.js";

describe("配置", () => {
	it("补默认值并去掉地址末尾斜杠", () => {
		const config = parseConfig({ ...baseConfig, observeMinutes: undefined });
		expect(config.gitlab.url).toBe("https://gitlab.example.com");
		expect(config.projects[0]).toEqual({
			path: "g/sprite",
			targetBranch: "prod",
			testBranch: "test",
			deployJobPattern: "^(fc-)?deploy-submit-",
		});
		expect(config.observeMinutes).toBe(10);
		expect(config.labels.done).toBe("✅ 上线-已完成");
	});

	it("缺审批人时报错", () => {
		expect(() => parseConfig({ ...baseConfig, approvers: [] })).toThrow("approvers");
	});

	it("确认白名单默认为空,元素必须是整数", () => {
		expect(parseConfig(baseConfig).confirmers).toEqual([]);
		expect(parseConfig({ ...baseConfig, confirmers: [4] }).confirmers).toEqual([4]);
		expect(() => parseConfig({ ...baseConfig, confirmers: ["4"] })).toThrow("confirmers[0]");
	});

	it("合批窗口默认 3 分钟,允许 0,不允许负数", () => {
		expect(parseConfig({ ...baseConfig, batchWindowMinutes: undefined }).batchWindowMinutes).toBe(3);
		expect(parseConfig({ ...baseConfig, batchWindowMinutes: 0 }).batchWindowMinutes).toBe(0);
		expect(() => parseConfig({ ...baseConfig, batchWindowMinutes: -1 })).toThrow("batchWindowMinutes");
	});

	it("改坏配置时保留上一份有效配置", () => {
		const dir = mkdtempSync(join(tmpdir(), "release-agent-config-"));
		const path = join(dir, "c.json");
		writeFileSync(path, JSON.stringify(baseConfig));
		const store = new ConfigStore(path);
		expect(store.current().features.execute).toBe(true);
		writeFileSync(path, "{坏掉的 json");
		utimesSync(path, new Date(), new Date(Date.now() + 5000));
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		expect(store.current().features.execute).toBe(true);
		warn.mockRestore();
		writeFileSync(path, JSON.stringify({ ...baseConfig, features: { execute: false } }));
		utimesSync(path, new Date(), new Date(Date.now() + 10_000));
		expect(store.current().features.execute).toBe(false);
		rmSync(dir, { recursive: true, force: true });
	});
});

describe("钉钉机器人", () => {
	it("签名与钉钉文档算法一致", () => {
		expect(robotSign("SEC123", 1700000000000)).toBe(
			encodeURIComponent(createHmac("sha256", "SEC123").update("1700000000000\nSEC123").digest("base64")),
		);
	});

	it("发送 Markdown 并精确 @", async () => {
		const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ errcode: 0 }), { status: 200 }));
		await createRobotNotifier("https://oapi.dingtalk.com/robot/send?access_token=t", "s", fetchImpl).send(
			buildMessage(
				"approval",
				{ project: "g/sprite", iid: 1, title: "T", webUrl: "u", authorName: "作者" },
				["job:a"],
				["ding-approver"],
			),
		);
		const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toContain("&timestamp=");
		const body = JSON.parse(String(init.body));
		expect(body.at.atUserIds).toEqual(["ding-approver"]);
		expect(body.markdown.text).toContain("@ding-approver");
	});

	it("errcode 非 0 时抛错", async () => {
		const fetchImpl = vi.fn(
			async () => new Response(JSON.stringify({ errcode: 310000, errmsg: "sign" }), { status: 200 }),
		);
		await expect(
			createRobotNotifier("https://x?access_token=t", "s", fetchImpl).send({ title: "t", text: "t", atUserIds: [] }),
		).rejects.toThrow("310000");
	});

	it("推迟、拦截、驳回、失败标为需要对方处理,其余不标", () => {
		const context = { project: "g/sprite", iid: 1, title: "T", webUrl: "u", authorName: "作者" };
		for (const kind of ["deferred", "blocked", "rejected", "failed"] as const) {
			expect(buildMessage(kind, context, [], ["ding-author"]).actionable).toBe(true);
		}
		for (const kind of ["confirm", "approval", "done", "spec", "rollout"] as const) {
			expect(buildMessage(kind, context, [], ["ding-author"]).actionable).toBe(false);
		}
		expect(buildBatchMessage("failed", "g/sprite", [context], [], []).actionable).toBe(true);
		expect(buildBatchMessage("done", "g/sprite", [context], [], []).actionable).toBe(false);
	});

	it("配置了钉钉应用时用应用机器人,没有应用时退回 Webhook,两者都没有时启动报错", async () => {
		const app = { send: vi.fn(async () => {}) };
		expect(selectNotifier(app, { webhook: "https://x?access_token=t", secret: "s" })).toBe(app);

		const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ errcode: 0 }), { status: 200 }));
		await selectNotifier(
			undefined,
			{ webhook: "https://oapi.dingtalk.com/robot/send?access_token=t", secret: "s" },
			fetchImpl,
		).send({ title: "t", text: "t", atUserIds: [] });
		expect(String((fetchImpl.mock.calls[0] as unknown as [string])[0])).toContain("oapi.dingtalk.com/robot/send");

		expect(() => selectNotifier(undefined, undefined)).toThrow("群通知未配置");
	});
});

describe("事件与工单链接", () => {
	it("解析描述变更与新提交", () => {
		const event = parseMergeRequestEvent({
			object_kind: "merge_request",
			user: { id: 2 },
			project: { path_with_namespace: "g/sprite" },
			object_attributes: { iid: 7, action: "update", target_branch: "prod", oldrev: "abc" },
			changes: { description: { previous: "旧", current: "新" } },
		});
		expect(event).toMatchObject({
			project: "g/sprite",
			iid: 7,
			actorId: 2,
			newCommits: true,
			changedDescription: "新",
			previousDescription: "旧",
		});
	});

	it("非 MR 事件返回 undefined", () => {
		expect(parseMergeRequestEvent({ object_kind: "push" })).toBeUndefined();
	});

	it("只提取配置的工单项目链接", () => {
		const text =
			"[工单](https://gl/g/workorders/-/work_items/588) [另一个](https://gl/g/workorders/-/issues/12) [别的](https://gl/g/other/-/issues/3) 重复 g/workorders/-/work_items/588";
		expect(extractWorkorderIids(text, "g/workorders")).toEqual([588, 12]);
	});
});

describe("HTTP 入口", () => {
	const received: unknown[] = [];
	const server = createReleaseServer({
		webhookSecret: "hook-secret",
		target: {
			async onMergeRequestEvent(payload) {
				received.push(payload);
			},
			status: () => ({ analysis: 0, release: 0 }),
		},
	});
	let baseUrl: string;

	beforeAll(async () => {
		await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
		baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});

	afterAll(() => {
		server.close();
	});

	const post = (headers: Record<string, string>, body = "{}") =>
		fetch(`${baseUrl}/hooks/gitlab`, { method: "POST", headers, body });

	it("Secret token 不对时 401", async () => {
		expect((await post({ "X-Gitlab-Token": "bad" })).status).toBe(401);
	});

	it("非 MR 事件 202 忽略", async () => {
		expect((await post({ "X-Gitlab-Token": "hook-secret", "X-Gitlab-Event": "Push Hook" })).status).toBe(202);
	});

	it("MR 事件 200 并交给编排器", async () => {
		const response = await post(
			{ "X-Gitlab-Token": "hook-secret", "X-Gitlab-Event": "Merge Request Hook" },
			JSON.stringify({ object_kind: "merge_request" }),
		);
		expect(response.status).toBe(200);
		expect(received).toEqual([{ object_kind: "merge_request" }]);
	});

	it("健康检查返回队列长度", async () => {
		expect(await (await fetch(`${baseUrl}/healthz`)).json()).toEqual({ ok: true, analysis: 0, release: 0 });
	});
});
