import assert from "node:assert/strict";
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { packageEnterprise } from "../scripts/package-enterprise.mjs";
import { devPackageFile, devToolsKey, isDevPackage } from "../workbench/dev-package.mjs";

const demo = fileURLToPath(new URL("../plugin-kit/examples/trusted-demo/", import.meta.url));
const exists = (path) =>
	lstat(path).then(
		() => true,
		() => false,
	);

// 安装界面左侧图：只看签名与宽高（738×1413）。
const cover = Buffer.alloc(33);
cover.write("\x89PNG\r\n\x1a\n\0\0\0\rIHDR", "latin1");
cover.writeUInt32BE(738, 16);
cover.writeUInt32BE(1413, 20);

/**
 * 假的开源载荷与企业目录：载荷有标记、运行文件、app.asar 与图标；企业目录有策略、示例扩展与企业图标。
 * @param {import("node:test").TestContext} t 测试 @returns {Promise<object>} 路径
 */
async function fixture(t) {
	const root = await mkdtemp(join(tmpdir(), "flower-enterprise-pack-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const payload = join(root, "开源载荷");
	await mkdir(join(payload, "resources"), { recursive: true });
	const marker = {
		product: "Flower Desktop",
		platform: "win32-x64",
		version: "0.1.18",
		channel: "stable",
		pluginApiVersion: "1.0",
	};
	await writeFile(join(payload, "flower-desktop-build.json"), JSON.stringify(marker));
	await writeFile(join(payload, "Flower Desktop.exe"), "MZ 开源运行文件");
	await writeFile(join(payload, "resources", "app.asar"), "asar");
	await writeFile(join(payload, "resources", "flower.ico"), "开源图标");
	await writeFile(join(payload, "使用说明.txt"), "说明");
	const source = join(root, "企业");
	await cp(demo, join(source, "extensions", "trusted-demo"), { recursive: true });
	await writeFile(join(source, "product.ico"), "企业图标");
	await writeFile(join(source, "avatar.svg"), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>');
	const policy = {
		product: {
			name: "示例智能办公",
			appId: "example.office",
			userDataName: "Example Office",
			icon: "product.ico",
			shortName: "小助",
			avatar: "avatar.svg",
		},
		extensions: [{ id: "trusted-demo", required: true }],
		update: { manifestUrl: "https://updates.example.com/office/flower-desktop-update.json" },
	};
	await writeFile(join(source, "enterprise.json"), JSON.stringify(policy, null, "\t"));
	return { root, payload, source, marker, policy, output: join(root, "企业载荷") };
}

test("企业打包：载荷、策略、随包扩展与企业图标组合成企业载荷，运行文件换企业图标与产品名，标记改为企业频道", async (t) => {
	const { payload, source, marker, policy, output } = await fixture(t);
	const rewrites = [];
	const runtime = async (from, to, options) => {
		rewrites.push({ same: from === to, ...options, icon: await readFile(options.icon, "utf8") });
	};
	const result = await packageEnterprise({ payload, source, output, runtime });
	assert.equal(result.version, "0.1.18");
	assert.equal(result.policy.product.appId, "example.office");
	assert.deepEqual(JSON.parse(await readFile(join(output, "flower-desktop-build.json"), "utf8")), {
		...marker,
		base: marker.version,
		channel: "enterprise",
		enterprise: { name: "示例智能办公", appId: "example.office" },
	});
	assert.deepEqual(JSON.parse(await readFile(join(output, "resources", "enterprise.json"), "utf8")), policy);
	assert.equal(await readFile(join(output, "resources", "flower.ico"), "utf8"), "企业图标");
	// 助手头像与 enterprise.json 放在一起，启动时按策略目录读取。
	assert.match(await readFile(join(output, "resources", "avatar.svg"), "utf8"), /^<svg /);
	assert.deepEqual(
		(await readdir(join(output, "resources", "extensions", "trusted-demo"))).sort(),
		(await readdir(demo)).sort(),
	);
	assert.equal(await readFile(join(output, "使用说明.txt"), "utf8"), "说明", "载荷其余文件原样带上");
	assert.deepEqual(rewrites, [{ same: true, icon: "企业图标", product: "示例智能办公", version: "0.1.18" }]);
	assert.equal(
		await readFile(join(payload, "flower-desktop-build.json"), "utf8"),
		JSON.stringify(marker),
		"开源载荷不动",
	);
});

test("企业开发包：--dev 只多放开发包标记，正式包没有；标记让开发者工具可用，按键只认 F12 与 Ctrl+Shift+I", async (t) => {
	const { payload, source, output } = await fixture(t);
	const runtime = async () => {};
	await packageEnterprise({ payload, source, output, runtime });
	assert.equal(isDevPackage({ packaged: true, resources: join(output, "resources") }), false, "正式包不带标记");
	const dev = `${output}-dev`;
	t.after(() => rm(dev, { recursive: true, force: true }));
	await packageEnterprise({ payload, source, output: dev, dev: true, runtime });
	assert.ok((await lstat(join(dev, "resources", devPackageFile))).isFile());
	assert.equal(isDevPackage({ packaged: true, resources: join(dev, "resources") }), true);
	// 未打包（开发与测试）只认环境变量，不看 resources。
	assert.equal(isDevPackage({ packaged: false, resources: join(dev, "resources"), env: {} }), false);
	assert.equal(isDevPackage({ packaged: false, env: { FLOWER_DEV_PACKAGE: "1" } }), true);
	assert.equal(devToolsKey({ type: "keyDown", key: "F12" }), true);
	assert.equal(devToolsKey({ type: "keyDown", key: "I", control: true, shift: true }), true);
	assert.equal(devToolsKey({ type: "keyDown", key: "i", meta: true, alt: true }), true);
	assert.equal(devToolsKey({ type: "keyDown", key: "i", control: true }), false);
	assert.equal(devToolsKey({ type: "keyUp", key: "F12" }), false);
});

test("企业自己的版本：两种写法都收，标记、运行文件与返回值都用它，另写明所用的开源版本；开源 0.2.0 之前的载荷不能用", async (t) => {
	const { payload, source, marker, output } = await fixture(t);
	const versions = [];
	const runtime = async (_from, _to, { version }) => versions.push(version);
	const path = join(payload, "flower-desktop-build.json");
	await assert.rejects(packageEnterprise({ payload, source, output, release: "1.0.0-beta.1", runtime }), /0\.2\.0 起/);
	// 开源的第 3 个测试版也能拿来打包。
	const open = JSON.stringify({ ...marker, version: "0.2.0-3" });
	await writeFile(path, open);
	for (const release of ["1.0", "1.0.0-beta.0", "1.0.0-1", "v1.0.0", ""])
		await assert.rejects(packageEnterprise({ payload, source, output, release, runtime }), /1\.0\.0-beta\.2/);
	assert.equal(await exists(output), false, "版本不对时不建输出");
	const packed = async (release, version) => {
		const target = `${output}-${version}`;
		const result = await packageEnterprise({ payload, source, output: target, release, runtime });
		const written = JSON.parse(await readFile(join(target, "flower-desktop-build.json"), "utf8"));
		assert.deepEqual(
			[result.version, versions.at(-1), written.version, written.base],
			[version, version, version, "0.2.0-3"],
		);
	};
	await packed("1.0.0-beta.1", "1.0.0");
	await packed("1.0.0-beta.2", "1.0.0-2");
	await packed("1.0.0-4", "1.0.0-4");
	await packed(undefined, "0.2.0-3");
	assert.equal(await readFile(path, "utf8"), open, "开源载荷不动");
});

test("企业打包：输出要是与输入互不包含的新目录；载荷要是正式频道；扩展与策略不合格时不建输出；中途失败只删本次的输出", async (t) => {
	const { root, payload, source, output } = await fixture(t);
	const runtime = async () => {};
	await mkdir(join(root, "已有"));
	await assert.rejects(packageEnterprise({ payload, source, output: join(root, "已有"), runtime }), /新目录/);
	assert.ok(await exists(join(root, "已有")), "已有目录不碰");
	await assert.rejects(packageEnterprise({ payload, source, output: join(payload, "里面"), runtime }), /互不包含/);
	await assert.rejects(
		packageEnterprise({ payload, source: payload, output: join(root, "x"), runtime }),
		/企业目录|enterprise\.json/,
	);

	const markerPath = join(payload, "flower-desktop-build.json");
	const marker = JSON.parse(await readFile(markerPath, "utf8"));
	await writeFile(markerPath, JSON.stringify({ ...marker, channel: "qa" }));
	await assert.rejects(packageEnterprise({ payload, source, output, runtime }), /正式频道/);
	await writeFile(markerPath, JSON.stringify({ ...marker, pluginApiVersion: "0.9" }));
	await assert.rejects(packageEnterprise({ payload, source, output, runtime }), /trusted-demo：.*插件接口/);
	await writeFile(markerPath, JSON.stringify(marker));

	const policyPath = join(source, "enterprise.json");
	const policy = JSON.parse(await readFile(policyPath, "utf8"));
	await writeFile(join(source, "cover.png"), cover);
	// 旧载荷的程序不认识后来新增的策略字段，会在启动时退出：打包时就拦下，新载荷照常。
	for (const [extra, field, wanted] of [
		[{ usage: { currency: "CNY", rate: 7.3 } }, "usage", "1.4"],
		[{ web: { providers: ["baidu"] } }, "web", "1.4"],
		[{ builtins: { enabled: ["computer"] } }, "builtins.enabled", "1.8"],
		[{ components: { baseUrl: "https://files.example.com/office/" } }, "components", "1.11"],
		[
			{
				update: {
					...policy.update,
					betaManifestUrl: "https://updates.example.com/office/beta/flower-desktop-update.json",
				},
			},
			"update.betaManifestUrl",
			"1.11",
		],
		[{ installer: { cover: "cover.png", coverColor: "#8E1B24", publisher: "示例公司" } }, "installer", "1.10"],
	]) {
		await writeFile(policyPath, JSON.stringify({ ...policy, ...extra }));
		await assert.rejects(packageEnterprise({ payload, source, output, runtime }), {
			message: `策略字段 ${field} 要用插件接口 ${wanted} 起的开源载荷，这份载荷是 1.0`,
		});
		await writeFile(markerPath, JSON.stringify({ ...marker, pluginApiVersion: wanted }));
		await packageEnterprise({ payload, source, output: join(root, field), runtime });
		await writeFile(markerPath, JSON.stringify(marker));
	}
	// 老字段里后来加的一项：认识 usage 的载荷不一定认识 points。
	const usage = { currency: "CNY", rate: 7.3, points: { name: "积分", per: 100 } };
	await writeFile(policyPath, JSON.stringify({ ...policy, usage }));
	await writeFile(markerPath, JSON.stringify({ ...marker, pluginApiVersion: "1.11" }));
	await assert.rejects(
		packageEnterprise({ payload, source, output, runtime }),
		/策略字段 usage\.points 要用插件接口 1\.12/,
	);
	await writeFile(markerPath, JSON.stringify(marker));
	// 后来新增的内置功能也一样：旧载荷不认识它的 id。
	for (const [index, builtins] of [{ enabled: ["flower-office"] }, { disabled: ["flower-office"] }].entries()) {
		await writeFile(policyPath, JSON.stringify({ ...policy, builtins }));
		await writeFile(markerPath, JSON.stringify({ ...marker, pluginApiVersion: "1.10" }));
		await assert.rejects(
			packageEnterprise({ payload, source, output, runtime }),
			/builtins 里的 flower-office 要用插件接口 1\.11/,
		);
		await writeFile(markerPath, JSON.stringify({ ...marker, pluginApiVersion: "1.11" }));
		await packageEnterprise({ payload, source, output: join(root, `office-${index}`), runtime });
		await writeFile(markerPath, JSON.stringify(marker));
	}
	// 安装界面图片按固定文件名随载荷带给安装器；没写的包里没有这个文件，不是 PNG 的不打进包里。
	assert.deepEqual(await readFile(join(root, "installer", "resources", "installer-cover.png")), cover);
	assert.equal(await exists(join(root, "usage", "resources", "installer-cover.png")), false);
	await writeFile(join(source, "fake.png"), "图片".repeat(20));
	await writeFile(policyPath, JSON.stringify({ ...policy, installer: { cover: "fake.png", coverColor: "#8E1B24" } }));
	await assert.rejects(packageEnterprise({ payload, source, output, runtime }), /安装界面图片 fake\.png 不是 PNG/);
	await writeFile(policyPath, JSON.stringify({ ...policy, extensions: [] }));
	await assert.rejects(packageEnterprise({ payload, source, output, runtime }), /trusted-demo 没有写进策略/);
	await writeFile(policyPath, JSON.stringify({ ...policy, product: { ...policy.product, icon: "missing.ico" } }));
	await assert.rejects(packageEnterprise({ payload, source, output, runtime }), /没有图标 missing\.ico/);
	// 头像与启动时同一套检查：超过 64 KB 的不打进包里。
	await writeFile(join(source, "big.svg"), "x".repeat(64 * 1024 + 1));
	await writeFile(policyPath, JSON.stringify({ ...policy, product: { ...policy.product, avatar: "big.svg" } }));
	await assert.rejects(packageEnterprise({ payload, source, output, runtime }), /头像 big\.svg 超过 64 KB/);
	await writeFile(policyPath, JSON.stringify(policy));
	await writeFile(join(source, "extensions", "trusted-demo", "flower-plugin.json"), "{");
	await assert.rejects(packageEnterprise({ payload, source, output, runtime }), /扩展 trusted-demo：/);
	await cp(join(demo, "flower-plugin.json"), join(source, "extensions", "trusted-demo", "flower-plugin.json"));
	assert.equal(await exists(output), false, "校验没过时不建输出目录");

	await assert.rejects(
		packageEnterprise({
			payload,
			source,
			output,
			runtime: async () => {
				throw new Error("写运行文件失败");
			},
		}),
		/写运行文件失败/,
	);
	assert.equal(await exists(output), false, "中途失败删掉本次的输出");
	await packageEnterprise({ payload, source, output, runtime });
	assert.ok(await exists(join(output, "resources", "enterprise.json")));
});
