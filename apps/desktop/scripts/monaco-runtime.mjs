import { access, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

/** 打包时随 monaco-editor 保留的文件：只带压缩构建，源码、ESM 与开发版不进安装包。 */
export const monacoResources = ["LICENSE", "ThirdPartyNotices.txt", "package.json", "min/vs"];

// 压缩构建已内含这些依赖，只有 monaco-editor 引用它们时从安装包中删去。
const bundledDependencies = ["dompurify", "@vscode/diff", "@types/trusted-types"];

/**
 * 裁剪已复制的 Monaco 运行文件，并核对源码查看页加载的文件都在。
 * @param {string} modules 安装包的 node_modules 目录
 * @param {object} lock package-lock.json 内容
 * @param {string} viewer 源码查看页脚本 workbench/ui/code-viewer.js 的路径
 * @returns {Promise<void>}
 */
export async function pruneMonaco(modules, lock, viewer) {
	const root = join(modules, "monaco-editor", "min", "vs");
	// 界面文案只用简体中文，其余语言包约 2.4 MB。
	const languages = join(root, "nls", "lang");
	for (const name of await readdir(languages)) {
		if (!name.startsWith("zh-cn.")) await rm(join(languages, name));
	}
	// 后台线程文件名带构建哈希，从查看页脚本读出逐个核对，升级 Monaco 后文件名变化时打包失败。
	const workers = [...(await readFile(viewer, "utf8")).matchAll(/"([\w.]+-[\w-]+\.js)"/g)].map((match) => match[1]);
	for (const file of [
		"loader.js",
		"editor/editor.main.js",
		"editor/editor.main.css",
		"nls/lang/zh-cn.js",
		...workers.map((name) => `assets/${name}`),
	])
		await access(join(root, file));
	for (const name of bundledDependencies) {
		const shared = Object.entries(lock.packages).some(
			([path, pkg]) =>
				path !== "node_modules/monaco-editor" &&
				path !== "node_modules/dompurify" &&
				(pkg.dependencies?.[name] || pkg.optionalDependencies?.[name] || pkg.peerDependencies?.[name]),
		);
		if (!shared) await rm(join(modules, name), { recursive: true, force: true });
	}
}
