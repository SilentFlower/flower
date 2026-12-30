import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import yauzl from "yauzl";
import { packageEnterpriseMac } from "../scripts/package-enterprise-mac.mjs";
import { pluginApiVersion } from "../workbench/plugin-manifest.mjs";
import { fakeMacApp } from "./mac-fixtures.mjs";

const demo = fileURLToPath(new URL("../plugin-kit/examples/trusted-demo/", import.meta.url));
// 模拟应用里有符号链接，Windows 上建不了；Mac 企业打包只在 Linux 与 macOS 上跑。
const skip = process.platform === "win32" && "Mac 企业打包只在 Linux 与 macOS 上运行";

/**
 * 读出 zip 的全部条目：类型与权限位来自外部属性高 16 位，内容只读小于 64 KB 的。
 * @param {string} path zip @returns {Promise<Map<string, {mode: number, content?: Buffer}>>} 条目
 */
function readZip(path) {
	return new Promise((done, fail) => {
		yauzl.open(path, { lazyEntries: true, strictFileNames: true }, (error, zip) => {
			if (error) return fail(error);
			const entries = new Map();
			zip.on("error", fail);
			zip.on("end", () => done(entries));
			zip.on("entry", (entry) => {
				const mode = entry.externalFileAttributes >>> 16;
				if (entry.fileName.endsWith("/") || entry.uncompressedSize > 65536) {
					entries.set(entry.fileName, { mode });
					return zip.readEntry();
				}
				// 按文件路径打开的 zip，条目流要用事件读（for await 读不完）。
				zip.openReadStream(entry, (problem, stream) => {
					if (problem) return fail(problem);
					const chunks = [];
					stream.on("data", (chunk) => chunks.push(chunk));
					stream.on("error", fail);
					stream.on("end", () => {
						entries.set(entry.fileName, { mode, content: Buffer.concat(chunks) });
						zip.readEntry();
					});
				});
			});
			zip.readEntry();
		});
	});
}

/**
 * 假的 DMG、企业目录与可替换的解包、签名工具：解包放一个模拟的开源应用，签名记下被签的应用并写出签名目录。
 * @param {import("node:test").TestContext} t 测试 @param {object} [app] 模拟应用的选项 @returns {Promise<object>} 路径与记录
 */
async function fixture(t, app = {}) {
	const root = await mkdtemp(join(tmpdir(), "flower-mac-pack-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const dmg = join(root, "Flower-Desktop-0.1.22-darwin-arm64-manual.dmg");
	await writeFile(dmg, "dmg");
	const source = join(root, "企业");
	await cp(demo, join(source, "extensions", "trusted-demo"), { recursive: true });
	await writeFile(join(source, "product.icns"), "企业 Mac 图标");
	await writeFile(join(source, "avatar.svg"), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>');
	const policy = {
		product: {
			name: "示例智能办公",
			appId: "example.office",
			userDataName: "Example Office",
			macIcon: "product.icns",
			avatar: "avatar.svg",
		},
		extensions: [{ id: "trusted-demo", required: true }],
		update: { manifestUrl: "https://updates.example.com/office/flower-desktop-update.json" },
	};
	await writeFile(join(source, "enterprise.json"), JSON.stringify(policy, null, "\t"));
	const signed = [];
	const tools = {
		extract: async (from, into) => {
			assert.equal(from, dmg);
			await mkdir(into);
			await fakeMacApp(into, app);
		},
		sign: async (path) => {
			signed.push(path);
			await mkdir(join(path, "Contents", "_CodeSignature"));
			await writeFile(join(path, "Contents", "_CodeSignature", "CodeResources"), "已签名");
		},
	};
	return { root, dmg, source, policy, tools, signed, output: join(root, "企业 Mac 包") };
}

test("Mac 企业打包：换外层名、显示名与应用标识，保留内部名字，放进企业内容与标记，重签后出 zip 与清单", {
	skip,
}, async (t) => {
	const { dmg, source, policy, tools, signed, output } = await fixture(t);
	const result = await packageEnterpriseMac({
		dmg,
		arch: "arm64",
		version: "0.1.22",
		source,
		output,
		notes: "更新说明",
		tools,
	});
	assert.equal(result.version, "0.1.22");
	assert.equal(signed.length, 1);
	assert.match(signed[0], /示例智能办公\.app$/);

	const manifest = JSON.parse(await readFile(join(output, "flower-desktop-update-darwin-arm64.json"), "utf8"));
	const zip = join(output, "Flower-Desktop-0.1.22-darwin-arm64.zip");
	assert.deepEqual(manifest, {
		product: "Flower Desktop",
		platform: "darwin-arm64",
		version: "0.1.22",
		download: "Flower-Desktop-0.1.22-darwin-arm64.zip",
		size: (await lstat(zip)).size,
		sha256: createHash("sha256")
			.update(await readFile(zip))
			.digest("hex"),
		notes: "更新说明",
		channel: "enterprise",
		enterprise: "example.office",
	});

	const entries = await readZip(zip);
	const top = "示例智能办公.app";
	const text = (path) => entries.get(`${top}/${path}`).content.toString("utf8");
	assert(
		[...entries.keys()].every((name) => name.startsWith(`${top}/`)),
		"zip 的顶层只有企业应用",
	);
	const info = text("Contents/Info.plist");
	assert.match(info, /<key>CFBundleIdentifier<\/key>\s*<string>example\.office<\/string>/);
	assert.match(info, /<key>CFBundleDisplayName<\/key>\s*<string>示例智能办公<\/string>/);
	// Electron 按 CFBundleName 找辅助程序：内部名字与可执行文件名不能变。
	assert.match(info, /<key>CFBundleName<\/key>\s*<string>Flower Desktop<\/string>/);
	assert.match(info, /<key>CFBundleExecutable<\/key>\s*<string>Flower Desktop<\/string>/);
	for (const suffix of ["", " (GPU)", " (Renderer)", " (Plugin)"]) {
		const helper = `Flower Desktop Helper${suffix}`;
		assert.match(
			text(`Contents/Frameworks/${helper}.app/Contents/Info.plist`),
			/<key>CFBundleIdentifier<\/key>\s*<string>example\.office\.helper<\/string>/,
		);
		assert.equal(entries.get(`${top}/Contents/Frameworks/${helper}.app/Contents/MacOS/${helper}`).mode & 0o111, 0o111);
	}
	for (const locale of ["en.lproj", "zh_CN.lproj"]) {
		const strings = entries.get(`${top}/Contents/Resources/${locale}/InfoPlist.strings`).content;
		assert.deepEqual([...strings.subarray(0, 2)], [0xff, 0xfe], "UTF-16 带 BOM");
		assert.match(
			strings.toString("utf16le"),
			/"CFBundleName" = "示例智能办公";\n"CFBundleDisplayName" = "示例智能办公";/,
		);
	}
	assert.deepEqual(JSON.parse(text("Contents/Resources/enterprise.json")), policy);
	assert.ok(entries.has(`${top}/Contents/Resources/extensions/trusted-demo/flower-plugin.json`));
	assert.match(text("Contents/Resources/avatar.svg"), /^<svg /);
	assert.equal(text("Contents/Resources/electron.icns"), "企业 Mac 图标");
	assert.equal(text("Contents/_CodeSignature/CodeResources"), "已签名", "改完包内文件才签名");
	assert.deepEqual(JSON.parse(text("Contents/Resources/flower-desktop-build.json")), {
		product: "Flower Desktop",
		platform: "darwin-arm64",
		version: "0.1.22",
		base: "0.1.22",
		channel: "enterprise",
		pluginApiVersion,
		enterprise: { name: "示例智能办公", appId: "example.office" },
	});
	// 框架的版本链接原样保留（解压后 Electron 才找得到框架），可执行权限也在。
	const link = entries.get(`${top}/Contents/Frameworks/Electron Framework.framework/Versions/Current`);
	assert.equal(link.mode & 0o170000, 0o120000);
	assert.equal(link.content.toString(), "A");
	assert.equal(
		entries.get(`${top}/Contents/Frameworks/Electron Framework.framework/Electron Framework`).content.toString(),
		"Versions/Current/Electron Framework",
	);
	assert.equal(entries.get(`${top}/Contents/MacOS/Flower Desktop`).mode & 0o111, 0o111);
	assert.equal(
		entries.get(`${top}/Contents/Resources/app.asar.unpacked/node_modules/node-pty/spawn-helper`).mode & 0o111,
		0o111,
	);
	assert.equal(entries.get(`${top}/Contents/Resources/app.asar`).mode & 0o111, 0);
});

test("Mac 企业打包：改过产品名时登记旧名，改名前装的在访达里也显示新名；文件名与本地化的名字都是新名", {
	skip,
}, async (t) => {
	const { dmg, source, policy, tools, output } = await fixture(t);
	const renamed = { ...policy, product: { ...policy.product, formerNames: ["示例工作台", "更早的名字"] } };
	await writeFile(join(source, "enterprise.json"), JSON.stringify(renamed));
	await packageEnterpriseMac({ dmg, arch: "arm64", version: "0.1.22", source, output, notes: "", tools });
	const entries = await readZip(join(output, "Flower-Desktop-0.1.22-darwin-arm64.zip"));
	const text = (path, encoding) => entries.get(`示例智能办公.app/Contents/${path}`).content.toString(encoding);
	assert.match(text("Info.plist", "utf8"), /<key>CFBundleDisplayName<\/key>\s*<string>示例工作台<\/string>/);
	assert.match(text("Resources/zh_CN.lproj/InfoPlist.strings", "utf16le"), /"CFBundleDisplayName" = "示例智能办公";/);
});

test("Mac 企业打包：企业自己的版本进标记、清单与文件名，访达里只写到第三段；另写明所用的开源版本", {
	skip,
}, async (t) => {
	const { dmg, source, tools, output } = await fixture(t, { arch: "x64", version: "0.2.0-2" });
	const options = { dmg, arch: "x64", version: "0.2.0-2", release: "1.0.0-beta.3", source, output, tools };
	const result = await packageEnterpriseMac(options);
	assert.equal(result.version, "1.0.0-3");
	const manifest = JSON.parse(await readFile(join(output, "flower-desktop-update-darwin-x64.json"), "utf8"));
	assert.equal(manifest.version, "1.0.0-3");
	assert.equal(manifest.download, "Flower-Desktop-1.0.0-3-darwin-x64.zip");
	const entries = await readZip(join(output, manifest.download));
	const contents = (path) => entries.get(`示例智能办公.app/Contents/${path}`).content.toString("utf8");
	const { version, base } = JSON.parse(contents("Resources/flower-desktop-build.json"));
	assert.deepEqual([version, base], ["1.0.0-3", "0.2.0-2"]);
	assert.match(contents("Info.plist"), /<key>CFBundleShortVersionString<\/key>\s*<string>1\.0\.0<\/string>/);
});

test("Mac 企业打包：版本、架构或应用标识对不上的 DMG 拒绝，不留输出目录", { skip }, async (t) => {
	for (const [app, arch, pattern] of [
		[{ version: "0.1.21" }, "arm64", /版本与 --version 不一致/],
		[{}, "x64", /不是 x64/],
		[{ id: "com.example.other" }, "arm64", /不是开源版 Mac 包/],
	]) {
		const { dmg, source, tools, output, signed } = await fixture(t, app);
		await assert.rejects(packageEnterpriseMac({ dmg, arch, version: "0.1.22", source, output, tools }), pattern);
		assert.equal(signed.length, 0);
		await assert.rejects(lstat(output), { code: "ENOENT" });
	}
});
