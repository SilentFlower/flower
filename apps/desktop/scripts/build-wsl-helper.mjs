import { execFileSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const source = fileURLToPath(new URL("../wsl-helper/", import.meta.url));
/** 助手支持的 WSL 架构，与 `uname -m` 的对应关系见 wsl-helper.mjs 的启动脚本。 */
export const wslArchitectures = Object.freeze(["amd64", "arm64"]);

/**
 * 确认有可用的 Go，没有时报错，不静默跳过。
 * @param {string} name 要编译的程序，写进报错
 * @returns {void} 低于 1.22 或没装时抛错
 */
export function requireGo(name) {
	let goVersion;
	try {
		goVersion = execFileSync("go", ["env", "GOVERSION"], { encoding: "utf8" }).trim();
	} catch {
		throw new Error(`编译${name}需要 Go 1.22 以上，请先安装 Go。`);
	}
	const [major, minor] = (/^go(\d+)\.(\d+)/.exec(goVersion) ?? []).slice(1).map(Number);
	if (!(major > 1 || (major === 1 && minor >= 22)))
		throw new Error(`编译${name}需要 Go 1.22 以上，当前为 ${goVersion}。`);
}

/**
 * 编译 WSL 助手的 Linux 静态程序（amd64、arm64 各一个）。
 * @param {string} output 输出目录，生成 flower-wsl-amd64 与 flower-wsl-arm64
 * @param {string} version 写入程序的版本号，诊断页显示
 * @returns {Promise<string[]>} 生成的程序路径
 */
export async function buildWslHelper(output, version) {
	requireGo(" WSL 助手");
	await mkdir(output, { recursive: true });
	return wslArchitectures.map((arch) => {
		const target = resolve(output, `flower-wsl-${arch}`);
		execFileSync(
			"go",
			["build", "-trimpath", "-buildvcs=false", "-ldflags", `-s -w -X main.version=${version}`, "-o", target, "."],
			{ cwd: source, stdio: "inherit", env: { ...process.env, CGO_ENABLED: "0", GOOS: "linux", GOARCH: arch } },
		);
		return target;
	});
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const { values, positionals } = parseArgs({ allowPositionals: true, options: { version: { type: "string" } } });
	const output = resolve(positionals[0] ?? fileURLToPath(new URL("../wsl-helper/bin/", import.meta.url)));
	for (const file of await buildWslHelper(output, values.version ?? "dev")) console.log(`已编译 ${file}`);
}
