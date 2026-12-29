/**
 * 企业打包：把开源版的 Windows 版本载荷、企业的随包扩展与策略组合成企业载荷，不改开源版程序。
 * 用法：npm run package:enterprise -w @flower-ai/flower-desktop -- <开源载荷目录> <企业目录> <新输出目录> [--dev] [--release <企业版本>]
 * --dev 打企业开发包：多放一个标记，允许打开开发者工具调试随包扩展（见 workbench/dev-package.mjs），不要发给员工。
 * --release 企业自己的版本，与开源版本无关：1.0.0-beta.2 是 1.0.0 的第 2 个测试版，也可以直接写包里的样子 1.0.0-2。
 *   不给时与开源版本相同。安装器与自动更新按它比新旧，每次发出去的都要比上一次大。
 * 企业目录里放 enterprise.json、extensions/<id>/（与策略的 extensions 一一对应）和策略里的图标、助手头像与安装界面图片。
 * 之后照常用 release:windows 出企业便携包与更新清单，installer/build-windows.ps1 出企业安装器。
 * 用与载荷同一版本的打包工具：内置插件清单（扩展不能与之重名、哪些基础功能不能停用）按工具自带的源码核对。
 * 设计见任务 12-23-desktop-enterprise-ext 的 design.md 3.2。
 */
import assert from "node:assert/strict";
import { lstatSync } from "node:fs";
import { access, cp, lstat, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { newerVersion, parseLabel } from "../workbench/desktop-version.mjs";
import { devPackageFile } from "../workbench/dev-package.mjs";
import {
	builtinPlugins,
	checkInstallerCover,
	installerCoverFile,
	parsePolicy,
	policyBuiltinApi,
	policyFieldApi,
	policyFile,
	readAvatar,
} from "../workbench/enterprise-policy.mjs";
import { apiProblem } from "../workbench/plugin-manifest.mjs";
import { readBundledExtensions } from "../workbench/plugin-store.mjs";
import { buildMarker, platform, product, versionPattern } from "./windows-release-contract.mjs";
import { writeRuntime } from "./windows-runtime.mjs";

/**
 * 企业包的版本。
 * @param {string} [release] 企业给的版本，两种写法都收 @param {string} base 开源版本
 * @returns {string} 包里的版本；没给时与开源版本相同
 */
export function enterpriseVersion(release, base) {
	if (release === undefined) return base;
	// 更早的程序只认和自己相同的版本，打出来的包认不出自己装在哪，再也收不到更新。
	assert(!newerVersion("0.2.0", base), `开源 ${base} 还不支持企业自己的版本号，要 0.2.0 起的载荷`);
	const version = parseLabel(release) ?? release;
	assert(versionPattern.test(version), "企业版本要写成 1.0.0-beta.2（或包里的 1.0.0-2）");
	return version;
}

/** child 是否在 parent 里面（含相同）。@param {string} child 路径 @param {string} parent 路径 @returns {boolean} 是否 */
function within(child, parent) {
	const path = relative(parent, child);
	// 不同盘符时 relative 给出绝对路径，不算在里面。
	return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

/** 已有的普通目录的真实路径。@param {string} path 路径 @param {string} label 说明 @returns {Promise<string>} 真实路径 */
export async function directory(path, label) {
	const info = await lstat(path).catch(() => undefined);
	assert(info?.isDirectory(), `${label}要是实际存在的目录：${path}`);
	return realpath(path);
}

/**
 * 新输出目录的完整路径：上级目录要已存在，自己不能已存在，也不能与输入目录互相包含。
 * @param {string} output 输出目录 @param {string[]} inputs 输入目录（真实路径）
 * @returns {Promise<string>} 输出目录
 */
export async function outputTarget(output, inputs) {
	const target = join(await realpath(dirname(resolve(output))), basename(resolve(output)));
	for (const input of inputs)
		assert(!within(target, input) && !within(input, target), "输出目录要与开源载荷、企业目录互不包含");
	assert(
		await access(target).then(
			() => false,
			() => true,
		),
		`输出目录要是新目录：${target}`,
	);
	return target;
}

/**
 * 校验企业目录（Windows 与 Mac 企业打包共用）：随包扩展同受信扩展的启动校验（清单、链接、限额、不与内置重名），
 * 插件接口版本按载荷的核对；策略与头像同启动时的检查，安装界面图片在这里检查。
 * @param {string} sourceDir 企业目录（真实路径） @param {string} pluginApiVersion 载荷的插件接口版本
 * @returns {Promise<{extensions: object[], text: string, policy: object}>} 随包扩展、策略原文与规范化后的策略
 */
export async function readEnterpriseSource(sourceDir, pluginApiVersion) {
	const builtins = builtinPlugins(fileURLToPath(new URL("../workbench/ui/plugins/", import.meta.url)));
	const extensions = await readBundledExtensions(join(sourceDir, "extensions"), builtins.keys());
	for (const entry of extensions) {
		assert(!entry.error, `扩展 ${entry.id}：${entry.error}`);
		const problem = apiProblem(entry.manifest.flower, pluginApiVersion);
		assert(!problem, `扩展 ${entry.id}：${problem}`);
	}
	const text = await readFile(join(sourceDir, policyFile), "utf8");
	let policy;
	try {
		policy = parsePolicy(text, {
			extensions: extensions.map(({ id }) => id),
			builtins,
			hasFile: (name) => lstatSync(join(sourceDir, name), { throwIfNoEntry: false })?.isFile() === true,
		});
		// 头像与启动时同一套检查（类型、大小、不经过链接），不合格的不打进包里。
		if (policy.product.avatar) readAvatar(sourceDir, policy.product.avatar);
		if (policy.installer?.cover) checkInstallerCover(sourceDir, policy.installer.cover);
	} catch (error) {
		throw new Error(`${join(sourceDir, policyFile)} 无效：${error.message}`);
	}
	const written = JSON.parse(text);
	for (const [field, wanted] of Object.entries(policyFieldApi))
		assert(
			field.split(".").reduce((at, key) => at?.[key], written) === undefined || !apiProblem(wanted, pluginApiVersion),
			`策略字段 ${field} 要用插件接口 ${wanted} 起的开源载荷，这份载荷是 ${pluginApiVersion}`,
		);
	for (const [id, wanted] of Object.entries(policyBuiltinApi))
		assert(
			![...policy.builtins.enabled, ...policy.builtins.disabled].includes(id) || !apiProblem(wanted, pluginApiVersion),
			`策略 builtins 里的 ${id} 要用插件接口 ${wanted} 起的开源载荷，这份载荷是 ${pluginApiVersion}`,
		);
	return { extensions, text, policy };
}

/**
 * 组合企业载荷。失败时只删除本次创建的输出目录，不碰已有目录。
 * @param {{payload: string, source: string, output: string, dev?: boolean, release?: string, runtime?: typeof writeRuntime}} options
 *   开源载荷目录、企业目录、新输出目录；dev 打开发包；release 企业自己的版本，不给时与开源版本相同；runtime 改写可执行文件的图标与产品名（测试可替换）
 * @returns {Promise<{version: string, policy: object}>} 企业包的版本与规范化后的策略
 */
export async function packageEnterprise({ payload, source, output, dev = false, release, runtime = writeRuntime }) {
	const payloadDir = await directory(resolve(payload), "开源载荷");
	const sourceDir = await directory(resolve(source), "企业目录");
	const target = await outputTarget(output, [payloadDir, sourceDir]);

	const marker = JSON.parse(await readFile(join(payloadDir, buildMarker), "utf8"));
	assert(
		marker?.product === product &&
			marker.platform === platform &&
			typeof marker.version === "string" &&
			versionPattern.test(marker.version) &&
			marker.channel === "stable" &&
			typeof marker.pluginApiVersion === "string",
		"开源载荷的标记无效：要用 package:windows 生成的正式频道载荷",
	);
	const version = enterpriseVersion(release, marker.version);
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

	const { extensions, text, policy } = await readEnterpriseSource(sourceDir, marker.pluginApiVersion);

	await mkdir(target);
	try {
		await cp(payloadDir, target, { recursive: true });
		const resources = join(target, "resources");
		await writeFile(join(resources, policyFile), text);
		for (const { id } of extensions)
			await cp(join(sourceDir, "extensions", id), join(resources, "extensions", id), { recursive: true });
		if (policy.product.icon) await cp(join(sourceDir, policy.product.icon), join(resources, "flower.ico"));
		// 头像与 enterprise.json 放在一起：启动时按策略目录读取（开发时同 FLOWER_ENTERPRISE_DIR）。
		if (policy.product.avatar) await cp(join(sourceDir, policy.product.avatar), join(resources, policy.product.avatar));
		// 安装器只拿得到便携包，左侧图随载荷带过去，用固定文件名。
		if (policy.installer?.cover) await cp(join(sourceDir, policy.installer.cover), join(resources, installerCoverFile));
		if (dev) await writeFile(join(resources, devPackageFile), "企业开发包：允许打开开发者工具，不要发给员工。\n");
		// 运行文件的图标与版本信息里的产品名换成企业的；文件名不变（启动器与更新安装按它找程序）。
		const exe = join(target, `${product}.exe`);
		await runtime(exe, exe, {
			icon: join(resources, "flower.ico"),
			product: policy.product.name,
			version,
		});
		// product 仍是内部产品标识；频道与应用标识让启动器、更新安装与安装器认出这是哪个企业包。
		await writeFile(
			join(target, buildMarker),
			JSON.stringify({
				product,
				platform,
				version,
				// 所用的开源版本：程序启动时据此认出这份标记是和它一起打包的。
				base: marker.version,
				channel: "enterprise",
				pluginApiVersion: marker.pluginApiVersion,
				enterprise: { name: policy.product.name, appId: policy.product.appId },
			}),
		);
	} catch (error) {
		await rm(target, { recursive: true, force: true });
		throw error;
	}
	return { version, policy };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: { dev: { type: "boolean", default: false }, release: { type: "string" } },
	});
	const [payload, source, output, ...rest] = positionals;
	assert(
		output && !rest.length,
		"用法：package:enterprise -- <开源载荷目录> <企业目录> <新输出目录> [--dev] [--release <企业版本>]",
	);
	const { version, policy } = await packageEnterprise({ payload, source, output, ...values });
	console.log(`企业${values.dev ? "开发包" : "载荷"} ${policy.product.name} ${version} 已生成 ${resolve(output)}`);
}
