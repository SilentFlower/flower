import assert from "node:assert/strict";
import test from "node:test";
import { launcherIn, repairShortcuts } from "../workbench/windows-shortcuts.mjs";

const root = "C:\\Users\\me\\AppData\\Local\\Programs\\示例工作台";
const launcher = `${root}\\Flower Desktop.exe`;
const version = (value) => `${root}\\versions\\${value}\\Flower Desktop.exe`;
const folder = "C:\\Users\\me\\Desktop";

/** 按文件名给出一个文件夹里的快捷方式，整理以后返回剩下的与改动数。@param {Record<string, object>} files 文件名 → 快捷方式 */
function repair(files, options = {}) {
	const store = new Map(Object.entries(files).map(([name, link]) => [`${folder}\\${name}.lnk`, link]));
	const links = {
		read: (path) => store.get(path),
		update: (path, change) => store.set(path, { ...store.get(path), ...change }),
		rename: (from, to) => {
			store.set(to, store.get(from));
			store.delete(from);
		},
		remove: (path) => store.delete(path),
	};
	const changed = repairShortcuts({
		root,
		launcher,
		folder,
		name: "示例办公",
		formerNames: ["示例工作台"],
		links,
		...options,
	});
	return { changed, left: Object.fromEntries([...store].map(([path, link]) => [path.split("\\").at(-1), link])) };
}

test("快捷方式：旧名字改成现在的产品名，图标与标识原样留着；大小写不同也认得出是同一个安装", () => {
	const link = { target: launcher.toUpperCase(), icon: "我的图标.ico", appUserModelId: "example.office" };
	assert.deepEqual(repair({ 示例工作台: link }), { changed: 1, left: { "示例办公.lnk": link } });
	assert.deepEqual(repair({ 示例办公: link }), { changed: 0, left: { "示例办公.lnk": link } }, "已经对的不写盘");
	assert.deepEqual(repair({}), { changed: 0, left: {} }, "用户删掉的不补");
});

test("快捷方式：指向某一版程序的改回启动入口，只改位置与图标，通知用的标识保留", () => {
	const hijacked = { target: version("0.1.32"), cwd: `${root}\\versions\\0.1.32`, toastActivatorClsid: "{1}" };
	const fixed = { target: launcher, cwd: root, icon: launcher, iconIndex: 0, toastActivatorClsid: "{1}" };
	assert.deepEqual(repair({ 示例工作台: hijacked }), { changed: 2, left: { "示例办公.lnk": fixed } });
	assert.deepEqual(repair({ 示例办公: hijacked }, { formerNames: [] }), { changed: 1, left: { "示例办公.lnk": fixed } });
});

test("快捷方式：重新安装后新旧各一个时删掉旧的；指向别处的、用户自己起名的都不碰", () => {
	const ours = { target: launcher };
	assert.deepEqual(repair({ 示例工作台: ours, 示例办公: ours }), { changed: 1, left: { "示例办公.lnk": ours } });
	for (const target of [
		"D:\\另一份\\Flower Desktop.exe",
		"D:\\另一份\\versions\\0.1.32\\Flower Desktop.exe",
		`${root}\\versions\\0.1.32\\别的程序.exe`,
		"",
	]) {
		const other = { target };
		const files = { 示例工作台: other, 示例办公: other };
		assert.deepEqual(repair(files), { changed: 0, left: { "示例工作台.lnk": other, "示例办公.lnk": other } }, target);
	}
	const taken = { target: "D:\\另一份\\Flower Desktop.exe" };
	const both = repair({ 示例工作台: ours, 示例办公: taken });
	assert.deepEqual(both, { changed: 0, left: { "示例工作台.lnk": ours, "示例办公.lnk": taken } }, "新名字被占用");
	assert.deepEqual(repair({ 小示: ours }), { changed: 0, left: { "小示.lnk": ours } });
});

test("启动入口：装过新安装包的用企业自己名字的，没有时用原名；还指着原名的快捷方式改过去", () => {
	const named = `${root}\\officeWork.exe`;
	assert.equal(
		launcherIn(root, "officeWork", (path) => path === named),
		named,
	);
	assert.equal(
		launcherIn(root, "officeWork", () => false),
		launcher,
	);
	assert.equal(
		launcherIn(root, undefined, () => true),
		launcher,
		"开源版",
	);
	const { changed, left } = repair({ 示例办公: { target: launcher } }, { launcher: named });
	assert.deepEqual([changed, left["示例办公.lnk"].target], [1, named]);
	assert.equal(repair({ 示例办公: { target: named } }, { launcher: named }).changed, 0);
});
