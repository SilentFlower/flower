import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { adoptKeychain, createLocalSecrets } from "../workbench/local-secrets.mjs";
import { loadModelLibrary } from "../workbench/model-library.mjs";
import { createWebSearch } from "../workbench/web-search.mjs";
import { launchDesktop } from "./desktop-harness.mjs";

/**
 * 与 Mac 上的 safeStorage 一样：密文是 v10 + AES-128-CBC；第一次问能不能用时弹系统框，用户允许后不再弹，拒绝的话每次都弹。
 * asked 是弹了几次，denied 为真时像用户拒绝了。
 */
function createKeychain() {
	const key = randomBytes(16);
	const iv = Buffer.alloc(16, " ");
	const keychain = {
		denied: false,
		granted: false,
		asked: 0,
		isEncryptionAvailable() {
			if (keychain.granted) return true;
			keychain.asked++;
			keychain.granted = !keychain.denied;
			return keychain.granted;
		},
		encryptString(text) {
			const cipher = createCipheriv("aes-128-cbc", key, iv);
			return Buffer.concat([Buffer.from("v10"), cipher.update(text, "utf8"), cipher.final()]);
		},
		decryptString(data) {
			if (!keychain.isEncryptionAvailable()) throw new Error("Decryption is not available.");
			const decipher = createDecipheriv("aes-128-cbc", key, iv);
			return Buffer.concat([decipher.update(data.subarray(3)), decipher.final()]).toString("utf8");
		},
	};
	return keychain;
}

async function folder(t) {
	const root = await mkdtemp(join(tmpdir(), "flower-secrets-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	return root;
}

/** 照各处的真实文件格式放好旧密文。@returns {Promise<{read: (path: string) => Promise<object>, paths: string[]}>} 文件 */
async function seed(directory, keychain) {
	const seal = (text) => keychain.encryptString(text).toString("base64");
	const files = {
		"model.json": {
			version: 2,
			activeId: "a",
			services: [
				{ id: "a", name: "djEw 开头的名字", baseUrl: "https://a.example.com/v1", encryptedKey: seal("sk-old") },
				{ id: "b", baseUrl: "https://b.example.com/v1", encryptedKey: null },
			],
		},
		"mcp-servers.json": {
			schemaVersion: 1,
			servers: [{ id: randomUUID(), name: "docs", secret: seal('{"env":{"T":"令牌"}}') }],
		},
		"extensions/biz/secrets.json": { grant: seal("登录凭据") },
		"plugin-data/p/settings.json": { values: { 地址: "https://example.com" }, secrets: { 密钥: seal("插件密钥") } },
	};
	for (const [path, content] of Object.entries(files)) {
		await mkdir(join(directory, path, ".."), { recursive: true });
		await writeFile(join(directory, path), JSON.stringify(content));
	}
	return {
		paths: Object.keys(files),
		read: async (path) => JSON.parse(await readFile(join(directory, path), "utf8")),
	};
}

test("本机密钥：重开后还能解开，每次密文不同，被改过或不是它加密的解不开", async (t) => {
	const directory = join(await folder(t), "local-workbench");
	const secrets = createLocalSecrets(directory);
	assert.equal(secrets.isEncryptionAvailable(), true);
	const [first, second] = [secrets.encryptString("登录凭据 🔑"), secrets.encryptString("登录凭据 🔑")];
	assert.notDeepEqual(first, second);
	assert.doesNotMatch(first.toString("latin1"), /登录/);
	assert.equal(createLocalSecrets(directory).decryptString(first), "登录凭据 🔑");
	assert.equal(createLocalSecrets(directory).decryptString(secrets.encryptString("")), "");
	const changed = Buffer.from(first);
	changed[changed.length - 1] ^= 1;
	assert.throws(() => secrets.decryptString(changed));
	assert.throws(() => secrets.decryptString(first.subarray(0, 20)), /不是用本机密钥/);
	assert.throws(() => secrets.decryptString(createKeychain().encryptString("旧")), /不是用本机密钥/);
	if (process.platform !== "win32") assert.equal((await stat(join(directory, "secrets.key"))).mode & 0o777, 0o600);
});

test("本机密钥：写到一半的密钥文件重新生成；读不了时算不能加密，不覆盖它", async (t) => {
	const directory = await folder(t);
	await writeFile(join(directory, "secrets.key"), "半截");
	const secrets = createLocalSecrets(directory);
	assert.equal(secrets.decryptString(secrets.encryptString("甲")), "甲");
	const blocked = await folder(t);
	await mkdir(join(blocked, "secrets.key"));
	assert.equal(createLocalSecrets(blocked).isEncryptionAvailable(), false);
	assert.throws(() => createLocalSecrets(blocked).encryptString("甲"));
	assert.ok((await stat(join(blocked, "secrets.key"))).isDirectory());
});

test("从钥匙串搬过来：各文件的旧密文都换好，其余内容不变，以后不再碰钥匙串", async (t) => {
	const directory = await folder(t);
	const keychain = createKeychain();
	const { read } = await seed(directory, keychain);
	const storage = createLocalSecrets(directory);
	const logs = [];
	let confirms = 0;
	const adopt = () =>
		adoptKeychain({
			directory,
			storage,
			keychain,
			confirm: async () => Boolean(++confirms),
			log: (entry) => logs.push(entry),
		});
	await adopt();
	const open = (sealed) => storage.decryptString(Buffer.from(sealed, "base64"));
	const model = await read("model.json");
	assert.equal(open(model.services[0].encryptedKey), "sk-old");
	assert.equal(model.services[0].name, "djEw 开头的名字");
	assert.equal(model.services[1].encryptedKey, null);
	assert.equal((await loadModelLibrary(join(directory, "model.json"), storage)).services[0].apiKey, "sk-old");
	assert.deepEqual(JSON.parse(open((await read("mcp-servers.json")).servers[0].secret)), { env: { T: "令牌" } });
	assert.equal(open((await read("extensions/biz/secrets.json")).grant), "登录凭据");
	const plugin = await read("plugin-data/p/settings.json");
	assert.deepEqual([plugin.values, open(plugin.secrets.密钥)], [{ 地址: "https://example.com" }, "插件密钥"]);
	assert.deepEqual(logs, [{ category: "keychain-adopted", moved: 4, failed: 0 }]);
	const { asked } = keychain;
	await adopt();
	assert.deepEqual([keychain.asked, confirms], [asked, 1], "搬完以后不再问");
});

test("用户跳过或拒绝：文件一个字不改，拒绝时只弹一次；留着的下次再问", async (t) => {
	const directory = await folder(t);
	const keychain = createKeychain();
	const { paths } = await seed(directory, keychain);
	const texts = () => Promise.all(paths.map((path) => readFile(join(directory, path), "utf8")));
	const before = await texts();
	const storage = createLocalSecrets(directory);
	const adopt = (answer) => adoptKeychain({ directory, storage, keychain, confirm: async () => answer, log() {} });
	await adopt(false);
	assert.equal(keychain.asked, 0);
	keychain.denied = true;
	await adopt(true);
	assert.equal(keychain.asked, 1, "拒绝以后不再一个一个地弹");
	assert.deepEqual(await texts(), before);
	keychain.denied = false;
	await adopt(true);
	assert.notDeepEqual(await texts(), before);
});

test("钥匙串里有一条解不开：只跳过它，其余照搬；以后不再为它问", async (t) => {
	const directory = await folder(t);
	const keychain = createKeychain();
	const { read } = await seed(directory, keychain);
	// 排在最前的模型 Key 是别的钥匙串加密的。
	const path = join(directory, "model.json");
	const model = await read("model.json");
	const foreign = createKeychain().encryptString("sk-other");
	model.services[0].encryptedKey = foreign.toString("base64");
	await writeFile(path, JSON.stringify(model));
	// 用错的密钥去解，偶尔也会碰巧不报错：这里固定成解不开。
	const { decryptString } = keychain;
	keychain.decryptString = (data) => {
		if (data.equals(foreign)) throw new Error("Error while decrypting the ciphertext.");
		return decryptString(data);
	};
	const storage = createLocalSecrets(directory);
	const logs = [];
	let confirms = 0;
	const confirm = async () => Boolean(++confirms);
	const adopt = () => adoptKeychain({ directory, storage, keychain, confirm, log: (entry) => logs.push(entry) });
	await adopt();
	assert.deepEqual(logs, [{ category: "keychain-adopted", moved: 3, failed: 1 }]);
	const { grant } = await read("extensions/biz/secrets.json");
	assert.equal(storage.decryptString(Buffer.from(grant, "base64")), "登录凭据");
	assert.equal((await loadModelLibrary(path, storage)).services[0].keyUnavailable, true, "照旧提示重新填写");
	await adopt();
	assert.equal(confirms, 1);
});

test("本机密钥用不了时整个停下：旧密文留着，不当成解不开的", async (t) => {
	const directory = await folder(t);
	const keychain = createKeychain();
	const { paths } = await seed(directory, keychain);
	const texts = () => Promise.all(paths.map((path) => readFile(join(directory, path), "utf8")));
	const before = await texts();
	await mkdir(join(directory, "secrets.key"));
	const storage = createLocalSecrets(directory);
	await assert.rejects(adoptKeychain({ directory, storage, keychain, confirm: async () => true, log() {} }));
	assert.deepEqual(await texts(), before);
});

test("没有旧密文时不打扰用户、不碰钥匙串", async (t) => {
	const directory = await folder(t);
	const keychain = createKeychain();
	const storage = createLocalSecrets(directory);
	await writeFile(
		join(directory, "web-search.json"),
		JSON.stringify({ keys: { tavily: storage.encryptString("新").toString("base64") } }),
	);
	await writeFile(join(directory, "model.json"), "坏文件");
	const confirm = () => assert.fail("不该问");
	await adoptKeychain({ directory, storage, keychain, confirm, log() {} });
	assert.equal(keychain.asked, 0);
});

test("Mac 上启动：先说明再搬，搬完联网 Key 照常能用；重开不再问", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-secrets-app-"));
	const keychain = createKeychain();
	const directory = join(root, "profile", "local-workbench");
	const path = join(directory, "web-search.json");
	const fetched = async () => new Response(JSON.stringify({ results: [] }));
	await createWebSearch({ path, safeStorage: keychain, fetch: fetched }).save({ provider: "tavily", key: "tvly-旧的" });
	// 换成新版本：系统当它是另一个程序，要重新问。
	Object.assign(keychain, { granted: false, asked: 0 });
	const mac = { access: false, screen: "denied", asked: [] };
	const desktop = await launchDesktop(root, { mac, safeStorage: keychain, computer: async () => [] });
	t.after(async () => {
		await desktop.close();
		// 关闭后还可能有一次收尾写盘，与其他桌面测试一样重试几次。
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	});
	const asked = () => desktop.prompts.filter(({ message }) => /要一次密码/.test(message)).length;
	assert.equal(asked(), 1);
	const stored = JSON.parse(await readFile(path, "utf8")).keys.tavily;
	assert.equal(createLocalSecrets(directory).decryptString(Buffer.from(stored, "base64")), "tvly-旧的");
	await desktop.restart();
	assert.equal(asked(), 1);
	assert.equal(keychain.asked, 1);
});
