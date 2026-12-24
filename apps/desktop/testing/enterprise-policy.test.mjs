import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { builtinPlugins, parsePolicy, readPolicy } from "../workbench/enterprise-policy.mjs";

const builtins = new Map([
	["update", false],
	["web", false],
	["plugins", true],
]);
const base = {
	product: { name: "示例智能办公", appId: "example.office", userDataName: "Example Office", icon: "product.ico" },
	extensions: [{ id: "login-demo", required: true }, { id: "trusted-demo" }],
	login: { extension: "login-demo" },
	update: { manifestUrl: "https://updates.example.com/office/flower-desktop-update.json" },
	plugins: { allowInstall: false },
	builtins: { disabled: ["update"] },
};
const context = { extensions: ["trusted-demo", "login-demo"], builtins, hasIcon: (name) => name === "product.ico" };
const parse = (value, extra = {}) => parsePolicy(JSON.stringify(value), { ...context, ...extra });
const plain = (value) => JSON.parse(JSON.stringify(value));

test("企业策略：合格的策略规范化（缺省值补上，企业版缺省不加载用户插件的页面代码）", () => {
	assert.deepEqual(plain(parse(base)), {
		product: { name: "示例智能办公", appId: "example.office", userDataName: "Example Office", icon: "product.ico" },
		extensions: [
			{ id: "login-demo", required: true },
			{ id: "trusted-demo", required: false },
		],
		login: { extension: "login-demo" },
		update: { manifestUrl: "https://updates.example.com/office/flower-desktop-update.json" },
		plugins: { allowInstall: false, allowPageCode: false },
		builtins: { disabled: ["update"] },
		hooks: {},
		audit: { bytes: 512 * 1024 * 1024, full: "gap" },
	});
	const minimal = parse(
		{ product: { name: "示例办公", appId: "example.office", userDataName: "Example Office" } },
		{ extensions: [] },
	);
	assert.deepEqual(plain(minimal), {
		product: { name: "示例办公", appId: "example.office", userDataName: "Example Office" },
		extensions: [],
		plugins: { allowInstall: true, allowPageCode: false },
		builtins: { disabled: [] },
		hooks: {},
		audit: { bytes: 512 * 1024 * 1024, full: "gap" },
	});
	assert.deepEqual(
		plain(parse({ ...base, hooks: { "tool.call": "closed", "model.request": "open", "file.write": "closed" } }).hooks),
		{ "tool.call": "closed", "model.request": "open", "file.write": "closed" },
	);
	assert.deepEqual(plain(parse({ ...base, audit: { bytes: 16 * 1024 * 1024, full: "block" } }).audit), {
		bytes: 16 * 1024 * 1024,
		full: "block",
	});
	assert.ok(Object.isFrozen(minimal) && Object.isFrozen(minimal.product));
});

test("企业策略：每个字段的拒绝", () => {
	const product = (edit) => ({ ...base, product: { ...base.product, ...edit } });
	for (const [value, message, extra] of [
		[[], /要是一个对象/],
		[{ ...base, sso: true }, /不认识的字段 sso/],
		[{ ...base, login: "login-demo" }, /login 要是对象/],
		[{ ...base, login: { extension: "trusted-demo" } }, /标了 required/],
		[{ ...base, login: { extension: "nope" } }, /标了 required/],
		[{ ...base, login: { extension: "login-demo", url: "x" } }, /不认识的字段 url/],
		[{ ...base, product: undefined }, /缺少 product/],
		[product({ name: "" }), /product.name/],
		[product({ name: "示例/办公" }), /product.name/],
		[product({ name: " 示例" }), /product.name/],
		[product({ name: "示例." }), /product.name/],
		[product({ name: "长".repeat(41) }), /product.name/],
		[product({ userDataName: "a:b" }), /product.userDataName/],
		[product({ appId: "Example.Office" }), /product.appId 要像/],
		[product({ appId: "office" }), /product.appId 要像/],
		[product({ appId: "flower.desktop.open" }), /开源版的应用标识/],
		[product({ appId: "com.silentflower.flower-desktop" }), /开源版的应用标识/],
		[product({ appId: "flower.office" }), /开源版的应用标识/],
		[product({ icon: "../product.ico" }), /product.icon/],
		[product({ icon: "product.png" }), /product.icon/],
		[product({ icon: "missing.ico" }), /没有图标 missing.ico/],
		[product({ color: "red" }), /不认识的字段 color/],
		[{ ...base, extensions: {} }, /extensions 要是列表/],
		[{ ...base, extensions: [{ id: "Login" }] }, /id 无效/],
		[{ ...base, extensions: [{ id: "login-demo" }, { id: "login-demo" }] }, /重复/],
		[{ ...base, extensions: [{ id: "login-demo", required: "yes" }, { id: "trusted-demo" }] }, /required/],
		[{ ...base, extensions: [{ id: "login-demo" }] }, /trusted-demo 没有写进策略/],
		[{ ...base, extensions: [...base.extensions, { id: "audit" }] }, /audit 不在安装包里/],
		[{ ...base, update: { manifestUrl: "http://updates.example.com/flower-desktop-update.json" } }, /https/],
		[{ ...base, update: { manifestUrl: "https://updates.example.com/feed.json" } }, /文件名/],
		[{ ...base, update: { manifestUrl: "https://a:b@updates.example.com/flower-desktop-update.json" } }, /账号/],
		[{ ...base, update: { manifestUrl: "https://updates.example.com/flower-desktop-update.json?x=1" } }, /查询/],
		[{ ...base, plugins: { allowInstall: "no" } }, /plugins.allowInstall/],
		[{ ...base, plugins: { sign: true } }, /不认识的字段 sign/],
		[{ ...base, builtins: { disabled: ["nope"] } }, /nope 不是内置功能/],
		[{ ...base, builtins: { disabled: ["plugins"] } }, /基础功能，不能停用/],
		[{ ...base, hooks: [] }, /hooks 要是对象/],
		[{ ...base, hooks: { "login.gate": "open" } }, /不认识的字段 login.gate/],
		[{ ...base, audit: [] }, /audit 要是对象/],
		[{ ...base, audit: { bytes: 1024 } }, /audit.bytes 要是不小于/],
		[{ ...base, audit: { full: "drop" } }, /audit.full 要是 "gap" 或 "block"/],
		[{ ...base, audit: { keep: 1 } }, /不认识的字段 keep/],
		[{ ...base, hooks: { "tool.call": "deny" } }, /hooks.tool.call 要是 "open" 或 "closed"/],
	])
		assert.throws(() => parse(value, extra), message, JSON.stringify(value));
	assert.throws(() => parsePolicy("{", context), /不是有效的 JSON/);
});

test("企业策略：启动时读取——没有文件是开源版，不合格时报出文件与原因；内置插件按源码里的 basic 认基础功能", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-policy-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const plugins = join(root, "plugins");
	for (const [id, basic] of [
		["update", false],
		["plugins", true],
	]) {
		await mkdir(join(plugins, id), { recursive: true });
		await writeFile(join(plugins, id, "plugin.js"), `window.flowerPlugins.define({ id: "${id}", basic: ${basic} });`);
	}
	assert.deepEqual(
		[...builtinPlugins(plugins)],
		[
			["plugins", true],
			["update", false],
		],
	);
	const resources = join(root, "resources");
	await mkdir(join(resources, "extensions", "trusted-demo"), { recursive: true });
	const paths = { extensions: join(resources, "extensions"), builtins: plugins };
	assert.equal(readPolicy(undefined, paths), undefined);
	assert.equal(readPolicy(resources, paths), undefined, "没有 enterprise.json 是开源版");
	const policy = {
		product: { name: "示例办公", appId: "example.office", userDataName: "Example Office" },
		extensions: [{ id: "trusted-demo" }],
		builtins: { disabled: ["update"] },
	};
	await writeFile(join(resources, "enterprise.json"), JSON.stringify(policy));
	assert.equal(readPolicy(resources, paths).product.appId, "example.office");
	// 同版本覆盖安装留下的旧扩展目录：启动时不追究（不加载它），打包时照样拒绝。
	await mkdir(join(resources, "extensions", "stale"));
	assert.equal(readPolicy(resources, paths).product.appId, "example.office");
	assert.throws(
		() => parsePolicy(JSON.stringify(policy), { extensions: ["trusted-demo", "stale"], builtins }),
		/stale 没有写进策略/,
	);
	await writeFile(
		join(resources, "enterprise.json"),
		JSON.stringify({ ...policy, builtins: { disabled: ["plugins"] } }),
	);
	assert.throws(
		() => readPolicy(resources, paths),
		(error) => {
			assert.ok(error.message.startsWith(join(resources, "enterprise.json")));
			assert.match(error.message, /无效：内置功能 plugins 是基础功能/);
			return true;
		},
	);
});

test("企业策略：真实内置插件里基础功能与可停用的分得出来", () => {
	const real = builtinPlugins(new URL("../workbench/ui/plugins/", import.meta.url).pathname);
	assert.equal(real.get("plugins"), true);
	assert.equal(real.get("models"), true);
	assert.equal(real.get("update"), false);
	assert.equal(real.get("web"), false);
});
