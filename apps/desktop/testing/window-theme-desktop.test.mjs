import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { release, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { launchDesktop } from "./desktop-harness.mjs";

const dark = {
	mode: "dark",
	scheme: "dark",
	skin: "ink-test",
	background: "#101820",
	symbol: "#FAFAFA",
	material: "none",
};
const windows = process.platform === "win32";
// 与 Main 的判断一致：Windows 11 22H2（内部版本 22621）起才支持系统材质。
const material = windows && Number(release().split(".")[2]) >= 22621;

test("页面算出的窗口外观改到原生窗口并记下，下次按强制的深浅创建窗口，不闪内置底色", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-window-theme-"));
	const desktop = await launchDesktop(root);
	t.after(async () => {
		await desktop.close();
		await rm(root, { recursive: true, force: true });
	});
	// 首次启动没有记录，按系统浅色用内置底色。
	assert.equal(desktop.window.options.backgroundColor, "#f3f3f1");
	await desktop.api.setWindowTheme(dark);
	assert.deepEqual(desktop.window.appearance, [...(windows ? [["overlay", "#fafafa"]] : []), ["background", "#101820"]]);
	const saved = JSON.parse(await readFile(join(root, "profile", "local-workbench", "window-theme.json"), "utf8"));
	assert.deepEqual(saved, {
		mode: "dark",
		skin: "ink-test",
		material: "none",
		dark: { background: "#101820", symbol: "#fafafa" },
	});
	// 系统仍是浅色，但外观强制深色：下次创建窗口直接用记下的深色底。
	await desktop.restart();
	assert.equal(desktop.window.options.backgroundColor, "#101820");
	await desktop.api.setWindowTheme({ ...dark, material: "mica" });
	await desktop.restart();
	if (material) {
		// 先换材质再设透明底（去掉材质时 Electron 会把底色重置为白色）；下次启动直接带材质创建。
		assert.equal(desktop.window.options.backgroundColor, "#00000000");
		assert.equal(desktop.window.options.backgroundMaterial, "mica");
		await desktop.api.setWindowTheme(dark);
		assert.deepEqual(desktop.window.appearance.slice(-2), [
			["material", "none"],
			["background", "#101820"],
		]);
	} else {
		// 不支持系统材质：窗口底色保持实色，也不带材质参数。
		assert.equal(desktop.window.options.backgroundColor, "#101820");
		assert.equal(desktop.window.options.backgroundMaterial, undefined);
	}
	for (const value of [
		"dark",
		{ ...dark, background: "red" },
		{ ...dark, material: "glass" },
		{ ...dark, skin: "../x" },
	])
		await assert.rejects(desktop.api.setWindowTheme(value), /无效的窗口外观/);
});
