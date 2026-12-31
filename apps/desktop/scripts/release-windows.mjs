import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { cp, lstat, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import {
	buildMarker,
	feedName,
	managedIdentity,
	managedMarker,
	platform,
	product,
	versionPattern,
} from "./windows-release-contract.mjs";

const { values, positionals } = parseArgs({
	allowPositionals: true,
	// --sample：只用来演练升级的包，不出首装压缩包。
	options: { notes: { type: "string" }, sample: { type: "boolean", default: false } },
});
const [payloadArg, outputArg] = positionals;
assert(
	positionals.length === 2,
	"用法：release:windows -- <平铺版本目录> <新发行目录> [--notes <更新说明文件>] [--sample]",
);
assert((await lstat(resolve(payloadArg))).isDirectory(), "平铺版本必须是实际目录");
const payload = await realpath(resolve(payloadArg));
const outputPath = resolve(outputArg);
const outputParent = await realpath(dirname(outputPath));
const output = join(outputParent, basename(outputPath));
const outputRelative = relative(payload, output);
assert(outputRelative.startsWith(`..${sep}`), "发行目录和版本载荷目录应独立");

// ZIP 只包含完整的普通文件。提前拒绝符号链接，防止制品带入载荷以外的文件。
async function checkDirectory(directory) {
	for (const entry of await readdir(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) await checkDirectory(path);
		else assert(entry.isFile(), `载荷文件类型无效 ${path}`);
	}
}
await checkDirectory(payload);
const marker = JSON.parse(await readFile(join(payload, buildMarker), "utf8"));
const { version, channel } = marker ?? {};
assert(
	marker?.product === product &&
		marker.platform === platform &&
		typeof version === "string" &&
		versionPattern.test(version) &&
		(channel === "stable" || channel === "qa" || channel === "enterprise"),
	"版本载荷的产品、平台、版本号或频道标记无效",
);
// 企业载荷（package-enterprise.mjs 生成）：标记里的应用标识与载荷里的策略一致，更新清单写明是哪个企业包。
const enterprise = channel === "enterprise" ? marker.enterprise?.appId : undefined;
assert(!values.sample || channel === "qa", "--sample 只用于演练包，正式包要带首装压缩包");
// 企业包另放一个自己名字的启动入口，与安装目录、资料目录同名；原名的照样放，旧版本换版与装回只认原名。
let launcherName;
if (channel === "enterprise") {
	const policy = JSON.parse(await readFile(join(payload, "resources", "enterprise.json"), "utf8"));
	assert(
		typeof enterprise === "string" && enterprise && policy?.product?.appId === enterprise,
		"企业载荷的应用标识与 resources/enterprise.json 不一致",
	);
	launcherName = policy.product.userDataName;
}
for (const file of [
	`${product}.exe`,
	"resources/app.asar",
	"resources/flower.ico",
	"resources/wsl/flower-wsl-amd64",
	"resources/wsl/flower-wsl-arm64",
	"resources/computer/flower-computer.exe",
]) {
	const metadata = await lstat(join(payload, file));
	assert(metadata.isFile() && metadata.size > 0, `版本载荷缺少完整文件 ${file}`);
}
const notes = values.notes ? (await readFile(resolve(values.notes), "utf8")).trim() : "";
assert(notes.length <= 4000, "发行说明限 4000 字符");

const nativeWindows = process.platform === "win32";
const pathForWindows = (path) =>
	nativeWindows ? path : execFileSync("wslpath", ["-w", path], { encoding: "utf8" }).trim();
const hostPath = (path) => (nativeWindows ? path : execFileSync("wslpath", ["-u", path], { encoding: "utf8" }).trim());
const cmd = nativeWindows ? process.env.ComSpec : hostPath("C:\\Windows\\System32\\cmd.exe");
const systemRoot = nativeWindows
	? process.env.SystemRoot
	: execFileSync(cmd, ["/d", "/c", "echo %SystemRoot%"], { encoding: "utf8", cwd: dirname(cmd) }).trim();
const csc = hostPath(win32.join(systemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"));
const source = fileURLToPath(new URL("./PortableLauncher.cs", import.meta.url));
// 启动器用载荷的图标：开源载荷与安装器同一个，企业载荷是企业的图标。
const iconSource = join(payload, "resources", "flower.ico");

function compileLauncher(path) {
	execFileSync(
		csc,
		[
			"/nologo",
			"/target:winexe",
			"/platform:x64",
			"/optimize+",
			"/codepage:65001",
			"/r:System.Web.Extensions.dll",
			"/r:System.Windows.Forms.dll",
			`/win32icon:${pathForWindows(iconSource)}`,
			`/out:${pathForWindows(path)}`,
			pathForWindows(source),
		],
		{ cwd: output, stdio: "inherit" },
	);
}

await mkdir(output);
try {
	const managed = join(output, "install");
	const versions = join(managed, "versions");
	const updates = join(output, "updates");
	await mkdir(versions, { recursive: true });
	await mkdir(updates);
	await cp(payload, join(versions, version), { recursive: true });
	await writeFile(join(managed, managedMarker), `${managedIdentity}\n`);
	await writeFile(join(managed, "current.txt"), `${version}\n`);
	await cp(join(payload, "使用说明.txt"), join(managed, "使用说明.txt"));
	compileLauncher(join(managed, `${product}.exe`));
	if (launcherName && launcherName !== product)
		await cp(join(managed, `${product}.exe`), join(managed, `${launcherName}.exe`));

	const download = `Flower-Desktop-${version}-${platform}.zip`;
	const archive = join(updates, download);
	const zipScript = fileURLToPath(new URL("./windows-archive.py", import.meta.url));
	const zip = (directory, file) =>
		promisify(execFile)(nativeWindows ? "python" : "python3", [zipScript, directory, file]);
	// 首装压缩包保留顶层启动器和版本指针，用户以后可沿用同一入口安装更新。
	const portable = join(updates, `Flower-Desktop-${version}-${platform}-portable.zip`);
	// 两份各压各的，一起压省一半时间。都结束了再往下走，免得一份出错时清理撞上另一份还在写。
	const zipped = await Promise.allSettled([zip(payload, archive), ...(values.sample ? [] : [zip(managed, portable)])]);
	for (const { reason } of zipped) if (reason) throw reason;
	const { size } = await stat(archive);
	assert(size <= 1024 ** 3, "更新包超过 1 GiB");
	const digest = createHash("sha256");
	for await (const chunk of createReadStream(archive)) digest.update(chunk);
	const sha256 = digest.digest("hex");
	await writeFile(
		join(updates, feedName),
		`${JSON.stringify({ product, platform, version, download, size, sha256, notes, channel, ...(enterprise && { enterprise }) }, null, 2)}\n`,
	);
	console.log(`Windows 启动入口 ${join(managed, `${product}.exe`)}`);
	console.log(`Windows 发行清单 ${join(updates, feedName)}`);
	console.log(`Windows 更新包 ${archive}（SHA-256 ${sha256}）`);
} catch (error) {
	await rm(output, { recursive: true, force: true });
	throw error;
}
