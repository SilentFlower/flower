/**
 * 跑桌面端全部单测：每个文件一个进程，同时跑几个，结束后给出总数与没过的。
 * 用法：node testing/run-all.mjs [--jobs 5] [测试文件…]，不写文件时跑全部。
 * 断言失败打印、死循环可能让内存突然放大，拖垮整个 WSL（见 .trellis/spec/guides/test-memory-safety.md），所以：
 * 每个进程限堆 1 GB、限总内存 1.5 GB、限时 120 秒；可用内存低于 4 GB 就不再开新的。
 * 同时跑时靠计时的用例可能偶尔失败，没过的文件最后单独重跑一遍：还不过才算失败，重跑才过的照样列出来。
 */
import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { freemem } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const gigabyte = 1024 ** 3;
const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: { jobs: { type: "string", default: "5" } },
});
const jobs = Number(values.jobs);
if (!Number.isInteger(jobs) || jobs < 1 || jobs > 8) throw new Error("--jobs 要是 1 到 8 的整数");
const folder = fileURLToPath(new URL("./", import.meta.url));
const files = positionals.length
	? positionals
	: [
			...readdirSync(folder)
				.filter((name) => name.endsWith(".test.mjs"))
				.map((name) => join(folder, name)),
			join(folder, "preview", "demo.test.mjs"),
		];
// 走真实主进程的（*-desktop）最慢，先跑，免得最后只剩一个长的在等。
files.sort((left, right) => right.includes("-desktop.") - left.includes("-desktop."));

/** 一个进程现在与最高占用的内存，读不到（不是 Linux、已经结束）时为 0。@param {number} pid 进程 @returns {{now: number, peak: number}} 字节 */
function memoryOf(pid) {
	try {
		const status = readFileSync(`/proc/${pid}/status`, "utf8");
		const read = (key) => Number(new RegExp(`^${key}:\\s+(\\d+)`, "m").exec(status)?.[1] ?? 0) * 1024;
		return { now: read("VmRSS"), peak: read("VmHWM") };
	} catch {
		return { now: 0, peak: 0 };
	}
}

/**
 * 跑一个文件。
 * @param {string} file 测试文件
 * @returns {Promise<{file: string, ok: boolean, output: string, reason: string, seconds: number, peak: number}>} 结果，reason 为被停掉的原因
 */
async function run(file) {
	const begin = Date.now();
	const child = spawn(process.execPath, ["--max-old-space-size=1024", "--test-reporter=tap", file], {
		cwd: join(folder, ".."),
		stdio: ["ignore", "pipe", "pipe"],
	});
	let output = "";
	let reason = "";
	let peak = 0;
	for (const stream of [child.stdout, child.stderr])
		stream.setEncoding("utf8").on("data", (text) => {
			output = (output + text).slice(-2_000_000);
		});
	const watch = setInterval(() => {
		const memory = memoryOf(child.pid);
		peak = Math.max(peak, memory.peak);
		if (memory.now > 1.5 * gigabyte) reason = "内存超过 1.5 GB";
		else if (Date.now() - begin > 120_000) reason = "超过 120 秒";
		if (reason) child.kill("SIGKILL");
	}, 250);
	const code = await new Promise((resolve) => child.once("close", resolve));
	clearInterval(watch);
	return { file, ok: code === 0 && !reason, output, reason, seconds: (Date.now() - begin) / 1000, peak };
}

const begin = Date.now();
const results = [];
const queue = [...files];
let starved = false;
await Promise.all(
	Array.from({ length: jobs }, async (_, index) => {
		// 错开一点启动，让刚开的进程把内存占上，下一次看到的可用内存才准。
		await delay(index * 200);
		while (queue.length && !starved) {
			if (freemem() < 4 * gigabyte) {
				starved = true;
				break;
			}
			const result = await run(queue.shift());
			results.push(result);
			if (!result.ok) console.log(`没过，稍后单独重跑：${basename(result.file)} ${result.reason}`);
		}
	}),
);

const failures = [];
const shaky = [];
for (const first of results.filter(({ ok }) => !ok)) {
	const again = await run(first.file);
	(again.ok ? shaky : failures).push(again.ok ? first : again);
	if (again.ok) results[results.indexOf(first)] = again;
}
/** 失败用例的那几段输出。@param {string} output 一个文件的输出 @returns {string} 最多 6000 字 */
const details = (output) =>
	(output.match(/^ *not ok [\s\S]*?^ *\.\.\.$/gm)?.join("\n") || output.slice(-3000)).slice(0, 6000);
for (const { file, output, reason } of [...shaky, ...failures])
	console.log(`\n== ${basename(file)} ${reason}\n${details(output)}`);

const total = (key) =>
	results.reduce((sum, { output }) => sum + Number(new RegExp(`^# ${key} (\\d+)$`, "m").exec(output)?.[1] ?? 0), 0);
const highest = results.reduce((left, right) => (right.peak > left.peak ? right : left), { peak: 0, file: "" });
console.log(
	`\n${results.length}/${files.length} 个文件，用例 ${total("tests")}：通过 ${total("pass")}、失败 ${total("fail")}、跳过 ${total("skipped")}`,
);
console.log(
	`用时 ${Math.round((Date.now() - begin) / 1000)} 秒，单个进程最多 ${Math.round(highest.peak / 1024 ** 2)} MB（${basename(highest.file)}）`,
);
if (shaky.length) console.log(`同时跑时没过、单独重跑通过：${shaky.map(({ file }) => basename(file)).join("、")}`);
if (starved) console.log("可用内存低于 4 GB，提前停下，没有跑完：先查是谁占了内存。");
if (failures.length)
	console.log(`没过 ${failures.length} 个文件：${failures.map(({ file }) => basename(file)).join("、")}`);
process.exitCode = failures.length || starved || results.length < files.length ? 1 : 0;
