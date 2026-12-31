/**
 * Mac 企业包的自动更新安装：认出正在运行的应用，把更新包解成同目录的暂存应用，退出后由一次性脚本换上新版。
 * 不依赖苹果开发者证书（Squirrel.Mac 要求正式签名），企业包是临时签名；开源 Mac 仍走 desktop-update-macos.mjs。
 * 下载、摘要、暂缓回执与退出时安装由更新器（desktop-update.mjs）负责，这里实现它注入的准备与换版两步。
 */
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, posix, resolve } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { crc32 } from "node:zlib";
import { newerVersion, versionPattern } from "./desktop-version.mjs";
import {
	hashFile,
	nextEntry,
	openEntry,
	openRegular,
	openZip,
	readText,
	ZipReader,
} from "./portable-update-install.mjs";
import { profileForReturn } from "./rename-migration.mjs";

// 应用里的 app.asar 是普通文件，要用绕过 Electron 虚拟目录的文件 API 解压、删除。
const installFs = process.versions.electron ? createRequire(import.meta.url)("original-fs") : fs;
const { constants, createWriteStream } = installFs;
const { access, chmod, mkdir, rm, rmdir, symlink, writeFile } = installFs.promises;

const product = "Flower Desktop";
// 企业包只改外层目录名与显示名，可执行文件名不变（Electron 按 CFBundleName 找辅助进程，见 package-enterprise-mac.mjs）。
const executableName = product;
const buildMarker = "flower-desktop-build.json";
const cpuTypes = new Map([
	["arm64", 0x0100000c],
	["x64", 0x01000007],
]);
const digestPattern = /^[a-f0-9]{64}$/;
const maxEntries = 4096;
const maxExpanded = 2 * 1024 ** 3;
const maxFileSize = 512 * 1024 ** 2;
const maxArchive = 1024 ** 3;
const maxLink = 1024;
const waitTries = 600;
const preparedVersions = new WeakMap();

/**
 * 换版脚本（导出供测试实跑）：等应用退出（每 0.1 秒看一次，最多 $6 次，缺省 600 次即 60 秒），把暂存的新版换到原位置。
 * 两次改名都在同一卷上；第二次失败就把旧版改回去。旧版留作 .old，新版下次启动时删（findMacInstallation），
 * 新版起不来时还能手动恢复。任何一步失败都写说明文件（换好后重新打开失败除外），下次启动由更新页显示。
 * 参数：进程号、应用路径、暂存的新版、失败说明文件、restart 或 exit[、最多等几次]。
 */
export const macSwapScript = `#!/bin/sh
pid=$1; app=$2; staged=$3; failure=$4; mode=$5; limit=\${6:-${waitTries}}
old="$(dirname "$app")/.$(basename "$app").old"
fail() { printf '%s\\n' "$1" > "$failure"; exit 1; }
tries=0
while kill -0 "$pid" 2>/dev/null; do
	tries=$((tries + 1))
	[ "$tries" -gt "$limit" ] && fail "等待应用退出超时，没有更新，可以稍后重试。"
	sleep 0.1
done
rm -rf "$old" || fail "清理上次换下的旧版失败，没有更新。"
mv "$app" "$old" || fail "没有权限替换应用（可能被系统的「App 管理」拦下），没有更新。请到下载页下载新版手动替换。"
if ! mv "$staged" "$app"; then
	mv "$old" "$app" || fail "换入新版失败，旧版也没能改回原位置，它在隐藏文件夹 $old，请把它改回 $app 或到下载页重新下载。"
	fail "换入新版失败，已还原旧版。请到下载页下载新版手动替换。"
fi
# 应用已退出，整个暂存目录（含之前准备过的别的版本）都不再需要；只删 .update 结尾的目录。
staging="$(dirname "$(dirname "$staged")")"
case "$staging" in *.update) rm -rf "$staging" ;; esac
# 重新打开失败时不写说明：新版已经换好，员工手动打开即可（下次启动再报错反而误导）。
[ "$mode" = restart ] && /usr/bin/open "$app"
exit 0
`;

/** Electron 的执行架构对应的 Mac 架构名。@param {string} arch process.arch @returns {string | undefined} arm64 或 x64 */
function macArch(arch) {
	return cpuTypes.has(arch) ? arch : undefined;
}

function validVersion(version) {
	return typeof version === "string" && version === version.trim() && versionPattern.test(version);
}

/**
 * Mac 可执行文件的架构（只认单一架构的 64 位 Mach-O）。
 * @param {string} path 可执行文件 @returns {Promise<string | undefined>} arm64、x64，认不出时没有
 */
export async function macExecutableArch(path) {
	const { handle } = await openRegular(path, maxFileSize, 8);
	try {
		const header = Buffer.alloc(8);
		const { bytesRead } = await handle.read(header, 0, header.length, 0);
		if (bytesRead !== header.length || header.readUInt32LE(0) !== 0xfeedfacf) return undefined;
		const cpu = header.readUInt32LE(4);
		return [...cpuTypes].find(([, value]) => value === cpu)?.[0];
	} finally {
		await handle.close();
	}
}

/** 应用里的构建标记是否就是这个企业包的这个版本。@returns {Promise<boolean>} 是否 */
async function sameBuild(app, { platform, version, appId }) {
	const marker = JSON.parse(await readText(join(app, "Contents", "Resources", buildMarker), 8192));
	return (
		marker?.product === product &&
		marker.platform === platform &&
		marker.version === version &&
		marker.channel === "enterprise" &&
		marker.enterprise?.appId === appId
	);
}

/**
 * 认出正在运行、可以自动更新的 Mac 企业包。
 * @param {{executable: string, version: string, appId: string, userData: string, name: string}} options
 *   当前可执行文件、包里的版本（见 desktop-version.mjs）、企业应用标识、资料目录与产品名（提示里用）
 * @returns {Promise<{app: string, root: string, version: string, channel: "enterprise", appId: string, platform: string}
 *   | {unavailable: string}>} 可更新的安装；换不了时给出原因（更新页显示）
 */
export async function findMacInstallation({ executable, version, appId, userData, name }) {
	const unknown = { unavailable: "认不出当前安装的应用，不能自动更新。请到下载页下载新版手动替换。" };
	const arch = macArch(process.arch);
	if (
		!arch ||
		!validVersion(version) ||
		typeof appId !== "string" ||
		!appId ||
		typeof executable !== "string" ||
		!isAbsolute(executable) ||
		typeof userData !== "string" ||
		!isAbsolute(userData)
	)
		return unknown;
	const app = dirname(dirname(dirname(resolve(executable))));
	if (!app.endsWith(".app") || resolve(executable) !== join(app, "Contents", "MacOS", executableName)) return unknown;
	const platform = `darwin-${arch}`;
	try {
		if (!(await sameBuild(app, { platform, version, appId }))) return unknown;
	} catch {
		return unknown;
	}
	// 没拖进「应用程序」、直接从下载目录打开时，系统把应用放到只读的随机位置运行（App Translocation），换不了包。
	if (app.includes("/AppTranslocation/")) return { unavailable: `请先把${name}拖进「应用程序」文件夹，再从那里打开。` };
	// 换包是在应用所在目录里改名：标准用户装在「应用程序」或只读卷上时没有写权限。
	const parent = dirname(app);
	try {
		await access(parent, constants.W_OK);
	} catch {
		return { unavailable: "没有权限替换应用，请到下载页下载新版手动替换。" };
	}
	// 运行到这里说明当前这一版已经启动：删掉上次换下的旧版与没用上的暂存（尽力而为）。
	await Promise.allSettled(
		[`.${basename(app)}.old`, `.${basename(app)}.update`].map((entry) =>
			rm(join(parent, entry), { recursive: true, force: true }),
		),
	);
	const root = join(userData, "mac-update");
	try {
		await mkdir(root, { recursive: true, mode: 0o700 });
	} catch {
		return { unavailable: "资料目录无法写入（磁盘可能已满），暂时不能自动更新。" };
	}
	return { app, root, version, channel: "enterprise", appId, platform };
}

/**
 * 核对候选版本与当前安装是否相配。平时只收更高的版本；returning 由更新器在用户要求装回稳定版时加上
 * （清单里带不进来），这时反过来只收更低的。
 * @param {object} installation 当前安装 @param {object} candidate 候选版本 @returns {void}
 */
function checkCandidate(installation, candidate) {
	const [higher, lower] = candidate?.returning ? [installation, candidate] : [candidate, installation];
	if (
		!validVersion(installation?.version) ||
		!validVersion(candidate?.version) ||
		candidate.channel !== "enterprise" ||
		candidate.enterprise !== installation.appId ||
		!newerVersion(higher.version, lower.version) ||
		typeof candidate.digest !== "string" ||
		!digestPattern.test(candidate.digest) ||
		!Number.isSafeInteger(candidate.size) ||
		candidate.size < 22 ||
		candidate.size > maxArchive
	) {
		throw new Error("更新清单的版本、频道或校验信息无效。");
	}
}

/** 路径的一段：非空、不超过 255 字、不是 . 或 ..、不含控制字符。@param {string} part 一段 @returns {boolean} 是否有效 */
function validPart(part) {
	return part.length > 0 && part.length <= 255 && part !== "." && part !== ".." && !/\p{Cc}/u.test(part);
}

// Mac 的文件系统默认不分大小写、也不分 Unicode 正规化形式：折叠后重名的两个条目会互相覆盖。
const fold = (path) => path.normalize("NFC").toUpperCase();

/**
 * 检查更新包的条目：只收普通文件、目录与符号链接，全部在唯一的顶层 .app 里，不重名，也没有条目在符号链接之下
 * （链接最后才建，若先被当作目录，后面的文件就可能写到包外）。
 * @returns {Promise<{top: string, entries: object[]}>} 顶层应用目录名与按顺序的条目
 */
async function archivePlan(zip, signal) {
	if (zip.entryCount > maxEntries) throw new Error("更新包中的文件数量超过上限。");
	const kinds = new Map();
	const entries = [];
	let total = 0;
	let top;
	for (let entry = await nextEntry(zip); entry; entry = await nextEntry(zip)) {
		signal?.throwIfAborted();
		const directory = entry.fileName.endsWith("/");
		const path = directory ? entry.fileName.slice(0, -1) : entry.fileName;
		const parts = path.split("/");
		const mode = entry.externalFileAttributes >>> 16;
		const type = mode & 0o170000;
		const kind = type === 0o120000 ? "link" : directory ? "directory" : "file";
		top ??= parts[0];
		if (
			path.length > 1024 ||
			parts.length > 32 ||
			!parts.every(validPart) ||
			parts[0] !== top ||
			!top.endsWith(".app") ||
			(kind === "link" && (directory || entry.uncompressedSize > maxLink)) ||
			(kind === "directory" && (![0, 0o040000].includes(type) || entry.uncompressedSize !== 0)) ||
			(kind === "file" && ![0, 0o100000].includes(type)) ||
			entry.generalPurposeBitFlag & 1 ||
			![0, 8].includes(entry.compressionMethod) ||
			entry.uncompressedSize > maxFileSize
		) {
			throw new Error("更新包包含不安全的路径、文件类型或超限文件。");
		}
		total += entry.uncompressedSize;
		if (total > maxExpanded) throw new Error("更新包解压后的大小超过上限。");
		// 先登记隐含的上级目录：上级是文件或链接、同名条目重复，都按冲突拒绝。
		for (let index = 1; index < parts.length; index++) {
			const key = fold(parts.slice(0, index).join("/"));
			const existing = kinds.get(key);
			if (existing && existing !== "directory") throw new Error("更新包包含重复或冲突的路径。");
			kinds.set(key, "directory");
		}
		const key = fold(path);
		if (kinds.has(key) && (kind !== "directory" || kinds.get(key) !== "directory"))
			throw new Error("更新包包含重复或冲突的路径。");
		kinds.set(key, kind);
		entries.push({ entry, path, kind, executable: (mode & 0o111) !== 0 });
	}
	if (!top) throw new Error("更新包是空的。");
	for (const required of [
		"Contents/Info.plist",
		`Contents/MacOS/${executableName}`,
		`Contents/Resources/${buildMarker}`,
	])
		if (kinds.get(fold(`${top}/${required}`)) !== "file") throw new Error("更新包缺少必要的应用文件。");
	return { top, entries };
}

/**
 * 按计划解压：先写目录与文件（核对 CRC），最后建符号链接；链接目标要是相对路径，且落在应用里面。
 * @returns {Promise<void>}
 */
async function extract(zip, { top, entries }, staging, signal) {
	const links = [];
	for (const { entry, path, kind, executable } of entries) {
		signal?.throwIfAborted();
		const target = join(staging, path);
		if (kind === "directory") {
			await mkdir(target, { recursive: true, mode: 0o755 });
			continue;
		}
		await mkdir(dirname(target), { recursive: true, mode: 0o755 });
		const source = await openEntry(zip, entry);
		let crc = 0;
		if (kind === "link") {
			const chunks = [];
			for await (const chunk of source) {
				crc = crc32(chunk, crc);
				chunks.push(chunk);
			}
			const value = Buffer.concat(chunks).toString("utf8");
			const resolved = posix.normalize(posix.join(posix.dirname(path), value));
			if (
				crc !== entry.crc32 ||
				!value ||
				value.startsWith("/") ||
				/\p{Cc}/u.test(value) ||
				!(resolved === top || resolved.startsWith(`${top}/`))
			)
				throw new Error("更新包内的符号链接不安全。");
			links.push([target, value]);
			continue;
		}
		const meter = new Transform({
			transform(chunk, _encoding, done) {
				crc = crc32(chunk, crc);
				done(null, chunk);
			},
		});
		await pipeline(source, meter, createWriteStream(target, { flags: "wx", mode: executable ? 0o755 : 0o644 }), {
			signal,
		});
		if (crc !== entry.crc32) throw new Error("更新包内的文件校验失败。");
	}
	for (const [target, value] of links) await symlink(value, target);
}

/** 暂存的新版是不是清单说的那个企业包、架构对不对。@returns {Promise<void>} 不对时抛错 */
async function verifyStaged(staged, installation, candidate) {
	const build = { platform: installation.platform, version: candidate.version, appId: installation.appId };
	if (!(await sameBuild(staged, build))) throw new Error("更新包内的产品、版本、平台或应用标识与清单不符。");
	const arch = await macExecutableArch(join(staged, "Contents", "MacOS", executableName));
	if (`darwin-${arch}` !== installation.platform) throw new Error("更新包内的程序与本机芯片不符。");
}

/** macOS 上用系统 codesign 复核整包签名（临时签名也能核对内容没被改动）；其它系统跳过（测试）。@returns {Promise<void>} */
async function verifySignature(app) {
	if (process.platform !== "darwin") return;
	try {
		await promisify(execFile)("/usr/bin/codesign", ["--verify", "--deep", "--strict", app], { timeout: 120_000 });
	} catch {
		throw new Error("更新包的签名校验失败，请重新检查更新。");
	}
}

/**
 * 复核更新包摘要，解到应用同目录的 .<应用名>.update/<版本>/ 里（同一卷，换版只需改名）并核对。
 * 按版本分目录：已准备好的版本 A 在等退出时安装，又准备 B 时，B 失败不能连累 A；这里也不删 A（退出交接可能正用着它），
 * 别的版本由换版脚本换好后、或下次启动时（findMacInstallation）一并清掉。
 * 回执恢复时也走这里，每次都重新解压，不复用上次的暂存。
 * @param {{app: string, version: string, appId: string, platform: string}} installation findMacInstallation 给出的安装
 * @param {string} archivePath 已下载的更新包
 * @param {{version: string, digest: string, size: number, channel: string, enterprise: string}} candidate 受信清单中的制品信息
 * @param {AbortSignal} [signal] 取消信号
 * @returns {Promise<string>} 暂存的新版应用路径
 */
export async function stageMacVersion(installation, archivePath, candidate, signal) {
	signal?.throwIfAborted();
	checkCandidate(installation, candidate);
	const root = join(dirname(installation.app), `.${basename(installation.app)}.update`);
	const staging = join(root, candidate.version);
	await rm(staging, { recursive: true, force: true });
	const { handle } = await openRegular(archivePath, candidate.size, candidate.size);
	let zip;
	try {
		if ((await hashFile(handle, candidate.size, signal)) !== candidate.digest)
			throw new Error("更新包 SHA-256 校验失败。");
		zip = await openZip(new ZipReader(handle), candidate.size, {
			lazyEntries: true,
			autoClose: false,
			strictFileNames: true,
		});
		const plan = await archivePlan(zip, signal);
		await mkdir(staging, { recursive: true, mode: 0o755 });
		await extract(zip, plan, staging, signal);
		const staged = join(staging, plan.top);
		await verifyStaged(staged, installation, candidate);
		await verifySignature(staged);
		signal?.throwIfAborted();
		preparedVersions.set(installation, {
			version: candidate.version,
			digest: candidate.digest,
			size: candidate.size,
			staged,
		});
		return staged;
	} catch (error) {
		await rm(staging, { recursive: true, force: true }).catch(() => {});
		await rmdir(root).catch(() => {});
		throw error;
	} finally {
		zip?.close();
		await handle.close();
	}
}

/**
 * 写出一次性换版脚本并分离启动，调用方随后退出；脚本等本进程退出后才动应用。
 * @param {{app: string, root: string, version: string, appId: string, platform: string}} installation 当前安装
 * @param {{version: string, digest: string, size: number, channel: string, enterprise: string}} candidate 已暂存的版本
 * @param {{restart: boolean, userData?: string}} options 换版后是否重新打开；正在用的资料目录，装回旧版时要让它认得
 * @returns {Promise<void>} 脚本已启动
 */
export async function startMacUpdate(installation, candidate, { restart, userData }) {
	checkCandidate(installation, candidate);
	const prepared = preparedVersions.get(installation);
	if (
		prepared?.version !== candidate.version ||
		prepared.digest !== candidate.digest ||
		prepared.size !== candidate.size ||
		typeof restart !== "boolean"
	)
		throw new Error("新版尚未通过本机安装复核。");
	await verifyStaged(prepared.staged, installation, candidate);
	// 换版后旧版按自己的资料目录名打开，先让那个名字指向现在的资料；建不成就不换，留在当前版本。
	if (candidate.returning) profileForReturn(join(prepared.staged, "Contents", "Resources"), userData);
	const script = join(installation.root, "apply-update.sh");
	await writeFile(script, macSwapScript, { mode: 0o700 });
	await chmod(script, 0o700);
	const failure = join(installation.root, "last-update-error.txt");
	const helper = spawn(
		"/bin/sh",
		[script, String(process.pid), installation.app, prepared.staged, failure, restart ? "restart" : "exit"],
		{ detached: true, stdio: "ignore" },
	);
	await new Promise((resolveSpawn, rejectSpawn) => {
		helper.once("spawn", resolveSpawn);
		helper.once("error", rejectSpawn);
	});
	helper.unref();
}
