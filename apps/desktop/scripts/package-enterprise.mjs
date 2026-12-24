/**
 * 企业打包：把开源版的 Windows 版本载荷、企业的随包扩展与策略组合成企业载荷，不改开源版程序。
 * 用法：npm run package:enterprise -w @flower-ai/flower-desktop -- <开源载荷目录> <企业目录> <新输出目录> [--dev]
 * --dev 打企业开发包：多放一个标记，允许打开开发者工具调试随包扩展（见 workbench/dev-package.mjs），不要发给员工。
 * 企业目录里放 enterprise.json、extensions/<id>/（与策略的 extensions 一一对应）和策略里的图标。
 * 之后照常用 release:windows 出企业便携包与更新清单，installer/build-windows.ps1 出企业安装器。
 * 用与载荷同一版本的打包工具：内置插件清单（扩展不能与之重名、哪些基础功能不能停用）按工具自带的源码核对。
 * 设计见任务 12-23-desktop-enterprise-ext 的 design.md 3.2。
 */
import assert from "node:assert/strict";
import { lstatSync } from "node:fs";
import { access, cp, lstat, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { devPackageFile } from "../workbench/dev-package.mjs";
import { builtinPlugins, parsePolicy, policyFile } from "../workbench/enterprise-policy.mjs";
import { apiProblem } from "../workbench/plugin-manifest.mjs";
import { readBundledExtensions } from "../workbench/plugin-store.mjs";
import { buildMarker, platform, product, releaseVersion } from "./windows-release-contract.mjs";
import { writeRuntime } from "./windows-runtime.mjs";

/** child 是否在 parent 里面（含相同）。@param {string} child 路径 @param {string} parent 路径 @returns {boolean} 是否 */
function within(child, parent) {
	const path = relative(parent, child);
	// 不同盘符时 relative 给出绝对路径，不算在里面。
	return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

/** 已有的普通目录的真实路径。@param {string} path 路径 @param {string} label 说明 @returns {Promise<string>} 真实路径 */
async function directory(path, label) {
	const info = await lstat(path).catch(() => undefined);
	assert(info?.isDirectory(), `${label}要是实际存在的目录：${path}`);
	return realpath(path);
}

/**
 * 组合企业载荷。失败时只删除本次创建的输出目录，不碰已有目录。
 * @param {{payload: string, source: string, output: string, dev?: boolean, runtime?: typeof writeRuntime}} options
 *   开源载荷目录、企业目录、新输出目录；dev 打开发包；runtime 改写可执行文件的图标与产品名（测试可替换）
 * @returns {Promise<{version: string, policy: object}>} 版本与规范化后的策略
 */
export async function packageEnterprise({ payload, source, output, dev = false, runtime = writeRuntime }) {
	const payloadDir = await directory(resolve(payload), "开源载荷");
	const sourceDir = await directory(resolve(source), "企业目录");
	const target = join(await realpath(dirname(resolve(output))), basename(resolve(output)));
	for (const input of [payloadDir, sourceDir])
		assert(!within(target, input) && !within(input, target), "输出目录要与开源载荷、企业目录互不包含");
	assert(
		await access(target).then(
			() => false,
			() => true,
		),
		`输出目录要是新目录：${target}`,
	);

	const marker = JSON.parse(await readFile(join(payloadDir, buildMarker), "utf8"));
	assert(
		marker?.product === product &&
			marker.platform === platform &&
			typeof marker.version === "string" &&
			releaseVersion.test(marker.version) &&
			marker.channel === "stable" &&
			typeof marker.pluginApiVersion === "string",
		"开源载荷的标记无效：要用 package:windows 生成的正式频道载荷",
	);
	for (const file of [`${product}.exe`, "resources/app.asar", "resources/flower.ico"]) {
		const info = await lstat(join(payloadDir, file)).catch(() => undefined);
		assert(info?.isFile() && info.size > 0, `开源载荷缺少 ${file}`);
	}
	for (const file of [`resources/${policyFile}`, "resources/extensions"])
		assert(
			await access(join(payloadDir, file)).then(
				() => false,
				() => true,
			),
			`开源载荷里已经有 ${file}`,
		);

	// 随包扩展：同受信扩展的启动校验（清单、链接、限额、不与内置重名），插件接口版本按载荷的核对。
	const builtins = builtinPlugins(fileURLToPath(new URL("../workbench/ui/plugins/", import.meta.url)));
	const extensions = await readBundledExtensions(join(sourceDir, "extensions"), builtins.keys());
	for (const entry of extensions) {
		assert(!entry.error, `扩展 ${entry.id}：${entry.error}`);
		const problem = apiProblem(entry.manifest.flower, marker.pluginApiVersion);
		assert(!problem, `扩展 ${entry.id}：${problem}`);
	}
	const text = await readFile(join(sourceDir, policyFile), "utf8");
	let policy;
	try {
		policy = parsePolicy(text, {
			extensions: extensions.map(({ id }) => id),
			builtins,
			hasIcon: (name) => lstatSync(join(sourceDir, name), { throwIfNoEntry: false })?.isFile() === true,
		});
	} catch (error) {
		throw new Error(`${join(sourceDir, policyFile)} 无效：${error.message}`);
	}

	await mkdir(target);
	try {
		await cp(payloadDir, target, { recursive: true });
		const resources = join(target, "resources");
		await writeFile(join(resources, policyFile), text);
		for (const { id } of extensions)
			await cp(join(sourceDir, "extensions", id), join(resources, "extensions", id), { recursive: true });
		if (policy.product.icon) await cp(join(sourceDir, policy.product.icon), join(resources, "flower.ico"));
		if (dev) await writeFile(join(resources, devPackageFile), "企业开发包：允许打开开发者工具，不要发给员工。\n");
		// 运行文件的图标与版本信息里的产品名换成企业的；文件名不变（启动器与更新安装按它找程序）。
		const exe = join(target, `${product}.exe`);
		await runtime(exe, exe, {
			icon: join(resources, "flower.ico"),
			product: policy.product.name,
			version: marker.version,
		});
		// product 仍是内部产品标识；频道与应用标识让启动器、更新安装与安装器认出这是哪个企业包。
		await writeFile(
			join(target, buildMarker),
			JSON.stringify({
				product,
				platform,
				version: marker.version,
				channel: "enterprise",
				pluginApiVersion: marker.pluginApiVersion,
				enterprise: { name: policy.product.name, appId: policy.product.appId },
			}),
		);
	} catch (error) {
		await rm(target, { recursive: true, force: true });
		throw error;
	}
	return { version: marker.version, policy };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const args = process.argv.slice(2);
	const dev = args.includes("--dev");
	const [payload, source, output, ...rest] = args.filter((arg) => arg !== "--dev");
	assert(output && !rest.length, "用法：package:enterprise -- <开源载荷目录> <企业目录> <新输出目录> [--dev]");
	const { version, policy } = await packageEnterprise({ payload, source, output, dev });
	console.log(`企业${dev ? "开发包" : "载荷"} ${policy.product.name} ${version} 已生成 ${resolve(output)}`);
}
