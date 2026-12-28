import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { approveWorkspace, previewWorkspaceFile } from "../workbench/workspace.mjs";
import {
	createEntry,
	deleteEntry,
	entryName,
	readEditable,
	recyclable,
	renameEntry,
	saveEditable,
	searchWorkspace,
	trashEntry,
} from "../workbench/workspace-files.mjs";

async function fixture(t) {
	const root = await mkdtemp(join(tmpdir(), "flower-workspace-files-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const location = join(root, "工作区");
	await mkdir(location);
	const workspace = await approveWorkspace(location);
	const file = (path, content) => writeFile(join(workspace.root, ...path.split("/")), content);
	const read = (path) => readFile(join(workspace.root, ...path.split("/")));
	return { root, workspace, file, read };
}

const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]); // 「中文」的 GBK 编码

test("编辑：读取与保存保留编码和换行符，GBK、二进制与超过 1 MiB 的文件只读", async (t) => {
	const { workspace, file, read } = await fixture(t);
	await mkdir(join(workspace.root, "src"));
	await file("src/app.js", "const a = 1;\nconst b = 2;\n");
	const opened = await readEditable(workspace, "src/app.js");
	assert.equal(opened.text, "const a = 1;\nconst b = 2;\n");
	assert.equal(opened.bom, "");
	const saved = await saveEditable(workspace, "src/app.js", { ...opened, text: "const a = 1;\nconst b = 3;\n" });
	assert.match(saved.hash, /^[a-f\d]{64}$/);
	assert.equal(String(await read("src/app.js")), "const a = 1;\nconst b = 3;\n");

	// UTF-8 BOM 与 CRLF：Monaco 交回的文本保持 CRLF，写回时补上 BOM。
	await file("bom.md", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("# 标题\r\n正文\r\n")]));
	const bom = await readEditable(workspace, "bom.md");
	assert.equal(bom.bom, "utf8");
	await saveEditable(workspace, "bom.md", { ...bom, text: "# 标题\r\n新的正文\r\n" });
	assert.deepEqual(
		await read("bom.md"),
		Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("# 标题\r\n新的正文\r\n")]),
	);

	await file("wide.txt", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("宽字符\n", "utf16le")]));
	const wide = await readEditable(workspace, "wide.txt");
	assert.equal(wide.text, "宽字符\n");
	await saveEditable(workspace, "wide.txt", { ...wide, text: "改过的宽字符\n" });
	assert.deepEqual(
		await read("wide.txt"),
		Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("改过的宽字符\n", "utf16le")]),
	);

	await file("旧编码.txt", gbk);
	assert.deepEqual(await readEditable(workspace, "旧编码.txt"), { readOnly: "legacy" });
	await file("data.bin.txt", Buffer.from([0x41, 0, 0x42]));
	assert.deepEqual(await readEditable(workspace, "data.bin.txt"), { readOnly: "binary" });
	await file("large.txt", "a".repeat(1024 * 1024 + 1));
	assert.deepEqual(await readEditable(workspace, "large.txt"), { readOnly: "large" });
	await assert.rejects(
		saveEditable(workspace, "src/app.js", { ...opened, hash: saved.hash, text: "a".repeat(1024 * 1024 + 1) }),
		/超过 1 MiB/,
	);
	await assert.rejects(readEditable(workspace, "不存在.txt"), /不存在或已被移动/);
	await assert.rejects(readEditable(workspace, "../外面.txt"), /工作区路径无效|相对路径/);
});

test("编辑：文件在别处被改动或删除时不写入，覆盖后写入；链接与越界被拒", async (t) => {
	const { root, workspace, file, read } = await fixture(t);
	await file("notes.md", "原文\n");
	const opened = await readEditable(workspace, "notes.md");
	await file("notes.md", "模型改过\n");
	assert.deepEqual(await saveEditable(workspace, "notes.md", { ...opened, text: "我的修改\n" }), {
		conflict: "changed",
	});
	assert.equal(String(await read("notes.md")), "模型改过\n");
	await saveEditable(workspace, "notes.md", { ...opened, text: "我的修改\n", force: true });
	assert.equal(String(await read("notes.md")), "我的修改\n");

	await rm(join(workspace.root, "notes.md"));
	assert.deepEqual(await saveEditable(workspace, "notes.md", { ...opened, text: "再写\n" }), { conflict: "missing" });
	await saveEditable(workspace, "notes.md", { ...opened, text: "再写\n", force: true });
	assert.equal(String(await read("notes.md")), "再写\n");

	await mkdir(join(workspace.root, "子目录"));
	await file("子目录/a.txt", "a");
	const inner = await readEditable(workspace, "子目录/a.txt");
	await rm(join(workspace.root, "子目录"), { recursive: true });
	await assert.rejects(
		saveEditable(workspace, "子目录/a.txt", { ...inner, text: "b", force: true }),
		/文件所在的文件夹已不存在/,
	);

	await writeFile(join(root, "外部.txt"), "外部");
	await symlink(join(root, "外部.txt"), join(workspace.root, "链接.txt")).catch(() => t.skip("无法创建符号链接"));
	await assert.rejects(readEditable(workspace, "链接.txt"), /符号链接/);
	await assert.rejects(saveEditable(workspace, "链接.txt", { text: "x", hash: "", bom: "", force: true }), /符号链接/);
	assert.equal(String(await readFile(join(root, "外部.txt"))), "外部");
	await assert.rejects(saveEditable(workspace, "notes.md", { text: "x", hash: "", bom: "gbk" }), /保存内容无效/);
});

test("名称校验与新建、改名、移到回收站", async (t) => {
	const { workspace, file } = await fixture(t);
	assert.equal(entryName("  报告.md "), "报告.md");
	for (const [name, message] of [
		["", /请输入名称/],
		["a/b", /不能包含 \/ 或/],
		["a\\b", /不能包含 \/ 或/],
		["..", /不能是 \. 或/],
		["a:b", /不能包含 :/],
		["结尾.", /不能以点或空格结尾/],
		["CON.txt", /Windows 保留/],
		["x".repeat(256), /最多 255/],
	])
		assert.throws(() => entryName(name), message, name);

	assert.deepEqual(await createEntry(workspace, ".", "文档", "directory"), { path: "文档" });
	assert.deepEqual(await createEntry(workspace, "文档", "说明.md", "file"), { path: "文档/说明.md" });
	assert.equal((await stat(join(workspace.root, "文档", "说明.md"))).size, 0);
	await assert.rejects(createEntry(workspace, "文档", "说明.md", "file"), /已有同名/);
	await assert.rejects(createEntry(workspace, "文档", "a?.md", "file"), /不能包含 :/);
	await assert.rejects(createEntry(workspace, "不存在", "a.md", "file"), /不存在或已被移动/);
	await assert.rejects(createEntry(workspace, ".", "a.md", "link"), /类型无效/);

	await file("文档/草稿.md", "草稿");
	await assert.rejects(renameEntry(workspace, "文档/草稿.md", "说明.md"), /已有同名/);
	assert.deepEqual(await renameEntry(workspace, "文档/草稿.md", "定稿.md"), { path: "文档/定稿.md" });
	assert.equal(String(await readFile(join(workspace.root, "文档", "定稿.md"))), "草稿");
	// 只改大小写：不区分大小写的文件系统上目标就是自己，区分大小写时目标不存在，都能改名。
	assert.deepEqual(await renameEntry(workspace, "文档/定稿.md", "定稿.MD"), { path: "文档/定稿.MD" });
	assert.deepEqual(await renameEntry(workspace, "文档", "资料"), { path: "资料" });
	await assert.rejects(renameEntry(workspace, ".", "x"), /不能重命名工作区本身/);

	const trashed = [];
	assert.equal(await trashEntry(workspace, "资料/定稿.MD", async (path) => trashed.push(path)), true);
	assert.equal(trashed.length, 1);
	assert.ok(trashed[0].endsWith(join("资料", "定稿.MD")));
	const refuse = async () => {
		throw new Error("Failed to move item to trash");
	};
	assert.equal(await trashEntry(workspace, "资料/说明.md", refuse), false, "移不了时交给界面再问，不自行永久删除");
	assert.ok(await stat(join(workspace.root, "资料", "说明.md")));
	await assert.rejects(
		trashEntry(workspace, ".", async () => {}),
		/不能删除工作区本身/,
	);
});

test("永久删除：连同文件夹内容一起删，不碰软链接指向的内容；WSL 与网络共享没有回收站", async (t) => {
	const { workspace, file } = await fixture(t);
	const outside = join(workspace.root, "..", "外部");
	await mkdir(outside);
	await writeFile(join(outside, "别删.txt"), "保留");
	await mkdir(join(workspace.root, "资料", "子"), { recursive: true });
	await file("资料/子/a.txt", "a");
	await symlink(outside, join(workspace.root, "资料", "链接目录"));
	await symlink(join(outside, "不存在"), join(workspace.root, "资料", "断链"));
	assert.equal(await deleteEntry(workspace, "资料"), true);
	await assert.rejects(stat(join(workspace.root, "资料")), /ENOENT/);
	assert.equal(await readFile(join(outside, "别删.txt"), "utf8"), "保留");
	await assert.rejects(deleteEntry(workspace, "."), /不能删除工作区本身/);
	await assert.rejects(deleteEntry(workspace, "../外部"), /路径|目录|文件/);
	assert.ok(await stat(outside));

	assert.equal(recyclable(workspace), true);
	assert.equal(recyclable({ root: "C:\\项目" }), true);
	for (const root of ["\\\\wsl.localhost\\Ubuntu\\home\\me", "\\\\server\\共享"])
		assert.equal(recyclable({ root }), false);
});

test("搜索：字面与正则、大小写、文件筛选、跳过规则、命中范围、500 处上限与文件名匹配", async (t) => {
	const { workspace, file } = await fixture(t);
	for (const folder of ["src", "docs", "node_modules/pkg", "build"])
		await mkdir(join(workspace.root, ...folder.split("/")), { recursive: true });
	await file(".gitignore", "build/\n");
	await file("src/app.js", "// 待办：拆分\nconst todo = 1; // TODO 待办\n");
	await file("docs/计划.md", "第一行\n待办事项 a.b\n");
	await file("node_modules/pkg/index.js", "待办");
	await file("build/out.js", "待办");
	await file("image.png.txt", Buffer.from([0x89, 0, 0x50]));
	const names = async () => ["docs/计划.md", "src/app.js", "src/待办清单.md"];
	const search = (input) => searchWorkspace(workspace, input, { home: join(workspace.root, "..", "home"), names });

	const found = await search({ query: "待办" });
	assert.deepEqual(found.files.map(({ path }) => path).sort(), ["docs/计划.md", "src/app.js"]);
	const app = found.files.find(({ path }) => path === "src/app.js");
	assert.deepEqual(app.matches, [
		{ line: 1, text: "// 待办：拆分", ranges: [[3, 5]] },
		{ line: 2, text: "const todo = 1; // TODO 待办", ranges: [[24, 26]] },
	]);
	assert.equal(found.matches, 3);
	assert.equal(found.truncated, false);
	assert.deepEqual(found.names, ["src/待办清单.md"]);

	// 字面搜索转义正则字符；大小写开关；正则模式不列文件名。
	assert.equal((await search({ query: "a.b" })).matches, 1);
	// 按行计数；同一行的多处命中都给出范围。
	assert.deepEqual((await search({ query: "todo" })).files[0].matches[0].ranges, [
		[6, 10],
		[19, 23],
	]);
	assert.equal((await search({ query: "CONST" })).matches, 1);
	assert.equal((await search({ query: "CONST", caseSensitive: true })).matches, 0);
	const regex = await search({ query: "待办.?事项|TODO", regex: true });
	assert.equal(regex.matches, 2);
	assert.deepEqual(regex.names, []);
	assert.equal((await search({ query: "待办", glob: "*.md" })).files.length, 1);
	assert.equal((await search({ query: "待办", glob: "src/**/*.js" })).files.length, 1);
	await assert.rejects(search({ query: "(", regex: true }), /正则表达式无效/);
	await assert.rejects(search({ query: "" }), /请输入要搜索的内容/);

	await file("many.txt", "x\n".repeat(600));
	const many = await search({ query: "x" });
	assert.equal(many.matches, 500);
	assert.equal(many.truncated, true);

	await file("long.txt", `${"a".repeat(298)}待办待办`);
	const long = (await search({ query: "待办" })).files.find(({ path }) => path === "long.txt");
	assert.equal(long.matches[0].text.length, 300);
	assert.deepEqual(long.matches[0].ranges, [[298, 300]]);
});

test("搜索：病态正则到达时间上限时返回已有结果并标记超时，取消时中止", { timeout: 20000 }, async (t) => {
	const { workspace, file } = await fixture(t);
	await file("slow.txt", `${"a".repeat(34)}!`);
	const options = { home: join(workspace.root, "..", "home"), names: async () => [] };
	const result = await searchWorkspace(workspace, { query: "(a+)+$", regex: true }, { ...options, searchTime: 500 });
	assert.equal(result.timedOut, true);
	const controller = new AbortController();
	const pending = searchWorkspace(
		workspace,
		{ query: "(a+)+$", regex: true },
		{ ...options, signal: controller.signal },
	);
	setTimeout(() => controller.abort(), 100);
	await assert.rejects(pending, /操作已取消|abort/i);
});

test("预览：GBK 按 GB18030 显示，UTF-16LE 与截断的 UTF-8 不出现乱码", async (t) => {
	const { workspace, file } = await fixture(t);
	await file("旧编码.txt", gbk);
	assert.deepEqual(await previewWorkspaceFile(workspace, "旧编码.txt"), { kind: "text", text: "中文", legacy: true });
	await file("宽.md", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("# 宽字符", "utf16le")]));
	assert.equal((await previewWorkspaceFile(workspace, "宽.md")).text, "# 宽字符");
	// 截断点落在「字」的三字节中间：去掉不完整的尾字后仍按 UTF-8 显示。
	await file("截断.txt", "汉字".repeat(10));
	const cut = await previewWorkspaceFile(workspace, "截断.txt", undefined, { textBytes: 10 });
	assert.equal(cut.text, "汉字汉");
	assert.equal(cut.truncated, true);
});
