import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { unsignedArm } from "../scripts/build-components.mjs";
import { officialPlugins } from "../workbench/official-plugins.mjs";

const arm = 0x0100000c;
const intel = 0x01000007;

/** 一段 64 位 Mach-O：只有文件头与加载命令。@param {number} cpu 架构 @param {number[]} commands 命令类型 @returns {Buffer} 内容 */
function macho(cpu, commands) {
	const bytes = Buffer.alloc(32 + commands.length * 16);
	bytes.writeUInt32LE(0xfeedfacf, 0);
	bytes.writeUInt32LE(cpu, 4);
	bytes.writeUInt32LE(commands.length, 16);
	for (const [index, command] of commands.entries()) {
		bytes.writeUInt32LE(command, 32 + index * 16);
		bytes.writeUInt32LE(16, 36 + index * 16);
	}
	return bytes;
}

/** 通用二进制。@param {Buffer[]} slices 各架构的内容 @returns {Buffer} 内容 */
function universal(slices) {
	const header = Buffer.alloc(8 + slices.length * 20);
	header.writeUInt32BE(0xcafebabe, 0);
	header.writeUInt32BE(slices.length, 4);
	let offset = header.length;
	for (const [index, slice] of slices.entries()) {
		header.writeUInt32BE(offset, 8 + index * 20 + 8);
		offset += slice.length;
	}
	return Buffer.concat([header, ...slices]);
}

test("打组件：认得出没签名的 arm64 程序，Intel 与别的文件不管", () => {
	const signed = macho(arm, [0x19, 0x1d]);
	const unsigned = macho(arm, [0x19, 0x2]);
	assert.equal(unsignedArm(signed), false);
	assert.equal(unsignedArm(unsigned), true);
	assert.equal(unsignedArm(macho(intel, [0x19])), false);
	assert.equal(unsignedArm(universal([macho(intel, [0x19]), signed])), false);
	assert.equal(unsignedArm(universal([macho(intel, [0x19]), unsigned])), true);
	assert.equal(unsignedArm(Buffer.from("cafebabe00000041".padEnd(80, "0"), "hex")), false, "Java 的 .class");
	assert.equal(unsignedArm(Buffer.from("短")), false);
});

test("打组件：来源都有地址与摘要，转图片组件的版本与锁文件一致，插件要的组件都有配方", async () => {
	const read = async (path) =>
		JSON.parse(await readFile(new URL(`../scripts/components/${path}`, import.meta.url), "utf8"));
	const sources = await read("sources.json");
	const { python } = sources;
	const files = [
		sources["office-view"].runtime,
		...python.wheels,
		...Object.values(python.platforms).flatMap(({ archive, wheels }) => [archive, ...wheels]),
	];
	for (const { url, sha256 } of files) {
		assert.match(url, /^https:\/\//);
		assert.match(sha256, /^[a-f\d]{64}$/);
	}
	const { packages } = await read("office-view/package-lock.json");
	assert.equal(packages["node_modules/@deepseek-ai/libreoffice-kit"].version, sources["office-view"].version);
	for (const [name, { integrity }] of Object.entries(packages)) assert(!name || integrity, name);
	assert.deepEqual([...officialPlugins["flower-office"]].sort(), Object.keys(sources).sort());
});
