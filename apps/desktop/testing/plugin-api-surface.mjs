/**
 * 插件接口的实际清单：从工作台源码里取出，与 plugin-kit/api-<版本>.json 快照对照（testing/plugin-api.test.mjs）。
 * 用 TypeScript 的解析器读源码（不执行），所以不需要搭页面：
 * - ctx 的键与各对象的方法：ui/kernel/plugins.js 里 ctx 字面量（含按插件类型展开的部分）与全部 registry("名", …) 登记入口；
 * - ctx.actions、ctx.components 的键：renderer.js 里 flowerPlugins.activate({ … }) 的参数；
 * - 插件事件（emit 的事件名）、清单的顶层字段、皮肤字段与 contributes 的字段、公开变量、标记与可替换视图。
 * 图标另记在只增不删的 plugin-kit/api-icons.json（iconNames），新增图标不升版本。
 * 后门（ctx.state()、ctx.host、state 与 push 事件）字段随版本变化，ctx.plugins 是「插件」设置页自用的管理接口，都不在稳定接口里。
 * 新版本的快照可用 `node testing/plugin-api-surface.mjs > plugin-kit/api-<版本>.json` 生成。
 */
import { readdirSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { publicLists } from "../plugin-kit/lint.mjs";

const workbench = new URL("../workbench/", import.meta.url);
const read = (path) => readFileSync(new URL(path, workbench), "utf8");
const backdoors = { ctx: new Set(["state", "host", "plugins"]), events: new Set(["state", "push"]) };

/** 解析一个工作台源码文件。@param {string} path 相对 workbench 的路径 @returns {ts.SourceFile} 语法树 */
const parse = (path) => ts.createSourceFile(path, read(path), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);

/** 深度优先遍历语法树。@param {ts.Node} node 节点 @param {(node: ts.Node) => void} visit 访问 @returns {void} */
function walk(node, visit) {
	visit(node);
	ts.forEachChild(node, (child) => walk(child, visit));
}

/** 去掉 Object.freeze(…) 与括号。@param {ts.Node} node 表达式 @returns {ts.Node} 里面的表达式 */
function unwrap(node) {
	let inner = node;
	while (ts.isParenthesizedExpression(inner)) inner = inner.expression;
	if (ts.isCallExpression(inner) && inner.expression.getText() === "Object.freeze") return unwrap(inner.arguments[0]);
	return inner;
}

/**
 * 同一文件里某个函数声明返回的对象字面量（如 storage(id) 返回的 { get, set, remove }）。
 * @param {ts.SourceFile} file 文件 @param {string} name 函数名 @returns {ts.ObjectLiteralExpression | undefined} 返回的对象
 */
function returned(file, name) {
	let found;
	walk(file, (node) => {
		if (found || !ts.isFunctionDeclaration(node) || node.name?.text !== name) return;
		const statement = node.body.statements.findLast((item) => ts.isReturnStatement(item));
		const value = statement?.expression && unwrap(statement.expression);
		if (value && ts.isObjectLiteralExpression(value)) found = value;
	});
	return found;
}

/**
 * 对象字面量的成员：键 → 方法名（值是对象时）或 null（函数与普通值）。`...(条件 && { … })` 的部分一并展开。
 * @param {ts.ObjectLiteralExpression} object 对象 @param {ts.SourceFile} file 所在文件
 * @returns {Record<string, string[] | null>} 成员
 */
function members(object, file) {
	const result = {};
	for (const property of object.properties) {
		if (ts.isSpreadAssignment(property)) {
			let inner = unwrap(property.expression);
			if (ts.isBinaryExpression(inner)) inner = unwrap(inner.right);
			if (ts.isObjectLiteralExpression(inner)) Object.assign(result, members(inner, file));
			continue;
		}
		const name =
			property.name && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) && property.name.text;
		if (!name) continue;
		let value = ts.isPropertyAssignment(property) ? unwrap(property.initializer) : undefined;
		if (value && ts.isCallExpression(value) && ts.isIdentifier(value.expression))
			value = returned(file, value.expression.text) ?? value;
		result[name] = value && ts.isObjectLiteralExpression(value) ? Object.keys(members(value, file)).sort() : null;
	}
	return result;
}

/** 第一个满足条件的节点。@param {ts.Node} root 根 @param {(node: ts.Node) => boolean} test 条件 @returns {ts.Node | undefined} 节点 */
function first(root, test) {
	let found;
	walk(root, (node) => {
		if (!found && test(node)) found = node;
	});
	return found;
}

/** 某个 new Set([...]) 常量里的字符串。@param {ts.SourceFile} file 文件 @param {string} name 常量名 @returns {string[]} 值 */
function setOf(file, name) {
	const declaration = first(file, (node) => ts.isVariableDeclaration(node) && node.name.getText() === name);
	const list = declaration?.initializer?.arguments?.[0];
	if (!list || !ts.isArrayLiteralExpression(list)) throw new Error(`没找到 ${name} 的取值`);
	return list.elements.map((element) => element.text).sort();
}

/**
 * 当前源码提供的插件接口。
 * @returns {{version: string, ctx: string[], methods: Record<string, string[]>, events: string[], manifest: Record<string, string[]>, tokens: string[], markers: {regions: string[], parts: string[]}, views: string[]}} 接口清单
 */
export function apiSurface() {
	const kernel = parse("ui/kernel/plugins.js");
	const version = first(kernel, (node) => ts.isVariableDeclaration(node) && node.name.getText() === "apiVersion")
		?.initializer.text;
	const literal = first(
		kernel,
		(node) =>
			ts.isVariableDeclaration(node) && node.name.getText() === "ctx" && ts.isObjectLiteralExpression(node.initializer),
	);
	const ctx = members(literal.initializer, kernel);
	// 内核模块提供的登记入口：ctx.<名>.<方法>；传函数的入口方法名为 add。
	const scripts = [
		"renderer.js",
		...readdirSync(new URL("ui/", workbench), { recursive: true }).map((name) => `ui/${name.replaceAll("\\", "/")}`),
	].filter((path) => path.endsWith(".js") && !path.startsWith("ui/plugins/"));
	for (const path of scripts) {
		const file = parse(path);
		walk(file, (node) => {
			if (
				!ts.isCallExpression(node) ||
				!ts.isPropertyAccessExpression(node.expression) ||
				node.expression.name.text !== "registry" ||
				!node.arguments[0] ||
				!ts.isStringLiteral(node.arguments[0])
			)
				return;
			const add = unwrap(node.arguments[1]);
			ctx[node.arguments[0].text] = ts.isObjectLiteralExpression(add) ? Object.keys(members(add, file)).sort() : ["add"];
		});
	}
	// ctx.actions 与 ctx.components 是 renderer.js 激活插件时交给内核的能力：ctx 里确实写着 core.actions、core.components 才展开。
	const renderer = parse("renderer.js");
	const activation = first(
		renderer,
		(node) => ts.isCallExpression(node) && node.expression.getText() === "window.flowerPlugins.activate",
	);
	const given = members(activation.arguments[0], renderer);
	for (const name of ["actions", "components"]) {
		const property = literal.initializer.properties.find((item) => item.name?.getText() === name);
		if (property && ts.isPropertyAssignment(property) && property.initializer.getText() === `core.${name}`)
			ctx[name] = given[name];
	}
	for (const name of backdoors.ctx) delete ctx[name];
	// 插件事件：内核的 emit("…")、external.js 的 kernel.emit("…") 与工作台各处的 flowerPlugins.emit("…")。
	const events = new Set();
	for (const path of scripts)
		walk(parse(path), (node) => {
			if (!ts.isCallExpression(node) || !node.arguments[0] || !ts.isStringLiteral(node.arguments[0])) return;
			const callee = node.expression.getText();
			// external.js 里 kernel 即 window.flowerPlugins。
			const own = { "ui/kernel/plugins.js": "emit", "ui/kernel/external.js": "kernel.emit" }[path];
			if (callee === own || /\bflowerPlugins\??\.emit$/.test(callee))
				if (!backdoors.events.has(node.arguments[0].text)) events.add(node.arguments[0].text);
		});
	const manifest = parse("plugin-manifest.mjs");
	const lists = publicLists();
	return {
		version,
		ctx: Object.keys(ctx).sort(),
		methods: Object.fromEntries(
			Object.entries(ctx)
				.filter(([, value]) => value)
				.sort(([a], [b]) => (a < b ? -1 : 1)),
		),
		events: [...events].sort(),
		manifest: {
			fields: setOf(manifest, "fields"),
			themes: setOf(manifest, "themeFields"),
			contributes: setOf(manifest, "contributeFields"),
		},
		tokens: Object.keys(lists.tokens).sort(),
		markers: { regions: [...lists.markers.regions].sort(), parts: [...lists.markers.parts].sort() },
		views: [...lists.views].sort(),
	};
}

/** 当前的图标名（只增不删，见 plugin-kit/api-icons.json）。@returns {string[]} 图标名 */
export const iconNames = () => [...new Set(publicLists().icons)].sort();

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
	console.log(JSON.stringify(apiSurface(), null, "\t"));
