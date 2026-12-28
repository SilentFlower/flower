/**
 * 直接对话：不选工作区也能聊、能做文件。全部直接对话共用一个固定的工作区编号（侧栏「对话」一组，记忆、权限规则随之共用），
 * 每条对话各有自己的文件夹，写出第一个文件时才建立。这里管文件夹放在哪里、叫什么，以及清掉空的。
 */
import { randomUUID } from "node:crypto";
import { access, constants, mkdir, mkdtemp, realpath, rmdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { storageKey } from "./storage.mjs";
import { samePath } from "./workspace.mjs";

/** 直接对话共用的工作区编号，写进会话记录后不能再变。 */
export const directId = storageKey(["direct"]);
/** 侧栏分组与面包屑里的名字。 */
export const directTitle = "对话";
const nameLimit = 40;
const reserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const dayPattern = /^\d{4}-\d{2}-\d{2}$/;

/**
 * 能当文件夹名的对话名：去掉各系统不允许的字符与首尾的空格、点，太长的截断。
 * @param {string} title 对话名或首条消息 @returns {string} 文件夹名
 */
export function folderName(title) {
	const clean = Array.from(
		String(title ?? "")
			.replace(/[<>:"/\\|?*\p{Cc}]/gu, " ")
			.replace(/\s+/g, " ")
			.trim(),
	)
		.slice(0, nameLimit)
		.join("")
		.replace(/^[. ]+|[. ]+$/g, "");
	return !clean || reserved.test(clean.split(".")[0]) ? "对话" : clean;
}

const pad = (value) => String(value).padStart(2, "0");
const dayOf = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const exists = (path) =>
	stat(path).then(
		() => true,
		() => false,
	);
const reasons = {
	ENOENT: "找不到这个文件夹",
	EACCES: "没有写入权限",
	EPERM: "没有写入权限",
	EROFS: "这个位置是只读的",
	ENOSPC: "磁盘空间不足",
};

/**
 * 直接对话的文件夹。
 * @param {object} options 依赖
 * @param {() => string} options.documents 系统登记的「文档」位置，取不到时抛错
 * @param {string} options.product 产品名，默认放在「文档」下的同名文件夹里
 * @param {string} options.fallback 写不了时改用的位置，在应用资料目录里
 * @param {() => string | undefined} options.custom 用户在设置里选的位置
 * @param {string} [options.platform] 系统，测试用 @param {() => Date} [options.now] 当前时间，测试用
 * @returns {{path: Function, draft: Function, place: Function, info: Function, prune: Function}} 操作入口
 */
export function createDirectFolders({
	documents,
	product,
	fallback,
	custom,
	platform = process.platform,
	now = () => new Date(),
}) {
	// 试写过、确认能用的位置：应用这次运行里不再重试。
	const verified = new Set();

	const wanted = () => {
		const chosen = custom();
		if (chosen) return { path: chosen, custom: true };
		try {
			return { path: join(documents(), product), parent: documents() };
		} catch {
			return { path: fallback, reason: "找不到「文档」文件夹" };
		}
	};

	/**
	 * 在这个位置里建一个临时文件夹再删掉，确认能写。上级都在，最多建出产品名这一层，也只删这一层：
	 * 不按 mkdir 返回的路径往上删，Windows 返回的带「\\?\」前缀，比对不上会把空的「文档」也删掉。
	 * @param {string} path 位置 @returns {Promise<void>} 能写
	 */
	async function probe(path) {
		if (verified.has(path)) return;
		const made = await mkdir(path, { recursive: true });
		try {
			await rmdir(await mkdtemp(join(path, ".flower-")));
		} finally {
			if (made) await rmdir(path).catch(() => {});
		}
		verified.add(path);
	}

	/** 实际要用的位置：想用的那个写不了时改用备用的，并说明。@returns {Promise<{path: string, reason?: string}>} 位置与没用上原位置的原因 */
	async function base() {
		const target = wanted();
		let { reason } = target;
		if (!reason)
			try {
				// 自选的位置要还在；默认位置只要求「文档」在，产品名文件夹第一次由试写建出。链接换成真实位置，之后按字面比对。
				const root = await realpath(target.custom ? target.path : target.parent);
				const path = target.custom ? root : join(root, product);
				// Mac 上碰「文档」会弹系统的授权询问，不为试写打扰只聊天的用户：只看权限，真要写文件时再由系统问。
				if (platform === "darwin") await access(root, constants.W_OK);
				else await probe(path);
				return { path };
			} catch (error) {
				reason = reasons[error.code] ?? "用不了这个位置";
			}
		await mkdir(fallback, { recursive: true });
		return { path: await realpath(fallback), reason };
	}

	return {
		/** 想用的位置，只用来显示，不核对能不能用。@returns {string} 路径 */
		path: () => wanted().path,
		/** 未发送的草稿用的暂定位置，互不相同，不碰磁盘；首条消息发出时由 place 定下来。@returns {object} 工作区 */
		draft: () => ({
			id: directId,
			direct: true,
			// 不用「新对话」起名：定下来的对话也可能叫这个名字，重合时草稿会看到别的对话的文件。
			root: join(wanted().path, dayOf(now()), `.flower-${randomUUID()}`),
			name: directTitle,
		}),
		/**
		 * 为一条对话定下文件夹，不建立：日期下按名字，重名时加序号。
		 * @param {string} title 对话名或首条消息 @param {(root: string) => boolean} taken 已经给了别的对话的位置（对方可能还没建出来）
		 * @returns {Promise<{workspace: object, reason?: string}>} 工作区，以及没用上原位置的原因
		 */
		async place(title, taken) {
			const { path, reason } = await base();
			const name = folderName(title);
			for (let index = 1; ; index++) {
				const own = index === 1 ? name : `${name} ${index}`;
				const root = join(path, dayOf(now()), own);
				if (taken(root) || (await exists(root))) continue;
				return { workspace: { id: directId, direct: true, root, name: own }, ...(reason && { reason }) };
			}
		},
		/** 设置页显示的位置。@returns {Promise<{path: string, custom: boolean, reason?: string}>} 实际位置、是否自选、没用上原位置的原因 */
		async info() {
			return { ...(await base()), custom: Boolean(custom()) };
		},
		/**
		 * 清掉空的对话文件夹，连同因此空出来的日期文件夹与默认位置；只用不递归的删除，有内容的删不掉。自选的位置不删。
		 * 对话文件夹本来就不在（只聊天）时什么都不清：空的日期文件夹可能是用户自己的。
		 * @param {{root: string}} workspace 直接对话的工作区 @param {boolean} [moved] 对话文件夹刚移到回收站，只清上级
		 * @returns {Promise<boolean>} 这次清掉了对话文件夹
		 */
		async prune({ root }, moved = false) {
			const remove = (path) =>
				rmdir(path).then(
					() => true,
					() => false,
				);
			if (!moved && !(await remove(root))) return false;
			const day = dirname(root);
			if (!dayPattern.test(day.split(/[\\/]/).at(-1)) || !(await remove(day))) return true;
			const top = dirname(day);
			if (top.split(/[\\/]/).at(-1) === product && !(custom() && samePath(top, custom()))) await remove(top);
			return true;
		},
	};
}
