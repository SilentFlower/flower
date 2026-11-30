import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { changelogSection, check, createNpm, parseTag } from "./npm-release.mjs";
import { startRegistry } from "./release-verify.mjs";

const exec = promisify(execFile);
const core = "@flower-ai/agent-runtime";
const reviewer = "@flower-ai/flower-code-reviewer";
const telemetry = "@flower-ai/flower-telemetry";

function workspace(name, version, extra = {}) {
	return [
		name,
		{
			location: `packages/${name.split("/")[1]}`,
			manifest: { name, version, publishConfig: { access: "public" }, ...extra },
		},
	];
}

/** 受控的工作区与 registry：published 记录 npm 上已有版本的 integrity，local 记录本地打包 integrity。 */
function fakeRegistry({ overrides = {}, published = {}, local = {} } = {}) {
	const entries = new Map([
		workspace(core, "0.3.0"),
		workspace(telemetry, "0.1.0"),
		workspace(reviewer, "0.1.2", { dependencies: { [core]: "0.3.0", [telemetry]: "0.1.0" } }),
		workspace("@flower-ai/flower-desktop", "0.1.2", { private: true, publishConfig: undefined }),
	]);
	for (const [name, manifest] of Object.entries(overrides)) {
		const [, value] = workspace(name, manifest.version, manifest);
		entries.set(name, value);
	}
	return {
		async workspaces() {
			return entries;
		},
		async published(name, version) {
			return published[`${name}@${version}`];
		},
		async localIntegrity(name) {
			return local[name];
		},
	};
}

test("解析发布 tag", () => {
	assert.deepEqual(parseTag("@flower-ai/agent-runtime@0.3.0"), { name: core, version: "0.3.0" });
	for (const tag of [
		"agent-runtime@0.3.0",
		"@flower-ai/agent-runtime@0.3.0-beta.1",
		"@flower-ai/agent-runtime@01.2.3",
		"@flower-ai/agent-runtime",
		"v0.3.0",
		undefined,
	]) {
		assert.throws(() => parseTag(tag), /tag 须为 @flower-ai\/<包名>@<x\.y\.z>/, String(tag));
	}
});

test("发布前校验", async (t) => {
	await t.test("未发布的核心通过，并识别在 Reviewer 闭包内", async () => {
		assert.deepEqual(await check(`${core}@0.3.0`, fakeRegistry()), {
			name: core,
			version: "0.3.0",
			location: "packages/agent-runtime",
			reviewerClosure: true,
		});
	});

	await t.test("依赖均已发布且与本地一致时 Reviewer 通过", async () => {
		const registry = fakeRegistry({
			published: { [`${core}@0.3.0`]: "sha512-core", [`${telemetry}@0.1.0`]: "sha512-telemetry" },
			local: { [core]: "sha512-core", [telemetry]: "sha512-telemetry" },
		});
		assert.equal((await check(`${reviewer}@0.1.2`, registry)).name, reviewer);
	});

	for (const [name, tag, registry, message] of [
		["工作区不存在", "@flower-ai/missing@1.0.0", fakeRegistry(), /本仓库没有工作区包 @flower-ai\/missing/],
		["私有包", "@flower-ai/flower-desktop@0.1.2", fakeRegistry(), /是私有包/],
		[
			"未声明公开发布",
			`${core}@0.3.0`,
			fakeRegistry({ overrides: { [core]: { version: "0.3.0", publishConfig: undefined } } }),
			/未声明 publishConfig\.access 为 public/,
		],
		[
			"tag 与包版本不一致",
			`${core}@0.3.1`,
			fakeRegistry(),
			/tag 版本 0\.3\.1 与 packages\/agent-runtime\/package\.json 中的 0\.3\.0 不一致/,
		],
		[
			"版本已发布",
			`${core}@0.3.0`,
			fakeRegistry({ published: { [`${core}@0.3.0`]: "sha512-core" } }),
			/已在 npm 上，不能重复发布/,
		],
		[
			"依赖未发布",
			`${reviewer}@0.1.2`,
			fakeRegistry({ published: { [`${core}@0.3.0`]: "sha512-core" }, local: { [core]: "sha512-core" } }),
			/依赖 @flower-ai\/flower-telemetry@0\.1\.0 尚未发布到 npm，请先发布它/,
		],
		[
			"依赖内容与本地打包不一致",
			`${reviewer}@0.1.2`,
			fakeRegistry({
				published: { [`${core}@0.3.0`]: "sha512-core", [`${telemetry}@0.1.0`]: "sha512-old" },
				local: { [core]: "sha512-core", [telemetry]: "sha512-new" },
			}),
			/依赖 @flower-ai\/flower-telemetry@0\.1\.0 在 npm 上的内容与本地打包不一致，请先为它升版并发布/,
		],
		[
			"依赖使用范围版本",
			`${reviewer}@0.1.2`,
			fakeRegistry({ overrides: { [reviewer]: { version: "0.1.2", dependencies: { [core]: "^0.3.0" } } } }),
			/对 @flower-ai\/agent-runtime 须使用精确版本/,
		],
		[
			"依赖版本与工作区不一致",
			`${reviewer}@0.1.2`,
			fakeRegistry({ overrides: { [reviewer]: { version: "0.1.2", dependencies: { [core]: "0.2.0" } } } }),
			/依赖 @flower-ai\/agent-runtime@0\.2\.0，但工作区中是 0\.3\.0/,
		],
	]) {
		await t.test(`${name}时不发布`, async () => {
			await assert.rejects(check(tag, registry), message);
		});
	}
});

test("从真实 npm 读取已发布版本的 integrity", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-npm-release-test-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const manifest = { name: core, version: "3.2.1" };
	await writeFile(join(root, "package.json"), JSON.stringify(manifest));
	const { stdout } = await exec("npm", ["pack", "--json"], { cwd: root });
	const [{ filename, integrity, shasum }] = JSON.parse(stdout);
	const { registry, close } = await startRegistry([
		{ manifest, integrity, shasum, bytes: await readFile(join(root, filename)) },
	]);
	t.after(close);
	const npm = createNpm({ cwd: root, registry });
	assert.equal(await npm.published(core, "3.2.1"), integrity);
	assert.equal(await npm.published(core, "3.2.2"), undefined);
	assert.equal(await npm.published("@flower-ai/missing", "1.0.0"), undefined);
});

test("抽取 CHANGELOG 段落", () => {
	const changelog = "# pkg\n\n## 0.3.0\n\n### Minor Changes\n\n- 子代理\n\n## 0.2.0\n\n- 附件\n";
	assert.equal(changelogSection(changelog, "0.3.0"), "### Minor Changes\n\n- 子代理");
	assert.equal(changelogSection(changelog, "0.2.0"), "- 附件");
	assert.throws(() => changelogSection(changelog, "0.4.0"), /CHANGELOG 中没有 0\.4\.0 的段落/);
	assert.throws(() => changelogSection("## 0.1.0\n\n## 0.0.9\n- x\n", "0.1.0"), /段落为空/);
});
