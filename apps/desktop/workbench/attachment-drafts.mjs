import { posix } from "node:path";

/** 每条消息最多带的附件数。 */
export const attachmentLimit = 8;

/** 只加了附件、没写字就发送时代写的一句：运行时、排队与重试都要求消息有文字。 */
export const attachmentWords = "请看附件内容。";

/**
 * 粘贴的长文字存成附件时的名字，以行数命名便于辨认；同名时编号，免得模型按名字引用时分不清。
 * 输入框据这个开头认出能放回去的附件（ui/attachments.js 的 pasted），改名要一起改。
 * @param {string} text 粘贴的文字
 * @param {{name: string}[]} refs 草稿里已有的附件
 * @returns {string} 文件名
 */
export function pastedTextName(text, refs) {
	const lines = text.split(/\r\n|\r|\n/).length;
	const names = new Set(refs.map(({ name }) => name));
	let name = `粘贴的文本（${lines} 行）.txt`;
	for (let number = 2; names.has(name); number++) name = `粘贴的文本 ${number}（${lines} 行）.txt`;
	return name;
}

/** 是不是粘贴的长文字存成的附件。@param {{id: string, name: string}} ref 附件引用 @returns {boolean} 是否 */
export function isPastedText(ref) {
	return ref.id.startsWith("asset:") && /^粘贴的文本.*\.txt$/.test(ref.name);
}

/** 工作区文件的相对引用。@param path 文件相对路径 @returns 附件引用 */
export function fileReference(path) {
	return { id: `file:${path}`, name: posix.basename(path) };
}

/** 恢复当前草稿及旧版的单文件引用。@param owner 会话记录 @returns 可用的有序引用 */
export function draftAttachments(owner) {
	const refs = Array.isArray(owner.attachments) ? owner.attachments : owner.file ? [fileReference(owner.file)] : [];
	return refs
		.filter((ref) => typeof ref?.name === "string" && typeof ref.id === "string" && /^(file|asset):/.test(ref.id))
		.slice(0, attachmentLimit);
}

/** 合并附件并保留首次选择顺序。@param owner 会话记录 @param incoming 新增引用 @returns 去重后的草稿 */
export function mergeAttachments(owner, incoming) {
	const entries = new Map(draftAttachments(owner).map((ref) => [ref.id, ref]));
	for (const ref of incoming) entries.set(ref.id, ref);
	if (entries.size > attachmentLimit) throw new Error(`每条消息最多添加 ${attachmentLimit} 个附件。`);
	return [...entries.values()];
}
