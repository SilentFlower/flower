/**
 * 插件配置项（清单 contributes.settings）的值：每个插件一个文件 plugin-data/<id>/settings.json，secret 项用系统加密保存。
 * 主进程要同步读值（展开插件 MCP 的 ${setting:…}、给插件程序传配置），所以启动时读入并解密到内存，改动先写盘再更新内存。
 * 设计见任务 12-23-desktop-plugin-capability 的 design.md 第 3.4 节。
 */
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { pluginIdPattern } from "./plugin-manifest.mjs";
import { writeJson } from "./storage.mjs";

const textLimit = 4000;

/**
 * 创建插件配置存储。
 * @param {object} options 选项
 * @param {string} options.directory 本机资料目录（local-workbench），配置放在其下 plugin-data/<id>/
 * @param {{isEncryptionAvailable: () => boolean, encryptString: (text: string) => Buffer, decryptString: (data: Buffer) => string}} options.safeStorage 系统加密
 * @param {(entry: object) => void} [options.log] 运行日志
 * @returns {object} 配置存储
 */
export function createPluginConfig({ directory, safeStorage, log = () => {} }) {
	const root = join(directory, "plugin-data");
	// id → { values: {键: 值}（secret 已解密）, sealed: {键: 密文}, unreadable?: 读文件出错（不是没有文件） }
	const cache = new Map();
	let queue = Promise.resolve();
	const fileOf = (id) => join(root, id, "settings.json");

	/** 写操作串行。@param {() => Promise<unknown>} task 写操作 @returns {Promise<unknown>} 结果 */
	function serial(task) {
		const run = queue.then(task, task);
		queue = run.catch(() => {});
		return run;
	}

	/**
	 * 读一个插件的配置并解密。之后改任何一项都会整份重写文件，所以读不到的内容不能当成没有：
	 * 文件读不了（被占用等）时标 unreadable、拒绝写入；解不开的密钥按没填显示，但密文原样留着随下次写入保存。
	 * 内容不是 JSON 时按没有配置处理（坏文件改不好，留着只会永远改不了）。
	 * @param {string} id 插件 id @returns {Promise<object>} 缓存项
	 */
	async function load(id) {
		let text;
		try {
			text = await readFile(fileOf(id), "utf8");
		} catch (error) {
			if (error.code === "ENOENT") return { values: {}, sealed: {} };
			log({ category: "plugin-config-unreadable", message: String(error?.message ?? error) });
			return { values: {}, sealed: {}, unreadable: true };
		}
		let stored;
		try {
			stored = JSON.parse(text);
		} catch (error) {
			log({ category: "plugin-config-unreadable", message: String(error?.message ?? error) });
		}
		const values = { ...(stored?.values && typeof stored.values === "object" ? stored.values : {}) };
		const sealed = { ...(stored?.secrets && typeof stored.secrets === "object" ? stored.secrets : {}) };
		for (const [key, cipher] of Object.entries(sealed)) {
			try {
				values[key] = safeStorage.decryptString(Buffer.from(String(cipher), "base64"));
			} catch {
				log({ category: "plugin-config-secret-failed", message: `插件配置项 ${key} 无法解密` });
			}
		}
		return { values, sealed };
	}

	return Object.freeze({
		/** 启动时读入全部插件的配置。@returns {Promise<void>} */
		async start() {
			const names = await readdir(root).catch(() => []);
			for (const id of names) if (pluginIdPattern.test(id)) cache.set(id, await load(id));
		},

		/** 各插件填过的密钥原文，只给诊断包脱敏用。@returns {string[]} 密钥 */
		secrets: () =>
			[...cache.values()].flatMap(({ values, sealed }) =>
				Object.keys(sealed).flatMap((key) => (typeof values[key] === "string" ? [values[key]] : [])),
			),

		/**
		 * 主进程用的配置值（secret 已解密，只在内存里）。
		 * @param {string} id 插件 id @returns {Record<string, string | boolean>} 值
		 */
		values: (id) => ({ ...(cache.get(id)?.values ?? {}) }),

		/**
		 * 页面看到的配置：secret 只说是否已填，不给原文。按密文是否存在判断而不只看当前清单：
		 * 别的版本把同一个键声明成 secret 存过的值，当前版本改成 text 也不交给页面。
		 * @param {string} id 插件 id @param {object[]} settings 清单里的配置项
		 * @returns {Record<string, string | boolean>} 值（secret 为是否已填）
		 */
		view(id, settings) {
			const { values = {}, sealed = {} } = cache.get(id) ?? {};
			return Object.fromEntries(
				settings.map(({ key, type }) => [
					key,
					type === "secret"
						? key in values
						: key in sealed
							? type === "toggle"
								? false
								: ""
							: (values[key] ?? (type === "toggle" ? false : "")),
				]),
			);
		},

		/**
		 * 改一个配置项：按清单校验类型与选项，secret 加密保存；写盘成功后才更新内存。
		 * @param {string} id 插件 id @param {object[]} settings 清单里的配置项 @param {string} key 键 @param {unknown} value 新值（空文字表示清除）
		 * @returns {Promise<void>}
		 */
		set(id, settings, key, value) {
			return serial(async () => {
				const setting = settings.find((item) => item.key === key);
				if (!setting) throw new Error(`插件没有配置项「${key}」`);
				if (setting.type === "toggle" ? typeof value !== "boolean" : typeof value !== "string" || value.length > textLimit)
					throw new Error(`配置项「${setting.label}」的值不合法`);
				if (setting.type === "select" && value !== "" && !setting.options.includes(value))
					throw new Error(`配置项「${setting.label}」只能选 ${setting.options.join("、")}`);
				// 启动时没读到（目录列不出来）或文件读不了：先读一次，仍读不了就不写，免得用残缺的内容覆盖原文件。
				let current = cache.get(id);
				if (!current || current.unreadable) {
					current = await load(id);
					if (current.unreadable) throw new Error("插件配置文件暂时读不了，请稍后再试");
					cache.set(id, current);
				}
				const next = { values: { ...current.values }, sealed: { ...current.sealed } };
				// 改成普通值时去掉同名的旧密文（类型在别的版本里是 secret）。
				delete next.sealed[key];
				if (value === "") delete next.values[key];
				else if (setting.type === "secret") {
					if (!safeStorage.isEncryptionAvailable()) throw new Error("本机无法加密保存");
					next.values[key] = value;
					next.sealed[key] = safeStorage.encryptString(value).toString("base64");
				} else next.values[key] = value;
				const plain = Object.fromEntries(Object.entries(next.values).filter(([name]) => !(name in next.sealed)));
				await writeJson(fileOf(id), { values: plain, secrets: next.sealed });
				cache.set(id, next);
			});
		},

		/**
		 * 卸载时删除该插件的全部数据（配置与插件程序的数据目录）。插件已经卸载，删不掉（Windows 上程序刚退出时目录可能还被占用）只记日志，
		 * 不让卸载报失败；同 id 再装时沿用残留的配置。
		 * @param {string} id 插件 id @returns {Promise<void>}
		 */
		remove(id) {
			return serial(async () => {
				cache.delete(id);
				await rm(join(root, id), { recursive: true, force: true, maxRetries: 5 }).catch((error) =>
					log({ category: "plugin-config-remove-failed", message: String(error?.message ?? error) }),
				);
			});
		},

		/** 插件的数据目录（插件程序经 FLOWER_PLUGIN_DATA 拿到）。@param {string} id 插件 id @returns {string} 目录 */
		dataDirectory: (id) => join(root, id),
	});
}
