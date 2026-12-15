import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { avatarPresets, createPartners, partnerFields } from "../workbench/partners.mjs";

// 最小的合法 PNG 头：目录只核对签名，图像解码由 Main 负责。
const png = (tail = "a") =>
	Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(tail)]);
const base = {
	name: "小审",
	intro: "审查改动",
	persona: "逐项审查。",
	writeMode: "read",
	avatar: { preset: "a01" },
};

async function setup(t) {
	const directory = await mkdtemp(join(tmpdir(), "flower-partners-"));
	t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }));
	let clock = 1_000;
	const logs = [];
	const open = async () => {
		const partners = createPartners(directory, { now: () => ++clock, log: (entry) => logs.push(entry) });
		await partners.load();
		return partners;
	};
	return { directory, logs, open, partners: await open() };
}

test("资料校验：名字、简介、人设、权限档、模型与模板", () => {
	assert.deepEqual(partnerFields({ ...base, name: "  小 \n 审 ", model: { serviceId: "s", modelId: "m" } }), {
		name: "小 审",
		intro: "审查改动",
		persona: "逐项审查。",
		writeMode: "read",
		model: { serviceId: "s", modelId: "m" },
	});
	assert.throws(() => partnerFields({ ...base, name: "" }), /请填写伙伴的名字（最多 20 个字）/);
	assert.throws(() => partnerFields({ ...base, name: "长".repeat(21) }), /最多 20 个字/);
	assert.throws(() => partnerFields({ ...base, intro: "介".repeat(81) }), /简介最多 80 个字/);
	assert.throws(() => partnerFields({ ...base, persona: "设".repeat(4001) }), /人设最多 4000 个字/);
	assert.throws(() => partnerFields({ ...base, writeMode: "admin" }), /请选择新对话的权限/);
	assert.throws(() => partnerFields({ ...base, model: { serviceId: "" } }), /请选择模型库里的模型/);
	assert.throws(() => partnerFields({ ...base, template: "sales" }), /无效的伙伴模板/);
	// 人设可以多行，统一换行符。
	assert.equal(partnerFields({ ...base, persona: "第一行\r\n第二行" }).persona, "第一行\n第二行");
});

test("新建、改名查重、头像、上限与删除", async (t) => {
	const { directory, partners, open } = await setup(t);
	const reviewer = await partners.save({ ...base, template: "review" });
	assert.match(reviewer.id, /^[a-f\d-]{36}$/);
	assert.deepEqual(reviewer.avatar, { preset: "a01" });
	assert.equal(reviewer.template, "review");
	await assert.rejects(partners.save({ ...base, name: "小审 " }), /已有叫「小审」的伙伴/);
	// 内置头像只认 a01–a12；表情头像不再接受。
	assert.deepEqual(avatarPresets, ["a01", "a02", "a03", "a04", "a05", "a06", "a07", "a08", "a09", "a10", "a11", "a12"]);
	for (const avatar of [{ preset: "a13" }, { emoji: "🧪", color: "#123456" }, {}, { keep: true }])
		await assert.rejects(partners.save({ ...base, name: "小测", avatar }), /请选择头像/);
	assert.deepEqual((await partners.save({ ...base, name: "小文", avatar: { preset: "a12" } })).avatar, {
		preset: "a12",
	});

	// 换成图片：写入新文件；再换一次删掉旧图；保留头像时原样沿用。
	await assert.rejects(
		partners.save({ ...base, id: reviewer.id, avatar: { png: Buffer.from("not png") } }),
		/不超过 5 MB 的 PNG、JPEG 或 WebP/,
	);
	const first = await partners.save({ ...base, id: reviewer.id, avatar: { png: png("1") } });
	assert.match(first.avatar.image, new RegExp(`^${reviewer.id}-\\d+\\.png$`));
	assert.deepEqual(Object.keys(first.avatar), ["image"]);
	assert.deepEqual(await partners.avatar(reviewer.id), png("1"));
	const second = await partners.save({ ...base, id: reviewer.id, avatar: { png: png("2") } });
	assert.deepEqual(await readdir(join(directory, "partners", "avatars")), [second.avatar.image]);
	const kept = await partners.save({ ...base, id: reviewer.id, intro: "新简介", avatar: { keep: true } });
	assert.deepEqual([kept.avatar, kept.intro, kept.createdAt], [second.avatar, "新简介", reviewer.createdAt]);
	assert.ok(kept.updatedAt > reviewer.updatedAt);
	// 改自己的名字时不和自己查重。
	assert.equal((await partners.save({ ...kept, avatar: { keep: true }, name: "小审" })).name, "小审");

	// 重启后读回同样的内容。
	const reopened = await open();
	assert.deepEqual(reopened.list(), partners.list());

	// 换回内置头像时删掉上传的图片。
	const preset = await partners.save({ ...kept, avatar: { preset: "a02" } });
	assert.deepEqual(preset.avatar, { preset: "a02" });
	assert.deepEqual(await readdir(join(directory, "partners", "avatars")), []);
	assert.equal(await partners.avatar(reviewer.id), undefined);

	// 删除：头像一并删掉；删过的再操作给出提示。
	await partners.save({ ...kept, avatar: { png: png("3") } });
	await partners.remove(reviewer.id);
	assert.deepEqual(await readdir(join(directory, "partners", "avatars")), []);
	assert.equal(partners.get(reviewer.id), undefined);
	await assert.rejects(partners.remove(reviewer.id), /这位伙伴已删除/);
	await assert.rejects(partners.save({ ...base, id: reviewer.id }), /这位伙伴已删除/);

	// 最多 30 位。
	for (let index = partners.list().length; index < 30; index++) await partners.save({ ...base, name: `伙伴${index}` });
	await assert.rejects(partners.save({ ...base, name: "第三十一" }), /最多 30 位伙伴/);
});

test("读不出时不写盘：损坏的文件改名备份，版本未知或条目不合规时不能修改", async (t) => {
	const { directory, logs, open } = await setup(t);
	const location = join(directory, "partners", "index.json");
	await mkdir(join(directory, "partners"), { recursive: true });

	await writeFile(location, "{坏");
	const fresh = await open();
	assert.deepEqual(fresh.list(), []);
	assert.equal(fresh.unavailable(), undefined);
	assert.ok((await readdir(join(directory, "partners"))).some((name) => name.startsWith("index.json.broken-")));
	assert.equal(logs.at(-1).category, "partners-file-broken");

	const future = JSON.stringify({ version: 2, partners: [] });
	await writeFile(location, future);
	const newer = await open();
	assert.match(newer.unavailable(), /伙伴资料暂时无法读取/);
	await assert.rejects(newer.save(base), /伙伴资料暂时无法读取/);
	assert.equal(await readFile(location, "utf8"), future);

	const invalid = JSON.stringify({ version: 1, partners: [{ id: "x", name: "坏" }] });
	await writeFile(location, invalid);
	assert.match((await open()).unavailable(), /伙伴资料暂时无法读取/);
	assert.equal(await readFile(location, "utf8"), invalid);
});

test("开发期的表情头像读盘时换成内置头像，不写盘；下次保存落成新格式", async (t) => {
	const { directory, open } = await setup(t);
	const location = join(directory, "partners", "index.json");
	await mkdir(join(directory, "partners"), { recursive: true });
	const id = "0000000b-0000-4000-8000-000000000001";
	const other = "00000000-0000-4000-8000-000000000002";
	const stored = JSON.stringify({
		version: 1,
		partners: [
			{ id, ...base, avatar: { emoji: "🔍", color: "#4f7cac" }, createdAt: 1, updatedAt: 1 },
			{
				id: other,
				...base,
				name: "小测",
				avatar: { image: `${other}-5.png`, color: "#2e8b57" },
				createdAt: 2,
				updatedAt: 2,
			},
		],
	});
	await writeFile(location, stored);
	const partners = await open();
	assert.equal(partners.unavailable(), undefined);
	// 0x0000000b = 11，按 12 张取余落在第 12 张；同一 ID 每次都换成同一张。
	assert.deepEqual(partners.get(id).avatar, { preset: "a12" });
	assert.deepEqual((await open()).get(id).avatar, { preset: "a12" });
	// 上传的图片照旧，颜色不再保留。
	assert.deepEqual(partners.get(other).avatar, { image: `${other}-5.png` });
	assert.equal(await readFile(location, "utf8"), stored);

	await partners.save({ ...partners.get(id), avatar: { keep: true } });
	const written = JSON.parse(await readFile(location, "utf8")).partners;
	assert.deepEqual(
		written.map(({ avatar }) => avatar),
		[{ preset: "a12" }, { image: `${other}-5.png` }],
	);
});
