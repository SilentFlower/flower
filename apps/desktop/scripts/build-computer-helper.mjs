import { execFileSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { requireGo } from "./build-wsl-helper.mjs";

const source = fileURLToPath(new URL("../computer-helper/", import.meta.url));

/**
 * 编译「操作电脑」触发网页控件的助手（Windows x64，与驱动支持的架构一致）。
 * @param {string} output 输出目录，生成 flower-computer.exe
 * @returns {Promise<string>} 程序路径
 */
export async function buildComputerHelper(output) {
	requireGo("操作电脑的助手");
	await mkdir(output, { recursive: true });
	const target = resolve(output, "flower-computer.exe");
	execFileSync("go", ["build", "-trimpath", "-buildvcs=false", "-ldflags", "-s -w", "-o", target, "."], {
		cwd: source,
		stdio: "inherit",
		env: { ...process.env, CGO_ENABLED: "0", GOOS: "windows", GOARCH: "amd64" },
	});
	return target;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const output = resolve(process.argv[2] ?? fileURLToPath(new URL("../computer-helper/bin/", import.meta.url)));
	console.log(`已编译 ${await buildComputerHelper(output)}`);
}
