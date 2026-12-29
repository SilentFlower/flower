// Mac 上各种密钥（登录凭据、模型 Key、MCP 令牌、推送地址）的存法：用资料目录里一个只有本人能读的密钥文件加密。
// 不用系统钥匙串：它按程序的签名认人，没有开发者证书的包每次更新都被当成新程序，要重新输入开机密码，取消就得重新登录。
// 代价是整个资料目录被拷走时解得开。有了开发者证书可以换回 safeStorage。

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { readJson, writeJson } from "./storage.mjs";

const algorithm = "aes-256-gcm";
const [keyBytes, nonceBytes, tagBytes] = [32, 12, 16];
// 密文开头的标记，与钥匙串加密的（Chromium 写的 v10）区分开。
const mark = Buffer.from("f10");
const keychainMark = "v10";
// 钥匙串加密的密文写成文本时的开头，与解不开的那些改成的开头（x10）。
const [sealedHead, deadHead] = ["djEw", "eDEw"];

/**
 * 本机密钥文件加解密，接口与 Electron safeStorage 相同，可以直接替换。
 * @param {string} directory 本机资料目录
 * @returns {{isEncryptionAvailable: () => boolean, encryptString: (text: string) => Buffer, decryptString: (data: Buffer) => string}} 加解密
 */
export function createLocalSecrets(directory) {
	const path = join(directory, "secrets.key");
	let key;

	function load() {
		if (key) return key;
		let stored;
		try {
			stored = readFileSync(path);
		} catch (error) {
			// 只有确实没有时才新建：读不了就新建会让以前存的全部解不开。
			if (error.code !== "ENOENT") throw error;
		}
		if (stored?.length !== keyBytes) {
			// 还没有，或上次写到一半（那时还没用它加密过东西）。
			stored = randomBytes(keyBytes);
			mkdirSync(directory, { recursive: true, mode: 0o700 });
			writeFileSync(path, stored, { mode: 0o600, flush: true });
		}
		key = stored;
		return key;
	}

	return Object.freeze({
		isEncryptionAvailable() {
			try {
				return Boolean(load());
			} catch {
				return false;
			}
		},
		encryptString(text) {
			const nonce = randomBytes(nonceBytes);
			const cipher = createCipheriv(algorithm, load(), nonce);
			const body = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
			return Buffer.concat([mark, nonce, cipher.getAuthTag(), body]);
		},
		decryptString(data) {
			const start = mark.length + nonceBytes;
			if (!data.subarray(0, mark.length).equals(mark) || data.length < start + tagBytes)
				throw new Error("不是用本机密钥加密的内容。");
			const decipher = createDecipheriv(algorithm, load(), data.subarray(mark.length, start));
			decipher.setAuthTag(data.subarray(start, start + tagBytes));
			return Buffer.concat([decipher.update(data.subarray(start + tagBytes)), decipher.final()]).toString("utf8");
		},
	});
}

/** 是不是钥匙串加密的密文：标记之后是整块的 AES-CBC。@param {unknown} value 值 @returns {boolean} 是否 */
function fromKeychain(value) {
	if (typeof value !== "string" || !value.startsWith(sealedHead) || !/^[A-Za-z0-9+/]+=*$/.test(value)) return false;
	const data = Buffer.from(value, "base64");
	return (
		data.toString("latin1", 0, keychainMark.length) === keychainMark && (data.length - keychainMark.length) % 16 === 0
	);
}

/** 逐个替换一份 JSON 里钥匙串加密的密文。@param {unknown} value 内容 @param {(text: string) => string} swap 替换 @returns {unknown} 新内容 */
function replaced(value, swap) {
	if (fromKeychain(value)) return swap(value);
	if (Array.isArray(value)) return value.map((item) => replaced(item, swap));
	if (value && typeof value === "object")
		return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, replaced(item, swap)]));
	return value;
}

/**
 * 把以前用钥匙串加密的密钥搬到本机密钥文件。没有旧密文时不碰钥匙串、不打扰用户；搬完以后也不会再碰。
 * 用户跳过或拒绝时什么都不改：那些内容读不出来，重新登录或重新填写后就换成新存法。下次启动还有剩的会再问。
 * 钥匙串打开了仍解不开的（从别的电脑拷来的、钥匙串重置过）只跳过那一条，并改掉它的标记：不会变好，不该每次启动都为它再问。
 * @param {object} options 选项
 * @param {string} options.directory 本机资料目录
 * @param {object} options.storage createLocalSecrets 的返回值
 * @param {{isEncryptionAvailable: () => boolean, decryptString: (data: Buffer) => string}} options.keychain Electron safeStorage
 * @param {() => Promise<boolean>} options.confirm 系统弹框前先向用户说明，同意才继续
 * @param {(entry: object) => void} options.log 运行日志，只记个数
 * @returns {Promise<void>} 完成
 */
export async function adoptKeychain({ directory, storage, keychain, confirm, log }) {
	const nested = async (folder, name) =>
		(await readdir(join(directory, folder)).catch(() => [])).map((id) => join(directory, folder, id, name));
	const paths = [
		...["model.json", "mcp-servers.json", "web-search.json", "notify-channels.json"].map((name) => join(directory, name)),
		...(await nested("extensions", "secrets.json")),
		...(await nested("plugin-data", "settings.json")),
	];
	const files = [];
	for (const path of paths) {
		const content = await readJson(path).catch(() => undefined);
		let found = false;
		replaced(content, (text) => {
			found = true;
			return text;
		});
		if (found) files.push({ path, content });
	}
	if (!files.length) return;
	// 系统弹框就在问「能不能用」这一步出现，用户拒绝时答复不能用：到此为止，逐条去解的话每一条都会再弹一次。
	if (!(await confirm()) || !keychain.isEncryptionAvailable()) {
		log({ category: "keychain-skipped" });
		return;
	}
	let moved = 0;
	let failed = 0;
	const swap = (text) => {
		let plain;
		try {
			plain = keychain.decryptString(Buffer.from(text, "base64"));
		} catch {
			failed++;
			return deadHead + text.slice(sealedHead.length);
		}
		// 新密钥用不了时让它报错、整个停下：旧密文还在，不能当成解不开的。
		const next = storage.encryptString(plain).toString("base64");
		moved++;
		return next;
	};
	// 每个文件各自换好：中途退出时，剩下的下次接着搬。
	for (const { path, content } of files) await writeJson(path, replaced(content, swap));
	log({ category: "keychain-adopted", moved, failed });
}
