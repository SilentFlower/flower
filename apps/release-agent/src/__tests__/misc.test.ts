/**
 * 通知、事件解析、工单链接、HTTP 入口、配置的单元测试
 */

import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ConfigStore, parseConfig } from "../config.js";
import { extractCommandMention, parseMergeRequestEvent, parseMrReference, parseNoteEvent } from "../events.js";
import { createReleaseGitlab } from "../gitlab.js";
import {
	buildBatchMessage,
	buildMessage,
	createRobotNotifier,
	mrStatusUrl,
	robotSign,
	selectNotifier,
} from "../notify.js";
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
		expect(config.statusUrl).toBeUndefined();
		expect(config.labels.done).toBe("✅ 上线-已完成");
		expect(parseConfig({ ...baseConfig, statusUrl: "https://ra.example.com///" }).statusUrl).toBe(
			"https://ra.example.com",
		);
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

	it("配置 statusUrl 时单 MR 与合批消息均附带对应 MR 值班台直达链接", () => {
		const url = mrStatusUrl("https://ra.example.com/", "digital-ai-projects/acme-ai-sprite", 1605);
		expect(url).toBe("https://ra.example.com/#mr/acme-ai-sprite_1605");
		expect(mrStatusUrl(undefined, "g/sprite", 1)).toBeUndefined();

		const single = buildMessage(
			"done",
			{
				project: "digital-ai-projects/acme-ai-sprite",
				iid: 1605,
				title: "T",
				webUrl: "https://gitlab.example.com/mr/1605",
				authorName: "作者",
				statusUrl: url,
				owner: "已上线，无需处理（仅知会）",
			},
			["job:deploy-submit-admin"],
			[],
		);
		expect(single.text).toContain("**处理说明**:已上线，无需处理（仅知会）");
		expect(single.text).toContain(
			"[打开 MR](https://gitlab.example.com/mr/1605) · [查看值班台](https://ra.example.com/#mr/acme-ai-sprite_1605)",
		);

		const blocked = buildMessage(
			"blocked",
			{
				project: "g/sprite",
				iid: 1,
				title: "T",
				webUrl: "https://gitlab.example.com/mr/1",
				authorName: "作者",
				owner: "提单人 作者（请修复后推新提交）",
			},
			[],
			["ding-author"],
		);
		expect(blocked.text).toContain("**待处理**:提单人 作者（请修复后推新提交）");

		const plain = buildMessage(
			"done",
			{ project: "g/sprite", iid: 1, title: "T", webUrl: "https://gitlab.example.com/mr/1", authorName: "作者" },
			[],
			[],
		);
		expect(plain.text).not.toContain("查看值班台");

		const batch = buildBatchMessage(
			"done",
			"digital-ai-projects/acme-ai-sprite",
			[
				{
					project: "digital-ai-projects/acme-ai-sprite",
					iid: 1605,
					title: "T1",
					webUrl: "https://gitlab.example.com/mr/1605",
					authorName: "甲",
					statusUrl: url,
				},
				{
					project: "digital-ai-projects/acme-ai-sprite",
					iid: 1606,
					title: "T2",
					webUrl: "https://gitlab.example.com/mr/1606",
					authorName: "乙",
					statusUrl: mrStatusUrl("https://ra.example.com", "digital-ai-projects/acme-ai-sprite", 1606),
				},
			],
			["job:deploy-submit-admin"],
			[],
			"已上线，无需审批；请提单人 甲、乙 按下方发布后动作核验",
		);
		expect(batch.text).toContain("**处理说明**:已上线，无需审批；请提单人 甲、乙 按下方发布后动作核验");
		expect(batch.text).toContain(
			"- [!1605 T1](https://gitlab.example.com/mr/1605) · [值班台](https://ra.example.com/#mr/acme-ai-sprite_1605) · 提单人:甲",
		);
		expect(batch.text).toContain(
			"- [!1606 T2](https://gitlab.example.com/mr/1606) · [值班台](https://ra.example.com/#mr/acme-ai-sprite_1606) · 提单人:乙",
		);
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

	it("解析 MR 评论 Note Hook,忽略系统评论与非 MR 评论", () => {
		const note = parseNoteEvent({
			object_kind: "note",
			user: { id: 4 },
			project: { path_with_namespace: "g/sprite" },
			merge_request: { iid: 15, target_branch: "prod" },
			object_attributes: {
				id: 901,
				noteable_type: "MergeRequest",
				system: false,
				note: "/ra 帮我看下拦截原因",
				url: "https://gl/n/901",
			},
		});
		expect(note).toEqual({
			project: "g/sprite",
			iid: 15,
			targetBranch: "prod",
			actorId: 4,
			noteId: 901,
			body: "/ra 帮我看下拦截原因",
			url: "https://gl/n/901",
		});
		expect(
			parseNoteEvent({
				object_kind: "note",
				user: { id: 4 },
				project: { path_with_namespace: "g/sprite" },
				merge_request: { iid: 15, target_branch: "prod" },
				object_attributes: { id: 902, noteable_type: "MergeRequest", system: true, note: "added label" },
			}),
		).toBeUndefined();
		expect(
			parseNoteEvent({
				object_kind: "note",
				user: { id: 4 },
				project: { path_with_namespace: "g/sprite" },
				merge_request: { iid: 15, target_branch: "prod" },
				object_attributes: { id: 903, noteable_type: "Issue", system: false, note: "/ra test" },
			}),
		).toBeUndefined();
	});

	it("识别 /ra、@上线助手 与自定义 botUsername 唤醒词,不误触普通评论与邮箱", () => {
		expect(extractCommandMention("/ra 生产 DDL 已经执行了")).toBe("生产 DDL 已经执行了");
		expect(extractCommandMention("/release-agent 为什么失败")).toBe("为什么失败");
		expect(extractCommandMention("@上线助手 请重新核查")).toBe("请重新核查");
		expect(extractCommandMention("补充下背景 @release-bot 帮我看下", "release-bot")).toBe("补充下背景  帮我看下");
		expect(extractCommandMention("普通 review: 这里有个空指针")).toBeUndefined();
		expect(extractCommandMention("联系 dev@release-agent.com 处理")).toBeUndefined();
	});

	it("从自由文本解析 MR 链接、仓库!iid、!iid 与 MR 编号", () => {
		expect(
			parseMrReference("看下 https://gitlab.example.com/digital-ai-projects/acme-ai-sprite/-/merge_requests/42"),
		).toEqual({
			repoHint: "digital-ai-projects/acme-ai-sprite",
			iid: 42,
		});
		expect(parseMrReference("sprite!12 为什么拦截")).toEqual({ repoHint: "sprite", iid: 12 });
		expect(parseMrReference("!99 放行吧")).toEqual({ iid: 99 });
		expect(parseMrReference("查下 MR 18 的日志")).toEqual({ iid: 18 });
		expect(parseMrReference("当前有没有卡住的上线")).toBeUndefined();
	});

	it("gitlab.botUsername 为可选非空字符串", () => {
		expect(
			parseConfig({ ...baseConfig, gitlab: { ...baseConfig.gitlab, botUsername: "ra-bot" } }).gitlab.botUsername,
		).toBe("ra-bot");
		expect(() => parseConfig({ ...baseConfig, gitlab: { ...baseConfig.gitlab, botUsername: "" } })).toThrow(
			"gitlab.botUsername",
		);
	});

	it("只提取配置的工单项目链接", () => {
		const text =
			"[工单](https://gl/g/workorders/-/work_items/588) [另一个](https://gl/g/workorders/-/issues/12) [别的](https://gl/g/other/-/issues/3) 重复 g/workorders/-/work_items/588";
		expect(extractWorkorderIids(text, "g/workorders")).toEqual([588, 12]);
	});
});

describe("HTTP 入口", () => {
	const received: unknown[] = [];
	const notes: unknown[] = [];
	const server = createReleaseServer({
		webhookSecret: "hook-secret",
		target: {
			async onMergeRequestEvent(payload) {
				received.push(payload);
			},
			async onNoteEvent(payload) {
				notes.push(payload);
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

	it("Note Hook 事件 200 并交给 onNoteEvent", async () => {
		const response = await post(
			{ "X-Gitlab-Token": "hook-secret", "X-Gitlab-Event": "Note Hook" },
			JSON.stringify({ object_kind: "note" }),
		);
		expect(response.status).toBe(200);
		expect(notes).toEqual([{ object_kind: "note" }]);
	});

	it("健康检查返回队列长度", async () => {
		expect(await (await fetch(`${baseUrl}/healthz`)).json()).toEqual({ ok: true, analysis: 0, release: 0 });
	});
});

describe("GitLab 客户端 retryJob / getJobTrace", () => {
	let traceCalls = 0;
	let retryCalls = 0;
	const server = createServer((req, res) => {
		if (req.method === "POST" && req.url === "/api/v4/projects/g%2Fapp/jobs/101/retry") {
			retryCalls++;
			res.writeHead(201, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ id: 202, name: "package-app", stage: "package", status: "pending" }));
			return;
		}
		if (req.method === "GET" && req.url === "/api/v4/projects/g%2Fapp/jobs/101/trace") {
			traceCalls++;
			if (traceCalls === 1) {
				res.writeHead(502, { "Content-Type": "text/plain" });
				res.end("Bad Gateway");
				return;
			}
			res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
			res.end(`${"x".repeat(100)}no route to host`);
			return;
		}
		res.writeHead(404);
		res.end();
	});
	let baseUrl: string;

	beforeAll(async () => {
		await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
		baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});

	afterAll(() => {
		server.close();
	});

	it("retryJob 调用 POST /jobs/:id/retry 返回新 job;getJobTrace 5xx 重试一次并按末尾截断", async () => {
		const client = createReleaseGitlab(baseUrl, "tok-test");
		const retried = await client.retryJob("g/app", 101);
		expect(retryCalls).toBe(1);
		expect(retried).toEqual({ id: 202, name: "package-app", stage: "package", status: "pending" });

		const trace = await client.getJobTrace("g/app", 101, 20);
		expect(traceCalls).toBe(2);
		expect(trace).toBe("xxxxno route to host");
		expect(trace.length).toBe(20);
	});

	it("listPipelines 过滤同源分支 MR 流水线、子流水线与非目标 ref,保留 push/web 等目标分支顶层流水线", async () => {
		let requestedUrl = "";
		const pipelineServer = createServer((req, res) => {
			requestedUrl = req.url ?? "";
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify([
					{
						id: 44094,
						sha: "sha-prod",
						status: "success",
						ref: "refs/merge-requests/1755/head",
						source: "merge_request_event",
					},
					{
						id: 44093,
						sha: "sha-prod",
						status: "success",
						ref: "prod",
						source: "merge_request_event",
					},
					{
						id: 44092,
						sha: "sha-prod",
						status: "manual",
						ref: "prod",
						source: "parent_pipeline",
					},
					{
						id: 44091,
						sha: "sha-prod",
						status: "running",
						ref: "prod",
						source: "web",
					},
					{
						id: 44090,
						sha: "sha-null",
						status: "success",
						ref: null,
						source: "push",
					},
					{
						id: 44089,
						sha: "sha-prod",
						status: "running",
						ref: "prod",
						source: "push",
					},
				]),
			);
		});
		await new Promise<void>((done) => pipelineServer.listen(0, "127.0.0.1", done));
		try {
			const url = `http://127.0.0.1:${(pipelineServer.address() as AddressInfo).port}`;
			const client = createReleaseGitlab(url, "tok-test");
			const pipelines = await client.listPipelines("g/app", "prod");
			expect(requestedUrl).toBe("/api/v4/projects/g%2Fapp/pipelines?ref=prod&order_by=id&sort=desc&per_page=50");
			expect(pipelines).toEqual([
				{ id: 44091, sha: "sha-prod", status: "running" },
				{ id: 44089, sha: "sha-prod", status: "running" },
			]);
		} finally {
			pipelineServer.close();
		}
	});
});
