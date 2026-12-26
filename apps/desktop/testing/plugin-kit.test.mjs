import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { check, pack } from "../plugin-kit/flower-plugin.mjs";
import { publicLists, scriptWarnings } from "../plugin-kit/lint.mjs";
import { apiProblem, foldedConflict, pluginApiVersion } from "../workbench/plugin-manifest.mjs";
import { createPluginStore } from "../workbench/plugin-store.mjs";

const kit = fileURLToPath(new URL("../plugin-kit/", import.meta.url));
const example = join(kit, "examples", "hello");
const repo = fileURLToPath(new URL("../../../", import.meta.url));

/** 复制示例插件到临时目录，测试结束删除。@param {object} context 测试上下文 @returns {Promise<string>} 副本文件夹 */
async function copy(context) {
	const base = await mkdtemp(join(tmpdir(), "flower-kit-"));
	context.after(() => rm(base, { recursive: true, force: true }));
	const folder = join(base, "hello");
	await cp(example, folder, { recursive: true });
	return folder;
}

test("示例插件检查通过；打出的包能被安装流程接受，同样内容打出同样的包", async (context) => {
	const result = await check(example);
	assert.deepEqual(result.errors, []);
	assert.deepEqual(result.warnings, []);
	// 示例按它实际用到的接口写最低版本（hello 只用 1.0 的接口），新版 Flower 照常能装。
	assert.equal(result.manifest.flower, "1.0");
	assert.equal(apiProblem(result.manifest.flower), undefined);
	const folder = await copy(context);
	await mkdir(join(folder, ".git"));
	await writeFile(join(folder, ".git", "HEAD"), "x");
	await mkdir(join(folder, "node_modules", "dep"), { recursive: true });
	await writeFile(join(folder, "node_modules", "dep", "index.js"), "x");
	const first = await pack(folder, join(folder, "..", "a.flower-plugin"));
	const second = await pack(folder, join(folder, "..", "b.flower-plugin"));
	assert.deepEqual(await readFile(first.file), await readFile(second.file));
	const store = createPluginStore({ directory: join(folder, "..", "profile"), builtins: [] });
	await store.start();
	const summary = await store.prepare(first.file);
	assert.deepEqual(
		{ id: summary.id, code: summary.code, styles: summary.styles, themes: summary.themes },
		{ id: "hello", code: true, styles: 1, themes: 1 },
	);
	const { stamp } = await store.commit(summary.token);
	const files = await readdir(join(folder, "..", "profile", "plugins", "hello", stamp), { recursive: true });
	assert.deepEqual(files.map((name) => name.replaceAll("\\", "/")).sort(), [
		"dusk.css",
		"flower-plugin.json",
		"lib",
		"lib/greeting.mjs",
		"ui.css",
		"ui.mjs",
	]);
});

test("受信扩展示例：检查通过并提醒 main 只在随安装包时生效；不打成插件包，用户安装也会拒绝", async (context) => {
	const trusted = join(kit, "examples", "trusted-demo");
	for (const path of [trusted, join(kit, "examples", "login-demo"), join(kit, "examples", "audit-demo")]) {
		const result = await check(path);
		assert.deepEqual(result.errors, []);
		assert.equal(result.manifest.main, "main.mjs");
		assert.deepEqual(result.warnings, [
			"清单有 main（主进程入口）：只在随安装包提供时生效（放进安装包的 resources/extensions），用户自己安装会被拒绝",
		]);
	}
	const base = await mkdtemp(join(tmpdir(), "flower-kit-"));
	context.after(() => rm(base, { recursive: true, force: true }));
	await assert.rejects(pack(trusted, join(base, "t.flower-plugin")), /带 main 的是随安装包提供的扩展，不打成插件包/);
});

test("给 AI 加能力的示例：检查通过只提醒依赖，打出的包安装摘要如实列出能力；技能、子代理格式不对时拦下", async (context) => {
	const teamKit = join(kit, "examples", "team-kit");
	const result = await check(teamKit);
	assert.deepEqual(result.errors, []);
	assert.deepEqual(result.warnings, ["插件包不带 node_modules：MCP 命令用到的脚本要零依赖，或先打包成单个文件"]);
	const base = await mkdtemp(join(tmpdir(), "flower-kit-"));
	context.after(() => rm(base, { recursive: true, force: true }));
	const { file } = await pack(teamKit, join(base, "t.flower-plugin"));
	const store = createPluginStore({ directory: join(base, "profile"), builtins: [] });
	await store.start();
	const summary = await store.prepare(file);
	assert.equal(summary.code, true);
	assert.deepEqual(summary.contributes, {
		skills: ["order-lookup"],
		agents: ["order-analyst"],
		mcpServers: [{ name: "orders", command: "node server/orders.mjs" }],
		models: ["示例本机模型"],
		settings: ["区域", "访问令牌", "返回详细字段"],
	});
	await store.cancel(summary.token);

	const folder = join(base, "broken");
	await cp(teamKit, folder, { recursive: true });
	await writeFile(join(folder, "skills", "order-lookup", "SKILL.md"), "没有头部");
	await mkdir(join(folder, "skills", "empty"));
	await writeFile(join(folder, "skills", "empty", "notes.md"), "x");
	await writeFile(join(folder, "agents", "bad.md"), "---\nname: bad\n---\n缺说明");
	// 合法的 YAML 写法不误拦：注释、用 ... 结束头部（值的完整检查留给应用加载时）。
	await writeFile(
		join(folder, "agents", "commented.md"),
		"---\nname: reviewer # 审查角色\ndescription: 审查\n...\n提示词",
	);
	assert.deepEqual((await check(folder)).errors, [
		"技能「empty」缺少 SKILL.md",
		"skills/order-lookup/SKILL.md：开头要有 YAML 头，写明 name 与 description",
		"agents/bad.md：开头要有 YAML 头，写明 name 与 description",
	]);
});

test("检查拦得住：样式里用 Flower 的类名或非公开变量、皮肤变量不在清单、图标不合格、坏文件名、链接、缺清单；打包前就拒绝", async (context) => {
	const folder = await copy(context);
	await writeFile(
		join(folder, "ui.css"),
		[
			".hello-card { color: var(--ink); padding: var(--hello-gap); }",
			".assistant-head { color: var(--brand-end); }",
			'[data-part="bogus"] { color: red; }',
		].join("\n"),
	);
	const manifest = JSON.parse(await readFile(join(folder, "flower-plugin.json"), "utf8"));
	manifest.themes[0].tokens.light["--titlebar-height"] = "30px";
	manifest.themes[0].icons = { send: "<svg><path/></svg>", "not-an-icon": '<svg viewBox="0 0 1 1"/>' };
	await writeFile(join(folder, "flower-plugin.json"), JSON.stringify(manifest));
	const { errors, warnings } = await check(folder);
	assert.deepEqual(errors, [
		"ui.css：.assistant-head：assistant-head 不是插件自己的类名或 ID（自己的以「hello-」开头）",
		'ui.css：[data-part="bogus"]：部件 bogus 不在清单',
		"ui.css：引用了非公开变量 --brand-end",
		"皮肤「hello-dusk」的 --titlebar-height 不在公开变量清单里（会被忽略）",
		"皮肤「hello-dusk」的图标 send 不合格：要带 xmlns 与 viewBox，只用图形元素，不能有 style、事件属性与外部链接",
		"皮肤「hello-dusk」的图标 not-an-icon 不合格：要带 xmlns 与 viewBox，只用图形元素，不能有 style、事件属性与外部链接",
	]);
	assert.deepEqual(warnings, ["皮肤「hello-dusk」替换的图标 not-an-icon 不在当前图标清单里，不会显示"]);
	await assert.rejects(pack(folder), /检查没通过，没有打包：\n- ui\.css/);

	await writeFile(join(folder, "100%.css"), "");
	assert.match((await check(folder)).errors[0], /「100%\.css」不能放进插件包/);
	await rm(join(folder, "100%.css"));
	await symlink(join(folder, "ui.mjs"), join(folder, "link.mjs"));
	assert.deepEqual((await check(folder)).errors, ["「link.mjs」是链接，插件里不能有链接"]);
	await rm(join(folder, "link.mjs"));
	await rm(join(folder, "flower-plugin.json"));
	assert.deepEqual((await check(folder)).errors, ["文件夹里没有 flower-plugin.json"]);
});

test("脚本里的后门写法只作提醒：工作台全局、按 Flower 的类名或 ID 取元素；自己的类名与公开标记不提醒", () => {
	const { markers, globals } = publicLists();
	const code = [
		"window.flower.state();",
		"flowerTheme.use('x');",
		'document.querySelector(".assistant-head");',
		"document.getElementById('composer');",
		'root.querySelectorAll(".hello-card");',
		"document.querySelector('[data-part=\"message\"]');",
		"ctx.flower.x; // window.flower 在注释里不算",
		'fetch("https://example.com");',
	].join("\n");
	assert.deepEqual(scriptWarnings(code, { prefix: "hello", markers, globals }), [
		"用了工作台全局 flower，请改用 ctx 上的接口",
		"用了工作台全局 flowerTheme，请改用 ctx 上的接口",
		'querySelector(".assistant-head") 按 Flower 的内部结构取元素，请用公开标记或插件自己的类名',
		'getElementById("composer") 按 Flower 的内部结构取元素，请用公开标记或插件自己的类名',
	]);
});

test("公开清单直接取自工作台源码：可替换视图、图标、变量与标记", () => {
	const lists = publicLists();
	assert.deepEqual(lists.views, ["home", "empty", "context", "login", "session-row", "message-header"]);
	assert.ok(lists.icons.includes("sparkle") && lists.icons.includes("plus"));
	assert.ok("--canvas" in lists.tokens && "--code-scheme" in lists.tokens);
	assert.ok(lists.markers.parts.includes("message-body"));
});

test("作者手册覆盖全部扩展点与当前接口版本；skill 两份一致，手册与 skill 里的相对链接都在", async () => {
	const readme = await readFile(join(kit, "README.md"), "utf8");
	assert.match(readme, new RegExp(`插件接口 \\*\\*${pluginApiVersion.replace(".", "\\.")}\\*\\*`));
	// 内核模块登记的每个入口（ctx.<名>）都要在手册里写到；新增扩展点忘了写文档时这里会失败。
	const sources = [
		"apps/desktop/workbench/ui/management.js",
		"apps/desktop/workbench/ui/kernel/slots.js",
		"apps/desktop/workbench/ui/kernel/views.js",
		"apps/desktop/workbench/ui/kernel/messages.js",
		"apps/desktop/workbench/ui/kernel/layout.js",
		"apps/desktop/workbench/ui/kernel/external.js",
		"apps/desktop/workbench/ui/kernel/entries.js",
		"apps/desktop/workbench/ui/shortcuts.js",
		"apps/desktop/workbench/ui/workspace-panel.js",
	];
	for (const path of sources)
		for (const [, name] of (await readFile(join(repo, path), "utf8")).matchAll(/flowerPlugins\??\.registry\("([a-z]+)"/g))
			assert.match(readme, new RegExp(`ctx\\.${name}\\.`), `手册缺少 ctx.${name}`);
	// 不经登记入口提供的能力：外部插件的网络请求与配置项、系统通知、清单的能力字段。
	for (const name of ["ctx.fetch(", "ctx.config.values()", "ctx.notify(", "`network`", "`contributes`", "${setting:"])
		assert.ok(readme.includes(name), `手册缺少 ${name}`);
	const skill = (dir) => join(repo, dir, "skills", "flower-plugin-dev");
	const list = async (dir) => (await readdir(dir, { recursive: true })).map((name) => name.replaceAll("\\", "/")).sort();
	const files = await list(skill(".agents"));
	assert.deepEqual(await list(skill(".claude")), files);
	for (const file of files.filter((name) => name.includes(".")))
		assert.equal(
			await readFile(join(skill(".claude"), file), "utf8"),
			await readFile(join(skill(".agents"), file), "utf8"),
			`${file} 两份不一致`,
		);
	for (const [path, text] of [
		[join(skill(".agents"), "SKILL.md"), await readFile(join(skill(".agents"), "SKILL.md"), "utf8")],
		[join(kit, "README.md"), readme],
	])
		for (const [, target] of text.matchAll(/\]\((\.[^)#]+)/g))
			await readFile(join(dirname(path), target)).catch(async (error) => {
				if (error.code !== "EISDIR") assert.fail(`${path} 的链接 ${target} 指向不存在的文件`);
			});
});

test("检查不误报合法写法；@import 引入的样式表、大小写重名、运行时会拒的图标与常见后门写法都拦得住", async (context) => {
	const folder = await copy(context);
	await writeFile(
		join(folder, "ui.css"),
		[
			'@import "./layout.css";',
			".hello-button[aria-pressed=true] { color: var(--accent); }",
			":root[data-scheme = dark] [data-part=message] { color: var(--ink); }",
			"/* 旧写法：var(--old-color) */",
			".hello-card { color: var(--ink); }",
			":is(.hello-card, [data-part=bogus]) { color: var(--ink); }",
		].join("\n"),
	);
	await writeFile(join(folder, "layout.css"), ".assistant-head { color: red; }");
	const manifest = JSON.parse(await readFile(join(folder, "flower-plugin.json"), "utf8"));
	manifest.themes[0].icons = {
		plus: '<svg viewBox="0 0 16 16"><path d="M1 1"/></svg>',
		send: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path style="fill:red" d="M1 1"/></svg>',
		copy: "<?xml version=\"1.0\"?>\n<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'><path d='M1 1'/></svg>",
		reset: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path style=\'fill:red\' d="M1 1"/></svg>',
	};
	await writeFile(join(folder, "flower-plugin.json"), JSON.stringify(manifest));
	await writeFile(
		join(folder, "lib", "greeting.mjs"),
		'const api = window.flower;\nwindow.flowerTheme?.use("x");\nexport const greeting = () => "hi"; // https://example.com\n',
	);
	const { errors, warnings } = await check(folder);
	assert.deepEqual(errors, [
		"layout.css：.assistant-head：assistant-head 不是插件自己的类名或 ID（自己的以「hello-」开头）",
		"ui.css：:is(.hello-card, [data-part=bogus])：部件 bogus 不在清单",
		"皮肤「hello-dusk」的图标 plus 不合格：要带 xmlns 与 viewBox，只用图形元素，不能有 style、事件属性与外部链接",
		"皮肤「hello-dusk」的图标 send 不合格：要带 xmlns 与 viewBox，只用图形元素，不能有 style、事件属性与外部链接",
		"皮肤「hello-dusk」的图标 reset 不合格：要带 xmlns 与 viewBox，只用图形元素，不能有 style、事件属性与外部链接",
	]);
	assert.deepEqual(warnings, [
		"lib/greeting.mjs：用了工作台全局 flower，请改用 ctx 上的接口",
		"lib/greeting.mjs：用了工作台全局 flowerTheme，请改用 ctx 上的接口",
	]);

	// 大小写重名：规则与安装共用；在区分大小写的文件系统上再验证 check 确实用了它（Windows 上写不出两个重名文件）。
	assert.equal(foldedConflict(["ui.mjs", "UI.mjs"]), "UI.mjs");
	assert.equal(foldedConflict(["lib/a.mjs", "LIB"]), "LIB");
	assert.equal(foldedConflict(["ui.mjs", "lib/ui.mjs"]), undefined);
	if (process.platform === "linux") {
		const other = await copy(context);
		await writeFile(join(other, "UI.mjs"), "export {};");
		assert.deepEqual((await check(other)).errors, ["「ui.mjs」与其他文件重名（不区分大小写），装到 Windows 上会冲突"]);
	}
});

test("插件程序帮手：按 MCP 协议列出工具、调用、出错与取消，标准输入关闭即退出；示例里的副本与 plugin-kit 的一致", {
	timeout: 30000,
}, async (context) => {
	assert.equal(
		await readFile(join(kit, "examples", "team-kit", "server", "flower-tools.mjs"), "utf8"),
		await readFile(join(kit, "flower-tools.mjs"), "utf8"),
	);
	const base = await mkdtemp(join(tmpdir(), "flower-kit-"));
	context.after(() => rm(base, { recursive: true, force: true }));
	const helper = pathToFileURL(join(kit, "flower-tools.mjs")).href;
	await writeFile(
		join(base, "server.mjs"),
		`import { serve } from ${JSON.stringify(helper)};
serve({ name: "demo", tools: [
	{ name: "echo", description: "回显", readOnly: true, run: (input) => "回:" + input.text },
	{ name: "slow", description: "慢", run: (_input, { signal }) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("中止")))) },
	{ name: "bad", description: "坏", run: () => { throw new Error("出错了"); } },
] });
`,
	);
	const child = spawn(process.execPath, [join(base, "server.mjs")], { stdio: ["pipe", "pipe", "inherit"] });
	const replies = new Map();
	let buffer = "";
	child.stdout.on("data", (chunk) => {
		buffer += chunk;
		for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
			const message = JSON.parse(buffer.slice(0, index));
			buffer = buffer.slice(index + 1);
			replies.set(message.id, message);
		}
	});
	const exited = new Promise((resolve) => child.once("exit", resolve));
	const write = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
	const reply = async (id) => {
		for (let waited = 0; !replies.has(id) && waited < 5000; waited += 20)
			await new Promise((resolve) => setTimeout(resolve, 20));
		return replies.get(id);
	};
	write({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
	assert.deepEqual((await reply(1)).result, {
		protocolVersion: "2025-06-18",
		capabilities: { tools: {} },
		serverInfo: { name: "demo", version: "1.0.0" },
	});
	write({ method: "notifications/initialized" });
	write({ id: 2, method: "tools/list" });
	const listed = (await reply(2)).result.tools;
	assert.deepEqual(
		listed.map(({ name, annotations }) => [name, annotations?.readOnlyHint ?? false]),
		[
			["echo", true],
			["slow", false],
			["bad", false],
		],
	);
	write({ id: 3, method: "tools/call", params: { name: "echo", arguments: { text: "你好" } } });
	assert.deepEqual((await reply(3)).result, { content: [{ type: "text", text: "回:你好" }] });
	write({ id: 4, method: "tools/call", params: { name: "bad", arguments: {} } });
	assert.deepEqual((await reply(4)).result, { content: [{ type: "text", text: "出错了" }], isError: true });
	write({ id: 5, method: "tools/call", params: { name: "slow", arguments: {} } });
	write({ method: "notifications/cancelled", params: { requestId: 5 } });
	write({ id: 6, method: "nope" });
	assert.equal((await reply(6)).error.code, -32601);
	assert.equal(replies.has(5), false, "取消的调用不再回复");
	child.stdin.end();
	assert.equal(await exited, 0);
});
