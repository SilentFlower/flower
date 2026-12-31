// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 清单里的 ${setting:…} 是 Flower 配置项的占位写法，不是模板字符串
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import JSZip from "jszip";
import { apiProblem, parseManifest, pluginApiVersion } from "../workbench/plugin-manifest.mjs";
import { createPluginStore, readBundledExtensions, servePluginFile } from "../workbench/plugin-store.mjs";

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
	assert.equal(pluginApiVersion, "1.18");
	const ok = parse(
		{ styles: ["a.css"], themes: [{ id: "dusk", tokens: { light: { "--canvas": "#fff" } }, css: "t.css" }] },
		["ui.mjs", "a.css", "t.css"],
	);
	assert.equal(ok.renderer, "ui.mjs");
	assert.deepEqual(ok.styles, ["a.css"]);
	assert.equal(ok.themes[0].name, "dusk");
	assert.throws(() => parse({ process: "server.mjs" }), /还不支持清单字段 process.*更新应用/);
	// 主进程入口只给随安装包提供的扩展：用户插件拒装，受信扩展须是包里的 .mjs。
	assert.throws(() => parse({ main: "main.mjs" }, ["ui.mjs", "main.mjs"]), /只有随安装包提供的扩展可以用 main/);
	const trusted = (fields, files) =>
		parseManifest(manifest(fields), { has: (path) => files.includes(path), trusted: true });
	assert.equal(trusted({ main: "main.mjs", renderer: undefined }, ["main.mjs"]).main, "main.mjs");
	assert.throws(() => trusted({ main: "main.js" }, ["ui.mjs", "main.js"]), /主进程入口「main.js」不是合法的包内路径/);
	assert.throws(() => trusted({ main: "lib/main.mjs" }, ["ui.mjs"]), /找不到主进程入口/);
	const listening = { main: "main.mjs", renderer: undefined, microphone: true };
	assert.equal(trusted(listening, ["main.mjs"]).microphone, true);
	assert.equal("microphone" in trusted({ main: "main.mjs" }, ["ui.mjs", "main.mjs"]), false);
	assert.throws(() => trusted({ ...listening, microphone: false }, ["main.mjs"]), /microphone 只能写 true/);
	assert.throws(() => trusted({ microphone: true }, ["ui.mjs"]), /要有 main/);
	assert.throws(
		() => parseManifest(manifest({ microphone: true }), { has: () => true }),
		/只有随安装包提供的扩展可以用 microphone/,
	);
	assert.throws(() => parse({ extra: 1 }), /不认识的字段 extra/);
	assert.throws(() => parse({ id: "Hello" }), /id 只能用/);
	assert.throws(() => parse({ id: "models" }, ["ui.mjs"], ["models"]), /与内置插件或随安装包提供的扩展重名/);
	assert.throws(() => parse({ version: "1.0" }), /三段数字/);
	// 同一主版本里次版本不高于宿主的都能装：按 1.0～1.9 写的插件在 1.10 上照常可用。
	assert.equal(parse({ flower: "1.0" }).flower, "1.0");
	assert.equal(parse({ flower: "1.1" }).flower, "1.1");
	assert.equal(parse({ flower: "1.2" }).flower, "1.2");
	assert.equal(parse({ flower: "1.3" }).flower, "1.3");
	assert.equal(parse({ flower: "1.4" }).flower, "1.4");
	assert.equal(parse({ flower: "1.5" }).flower, "1.5");
	assert.equal(parse({ flower: "1.6" }).flower, "1.6");
	assert.equal(parse({ flower: "1.7" }).flower, "1.7");
	assert.equal(parse({ flower: "1.8" }).flower, "1.8");
	assert.equal(parse({ flower: "1.9" }).flower, "1.9");
	// 次版本按数字比，1.10 比 1.9 新。
	assert.equal(parse({ flower: "1.10" }).flower, "1.10");
	assert.match(apiProblem("1.10", "1.9"), /需要插件接口 1\.10.*请先更新应用/);
	assert.equal(parse({ flower: "1.11" }).flower, "1.11");
	assert.throws(() => parse({ flower: "1.19" }), /需要插件接口 1\.19.*请先更新应用/);
	assert.throws(() => parse({ flower: "2.0" }), /请先更新应用/);
	assert.equal(apiProblem("0.9"), "插件按旧版插件接口 0.9 编写，当前是 1.18，需要插件作者更新");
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

test("清单 network 与 contributes：地址格式、目录、MCP 服务、模型服务商、配置项与 ${setting:…}", () => {
	const files = ["ui.mjs", "server/run.mjs"];
	const full = (fields) =>
		parseManifest(manifest(fields), {
			has: (path) => files.includes(path),
			hasDir: (dir) => ["skills", "agents"].includes(dir),
		});
	const ok = full({
		network: ["https://api.example.com", "https://*.Example.com:8443", "http://127.0.0.1:8080"],
		contributes: {
			skills: "skills/",
			agents: "agents",
			mcpServers: {
				local: { command: "server/run.mjs", args: ["--x"], env: { TOKEN: "${setting:token}" } },
				remote: { url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer ${setting:token}" } },
				bare: { command: "node", args: ["-e", "1"] },
			},
			models: [
				{ name: "示例", api: "openai-completions", baseUrl: "https://api.example.com/v1", models: ["a", " a ", "b"] },
			],
			settings: [
				{ key: "token", label: "令牌", type: "secret" },
				{ key: "zone", label: "区域", type: "select", options: ["东", "西"] },
			],
		},
	});
	assert.deepEqual(ok.network, ["https://api.example.com", "https://*.example.com:8443", "http://127.0.0.1:8080"]);
	assert.equal(ok.contributes.skills, "skills");
	assert.deepEqual(ok.contributes.mcpServers.local, {
		command: "server/run.mjs",
		args: ["--x"],
		env: { TOKEN: "${setting:token}" },
	});
	assert.deepEqual(ok.contributes.models[0].models, ["a", "b"]);
	assert.deepEqual(ok.contributes.settings[1].options, ["东", "西"]);
	// 只带 contributes 也是合格的插件。
	assert.equal(full({ renderer: undefined, contributes: { skills: "skills" } }).renderer, undefined);
	assert.equal(parse({}).contributes, undefined);
	assert.deepEqual(parse({}).network, []);

	const bad = (contributes) => () => full({ contributes });
	for (const address of ["http://example.com", "https://example.com/path", "https://user@example.com", "https://*"])
		assert.throws(() => full({ network: [address] }), /network 里的/);
	assert.throws(bad({ tools: [] }), /不认识的字段 tools/);
	assert.throws(bad({ skills: "missing" }), /找不到技能目录/);
	assert.throws(bad({ mcpServers: { page: { url: "https://a.example.com" } } }), /不能叫 page 或 process/);
	assert.throws(bad({ mcpServers: { a: { url: "http://a.example.com" } } }), /url 要是 https/);
	assert.throws(bad({ mcpServers: { a: { command: "bash" } } }), /只能是 node 或包里的脚本/);
	assert.throws(bad({ mcpServers: { a: { command: "server/missing.mjs" } } }), /只能是 node 或包里的脚本/);
	assert.throws(
		bad({ mcpServers: { a: { command: "node", env: { A: "${setting:nope}" } } } }),
		/没有声明的配置项「nope」/,
	);
	assert.throws(bad({ mcpServers: { a: { command: "node", env: { A: "${HOME}" } } } }), /只能写成/);
	assert.throws(
		bad({ mcpServers: {}, models: [{ name: "x", api: "nope", baseUrl: "https://a.example.com", models: ["m"] }] }),
		/api 只能是/,
	);
	assert.throws(
		bad({ models: [{ name: "x", api: "openai-completions", baseUrl: "https://a.example.com", models: [] }] }),
		/1～50 个模型名/,
	);
	// 与保存服务商的地址规则一致：局域网 HTTP、带查询参数或凭据的地址装的时候就拒绝。
	for (const baseUrl of ["http://192.168.1.2:8000/v1", "https://a.example.com/v1?key=1", "https://u:p@a.example.com"])
		assert.throws(
			bad({ models: [{ name: "x", api: "openai-completions", baseUrl, models: ["m"] }] }),
			/HTTPS 地址或本机回环/,
		);
	assert.equal(
		full({
			contributes: {
				models: [{ name: "x", api: "openai-completions", baseUrl: "http://localhost:11434/v1", models: ["m"] }],
			},
		}).contributes.models[0].baseUrl,
		"http://localhost:11434/v1",
	);
	assert.throws(bad({ settings: [{ key: "Token", label: "x", type: "text" }] }), /key「Token」不合法/);
	assert.throws(bad({ settings: [{ key: "a", label: "x", type: "number" }] }), /type 只能是/);
	assert.throws(bad({ settings: [{ key: "a", label: "x", type: "select" }] }), /1～20 个 options/);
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

test("启停记在主进程：旧名单只迁移一次、启停持久、生效列表按确认后的版本；安装摘要如实列出能力", async (context) => {
	const { open, pack } = await fixture(context);
	let store = open();
	await store.start();
	assert.equal(store.migrated(), false);
	const content = (zip) => {
		zip.file("skills/lookup/SKILL.md", "---\nname: lookup\ndescription: 查询\n---\n正文");
		zip.file("skills/empty/notes.txt", "没有 SKILL.md 的目录不算技能");
		zip.file("agents/helper.md", "---\nname: helper\ndescription: 帮手\n---\n提示词");
		zip.file("server/run.mjs", "");
	};
	const contributes = {
		skills: "skills",
		agents: "agents",
		mcpServers: {
			local: { command: "server/run.mjs", args: ["--port", "1"] },
			remote: { url: "https://mcp.example.com/x" },
		},
		settings: [{ key: "token", label: "令牌", type: "secret" }],
	};
	const summary = await store.prepare(await pack({ contributes, network: ["https://api.example.com"] }, content));
	assert.deepEqual(summary.contributes, {
		skills: ["lookup"],
		agents: ["helper"],
		mcpServers: [
			{ name: "local", command: "node server/run.mjs --port 1" },
			{ name: "remote", url: "https://mcp.example.com" },
		],
		settings: ["令牌"],
		network: ["https://api.example.com"],
	});
	await store.commit(summary.token);
	assert.deepEqual(store.active(), [], "新装确认前不生效");
	await store.finalize("hello");
	assert.deepEqual(
		store.active().map(({ id, manifest: parsed }) => [id, parsed.version]),
		[["hello", "1.0.0"]],
	);
	const firstStamp = store.active()[0].stamp;
	const upgrade = await store.prepare(await pack({ version: "1.1.0", contributes }, content));
	const upgraded = await store.commit(upgrade.token);
	assert.equal(store.active()[0].manifest.version, "1.0.0", "升级确认前按旧版本");
	assert.equal(store.active()[0].stamp, firstStamp);
	await store.finalize("hello");
	assert.equal(store.active()[0].manifest.version, "1.1.0");
	assert.equal(store.active()[0].stamp, upgraded.stamp, "确认后换成新安装的标识");

	// 不认识的 id 忽略；迁移只发生一次。
	assert.equal(await store.migrateDisabled(["hello", "ghost"]), true);
	assert.equal(await store.migrateDisabled([]), false);
	assert.equal(store.list()[0].enabled, false);
	assert.deepEqual(store.active(), []);
	store = open();
	await store.start();
	assert.equal(store.migrated(), true);
	assert.equal(store.list()[0].enabled, false, "停用重启后仍在");
	assert.equal(await store.setEnabled("hello", true), true);
	assert.equal(await store.setEnabled("hello", true), false, "已是启用不算变化");
	assert.equal(await store.setEnabled("ghost", false), false);
	assert.equal(store.active().length, 1);
	await store.setEnabled("hello", false);
	// 卸载清掉停用记录，重新安装是启用的。
	assert.equal(await store.uninstall("hello"), true);
	const again = await store.prepare(await pack());
	assert.equal(again.contributes && Object.keys(again.contributes).length, 0);
	await store.commit(again.token);
	await store.finalize("hello");
	assert.equal(store.list()[0].enabled, true);
});

test("确认与回滚写不进入口文件时不提前生效：升级仍按旧版本，激活失败的新装仍不生效", async (context) => {
	const { root, open, pack } = await fixture(context);
	const store = open();
	await store.start();
	await store.commit((await store.prepare(await pack())).token);
	await store.finalize("hello");
	// 把入口文件位置占成目录，改名写入必然失败。
	const block = async () => {
		await rm(join(root, "plugins.json"), { recursive: true });
		await mkdir(join(root, "plugins.json"));
	};
	const unblock = () => rm(join(root, "plugins.json"), { recursive: true });
	await store.commit((await store.prepare(await pack({ version: "1.1.0" }))).token);
	await block();
	await assert.rejects(store.finalize("hello"));
	assert.equal(store.active()[0].manifest.version, "1.0.0");
	await unblock();
	await store.finalize("hello");
	assert.equal(store.active()[0].manifest.version, "1.1.0");

	await store.commit((await store.prepare(await pack({ id: "other" }))).token);
	await block();
	await assert.rejects(store.rollback("other"));
	assert.deepEqual(
		store.active().map(({ id }) => id),
		["hello"],
		"回滚没写成，激活失败的新装仍不生效",
	);
	await unblock();
	assert.equal(await store.rollback("other"), undefined);
	assert.deepEqual(
		store.list().map(({ id }) => id),
		["hello"],
	);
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
	await assert.rejects(store.prepare(await pack({ id: "plugins" })), /与内置插件或随安装包提供的扩展重名/);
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
	assert.deepEqual(result.notices, ["插件记录暂时读不了，本次没有加载外部插件，请重启应用后再试。"]);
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

/** 等到条件成立（文件监视是异步的）。@param {() => unknown} check 条件 @param {string} label 说明 @returns {Promise<void>} */
async function waitFor(check, label, timeout = 4000) {
	const end = Date.now() + timeout;
	while (!check()) {
		if (Date.now() > end) throw new Error(`等待超时：${label}`);
		await new Promise((resolve) => setTimeout(resolve, 30));
	}
}

test("开发中的插件：从文件夹加载不复制，只查清单引用的文件；改文件去抖后换标识通知页面，依赖与点开头的目录不算", async (context) => {
	const { base, root, open, pack } = await fixture(context);
	const changes = [];
	const store = createPluginStore({
		directory: join(base, "local-workbench"),
		builtins: ["plugins"],
		onChange: (plugin) => changes.push(plugin),
	});
	context.after(() => store.close());
	await store.start();
	const dev = join(base, "dev");
	await mkdir(join(dev, "lib"), { recursive: true });
	await writeFile(join(dev, "flower-plugin.json"), manifest({ id: "devy", name: "开发中" }));
	await writeFile(join(dev, "ui.mjs"), "export function activate() {}");
	// 带着大量依赖文件也不整目录遍历。
	await mkdir(join(dev, "node_modules", "big"), { recursive: true });
	for (let index = 0; index < 2100; index++) await writeFile(join(dev, "node_modules", "big", `${index}.js`), "");
	await assert.rejects(store.prepareDev(join(base, "missing")), /找不到文件夹/);
	await assert.rejects(store.prepareDev(base), /没有 flower-plugin.json/);
	const summary = await store.prepareDev(dev);
	assert.equal(summary.change, "develop");
	assert.equal(summary.path, dev);
	const loaded = await store.commit(summary.token);
	assert.equal(loaded.dev, true);
	assert.match(loaded.stamp, /^dev-[a-f0-9]{8}$/);
	assert.equal(store.resolve("devy", "anything"), dev);
	assert.equal((await servePluginFile(store, `flower-plugin://devy/${loaded.stamp}/ui.mjs`)).status, 200);
	assert.equal(await exists(join(root, "devy")), false, "文件不复制进资料目录");
	await assert.rejects(store.prepareDev(dev), /已加载同 id/);
	await assert.rejects(store.prepare(await pack({ id: "devy" })), /已加载同 id 的开发中插件.*先移除再安装/);

	await writeFile(join(dev, "lib", "text.mjs"), "export const a = 1;");
	await waitFor(() => changes.length === 1, "改文件后通知");
	assert.notEqual(changes[0].stamp, loaded.stamp);
	assert.equal(changes[0].manifest.id, "devy");
	await writeFile(join(dev, "node_modules", "big", "0.js"), "x");
	await mkdir(join(dev, ".git"), { recursive: true });
	await writeFile(join(dev, ".git", "HEAD"), "x");
	await new Promise((resolve) => setTimeout(resolve, 700));
	assert.equal(changes.length, 1, "依赖与点开头目录的变化不重载");

	await writeFile(join(dev, "flower-plugin.json"), "{坏");
	await waitFor(() => changes.length === 2, "清单写坏后通知");
	assert.equal(changes[1].error, "flower-plugin.json 不是有效的 JSON");
	await writeFile(join(dev, "flower-plugin.json"), manifest({ id: "devy", name: "开发中", version: "1.0.1" }));
	await waitFor(() => changes.length === 3, "清单修好后通知");
	assert.equal(changes[2].version, "1.0.1");
	assert.equal(changes[2].error, undefined);
	await writeFile(join(dev, "flower-plugin.json"), manifest({ id: "renamed", name: "开发中" }));
	await waitFor(() => changes.length === 4, "改 id 后通知");
	assert.match(changes[3].error, /id 改成了「renamed」/);
	await writeFile(join(dev, "flower-plugin.json"), manifest({ id: "devy", name: "开发中" }));
	await waitFor(() => changes.length === 5, "改回 id 后通知");
	store.close();

	// 重启后仍加载；文件夹没了标出原因；移除只去掉记录，不删文件夹。
	const again = open();
	context.after(() => again.close());
	await again.start();
	assert.deepEqual(
		again.list().map(({ id, dev: flag, path }) => ({ id, flag, path })),
		[{ id: "devy", flag: true, path: dev }],
	);
	// 生效列表带开发重载的标识（插件 MCP 连接按它判断要不要重连）；停用后移除，再加载是启用的。
	assert.equal(again.active()[0].stamp, again.list()[0].stamp);
	assert.equal(await again.setEnabled("devy", false), true);
	assert.equal(await again.uninstall("devy"), true);
	assert.equal(await exists(join(dev, "flower-plugin.json")), true);
	assert.deepEqual(again.list(), []);
	const gone = await again.prepareDev(dev);
	await again.commit(gone.token);
	assert.equal(again.list()[0].enabled, true);
	again.close();
	await rm(dev, { recursive: true });
	const missing = open();
	context.after(() => missing.close());
	await missing.start();
	assert.equal(missing.list()[0].error, "找不到文件夹");
});

test("升级中途退出后的恢复不丢开发中插件的记录（连续重启两次都在）；文件夹不在时等它回来再监视", async (context) => {
	const { base, open, pack } = await fixture(context);
	const changes = [];
	const make = () =>
		createPluginStore({
			directory: join(base, "local-workbench"),
			builtins: ["plugins"],
			onChange: (plugin) => changes.push(plugin),
		});
	const store = make();
	context.after(() => store.close());
	await store.start();
	const dev = join(base, "dev");
	await mkdir(dev);
	await writeFile(join(dev, "flower-plugin.json"), manifest({ id: "devy", name: "开发中" }));
	await writeFile(join(dev, "ui.mjs"), "export function activate() {}");
	await store.commit((await store.prepareDev(dev)).token);
	await store.commit((await store.prepare(await pack())).token);
	await store.finalize("hello");
	// 升级提交了但没确认就退出：下次启动恢复旧版本并写回入口文件。
	await store.commit((await store.prepare(await pack({ version: "2.0.0" }))).token);
	store.close();
	for (const round of [1, 2]) {
		const again = open();
		await again.start();
		assert.deepEqual(
			again.list().map(({ id, version }) => `${id}@${version}`),
			["devy@1.0.0", "hello@1.0.0"],
			`第 ${round} 次重启`,
		);
		again.close();
	}

	await rm(dev, { recursive: true });
	const waiting = make();
	context.after(() => waiting.close());
	await waiting.start();
	assert.equal(waiting.list().find(({ id }) => id === "devy").error, "找不到文件夹");
	await mkdir(dev);
	await writeFile(join(dev, "ui.mjs"), "export function activate() {}");
	await writeFile(join(dev, "flower-plugin.json"), manifest({ id: "devy", name: "开发中" }));
	await waitFor(
		() => changes.some((plugin) => plugin.id === "devy" && !plugin.error),
		"文件夹回来后重新监视并重载",
		6000,
	);
	const count = changes.length;
	await writeFile(join(dev, "ui.mjs"), "export function activate() { return () => {}; }");
	await waitFor(() => changes.length > count, "恢复监视后改文件照常重载");
});

test("文件夹一直不在时不反复通知页面；移除后即使文件夹回来也不再监视", async (context) => {
	const { base } = await fixture(context);
	const changes = [];
	const make = () =>
		createPluginStore({
			directory: join(base, "local-workbench"),
			builtins: ["plugins"],
			onChange: (plugin) => changes.push(plugin),
		});
	const store = make();
	context.after(() => store.close());
	await store.start();
	const dev = join(base, "dev");
	await mkdir(dev);
	await writeFile(join(dev, "flower-plugin.json"), manifest({ id: "devy", name: "开发中" }));
	await writeFile(join(dev, "ui.mjs"), "export function activate() {}");
	await store.commit((await store.prepareDev(dev)).token);
	store.close();
	await rm(dev, { recursive: true });
	const waiting = make();
	context.after(() => waiting.close());
	await waiting.start();
	await new Promise((resolve) => setTimeout(resolve, 4500));
	assert.equal(changes.length, 0, "文件夹不在期间不重复通知");
	assert.equal(await waiting.uninstall("devy"), true);
	await mkdir(dev);
	await writeFile(join(dev, "flower-plugin.json"), manifest({ id: "devy", name: "开发中" }));
	await new Promise((resolve) => setTimeout(resolve, 2600));
	assert.equal(changes.length, 0, "移除后不再监视");
});

test("随安装包提供的扩展：按目录读出并校验（目录名即 id、可用 main、链接与重名出错），存储里只读列出与经协议读取，不能卸载，用户插件不能占用 id", async (context) => {
	const { base, directory, open, pack } = await fixture(context);
	const shipped = join(base, "extensions");
	const write = async (name, fields, files = { "main.mjs": "export function activate() {}" }) => {
		await mkdir(join(shipped, name), { recursive: true });
		await writeFile(join(shipped, name, "flower-plugin.json"), manifest({ id: name, renderer: undefined, ...fields }));
		for (const [file, text] of Object.entries(files)) await writeFile(join(shipped, name, file), text);
	};
	await write("corp", { main: "main.mjs", renderer: "ui.mjs" }, { "main.mjs": "", "ui.mjs": "" });
	await write("named", { id: "other", main: "main.mjs" });
	await write("models", { main: "main.mjs" });
	await write("linked", { main: "main.mjs" });
	await symlink(join(shipped, "corp", "ui.mjs"), join(shipped, "linked", "extra.mjs"));
	await mkdir(join(shipped, "Bad Name"));
	await writeFile(join(shipped, "loose.txt"), "不是目录，跳过");

	assert.deepEqual(await readBundledExtensions(undefined, []), []);
	assert.deepEqual(await readBundledExtensions(join(base, "missing"), []), []);
	const bundled = await readBundledExtensions(shipped, ["models", "plugins"]);
	assert.deepEqual(
		bundled.map(({ id, manifest: parsed, error }) => [id, parsed?.main ?? error]),
		[
			["Bad Name", "扩展目录名「Bad Name」不是合法的插件 id"],
			["corp", "main.mjs"],
			["linked", "「extra.mjs」是链接，插件里不能有链接"],
			["models", "id「models」与内置插件或随安装包提供的扩展重名"],
			["named", "清单里的 id「other」与目录名不一致"],
		],
	);
	// 内置插件名单给的是只能遍历一次的迭代器（企业打包传 Map 的 keys()）：排在后面的扩展照样核对重名。
	const once = await readBundledExtensions(shipped, new Map([["models", true]]).keys());
	assert.equal(once.find(({ id }) => id === "models").error, "id「models」与内置插件或随安装包提供的扩展重名");

	const store = open();
	await store.start(bundled);
	const [first] = store.list();
	// 页面拿不到主进程入口；地址标识随版本号变。
	assert.deepEqual(first, {
		id: "Bad Name",
		name: "Bad Name",
		version: "",
		stamp: "bundled-0",
		bundled: true,
		enabled: true,
		error: "扩展目录名「Bad Name」不是合法的插件 id",
	});
	const corp = store.list().find(({ id }) => id === "corp");
	// 随安装包提供的不能停用，能力始终生效（只算清单有效的）。
	assert.equal(await store.setEnabled("corp", false), false);
	assert.deepEqual(
		store.active().map(({ id, bundled: shipped }) => [id, shipped]),
		[["corp", true]],
	);
	assert.equal(corp.stamp, "bundled-1.0.0");
	assert.equal(corp.bundled, true);
	assert.equal(corp.manifest.main, undefined);
	assert.equal(corp.manifest.renderer, "ui.mjs");
	assert.equal(store.resolve("corp", "anything"), join(shipped, "corp"));
	assert.equal(store.resolve("linked", "bundled-1.0.0"), undefined);
	const served = await servePluginFile(store, "flower-plugin://corp/bundled-1.0.0/ui.mjs");
	assert.equal(served.status, 200);
	assert.equal(await store.uninstall("corp"), false);
	await assert.rejects(store.prepare(await pack({ id: "corp" })), /与内置插件或随安装包提供的扩展重名/);
	assert.ok(await exists(join(shipped, "corp", "main.mjs")));
	// 普通插件照常安装，排在随安装包提供的扩展之后。
	const summary = await store.prepare(await pack());
	await store.commit(summary.token);
	assert.deepEqual(
		store.list().map(({ id }) => id),
		["Bad Name", "corp", "linked", "models", "named", "hello"],
	);
	assert.equal(directory.endsWith("local-workbench"), true);
});

test("企业策略不允许装插件：不能安装与加载开发中的插件；已装的用户插件不列出、不生效、协议不读，文件留在磁盘上", async (context) => {
	const { base, directory, root, open, pack } = await fixture(context);
	const store = open();
	await store.start();
	const prepared = await store.prepare(await pack());
	await store.commit(prepared.token);
	await store.finalize("hello");
	assert.equal(store.active().length, 1);

	const locked = createPluginStore({ directory, builtins: ["models", "plugins"], allowInstall: false });
	await locked.start();
	assert.deepEqual(locked.list(), []);
	assert.deepEqual(locked.active(), []);
	assert.equal(locked.resolve("hello", "any"), undefined);
	await assert.rejects(locked.prepare(await pack({ version: "2.0.0" })), /企业策略不允许安装插件/);
	await assert.rejects(locked.prepareDev(base), /企业策略不允许安装插件/);
	assert.ok(await exists(join(root, "hello")), "已装的文件不删");
});
