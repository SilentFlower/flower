import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	newerVersion,
	packagedVersion,
	parseLabel,
	sameRelease,
	versionLabel,
	versionPattern,
} from "../workbench/desktop-version.mjs";

test("版本号：三段或带构建号 2～9999，前导零、四段、空白与 -0/-1 都不收", () => {
	for (const version of ["0.1.21", "0.1.21-2", "0.1.21-10", "0.1.21-9999", "12345678.0.1"])
		assert.ok(versionPattern.test(version), version);
	for (const version of [
		"0.1.21-0",
		"0.1.21-1",
		"0.1.21-02",
		"0.1.21-10000",
		"01.1.21",
		"0.1.21.2",
		"0.1",
		" 0.1.21",
		"0.1.21\n",
		"0.1.21-",
	])
		assert.ok(!versionPattern.test(version), JSON.stringify(version));
});

test("比较：先比开源版本，相同时比构建号，不带构建号的最旧", () => {
	const ordered = ["0.1.9", "0.1.21", "0.1.21-2", "0.1.21-3", "0.1.21-10", "0.1.22", "0.2.0", "1.0.0"];
	for (const [index, older] of ordered.entries())
		for (const newer of ordered.slice(index + 1)) {
			assert.equal(newerVersion(newer, older), true, `${newer} > ${older}`);
			assert.equal(newerVersion(older, newer), false, `${older} < ${newer}`);
		}
	for (const version of ordered) assert.equal(newerVersion(version, version), false, "相同的不算新");
	assert.equal(newerVersion("0.1.21-1", "0.1.21"), false, "无效的版本号不算新");
	assert.equal(newerVersion("0.1.22", undefined), false);
});

test("打包后的完整版本：标记写明是和这个程序一起打包的才用它，读不到、对不上时用程序版本", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "flower-version-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	assert.equal(packagedVersion(directory, "0.2.0"), "0.2.0", "没有标记");
	const marker = (value) => writeFile(join(directory, "flower-desktop-build.json"), value);
	await marker("不是 JSON");
	assert.equal(packagedVersion(directory, "0.2.0"), "0.2.0");
	for (const [version, base, expected] of [
		["1.0.0", "0.2.0-3", "1.0.0"],
		["1.0.0-2", "0.2.0-3", "1.0.0-2"],
		["0.2.0-3", "0.2.0-3", "0.2.0-3"],
		["1.0.0", "0.2.0", "0.2.0-3"],
		["1.0.0", undefined, "0.2.0-3"],
		["1.0.0-1", "0.2.0-3", "0.2.0-3"],
		[21, "0.2.0-3", "0.2.0-3"],
	]) {
		await marker(JSON.stringify({ version, base }));
		assert.equal(packagedVersion(directory, "0.2.0-3"), expected, `${version} ${base}`);
	}
	await marker("null");
	assert.equal(packagedVersion(directory, "0.2.0"), "0.2.0");
});

test("给人看的写法：测试版带 -beta.N，转正后去掉，没取到日志时写第几次打包；0.2.0 之前的原样", () => {
	for (const [version, beta, released, unknown] of [
		["0.2.0", "0.2.0-beta.1", "0.2.0", "0.2.0 (1)"],
		["0.2.0-2", "0.2.0-beta.2", "0.2.0", "0.2.0 (2)"],
		["1.0.0-12", "1.0.0-beta.12", "1.0.0", "1.0.0 (12)"],
		["0.1.34", "0.1.34", "0.1.34", "0.1.34"],
		["0.1.22-2", "0.1.22-2", "0.1.22-2", "0.1.22-2"],
	]) {
		assert.deepEqual(
			[false, true, undefined].map((stable) => versionLabel(version, stable)),
			[beta, released, unknown],
		);
		assert.equal(parseLabel(beta), version, "标签写法换得回来");
	}
	for (const label of [
		"0.2.0",
		"1.0.0-2",
		"1.0.0-beta",
		"1.0.0-beta.0",
		"1.0.0-beta.01",
		"1.0.0-beta.10000",
		"01.0.0-beta.1",
		"0.1.34-beta.1",
		"1.0-beta.1",
		"",
		undefined,
	])
		assert.equal(parseLabel(label), undefined, String(label));
	assert.deepEqual([sameRelease("1.0.0", "1.0.0-3"), sameRelease("1.0.0-3", "1.0.1-3")], [true, false]);
});

test("流水线换版本写法：标签写法打印包里的版本，不带后缀的新版本号报错", () => {
	const run = (...args) =>
		spawnSync(process.execPath, [fileURLToPath(new URL("../scripts/version.mjs", import.meta.url)), ...args], {
			encoding: "utf8",
		});
	for (const [label, version] of [
		["0.2.0-beta.1", "0.2.0"],
		["0.2.0-beta.3", "0.2.0-3"],
		["0.1.34", "0.1.34"],
	])
		assert.equal(run(label).stdout, `${version}\n`);
	for (const label of ["0.2.0", "", undefined]) assert.notEqual(run(...(label === undefined ? [] : [label])).status, 0);
});
