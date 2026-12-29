/**
 * 打一个架构的 Mac 包。原生组件都是 npm 上现成的，不用编译，打包的机器不必与目标架构相同。
 * - macOS：DMG、更新 ZIP 与更新清单；配了证书时正式签名并公证。
 * - Linux（WSL）：更新 ZIP 与更新清单，只做临时签名（rcodesign，按 FLOWER_RCODESIGN 或 PATH 查找），不出 DMG。
 * 真正启动应用的验收仍要在对应架构的 Mac 上跑 testing/verify-macos-release.mjs。
 * 用法：node scripts/release-macos.mjs --version <版本> --arch arm64|x64 --output <全新绝对目录> [--notes <文件>] [--qa-source <地址>] [--electron-zips <目录>]
 * --electron-zips 放着核对过校验和的 electron-v<版本>-darwin-<架构>.zip；没给时由打包工具从 GitHub 下载。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	access,
	chmod,
	cp,
	mkdir,
	mkdtemp,
	open,
	readdir,
	readFile,
	rename,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { packager } from "@electron/packager";
import { changelogText, readNotes } from "../workbench/changelog.mjs";
import {
	macApplicationId,
	macReleaseFeed,
	macReleaseNames,
	macUpdateChannel,
} from "../workbench/desktop-update-macos.mjs";
import { macExecutableArch } from "../workbench/mac-update-install.mjs";
import { macSigningPolicy } from "./macos-signing.mjs";
import { monacoResources, pruneMonaco } from "./monaco-runtime.mjs";

const { values } = parseArgs({
	options: {
		version: { type: "string" },
		arch: { type: "string" },
		output: { type: "string" },
		notes: { type: "string" },
		"electron-zips": { type: "string" },
		"qa-source": { type: "string" },
	},
});
const { version, arch, output } = values;
const names = macReleaseNames(version, arch);
assert(output && isAbsolute(output), "请指定 --output <全新绝对目录>。");
const onMac = process.platform === "darwin";
assert(onMac || process.platform === "linux", "Mac 包要在 macOS 或 Linux（WSL）上打。");

const qa = values["qa-source"];
const { id, signing, notarize } = macSigningPolicy(process.env, qa !== undefined);
assert(onMac || !signing, "正式签名与公证只能在 macOS 上做。");
const {
	MAC_CERTIFICATE_P12: certificate,
	MAC_CERTIFICATE_PASSWORD: certificatePassword,
	APPLE_ID: appleId,
	APPLE_APP_SPECIFIC_PASSWORD: applePassword,
	APPLE_TEAM_ID: team,
} = process.env;
const channel = { id, arch, ...(qa && { manifestUrl: qa }) };
macUpdateChannel(channel, arch);

const product = "Flower Desktop";
const desktop = fileURLToPath(new URL("../", import.meta.url));
const repo = resolve(desktop, "../..");
const runtime = join(repo, "packages", "agent-runtime");
const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
const notes = values.notes ? await readFile(values.notes, "utf8") : "";
const application = await readJson(join(desktop, "package.json"));
const { electronVersion } = application.config;
const lock = await readJson(join(repo, "package-lock.json"));
await access(join(runtime, "dist", "index.js"));

const run = (command, args, cwd) => execFileSync(command, args, { cwd, stdio: "inherit" });
function secureRun(label, command, args) {
	try {
		return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	} catch {
		// 凭据可能出现在子进程异常的命令参数里，统一输出无凭据的错误。
		throw new Error(label);
	}
}

/**
 * 把 app.asar 的校验摘要写进 Electron 主框架，应用被改动过就不启动。打包工具只在 macOS 上写（要重新签名），这里随后会整包重签。
 * 算法与位置同 @electron/packager 的 setIntegrityDigest：标记之后依次是「已启用」、版本 1 与摘要。
 * @param {string} app 应用目录 @returns {Promise<void>}
 */
async function embedIntegrityDigest(app) {
	const info = await readFile(join(app, "Contents", "Info.plist"), "utf8");
	const entry =
		/<key>ElectronAsarIntegrity<\/key>\s*<dict>\s*<key>([^<]+)<\/key>\s*<dict>\s*<key>algorithm<\/key>\s*<string>([^<]+)<\/string>\s*<key>hash<\/key>\s*<string>([^<]+)<\/string>\s*<\/dict>\s*<\/dict>/.exec(
			info,
		);
	assert(entry, "Info.plist 里没有 app.asar 的校验信息。");
	const digest = createHash("sha256").update(entry.slice(1).join("")).digest();
	const marker = Buffer.from("AGbevlPCksUGKNL8TSn7wGmJEuJsXb2A");
	const path = join(
		app,
		"Contents",
		"Frameworks",
		"Electron Framework.framework",
		"Versions",
		"A",
		"Electron Framework",
	);
	const binary = await readFile(path);
	const at = binary.indexOf(marker);
	assert(at > 0 && binary.indexOf(marker, at + 1) < 0, "Electron 主框架里要恰好有一处摘要标记。");
	const file = await open(path, "r+");
	try {
		await file.write(Buffer.concat([Buffer.from([1, 1]), digest]), 0, 34, at + marker.length);
	} finally {
		await file.close();
	}
}

await mkdir(dirname(output), { recursive: true });
await mkdir(output);
let scratch;
let keychain;
try {
	scratch = await mkdtemp(join(tmpdir(), "flower-mac-release-"));
	const install = join(scratch, "install");
	await mkdir(install);
	for (const file of ["package.json", "package-lock.json", ".npmrc"]) {
		await cp(join(repo, file), join(install, file));
	}
	for (const path of Object.keys(lock.packages).filter((item) => /^(apps|packages)\/[^/]+$/.test(item))) {
		await mkdir(join(install, path), { recursive: true });
		await cp(join(repo, path, "package.json"), join(install, path, "package.json"));
	}
	run(
		"npm",
		[
			"ci",
			"--workspace",
			"@flower-ai/flower-desktop",
			"--omit=dev",
			"--ignore-scripts",
			"--bin-links=false",
			"--no-audit",
			"--no-fund",
			"--prefer-offline",
			// 原生组件按目标架构取，不看打包的机器。
			"--os=darwin",
			`--cpu=${arch}`,
		],
		install,
	);

	const modules = join(install, "node_modules");
	const ptyTarget = `darwin-${arch}`;
	const ptyRelative = `node_modules/node-pty/prebuilds/${ptyTarget}`;
	const prebuilds = join(modules, "node-pty", "prebuilds");
	for (const name of await readdir(prebuilds)) {
		if (name !== ptyTarget) await rm(join(prebuilds, name), { recursive: true });
	}
	const pty = join(prebuilds, ptyTarget);
	await chmod(join(pty, "spawn-helper"), 0o755);
	for (const name of ["pty.node", "spawn-helper"]) {
		assert.equal(await macExecutableArch(join(pty, name)), arch, `${name} 不是 ${arch}`);
	}

	// 操作电脑的驱动要成套：本架构的动态库、它自带的 Node 桥、许可说明与桥的脚本部分。
	const computerNative = `@trycua/cua-driver-darwin-${arch}`;
	const computerFiles = [
		"@trycua/cua-driver/dist/index.js",
		`${computerNative}/libcua_driver_sdk.dylib`,
		`${computerNative}/cua_driver_node_runtime.node`,
		`${computerNative}/node-runtime-NOTICE.md`,
		"@ubjs/core/package.json",
		"@ubjs/node/typescript/dist/resolve-lib.js",
	];
	for (const file of computerFiles) await access(join(modules, file));
	for (const name of ["libcua_driver_sdk.dylib", "cua_driver_node_runtime.node"]) {
		assert.equal(await macExecutableArch(join(modules, computerNative, name)), arch, `${name} 不是 ${arch}`);
	}
	// 驱动只加载自带的桥（按 Electron 的内存限制改过），上游的原生件用不到。
	await rm(join(modules, "@ubjs", `node-darwin-${arch}`), { recursive: true, force: true });

	const runtimeFiles = {
		// Chromium 使用阅读器入口，Node 工作者使用 legacy 入口提取附件文字。
		"pdfjs-dist": [
			"LICENSE",
			"package.json",
			"build/pdf.mjs",
			"build/pdf.worker.mjs",
			"legacy/build/pdf.mjs",
			"legacy/build/pdf.worker.mjs",
			"cmaps",
			"iccs",
			"standard_fonts",
			"wasm",
		],
		// 渲染层加载压缩脚本、样式与字体，会话导出由 Main 导入同一脚本；命令行与源码不进安装包。
		katex: ["LICENSE", "package.json", "dist/katex.min.js", "dist/katex.min.css", "dist/fonts"],
		// 渲染层加载浏览器包与两个语言文件，Main 导入同一浏览器包并注册 ES 版语言文件；其余语言与主题不使用。
		"@highlightjs/cdn-assets": [
			"LICENSE",
			"package.json",
			"highlight.min.js",
			"languages/powershell.min.js",
			"languages/dos.min.js",
			"es/package.json",
			"es/languages/powershell.min.js",
			"es/languages/dos.min.js",
		],
		// 右栏源码与差异查看页加载 AMD 压缩构建，语言包与后台线程由 pruneMonaco 裁剪和核对。
		"monaco-editor": monacoResources,
	};
	// 只保留运行时加载的文件，缺失任一文件时 cp 报错，打包失败。
	for (const [name, resources] of Object.entries(runtimeFiles)) {
		const target = join(modules, name);
		const source = join(scratch, name);
		await mkdir(dirname(source), { recursive: true });
		await rename(target, source);
		for (const resource of resources) {
			await cp(join(source, resource), join(target, resource), { recursive: true });
		}
	}
	await pruneMonaco(modules, lock, join(desktop, "workbench", "ui", "code-viewer.js"));
	const nativeCanvas = ["@napi-rs/canvas", `@napi-rs/canvas-darwin-${arch}`];
	const sharedCanvas = Object.entries(lock.packages).some(
		([path, pkg]) =>
			path !== "node_modules/pdfjs-dist" &&
			path !== "node_modules/@napi-rs/canvas" &&
			nativeCanvas.some(
				(name) => pkg.dependencies?.[name] || pkg.optionalDependencies?.[name] || pkg.peerDependencies?.[name],
			),
	);
	if (!sharedCanvas) {
		for (const name of nativeCanvas) await rm(join(modules, name), { recursive: true, force: true });
	}
	const runtimeModule = join(modules, "@flower-ai", "agent-runtime");
	await rm(runtimeModule, { recursive: true, force: true });
	await mkdir(runtimeModule);
	for (const file of ["package.json", "LICENSE", "dist"]) {
		await cp(join(runtime, file), join(runtimeModule, file), { recursive: true });
	}
	await rm(join(modules, "@flower-ai", "flower-desktop"), { recursive: true, force: true });
	await rm(join(modules, "@flower-ai", "flower-desktop-preview"), { recursive: true, force: true });

	const bundle = join(scratch, "bundle");
	await mkdir(bundle);
	await rename(modules, join(bundle, "node_modules"));
	await writeFile(join(bundle, "package.json"), JSON.stringify({ ...application, version }));
	await cp(join(desktop, "workbench"), join(bundle, "workbench"), {
		recursive: true,
		filter: (path) => !path.endsWith(".test.mjs"),
	});
	await writeFile(join(bundle, "workbench", "update-channel.json"), JSON.stringify(channel));
	await writeFile(
		join(bundle, "workbench", "changelog.json"),
		changelogText(readNotes(join(desktop, "release-notes"), version)),
	);

	let identity;
	if (signing) {
		const file = join(scratch, "flower.p12");
		const password = randomUUID();
		const path = join(scratch, "flower.keychain-db");
		const security = (label, args) => secureRun(label, "/usr/bin/security", args);
		security("无法创建临时签名钥匙串。", ["create-keychain", "-p", password, path]);
		keychain = path;
		security("无法设置临时签名钥匙串。", ["set-keychain-settings", "-lut", "7200", path]);
		security("无法解锁临时签名钥匙串。", ["unlock-keychain", "-p", password, path]);
		try {
			await writeFile(file, Buffer.from(certificate, "base64"), { mode: 0o600 });
			security("无法导入 Developer ID Application 证书及私钥。", [
				"import",
				file,
				"-k",
				path,
				"-P",
				certificatePassword,
				"-T",
				"/usr/bin/codesign",
			]);
		} finally {
			await rm(file, { force: true });
		}
		security("无法授予 codesign 使用临时私钥的权限。", [
			"set-key-partition-list",
			"-S",
			"apple-tool:,apple:",
			"-s",
			"-k",
			password,
			path,
		]);
		const identities = security("无法读取签名证书。", ["find-identity", "-v", "-p", "codesigning", path]);
		identity = identities.match(new RegExp(`([A-F0-9]{40}) "Developer ID Application: [^"\\n]+ \\(${team}\\)"`))?.[1];
		assert(identity, "临时钥匙串中未找到与 APPLE_TEAM_ID 匹配的有效 Developer ID Application 证书。");
	}

	const [packed] = await packager({
		dir: bundle,
		out: join(scratch, "packed"),
		// 缺省的临时目录是共用的，两个架构同时打会互相清掉。
		tmpdir: join(scratch, "template"),
		platform: "darwin",
		arch,
		electronVersion,
		...(values["electron-zips"] && { electronZipDir: resolve(values["electron-zips"]) }),
		name: product,
		executableName: product,
		appBundleId: macApplicationId(channel.id),
		appVersion: version,
		buildVersion: version,
		icon: join(desktop, "installer", "flower-icon.icns"),
		// 系统读不了归档里的动态库：终端与操作电脑的驱动整个放在归档外。
		asar: {
			unpackDir: `{${ptyRelative},node_modules/@trycua,node_modules/@ubjs}`,
			...(sharedCanvas && { unpack: "*.node" }),
		},
		prune: false,
		...(signing && {
			osxSign: { identity, keychain, continueOnError: false, ...(qa && { timestamp: "none" }) },
		}),
		...(qa && {
			extendInfo: {
				NSAppTransportSecurity: {
					NSAllowsLocalNetworking: true,
					NSExceptionDomains: { "127.0.0.1": { NSExceptionAllowsInsecureHTTPLoads: true } },
				},
			},
		}),
	});
	const app = join(packed, `${product}.app`);
	const helper = join(app, "Contents", "Resources", "app.asar.unpacked", ptyRelative, "spawn-helper");
	await access(helper, 1);
	const unpacked = join(app, "Contents", "Resources", "app.asar.unpacked", "node_modules");
	for (const file of computerFiles) await access(join(unpacked, file));
	if (onMac) {
		if (!signing) run("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", "--timestamp=none", app]);
		run("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
	} else {
		await embedIntegrityDigest(app);
		run(process.env.FLOWER_RCODESIGN || "rcodesign", ["sign", app]);
	}

	const makeZip = (destination) =>
		onMac
			? run("/usr/bin/ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", app, destination])
			: run("python3", ["-I", join(desktop, "scripts", "mac-archive.py"), app, destination]);
	function notarizeAndStaple(source, staple) {
		const result = JSON.parse(
			secureRun("Apple 公证提交失败，请检查公证账号和网络。", "/usr/bin/xcrun", [
				"notarytool",
				"submit",
				source,
				"--apple-id",
				appleId,
				"--password",
				applePassword,
				"--team-id",
				team,
				"--wait",
				"--output-format",
				"json",
			]),
		);
		assert.equal(result.status, "Accepted", `Apple 公证未通过。公证记录 ${result.id}`);
		run("/usr/bin/xcrun", ["stapler", "staple", staple]);
		run("/usr/bin/xcrun", ["stapler", "validate", staple]);
	}
	if (notarize) {
		const submission = join(scratch, "notarization.zip");
		makeZip(submission);
		notarizeAndStaple(submission, app);
		await rm(submission);
	}

	makeZip(join(output, names.zip));
	if (onMac) {
		const dmg = join(output, names.dmg);
		const disk = join(scratch, "disk");
		await mkdir(disk);
		run("/usr/bin/ditto", [app, join(disk, `${product}.app`)]);
		await symlink("/Applications", join(disk, "Applications"));
		run("/usr/bin/hdiutil", ["create", "-volname", product, "-srcfolder", disk, "-format", "UDZO", dmg]);
		if (signing) {
			run("/usr/bin/codesign", ["--sign", identity, "--keychain", keychain, qa ? "--timestamp=none" : "--timestamp", dmg]);
			run("/usr/bin/codesign", ["--verify", "--strict", dmg]);
			if (notarize) notarizeAndStaple(dmg, dmg);
		}
	}
	const feed = macReleaseFeed({ version, arch, config: channel, notes });
	await writeFile(join(output, names.feed), `${JSON.stringify(feed, null, 2)}\n`);
} catch (error) {
	await rm(output, { recursive: true, force: true });
	throw error;
} finally {
	try {
		if (keychain) secureRun("无法清理临时签名钥匙串。", "/usr/bin/security", ["delete-keychain", keychain]);
	} finally {
		if (scratch) await rm(scratch, { recursive: true, force: true });
	}
}
console.log(`macOS ${arch} ${version} ${channel.id} 制品已生成 ${output}`);
