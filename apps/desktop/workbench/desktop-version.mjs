/**
 * 桌面端版本号。包里写「主.次.修订」或「主.次.修订-N」（N 为 2～9999），N 是这个号的第几次打包，不带的是第 1 次。
 * 更新判断、便携安装与打包共用；启动器（PortableLauncher.cs）与安装器（windows.iss）按同样的顺序比较。
 * 给人看的是另一种写法：第 N 次打包就是第 N 个测试版 1.0.0-beta.N，转成稳定版后是 1.0.0（见 versionLabel）。
 * 不把 -beta.N 写进包里：启动器只在安装时放下，已经装出去的不认这种写法；转正也要用测试过的同一个包。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

// 不收 -0、-1：-1 与不带的比较相等，却是另一个版本目录。
export const versionPattern = /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})(?:-([2-9]|[1-9]\d{1,3}))?$/;

// 0.2.0 之前的版本没有这套写法：每个测试版各占一个号，企业重打的带 -N，都原样显示。
const plainPattern = /^0\.[01]\./;

/** 比较用的四段数字：不带 -N 的算第 1 次打包。@param {unknown} version 版本号 @returns {number[] | undefined} 数字，格式不对时没有 */
function partsOf(version) {
	const match = typeof version === "string" ? versionPattern.exec(version) : null;
	return match ? [...match.slice(1, 4).map(Number), Number(match[4] ?? 1)] : undefined;
}

/**
 * version 是否比 current 新：先比三段，相同时比第几次打包（0.1.21 < 0.1.21-2 < 0.1.22）。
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
 * 给人看的版本号。
 * @param {string} version 包里的版本 @param {boolean} [stable] 有没有发过稳定版；只有线上更新日志知道，没取到时为空
 * @returns {string} 稳定版 1.0.0，测试版 1.0.0-beta.2；不知道时写第几次打包 1.0.0 (2)，不冒充稳定版
 */
export function versionLabel(version, stable) {
	if (plainPattern.test(version)) return version;
	const [release, build] = version.split("-");
	if (stable === false) return `${release}-beta.${build ?? 1}`;
	return stable ? release : `${release} (${build ?? 1})`;
}

/**
 * 是不是同一个号的两次打包（1.0.0 与 1.0.0-3）。同一个号只能有一个转成稳定版的包。
 * @param {string} left 包里的版本 @param {string} right 包里的版本 @returns {boolean} 是否
 */
export function sameRelease(left, right) {
	return left.split("-")[0] === right.split("-")[0];
}

/**
 * 测试版的写法换成包里的版本：标签、说明文件名与发布脚本的参数都写 1.0.0-beta.2，包里是 1.0.0-2。
 * @param {string} label 1.0.0-beta.2；0.2.0 之前的版本照原来的写法
 * @returns {string | undefined} 包里的版本；写法不对时为空，不带后缀的新版本号也不对：分不清是第几个测试版
 */
export function parseLabel(label) {
	if (plainPattern.test(label)) return versionPattern.test(label) ? label : undefined;
	const [, release, build] = /^([^-]+)-beta\.([1-9]\d{0,3})$/.exec(label) ?? [];
	const version = build === "1" ? release : `${release}-${build}`;
	return build && versionPattern.test(version) ? version : undefined;
}

/**
 * 打包后程序的完整版本。企业包不改 app.asar，程序里的版本是所用的开源版本，企业自己的版本只写在构建标记里
 * （Windows 在可执行文件旁，Mac 在应用的 Contents/Resources），标记的 base 是打包时用的开源版本。
 * @param {string} directory 构建标记所在目录 @param {string} appVersion 程序里的版本（app.getVersion()）
 * @returns {string} 标记与程序对得上时用标记里的版本；读不到或对不上时用 appVersion
 */
export function packagedVersion(directory, appVersion) {
	try {
		const { version, base } = JSON.parse(readFileSync(join(directory, "flower-desktop-build.json"), "utf8"));
		if (versionPattern.test(version) && base === appVersion) return version;
	} catch {
		// 读不到或不是 JSON：按程序里的版本，此时认不出便携安装、不自动更新。
	}
	return appVersion;
}
