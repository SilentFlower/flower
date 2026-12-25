import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { newerVersion, packagedVersion, versionPattern } from "../workbench/desktop-version.mjs";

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

test("打包后的完整版本：构建标记是程序版本本身或带构建号时用它，读不到、对不上时用程序版本", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "flower-version-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const executable = join(directory, "Flower Desktop.exe");
	assert.equal(packagedVersion(executable, "0.1.21"), "0.1.21", "没有标记");
	const marker = (value) => writeFile(join(directory, "flower-desktop-build.json"), value);
	await marker("不是 JSON");
	assert.equal(packagedVersion(executable, "0.1.21"), "0.1.21");
	for (const [version, expected] of [
		["0.1.21-2", "0.1.21-2"],
		["0.1.21", "0.1.21"],
		["0.1.22-2", "0.1.21"],
		["0.1.2-2", "0.1.21"],
		["0.1.21-1", "0.1.21"],
		[21, "0.1.21"],
	]) {
		await marker(JSON.stringify({ version }));
		assert.equal(packagedVersion(executable, "0.1.21"), expected, String(version));
	}
	await marker("null");
	assert.equal(packagedVersion(executable, "0.1.21"), "0.1.21");
});
