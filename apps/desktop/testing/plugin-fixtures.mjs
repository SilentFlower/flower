import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import JSZip from "jszip";

// 插件验收用的插件包（在开发机上生成，交给 verify-plugins-windows.mjs）：正常版本、升级、同版本重装、入口出错与越界路径的坏包。
// 用法：node testing/plugin-fixtures.mjs <输出目录>
const [outputArg] = process.argv.slice(2);
if (!outputArg) throw new Error("用法：node testing/plugin-fixtures.mjs <输出目录>");
const output = resolve(outputArg);
await mkdir(output, { recursive: true });

const manifest = (version) => ({
	id: "qa-hello",
	name: "问候卡片",
	version,
	description: "验收用插件：设置页、输入框按钮、样式表与一款皮肤。",
	publisher: "Flower QA",
	flower: "1.0",
	renderer: "ui.mjs",
	styles: ["ui.css"],
	themes: [
		{
			id: "qa-dusk",
			name: "暮色",
			tokens: { light: { "--canvas": "#f4efe6" }, dark: { "--canvas": "#1d1a16" } },
			css: "dusk.css",
		},
	],
});
// 入口模块经包内相对路径引入文字，验证模块地址与相对依赖共用同一前缀。
const entry = `import { label } from "./lib/text.mjs";

export function activate(ctx) {
	const { element } = ctx.components;
	ctx.settings.add({
		id: "qa-hello",
		title: "问候卡片",
		icon: "grip",
		group: "main",
		order: 900,
		mount(pane) {
			const card = element("p", "qa-hello-card", label);
			card.id = "qa-hello-text";
			pane.append(card);
			return {};
		},
	});
	ctx.composer.addButton({ id: "qa-hello", title: "问候", icon: "grip", onClick: () => ctx.actions.appendPrompt(label) });
	ctx.storage.set("starts", (ctx.storage.get("starts") ?? 0) + 1);
	return () => {
		window.qaHelloCleanups = (window.qaHelloCleanups ?? 0) + 1;
	};
}
`;
const icon =
	'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" fill="#c2603f"/></svg>';

/** 写一个插件包。@param {string} name 文件名 @param {(zip: JSZip) => void} fill 包内容 */
async function pack(name, fill) {
	const zip = new JSZip();
	fill(zip);
	await writeFile(
		join(output, `${name}.flower-plugin`),
		await zip.generateAsync({ type: "nodebuffer", platform: "UNIX", compression: "DEFLATE" }),
	);
	console.log(`已生成 ${name}.flower-plugin`);
}

/** 正常的插件包。@param {string} version 版本 @param {string} label 设置页显示的文字 @returns {(zip: JSZip) => void} 包内容 */
const hello = (version, label) => (zip) => {
	zip.file("flower-plugin.json", JSON.stringify(manifest(version), null, "\t"));
	zip.file("ui.mjs", entry);
	zip.file("lib/text.mjs", `export const label = ${JSON.stringify(label)};\n`);
	zip.file("ui.css", '.qa-hello-card { color: rgb(12, 34, 56); background: url("icon.svg") no-repeat right center; }\n');
	zip.file("icon.svg", icon);
	zip.file("dusk.css", '[data-region="app"] { accent-color: rgb(1, 2, 3); }\n');
};

await pack("qa-hello-1.0.0", hello("1.0.0", "你好，版本 1.0.0"));
await pack("qa-hello-1.1.0", hello("1.1.0", "你好，版本 1.1.0"));
await pack("qa-hello-1.1.0-again", hello("1.1.0", "你好，版本 1.1.0（重装）"));
await pack("qa-hello-2.0.0-broken", (zip) => {
	hello("2.0.0", "不会显示")(zip);
	zip.file("ui.mjs", 'export function activate() {\n\tthrow new Error("验收：入口故意出错");\n}\n');
});
await pack("qa-escape", (zip) => {
	hello("1.0.0", "越界")(zip);
	zip.file("../escape.mjs", "export {};", { createFolders: false });
});
