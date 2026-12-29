/**
 * 展开用户发来的诊断包：解到新目录，把每条对话写成完整的时间线，并在终端列出可疑处。
 * 用法：node scripts/open-diagnostics.mjs <诊断包.zip> [新目录]
 * 之后可以直接把「时间线.md」和目录交给 AI 助手分析。包是别人发来的，条目名、数量与大小都先核对。
 */
import { createWriteStream } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import yauzl from "yauzl";
import { packFormat } from "../workbench/diagnostic-pack.mjs";
import { sessionTimeline } from "../workbench/diagnostic-timeline.mjs";
import { nextEntry, openEntry } from "../workbench/portable-update-install.mjs";

const entryLimit = 5000;
const sizeLimit = 1024 * 1024 * 1024;

/**
 * 展开诊断包。
 * @param {string} archive 诊断包 @param {string} folder 还不存在的目录
 * @returns {Promise<{manifest: object, findings: string[]}>} 清单与可疑处
 */
export async function openDiagnostics(archive, folder) {
	const root = resolve(folder);
	await mkdir(root);
	const zip = await new Promise((done, fail) =>
		yauzl.open(archive, { lazyEntries: true, autoClose: false }, (error, file) => (error ? fail(error) : done(file))),
	);
	try {
		if (zip.entryCount > entryLimit) throw new Error("诊断包里的文件太多，没有展开。");
		let total = 0;
		for (let entry = await nextEntry(zip); entry; entry = await nextEntry(zip)) {
			if (entry.fileName.endsWith("/")) continue;
			const path = resolve(root, entry.fileName);
			// yauzl 已拒绝绝对路径与「..」，这里再按落点核对一次；冒号在 Windows 上会写成附加数据流。
			if (!path.startsWith(root + sep) || entry.fileName.includes(":"))
				throw new Error(`诊断包里有越出目录的文件：${entry.fileName}`);
			total += entry.uncompressedSize;
			if (total > sizeLimit) throw new Error("诊断包展开后超过 1 GB，没有继续。");
			await mkdir(join(path, ".."), { recursive: true });
			await pipeline(await openEntry(zip, entry), createWriteStream(path, { flags: "wx" }));
		}
	} finally {
		zip.close();
	}
	const manifest = JSON.parse(await readFile(join(root, "清单.json"), "utf8"));
	if (manifest.format > packFormat)
		throw new Error(`诊断包的格式（${manifest.format}）比这份源码新，请更新源码再展开。`);
	const findings = [];
	const sections = [
		`# 时间线`,
		"",
		`${manifest.product} ${manifest.version}，${manifest.createdAt}`,
		"",
		`问题描述：${manifest.note || "（没有填写）"}`,
	];
	const known = new Set(await readdir(join(root, "对话")).catch(() => []));
	for (const { relation, title, file, calls, owner } of manifest.sessions) {
		const name = String(file).slice("对话/".length);
		if (!known.has(name)) continue;
		const snapshot = JSON.parse(await readFile(join(root, "对话", name), "utf8"));
		const trace = known.has(String(calls).slice("对话/".length))
			? await readFile(join(root, "对话", String(calls).slice("对话/".length)), "utf8")
			: "";
		const view = sessionTimeline({ snapshot, trace, limits: { text: 20_000, tool: 20_000 } });
		sections.push("", `## ${relation}「${title}」（${name}${owner ? `，属于 ${owner}` : ""}）`, ...view.lines);
		findings.push(...view.findings.map(({ turn, text }) => `${name} 第 ${turn} 轮：${text}`));
	}
	await writeFile(join(root, "时间线.md"), `${sections.join("\n")}\n`, { flag: "wx" });
	return { manifest, findings };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const [archive, folder = archive?.replace(/\.zip$/i, "")] = process.argv.slice(2);
	if (!archive || folder === archive) throw new Error("用法：node scripts/open-diagnostics.mjs <诊断包.zip> [新目录]");
	const { manifest, findings } = await openDiagnostics(archive, folder);
	console.log(`${manifest.product} ${manifest.version}，问题描述：${manifest.note || "（没有填写）"}`);
	console.log(
		findings.length ? `可疑处：\n${findings.map((line) => `- ${line}`).join("\n")}` : "没有自动发现明显的异常。",
	);
	if (manifest.omitted?.length) console.log(`省略了：\n${manifest.omitted.map((line) => `- ${line}`).join("\n")}`);
	console.log(`完整时间线：${join(resolve(folder), "时间线.md")}`);
}
