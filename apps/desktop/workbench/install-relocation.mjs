/**
 * 过渡用（仅 Windows）：企业改名前装的应用，安装目录还叫旧产品名。更新不换安装目录，应用运行时也搬不走自己，
 * 所以下一次更新改用同版本的安装程序装到新目录，装好后从新目录打开，再清掉旧目录。没有改名前的安装以后整个删掉。
 * 不能直接改目录名：卸载程序记着每个文件的绝对路径，改名后卸载会留下整个应用。
 * 旧目录在新的应用真正打开过之前一个文件都不动；装不成、装好了却起不来时，照旧从旧目录打开。
 */
import { spawn } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { readdir, readFile, rm, rmdir } from "node:fs/promises";
import { basename, join } from "node:path";
import {
	findPortableInstallation,
	hashFile,
	managedFolder,
	openRegular,
	removeFolder,
	removeVersions,
	samePath,
} from "./portable-update-install.mjs";
import { writeJson } from "./storage.mjs";

const program = "Flower Desktop.exe";
// 旧安装目录里由安装程序与应用自己放的文件；用户另放的不动。启动入口另算，认安装用的标记最后删，断在中间下次还认得出。
const ownFiles = [
	"current.txt",
	"previous.txt",
	"last-update-error.txt",
	"使用说明.txt",
	"unins000.exe",
	"unins000.dat",
	"unins000.msg",
];

/**
 * 上一次搬到哪儿、搬的是哪一版。
 * @param {string} directory 更新缓存目录
 * @returns {{version: string, from: string, target: string, tried: boolean, opened: boolean} | undefined}
 *   tried 为旧安装转去打开过新的，opened 为新的真正打开过；没搬过时没有
 */
function attemptIn(directory) {
	try {
		const { version, from, target, tried, opened } = JSON.parse(readFileSync(join(directory, "relocate.json"), "utf8"));
		if ([version, from, target].every((value) => typeof value === "string"))
			return { version, from, target, tried: tried === true, opened: opened === true };
	} catch {
		// 没搬过，或记录不完整：按没搬过处理。
	}
	return undefined;
}

/** 一处安装现在用的版本；current.txt 由安装程序最后写，读得到就是装完过。@param {string} root 安装目录 @returns {string} 版本，没装完时为空 */
function versionIn(root) {
	try {
		return readFileSync(join(root, "current.txt"), "utf8").trim();
	} catch {
		return "";
	}
}

/** 文件夹里的文件名；没有这个文件夹算空的，读不出（如重定向的桌面离线）时抛错，不能当成没有图标。@param {string} folder 文件夹 @returns {Promise<string[]>} 文件名 */
const listFolder = (folder) =>
	readdir(folder).catch((error) => {
		if (error.code === "ENOENT") return [];
		throw error;
	});

/**
 * 一个快捷方式指向哪里。固定在任务栏的「此电脑」这类没有目标文件的，Electron 会读不出：只要内容里没有旧目录的名字就跳过，
 * 否则有这种图标的电脑永远清不掉旧目录；有的才抛错，留到下次。
 * @param {{read: Function}} links 读写快捷方式 @param {string} path 快捷方式 @param {string} from 旧安装目录 @returns {Promise<string | undefined>} 目标
 */
async function targetOf(links, path, from) {
	try {
		return links.read(path)?.target;
	} catch (error) {
		// 快捷方式里的各级文件夹名按 UTF-16 存。
		if ((await readFile(path)).includes(Buffer.from(basename(from), "utf16le"))) throw error;
		return undefined;
	}
}

/** 记下搬家的进展。@param {string} directory 更新缓存目录 @param {object} attempt 记录 @returns {Promise<void>} 写好 */
const note = (directory, attempt) => writeJson(join(directory, "relocate.json"), attempt);

/**
 * 目标位置能不能用：没有东西、是空文件夹，或是上次留下、用不了的（没装完，或装好了却没打开成）。
 * 每次都现看：安装途中又打开了旧应用时，它还开着的时候新的可能已经装好，不能当残留删掉。
 * @param {string} target 位置 @param {string} directory 更新缓存目录 @returns {boolean} 能不能用
 */
function usable(target, directory) {
	const info = lstatSync(target, { throwIfNoEntry: false });
	if (!info) return true;
	if (!info.isDirectory()) return false;
	if (!readdirSync(target).length) return true;
	const last = attemptIn(directory);
	if (!last || !samePath(last.target, target) || last.opened) return false;
	return last.tried || versionIn(target) !== last.version;
}

/**
 * 这个安装要不要搬，要搬时给更新器用的几个动作。
 * @param {object} options 选项
 * @param {{root: string, version: string, channel: string, appId: string}} options.installation 正在运行的安装
 * @param {string} options.programs 当前用户的程序目录（%LOCALAPPDATA%\Programs）
 * @param {string} options.folder 新的目录名 @param {readonly string[]} options.names 用过的目录名（以前和现在的产品名）
 * @param {string} options.directory 更新缓存目录 @param {() => boolean} options.desktopIcon 桌面上现在有没有图标
 * @param {string} [options.profile] 另指的资料目录，平常打开的不传 @param {Function} [options.start] 启动安装程序，测试用
 * @returns {{wants: Function, skip: Function, moved: Function, stage: Function, install: Function} | undefined} 不在默认位置或已经在新目录时没有
 */
export function createRelocation({
	installation,
	programs,
	folder,
	names,
	directory,
	desktopIcon,
	profile,
	start = spawn,
}) {
	const { root } = installation;
	const target = join(programs, folder);
	if (samePath(root, target) || !names.some((name) => samePath(root, join(programs, name)))) return undefined;
	// 下不下来或装不成的版本：不再用安装程序，改走平常的更新，免得一直升不上去。
	const given = new Set([attemptIn(directory)?.version]);
	const verify = async (file, { digest, size }, signal) => {
		const { handle } = await openRegular(file, size, size);
		try {
			if ((await hashFile(handle, size, signal)) !== digest) throw new Error("安装程序 SHA-256 校验失败。");
		} finally {
			await handle.close();
		}
	};
	return {
		/** 这次更新要不要改用安装程序。@param {object} candidate 候选版本 @returns {boolean} 要不要 */
		wants: ({ version, setup, returning }) =>
			Boolean(setup) && !returning && !given.has(version) && usable(target, directory),
		/** 这一版的安装程序下不下来（公司网络可能只拦 EXE）：这次运行里改用更新包。@param {string} version 版本 @returns {void} */
		skip: (version) => void given.add(version),
		/** 新的是不是已经装好了：装的途中又打开旧应用时会这样，这时旧应用不能再更新自己。@returns {Promise<boolean>} 是否 */
		moved: async () => Boolean(await movedInstallation(installation, directory)),
		/** 核对下载好的安装程序。@param {object} candidate 候选版本 @param {string} file 安装程序 @param {AbortSignal} [signal] 取消 @returns {Promise<void>} 核对通过 */
		stage: (candidate, file, signal) => verify(file, candidate.installer, signal),
		/**
		 * 启动安装程序，随后应用退出。它只往新目录写，不用等应用退完；装好后由它打开新的应用。
		 * @param {object} candidate 候选版本 @param {string} file 安装程序 @param {{restart: boolean}} options 装好后要不要打开
		 * @returns {Promise<void>} 已经启动
		 */
		async install(candidate, file, { restart }) {
			// 备好之后可能过了几天，运行前再核对一遍。
			await verify(file, candidate.installer);
			if (!usable(target, directory)) throw new Error("新的安装位置已有其他文件。");
			// 先记下再动手：后面哪一步失败，这一版下次都改走更新包，不会每次退出都卡在这里。
			await note(directory, { version: candidate.version, from: root, target });
			// 装完过、只是起不来的不能先删：图标已经指向那里，靠它的启动入口退回旧的，这次再装不成就都点不开了。直接覆盖。
			if (!versionIn(target)) await removeFolder(target);
			const child = start(
				file,
				[
					// 要重新打开时显示进度：装的十几秒里应用不在，什么都看不到会以为没反应。
					restart ? "/SILENT" : "/VERYSILENT",
					"/SUPPRESSMSGBOXES",
					"/NORESTART",
					"/CURRENTUSER",
					`/DIR=${target}`,
					// 新的起不来时，它的启动入口据此退回旧的。
					`/FROM=${root}`,
					// 安装程序会记住第一次装时的选择，按现在桌面上有没有图标来定。
					`/MERGETASKS=${desktopIcon() ? "" : "!"}desktopicon`,
					...(restart ? ["/RELAUNCH=1"] : []),
					...(profile ? [`/PROFILE=${profile}`] : []),
				],
				{ detached: true, stdio: "ignore" },
			);
			await new Promise((resolve, reject) => {
				child.once("spawn", resolve);
				child.once("error", reject);
			});
			child.unref();
		},
	};
}

/**
 * 正在运行的旧安装是不是已经搬走了。
 * @param {object} installation 正在运行的安装 @param {string} directory 更新缓存目录
 * @returns {Promise<object | undefined>} 新的安装；没搬、没装完，或转过去却没打开成时没有
 */
export async function movedInstallation({ root, channel, appId }, directory) {
	const last = attemptIn(directory);
	if (!last || !samePath(last.from, root) || (last.tried && !last.opened)) return undefined;
	const version = versionIn(last.target);
	// 覆盖上次起不来的那一版时，没装完之前读到的还是那一版。打开成以后它会自己更新，版本不用再对。
	if (!version || (!last.opened && version !== last.version)) return undefined;
	return findPortableInstallation(join(last.target, "versions", version, program), version, channel, appId);
}

/**
 * 从任务栏固定的旧图标打开旧安装时，看要不要转去新的。新的还没打开成过时只转一次：它可能起不来，再点就留在旧的。
 * @param {object} installation 正在运行的安装 @param {string} directory 更新缓存目录 @returns {Promise<object | undefined>} 要转去的安装
 */
export async function handOver(installation, directory) {
	const moved = await movedInstallation(installation, directory);
	if (moved) await note(directory, { ...attemptIn(directory), tried: true });
	return moved;
}

/**
 * 从新目录打开、页面也出来以后收尾：把还指着旧目录的快捷方式（含任务栏固定的）改到新的启动入口，再清掉旧目录里应用自己的文件。
 * 哪一步没成就停下，下次打开再接着做；快捷方式没改完之前不删旧目录，免得点了没反应。
 * @param {object} options 选项
 * @param {{root: string, channel: string, appId: string}} options.installation 正在运行的安装 @param {string} options.directory 更新缓存目录
 * @param {string} options.launcher 新的启动入口 @param {readonly string[]} options.folders 要整理的快捷方式文件夹
 * @param {{read: Function, update: Function}} options.links 读写快捷方式，同 repairShortcuts
 * @returns {Promise<boolean>} 收完了，或没有要收的
 */
export async function finishRelocation({ installation, directory, launcher, folders, links }) {
	const last = attemptIn(directory);
	if (!last || !samePath(last.target, installation.root) || samePath(last.from, installation.root)) return true;
	const { from } = last;
	// 先删退路再记「打开过」：记了以后旧的每次都会转过来，那时退路还在，新的一旦起不来两边就会来回转。
	await rm(join(installation.root, "relocated-from.txt"), { force: true });
	if (!last.opened) await note(directory, { ...last, opened: true });
	if (await managedFolder(from)) {
		const inside = `${from}\\`.toLowerCase();
		// 在旧目录里重新装过新安装包的，两个名字的启动入口都有。
		const programs = [program, `${basename(last.target)}.exe`];
		for (const folder of folders)
			for (const name of await listFolder(folder)) {
				if (!name.toLowerCase().endsWith(".lnk")) continue;
				const path = join(folder, name);
				const target = await targetOf(links, path, from);
				if (
					target?.toLowerCase().startsWith(inside) &&
					programs.some((name) => target.toLowerCase().endsWith(`\\${name.toLowerCase()}`))
				)
					links.update(path, { target: launcher, cwd: installation.root, icon: launcher, iconIndex: 0 });
			}
		// 旧版还开着（没退完，或又从别处打开）时一个文件都不删。
		if (!(await removeVersions({ ...installation, root: from }, new Set(), { all: true }))) return false;
		await rmdir(join(from, "versions")).catch(() => {});
		for (const name of [...ownFiles, ...programs, ".flower-desktop-managed"])
			await rm(join(from, name), { force: true, maxRetries: 3 });
		// 用户放过别的文件时留着这个文件夹。
		await rmdir(from).catch(() => {});
	}
	rmSync(join(directory, "relocate.json"), { force: true });
	return true;
}
