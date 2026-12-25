import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { brand } from "../workbench/brand.mjs";

const workbench = new URL("../workbench/", import.meta.url);
const read = (path) => readFileSync(new URL(path, workbench), "utf8");
// 去掉注释再查，说明文字里提到产品名不算写死。
const code = (source) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

test("产品名与短名两端一致；界面脚本不写死产品名与短名，托盘两项都用产品名", () => {
	const window = {};
	runInNewContext(read("ui/kernel/brand.js"), { window, Object, URL, Blob });
	assert.deepEqual({ ...window.flowerBrand }, { ...brand, avatar: "./ui/flower-avatar.webp" });
	assert.deepEqual({ ...brand }, { product: "Flower Desktop", name: "Flower" });
	// 企业版：产品名、短名与头像由 preload 交来，头像字节转成 blob 地址（CSP 不放行 data 地址）。
	const bytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>');
	const enterprise = { flower: { policy: { brand: { product: "示例工作台", name: "小助", avatar: { type: "image/svg+xml", bytes } } } } };
	runInNewContext(read("ui/kernel/brand.js"), { window: enterprise, Object, URL, Blob });
	assert.equal(enterprise.flowerBrand.product, "示例工作台");
	assert.equal(enterprise.flowerBrand.name, "小助");
	assert.match(enterprise.flowerBrand.avatar, /^blob:/);

	const scripts = [
		"renderer.js",
		// Windows 上递归列出的子路径用反斜杠，统一成正斜杠再比。
		...readdirSync(new URL("ui/", workbench), { recursive: true }).map((name) => `ui/${name.replaceAll("\\", "/")}`),
	].filter((path) => path.endsWith(".js") && path !== "ui/kernel/brand.js");
	const hardcoded = scripts.filter((path) => code(read(path)).includes(brand.product));
	assert.deepEqual(hardcoded, [], "界面里的产品名应读 window.flowerBrand");
	// 短名也不写死（企业版按策略换名字）：只给开发者看的控制台输出不算。
	const named = scripts.filter((path) =>
		code(read(path))
			.split("\n")
			.some((line) => /\bFlower\b/.test(line) && !/console\.(warn|log|error)/.test(line)),
	);
	assert.deepEqual(named, [], "界面里称呼助手应读 window.flowerBrand.name");
	// 页面里的静态文案：称呼助手处包成 data-brand-name 由 renderer 填写；标题与字标、执行者缺省项由脚本改写。
	const page = read("index.html")
		.replace(/<span data-brand-name>Flower<\/span>/g, "")
		.replace(/<title>Flower Desktop<\/title>|id="title" hidden>Flower Desktop<|aria-label="Flower">FLOWER<|<option value="">Flower<\/option>/g, "");
	assert.doesNotMatch(page, /\bFlower\b/, "页面静态文案里称呼助手应包成 <span data-brand-name>");

	const main = code(read("main.mjs"));
	// 托盘菜单由 plugin-entries.mjs 的 trayTemplate 生成（中间夹插件条目），产品名由 main.mjs 传入。
	assert.match(main, /trayTemplate\(\{\s*product: brand\.product,/);
	const tray = code(read("plugin-entries.mjs"));
	assert.match(tray, /label: `打开 \$\{product\}`/);
	assert.match(tray, /label: `退出 \$\{product\}`/);
	assert.doesNotMatch(main, /title: "Flower Desktop"/);
});
