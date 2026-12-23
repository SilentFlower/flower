import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

// 断言失败时 Node 以极大深度、展开取值器的方式打印实际值与期望值；linkedom 的节点经父子、兄弟与文档互相引用，
// 打印一个就沿不同路径把整张文档图反复展开，单个测试进程可吃掉十几 GB 内存拖垮 WSL（两个元素的文档也要近 800 MB）。
// 所以用 linkedom 的测试一律从 ./dom-assert.mjs 取断言：比较双方含节点时按引用比较，失败只打印简短描述。
test("测试守卫：用 linkedom 的测试从 dom-assert.mjs 取断言，不直接用 node:assert（失败时打印节点会耗尽内存）", () => {
	const found = [];
	// 本文件的匹配规则里就写着这些导入，跳过自己。
	const own = new URL(import.meta.url).pathname.split("/").at(-1);
	for (const name of readdirSync(new URL(".", import.meta.url)).filter(
		(file) => file.endsWith(".test.mjs") && file !== own,
	)) {
		const source = readFileSync(new URL(name, import.meta.url), "utf8");
		if (
			/from "linkedom"/.test(source) &&
			(/from "node:assert/.test(source) || !/from "\.\/dom-assert\.mjs"/.test(source))
		)
			found.push(name);
	}
	assert.deepEqual(found, []);
});
