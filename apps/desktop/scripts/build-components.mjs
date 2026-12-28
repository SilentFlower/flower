/**
 * 打「官方插件」要另外下载的组件：转图片（office-view）与 Python（python），Windows x64、Apple 芯片、Intel Mac 各一份。
 * 上游文件都按锁定的地址与摘要取，不改动其中的程序：改了签名就失效，Apple 芯片会拒绝运行。
 * 同样的输入打出逐字节相同的压缩包，别人可以重打一遍来核对。产物上传到发行地址后，把 components.json 放进 workbench/。
 *
 * 重新发一版：改 components/sources.json 里的 version。换了上游就写上游的版本；上游没变、只改了打包内容时在后面加「-2」「-3」。
 * 发过的文件不能替换，没更新应用的人还在用。用户更新应用后，启用中的插件会自动换成新组件。
 *
 * 用法：node scripts/build-components.mjs <新的输出目录> [--cache <下载缓存目录>]（要在 Linux 上运行，用到 GNU tar、gzip 与 unzip）
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";

const run = promisify(execFile);
const platforms = ["win32-x64", "darwin-arm64", "darwin-x64"];
const recipes = fileURLToPath(new URL("./components/", import.meta.url));

/**
 * 逐个列出目录里的普通文件，软链接不算。
 * @param {string} root 目录
 * @returns {Promise<{path: string, size: number}[]>} 绝对路径与字节数
 */
async function listFiles(root) {
	const entries = await readdir(root, { recursive: true, withFileTypes: true });
	return Promise.all(
		entries
			.filter((entry) => entry.isFile())
			.map(async (entry) => {
				const path = join(entry.parentPath, entry.name);
				return { path, size: (await lstat(path)).size };
			}),
	);
}

/**
 * Mach-O 文件里有没有「没签名的 arm64 程序」。
 * @param {Buffer} bytes 文件内容
 * @returns {boolean} 有时为 true；不是 Mach-O 或没有 arm64 部分时为 false
 */
export function unsignedArm(bytes) {
	const arm = 0x0100000c;
	const signature = 0x1d;
	const magic = bytes.length >= 32 ? bytes.readUInt32BE(0) : 0;
	const slices = [];
	// 通用二进制的目录是大端；Java 的 .class 开头相同，用架构数量区分。
	if (magic === 0xcafebabe && bytes.readUInt32BE(4) < 20)
		for (let index = 0; index < bytes.readUInt32BE(4); index++) slices.push(bytes.readUInt32BE(8 + index * 20 + 8));
	else if (magic === 0xcffaedfe) slices.push(0);
	return slices.some((start) => {
		if (bytes.readUInt32LE(start + 4) !== arm) return false;
		let offset = start + 32;
		for (let index = 0; index < bytes.readUInt32LE(start + 16); index++) {
			if (bytes.readUInt32LE(offset) === signature) return false;
			offset += bytes.readUInt32LE(offset + 4);
		}
		return true;
	});
}

const fetching = new Map();

/**
 * 取一个上游文件并核对摘要，缓存里已有且对得上的直接用。几个平台并行打包时，共用的文件只取一次。
 * @param {{url: string, sha256: string}} source 地址与摘要
 * @param {string} cache 缓存目录
 * @returns {Promise<string>} 本地路径
 */
function fetchSource(source, cache) {
	const path = join(cache, decodeURIComponent(basename(new URL(source.url).pathname)));
	if (!fetching.has(path)) fetching.set(path, download(source, path));
	return fetching.get(path);
}

/**
 * 下载并核对摘要。
 * @param {{url: string, sha256: string}} source 地址与摘要 @param {string} path 保存位置
 * @returns {Promise<string>} 保存位置
 */
async function download({ url, sha256 }, path) {
	const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
	const saved = await readFile(path).catch(() => undefined);
	if (saved && digest(saved) === sha256) return path;
	const response = await fetch(url, { signal: AbortSignal.timeout(5 * 60 * 1000) });
	assert(response.ok, `下载失败（${response.status}）：${url}`);
	const bytes = Buffer.from(await response.arrayBuffer());
	assert.equal(digest(bytes), sha256, `摘要不符：${url}`);
	await writeFile(`${path}.part`, bytes);
	await rename(`${path}.part`, path);
	return path;
}

/**
 * 备好转图片组件的目录。
 * @param {string} folder 空目录 @param {string} platform 平台 @param {object} source 清单里的 office-view @param {string} cache 缓存目录
 * @returns {Promise<string[]>} 使用前要核对的关键文件（相对路径）
 */
async function prepareView(folder, platform, source, cache) {
	const [os, cpu] = platform.split("-");
	for (const name of ["package.json", "package-lock.json"])
		await cp(join(recipes, "office-view", name), join(folder, name));
	// npm 按锁文件里的摘要核对每个包；不跑安装脚本。
	await run("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund", `--os=${os}`, `--cpu=${cpu}`], { cwd: folder });
	// .bin 里是软链接，Windows 的普通用户解不开，也用不到。
	await rm(join(folder, "node_modules", ".bin"), { recursive: true });
	await rm(join(folder, "node_modules", ".package-lock.json"));
	const cli = "node_modules/@deepseek-ai/libreoffice-kit/lib/cli.js";
	const engine = `node_modules/@deepseek-ai/libreoffice-kit-${platform}/bin`;
	if (os !== "win32") return [cli, `${engine}/dsoffice`];
	// 引擎要用微软的 VC++ 运行库，不是每台电脑都装过：把它们放在引擎旁边，系统会先从这里找。
	const unpacked = await mkdtemp(join(tmpdir(), "flower-runtime-"));
	try {
		await run("unzip", ["-q", await fetchSource(source.runtime, cache), "-d", unpacked]);
		const libraries = (await listFiles(unpacked)).filter(({ path }) =>
			/^(?:msvcp140|vcruntime140)(?:_[a-z0-9_]+)?\.dll$/i.test(basename(path)),
		);
		assert(libraries.length >= 6, "VC++ 运行库不齐。");
		for (const { path } of libraries) await cp(path, join(folder, engine, basename(path)));
	} finally {
		await rm(unpacked, { recursive: true, force: true });
	}
	return [
		cli,
		"node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node",
		`${engine}/dsoffice.exe`,
		`${engine}/msvcp140.dll`,
		`${engine}/vcruntime140.dll`,
	];
}

/**
 * 备好 Python 组件的目录：官方构建的 Python 加文档库。
 * @param {string} folder 空目录 @param {string} platform 平台 @param {object} source 清单里的 python @param {string} cache 缓存目录
 * @returns {Promise<string[]>} 使用前要核对的关键文件（相对路径）
 */
async function preparePython(folder, platform, source, cache) {
	const { archive, wheels } = source.platforms[platform];
	const windows = platform.startsWith("win32");
	const series = source.version.split(".").slice(0, 2);
	await run("tar", ["-xzf", await fetchSource(archive, cache), "-C", folder]);
	const packages = join(
		folder,
		"python",
		...(windows ? ["Lib"] : ["lib", `python${series.join(".")}`]),
		"site-packages",
	);
	for (const wheel of [...source.wheels, ...wheels])
		await run("unzip", ["-q", "-o", await fetchSource(wheel, cache), "-d", packages]);
	return windows
		? ["python/python.exe", `python/python${series.join("")}.dll`]
		: [`python/bin/python${series.join(".")}`];
}

/**
 * 打一个平台的一个组件。
 * @param {{id: string, platform: string, source: object, output: string, cache: string}} options 组件、平台、来源与目录
 * @returns {Promise<object>} components.json 里这个平台的一项
 */
async function build({ id, platform, source, output, cache }) {
	const folder = await mkdtemp(join(tmpdir(), `flower-${id}-`));
	try {
		const prepare = id === "python" ? preparePython : prepareView;
		const keys = await prepare(folder, platform, source, cache);
		const files = await listFiles(folder);
		if (platform === "darwin-arm64")
			for (const { path } of files)
				assert(!unsignedArm(await readFile(path)), `没有签名，Apple 芯片会拒绝运行：${relative(folder, path)}`);
		const sizes = new Map(files.map(({ path, size }) => [relative(folder, path), size]));
		for (const key of keys) assert(sizes.get(key), `缺少关键文件：${key}`);
		const name = `${id}-${source.version}-${platform}.tar.gz`;
		const archive = join(output, name);
		// 固定顺序、时间与属主，同样的输入得到同样的压缩包。权限统一成「属主可写、大家可读」，不随打包机器的 umask 变。
		const packed = `${archive}.tar`;
		await run("tar", [
			...["--sort=name", "--mtime=@0", "--owner=0", "--group=0", "--numeric-owner", "--mode=a+rX,u+w,go-w"],
			...["--format=gnu", "-cf", packed, "-C", folder, "."],
		]);
		await run("gzip", ["-9n", packed]);
		await rename(`${packed}.gz`, archive);
		const hash = createHash("sha256");
		for await (const chunk of createReadStream(archive)) hash.update(chunk);
		return {
			name,
			size: (await lstat(archive)).size,
			sha256: hash.digest("hex"),
			disk: files.reduce((total, { size }) => total + size, 0),
			check: Object.fromEntries(keys.map((key) => [key, sizes.get(key)])),
		};
	} finally {
		await rm(folder, { recursive: true, force: true });
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const { values, positionals } = parseArgs({ allowPositionals: true, options: { cache: { type: "string" } } });
	assert(positionals.length === 1, "用法：node scripts/build-components.mjs <新的输出目录> [--cache <下载缓存目录>]");
	assert.match((await run("tar", ["--version"])).stdout, /GNU tar/, "要用 GNU tar，请在 Linux 上打包。");
	const output = resolve(positionals[0]);
	await mkdir(output);
	const cache = values.cache ? resolve(values.cache) : join(output, "sources");
	await mkdir(cache, { recursive: true });
	const sources = JSON.parse(await readFile(join(recipes, "sources.json"), "utf8"));
	const catalog = {};
	for (const [id, source] of Object.entries(sources)) {
		const files = await Promise.all(platforms.map((platform) => build({ id, platform, source, output, cache })));
		catalog[id] = { version: source.version, files: Object.fromEntries(platforms.map((key, at) => [key, files[at]])) };
	}
	const handle = await open(join(output, "components.json"), "wx");
	await handle.writeFile(`${JSON.stringify(catalog, null, "\t")}\n`);
	await handle.close();
	for (const { files } of Object.values(catalog))
		for (const { name, size, sha256 } of Object.values(files))
			console.log(`${name}  ${(size / 1024 / 1024).toFixed(1)} MB  ${sha256}`);
}
