import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { modelRef } from "./memory.mjs";
import { migrateWriteMode, permissionModes } from "./permissions.mjs";
import { readJson, replaceFile, writeJson } from "./storage.mjs";

const partnerLimit = 30;
const nameLimit = 20;
const introLimit = 80;
const personaLimit = 4000;
// 头像图片由 Main 解码后缩到 256×256 以内再交来，正常远小于这个上限。
const avatarLimit = 1024 * 1024;
const writeModes = new Set(permissionModes);
const templates = new Set(["review", "test", "docs", "research"]);
const idPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/;
const imagePattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}-\d{1,16}\.png$/;
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const unavailableText = "伙伴资料暂时无法读取，为免覆盖，本次不能修改；重启 Flower 后再试。";

/** 内置头像的编号，图片在 `ui/partner-avatars/<编号>.webp`；a01–a04 给四个模板，其余供新建时挑选。 */
export const avatarPresets = Object.freeze(
	Array.from({ length: 12 }, (_, index) => `a${String(index + 1).padStart(2, "0")}`),
);

const chars = (value) => [...value].length;
// 名字按折叠空白、忽略大小写比较：子任务 2 的群聊按名字 @，看起来一样的名字不能并存。
const fold = (value) => value.replace(/\s+/g, " ").trim().toLocaleLowerCase();
const singleLine = (value) => !/[\p{Cc}\p{Cf}]/u.test(value);

/**
 * 校验并规范伙伴的资料字段（不含头像）。
 * @param {object} input 表单字段
 * @returns {{ name: string, intro: string, persona: string, writeMode: string, model?: object, template?: string }} 规范化后的字段
 */
export function partnerFields(input) {
	const name = typeof input?.name === "string" ? input.name.replace(/\s+/g, " ").trim() : "";
	if (!name || chars(name) > nameLimit || !singleLine(name))
		throw new Error(`请填写伙伴的名字（最多 ${nameLimit} 个字）。`);
	const intro = typeof input?.intro === "string" ? input.intro.replace(/\s+/g, " ").trim() : "";
	if (chars(intro) > introLimit || !singleLine(intro)) throw new Error(`简介最多 ${introLimit} 个字。`);
	const persona = typeof input?.persona === "string" ? input.persona.replace(/\r\n?/g, "\n").trim() : "";
	if (chars(persona) > personaLimit || persona.includes("\0")) throw new Error(`人设最多 ${personaLimit} 个字。`);
	if (!writeModes.has(input?.writeMode)) throw new Error("请选择新对话的权限。");
	const model = modelRef(input?.model);
	if (input?.template !== undefined && !templates.has(input.template)) throw new Error("无效的伙伴模板。");
	return {
		name,
		intro,
		persona,
		writeMode: input.writeMode,
		...(model && { model }),
		...(input?.template && { template: input.template }),
	};
}

/**
 * 校验内置头像。
 * @param {unknown} avatar { preset }
 * @returns {{ preset: string }} 规范化后的头像
 */
function presetAvatar(avatar) {
	if (!avatarPresets.includes(avatar?.preset)) throw new Error("请选择头像。");
	return { preset: avatar.preset };
}

/**
 * 读盘时的头像：上传的图片、内置头像，或开发期的表情头像。
 * 表情头像按伙伴 ID 稳定地换成一张内置头像，不写盘，下次保存时落成新格式；颜色已不再使用，读到时忽略。
 * @param {string} id 伙伴 ID
 * @param {unknown} avatar 读到的头像
 * @returns {{ preset: string } | { image: string } | undefined} 头像，不合规时为空
 */
function storedAvatar(id, avatar) {
	if (typeof avatar?.image === "string")
		return imagePattern.test(avatar.image) && avatar.image.startsWith(id) ? { image: avatar.image } : undefined;
	if (typeof avatar?.emoji === "string")
		return { preset: avatarPresets[Number.parseInt(id.slice(0, 8), 16) % avatarPresets.length] };
	return presetAvatar(avatar);
}

/** 读盘时逐项核对；有一项不合规就整份按无法读取处理，不丢掉任何伙伴。 */
function storedPartner(value) {
	try {
		if (!idPattern.test(value?.id) || !Number.isSafeInteger(value.createdAt) || !Number.isSafeInteger(value.updatedAt))
			return undefined;
		// 已删除的「请求批准」读为自动编辑，下次保存时落盘。
		const fields = partnerFields({ ...value, writeMode: migrateWriteMode(value.writeMode) });
		const avatar = storedAvatar(value.id, value.avatar);
		if (!avatar) return undefined;
		return { id: value.id, ...fields, avatar, createdAt: value.createdAt, updatedAt: value.updatedAt };
	} catch {
		return undefined;
	}
}

/**
 * 伙伴目录：伙伴的名字、头像、简介、人设、新对话的权限档与模型，存在 `<资料>/local-workbench/partners/`。
 * 笔记不在这里，由记忆模块管理。只在 Main 使用；头像图片由 Main 解码缩放后以 PNG 字节交来。
 * @param {string} directory Flower 本机工作台资料目录
 * @param {object} [options] 依赖
 * @param {() => number} [options.now] 当前时间，测试可替换
 * @param {(entry: object) => void} [options.log] 运行日志
 * @returns 伙伴目录的读写接口
 */
export function createPartners(directory, { now = Date.now, log = () => {} } = {}) {
	const root = join(directory, "partners");
	const location = join(root, "index.json");
	const avatars = join(root, "avatars");
	let partners = [];
	let unavailable = false;
	let writes = Promise.resolve();

	async function persist() {
		await writeJson(location, { version: 1, partners });
	}

	/** 串行修改并落盘，失败时回到修改前。 */
	function modify(apply) {
		const next = writes.then(async () => {
			if (unavailable) throw new Error(unavailableText);
			const before = structuredClone(partners);
			try {
				const result = await apply();
				await persist();
				return result;
			} catch (error) {
				partners = before;
				throw error;
			}
		});
		writes = next.catch(() => {});
		return next;
	}

	function find(id) {
		const partner = typeof id === "string" ? partners.find((item) => item.id === id) : undefined;
		if (!partner) throw new Error("这位伙伴已删除。");
		return partner;
	}

	/** 写入新的头像图片；文件名带时间戳，换图后渲染层按新名字重新取图。 */
	async function writeAvatar(id, png) {
		if (!Buffer.isBuffer(png) || png.length > avatarLimit || !png.subarray(0, 8).equals(pngSignature))
			throw new Error("请选择不超过 5 MB 的 PNG、JPEG 或 WebP 图片。");
		await mkdir(avatars, { recursive: true, mode: 0o700 });
		const image = `${id}-${now()}.png`;
		const temporary = join(avatars, `${image}.${randomUUID()}.tmp`);
		try {
			await writeFile(temporary, png, { flag: "wx", mode: 0o600, flush: true });
			await replaceFile(temporary, join(avatars, image));
		} catch (error) {
			await rm(temporary, { force: true });
			throw error;
		}
		return image;
	}

	return {
		/**
		 * 读取伙伴目录：不存在时为空；内容损坏时改名备份后按空处理；版本未知或条目不合规时本次不能修改。
		 * @returns {Promise<void>} 读取完成
		 */
		async load() {
			let stored;
			try {
				stored = await readJson(location);
			} catch (error) {
				if (!(error instanceof SyntaxError)) {
					unavailable = true;
					log({ category: "partners-unavailable", error: error.message });
					return;
				}
				const backup = `${location}.broken-${now()}`;
				await rename(location, backup);
				log({ category: "partners-file-broken", backup });
				return;
			}
			if (stored === undefined) return;
			const list = Array.isArray(stored?.partners) ? stored.partners.map(storedPartner) : [];
			if (stored?.version !== 1 || list.some((item) => !item) || list.length > partnerLimit) {
				unavailable = true;
				log({ category: "partners-unavailable", version: stored?.version });
				return;
			}
			partners = list;
		},
		/** @returns {string | undefined} 无法读取时的说明 */
		unavailable: () => (unavailable ? unavailableText : undefined),
		/** @returns {object[]} 全部伙伴（副本），按创建先后 */
		list: () => structuredClone(partners),
		/**
		 * @param {string} id 伙伴 ID
		 * @returns {object | undefined} 伙伴（副本），不存在时为空
		 */
		get: (id) => {
			const partner = partners.find((item) => item.id === id);
			return partner && structuredClone(partner);
		},
		/**
		 * 新建或修改伙伴。头像为 { preset }（内置头像）、{ png }（Main 规范后的 PNG 字节）或 { keep: true }（修改时沿用原头像）。
		 * @param {object} input 资料字段，带 id 时修改
		 * @returns {Promise<object>} 保存后的伙伴
		 */
		async save(input) {
			let old;
			const saved = await modify(async () => {
				const fields = partnerFields(input);
				const existing = input?.id === undefined ? undefined : find(input.id);
				if (partners.some((item) => item !== existing && fold(item.name) === fold(fields.name)))
					throw new Error(`已有叫「${fields.name}」的伙伴，请换个名字。`);
				if (!existing && partners.length >= partnerLimit) throw new Error(`最多 ${partnerLimit} 位伙伴，请先删除不用的。`);
				const id = existing?.id ?? randomUUID();
				const source = input.avatar;
				let avatar;
				if (source?.keep === true && existing) avatar = existing.avatar;
				else if (source?.png !== undefined) avatar = { image: await writeAvatar(id, source.png) };
				else avatar = presetAvatar(source);
				const stamp = now();
				const partner = {
					id,
					...fields,
					avatar,
					createdAt: existing?.createdAt ?? stamp,
					updatedAt: stamp,
				};
				if (existing) partners[partners.indexOf(existing)] = partner;
				else partners.push(partner);
				old = existing?.avatar.image;
				return structuredClone(partner);
			});
			// 换掉的旧图在记录落盘后再删：落盘失败时记录回滚，仍指向旧图。删不掉只留一个孤儿文件，不影响使用。
			if (old && old !== saved.avatar.image) await rm(join(avatars, old), { force: true }).catch(() => {});
			return saved;
		},
		/**
		 * 删除伙伴与它的头像图片；和它的对话由 Main 保留。
		 * @param {string} id 伙伴 ID
		 * @returns {Promise<object>} 删除前的伙伴
		 */
		async remove(id) {
			const removed = await modify(async () => {
				const partner = find(id);
				partners = partners.filter((item) => item !== partner);
				return structuredClone(partner);
			});
			if (removed.avatar.image) await rm(join(avatars, removed.avatar.image), { force: true }).catch(() => {});
			return removed;
		},
		/**
		 * 读取伙伴的头像图片。
		 * @param {string} id 伙伴 ID
		 * @returns {Promise<Buffer | undefined>} PNG 字节；用内置头像或已删除时为空
		 */
		async avatar(id) {
			const image = partners.find((item) => item.id === id)?.avatar.image;
			if (!image) return undefined;
			return readFile(join(avatars, image)).catch(() => undefined);
		},
		/** 退出前等排队的写入结束。@returns {Promise<void>} */
		close: () => writes,
	};
}
