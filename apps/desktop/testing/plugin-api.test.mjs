import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { pluginApiVersion } from "../workbench/plugin-manifest.mjs";
import { apiSurface, iconNames } from "./plugin-api-surface.mjs";

const kit = new URL("../plugin-kit/", import.meta.url);
const read = (name) => readFileSync(new URL(name, kit), "utf8");
// 已发布的快照：解析后重新序列化的 SHA-256（不受缩进与换行影响）。发布后不再改，新增接口另起下一个版本的快照。
const published = {
	"1.0": "171726c5646c66bead70355028f896a499658649329beedbfae25cbad622102e",
	1.1: "835f80e658c4eb3ae43b2fe58c046b9c471595202a42c093468518659a489835",
	1.2: "c4eee13b5c7a84683d0ac4e004fbda7aaea9617626206f1a145af14877b24323",
	1.3: "1e78a9684f98c0bce92b0e3b954d1439884ddeee7b722bbce7430d3c053f3a00",
	1.4: "418d410389ac7d003db3f1d65f2ee43733eff032220fdca8f8c4366c7586e4ea",
	1.5: "1331477d863ec270bc1ab335edfb77b3328a863fc388eadf1e499deffe229cbc",
	1.6: "193bb42fb4abbc8ead68900cbc828687a3bb7e305e7a403ade5772e42405bcce",
	1.7: "e605e933da1182563c511b5eb19430f7f4eb9b153fe6f3d3c6f4df9b9807f5e6",
	1.8: "542114782728058b6c756f710b24323dbd600b8e232eadfa7dcb60346fe85e8c",
	1.9: "09944165025d2cfb7c02a5de86d49aac150001b3ecdc5dd7b457f1a03d8deaf5",
	"1.10": "8d12eebf78af8d08302e9206a3f27e8cccf4893946f3c35f245f18319cd3d5ec",
	1.11: "f5e7038b7f5e87ef6ef2af38a0270a57ddb05553fe36f49035c574c1d3ae7c34",
	1.12: "55d2519eb71d2ec7e9f5df6dd5a7196d6903c8cfb7a212760dd6641f68d3115a",
	1.13: "94a77aa96c0497bb20c8105f238a619ed13b783682a922ab3b98165fe10a975a",
	1.14: "487bfc1e459f0f6062268083541f138ac383f2fab865c80b24aa73419cec303e",
	1.15: "cd3ad8b41c05d5da008b1498a267ada35668444ee6681438040e55feaab4d264",
	1.16: "07ffb473b4e3eca3b572b219775a3e0a268cd9d89fc5b66ee007084967a50f8c",
	1.17: "1362f30404df3b8b085e40f1e3f0b94fc48eba46d2831d1f6a5de7d2746d1432",
	1.18: "b8c6eace42cf67b9d34697463d6dec415db927173321b60b16d595e642328c55",
};
const snapshots = readdirSync(kit)
	.map((name) => /^api-(\d+)\.(\d+)\.json$/.exec(name))
	.filter(Boolean)
	.map(([name, major, minor]) => ({ name, version: `${major}.${minor}`, major: Number(major), minor: Number(minor) }));

/**
 * 把接口清单摊成一项一个名字，便于比对与报错。
 * @param {ReturnType<typeof apiSurface>} surface 接口清单 @returns {Set<string>} 名字
 */
function names(surface) {
	return new Set([
		...surface.ctx.map((key) => `ctx.${key}`),
		...Object.entries(surface.methods).flatMap(([key, list]) => list.map((method) => `ctx.${key}.${method}`)),
		...surface.events.map((name) => `事件 ${name}`),
		...Object.entries(surface.manifest).flatMap(([group, list]) => list.map((name) => `清单 ${group}.${name}`)),
		...surface.tokens.map((name) => `变量 ${name}`),
		...surface.markers.regions.map((name) => `区域 ${name}`),
		...surface.markers.parts.map((name) => `部件 ${name}`),
		...surface.views.map((name) => `视图 ${name}`),
	]);
}
const minus = (left, right) => [...left].filter((name) => !right.has(name));
const current = apiSurface();
const now = names(current);

test("插件接口冻结：内核与清单检查的接口版本一致；当前接口与本版本的快照一致（新增要升次版本另起快照）", () => {
	assert.equal(
		current.version,
		pluginApiVersion,
		"ui/kernel/plugins.js 的 apiVersion 与 plugin-manifest.mjs 的 pluginApiVersion 要一致",
	);
	const snapshot = snapshots.find(({ version }) => version === pluginApiVersion);
	assert.ok(snapshot, `缺少当前版本的快照 plugin-kit/api-${pluginApiVersion}.json`);
	const frozen = names(JSON.parse(read(snapshot.name)));
	assert.deepEqual(
		minus(frozen, now),
		[],
		"接口少了或改了名：改名要先在次版本里加上新名、旧名保留并在控制台告警，到下一个主版本才删",
	);
	const [major, minor] = pluginApiVersion.split(".").map(Number);
	assert.deepEqual(
		minus(now, frozen),
		[],
		`新增了接口：把 pluginApiVersion（plugin-manifest.mjs）与 apiVersion（ui/kernel/plugins.js）升到 ${major}.${minor + 1}，` +
			`用 node testing/plugin-api-surface.mjs > plugin-kit/api-${major}.${minor + 1}.json 记下快照，手册写上新增项`,
	);
});

test("插件接口冻结：已发布的快照不再改，每份快照都已登记；同一主版本的旧快照一项不少", () => {
	const [hostMajor, hostMinor] = pluginApiVersion.split(".").map(Number);
	for (const { name, version, major, minor } of snapshots) {
		const text = read(name);
		const digest = createHash("sha256")
			.update(JSON.stringify(JSON.parse(text)))
			.digest("hex");
		assert.equal(digest, published[version], `${name} 已发布不能再改；新快照要在本测试的 published 里登记`);
		assert.equal(JSON.parse(text).version, version);
		if (major === hostMajor && minor <= hostMinor)
			assert.deepEqual(minus(names(JSON.parse(text)), now), [], `${name} 里的接口在 ${pluginApiVersion} 还要在`);
	}
	assert.deepEqual(Object.keys(published).sort(), snapshots.map(({ version }) => version).sort());
});

test("插件接口冻结：图标只增不删，新增的记进 plugin-kit/api-icons.json（不升版本）", () => {
	const listed = new Set(JSON.parse(read("api-icons.json")));
	const icons = new Set(iconNames());
	assert.deepEqual(minus(listed, icons), [], "图标删掉了：插件的皮肤与 ctx.icons.replace 可能在用，已有的不删");
	assert.deepEqual(minus(icons, listed), [], "新增了图标：记进 plugin-kit/api-icons.json");
});

test("插件接口冻结：手册写到每个 ctx 接口、方法（与所属接口在同一行）与事件", () => {
	const readme = read("README.md");
	const rows = readme.split("\n").filter((line) => line.startsWith("|"));
	const missing = [
		...current.ctx.filter((key) => !readme.includes(`ctx.${key}`)).map((key) => `ctx.${key}`),
		...Object.entries(current.methods).flatMap(([key, list]) =>
			list
				.filter((method) => !rows.some((row) => row.includes(`ctx.${key}`) && row.includes(`${method}(`)))
				.map((method) => `ctx.${key}.${method}`),
		),
		...current.events.filter((name) => !readme.includes(`\`${name}\``)).map((name) => `事件 ${name}`),
	];
	assert.deepEqual(missing, [], "手册缺少这些接口的说明");
});
