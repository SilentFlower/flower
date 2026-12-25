/**
 * 测试用的模拟 Mac 应用：与 @electron/packager 生成的布局一致（XML Info.plist、四个辅助程序、框架的版本符号链接、
 * 空的 *.lproj、electron.icns），主程序与辅助程序是只有 Mach-O 头的假文件。
 */
import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

const cpuTypes = { arm64: 0x0100000c, x64: 0x01000007 };

/** 只有 64 位 Mach-O 头的假可执行文件内容。@param {"arm64" | "x64"} arch 架构 @returns {Buffer} 内容 */
export function machO(arch) {
	const header = Buffer.alloc(32);
	header.writeUInt32LE(0xfeedfacf, 0);
	header.writeUInt32LE(cpuTypes[arch], 4);
	return header;
}

/** packager 风格的 XML plist。@param {Record<string, string>} values 字符串键 @returns {string} plist */
function plist(values) {
	const body = Object.entries(values)
		.map(([key, value]) => `    <key>${key}</key>\n    <string>${value}</string>`)
		.join("\n");
	return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n  <dict>\n${body}\n  </dict>\n</plist>\n`;
}

/**
 * 在 parent 下建一个模拟应用。
 * @param {string} parent 上级目录
 * @param {{name?: string, arch?: "arm64" | "x64", id?: string, version?: string, marker?: object}} [options]
 *   外层名字（不含 .app）、架构、Bundle ID、版本；marker 给出时写进 Contents/Resources/flower-desktop-build.json
 * @returns {Promise<string>} 应用路径
 */
export async function fakeMacApp(parent, options = {}) {
	const {
		name = "Flower Desktop",
		arch = "arm64",
		id = "com.silentflower.flower-desktop.preview",
		version = "0.1.22",
		marker,
	} = options;
	const app = join(parent, `${name}.app`);
	const contents = join(app, "Contents");
	await mkdir(join(contents, "MacOS"), { recursive: true });
	await writeFile(
		join(contents, "Info.plist"),
		plist({
			CFBundleDisplayName: "Flower Desktop",
			CFBundleExecutable: "Flower Desktop",
			CFBundleIconFile: "electron.icns",
			CFBundleIdentifier: id,
			CFBundleName: "Flower Desktop",
			CFBundleShortVersionString: version,
		}),
	);
	await writeFile(join(contents, "MacOS", "Flower Desktop"), machO(arch), { mode: 0o755 });
	for (const suffix of ["", " (GPU)", " (Renderer)", " (Plugin)"]) {
		const helper = `Flower Desktop Helper${suffix}`;
		const bundle = join(contents, "Frameworks", `${helper}.app`, "Contents");
		await mkdir(join(bundle, "MacOS"), { recursive: true });
		await writeFile(
			join(bundle, "Info.plist"),
			plist({
				CFBundleIdentifier: `${id}.helper`,
				CFBundleName: suffix ? helper : "Flower Desktop",
				CFBundleExecutable: helper,
			}),
		);
		await writeFile(join(bundle, "MacOS", helper), machO(arch), { mode: 0o755 });
	}
	const framework = join(contents, "Frameworks", "Electron Framework.framework");
	await mkdir(join(framework, "Versions", "A", "Resources"), { recursive: true });
	await writeFile(join(framework, "Versions", "A", "Electron Framework"), machO(arch), { mode: 0o755 });
	await writeFile(
		join(framework, "Versions", "A", "Resources", "Info.plist"),
		plist({ CFBundleName: "Electron Framework" }),
	);
	await symlink("A", join(framework, "Versions", "Current"));
	await symlink("Versions/Current/Electron Framework", join(framework, "Electron Framework"));
	await symlink("Versions/Current/Resources", join(framework, "Resources"));
	const resources = join(contents, "Resources");
	for (const locale of ["en.lproj", "zh_CN.lproj"]) await mkdir(join(resources, locale), { recursive: true });
	await writeFile(join(resources, "electron.icns"), "开源图标");
	await writeFile(join(resources, "app.asar"), "asar");
	const pty = join(resources, "app.asar.unpacked", "node_modules", "node-pty");
	await mkdir(pty, { recursive: true });
	await writeFile(join(pty, "spawn-helper"), machO(arch));
	await chmod(join(pty, "spawn-helper"), 0o755);
	if (marker) await writeFile(join(resources, "flower-desktop-build.json"), JSON.stringify(marker));
	return app;
}
