/**
 * Mac 企业打包：把开源版 Mac 免费分发版（临时签名的 DMG）与企业的随包扩展、策略组合成企业 Mac 包，重新做临时签名，
 * 出 zip（首装与自动更新共用）与更新清单。Linux 与 macOS 都能跑，不改开源版程序（app.asar 原样）。
 * 用法：node scripts/package-enterprise-mac.mjs --dmg <免费分发版 DMG> --arch arm64|x64 --version <开源版本>
 *   <企业目录> <新输出目录> [--release <企业版本>] [--notes <更新说明文件>]
 * 要 7-Zip（7zz，解 DMG）与 rcodesign（临时签名），按 FLOWER_7ZIP、FLOWER_RCODESIGN 或 PATH 查找。
 * 用与载荷同一版本的打包工具：DMG 里没有构建标记，插件接口版本按工具自带的源码核对；--version 与 DMG 的版本要一致。
 * 输出 Flower-Desktop-<版本>-darwin-<架构>.zip 与 flower-desktop-update-darwin-<架构>.json（与 Windows 清单同目录发布）。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { macApplicationId } from "../workbench/desktop-update-macos.mjs";
import { versionPattern } from "../workbench/desktop-version.mjs";
import { policyFile } from "../workbench/enterprise-policy.mjs";
import { macExecutableArch } from "../workbench/mac-update-install.mjs";
import { pluginApiVersion } from "../workbench/plugin-manifest.mjs";
import { directory, enterpriseVersion, outputTarget, readEnterpriseSource } from "./package-enterprise.mjs";

const product = "Flower Desktop";
const buildMarker = "flower-desktop-build.json";
// Electron 按主包 CFBundleName 找「<名字> Helper*.app/Contents/MacOS/<同名>」，找不到就直接退出：这些名字一律不改。
const helpers = ["", " (GPU)", " (Renderer)", " (Plugin)"].map((suffix) => `${product} Helper${suffix}`);
const macIconLimit = 1024 * 1024;

/**
 * 默认工具：7-Zip 解 DMG（-snl 保留框架的符号链接），rcodesign 递归做临时签名（不给证书即临时签名）。
 * 测试可替换。
 */
const defaultTools = {
	extract: (dmg, into) => run(process.env.FLOWER_7ZIP || "7zz", ["x", "-snl", "-y", `-o${into}`, dmg]),
	sign: (app) => run(process.env.FLOWER_RCODESIGN || "rcodesign", ["sign", app]),
};

/** 跑外部命令，失败时带上它的错误输出。@param {string} command 命令 @param {string[]} args 参数 @returns {void} */
function run(command, args) {
	try {
		execFileSync(command, args, { stdio: ["ignore", "ignore", "pipe"], maxBuffer: 64 * 1024 * 1024 });
	} catch (error) {
		const output = error.stderr?.toString().trim().split("\n").slice(-5).join("\n");
		throw new Error(`${command} 失败：${output || error.message}`);
	}
}

const escapeXml = (value) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const unescapeXml = (value) => value.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
const plistKey = (key) => new RegExp(`(<key>${key}</key>\\s*<string>)([^<]*)(</string>)`, "g");

/** XML plist 里某个字符串键的值（要恰好出现一次）。@param {string} text plist @param {string} key 键 @returns {string} 值 */
function plistValue(text, key) {
	const matches = [...text.matchAll(plistKey(key))];
	assert.equal(matches.length, 1, `Info.plist 里的 ${key} 要恰好有一个`);
	return unescapeXml(matches[0][2]);
}

/** 改 XML plist 里某个字符串键的值（要恰好出现一次）。@param {string} text plist @param {string} key 键 @param {string} value 新值 @returns {string} 新 plist */
function withPlistValue(text, key, value) {
	plistValue(text, key);
	return text.replace(plistKey(key), (_match, open, _old, close) => `${open}${escapeXml(value)}${close}`);
}

/** 普通文件的 SHA-256。@param {string} path 路径 @returns {Promise<string>} 十六进制摘要 */
async function digest(path) {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) hash.update(chunk);
	return hash.digest("hex");
}

/** Helper 定位路径都在（改身份前后各查一次）。@param {string} contents 应用的 Contents 目录 @returns {Promise<void>} */
async function assertHelpers(contents) {
	for (const name of helpers) {
		const info = await lstat(join(contents, "Frameworks", `${name}.app`, "Contents", "MacOS", name)).catch(
			() => undefined,
		);
		assert(info?.isFile(), `开源 Mac 包缺少辅助程序 ${name}`);
	}
}

/**
 * 组合企业 Mac 包。失败时只删除本次创建的输出目录与临时目录。
 * @param {{dmg: string, arch: "arm64" | "x64", version: string, source: string, output: string, release?: string, notes?: string,
 *   tools?: {extract: (dmg: string, into: string) => unknown, sign: (app: string) => unknown}}} options
 *   免费分发版 DMG、架构、开源版本（与 DMG 一致）、企业目录、新输出目录；release 企业自己的版本（见 package-enterprise.mjs）；notes 更新说明；tools 解包与签名（测试可替换）
 * @returns {Promise<{version: string, policy: object, zip: string, manifest: string}>} 企业包的版本、规范化后的策略、zip 与清单路径
 */
export async function packageEnterpriseMac({
	dmg,
	arch,
	version,
	source,
	output,
	release,
	notes = "",
	tools = defaultTools,
}) {
	assert(arch === "arm64" || arch === "x64", "--arch 要是 arm64 或 x64");
	assert(versionPattern.test(version), "--version 要是开源发行版本（如 0.2.0 或 0.2.0-2）");
	const fullVersion = enterpriseVersion(release, version);
	assert(typeof notes === "string" && notes.length <= 4000, "更新说明限 4000 字符");
	const dmgPath = await realpath(resolve(dmg));
	assert((await lstat(dmgPath)).isFile(), `DMG 要是文件：${dmgPath}`);
	const sourceDir = await directory(resolve(source), "企业目录");
	const target = await outputTarget(output, [dmgPath, sourceDir]);
	const { extensions, text, policy } = await readEnterpriseSource(sourceDir, pluginApiVersion);
	const { name, formerNames, appId, macIcon, avatar } = policy.product;
	if (macIcon) {
		const info = await lstat(join(sourceDir, macIcon));
		assert(info.isFile() && info.size > 0 && info.size <= macIconLimit, `Mac 图标 ${macIcon} 要是不超过 1 MB 的文件`);
	}
	const platform = `darwin-${arch}`;

	await mkdir(target);
	let scratch;
	try {
		scratch = await mkdtemp(join(tmpdir(), "flower-mac-enterprise-"));
		const extracted = join(scratch, "dmg");
		await tools.extract(dmgPath, extracted);
		const apps = (await readdir(extracted)).filter((entry) => entry.endsWith(".app"));
		assert.deepEqual(apps, [`${product}.app`], "DMG 里要恰好有一个 Flower Desktop.app");
		// 外层目录名就是员工在「应用程序」里看到的名字；内部名字不变（见 helpers）。
		const app = join(scratch, `${name}.app`);
		await rename(join(extracted, apps[0]), app);
		const contents = join(app, "Contents");
		const resources = join(contents, "Resources");

		const infoPath = join(contents, "Info.plist");
		let info = await readFile(infoPath, "utf8");
		const openId = plistValue(info, "CFBundleIdentifier");
		assert(
			[macApplicationId("preview"), macApplicationId("stable")].includes(openId),
			`DMG 不是开源版 Mac 包（${openId}）`,
		);
		assert.equal(plistValue(info, "CFBundleShortVersionString"), version, "DMG 的版本与 --version 不一致");
		assert(
			plistValue(info, "CFBundleName") === product && plistValue(info, "CFBundleExecutable") === product,
			"DMG 里的应用名或可执行文件名不是 Flower Desktop",
		);
		assert.equal(await macExecutableArch(join(contents, "MacOS", product)), arch, `DMG 里的程序不是 ${arch}`);
		await assertHelpers(contents);
		for (const entry of [policyFile, "extensions", buildMarker])
			assert(!(await lstat(join(resources, entry)).catch(() => undefined)), `开源 Mac 包里已经有 ${entry}`);

		// 改身份：应用标识与显示名换成企业的；辅助程序的标识按开源前缀整体替换（.helper 后缀保留）。
		info = withPlistValue(info, "CFBundleIdentifier", appId);
		// 访达拿这里登记的名字和实际文件名比，相同才显示 InfoPlist.strings 里的产品名，不同就显示文件名。自动更新不改文件名：
		// 改过产品名时登记旧名，改名前装的文件名对得上，显示新名；新装的文件名本来就是新名。
		info = withPlistValue(info, "CFBundleDisplayName", formerNames?.[0] ?? name);
		// 访达「显示简介」里看到的版本：只写到第三段，同一个包转成稳定版后也对。程序自己不读它。
		info = withPlistValue(info, "CFBundleShortVersionString", fullVersion.split("-")[0]);
		await writeFile(infoPath, info);
		for (const helper of helpers) {
			const path = join(contents, "Frameworks", `${helper}.app`, "Contents", "Info.plist");
			const helperInfo = await readFile(path, "utf8");
			const id = plistValue(helperInfo, "CFBundleIdentifier");
			assert(id.startsWith(openId), `辅助程序 ${helper} 的标识不是开源前缀（${id}）`);
			await writeFile(path, withPlistValue(helperInfo, "CFBundleIdentifier", appId + id.slice(openId.length)));
		}
		// 菜单栏与 Dock 显示本地化的 CFBundleName：每种语言都放一份产品名（UTF-16 带 BOM，系统都认）。
		// Electron 找辅助程序读的是未本地化的 Info.plist，不受影响。
		const strings = Buffer.from(`﻿"CFBundleName" = "${name}";\n"CFBundleDisplayName" = "${name}";\n`, "utf16le");
		for (const entry of await readdir(resources))
			if (extname(entry) === ".lproj") await writeFile(join(resources, entry, "InfoPlist.strings"), strings);

		await writeFile(join(resources, policyFile), text);
		for (const { id } of extensions)
			await cp(join(sourceDir, "extensions", id), join(resources, "extensions", id), { recursive: true });
		if (avatar) await cp(join(sourceDir, avatar), join(resources, avatar));
		if (macIcon) {
			const iconFile = plistValue(info, "CFBundleIconFile");
			await cp(join(sourceDir, macIcon), join(resources, iconFile.endsWith(".icns") ? iconFile : `${iconFile}.icns`));
		}
		await writeFile(
			join(resources, buildMarker),
			JSON.stringify({
				product,
				platform,
				version: fullVersion,
				base: version,
				channel: "enterprise",
				pluginApiVersion,
				enterprise: { name, appId },
			}),
		);
		await assertHelpers(contents);
		// 改了包内文件，原来的临时签名已失效（带隔离属性打开时会报「已损坏」），整包重签。
		await tools.sign(app);

		const download = `Flower-Desktop-${fullVersion}-${platform}.zip`;
		const zip = join(target, download);
		execFileSync("python3", ["-I", fileURLToPath(new URL("./mac-archive.py", import.meta.url)), app, zip], {
			stdio: "inherit",
		});
		const manifest = join(target, `flower-desktop-update-${platform}.json`);
		const fields = {
			product,
			platform,
			version: fullVersion,
			download,
			size: (await stat(zip)).size,
			sha256: await digest(zip),
			notes,
			channel: "enterprise",
			enterprise: appId,
		};
		await writeFile(manifest, `${JSON.stringify(fields, null, 2)}\n`);
		return { version: fullVersion, policy, zip, manifest };
	} catch (error) {
		await rm(target, { recursive: true, force: true });
		throw error;
	} finally {
		if (scratch) await rm(scratch, { recursive: true, force: true });
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			dmg: { type: "string" },
			arch: { type: "string" },
			version: { type: "string" },
			release: { type: "string" },
			notes: { type: "string" },
		},
	});
	const [source, output, ...rest] = positionals;
	assert(
		values.dmg && values.arch && values.version && output && !rest.length,
		"用法：package-enterprise-mac.mjs --dmg <DMG> --arch arm64|x64 --version <开源版本> <企业目录> <新输出目录> [--release <企业版本>] [--notes <文件>]",
	);
	const result = await packageEnterpriseMac({
		dmg: values.dmg,
		arch: values.arch,
		version: values.version,
		source,
		output,
		release: values.release,
		notes: values.notes ? (await readFile(resolve(values.notes), "utf8")).trim() : "",
	});
	console.log(`企业 Mac 包 ${result.policy.product.name} ${result.version}（${values.arch}）已生成 ${resolve(output)}`);
}
