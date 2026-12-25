/**
 * 桌面端版本号：开源版是「主.次.修订」；企业在开源版本不变时重打的包带构建号「主.次.修订-构建号」（2～9999）。
 * 更新判断、便携安装与打包共用；启动器（PortableLauncher.cs）与安装器（windows.iss）按同样的顺序比较。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

// 不收 -0、-1：-1 与不带构建号比较相等，却是另一个版本目录。
export const versionPattern = /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})(?:-([2-9]|[1-9]\d{1,3}))?$/;

/** 比较用的四段数字：不带构建号的算第 1 次打包。@param {unknown} version 版本号 @returns {number[] | undefined} 数字，格式不对时没有 */
function partsOf(version) {
	const match = typeof version === "string" ? versionPattern.exec(version) : null;
	return match ? [...match.slice(1, 4).map(Number), Number(match[4] ?? 1)] : undefined;
}

/**
 * version 是否比 current 新：先比开源版本，相同时比构建号（0.1.21 < 0.1.21-2 < 0.1.22）。
 * @param {unknown} version 候选版本 @param {unknown} current 当前版本
 * @returns {boolean} 两个都有效且 version 更新时为真
 */
export function newerVersion(version, current) {
	const proposed = partsOf(version);
	const installed = partsOf(current);
	if (!proposed || !installed) return false;
	const different = proposed.findIndex((part, index) => part !== installed[index]);
	return different >= 0 && proposed[different] > installed[different];
}

/**
 * 打包后程序的完整版本。企业重打的包不改 app.asar，程序里的版本仍是开源版本，构建号只写在构建标记里
 * （Windows 在可执行文件旁，Mac 在应用的 Contents/Resources）。
 * @param {string} directory 构建标记所在目录 @param {string} appVersion 程序里的版本（app.getVersion()）
 * @returns {string} 标记里的版本是 appVersion 本身或 appVersion-构建号时用它；读不到或对不上时用 appVersion
 */
export function packagedVersion(directory, appVersion) {
	try {
		const { version } = JSON.parse(readFileSync(join(directory, "flower-desktop-build.json"), "utf8"));
		if (typeof version === "string" && versionPattern.test(version) && version.split("-")[0] === appVersion)
			return version;
	} catch {
		// 读不到或不是 JSON：按程序里的版本，此时认不出便携安装、不自动更新，与没有构建号时一样。
	}
	return appVersion;
}
