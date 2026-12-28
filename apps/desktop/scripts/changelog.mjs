/**
 * 发布时维护更新日志 flower-desktop-changelog.json。解析与合并规则在 workbench/changelog.mjs，发布器与企业发布脚本都调这里。
 *
 * node scripts/changelog.mjs publish <日志文件> <版本> <说明目录> [--stable-through <当前稳定版本>]
 *   登记一个测试版。日志文件不存在时由说明目录生成，只收不高于 --stable-through 的版本，记为发过稳定版。
 * node scripts/changelog.mjs promote <日志文件> <版本>
 *   把这个版本记为稳定版，并在标准输出打印与上一个稳定版以来合并的说明，用作稳定版更新清单的 notes。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
	addEntry,
	changelogEntries,
	changelogLimit,
	changelogText,
	promoteEntry,
	readNotes,
} from "../workbench/changelog.mjs";
import { newerVersion } from "../workbench/desktop-version.mjs";

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: { "stable-through": { type: "string" } },
});
const [action, file, version, directory] = positionals;
if (!["publish", "promote"].includes(action) || !version || (action === "publish") !== Boolean(directory))
	throw new Error(
		"用法：changelog.mjs publish <日志文件> <版本> <说明目录> [--stable-through <版本>] | promote <日志文件> <版本>",
	);

const save = (entries) => {
	const text = changelogText(entries);
	if (Buffer.byteLength(text) > changelogLimit) throw new Error("更新日志超过 1 MB，应用会拒绝读取。");
	writeFileSync(file, text);
};
const saved = existsSync(file) ? changelogEntries(JSON.parse(readFileSync(file, "utf8"))) : undefined;
if (action === "publish") {
	const through = values["stable-through"];
	const notes = readNotes(directory, version);
	// 首次生成时，比当前稳定版新、又不是这一版的说明不收：没有依据说明它们发出去过。
	const entries =
		saved ??
		notes
			.filter((entry) => through !== undefined && !newerVersion(entry.version, through))
			.map((entry) => ({ ...entry, stable: true }));
	// 没写说明的版本也登记，应用才认得出它是测试版。
	const own = notes.find((entry) => entry.version === version)?.notes ?? "";
	save(addEntry(entries, { version, notes: own, stable: false }));
} else {
	if (!saved) throw new Error("没有更新日志，请先发布到测试版。");
	const { entries, notes } = promoteEntry(saved, version);
	save(entries);
	process.stdout.write(notes);
}
