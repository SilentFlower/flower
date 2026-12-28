import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

// 按真实组件的命令行约定出结果；要做什么写在「文档」内容里（JSON），免得测试依赖上百 MB 的真实引擎。
const cli = `
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
const options = Object.fromEntries(["input", "output-dir", "pages", "sheet", "range", "timeout-ms", "max-input-bytes", "max-pages"].map((key) => [key, { type: "string" }]));
const { values, positionals } = parseArgs({ allowPositionals: true, options });
const wanted = JSON.parse(readFileSync(values.input, "utf8"));
const note = (entry) => wanted.log && appendFileSync(wanted.log, JSON.stringify(entry) + "\\n");
const fail = (code, error) => {
	process.stderr.write(JSON.stringify({ code, error }) + "\\n");
	process.exit(1);
};
note({ start: Date.now(), pid: process.pid, command: positionals[0], values, env: process.env, cwd: process.cwd() });
if (wanted.fail) fail(wanted.fail, wanted.error ?? "failed");
if (wanted.crash) process.exit(3);
if (wanted.hang) {
	const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { env: process.env, stdio: "ignore" });
	note({ child: child.pid });
	setInterval(() => {}, 1000);
} else {
	const pages = values.pages?.split(",").map(Number);
	if (pages?.some((page) => page > wanted.pages)) fail("failed", "Selected page lies outside the " + wanted.pages + "-page document.");
	if (values.sheet && !wanted.sheets.includes(values.sheet)) fail("invalid-document", "The exact worksheet name does not exist or the workbook has no visible sheets.");
	mkdirSync(values["output-dir"]);
	const images = (pages ?? [undefined]).map((page, index) => {
		const path = join(values["output-dir"], "page-" + index + ".png");
		writeFileSync(path, page ? "第" + page + "页的画面" : values.sheet + values.range);
		return { index: index + 1, ...(page ? { page } : { sheet: values.sheet, range: values.range }), path };
	});
	setTimeout(() => {
		note({ end: Date.now() });
		process.stdout.write(JSON.stringify({ pageCount: wanted.pages ?? wanted.sheets.length, images, missingFonts: wanted.fonts ?? [] }) + "\\n");
	}, wanted.delay ?? 0);
}
`;

/**
 * 写出一份假的转图片组件。文档内容是 JSON：pages（总页数）或 sheets（工作表名）决定结果，
 * fonts 缺少的字体，delay 毫秒后才出结果，fail 与 error 报错，crash 直接退出，hang 一直不结束，log 记录每次运行的文件。
 * @param {string} folder 组件目录
 * @returns {Promise<void>} 写好
 */
export async function writeOfficeView(folder) {
	const lib = join(folder, "node_modules", "@deepseek-ai", "libreoffice-kit", "lib");
	await mkdir(lib, { recursive: true });
	await writeFile(join(lib, "cli.js"), cli);
	await writeFile(join(lib, "package.json"), '{ "type": "module" }');
}
