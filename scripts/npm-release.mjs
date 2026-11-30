import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { isolatedNpm, npm, reviewerClosure } from "./release-verify.mjs";

const exec = promisify(execFile);
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const publicRegistry = "https://registry.npmjs.org/";
const exactVersion = /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/;
// 与 Changesets 生成的 tag 一致，例如 @flower-ai/agent-runtime@0.3.0；只接受稳定版本。
const tagPattern = /^(@flower-ai\/[a-z0-9][a-z0-9._-]*)@([^@]+)$/;

/**
 * 解析发布 tag。
 * @param tag 形如 `@flower-ai/<包名>@<x.y.z>` 的 tag
 * @returns 包名与版本
 */
export function parseTag(tag) {
	const match = tagPattern.exec(tag ?? "");
	if (!match || !exactVersion.test(match[2])) {
		throw new Error(`tag 须为 @flower-ai/<包名>@<x.y.z>（只支持稳定版本），实际为 ${JSON.stringify(tag)}`);
	}
	return { name: match[1], version: match[2] };
}

/**
 * 访问工作区与 npm registry 的默认实现，测试可替换为同形对象。
 * @param options 仓库目录与查询 registry
 * @returns 工作区读取、已发布 integrity 与本地打包 integrity 三个方法
 */
export function createNpm({ cwd = repo, registry = publicRegistry } = {}) {
	return {
		async workspaces() {
			const { stdout } = await npm(["query", ".workspace", "--json"], { cwd });
			const entries = JSON.parse(stdout);
			return new Map(
				await Promise.all(
					entries.map(async ({ location }) => {
						const manifest = JSON.parse(await readFile(join(cwd, location, "package.json"), "utf8"));
						return [manifest.name, { location, manifest }];
					}),
				),
			);
		},
		async published(name, version) {
			let stdout;
			try {
				({ stdout } = await npm(["view", `${name}@${version}`, "dist.integrity", "--json", `--registry=${registry}`], {
					cwd,
				}));
			} catch (error) {
				// 包不存在时 npm 以 E404 失败；版本不存在时成功但无输出。
				if (/E404/.test(`${error.stdout}${error.stderr}`)) return undefined;
				throw error;
			}
			return stdout.trim() ? JSON.parse(stdout) : undefined;
		},
		async localIntegrity(name) {
			const { stdout } = await npm(["pack", "--dry-run", "--json", "--workspace", name], { cwd });
			const [packed] = JSON.parse(stdout);
			assert(packed?.integrity, `无法计算 ${name} 的本地打包 integrity`);
			return packed.integrity;
		},
	};
}

/**
 * 收集包的传递 `@flower-ai` 依赖及其要求的精确版本。
 * @param name 起始包
 * @param workspaces 工作区映射
 * @returns 依赖包名到版本的映射
 */
function flowerDependencies(name, workspaces) {
	const wanted = new Map();
	const pending = [name];
	while (pending.length) {
		const { manifest } = workspaces.get(pending.pop());
		const deps = { ...manifest.dependencies, ...manifest.optionalDependencies, ...manifest.peerDependencies };
		for (const [dep, version] of Object.entries(deps)) {
			if (!dep.startsWith("@flower-ai/") || wanted.has(dep)) continue;
			if (!exactVersion.test(version)) throw new Error(`${manifest.name} 对 ${dep} 须使用精确版本，实际为 ${version}`);
			if (!workspaces.has(dep)) throw new Error(`${manifest.name} 依赖的 ${dep} 不是本仓库工作区包`);
			wanted.set(dep, version);
			pending.push(dep);
		}
	}
	return wanted;
}

/**
 * 发布前校验：tag 与包版本一致、公开包、版本未发布、传递依赖已发布且与本地打包一致。
 * @param tag 发布 tag
 * @param registry 工作区与 registry 访问
 * @returns 包名、版本、工作区目录与是否在 Reviewer 依赖闭包内
 */
export async function check(tag, registry = createNpm()) {
	const { name, version } = parseTag(tag);
	const workspaces = await registry.workspaces();
	const target = workspaces.get(name);
	if (!target) throw new Error(`本仓库没有工作区包 ${name}`);
	const { manifest, location } = target;
	if (manifest.private) throw new Error(`${name} 是私有包，不发布到 npm`);
	if (manifest.publishConfig?.access !== "public") throw new Error(`${name} 未声明 publishConfig.access 为 public`);
	if (manifest.version !== version) {
		throw new Error(`tag 版本 ${version} 与 ${location}/package.json 中的 ${manifest.version} 不一致`);
	}
	if (await registry.published(name, version)) throw new Error(`${name}@${version} 已在 npm 上，不能重复发布`);
	for (const [dep, wanted] of flowerDependencies(name, workspaces)) {
		const local = workspaces.get(dep).manifest.version;
		if (local !== wanted) throw new Error(`${name} 依赖 ${dep}@${wanted}，但工作区中是 ${local}`);
		const remote = await registry.published(dep, wanted);
		if (!remote) throw new Error(`依赖 ${dep}@${wanted} 尚未发布到 npm，请先发布它`);
		// 用户安装时拿到的是 npm 上的依赖，内容必须就是本次构建和测试过的代码。
		if (remote !== (await registry.localIntegrity(dep))) {
			throw new Error(`依赖 ${dep}@${wanted} 在 npm 上的内容与本地打包不一致，请先为它升版并发布`);
		}
	}
	const manifests = new Map([...workspaces].map(([key, value]) => [key, value.manifest]));
	return { name, version, location, reviewerClosure: reviewerClosure(manifests).has(name) };
}

/**
 * 抽取包 CHANGELOG 中指定版本的段落。
 * @param changelog CHANGELOG 全文
 * @param version 版本号
 * @returns 去掉版本标题后的段落正文
 */
export function changelogSection(changelog, version) {
	const lines = changelog.split(/\r?\n/);
	const start = lines.findIndex((line) => line.trim() === `## ${version}`);
	if (start < 0) throw new Error(`CHANGELOG 中没有 ${version} 的段落`);
	const rest = lines.slice(start + 1);
	const end = rest.findIndex((line) => line.startsWith("## "));
	const body = (end < 0 ? rest : rest.slice(0, end)).join("\n").trim();
	if (!body) throw new Error(`CHANGELOG 中 ${version} 的段落为空`);
	return body;
}

async function exists(path) {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}

/**
 * 打包并试装要发布的包，把试装用的那份 tarball 写到 output。
 * @param tag 发布 tag
 * @param output tarball 输出路径
 */
async function pack(tag, output) {
	const registry = createNpm();
	const { name, version } = parseTag(tag);
	const workspaces = await registry.workspaces();
	const target = workspaces.get(name);
	if (!target) throw new Error(`本仓库没有工作区包 ${name}`);
	const manifests = new Map([...workspaces].map(([key, value]) => [key, value.manifest]));
	if (reviewerClosure(manifests).has(name)) {
		// Reviewer 闭包内的包随仓外合成评审一起试装，发布的就是评审用的原始 tarball。
		await exec(process.execPath, [join(repo, "scripts/release-verify.mjs"), "--export", name, output], {
			cwd: repo,
			maxBuffer: 16 * 1024 * 1024,
		}).then(({ stdout }) => process.stdout.write(stdout));
		return;
	}
	const directory = await mkdtemp(join(tmpdir(), "flower-npm-release-"));
	try {
		const { stdout } = await npm(["pack", "--json", "--pack-destination", directory, "--workspace", name], {
			cwd: repo,
		});
		const [{ filename, version: packed }] = JSON.parse(stdout);
		assert.equal(packed, version, `${name} 打包版本与 tag 不一致`);
		const tarball = join(directory, filename);
		const consumer = join(directory, "consumer");
		await mkdir(consumer);
		await writeFile(join(consumer, "package.json"), '{"name":"flower-npm-release-check","private":true}');
		// 依赖已由 check 确认在 npm 上；不导入入口，避免服务类包在试装时开始监听。
		await npm(["install", tarball, "--ignore-scripts"], await isolatedNpm(consumer, publicRegistry));
		const installed = join(consumer, "node_modules", name);
		const entries = [target.manifest.main, ...Object.values(target.manifest.bin ?? {})].filter(Boolean);
		for (const entry of entries) {
			if (!(await exists(join(installed, entry)))) throw new Error(`${name} 试装后缺少入口文件 ${entry}`);
		}
		await writeFile(output, await readFile(tarball), { flag: "wx" });
		console.log(`已保存试装通过的 ${name}@${version} 制品 ${resolve(output)}`);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

async function main() {
	const [command, tag, output] = process.argv.slice(2);
	if (command === "check" && tag) {
		const result = await check(tag);
		console.log(`发布前校验通过 ${result.name}@${result.version}（${result.location}）`);
		if (process.env.GITHUB_OUTPUT) {
			const lines = Object.entries(result).map(([key, value]) => `${key}=${value}`);
			await appendFile(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
		}
		return;
	}
	if (command === "pack" && tag && output) return pack(tag, output);
	if (command === "notes" && tag && output) {
		const { name, version } = parseTag(tag);
		const target = (await createNpm().workspaces()).get(name);
		if (!target) throw new Error(`本仓库没有工作区包 ${name}`);
		const changelog = await readFile(join(repo, target.location, "CHANGELOG.md"), "utf8");
		await writeFile(output, `${changelogSection(changelog, version)}\n`);
		console.log(`已抽取 ${name}@${version} 的变更说明 ${resolve(output)}`);
		return;
	}
	throw new Error("用法：npm-release.mjs check <tag> | pack <tag> <tarball 路径> | notes <tag> <输出文件>");
}

if (import.meta.main) {
	main().catch((error) => {
		console.error(error.message);
		if (error.stderr) console.error(String(error.stderr).trim());
		process.exitCode = 1;
	});
}
