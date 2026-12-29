import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { Data, NtExecutable, NtExecutableResource, Resource } from "resedit";

/**
 * 给实际承载窗口的运行文件写入 Shell 图标和产品信息。开源打包（package-windows.mjs）与企业打包
 * （package-enterprise.mjs，换成企业的图标与产品名）共用。
 * @param {string} source 运行文件（已校验发行包里的 electron.exe，或开源载荷里的 Flower Desktop.exe）
 * @param {string} target 写出的运行文件（可与 source 相同）
 * @param {{icon: string, product: string, version: string}} options 多尺寸图标、产品名与版本
 * @returns {Promise<void>} 生成完成
 */
export async function writeRuntime(source, target, { icon, product, version }) {
	const exe = NtExecutable.from(await readFile(source));
	const resources = NtExecutableResource.from(exe);
	const groups = Resource.IconGroupEntry.fromEntries(resources.entries);
	assert.equal(groups.length, 1, "运行文件的主图标组异常");
	const icons = Data.IconFile.from(await readFile(icon)).icons.map(({ data }) => data);
	Resource.IconGroupEntry.replaceIconsForResource(resources.entries, groups[0].id, groups[0].lang, icons);
	const [info] = Resource.VersionInfo.fromEntries(resources.entries);
	assert(info, "运行文件缺少版本资源");
	// PE 的数字版本是四段，-N 当第四段；每段只容纳 16 位，完整产品版本始终写入显示字符串。
	const digits = version.replace("-", ".");
	if (digits.split(".").every((part) => Number(part) <= 65535)) info.setProductVersion(digits);
	// 可执行文件名不随企业产品名变（启动器与更新安装按它找程序），OriginalFilename 保持一致。
	for (const language of info.getAllLanguagesForStringValues()) {
		info.setStringValues(language, {
			ProductName: product,
			FileDescription: product,
			CompanyName: "SilentFlower",
			OriginalFilename: "Flower Desktop.exe",
			InternalName: product,
			ProductVersion: version,
		});
	}
	info.outputToResourceEntries(resources.entries);
	resources.outputResource(exe);
	await writeFile(target, Buffer.from(exe.generate()));
}
