import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import JSZip from "jszip";
import { apiProblem, parseManifest, pluginApiVersion } from "../workbench/plugin-manifest.mjs";
import { createPluginStore, servePluginFile } from "../workbench/plugin-store.mjs";

const manifest = (fields = {}) =>
	JSON.stringify({ id: "hello", name: "问候", version: "1.0.0", flower: "1.0", renderer: "ui.mjs", ...fields });
const parse = (fields, files = ["ui.mjs"], builtins = []) =>
	parseManifest(manifest(fields), { has: (path) => files.includes(path), builtins });

/** 建临时资料目录与插件存储，测试结束删除。@param {object} context 测试上下文 @returns {Promise<object>} 目录、存储与打包工具 */
async function fixture(context) {
	const base = await mkdtemp(join(tmpdir(), "flower-plugins-"));
	context.after(() => rm(base, { recursive: true, force: true }));
	const directory = join(base, "local-workbench");
	const logs = [];
	const open = () => createPluginStore({ directory, builtins: ["models", "plugins"], log: (entry) => logs.push(entry) });
	let count = 0;
	/** 打一个插件包。@param {object} [fields] 清单字段 @param {(zip: JSZip) => void} [edit] 改包内容 @returns {Promise<string>} 包路径 */
	const pack = async (fields = {}, edit = () => {}) => {
		const zip = new JSZip();
		zip.file("flower-plugin.json", manifest(fields));
		zip.file("ui.mjs", `export function activate() {} // ${fields.version ?? "1.0.0"}`);
		edit(zip);
		const file = join(base, `p${count++}.flower-plugin`);
		await writeFile(file, await zip.generateAsync({ type: "nodebuffer", platform: "UNIX", compression: "DEFLATE" }));
		return file;
	};
	return { base, directory, root: join(directory, "plugins"), open, pack, logs };
}

const exists = (path) =>
	stat(path).then(
		() => true,
		() => false,
	);

test("清单校验：字段白名单、以后才支持的字段、id、版本、接口版本、包内路径与皮肤", () => {
	assert.equal(pluginApiVersion, "1.0");
	const ok = parse(
		{ styles: ["a.css"], themes: [{ id: "dusk", tokens: { light: { "--canvas": "#fff" } }, css: "t.css" }] },
		["ui.mjs", "a.css", "t.css"],
	);
	assert.equal(ok.renderer, "ui.mjs");
	assert.deepEqual(ok.styles, ["a.css"]);
	assert.equal(ok.themes[0].name, "dusk");
	assert.throws(() => parse({ main: "main.mjs" }), /还不支持清单字段 main.*更新 Flower/);
	assert.throws(() => parse({ extra: 1 }), /不认识的字段 extra/);
	assert.throws(() => parse({ id: "Hello" }), /id 只能用/);
	assert.throws(() => parse({ id: "models" }, ["ui.mjs"], ["models"]), /与内置插件重名/);
	assert.throws(() => parse({ version: "1.0" }), /三段数字/);
	assert.throws(() => parse({ flower: "1.1" }), /需要插件接口 1\.1.*请先更新 Flower/);
	assert.throws(() => parse({ flower: "2.0" }), /请先更新 Flower/);
	assert.equal(apiProblem("0.9"), "插件按旧版插件接口 0.9 编写，当前 Flower 是 1.0，需要插件作者更新");
	assert.throws(() => parse({ renderer: "../ui.mjs" }), /不是合法的包内路径/);
	assert.throws(() => parse({ renderer: "C:/ui.mjs" }), /不是合法的包内路径/);
	assert.throws(() => parse({ renderer: "lib/ui.mjs" }), /找不到入口模块/);
	assert.throws(() => parse({ renderer: "ui.txt" }, ["ui.txt"]), /不是合法的包内路径/);
	assert.throws(() => parse({ styles: ["theme#1.css"] }, ["ui.mjs", "theme#1.css"]), /不是合法的包内路径/);
	assert.throws(() => parse({ styles: ["100%.css"] }, ["ui.mjs", "100%.css"]), /不是合法的包内路径/);
	assert.throws(() => parse({ themes: [{ id: "a" }, { id: "a" }] }), /不合法或重复/);
	assert.throws(() => parse({ themes: [{ id: "a", icons: { plus: 1 } }] }), /SVG 文本/);
	assert.throws(() => parse({ renderer: undefined }), /至少要有/);
	assert.throws(() => parseManifest("{坏", { has: () => true }), /不是有效的 JSON/);
});

test("安装三步：新装、升级保留旧版直到确认、同版本重装换新标识、卸载；协议按标识取对应安装", async (context) => {
	const { root, open, pack } = await fixture(context);
	const store = open();
	assert.deepEqual(await store.start(), { safe: false, notices: [] });

	const first = await store.prepare(await pack());
	assert.equal(first.change, "install");
	assert.equal(first.code, true);
	assert.equal((await readdir(root)).filter((name) => name.startsWith(".staging-")).length, 1);
	const v1 = await store.commit(first.token);
	await store.finalize("hello");
	assert.equal(v1.version, "1.0.0");
	assert.deepEqual(
		store.list().map(({ id, version }) => ({ id, version })),
		[{ id: "hello", version: "1.0.0" }],
	);
	await assert.rejects(store.commit(first.token), /已过期/);

	const upgrade = await store.prepare(await pack({ version: "1.1.0" }));
	assert.equal(upgrade.change, "upgrade");
	assert.equal(upgrade.current, "1.0.0");
	const v2 = await store.commit(upgrade.token);
	assert.notEqual(v2.stamp, v1.stamp);
	// 确认前两份都在：旧标识取旧目录，新标识与未知标识（首帧快照里的旧地址）取当前安装。
	assert.equal(store.resolve("hello", v1.stamp), join(root, "hello", v1.stamp));
	assert.equal(store.resolve("hello", v2.stamp), join(root, "hello", v2.stamp));
	assert.equal(store.resolve("hello", "unknown"), join(root, "hello", v2.stamp));
	assert.equal(await exists(join(root, "hello", v1.stamp)), true);
	await assert.rejects(store.prepare(await pack({ version: "1.2.0" })), /正在升级/);
	await store.finalize("hello");
	assert.equal(await exists(join(root, "hello", v1.stamp)), false);
	assert.equal(JSON.parse(await readFile(join(root, "plugins.json"), "utf8")).installed[0].previous, undefined);

	const again = await store.prepare(await pack({ version: "1.1.0" }));
	assert.equal(again.change, "reinstall");
	const v3 = await store.commit(again.token);
	assert.notEqual(v3.stamp, v2.stamp, "同版本重装也换标识，页面才会执行新代码");
	await store.finalize("hello");

	const older = await store.prepare(await pack({ version: "0.9.0" }));
	assert.equal(older.change, "downgrade");
	await store.cancel(older.token);
	assert.equal(
		(await readdir(root)).some((name) => name.startsWith(".staging-")),
		false,
	);

	assert.equal(await store.uninstall("hello"), true);
	assert.deepEqual(store.list(), []);
	assert.equal(await exists(join(root, "hello")), false);
	assert.equal(store.resolve("hello", v3.stamp), undefined);
});

test("新版本激活失败回滚到旧版；新装失败不留记录；升级中途退出后启动恢复旧版", async (context) => {
	const { root, open, pack } = await fixture(context);
	const store = open();
	await store.start();
	const v1 = await store.commit((await store.prepare(await pack())).token);
	await store.finalize("hello");
	const v2 = await store.commit((await store.prepare(await pack({ version: "2.0.0" }))).token);
	const restored = await store.rollback("hello");
	assert.equal(restored.version, "1.0.0");
	assert.equal(restored.stamp, v1.stamp);
	assert.equal(await exists(join(root, "hello", v2.stamp)), false);
	assert.equal(await exists(join(root, "hello", v1.stamp)), true);

	const fresh = await store.commit((await store.prepare(await pack({ id: "fresh" }))).token);
	assert.equal(await store.rollback("fresh"), undefined);
	assert.equal(await exists(join(root, "fresh")), false);
	assert.equal(fresh.id, "fresh");

	// 提交了升级但没确认就退出：下次启动恢复旧版本并删掉没验证过的新目录。
	const v3 = await store.commit((await store.prepare(await pack({ version: "3.0.0" }))).token);
	const next = open();
	const { notices } = await next.start();
	assert.deepEqual(notices, ["上次升级「问候」没有完成，已保留 1.0.0。"]);
	assert.deepEqual(
		next.list().map(({ version, stamp }) => ({ version, stamp })),
		[{ version: "1.0.0", stamp: v1.stamp }],
	);
	assert.equal(await exists(join(root, "hello", v3.stamp)), false);
});

test("入口文件写不进去时安装回到原状；启动清理暂存与残留；入口文件损坏留一份并按没有插件启动", async (context) => {
	const { root, open, pack, logs } = await fixture(context);
	const store = open();
	await store.start();
	const summary = await store.prepare(await pack());
	// 把入口文件位置占成目录，改名写入必然失败。
	await mkdir(join(root, "plugins.json"));
	await assert.rejects(store.commit(summary.token), /安装失败/);
	assert.deepEqual(store.list(), []);
	assert.deepEqual(await readdir(root), ["plugins.json"]);
	await rm(join(root, "plugins.json"), { recursive: true });

	await store.commit((await store.prepare(await pack())).token);
	await store.finalize("hello");
	await mkdir(join(root, ".staging-left"), { recursive: true });
	await mkdir(join(root, "orphan", "abcdefabcdef"), { recursive: true });
	await mkdir(join(root, "hello", "000000000000"), { recursive: true });
	await open().start();
	const names = await readdir(root);
	assert.equal(names.includes(".staging-left"), false);
	assert.equal(names.includes("orphan"), false);
	assert.deepEqual(await readdir(join(root, "hello")), [store.list()[0].stamp]);

	await writeFile(join(root, "plugins.json"), "{坏");
	const broken = open();
	await broken.start();
	assert.deepEqual(broken.list(), []);
	assert.equal(await exists(join(root, "plugins.json.bad")), true);
	assert.equal(
		logs.some(({ category }) => category === "plugin-index-invalid"),
		true,
	);
});

test("坏包拒装且不留暂存：越界路径、链接、大小写重名、缺清单、超限、清单不合格；允许整包外面多一层文件夹", async (context) => {
	const { root, open, pack } = await fixture(context);
	const store = open();
	await store.start();
	const cases = [
		["越界", (zip) => zip.file("../escape.js", "x", { createFolders: false }), /不安全的路径/],
		["链接", (zip) => zip.file("link.js", "ui.mjs", { unixPermissions: 0o120777 }), /链接/],
		["大小写重名", (zip) => zip.file("UI.mjs", "x"), /重名/],
		["超过单文件上限", (zip) => zip.file("big.bin", Buffer.alloc(20 * 1024 ** 2 + 1)), /单文件上限/],
		["asar", (zip) => zip.file("x.asar", "x"), /不安全/],
	];
	for (const [label, edit, pattern] of cases) await assert.rejects(store.prepare(await pack({}, edit)), pattern, label);
	const missing = new JSZip();
	missing.file("ui.mjs", "x");
	const file = join(root, "..", "missing.flower-plugin");
	await writeFile(file, await missing.generateAsync({ type: "nodebuffer" }));
	await assert.rejects(store.prepare(file), /根目录里没有 flower-plugin.json/);
	await assert.rejects(store.prepare(await pack({ renderer: "nope.mjs" })), /找不到入口模块/);
	await assert.rejects(store.prepare(await pack({ id: "plugins" })), /与内置插件重名/);
	await writeFile(file, "不是 zip");
	await assert.rejects(store.prepare(file), /已损坏或不是 zip/);
	assert.equal(
		(await readdir(root)).some((name) => name.startsWith(".staging-")),
		false,
	);

	const nested = new JSZip();
	nested.file("hello/flower-plugin.json", manifest());
	nested.file("hello/ui.mjs", "export function activate() {}");
	await writeFile(file, await nested.generateAsync({ type: "nodebuffer" }));
	const summary = await store.prepare(file);
	assert.equal(summary.id, "hello");
	await store.cancel(summary.token);
});

test("插件协议只读安装目录里的普通文件：拒绝越界、编码斜杠、链接、未知插件与不在白名单的类型", async (context) => {
	const { base, root, open, pack } = await fixture(context);
	const store = open();
	await store.start();
	const { stamp } = await store.commit(
		(
			await store.prepare(
				await pack({ styles: ["css/a.css"] }, (zip) => zip.file("css/a.css", "a{}").file("note.txt", "x")),
			)
		).token,
	);
	await store.finalize("hello");
	const get = (path) => servePluginFile(store, `flower-plugin://hello/${stamp}/${path}`);
	const script = await get("ui.mjs");
	assert.equal(script.status, 200);
	assert.equal(script.headers.get("content-type"), "text/javascript");
	assert.equal(script.headers.get("cache-control"), "no-store");
	assert.equal(script.headers.get("access-control-allow-origin"), "*");
	assert.match(await script.text(), /activate/);
	assert.equal((await get("css/a.css")).headers.get("content-type"), "text/css");
	// 首帧快照里旧安装的地址也能读到当前文件。
	assert.equal((await servePluginFile(store, "flower-plugin://hello/old/ui.mjs")).status, 200);
	await writeFile(join(base, "secret.js"), "secret");
	await symlink(join(base, "secret.js"), join(root, "hello", stamp, "link.js"));
	for (const path of ["note.txt", "link.js", "%2e%2e/%2e%2e/secret.js", "css%2Fa.css", "missing.js", ""])
		assert.equal((await get(path)).status, 404, path);
	assert.equal((await servePluginFile(store, `flower-plugin://other/${stamp}/ui.mjs`)).status, 404);
	assert.equal((await servePluginFile(store, "flower-plugin://hello/")).status, 404);
});

test("加载标记：页面加载插件时写下，启动时还在即本次安全启动，读完删除；id 为 loading 的插件不受影响", async (context) => {
	const { root, open, pack } = await fixture(context);
	const store = open();
	assert.equal((await store.start()).safe, false);
	await store.loading(true);
	assert.equal((await open().start()).safe, true);
	assert.equal((await open().start()).safe, false, "标记读完即删，再下次正常启动");
	await store.loading(true);
	await store.loading(false);
	assert.equal((await open().start()).safe, false);
	const next = open();
	await next.start();
	await next.commit((await next.prepare(await pack({ id: "loading" }))).token);
	await next.finalize("loading");
	assert.equal(await exists(join(root, "loading")), true);
	const again = open();
	assert.equal((await again.start()).safe, false, "插件目录不会被当成加载标记");
	assert.deepEqual(
		again.list().map(({ id }) => id),
		["loading"],
	);
});

test("入口文件暂时读不了（不是内容坏了）：保留全部安装目录，本次不加载、不安装、不卸载", async (context) => {
	const { root, open, pack, logs } = await fixture(context);
	const store = open();
	await store.start();
	const { stamp } = await store.commit((await store.prepare(await pack())).token);
	await store.finalize("hello");
	const index = await readFile(join(root, "plugins.json"), "utf8");
	// 把入口文件换成同名目录，读取时得到文件系统错误（模拟 Windows 上被其他进程占用）。
	await rm(join(root, "plugins.json"));
	await mkdir(join(root, "plugins.json"));
	const busy = open();
	const result = await busy.start();
	assert.deepEqual(result.notices, ["插件记录暂时读不了，本次没有加载外部插件，请重启 Flower 后再试。"]);
	assert.deepEqual(busy.list(), []);
	assert.equal(await exists(join(root, "hello", stamp)), true, "安装目录不被当作残留清理");
	await assert.rejects(busy.prepare(await pack()), /暂时读不了/);
	await assert.rejects(busy.uninstall("hello"), /暂时读不了/);
	assert.equal(
		logs.some(({ category }) => category === "plugin-index-unreadable"),
		true,
	);
	await rm(join(root, "plugins.json"), { recursive: true });
	await writeFile(join(root, "plugins.json"), index);
	const back = open();
	await back.start();
	assert.deepEqual(
		back.list().map(({ id, stamp: current }) => ({ id, current })),
		[{ id: "hello", current: stamp }],
	);
});
