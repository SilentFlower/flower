/**
 * 企业开发包：package:enterprise --dev 在 resources 里放一个标记文件，带它的包允许打开开发者工具，调试随包扩展的页面部分。
 * 正式发给员工的企业包不带标记；开发与测试（未打包）按环境变量 FLOWER_DEV_PACKAGE=1。
 * 标记只放宽开发者工具：页面本就不是身份边界（见 trusted-extensions 规范），员工在界面上能做的事不因此增加。
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

/** resources 里的开发包标记文件名。 */
export const devPackageFile = "flower-dev-package";

/**
 * 这次运行是不是开发包。
 * @param {{packaged: boolean, resources?: string, env?: Record<string, string | undefined>}} options 是否打包、resources 目录与环境变量
 * @returns {boolean} 是否
 */
export function isDevPackage({ packaged, resources, env = {} }) {
	return packaged ? Boolean(resources) && existsSync(join(resources, devPackageFile)) : env.FLOWER_DEV_PACKAGE === "1";
}

/**
 * 按键是不是切换开发者工具：F12，或 Ctrl+Shift+I（macOS 为 Cmd+Option+I）。
 * @param {{type: string, key: string, control?: boolean, meta?: boolean, shift?: boolean, alt?: boolean}} input before-input-event 的按键
 * @returns {boolean} 是否
 */
export function devToolsKey(input) {
	if (input.type !== "keyDown") return false;
	if (input.key === "F12") return true;
	const letter = input.key.toLowerCase() === "i";
	return letter && Boolean((input.control && input.shift) || (input.meta && input.alt));
}
