import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { brand } from "../workbench/brand.mjs";

const workbench = new URL("../workbench/", import.meta.url);
const read = (path) => readFileSync(new URL(path, workbench), "utf8");
// 去掉注释再查，说明文字里提到产品名不算写死。
const code = (source) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

test("产品名与短名两端一致；界面脚本不写死产品名，托盘两项都用产品名", () => {
	const window = {};
	runInNewContext(read("ui/kernel/brand.js"), { window, Object });
	assert.deepEqual({ ...window.flowerBrand }, { ...brand });
	assert.deepEqual({ ...brand }, { product: "Flower Desktop", name: "Flower" });

	const scripts = [
		"renderer.js",
		// Windows 上递归列出的子路径用反斜杠，统一成正斜杠再比。
		...readdirSync(new URL("ui/", workbench), { recursive: true }).map((name) => `ui/${name.replaceAll("\\", "/")}`),
	].filter((path) => path.endsWith(".js") && path !== "ui/kernel/brand.js");
	const hardcoded = scripts.filter((path) => code(read(path)).includes(brand.product));
	assert.deepEqual(hardcoded, [], "界面里的产品名应读 window.flowerBrand");

	const main = code(read("main.mjs"));
	// 托盘菜单由 plugin-entries.mjs 的 trayTemplate 生成（中间夹插件条目），产品名由 main.mjs 传入。
	assert.match(main, /trayTemplate\(\{\s*product: brand\.product,/);
	const tray = code(read("plugin-entries.mjs"));
	assert.match(tray, /label: `打开 \$\{product\}`/);
	assert.match(tray, /label: `退出 \$\{product\}`/);
	assert.doesNotMatch(main, /title: "Flower Desktop"/);
});
