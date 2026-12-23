#!/usr/bin/env node
/**
 * Flower 插件作者工具（零依赖，Node 20 及以上）：
 *   node flower-plugin.mjs check <插件文件夹>            检查清单、样式与脚本
 *   node flower-plugin.mjs pack <插件文件夹> [输出文件]   检查通过后打成 .flower-plugin
 *   node flower-plugin.mjs list tokens|markers|icons|views   列出当前版本的公开清单
 * 清单校验与应用安装时共用 workbench/plugin-manifest.mjs，公开清单直接读工作台源码，不另抄一份。
 */
import { readdirSync } from "node:fs";
import { lstat, readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { deflateRawSync } from "node:zlib";
import {
	foldedConflict,
	manifestName,
	packageLimits,
	parseManifest,
	pluginApiVersion,
	validPackagePath,
} from "../workbench/plugin-manifest.mjs";
import { cssProblems, privateVars, publicLists, scriptWarnings, validIcon } from "./lint.mjs";

// 不打进包的：点开头的文件与目录（版本库、编辑器配置）、依赖目录、以前打出的包。
const skipped = /^(?:\..*|node_modules|.*\.flower-plugin)$/i;
const builtins = () => readdirSync(new URL("../workbench/ui/plugins/", import.meta.url));

/**
 * 列出要打进包的文件（相对路径用 /，按名字排序）。
 * @param {string} folder 插件文件夹 @returns {Promise<{path: string, size: number}[]>} 文件
 */
async function collect(folder) {
	const files = [];
	const walk = async (current, prefix) => {
		for (const entry of await readdir(current, { withFileTypes: true })) {
			if (skipped.test(entry.name)) continue;
			const path = prefix ? `${prefix}/${entry.name}` : entry.name;
			if (entry.isSymbolicLink()) throw new Error(`「${path}」是链接，插件里不能有链接`);
			if (entry.isDirectory()) await walk(join(current, entry.name), path);
			else if (entry.isFile()) {
				if (!validPackagePath(path))
					throw new Error(`「${path}」不能放进插件包：文件名不能有 # % 等特殊字符、不能以点或空格结尾`);
				files.push({ path, size: (await lstat(join(current, entry.name))).size });
				if (files.length > packageLimits.files) throw new Error(`插件里的文件超过 ${packageLimits.files} 个`);
			}
		}
	};
	await walk(folder, "");
	// 与安装时同一条规则：Windows 不分大小写，折叠后重名的包装不上。
	const conflict = foldedConflict(files.map(({ path }) => path));
	if (conflict) throw new Error(`「${conflict}」与其他文件重名（不区分大小写），装到 Windows 上会冲突`);
	return files.sort((a, b) => (a.path < b.path ? -1 : 1));
}

/**
 * 拆出 Markdown 的 YAML 头里有哪些顶层键（只认「键:」开头的行）。作者工具零依赖、不做完整 YAML 解析，
 * 只拦确定错的结构（没有头部、缺必填键、正文为空），值的写法与其余字段由应用加载时按完整规则检查。
 * @param {string} text 文件全文 @returns {{keys: Set<string>, body: string} | undefined} 头部键与正文；没有头部时为空
 */
function frontMatter(text) {
	const match = /^---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)\r?\n?([\s\S]*)$/.exec(text.replace(/^\uFEFF/, ""));
	if (!match) return undefined;
	const keys = new Set();
	for (const line of match[1].split(/\r?\n/)) {
		const key = /^([A-Za-z][\w-]*):/.exec(line)?.[1];
		if (key) keys.add(key);
	}
	return { keys, body: match[2] };
}

/**
 * 检查清单 contributes 引用的技能与子代理目录：与 Flower 读取时同一格式（.claude/skills、.claude/agents）。
 * @param {string} folder 插件文件夹 @param {{path: string}[]} files 包内文件 @param {object} manifest 清单
 * @returns {Promise<{errors: string[], warnings: string[]}>} 问题
 */
async function contentProblems(folder, files, manifest) {
	const errors = [];
	const warnings = [];
	const { skills, agents, mcpServers = {} } = manifest.contributes ?? {};
	if (skills) {
		const names = new Set(
			files
				.filter(({ path }) => path.startsWith(`${skills}/`) && path.slice(skills.length + 1).includes("/"))
				.map(({ path }) => path.slice(skills.length + 1).split("/")[0]),
		);
		if (!names.size) warnings.push(`技能目录「${skills}」里没有技能（每个技能一个子目录，里面放 SKILL.md）`);
		for (const name of names) {
			const path = `${skills}/${name}/SKILL.md`;
			if (!files.some((file) => file.path === path)) {
				errors.push(`技能「${name}」缺少 SKILL.md`);
				continue;
			}
			const parsed = frontMatter(await readFile(join(folder, path), "utf8"));
			if (!parsed?.keys.has("name") || !parsed.keys.has("description"))
				errors.push(`${path}：开头要有 YAML 头，写明 name 与 description`);
			else if (!parsed.body.trim()) errors.push(`${path}：正文不能为空`);
		}
	}
	if (agents) {
		const list = files.filter(
			({ path }) => path.startsWith(`${agents}/`) && /^[^/]+\.md$/.test(path.slice(agents.length + 1)),
		);
		if (!list.length) warnings.push(`子代理目录「${agents}」里没有 .md 文件`);
		for (const { path } of list) {
			const parsed = frontMatter(await readFile(join(folder, path), "utf8"));
			if (!parsed?.keys.has("name") || !parsed.keys.has("description"))
				errors.push(`${path}：开头要有 YAML 头，写明 name 与 description`);
			else if (!parsed.body.trim()) errors.push(`${path}：提示词正文不能为空`);
		}
	}
	// 打包时不带 node_modules：插件自带的 MCP 程序要零依赖或打包成单个文件。
	if (Object.values(mcpServers).some((server) => server.command))
		warnings.push("插件包不带 node_modules：MCP 命令用到的脚本要零依赖，或先打包成单个文件");
	return { errors, warnings };
}

/**
 * 检查插件文件夹：清单（与安装时同一套校验）、大小限额、样式表只用公开标记与变量、皮肤变量与图标、脚本里的后门写法。
 * @param {string} folder 插件文件夹
 * @returns {Promise<{manifest?: object, files: {path: string, size: number}[], errors: string[], warnings: string[]}>} 结果；有 errors 时不能安装
 */
export async function check(folder) {
	const errors = [];
	const warnings = [];
	let files = [];
	try {
		files = await collect(folder);
	} catch (error) {
		return { files, errors: [error.message], warnings };
	}
	let manifest;
	try {
		const text = await readFile(join(folder, manifestName), "utf8");
		const paths = new Set(files.map(({ path }) => path));
		// 按受信扩展校验，带 main 的随安装包提供的扩展也能检查；用户安装时 main 会被拒，下面给出提醒。
		manifest = parseManifest(text, {
			has: (path) => paths.has(path),
			hasDir: (dir) => files.some(({ path }) => path.startsWith(`${dir}/`)),
			builtins: builtins(),
			trusted: true,
		});
	} catch (error) {
		return { files, errors: [error.code === "ENOENT" ? `文件夹里没有 ${manifestName}` : error.message], warnings };
	}
	for (const { path, size } of files)
		if (size > packageLimits.file) errors.push(`${path} 超过单文件上限 ${packageLimits.file / 1024 ** 2} MB`);
	if (files.reduce((sum, { size }) => sum + size, 0) > packageLimits.total)
		errors.push(`插件文件合计超过 ${packageLimits.total / 1024 ** 2} MB`);
	if (manifest.main)
		warnings.push(
			"清单有 main（主进程入口）：只在随安装包提供时生效（放进安装包的 resources/extensions），用户自己安装会被拒绝",
		);
	const lists = publicLists();
	const prefix = manifest.id;
	// 包里的样式表全部检查（含 @import 引入的），不只看清单直接列出的。
	for (const { path } of files.filter(({ path }) => /\.css$/i.test(path)))
		for (const problem of cssProblems(await readFile(join(folder, path), "utf8"), { ...lists, prefix }))
			errors.push(`${path}：${problem}`);
	for (const theme of manifest.themes) {
		for (const scheme of ["light", "dark"])
			for (const [name, value] of Object.entries(theme.tokens[scheme] ?? {})) {
				if (!(name in lists.tokens)) errors.push(`皮肤「${theme.id}」的 ${name} 不在公开变量清单里（会被忽略）`);
				for (const inner of privateVars(String(value), lists.tokens))
					errors.push(`皮肤「${theme.id}」的 ${name} 引用了非公开变量 ${inner}`);
			}
		for (const [name, svg] of Object.entries(theme.icons ?? {})) {
			if (!lists.icons.includes(name)) warnings.push(`皮肤「${theme.id}」替换的图标 ${name} 不在当前图标清单里，不会显示`);
			if (!validIcon(svg, lists.iconElements))
				errors.push(
					`皮肤「${theme.id}」的图标 ${name} 不合格：要带 xmlns 与 viewBox，只用图形元素，不能有 style、事件属性与外部链接`,
				);
		}
	}
	const content = await contentProblems(folder, files, manifest);
	errors.push(...content.errors);
	warnings.push(...content.warnings);
	for (const { path } of files.filter(({ path }) => /\.m?js$/i.test(path)))
		for (const warning of scriptWarnings(await readFile(join(folder, path), "utf8"), { prefix, ...lists }))
			warnings.push(`${path}：${warning}`);
	return { manifest, files, errors, warnings };
}

const table = Array.from({ length: 256 }, (_, index) => {
	let value = index;
	for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
	return value >>> 0;
});
/** @param {Buffer} data 内容 @returns {number} CRC-32 */
function crc32(data) {
	let value = 0xffffffff;
	for (const byte of data) value = table[(value ^ byte) & 0xff] ^ (value >>> 8);
	return (value ^ 0xffffffff) >>> 0;
}

/**
 * 写一个 zip：每个文件 DEFLATE 压缩，文件名按 UTF-8 标记；时间固定为 1980-01-01，同样的内容打出同样的包。
 * @param {{name: string, data: Buffer}[]} entries 文件 @returns {Buffer} 压缩包
 */
export function zip(entries) {
	const parts = [];
	const directory = [];
	let offset = 0;
	for (const { name, data } of entries) {
		const title = Buffer.from(name, "utf8");
		const packed = deflateRawSync(data);
		const crc = crc32(data);
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(0x0800, 6);
		local.writeUInt16LE(8, 8);
		local.writeUInt16LE(0x21, 12);
		local.writeUInt32LE(crc, 14);
		local.writeUInt32LE(packed.length, 18);
		local.writeUInt32LE(data.length, 22);
		local.writeUInt16LE(title.length, 26);
		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(20, 4);
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(0x0800, 8);
		central.writeUInt16LE(8, 10);
		central.writeUInt16LE(0x21, 14);
		central.writeUInt32LE(crc, 16);
		central.writeUInt32LE(packed.length, 20);
		central.writeUInt32LE(data.length, 24);
		central.writeUInt16LE(title.length, 28);
		central.writeUInt32LE(offset, 42);
		parts.push(local, title, packed);
		directory.push(central, title);
		offset += local.length + title.length + packed.length;
	}
	const listing = Buffer.concat(directory);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(entries.length, 8);
	end.writeUInt16LE(entries.length, 10);
	end.writeUInt32LE(listing.length, 12);
	end.writeUInt32LE(offset, 16);
	return Buffer.concat([...parts, listing, end]);
}

/**
 * 检查通过后把插件文件夹打成 .flower-plugin。
 * @param {string} folder 插件文件夹 @param {string} [output] 输出文件，默认当前目录下的 <id>-<version>.flower-plugin
 * @returns {Promise<{file: string, warnings: string[]}>} 输出文件与提醒
 * @throws {Error} 检查不通过时，message 里列出全部问题
 */
export async function pack(folder, output) {
	const result = await check(folder);
	if (result.errors.length)
		throw new Error(`检查没通过，没有打包：\n${result.errors.map((line) => `- ${line}`).join("\n")}`);
	// 带主进程入口的扩展只能随安装包提供，打成插件包用户也装不上。
	if (result.manifest.main)
		throw new Error("带 main 的是随安装包提供的扩展，不打成插件包：把文件夹放进安装包的 resources/extensions/<id>/");
	const entries = [];
	for (const { path } of result.files) entries.push({ name: path, data: await readFile(join(folder, path)) });
	const file = resolve(output ?? `${result.manifest.id}-${result.manifest.version}.flower-plugin`);
	await writeFile(file, zip(entries));
	return { file, warnings: result.warnings };
}

/** 命令行入口。@param {string[]} args 参数 @returns {Promise<number>} 退出码 */
async function main([command, target, output]) {
	if (command === "check" && target) {
		const { manifest, errors, warnings } = await check(resolve(target));
		if (manifest) console.log(`${manifest.name}（${manifest.id} ${manifest.version}，插件接口 ${manifest.flower}）`);
		for (const line of errors) console.log(`错误：${line}`);
		for (const line of warnings) console.log(`提醒：${line}`);
		console.log(
			errors.length
				? `检查没通过：${errors.length} 个错误`
				: `检查通过${warnings.length ? `，${warnings.length} 条提醒` : ""}`,
		);
		return errors.length ? 1 : 0;
	}
	if (command === "pack" && target) {
		try {
			const { file, warnings } = await pack(resolve(target), output);
			for (const line of warnings) console.log(`提醒：${line}`);
			console.log(`已打包：${file}`);
			return 0;
		} catch (error) {
			console.log(error.message);
			return 1;
		}
	}
	if (command === "list" && ["tokens", "markers", "icons", "views"].includes(target)) {
		const lists = publicLists();
		if (target === "tokens") for (const [name, note] of Object.entries(lists.tokens)) console.log(`${name}\t${note}`);
		if (target === "markers") {
			console.log(`区域 data-region：${lists.markers.regions.join("、")}`);
			console.log(`部件 data-part：${lists.markers.parts.join("、")}`);
		}
		if (target === "icons") console.log(lists.icons.join("\n"));
		if (target === "views") console.log(lists.views.join("\n"));
		return 0;
	}
	console.log(
		[
			`Flower 插件作者工具（插件接口 ${pluginApiVersion}）`,
			"  node flower-plugin.mjs check <插件文件夹>",
			"  node flower-plugin.mjs pack <插件文件夹> [输出文件]",
			"  node flower-plugin.mjs list tokens|markers|icons|views",
		].join("\n"),
	);
	return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
	process.exitCode = await main(process.argv.slice(2));
