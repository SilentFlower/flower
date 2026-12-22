/**
 * ack.ts 单元测试
 *
 * 覆盖:命名空间 / 资源类型 / 资源名白名单校验、ack.py 调用参数与环境变量裁剪、
 * 凭据类值打码(键名、挂成文件的配置、嵌套 JSON)、超时中断信号、输出截断、并发串行、列表摘要、配置解析。
 */

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type CommandRunner, createAckReader, maskSensitive, runCommand } from "../ack.js";
import { type AckConfig, parseConfig } from "../config.js";
import { baseConfig } from "./fixtures.js";

const ack: AckConfig = { script: "/opt/ack.py", cluster: "c1", namespaces: ["acme-sprite", "acme-ai"] };

/** 记录调用并返回固定输出的命令执行 */
function fakeRun(stdout: string) {
	const calls: Array<{ file: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
	const run: CommandRunner = async (file, args, options) => {
		calls.push({ file, args, env: options.env });
		return stdout;
	};
	return { calls, run };
}

describe("ACK 只读查询", () => {
	it("按白名单拼出 ack.py get 参数,只把阿里云凭据传给子进程", async () => {
		const { calls, run } = fakeRun('{"kind":"Deployment"}');
		process.env.ALIYUN_ACCESS_KEY_ID = "ak";
		process.env.GITLAB_BOT_TOKEN = "glpat-secret";
		try {
			const text = await createAckReader(() => ack, run).get({
				namespace: "acme-sprite",
				resource: "deployments",
				name: "assistant-chat-service",
			});
			expect(text).toBe('{"kind":"Deployment"}');
		} finally {
			delete process.env.ALIYUN_ACCESS_KEY_ID;
			delete process.env.GITLAB_BOT_TOKEN;
		}
		expect(calls[0]?.file).toBe("python3");
		expect(calls[0]?.args).toEqual([
			"/opt/ack.py",
			"get",
			"--cluster",
			"c1",
			"--namespace",
			"acme-sprite",
			"--resource",
			"deployments",
			"--name",
			"assistant-chat-service",
			"--format",
			"json",
			"--keep-status",
			"--via-workbench",
			"--workbench-timeout",
			"90",
		]);
		expect(calls[0]?.env.ALIYUN_ACCESS_KEY_ID).toBe("ak");
		expect(calls[0]?.env.GITLAB_BOT_TOKEN).toBeUndefined();
	});

	it("不传资源名或传空字符串时列出整个命名空间", async () => {
		const { calls, run } = fakeRun("[]");
		const reader = createAckReader(() => ack, run);
		await reader.get({ namespace: "acme-ai", resource: "pods" });
		await reader.get({ namespace: "acme-ai", resource: "pods", name: "" });
		await reader.get({ namespace: "acme-ai", resource: "pods", name: "  " });
		expect(calls).toHaveLength(3);
		for (const call of calls) expect(call.args).not.toContain("--name");
	});

	it.each([
		[{ namespace: "kube-system", resource: "pods" }, "不在允许范围内"],
		[{ namespace: "kube-system", resource: "ingresses" }, "不在允许范围内"],
		[{ namespace: "acme-ai", resource: "ingresses", name: "../other" }, "资源名不合法"],
		[{ namespace: "acme-ai", resource: "nodes" }, "不支持的资源类型"],
		[{ namespace: "acme-ai", resource: "pods", name: "a; rm -rf /" }, "资源名不合法"],
	])("越出白名单的查询直接拒绝,不执行命令:%o", async (query, message) => {
		const { calls, run } = fakeRun("{}");
		await expect(createAckReader(() => ack, run).get(query)).rejects.toThrow(message);
		expect(calls).toHaveLength(0);
	});

	it("查 secrets 列表只返回名称、类型与排序后的顶层键名，点查保留嵌套 JSON 键名且强制脱敏叶子与注解", async () => {
		const listPayload = [
			{
				kind: "Secret",
				type: "Opaque",
				metadata: { name: "ai-acme-llm-gateway-workflow-credentials" },
				data: { "service-token": "<REDACTED>", "credentials.json": { "customer-brand-mapping": "<REDACTED>" } },
			},
		];
		const listOut = JSON.parse(
			await createAckReader(() => ack, fakeRun(JSON.stringify(listPayload)).run).get({
				namespace: "acme-ai",
				resource: "secrets",
			}),
		);
		expect(listOut.items).toEqual([
			{
				name: "ai-acme-llm-gateway-workflow-credentials",
				type: "Opaque",
				keys: ["credentials.json", "service-token"],
			},
		]);

		const pointPayload = {
			apiVersion: "v1",
			kind: "Secret",
			type: "Opaque",
			metadata: {
				name: "ai-acme-llm-gateway-workflow-credentials",
				annotations: {
					"kubectl.kubernetes.io/last-applied-configuration": '{"data":{"service-token":"raw-secret"}}',
					owner: "platform",
				},
			},
			data: {
				"credentials.json": {
					"customer-brand-mapping": "<REDACTED>",
					"qualification-attachment-recognition": "leaked-if-unmasked",
					"empty-slot": "<EMPTY>",
				},
				"service-token": "<REDACTED>",
				"empty-token": "<EMPTY>",
			},
		};
		const text = await createAckReader(() => ack, fakeRun(JSON.stringify(pointPayload)).run).get({
			namespace: "acme-ai",
			resource: "secrets",
			name: "ai-acme-llm-gateway-workflow-credentials",
		});
		expect(text).not.toContain("raw-secret");
		expect(text).not.toContain("leaked-if-unmasked");
		expect(text).not.toContain("last-applied-configuration");
		expect(JSON.parse(text)).toEqual({
			apiVersion: "v1",
			kind: "Secret",
			type: "Opaque",
			metadata: {
				name: "ai-acme-llm-gateway-workflow-credentials",
				annotations: { owner: "platform" },
			},
			data: {
				"credentials.json": {
					"customer-brand-mapping": "<REDACTED>",
					"qualification-attachment-recognition": "<REDACTED>",
					"empty-slot": "<EMPTY>",
				},
				"service-token": "<REDACTED>",
				"empty-token": "<EMPTY>",
			},
		});
	});

	it("按名称和列表查 Ingress 都只给实际路由，保留域名、路径与后端的对应关系", async () => {
		const ingress = {
			metadata: { name: "portal", annotations: { "last-applied": "old.example.com", snippet: "x".repeat(70_000) } },
			spec: {
				ingressClassName: "public",
				tls: [{ hosts: ["tls-only.example.com"], secretName: "portal-tls" }],
				rules: [
					{
						host: "live.example.com",
						http: {
							paths: [
								{ path: "/api", pathType: "Prefix", backend: { service: { name: "gateway", port: { name: "", number: 80 } } } },
								{ path: "/", pathType: "Prefix", backend: { service: { name: "web", port: { name: "http" } } } },
							],
						},
					},
					{
						host: "admin.example.com",
						http: {
							paths: [{ path: "/", pathType: "Exact", backend: { service: { name: "admin", port: { number: 8080 } } } }],
						},
					},
				],
			},
			status: { loadBalancer: { ingress: [{ hostname: "lb.example.com" }] } },
		};
		const summary = {
			name: "portal",
			ingressClassName: "public",
			hasLoadBalancerAddress: true,
			routes: [
				{ host: "live.example.com", path: "/api", pathType: "Prefix", service: "gateway", port: 80 },
				{ host: "live.example.com", path: "/", pathType: "Prefix", service: "web", port: "http" },
				{ host: "admin.example.com", path: "/", pathType: "Exact", service: "admin", port: 8080 },
			],
		};
		const query = { namespace: "acme-sprite", resource: "ingresses" };
		const { run, calls } = fakeRun(JSON.stringify(ingress));
		const result = await createAckReader(() => ack, run).get({ ...query, name: "portal" });
		expect(JSON.parse(result)).toEqual(summary);
		expect(calls[0]?.args).toEqual(expect.arrayContaining(["get", "--resource", "ingresses", "--name", "portal"]));
		for (const body of [[ingress], { items: [ingress] }]) {
			const list = JSON.parse(await createAckReader(() => ack, fakeRun(JSON.stringify(body)).run).get(query));
			expect(list.items).toEqual([summary]);
			expect(list.note).not.toContain("完整资源");
		}
	});

	it("同一服务的多个入口只保留类名和地址报告标志，端口按非空名称、数字顺序选取", async () => {
		const ingress = (name: string, addresses: unknown[], port: object) => ({
			metadata: { name },
			spec: {
				ingressClassName: name,
				rules: [{ host: "web.example.com", http: { paths: [{ path: "/", backend: { service: { name: "web", port } } }] } }],
			},
			status: { loadBalancer: { ingress: addresses } },
		});
		const items = [
			ingress("internal", [{ ip: "192.0.2.1" }], { name: "http", number: 80 }),
			ingress("public", [{}, { hostname: "lb.example.com" }], { name: "   ", number: 443 }),
			ingress("former", [], { name: "", number: 80 }),
			ingress("pending", [{ ip: " ", hostname: "" }], { name: "" }),
		];
		const { run } = fakeRun(JSON.stringify(items));
		const result = await createAckReader(() => ack, run).get({ namespace: "acme-ai", resource: "ingresses" });
		const route = { host: "web.example.com", path: "/", service: "web" };
		expect(JSON.parse(result).items).toEqual([
			{
				name: "internal",
				ingressClassName: "internal",
				hasLoadBalancerAddress: true,
				routes: [{ ...route, port: "http" }],
			},
			{ name: "public", ingressClassName: "public", hasLoadBalancerAddress: true, routes: [{ ...route, port: 443 }] },
			{ name: "former", ingressClassName: "former", hasLoadBalancerAddress: false, routes: [{ ...route, port: 80 }] },
			{ name: "pending", ingressClassName: "pending", hasLoadBalancerAddress: false, routes: [route] },
		]);
	});

	it("缺少确定域名或 Service 的 Ingress 不构造探测地址", async () => {
		const http = { paths: [{ path: "/", pathType: "Prefix", backend: { service: { name: "web" } } }] };
		const rules = [
			{ http },
			{ host: "*.example.com", http },
			{ host: "https://old.example.com", http },
			{ host: "static.example.com", http: { paths: [{ path: "/", backend: { resource: { name: "bucket" } } }] } },
		];
		const { run } = fakeRun(JSON.stringify({ metadata: { name: "portal" }, spec: { rules } }));
		const result = await createAckReader(() => ack, run).get({
			namespace: "acme-ai",
			resource: "ingresses",
			name: "portal",
		});
		expect(JSON.parse(result)).toEqual({ name: "portal", hasLoadBalancerAddress: false, routes: [] });
	});

	it("未配置 ack 时拒绝", async () => {
		const { run } = fakeRun("{}");
		await expect(createAckReader(() => undefined, run).get({ namespace: "acme-ai", resource: "pods" })).rejects.toThrow(
			"未配置",
		);
	});

	it("输出不是 JSON 时报错", async () => {
		const { run } = fakeRun("Traceback ...");
		await expect(createAckReader(() => ack, run).get({ namespace: "acme-ai", resource: "pods" })).rejects.toThrow(
			"合法 JSON",
		);
	});

	it("单个资源输出过长时截断", async () => {
		const { run } = fakeRun(JSON.stringify({ data: { big: "x".repeat(70_000) } }));
		const text = await createAckReader(() => ack, run).get({
			namespace: "acme-ai",
			resource: "configmaps",
			name: "big",
		});
		expect(text.length).toBeLessThan(61_000);
		expect(text).toContain("已截断");
	});

	it("并发查询依次执行,前一个失败不影响后一个", async () => {
		let running = 0;
		let peak = 0;
		let calls = 0;
		const run: CommandRunner = async () => {
			running++;
			peak = Math.max(peak, running);
			await new Promise((done) => setTimeout(done, 10));
			running--;
			calls++;
			if (calls === 1) throw new Error("Workbench 超时");
			return "[]";
		};
		const reader = createAckReader(() => ack, run);
		const results = await Promise.allSettled([
			reader.get({ namespace: "acme-ai", resource: "pods" }),
			reader.get({ namespace: "acme-ai", resource: "deployments" }),
			reader.get({ namespace: "acme-ai", resource: "services" }),
		]);
		expect(peak).toBe(1);
		expect(results.map((result) => result.status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
	});

	it("列表查询返回摘要:Pod 的阶段、就绪、重启、镜像和未就绪原因", async () => {
		const pods = [
			{
				metadata: {
					name: "ai-acme-workflow-7c9d-new",
					creationTimestamp: "2026-12-11T10:00:00Z",
					ownerReferences: [{ kind: "ReplicaSet", name: "ai-acme-workflow-7c9d" }],
				},
				spec: { containers: [{ name: "app", image: "registry.cn/acme/ai-acme-workflow:prod-31296a03-2026" }] },
				status: {
					phase: "Pending",
					conditions: [
						{
							type: "PodScheduled",
							status: "False",
							reason: "Unschedulable",
							message: "0/5 nodes are available: 5 Insufficient memory.",
						},
					],
				},
			},
			{
				metadata: {
					name: "ai-acme-workflow-5b6f-old",
					creationTimestamp: "2026-12-10T10:00:00Z",
					deletionTimestamp: "2026-12-11T10:03:00Z",
				},
				spec: { containers: [{ name: "app", image: "registry.cn/acme/ai-acme-workflow:prod-aaaaaaaa-2026" }] },
				status: {
					phase: "Running",
					containerStatuses: [{ name: "app", ready: true, restartCount: 2, state: { running: {} } }],
				},
			},
		];
		const { run } = fakeRun(JSON.stringify(pods));
		const body = JSON.parse(await createAckReader(() => ack, run).get({ namespace: "acme-ai", resource: "pods" }));
		expect(body.note).toContain("带上 name");
		expect(body.items).toEqual([
			{
				name: "ai-acme-workflow-7c9d-new",
				phase: "Pending",
				ready: "0/1",
				restarts: 0,
				images: ["ai-acme-workflow:prod-31296a03-2026"],
				createdAt: "2026-12-11T10:00:00Z",
				deleting: false,
				owner: "ReplicaSet/ai-acme-workflow-7c9d",
				reasons: ["PodScheduled:Unschedulable 0/5 nodes are available: 5 Insufficient memory."],
			},
			{
				name: "ai-acme-workflow-5b6f-old",
				phase: "Running",
				ready: "1/1",
				restarts: 2,
				images: ["ai-acme-workflow:prod-aaaaaaaa-2026"],
				createdAt: "2026-12-10T10:00:00Z",
				deleting: true,
				owner: undefined,
				reasons: [],
			},
		]);
	});

	it("列表查询返回摘要:Deployment 给副本与条件,ConfigMap 只给键名", async () => {
		const deployments = [
			{
				metadata: { name: "assistant-web" },
				spec: { replicas: 1, template: { spec: { containers: [{ image: "r.cn/acme/assistant-web:31296a03" }] } } },
				status: {
					readyReplicas: 1,
					updatedReplicas: 1,
					availableReplicas: 1,
					conditions: [{ type: "Available", status: "True", reason: "MinimumReplicasAvailable" }],
				},
			},
		];
		const deploymentBody = JSON.parse(
			await createAckReader(() => ack, fakeRun(JSON.stringify(deployments)).run).get({
				namespace: "acme-sprite",
				resource: "deployments",
			}),
		);
		expect(deploymentBody.items).toEqual([
			{
				name: "assistant-web",
				replicas: 1,
				ready: 1,
				updated: 1,
				available: 1,
				images: ["assistant-web:31296a03"],
				conditions: ["Available=True(MinimumReplicasAvailable)"],
			},
		]);
		const configBody = JSON.parse(
			await createAckReader(
				() => ack,
				fakeRun(JSON.stringify({ items: [{ metadata: { name: "env" }, data: { DB_PASSWORD: "p", A: "1" } }] })).run,
			).get({
				namespace: "acme-sprite",
				resource: "configmaps",
			}),
		);
		expect(configBody.items).toEqual([{ name: "env", keys: ["DB_PASSWORD", "A"] }]);
		expect(JSON.stringify(configBody)).not.toContain('"p"');
	});

	it("secretCheck 按白名单拼出 ack.py secret-check 参数,裁剪环境并按严格白名单重建输出", async () => {
		const rawOut = {
			left: {
				namespace: "spoofed-ns",
				name: "spoofed-secret",
				key: "spoofed-key",
				jsonPath: ["spoofed"],
				secretExists: true,
				keyExists: true,
				pathExists: true,
				status: "ok",
				nonEmpty: true,
				byteLength: 32,
				isUtf8: true,
				hasEdgeWhitespace: false,
				hasNewline: false,
				leakedPlaintext: "should-be-dropped",
			},
			right: {
				namespace: "acme-ai",
				name: "target-b",
				key: "-token",
				secretExists: true,
				keyExists: true,
				status: "ok",
				nonEmpty: true,
				byteLength: 33,
				isUtf8: true,
				hasEdgeWhitespace: true,
				hasNewline: true,
			},
			comparison: {
				comparable: true,
				equal: false,
				trimmedEqual: true,
				debugRaw: "never-leak-me",
			},
			extraTopLevel: "drop-me",
		};
		const { calls, run } = fakeRun(JSON.stringify(rawOut));
		process.env.ALIYUN_ACCESS_KEY_ID = "ak";
		process.env.GITLAB_BOT_TOKEN = "glpat-secret";
		let text = "";
		try {
			text = await createAckReader(() => ack, run).secretCheck({
				left: {
					namespace: "acme-sprite",
					name: "assistant-knowledge-iqs",
					key: "-credentials.json",
					jsonPath: ["v1.5.0", "-esc-key"],
				},
				right: {
					namespace: "acme-ai",
					name: "target-b",
					key: "-token",
				},
			});
		} finally {
			delete process.env.ALIYUN_ACCESS_KEY_ID;
			delete process.env.GITLAB_BOT_TOKEN;
		}
		expect(calls[0]?.file).toBe("python3");
		expect(calls[0]?.args).toEqual([
			"/opt/ack.py",
			"secret-check",
			"--cluster",
			"c1",
			"--left-namespace",
			"acme-sprite",
			"--left-secret",
			"assistant-knowledge-iqs",
			"--left-key=-credentials.json",
			"--left-json-path=v1.5.0",
			"--left-json-path=-esc-key",
			"--right-namespace",
			"acme-ai",
			"--right-secret",
			"target-b",
			"--right-key=-token",
			"--via-workbench",
			"--workbench-timeout",
			"90",
		]);
		expect(calls[0]?.env.ALIYUN_ACCESS_KEY_ID).toBe("ak");
		expect(calls[0]?.env.GITLAB_BOT_TOKEN).toBeUndefined();
		expect(text).not.toContain("should-be-dropped");
		expect(text).not.toContain("never-leak-me");
		expect(text).not.toContain("drop-me");
		expect(text).not.toContain("spoofed");
		const parsed = JSON.parse(text);
		expect(parsed).toEqual({
			left: {
				namespace: "acme-sprite",
				name: "assistant-knowledge-iqs",
				key: "-credentials.json",
				jsonPath: ["v1.5.0", "-esc-key"],
				secretExists: true,
				keyExists: true,
				pathExists: true,
				status: "ok",
				nonEmpty: true,
				byteLength: 32,
				isUtf8: true,
				hasEdgeWhitespace: false,
				hasNewline: false,
			},
			right: {
				namespace: "acme-ai",
				name: "target-b",
				key: "-token",
				secretExists: true,
				keyExists: true,
				status: "ok",
				nonEmpty: true,
				byteLength: 33,
				isUtf8: true,
				hasEdgeWhitespace: true,
				hasNewline: true,
			},
			comparison: {
				comparable: true,
				equal: false,
				trimmedEqual: true,
			},
		});
		// 经 maskSensitive 再次处理时不得把 Secret 资源名 name 误打码为 ***
		expect(maskSensitive(parsed)).toEqual(parsed);
	});

	it("secretCheck 支持单侧检查,并在上游返回异常结构或非法枚举时拒绝", async () => {
		const singlePayload = {
			left: {
				secretExists: true,
				keyExists: true,
				status: "ok",
				nonEmpty: true,
				byteLength: 16,
				isUtf8: true,
				hasEdgeWhitespace: false,
				hasNewline: false,
			},
		};
		const { calls, run } = fakeRun(JSON.stringify(singlePayload));
		const out = JSON.parse(
			await createAckReader(() => ack, run).secretCheck({
				left: { namespace: "acme-sprite", name: "s1", key: "k1" },
			}),
		);
		expect(calls[0]?.args).not.toContain("--right-namespace");
		expect(out).toEqual({
			left: {
				namespace: "acme-sprite",
				name: "s1",
				key: "k1",
				secretExists: true,
				keyExists: true,
				status: "ok",
				nonEmpty: true,
				byteLength: 16,
				isUtf8: true,
				hasEdgeWhitespace: false,
				hasNewline: false,
			},
		});

		// strict schema 模型常传 jsonPath: [] 或全空 right 对象，均按未传处理
		const strictCompat = fakeRun(JSON.stringify(singlePayload));
		const compatOut = JSON.parse(
			await createAckReader(() => ack, strictCompat.run).secretCheck({
				left: { namespace: "acme-sprite", name: "s1", key: "k1", jsonPath: [] },
				right: { namespace: " ", name: "", key: "", jsonPath: [] },
			}),
		);
		expect(strictCompat.calls[0]?.args.some((arg) => arg.startsWith("--left-json-path"))).toBe(false);
		expect(strictCompat.calls[0]?.args).not.toContain("--right-namespace");
		expect(compatOut).toEqual(out);

		await expect(
			createAckReader(() => ack, fakeRun("not-json").run).secretCheck({
				left: { namespace: "acme-sprite", name: "s1", key: "k1" },
			}),
		).rejects.toThrow("合法 JSON");

		await expect(
			createAckReader(
				() => ack,
				fakeRun(JSON.stringify({ left: { secretExists: true, keyExists: true, status: "raw-leak", nonEmpty: true } })).run,
			).secretCheck({
				left: { namespace: "acme-sprite", name: "s1", key: "k1" },
			}),
		).rejects.toThrow("返回格式异常");
	});

	it.each([
		[{ left: { namespace: "kube-system", name: "s1", key: "k1" } }, "不在允许范围内"],
		[
			{
				left: { namespace: "acme-sprite", name: "s1", key: "k1" },
				right: { namespace: "kube-system", name: "s2", key: "k2" },
			},
			"不在允许范围内",
		],
		[{ left: { namespace: "acme-sprite", name: "../s1", key: "k1" } }, "资源名不合法"],
		[{ left: { namespace: "acme-sprite", name: "s1", key: "a/b" } }, "键名不合法"],
		[{ left: { namespace: "acme-sprite", name: "acr-secret", key: ".dockerconfigjson" } }, "禁止校验不透明凭据键"],
		[{ left: { namespace: "acme-sprite", name: "tls-sec", key: "tls.key" } }, "禁止校验不透明凭据键"],
		[
			{
				left: { namespace: "acme-sprite", name: "s1", key: "k1" },
				right: { namespace: "", name: "", key: "", jsonPath: ["a"] },
			},
			"不在允许范围内",
		],
		[
			{ left: { namespace: "acme-sprite", name: "s1", key: "k1", jsonPath: ["1", "2", "3", "4", "5", "6", "7"] } },
			"深度不能超过 6",
		],
		[{ left: { namespace: "acme-sprite", name: "s1", key: "k1", jsonPath: ["bad\nkey"] } }, "非法键名"],
	])("secretCheck 越界或非法参数直接拒绝,不执行命令:%o", async (query, message) => {
		const { calls, run } = fakeRun("{}");
		await expect(createAckReader(() => ack, run).secretCheck(query)).rejects.toThrow(message);
		expect(calls).toHaveLength(0);
	});

	it("secretCheck 与 get 共用串行队列,并发峰值为 1", async () => {
		let running = 0;
		let peak = 0;
		const run: CommandRunner = async (_file, args) => {
			running++;
			peak = Math.max(peak, running);
			await new Promise((done) => setTimeout(done, 15));
			running--;
			if (args[1] === "secret-check") {
				return JSON.stringify({
					left: { secretExists: true, keyExists: true, status: "ok", nonEmpty: true, byteLength: 8, isUtf8: true },
				});
			}
			return "[]";
		};
		const reader = createAckReader(() => ack, run);
		await Promise.all([
			reader.get({ namespace: "acme-ai", resource: "pods" }),
			reader.secretCheck({ left: { namespace: "acme-sprite", name: "s1", key: "k1" } }),
		]);
		expect(peak).toBe(1);
	});

	it("rolloutSnapshot 正确解析显式 RollingUpdate、默认 25%/25% 与 Recreate 策略", async () => {
		const podList = JSON.stringify([]);
		const runWithStrategy = (strategy?: unknown) => {
			let idx = 0;
			const reader = createAckReader(
				() => ack,
				async () => {
					idx++;
					if (idx === 1) {
						return JSON.stringify({
							spec: { replicas: 2, ...(strategy !== undefined ? { strategy } : {}) },
						});
					}
					return podList;
				},
			);
			return reader.rolloutSnapshot("acme-ai", "ai-acme-workflow");
		};
		expect(
			(await runWithStrategy({ type: "RollingUpdate", rollingUpdate: { maxSurge: 1, maxUnavailable: 0 } })).strategy,
		).toEqual({
			type: "RollingUpdate",
			maxSurge: 1,
			maxUnavailable: 0,
		});
		expect((await runWithStrategy(undefined)).strategy).toEqual({
			type: "RollingUpdate",
			maxSurge: "25%",
			maxUnavailable: "25%",
		});
		expect((await runWithStrategy({ type: "Recreate" })).strategy).toEqual({ type: "Recreate" });
	});

	it("setStrategy 拼装标准参数、放行合法 0%、拒绝越界/非法值/双零,且 beforeRun 返回 false 时跳过执行", async () => {
		const { calls, run } = fakeRun("[ack] 发布策略变更已提交。");
		const reader = createAckReader(() => ack, run);
		expect(
			await reader.setStrategy({
				namespace: "acme-ai",
				deployment: "ai-acme-workflow",
				maxSurge: 0,
				maxUnavailable: 1,
			}),
		).toBe(true);
		expect(calls[0]?.args).toEqual([
			"/opt/ack.py",
			"set-strategy",
			"--cluster",
			"c1",
			"--namespace",
			"acme-ai",
			"--deployment",
			"ai-acme-workflow",
			"--type",
			"RollingUpdate",
			"--max-surge",
			"0",
			"--max-unavailable",
			"1",
			"--yes",
			"--workbench-timeout",
			"90",
		]);
		// 恢复原策略允许合法 "0%"
		expect(
			await reader.setStrategy({
				namespace: "acme-ai",
				deployment: "ai-acme-workflow",
				maxSurge: 1,
				maxUnavailable: "0%",
			}),
		).toBe(true);
		expect(calls[1]?.args).toContain("0%");

		await expect(
			reader.setStrategy({ namespace: "kube-system", deployment: "ai-acme-workflow", maxSurge: 0, maxUnavailable: 1 }),
		).rejects.toThrow("不在允许范围内");
		await expect(
			reader.setStrategy({ namespace: "acme-ai", deployment: "ai-acme-workflow", maxSurge: 0, maxUnavailable: 0 }),
		).rejects.toThrow("不能同时为 0");
		await expect(
			reader.setStrategy({ namespace: "acme-ai", deployment: "ai-acme-workflow", maxSurge: "0%", maxUnavailable: "0%" }),
		).rejects.toThrow("不能同时为 0");
		await expect(
			reader.setStrategy({ namespace: "acme-ai", deployment: "ai-acme-workflow", maxSurge: 1, maxUnavailable: "101%" }),
		).rejects.toThrow("不能超过 100%");
		await expect(
			reader.setStrategy({ namespace: "acme-ai", deployment: "ai-acme-workflow", maxSurge: "-1", maxUnavailable: 1 }),
		).rejects.toThrow("格式不合法");

		// 与 get 共用串行队列,且排队结束后 beforeRun 返回 false 跳过 ack.py 执行
		const serialCalls: string[][] = [];
		let aborted = false;
		let running = 0;
		let peak = 0;
		const serialReader = createAckReader(
			() => ack,
			async (_file, args) => {
				running++;
				peak = Math.max(peak, running);
				serialCalls.push(args);
				if (args[1] === "get") {
					await new Promise((done) => setTimeout(done, 15));
					aborted = true;
				}
				running--;
				return "[]";
			},
		);
		const [_, applied] = await Promise.all([
			serialReader.get({ namespace: "acme-ai", resource: "pods" }),
			serialReader.setStrategy(
				{ namespace: "acme-ai", deployment: "ai-acme-workflow", maxSurge: 0, maxUnavailable: 1 },
				{ beforeRun: async () => !aborted },
			),
		]);
		expect(applied).toBe(false);
		expect(peak).toBe(1);
		expect(serialCalls.some((args) => args.includes("set-strategy"))).toBe(false);
	});
});

describe("凭据打码", () => {
	it("打码 env 里像凭据的值和 ConfigMap 里像凭据的键,保留 Secret 引用和普通值", () => {
		const masked = maskSensitive({
			kind: "ConfigMap",
			data: { SPRITE_CHAT_FASTGPT_API_KEY: "fastgpt-xxx", DB_PASSWORD: "p@ss", SPRITE_TIMEOUT_MS: "60000" },
			spec: {
				containers: [
					{
						env: [
							{ name: "SPRING_LIFECYCLE_TIMEOUT_PER_SHUTDOWN_PHASE", value: "60s" },
							{ name: "OSS_ACCESS_KEY_SECRET", value: "abc" },
							{ name: "REDIS_PASSWORD", valueFrom: { secretKeyRef: { name: "redis", key: "password" } } },
						],
					},
				],
			},
		});
		expect(masked).toEqual({
			kind: "ConfigMap",
			data: { SPRITE_CHAT_FASTGPT_API_KEY: "***", DB_PASSWORD: "***", SPRITE_TIMEOUT_MS: "60000" },
			spec: {
				containers: [
					{
						env: [
							{ name: "SPRING_LIFECYCLE_TIMEOUT_PER_SHUTDOWN_PHASE", value: "60s" },
							{ name: "OSS_ACCESS_KEY_SECRET", value: "***" },
							{ name: "REDIS_PASSWORD", valueFrom: { secretKeyRef: { name: "redis", key: "password" } } },
						],
					},
				],
			},
		});
	});

	it("挂成文件的配置逐处打码赋值,普通行保留", () => {
		const masked = maskSensitive({
			data: {
				"application-prod.yml": [
					"spring:",
					"  datasource:",
					"    url: jdbc:mysql://db:3306/app?user=app&password=jdbc-pass&useSSL=false",
					"    password: yaml-pass",
					"  mvc:",
					"    async:",
					"      request-timeout: 120s",
				].join("\n"),
				"app.properties": "oss.accessKeySecret=props-secret\nchat.max-stream-duration=105s",
				JAVA_OPTS: "-Xmx1g -Dapi.token=opts-token",
			},
		}) as { data: Record<string, string> };
		const text = JSON.stringify(masked);
		for (const secret of ["jdbc-pass", "yaml-pass", "props-secret", "opts-token"]) expect(text).not.toContain(secret);
		expect(masked.data["application-prod.yml"]).toContain("request-timeout: 120s");
		expect(masked.data["application-prod.yml"]).toContain("useSSL=false");
		expect(masked.data["app.properties"]).toBe("oss.accessKeySecret=***\nchat.max-stream-duration=105s");
	});

	it("注解里嵌着的 JSON 清单解析后递归打码", () => {
		const applied = JSON.stringify({
			kind: "Deployment",
			spec: { template: { spec: { containers: [{ env: [{ name: "DB_PASSWORD", value: "in-annotation" }] }] } } },
		});
		const masked = maskSensitive({
			metadata: { annotations: { "kubectl.kubernetes.io/last-applied-configuration": `${applied}\n` } },
		});
		const text = JSON.stringify(masked);
		expect(text).not.toContain("in-annotation");
		expect(text).toContain("DB_PASSWORD");
	});

	it("纯环境变量占位符免打码,带非空默认值/混合串/裸变量/硬编码明文继续打码", () => {
		const ref = (expr: string) => `$${"{"}${expr}}`;
		const masked = maskSensitive({
			data: {
				FLAT_SECRET_REF: ref("ESC_PROD_HMAC_SECRET"),
				FLAT_SECRET_EMPTY_DEFAULT: ref("ESC_PROD_HMAC_SECRET:"),
				FLAT_SECRET_LITERAL: "real-flat-secret",
				FLAT_SECRET_WITH_DEFAULT: ref("ESC_PROD_HMAC_SECRET:fallback-secret"),
				"application-prod.yml": [
					"sprite:",
					"  knowledge:",
					"    iqs:",
					`      secret: ${ref("IQS_PROD_HMAC_SECRET")}`,
					`      client-secret: "${ref("IQS_PROD_H0_CLIENT_SECRET:")}"`,
					`      esc-secret: '${ref("ESC_PROD_HMAC_SECRET:-")}'`,
					`      dotted-secret: ${ref("sprite.knowledge.esc.secret")}`,
					`      default-secret: ${ref("ESC_PROD_HMAC_SECRET:hardcoded-fallback")}`,
					`      posix-default-secret: ${ref("ESC_PROD_HMAC_SECRET:-hardcoded-fallback")}`,
					`      space-default-secret: ${ref("ESC_PROD_HMAC_SECRET: ")}`,
					`      mixed-secret: pre-${ref("ESC_PROD_HMAC_SECRET")}`,
					"      bare-secret: $ESC_PROD_HMAC_SECRET",
					`      commented-secret: ${ref("ESC_PROD_HMAC_SECRET")} # inline`,
					"      literal-secret: raw-yaml-secret",
					`      jdbc-url: jdbc:postgresql://db:5432/app?user=u&password=${ref("PG_PASSWORD")}&useSSL=false`,
				].join("\n"),
			},
			spec: {
				containers: [
					{
						env: [
							{ name: "ESC_HMAC_SECRET", value: "$(ESC_RAW_SECRET)" },
							{ name: "IQS_HMAC_SECRET", value: ref("IQS_RAW_SECRET") },
							{ name: "HARDCODED_SECRET", value: "env-literal-secret" },
							{ name: "DEFAULTED_SECRET", value: ref("IQS_RAW_SECRET:oops") },
						],
					},
				],
			},
		}) as {
			data: Record<string, string>;
			spec: { containers: Array<{ env: Array<{ name: string; value: string }> }> };
		};
		const text = JSON.stringify(masked);
		for (const leaked of [
			"real-flat-secret",
			"fallback-secret",
			"hardcoded-fallback",
			"raw-yaml-secret",
			"env-literal-secret",
			"oops",
		]) {
			expect(text).not.toContain(leaked);
		}
		expect(masked.data.FLAT_SECRET_REF).toBe(ref("ESC_PROD_HMAC_SECRET"));
		expect(masked.data.FLAT_SECRET_EMPTY_DEFAULT).toBe(ref("ESC_PROD_HMAC_SECRET:"));
		expect(masked.data.FLAT_SECRET_LITERAL).toBe("***");
		expect(masked.data.FLAT_SECRET_WITH_DEFAULT).toBe("***");
		const yaml = masked.data["application-prod.yml"] ?? "";
		expect(yaml).toContain(`secret: ${ref("IQS_PROD_HMAC_SECRET")}`);
		expect(yaml).toContain(`client-secret: "${ref("IQS_PROD_H0_CLIENT_SECRET:")}"`);
		expect(yaml).toContain(`esc-secret: '${ref("ESC_PROD_HMAC_SECRET:-")}'`);
		expect(yaml).toContain(`dotted-secret: ${ref("sprite.knowledge.esc.secret")}`);
		expect(yaml).toContain(`password=${ref("PG_PASSWORD")}&useSSL=false`);
		expect(yaml).toContain("default-secret: ***");
		expect(yaml).toContain("posix-default-secret: ***");
		expect(yaml).toContain("space-default-secret: ***");
		expect(yaml).toContain("mixed-secret: ***");
		expect(yaml).toContain("bare-secret: ***");
		expect(yaml).toContain("commented-secret: ***");
		expect(yaml).toContain("literal-secret: ***");
		expect(masked.spec.containers[0]?.env).toEqual([
			{ name: "ESC_HMAC_SECRET", value: "$(ESC_RAW_SECRET)" },
			{ name: "IQS_HMAC_SECRET", value: ref("IQS_RAW_SECRET") },
			{ name: "HARDCODED_SECRET", value: "***" },
			{ name: "DEFAULTED_SECRET", value: "***" },
		]);
	});

	it("Secret 资源即使值形如占位符也仍强制脱敏为 <REDACTED>", async () => {
		const secretPayload = {
			kind: "Secret",
			metadata: { name: "s1" },
			data: { "hmac-secret": `$${"{"}LOOKS_LIKE_PLACEHOLDER}` },
		};
		const out = JSON.parse(
			await createAckReader(() => ack, fakeRun(JSON.stringify(secretPayload)).run).get({
				namespace: "acme-sprite",
				resource: "secrets",
				name: "s1",
			}),
		);
		expect(out.data["hmac-secret"]).toBe("<REDACTED>");
	});

	it("长串连续字符(如证书、base64)打码耗时线性,不会卡住查询", () => {
		const blob = "x".repeat(300_000);
		const started = performance.now();
		expect(maskSensitive({ data: { "ca.crt": blob } })).toEqual({ data: { "ca.crt": blob } });
		expect(performance.now() - started).toBeLessThan(2000);
	});
});

describe("命令执行", () => {
	it("超时用 SIGINT 中断,子进程能先完成清理", async () => {
		// 只在收到 SIGINT 时写标记文件;若用默认的 SIGTERM,子进程直接退出,不会有标记。
		// 超时后 execFile 会先关掉子进程的输出管道,所以用文件而不是 stderr 观察清理
		const dir = await mkdtemp(join(tmpdir(), "ack-sigint-"));
		const marker = join(dir, "cleaned");
		const script = `process.on('SIGINT', () => { require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ok'); process.exit(130); }); setInterval(() => {}, 1000);`;
		try {
			await expect(runCommand(process.execPath, ["-e", script], { env: process.env, timeoutMs: 2000 })).rejects.toThrow(
				"超过 2 秒,已中断",
			);
			expect(await readFile(marker, "utf8")).toBe("ok");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});

describe("ack 配置", () => {
	it("解析 ack 配置;未配置时为 undefined", () => {
		expect(parseConfig(baseConfig).ack).toBeUndefined();
		expect(
			parseConfig({ ...baseConfig, ack: { script: "/opt/ack.py", cluster: "c1", namespaces: ["acme-ai"] } }).ack,
		).toEqual({ script: "/opt/ack.py", cluster: "c1", namespaces: ["acme-ai"] });
	});

	it("缺少命名空间列表时加载期报错", () => {
		expect(() => parseConfig({ ...baseConfig, ack: { script: "/opt/ack.py", cluster: "c1" } })).toThrow("ack.namespaces");
	});
});
