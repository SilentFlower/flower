import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	builtinPlugins,
	checkInstallerCover,
	parsePolicy,
	readAvatar,
	readPolicy,
} from "../workbench/enterprise-policy.mjs";

const builtins = new Map([
	["update", false],
	["computer", false],
	["flower-office", false],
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
const context = {
	extensions: ["trusted-demo", "login-demo"],
	builtins,
	hasFile: (name) => ["product.ico", "avatar.svg", "cover.png"].includes(name),
};
const parse = (value, extra = {}) => parsePolicy(JSON.stringify(value), { ...context, ...extra });
const plain = (value) => JSON.parse(JSON.stringify(value));

test("企业策略：合格的策略规范化（缺省值补上，企业版缺省不加载用户插件的页面代码、照常能用自建模型服务）", () => {
	assert.deepEqual(plain(parse(base)), {
		product: { name: "示例智能办公", appId: "example.office", userDataName: "Example Office", icon: "product.ico" },
		extensions: [
			{ id: "login-demo", required: true },
			{ id: "trusted-demo", required: false },
		],
		login: { extension: "login-demo" },
		update: { manifestUrl: "https://updates.example.com/office/flower-desktop-update.json" },
		plugins: { allowInstall: false, allowPageCode: false },
		models: { allowCustom: true },
		web: {},
		appearance: {},
		builtins: { disabled: ["update"], enabled: [] },
		hooks: {},
		audit: { bytes: 512 * 1024 * 1024, full: "gap" },
	});
	const renamed = parse({ ...base, product: { ...base.product, formerNames: ["示例工作台"] } });
	assert.deepEqual(plain(renamed).product, { ...base.product, formerNames: ["示例工作台"] });
	const moved = { ...base.product, formerUserDataNames: ["OldOffice"] };
	assert.deepEqual(plain(parse({ ...base, product: moved })).product, moved);
	const minimal = parse(
		{ product: { name: "示例办公", appId: "example.office", userDataName: "Example Office" } },
		{ extensions: [] },
	);
	assert.deepEqual(plain(minimal), {
		product: { name: "示例办公", appId: "example.office", userDataName: "Example Office" },
		extensions: [],
		plugins: { allowInstall: true, allowPageCode: false },
		models: { allowCustom: true },
		web: {},
		appearance: {},
		builtins: { disabled: [], enabled: [] },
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
	// 只用托管模型服务：只有明确写 false 才关掉自建服务。
	assert.deepEqual(plain(parse({ ...base, models: { allowCustom: false } }).models), { allowCustom: false });
	assert.deepEqual(plain(parse({ ...base, models: {} }).models), { allowCustom: true });
	// 花费的显示币种与可用的搜索服务：原样保留，重复的服务只留一个。
	assert.deepEqual(plain(parse({ ...base, usage: { currency: "CNY", rate: 7.3 } }).usage), {
		currency: "CNY",
		rate: 7.3,
	});
	const points = { name: "积分", per: 100 };
	assert.deepEqual(plain(parse({ ...base, usage: { currency: "CNY", rate: 7.3, points } }).usage).points, points);
	assert.deepEqual(plain(parse({ ...base, web: { providers: ["baidu", "bocha", "baidu"] } }).web), {
		providers: ["baidu", "bocha"],
	});
	// 品牌：助手名字、头像（企业目录里的文件名）与默认皮肤原样保留。
	const branded = parse({
		...base,
		product: { ...base.product, shortName: "小助", avatar: "avatar.svg" },
		appearance: { skin: "example.office" },
	});
	assert.deepEqual([branded.product.shortName, branded.product.avatar], ["小助", "avatar.svg"]);
	assert.deepEqual(plain(branded.appearance), { skin: "example.office" });
	// 安装界面：写了的原样保留，没写的不补（沿用开源版的）；整段不写时策略里没有这一项。
	const installer = {
		cover: "cover.png",
		coverColor: "#8E1B24",
		welcome: "报价、对账、合同，交给小助。",
		publisher: "示例公司",
		publisherUrl: "https://www.example.com/",
	};
	assert.deepEqual(plain(parse({ ...base, installer }).installer), installer);
	assert.deepEqual(plain(parse({ ...base, installer: { publisher: "示例公司" } }).installer), { publisher: "示例公司" });
	assert.equal(branded.installer, undefined);
	assert.ok(Object.isFrozen(minimal) && Object.isFrozen(minimal.product) && Object.isFrozen(minimal.models));
});

test("企业策略：每个字段的拒绝", () => {
	const product = (edit) => ({ ...base, product: { ...base.product, ...edit } });
	const installer = (value) => ({ ...base, installer: value });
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
		[product({ shortName: "" }), /product.shortName/],
		[product({ shortName: " 小助" }), /product.shortName/],
		[product({ shortName: "长".repeat(13) }), /product.shortName/],
		[product({ shortName: "小\n助" }), /product.shortName/],
		[product({ shortName: 1 }), /product.shortName/],
		[product({ avatar: "../avatar.svg" }), /product.avatar/],
		[product({ avatar: "avatar.gif" }), /product.avatar/],
		[product({ avatar: ".avatar.svg" }), /product.avatar/],
		[product({ avatar: "missing.svg" }), /没有头像 missing.svg/],
		[{ ...base, product: { ...base.product, formerNames: "旧名" } }, /formerNames 要是 1～8 个/],
		[{ ...base, product: { ...base.product, formerNames: [] } }, /formerNames 要是 1～8 个/],
		[{ ...base, product: { ...base.product, formerNames: ["旧名", "a/b"] } }, /formerNames 第 2 项/],
		[{ ...base, product: { ...base.product, formerNames: [base.product.name] } }, /不能有现在的产品名/],
		[{ ...base, product: { ...base.product, formerUserDataNames: ["../外面"] } }, /formerUserDataNames 第 1 项/],
		[
			{ ...base, product: { ...base.product, formerUserDataNames: [base.product.userDataName.toUpperCase()] } },
			/不能有现在的资料目录名/,
		],
		[installer("cover.png"), /installer 要是对象/],
		[installer({ title: "x" }), /不认识的字段 title/],
		[installer({ cover: "cover.png" }), /要一起写/],
		[installer({ coverColor: "#8E1B24" }), /要一起写/],
		[installer({ cover: "../cover.png", coverColor: "#8E1B24" }), /installer.cover 要是/],
		[installer({ cover: "cover.jpg", coverColor: "#8E1B24" }), /installer.cover 要是/],
		[installer({ cover: "missing.png", coverColor: "#8E1B24" }), /没有安装界面图片 missing.png/],
		[installer({ cover: "cover.png", coverColor: "red" }), /installer.coverColor 要写成/],
		[installer({ welcome: "" }), /installer.welcome/],
		[installer({ welcome: "长".repeat(81) }), /installer.welcome/],
		[installer({ welcome: "第一行\n第二行" }), /installer.welcome/],
		// 这些字符会截断安装器的命令行参数，或被当成 Inno Setup 的常量与占位。
		...['"', "\\", "{", "}", "%"].map((mark) => [
			installer({ publisher: `示例${mark}公司` }),
			/installer.publisher 要是/,
		]),
		[installer({ publisherUrl: "https://www.example.com" }), /就要写 installer.publisher/],
		[installer({ publisher: "示例公司", publisherUrl: "http://www.example.com" }), /https/],
		[installer({ publisher: "示例公司", publisherUrl: "https://a:b@example.com" }), /https/],
		[installer({ publisher: "示例公司", publisherUrl: "https://example.com/?q={app}" }), /https/],
		[{ ...base, appearance: [] }, /appearance 要是对象/],
		[{ ...base, appearance: { skin: "Office" } }, /appearance.skin 要是皮肤 id/],
		[{ ...base, appearance: { skin: 1 } }, /appearance.skin 要是皮肤 id/],
		[{ ...base, appearance: { accent: "red" } }, /不认识的字段 accent/],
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
		[
			{ ...base, update: { ...base.update, betaManifestUrl: "http://updates.example.com/beta/x.json" } },
			/betaManifestUrl .*https/,
		],
		[{ ...base, update: { ...base.update, betaManifestUrl: base.update.manifestUrl } }, /不能与 manifestUrl 相同/],
		[{ ...base, update: { betaManifestUrl: base.update.manifestUrl } }, /update\.manifestUrl/],
		[{ ...base, plugins: { allowInstall: "no" } }, /plugins.allowInstall/],
		[{ ...base, plugins: { sign: true } }, /不认识的字段 sign/],
		[{ ...base, models: [] }, /models 要是对象/],
		[{ ...base, models: { allowCustom: "no" } }, /models.allowCustom 要是 true 或 false/],
		[{ ...base, models: { presets: false } }, /不认识的字段 presets/],
		[{ ...base, usage: "CNY" }, /usage 要是对象/],
		[{ ...base, usage: { currency: "EUR", rate: 7 } }, /usage.currency 要是 "USD" 或 "CNY"/],
		[{ ...base, usage: { currency: "CNY" } }, /usage.rate 要是 1 美元折合的人民币/],
		[{ ...base, usage: { currency: "CNY", rate: 0 } }, /usage.rate/],
		[{ ...base, usage: { currency: "CNY", rate: 7.3, points: { name: "", per: 100 } } }, /usage.points.name/],
		[{ ...base, usage: { currency: "CNY", rate: 7.3, points: { name: "积分", per: 0 } } }, /usage.points.per/],
		[{ ...base, web: { providers: [] } }, /web.providers 要是搜索服务的列表，至少一个/],
		[{ ...base, web: { providers: ["google"] } }, /google 不是搜索服务/],
		[{ ...base, web: { key: "x" } }, /不认识的字段 key/],
		[{ ...base, builtins: { disabled: ["nope"] } }, /nope 不是内置功能/],
		[{ ...base, builtins: { disabled: ["plugins"] } }, /基础功能，不能停用/],
		[{ ...base, builtins: { enabled: "computer" } }, /builtins.enabled 要是列表/],
		[{ ...base, builtins: { enabled: ["update"] } }, /update 不是默认关闭的内置功能，可以写 computer、flower-office/],
		[{ ...base, builtins: { enabled: ["computer"], disabled: ["computer"] } }, /不能既停用又默认开启/],
		[{ ...base, components: "https://files.example.com/" }, /components 要是对象/],
		[{ ...base, components: { baseUrl: "http://files.example.com/office/" } }, /components\.baseUrl 要是 https 目录地址/],
		[{ ...base, components: { baseUrl: "https://files.example.com/office" } }, /以 \/ 结尾/],
		[{ ...base, components: { baseUrl: "https://me:secret@files.example.com/" } }, /不带账号/],
		[{ ...base, components: { baseUrl: "https://files.example.com/", preload: true } }, /components .*preload/],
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

test("企业策略：助手头像按策略目录读取——普通文件、SVG 或 PNG、不超过 64 KB，链接与超限都拒绝", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-avatar-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>';
	await writeFile(join(root, "avatar.svg"), svg);
	await writeFile(join(root, "avatar.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
	assert.deepEqual(
		{ ...readAvatar(root, "avatar.svg"), bytes: Buffer.from(readAvatar(root, "avatar.svg").bytes).toString() },
		{ type: "image/svg+xml", bytes: svg },
	);
	assert.equal(readAvatar(root, "avatar.png").type, "image/png");
	assert.throws(() => readAvatar(root, "missing.svg"), /没有头像 missing.svg/);
	await writeFile(join(root, "big.svg"), "x".repeat(64 * 1024 + 1));
	assert.throws(() => readAvatar(root, "big.svg"), /超过 64 KB/);
	await symlink(join(root, "avatar.svg"), join(root, "linked.svg"));
	assert.throws(() => readAvatar(root, "linked.svg"), /没有头像 linked.svg/);
});

/** 只有签名与 IHDR 的 PNG 头，够检查宽高用。@param {number} width 宽 @param {number} height 高 @returns {Buffer} 内容 */
function pngHeader(width, height) {
	const bytes = Buffer.alloc(33);
	bytes.write("\x89PNG\r\n\x1a\n\0\0\0\rIHDR", "latin1");
	bytes.writeUInt32BE(width, 16);
	bytes.writeUInt32BE(height, 20);
	return bytes;
}

test("企业策略：安装界面图片——普通文件、真是 PNG、不超过 1 MB、宽高比接近安装界面左侧区域", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-cover-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const write = (name, bytes) => writeFile(join(root, name), bytes);
	await write("cover.png", pngHeader(738, 1413));
	checkInstallerCover(root, "cover.png");
	await write("small.png", pngHeader(164, 314));
	checkInstallerCover(root, "small.png");
	assert.throws(() => checkInstallerCover(root, "missing.png"), /没有安装界面图片 missing.png/);
	await symlink(join(root, "cover.png"), join(root, "linked.png"));
	assert.throws(() => checkInstallerCover(root, "linked.png"), /没有安装界面图片 linked.png/);
	await write("fake.png", "<svg/>".padEnd(40));
	assert.throws(() => checkInstallerCover(root, "fake.png"), /不是 PNG/);
	await write("wide.png", pngHeader(1000, 1000));
	assert.throws(() => checkInstallerCover(root, "wide.png"), /1000×1000，宽高比要接近 164:314/);
	await write("big.png", Buffer.concat([pngHeader(738, 1413), Buffer.alloc(1024 * 1024)]));
	assert.throws(() => checkInstallerCover(root, "big.png"), /超过 1 MB/);
});
