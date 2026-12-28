import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { signFeed } from "../scripts/skills-feed.mjs";
import { checkRelease, createSkillUpdates, feedName, readSource } from "../workbench/official-skills.mjs";

const plugin = "flower-office";
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const other = generateKeyPairSync("ed25519").privateKey;
const skill = (text) => `---\nname: office-pptx\ndescription: 做 PPT\n---\n${text}\n`;
/** 一版技能，正文写明版本，便于看出用的是哪一版。 */
const release = (version, minApp = "0.1.31", extra = {}) => ({
	version,
	minApp,
	needs: { python: "3.12.14" },
	files: { "office-pptx/SKILL.md": skill(`技能 ${version}`), "office-pptx/scripts/make.py": "print(1)\n" },
	...extra,
});
const sorted = (names) => [...names].sort();

/** 自带 1.0.0 的应用与一处可改的线上地址；app() 相当于启动一次应用。 */
async function fixture(t, bundledVersion = "1.0.0") {
	const root = await mkdtemp(join(tmpdir(), "flower-skills-"));
	t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
	const bundled = join(root, "自带");
	const directory = join(root, "资料", "skills");
	const bundle = async (version) => {
		await rm(bundled, { recursive: true, force: true });
		await mkdir(join(bundled, "office-pptx"), { recursive: true });
		const { files, ...info } = release(version);
		await writeFile(join(bundled, "release.json"), JSON.stringify(info));
		await writeFile(join(bundled, "office-pptx", "SKILL.md"), files["office-pptx/SKILL.md"]);
	};
	await bundle(bundledVersion);
	const online = { files: {}, requests: [], logs: [], track: "stable", enabled: true };
	/** 放一份线上文件。 */
	online.put = (serial, versions, { track = "stable", at = track, key = privateKey } = {}) => {
		online.files[feedName(plugin, at)] = signFeed({ plugin, track, serial, versions }, key);
	};
	const app = (options = {}) =>
		createSkillUpdates({
			plugin,
			bundled,
			directory,
			appVersion: "0.1.31",
			components: { python: "3.12.14", "office-view": "0.2.5" },
			publicKey,
			source: { id: "stable", url: new URL("https://example.com/files/") },
			fetcher: async (url, { signal }) => {
				online.requests.push(url.pathname);
				await online.gate?.(signal);
				if (online.offline) throw new TypeError("fetch failed");
				const text = online.files[url.pathname.split("/").at(-1)];
				return text === undefined ? new Response("", { status: 404 }) : new Response(text);
			},
			track: () => online.track,
			enabled: () => online.enabled,
			changed: () => {},
			log: ({ message }) => online.logs.push(message),
			...options,
		});
	const body = async ({ path }) => (await readFile(join(path, "office-pptx", "SKILL.md"), "utf8")).split("\n").at(-2);
	return { root, directory, online, app, bundle, body };
}

test("随包的技能合规：版本与最低应用版本写在 release.json，只收说得清的文件", () => {
	const source = readSource(fileURLToPath(new URL("../workbench/official-skills/flower-office/", import.meta.url)));
	assert.match(source.version, /^\d+\.\d+\.\d+$/);
	assert.ok(source.files["office-pptx/SKILL.md"]);
	// 随包的验签公钥：换成别的就收不到之后的更新，误放私钥等于公开它。
	const pem = readFileSync(new URL("../workbench/official-skills/signing-key.pem", import.meta.url), "utf8");
	assert.match(pem, /^-----BEGIN PUBLIC KEY-----\n[\w+/=]+\n-----END PUBLIC KEY-----\n$/);
	assert.equal(createPublicKey(pem).asymmetricKeyType, "ed25519");
	const files = (value) => release("1.1.0", "0.1.31", { files: value });
	const ok = { "a/SKILL.md": skill("好") };
	assert.ok(checkRelease(files(ok)));
	for (const [bad, reason] of [
		[{}, /1～64 个文件/],
		[{ "SKILL.md": skill("好") }, /路径无效/],
		[{ ...ok, "a/../b.md": "x" }, /路径无效/],
		[{ ...ok, "a/.env": "x" }, /路径无效/],
		[{ ...ok, "a/C:x": "x" }, /路径无效/],
		[{ ...ok, "a/x.": "x" }, /路径无效/],
		[{ ...ok, "a/skill.md": "x" }, /重名/],
		[{ ...ok, "a/x.py": 1 }, /文字文件/],
		[{ ...ok, "a/x.py": "\0" }, /文字文件/],
		[{ ...ok, "a/x.py": "字".repeat(100_000) }, /文字文件/],
		[{ ...ok, "b/x.md": "x" }, /缺少 SKILL\.md/],
		[{ "a/SKILL.md": "没有头部" }, /YAML/],
	])
		assert.throws(() => checkRelease(files(bad)), reason, JSON.stringify(Object.keys(bad)));
	assert.throws(() => checkRelease(release("一点一")), /版本/);
});

test("取自己能用的最新一版：应用版本、组件版本不够的跳过；自带的更新就用自带的；文件连同脚本落成真实文件夹", async (t) => {
	const { directory, online, app, bundle, body } = await fixture(t);
	online.put(1, [
		release("1.3.0", "0.1.31", { needs: { python: "3.13.0" } }),
		release("1.2.0", "0.1.33"),
		release("1.1.0", "0.1.31"),
	]);
	const old = app();
	assert.equal(await body(old.resolve()), "技能 1.0.0", "没检查过先用自带的");
	assert.deepEqual(await old.check(), { version: "1.1.0", online: true });
	const chosen = old.resolve();
	assert.equal(chosen.path, join(directory, "flower-office-1.1.0"));
	assert.equal(await body(chosen), "技能 1.1.0");
	assert.equal(await readFile(join(chosen.path, "office-pptx", "scripts", "make.py"), "utf8"), "print(1)\n");
	// 应用更新后不用再联网，手上的清单里就有它能用的新版。
	online.offline = true;
	assert.equal(app({ appVersion: "0.1.33" }).state().version, "1.2.0");
	// 企业包的构建号不影响比较。
	assert.equal(app({ appVersion: "0.1.33-2" }).state().version, "1.2.0");
	assert.equal(app({ appVersion: "0.1.33", components: { python: "3.13.0" } }).state().version, "1.3.0");
	await bundle("1.4.0");
	assert.equal(app({ appVersion: "0.1.33" }).state().version, "1.4.0");
});

test("作废：退回上一个能用的，之前用着它的对话也换；两个渠道任一处作废都算；自带的作废时退回线上旧版，都没有才用自带的", async (t) => {
	const { online, app, bundle, body } = await fixture(t);
	online.put(1, [release("1.2.0"), release("1.1.0")]);
	const updates = app();
	await updates.check();
	assert.equal(updates.resolve("1.1.0").version, "1.1.0", "进行中的对话不换");
	assert.equal(updates.resolve("0.9.0").version, "1.2.0", "原来那版已经没有了就用最新的");
	online.put(2, [{ version: "1.2.0", revoked: true }, release("1.1.0")]);
	await updates.check();
	assert.equal(updates.state().version, "1.1.0");
	assert.equal(await body(updates.resolve("1.2.0")), "技能 1.1.0");
	// 测试渠道的下载源还没同步撤回：换过去也不能把它带回来。
	online.track = "beta";
	assert.equal(updates.state().version, "1.0.0");
	assert.equal(updates.resolve("1.1.0").version, "1.1.0", "刚换渠道、那边还没取到时，已有的对话不换");
	online.put(5, [release("1.2.0"), release("1.1.0")], { track: "beta" });
	await updates.check();
	assert.equal(updates.state().version, "1.1.0");

	online.track = "stable";
	await bundle("1.2.0");
	assert.equal(app().state().version, "1.1.0", "自带的那版作废了");
	online.put(3, [
		{ version: "1.2.0", revoked: true },
		{ version: "1.1.0", revoked: true },
	]);
	const last = app();
	await last.check();
	assert.equal(await body(last.resolve()), "技能 1.2.0", "一个能用的都没有时用自带的");
});

test("断网、清单损坏、签名不对、旧清单重放、测试版清单放到稳定地址：都保留手上的并写明原因", async (t) => {
	const { directory, online, app } = await fixture(t);
	const updates = app();
	assert.deepEqual(await updates.check(), { version: "1.0.0", online: true }, "还没发布过不算失败");
	online.put(4, [release("1.1.0")]);
	await updates.check();
	const good = online.files[feedName(plugin, "stable")];
	const newer = [release("1.5.0"), release("1.1.0")];
	for (const [change, reason] of [
		[() => (online.offline = true), /连不上下载地址/],
		[() => (online.files[feedName(plugin, "stable")] = good.slice(0, -40)), /损坏或签名不对/],
		[() => (online.files[feedName(plugin, "stable")] = "x".repeat(3 * 1024 * 1024)), /无法读取/],
		[() => (online.files[feedName(plugin, "stable")] = good.replace("1.1.0", "1.9.0")), /损坏或签名不对/],
		[() => online.put(9, newer, { key: other }), /损坏或签名不对/],
		[() => online.put(9, newer, { track: "beta", at: "stable" }), /不是给这个插件或渠道的/],
		[() => online.put(3, newer), /旧清单/],
		[() => online.put(4, newer), /旧清单/],
	]) {
		online.offline = false;
		change();
		const { version, error } = await updates.check();
		assert.equal(version, "1.1.0");
		assert.match(error, reason);
		assert.match(online.logs.at(-1), /^flower-office：/);
	}
	online.files[feedName(plugin, "stable")] = good;
	assert.deepEqual(await updates.check(), { version: "1.1.0", online: true }, "恢复后不再显示原因");
	// 本机存的被改过：重开时验签不过，退回自带的，下次检查再取。
	const saved = join(directory, feedName(plugin, "stable"));
	await writeFile(saved, (await readFile(saved, "utf8")).replace("技能 1.1.0", "技能 被改"));
	const reopened = app();
	assert.equal(reopened.state().version, "1.0.0");
	assert.equal((await reopened.check()).version, "1.1.0");
	// 以后加了新写法的版本读不懂，只跳过它。
	online.put(10, [{ version: "2.0.0", minApp: "0.1.31", parts: [] }, null, release("1.1.0")]);
	assert.deepEqual(await reopened.check(), { version: "1.1.0", online: true });
});

test("写到本机的文件被改过、删掉或多出东西：用之前改对；写不了时退到下一个能用的", async (t) => {
	const { directory, online, app, body } = await fixture(t);
	online.put(1, [release("1.1.0")]);
	const updates = app();
	await updates.check();
	const { path } = updates.resolve();
	await writeFile(join(path, "office-pptx", "SKILL.md"), "被改过");
	await rm(join(path, "office-pptx", "scripts", "make.py"));
	await writeFile(join(path, "office-pptx", "多出来.md"), "x");
	assert.equal(await body(updates.resolve()), "技能 1.1.0");
	assert.deepEqual(sorted(await readdir(join(path, "office-pptx"))), ["SKILL.md", "scripts"]);
	assert.deepEqual(online.logs, ["flower-office：1.1.0 在本机的文件缺了或被改过，已按签名过的内容改回。"]);

	// 资料目录写不进去（这里用同名文件占住）：直接读应用里的。
	const blocked = join(directory, "占住");
	await writeFile(blocked, "x");
	const stuck = app({ directory: blocked });
	assert.equal((await stuck.check()).version, "1.0.0");
	assert.equal(await body(stuck.resolve()), "技能 1.0.0");
	assert.match(online.logs.join("\n"), /写不到本机/);

	// 用不着的旧版本下次启动时清掉，进行中的不动。
	await mkdir(join(directory, "flower-office-0.8.0"));
	updates.resolve();
	assert.ok((await readdir(directory)).includes("flower-office-0.8.0"));
	app();
	assert.deepEqual(sorted(await readdir(directory)), ["flower-office-1.1.0", "flower-office-skills.json", "占住"]);
});

test("停用、没有公钥时不联网；换渠道、停用时放弃进行中的检查；同时只检查一次；超时会停", async (t) => {
	const { online, app } = await fixture(t);
	online.put(1, [release("1.1.0")]);
	online.put(1, [release("1.2.0"), release("1.1.0")], { track: "beta" });
	online.enabled = false;
	const updates = app();
	await updates.check();
	assert.deepEqual(await app({ publicKey: undefined }).check(), { version: "1.0.0", online: false });
	assert.deepEqual(online.requests, []);

	online.enabled = true;
	const held = [];
	online.gate = (signal) =>
		new Promise((resolve, reject) => {
			held.push(resolve);
			signal.addEventListener("abort", () => reject(signal.reason));
		});
	const first = updates.check();
	assert.equal(updates.check() instanceof Promise, true);
	assert.equal(updates.state().checking, true);
	await new Promise(setImmediate);
	assert.equal(online.requests.length, 1);
	online.track = "beta";
	const second = updates.check();
	assert.equal((await first).version, "1.0.0", "旧渠道的结果作废");
	await new Promise(setImmediate);
	held.at(-1)();
	assert.equal((await second).version, "1.2.0");
	online.enabled = false;
	await updates.check();

	online.enabled = true;
	const slow = app({ timeout: 30 });
	// 时限用的定时器不会让进程一直开着，测试自己撑住。
	const alive = setInterval(() => {}, 10);
	t.after(() => clearInterval(alive));
	assert.match((await slow.check()).error, /连不上下载地址/);
});
