import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { launchDesktop } from "./desktop-harness.mjs";

/**
 * 启动真实 Main，放一个随安装包提供的扩展。
 * @param {object} context 测试上下文 @param {object} fields 清单里另加的字段 @param {string} main 主进程入口
 * @param {object} [mac] macOS 替身的授权状态，给出时按 macOS 启动 @returns {Promise<object>} 桌面替身
 */
async function start(context, fields, main = "export function activate() {}", mac) {
	const root = await mkdtemp(join(tmpdir(), "flower-microphone-"));
	const home = join(root, "extensions", "voice-demo");
	await mkdir(home, { recursive: true });
	await writeFile(
		join(home, "flower-plugin.json"),
		JSON.stringify({ id: "voice-demo", name: "语音", version: "1.0.0", flower: "1.0", main: "main.mjs", ...fields }),
	);
	await writeFile(join(home, "main.mjs"), main);
	process.env.FLOWER_EXTENSIONS_DIR = join(root, "extensions");
	// 替身只在给了操作电脑的驱动时才换平台。
	const desktop = await launchDesktop(root, mac ? { mac, computer: async () => ({}) } : {});
	context.after(async () => {
		delete process.env.FLOWER_EXTENSIONS_DIR;
		await desktop.close();
		await rm(root, { recursive: true, force: true });
	});
	await desktop.state((state) => state.ready);
	return desktop;
}
const audio = { isMainFrame: true, mediaTypes: ["audio"] };

test("随包扩展声明了麦克风：只放行主文档的只要声音请求，其余权限照旧拒绝", { timeout: 30000 }, async (context) => {
	const desktop = await start(context, { microphone: true });
	assert.equal(await desktop.permission("media", audio), true);
	for (const [name, permission, details, contents] of [
		["带摄像头", "media", { isMainFrame: true, mediaTypes: ["audio", "video"] }],
		["只要摄像头", "media", { isMainFrame: true, mediaTypes: ["video"] }],
		["没写种类", "media", { isMainFrame: true }],
		["没有详情", "media", undefined],
		["子页面", "media", { ...audio, isMainFrame: false }],
		["别的窗口", "media", audio, {}],
		["通知", "notifications", audio],
		["剪贴板", "clipboard-read", audio],
	])
		assert.equal(await desktop.permission(permission, details, contents), false, name);
});

test("没有扩展声明麦克风，或声明的扩展激活失败时一律拒绝", { timeout: 60000 }, async (context) => {
	const silent = await start(context, {});
	assert.equal(await silent.permission("media", audio), false);
	const broken = await start(context, { microphone: true }, 'export function activate() { throw new Error("坏了"); }');
	assert.equal(await broken.permission("media", audio), false);
});

test("macOS 另要系统同意；等待时页面换了就不放行", { timeout: 60000 }, async (context) => {
	const mac = { access: false, screen: "denied", asked: [], microphone: true };
	const desktop = await start(context, { microphone: true }, undefined, mac);
	assert.equal(await desktop.permission("media", audio), true);
	assert.deepEqual(mac.asked, ["microphone"]);
	mac.microphone = false;
	assert.equal(await desktop.permission("media", audio), false);
	mac.microphone = true;
	const frame = desktop.window.webContents.mainFrame;
	const waiting = desktop.permission("media", audio);
	desktop.window.webContents.mainFrame = { url: "file:///other.html" };
	assert.equal(await waiting, false);
	desktop.window.webContents.mainFrame = frame;
});
