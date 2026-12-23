import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";

/**
 * 用 linkedom 的测试专用断言：与 node:assert/strict 相同，只是比较双方含 DOM 节点时按引用比较，失败时只打印简短描述。
 * 原因：断言失败时 Node 以极大深度、展开取值器的方式打印实际值与期望值，linkedom 的节点经父子、兄弟与文档互相引用，
 * 打印一个就沿不同路径把整张文档图反复展开，单个测试进程可吃掉十几 GB 内存拖垮 WSL。不含节点的比较原样交给 node:assert。
 */

/** @param {unknown} value 值 @returns {boolean} 是否为 DOM 节点 */
const isNode = (value) => typeof value === "object" && value !== null && typeof value.nodeType === "number";

/** @param {unknown} value 值 @returns {boolean} 是否为节点，或一层数组、普通对象里含节点 */
const holdsNode = (value) =>
	isNode(value) ||
	(Array.isArray(value)
		? value.some(isNode)
		: typeof value === "object" && value !== null && Object.values(value).some(isNode));

/**
 * 简短描述：节点写成 <标签#id.类名>，数组与对象最多展开两层，其余按 JSON。
 * @param {unknown} value 值 @param {number} [depth] 还能展开几层 @returns {string} 描述
 */
function brief(value, depth = 2) {
	if (isNode(value)) {
		const id = value.id ? `#${value.id}` : "";
		const names =
			typeof value.className === "string" && value.className.trim()
				? `.${value.className.trim().split(/\s+/).join(".")}`
				: "";
		return `<${String(value.nodeName ?? "node").toLowerCase()}${id}${names}>`;
	}
	if (typeof value === "object" && value !== null && !depth) return "…";
	if (Array.isArray(value)) return `[${value.map((item) => brief(item, depth - 1)).join(", ")}]`;
	if (typeof value === "object" && value !== null)
		return `{${Object.entries(value)
			.map(([key, item]) => `${key}: ${brief(item, depth - 1)}`)
			.join(", ")}}`;
	return JSON.stringify(value) ?? String(value);
}

/** @param {unknown} a 实际值 @param {unknown} b 期望值 @returns {boolean} 节点按引用、数组与普通对象逐项、其余按深相等 */
function same(a, b) {
	if (isNode(a) || isNode(b)) return a === b;
	if (Array.isArray(a) || Array.isArray(b))
		return (
			Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, index) => same(item, b[index]))
		);
	if (holdsNode(a) || holdsNode(b)) {
		const keys = Object.keys(a ?? {});
		return keys.length === Object.keys(b ?? {}).length && keys.every((key) => same(a[key], b?.[key]));
	}
	return isDeepStrictEqual(a, b);
}

/**
 * 含节点时自己判断并抛出只带简短描述的错误，否则交给 node:assert。
 * @param {(a: unknown, b: unknown, message?: string) => void} original node:assert 的比较
 * @param {(a: unknown, b: unknown) => boolean} pass 含节点时怎样算通过
 * @param {string} operator 写进错误的比较名
 */
const guarded = (original, pass, operator) => (actual, expected, message) => {
	if (!holdsNode(actual) && !holdsNode(expected)) return original(actual, expected, message);
	if (pass(actual, expected)) return;
	throw new assert.AssertionError({
		message: message ?? `${operator}：${brief(actual)} 与 ${brief(expected)}`,
		actual: brief(actual),
		expected: brief(expected),
		operator,
	});
};

const equal = guarded(assert.strictEqual, (a, b) => a === b, "strictEqual");
const notEqual = guarded(assert.notStrictEqual, (a, b) => a !== b, "notStrictEqual");
const deepEqual = guarded(assert.deepStrictEqual, same, "deepStrictEqual");
const notDeepEqual = guarded(assert.notDeepStrictEqual, (a, b) => !same(a, b), "notDeepStrictEqual");

export default Object.assign((value, message) => assert.ok(value, message), assert, {
	equal,
	strictEqual: equal,
	notEqual,
	notStrictEqual: notEqual,
	deepEqual,
	deepStrictEqual: deepEqual,
	notDeepEqual,
	notDeepStrictEqual: notDeepEqual,
});
