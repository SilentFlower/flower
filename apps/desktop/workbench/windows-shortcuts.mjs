/**
 * Windows 上让桌面与开始菜单的快捷方式跟着应用走。安装程序建好以后，自动更新不碰它们，应用启动时和退出前各整理一次：
 * - 长期要做：应用弹系统通知时，Electron 会把开始菜单里的快捷方式改成指向正在运行的那个版本（它不认识我们隔了一层的启动入口）。
 *   更新以后从那里打开的是旧版，旧版发现自己不是当前版本，也不再检查更新。更新都在退出以后才换版本，所以退出前要改回启动入口。
 * - 过渡用：企业改过产品名时，把旧名字的快捷方式改成新名字（renameFormer）。企业策略不再写 product.formerNames 就不会执行；
 *   没有企业再用它时，连同这个策略字段一起删掉。
 */
import { win32 } from "node:path";

const executable = "Flower Desktop.exe";

/**
 * 过渡用：把一个旧名字的快捷方式改成现在的名字。
 * @param {string} old 旧名字的文件 @param {string} path 现在的文件 @param {(link: object) => boolean} owned 是否指向这个安装 @param {object} links 见 repairShortcuts
 * @returns {boolean} 是否改了
 */
function renameFormer(old, path, owned, links) {
	if (!owned(links.read(old))) return false;
	const existing = links.read(path);
	// 新名字已经指向别的程序时两个都留着；重新安装过的会新旧各有一个，删掉旧的。
	if (existing && !owned(existing)) return false;
	if (existing) links.remove(old);
	else links.rename(old, path);
	return true;
}

/**
 * 整理一个文件夹里属于这个安装的快捷方式。别的安装、用户自己起的名字都不碰；没有的不新建，用户可能是特意删掉的。
 * @param {object} options 选项
 * @param {string} options.root 安装目录，启动入口在它下面，各版本在 versions 里 @param {string} options.folder 桌面或开始菜单
 * @param {string} options.name 产品名，也是快捷方式的名字 @param {readonly string[]} options.formerNames 以前的产品名
 * @param {{read: (path: string) => {target: string} | undefined, update: (path: string, options: object) => void, rename: (from: string, to: string) => void, remove: (path: string) => void}} options.links
 *   读写快捷方式：read 没有这个文件时返回 undefined；update 只改给出的几项，其余（如通知要用的标识）保留
 * @returns {number} 改了几处
 */
export function repairShortcuts({ root, folder, name, formerNames, links }) {
	const launcher = win32.join(root, executable);
	const same = (left, right) => win32.normalize(left).toLowerCase() === win32.normalize(right).toLowerCase();
	/** 是否指向这个安装：启动入口，或 versions 下某一版的程序。 */
	const owned = (link) =>
		Boolean(link?.target) &&
		(same(link.target, launcher) ||
			(same(win32.basename(link.target), executable) &&
				same(win32.dirname(win32.dirname(link.target)), win32.join(root, "versions"))));
	const path = win32.join(folder, `${name}.lnk`);
	let changed = 0;
	for (const former of formerNames) if (renameFormer(win32.join(folder, `${former}.lnk`), path, owned, links)) changed++;
	const link = links.read(path);
	if (owned(link) && !same(link.target, launcher)) {
		links.update(path, { target: launcher, cwd: root, icon: launcher, iconIndex: 0 });
		changed++;
	}
	return changed;
}
