/**
 * ack.ts 单元测试
 *
 * 覆盖:命名空间 / 资源类型 / 资源名白名单校验、ack.py 调用参数与环境变量裁剪、
 * 凭据类值打码(键名、挂成文件的配置、嵌套 JSON)、超时中断信号、输出截断、配置解析。
 */

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type CommandRunner, createAckReader, maskSensitive, runCommand } from "../ack.js";
import { type AckConfig, parseConfig } from "../config.js";
import { baseConfig } from "./fixtures.js";

const ack: AckConfig = { script: "/opt/ack.py", cluster: "c1", namespaces: ["xhgj-sprite", "xhgj-ai"] };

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
				namespace: "xhgj-sprite",
				resource: "deployments",
				name: "xiaoxian-chat-service",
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
			"xhgj-sprite",
			"--resource",
			"deployments",
			"--name",
			"xiaoxian-chat-service",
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

	it("不传资源名时列出整个命名空间", async () => {
		const { calls, run } = fakeRun("[]");
		await createAckReader(() => ack, run).get({ namespace: "xhgj-ai", resource: "pods" });
		expect(calls[0]?.args).not.toContain("--name");
	});

	it.each([
		[{ namespace: "kube-system", resource: "pods" }, "不在允许范围内"],
		[{ namespace: "xhgj-ai", resource: "secrets" }, "不支持的资源类型"],
		[{ namespace: "xhgj-ai", resource: "pods", name: "a; rm -rf /" }, "资源名不合法"],
	])("越出白名单的查询直接拒绝,不执行命令:%o", async (query, message) => {
		const { calls, run } = fakeRun("{}");
		await expect(createAckReader(() => ack, run).get(query)).rejects.toThrow(message);
		expect(calls).toHaveLength(0);
	});

	it("未配置 ack 时拒绝", async () => {
		const { run } = fakeRun("{}");
		await expect(createAckReader(() => undefined, run).get({ namespace: "xhgj-ai", resource: "pods" })).rejects.toThrow(
			"未配置",
		);
	});

	it("输出不是 JSON 时报错", async () => {
		const { run } = fakeRun("Traceback ...");
		await expect(createAckReader(() => ack, run).get({ namespace: "xhgj-ai", resource: "pods" })).rejects.toThrow(
			"合法 JSON",
		);
	});

	it("输出过长时截断并提示带资源名查询", async () => {
		const { run } = fakeRun(JSON.stringify({ items: "x".repeat(70_000) }));
		const text = await createAckReader(() => ack, run).get({ namespace: "xhgj-ai", resource: "pods" });
		expect(text.length).toBeLessThan(61_000);
		expect(text).toContain("请带上资源名");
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
			parseConfig({ ...baseConfig, ack: { script: "/opt/ack.py", cluster: "c1", namespaces: ["xhgj-ai"] } }).ack,
		).toEqual({ script: "/opt/ack.py", cluster: "c1", namespaces: ["xhgj-ai"] });
	});

	it("缺少命名空间列表时加载期报错", () => {
		expect(() => parseConfig({ ...baseConfig, ack: { script: "/opt/ack.py", cluster: "c1" } })).toThrow("ack.namespaces");
	});
});
