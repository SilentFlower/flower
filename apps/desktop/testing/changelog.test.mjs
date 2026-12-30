import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	addEntry,
	changelogEntries,
	changelogText,
	changelogView,
	combineEntries,
	createChangelog,
	mergeNotes,
	notesLimit,
	parseNotes,
	promoteEntry,
	readNotes,
} from "../workbench/changelog.mjs";

const entries = [
	{ version: "0.1.34", date: "2027-01-05", stable: true, notes: "2027-01-05\n修复\n删除：WSL 里的文件能删了" },
	{ version: "0.1.33", stable: false, notes: "新功能\n渠道：可以选测试版\n仅测试版\n启动：修好 0.1.32 打不开" },
	{ version: "0.1.32", stable: false, notes: "改进\n日志：分组显示\n修复\n字体：不再发虚" },
	{ version: "0.1.30", stable: true, notes: "操作电脑（Windows）：能拖动\n修复消息发两遍的问题。" },
];
const titles = (groups) => groups.map(({ title }) => title);

test("解析说明：分组标题、日期、短标题；没有分组的旧写法按开头的「修复」归类", () => {
	assert.deepEqual(parseNotes(entries[0].notes), {
		date: "2027-01-05",
		groups: [{ title: "修复", items: [{ title: "删除", text: "WSL 里的文件能删了" }] }],
	});
	const old = parseNotes(entries[3].notes);
	assert.equal(old.date, undefined);
	assert.deepEqual(old.groups, [
		{ title: "修复", items: [{ text: "修复消息发两遍的问题。" }] },
		{ title: "更新", items: [{ title: "操作电脑（Windows）", text: "能拖动" }] },
	]);
	assert.deepEqual(parseNotes("").groups, []);
	// 句子里的冒号不当成短标题。
	assert.deepEqual(parseNotes("这是一句很长的说明文字，它在后面才出现冒号：内容").groups[0].items[0].title, undefined);
});

test("稳定版只列发过稳定版的版本，合并中间没转正的改动，略去「仅测试版」；测试版每一版一项", () => {
	const target = { version: "0.1.34", notes: "" };
	const stable = changelogView({ entries, current: "0.1.30", target, track: "stable" });
	assert.deepEqual(
		stable.pending.releases.map(({ version }) => version),
		["0.1.34"],
	);
	assert.deepEqual(titles(stable.pending.groups), ["新功能", "改进", "修复"]);
	assert.deepEqual(
		stable.pending.groups.at(-1).items.map(({ title }) => title),
		["删除", "字体"],
		"同类放在一起，新版本的在前",
	);
	assert.deepEqual(
		stable.history.map(({ version, beta }) => [version, beta]),
		[["0.1.30", false]],
	);

	const beta = changelogView({ entries, current: "0.1.32", target, track: "beta" });
	assert.deepEqual(
		beta.pending.releases.map(({ version, beta }) => [version, beta]),
		[
			["0.1.34", false],
			["0.1.33", true],
		],
	);
	assert.deepEqual(titles(beta.pending.groups), ["新功能", "修复", "仅测试版"]);
	assert.deepEqual(
		beta.history.map(({ version }) => version),
		["0.1.32", "0.1.30"],
	);

	// 装着测试版时切回稳定版：当前版本仍要列出来，下一个稳定版不重复已经有的改动。
	const back = changelogView({ entries, current: "0.1.33", target, track: "stable" });
	assert.deepEqual(titles(back.pending.groups), ["修复"]);
	assert.deepEqual(
		back.history.map(({ version, beta }) => [version, beta]),
		[
			["0.1.33", true],
			["0.1.30", false],
		],
	);
	assert.equal(changelogView({ entries, current: "0.1.34", track: "stable" }).pending, undefined);
});

test("线上日志还没有新版本时用更新清单里的说明", () => {
	const view = changelogView({
		entries: entries.slice(1),
		current: "0.1.33",
		target: { version: "0.1.34", notes: "修复\n甲：乙" },
		track: "stable",
	});
	assert.deepEqual(view.pending.releases[0].groups, [{ title: "修复", items: [{ title: "甲", text: "乙" }] }]);
	// 稳定版清单的说明已经合并过中间的测试版，本机日志里那几版不再并一次。
	const merged = changelogView({
		entries: entries.slice(1),
		current: "0.1.32",
		target: { version: "0.1.34", notes: "修复\n甲：乙" },
		track: "stable",
	});
	assert.equal(entries[1].stable, false);
	assert.deepEqual(merged.pending.groups, view.pending.groups);
	// 中间还隔着一个稳定版时，它和它合并的测试版照常列出。
	const across = changelogView({
		entries: [
			{ version: "0.1.33", stable: false, notes: "修复\n丙：已并入清单" },
			{ version: "0.1.32", stable: true, notes: "修复\n乙：第二条" },
			{ version: "0.1.31", stable: false, notes: "修复\n甲：第一条" },
			{ version: "0.1.30", stable: true, notes: "" },
		],
		current: "0.1.30",
		target: { version: "0.1.34", notes: "修复\n丙：已并入清单" },
		track: "stable",
	});
	assert.deepEqual(
		across.pending.releases.map(({ version, groups }) => [version, groups[0].items.map(({ title }) => title)]),
		[
			["0.1.34", ["丙"]],
			["0.1.32", ["乙", "甲"]],
		],
	);
});

test("登记与转正：重跑不改回测试版，合并的说明只由版本号决定；超过上限按整行截断", () => {
	const published = addEntry(entries.slice(1), { version: "0.1.34", notes: `${entries[0].notes}\n`, stable: false });
	assert.deepEqual(published[0], { ...entries[0], stable: false });
	const first = promoteEntry(published, "0.1.34");
	assert.equal(first.entries[0].stable, true);
	assert.equal(
		first.notes,
		"新功能\n渠道：可以选测试版\n改进\n日志：分组显示\n修复\n删除：WSL 里的文件能删了\n字体：不再发虚",
	);
	assert.deepEqual(promoteEntry(first.entries, "0.1.34"), first, "重跑结果相同");
	assert.equal(addEntry(first.entries, { version: "0.1.34", notes: entries[0].notes, stable: false })[0].stable, true);
	assert.throws(() => promoteEntry(entries, "0.1.40"), /请先发布到测试版/);

	// 同一个号只能转一次，而且只能转最新的那个测试版。
	const betas = ["1.0.0-3", "1.0.0-2", "1.0.0"].map((version) => ({ version, stable: false, notes: version }));
	assert.throws(() => promoteEntry(betas, "1.0.0-2"), /最新的测试版是 1\.0\.0-beta\.3，不能转 1\.0\.0-beta\.2/);
	const done = promoteEntry([...betas, ...entries], "1.0.0-3");
	assert.equal(done.notes, "1.0.0-3\n1.0.0-2\n1.0.0");
	assert.deepEqual(promoteEntry(done.entries, "1.0.0-3"), done);
	const add = (version) => addEntry(done.entries, { version, notes: version, stable: false });
	assert.throws(() => add("1.0.0-4"), /1\.0\.0 已经转过稳定版，测试版要用更高的号/);
	assert.deepEqual(add("1.0.0-3"), done.entries, "重跑已经转过的那一版不受影响");
	assert.equal(add("1.0.1")[0].version, "1.0.1");

	const long = Array.from({ length: 200 }, (_, index) => `第${index}条：${"字".repeat(40)}`).join("\n");
	const merged = mergeNotes([{ notes: `新功能\n${long}` }]);
	assert(merged.length <= notesLimit);
	assert.match(merged, /字\n其余改动见更新后的更新日志。$/);
});

test("日志文件核对格式，随包与线上合并；只有线上写明没发过稳定版才算测试版", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-changelog-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const data = JSON.parse(changelogText(entries));
	assert.deepEqual(changelogEntries(data), entries);
	for (const broken of [
		undefined,
		{ product: "别的产品", versions: [] },
		{ product: "Flower Desktop", versions: [{ version: "1.0", notes: "" }] },
		{ product: "Flower Desktop", versions: [{ version: "1.0.0" }] },
		{ product: "Flower Desktop", versions: [...data.versions, data.versions[0]] },
	])
		assert.throws(() => changelogEntries(broken), /更新日志/);

	const notes = join(root, "说明");
	await mkdir(notes);
	await writeFile(join(notes, "0.1.33.txt"), entries[1].notes);
	await writeFile(join(notes, "0.1.35.txt"), "以后的版本");
	await writeFile(join(notes, "说明.txt"), "不是版本");
	// 带后缀的按标签写法起名；写成包里的样子或漏了后缀的不认。
	for (const name of ["0.2.0-beta.1", "0.2.0-beta.2", "0.2.0-2", "0.2.1"])
		await writeFile(join(notes, `${name}.txt`), name);
	assert.deepEqual(
		readNotes(notes).map(({ version }) => version),
		["0.2.0-2", "0.2.0", "0.1.35", "0.1.33"],
	);
	for (const name of ["0.2.0-beta.1", "0.2.0-beta.2", "0.2.0-2", "0.2.1"]) await rm(join(notes, `${name}.txt`));
	assert.deepEqual(
		readNotes(notes, "0.1.34").map(({ version }) => version),
		["0.1.33"],
	);

	const cache = join(root, "updates", "changelog.json");
	const options = { bundled: join(root, "没有.json"), notes, cache };
	const store = createChangelog(options);
	assert.equal(store.isBeta("0.1.33"), false, "没取到线上日志时不标");
	await store.update(data);
	assert.equal(store.isBeta("0.1.33"), true);
	assert.equal(store.isBeta("0.1.34"), false);
	assert.deepEqual(store.latest(), { stable: "0.1.34", beta: "0.1.34" });
	assert.equal(store.label("1.0.0-2"), "1.0.0 (2)", "日志里没有它时不冒充稳定版");
	assert.equal(store.label("1.0.0-2", false), "1.0.0-beta.2", "刚发现的新版本按所选的渠道算");
	const suffixed = [
		{ version: "1.0.1", stable: false, notes: "" },
		{ version: "1.0.0-2", stable: true, notes: "" },
		{ version: "1.0.0", stable: false, notes: "" },
	];
	await store.update({ product: "Flower Desktop", versions: suffixed });
	assert.deepEqual(store.latest(), { stable: "1.0.0", beta: "1.0.1-beta.1" });
	assert.equal(store.latest("1.0.1").behind, true, "用着比稳定版新的测试版");
	assert.equal(store.latest("1.0.0-2").behind, undefined, "测试版已经转正，是同一个包");
	assert.equal(store.latest("1.0.0").behind, undefined, "稳定版更高时直接更新过去");
	assert.deepEqual(
		["1.0.0", "1.0.0-2"].map((version) => store.label(version, true)),
		["1.0.0-beta.1", "1.0.0"],
		"以线上为准",
	);
	await store.update(data);
	assert.deepEqual(
		store.entries().map(({ version }) => version),
		["0.1.35", "0.1.34", "0.1.33", "0.1.32", "0.1.30"],
	);
	await assert.rejects(store.update({ versions: [] }), /更新日志/);
	assert.equal(store.isBeta("0.1.33"), true, "内容不对时保留原有的");
	assert.equal(createChangelog(options).isBeta("0.1.33"), true, "重启后断网仍记得");
	await writeFile(cache, "{");
	assert.equal(createChangelog(options).isBeta("0.1.33"), false);
	assert.match(await readFile(join(notes, "0.1.33.txt"), "utf8"), /渠道/);
	assert.deepEqual(combineEntries([{ version: "0.1.34", notes: "旧" }], entries)[0], entries[0]);
});
