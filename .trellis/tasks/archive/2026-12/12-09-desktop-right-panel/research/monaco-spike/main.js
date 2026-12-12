// 验证 Monaco AMD 构建在 Electron 45、file:// 与工作台同款 CSP 下能否加载，记录控制台与 CSP 拦截。
const { app, BrowserWindow } = require("electron");
const { writeFileSync } = require("node:fs");
const { join } = require("node:path");
const out = process.argv.find((a) => a.startsWith("--out="))?.slice(6) ?? join(__dirname, "..", "out");
const log = [];
app.whenReady().then(async () => {
	const win = new BrowserWindow({ width: 1180, height: 820, show: true, webPreferences: { sandbox: true, contextIsolation: true } });
	win.webContents.on("console-message", (e) => log.push(`${e.level}: ${e.message}`));
	const finish = async () => {
		writeFileSync(join(out, "log.json"), JSON.stringify(log, null, 1));
		app.quit();
	};
	setTimeout(finish, 40000);
	win.webContents.on("console-message", async (e) => {
		if (!String(e.message).startsWith("SHOT ")) return;
		const name = e.message.slice(5);
		const image = await win.webContents.capturePage();
		writeFileSync(join(out, `${name}.png`), image.toPNG());
		await win.webContents.executeJavaScript(`window.shotDone && window.shotDone(${JSON.stringify(name)})`);
		if (name === "last") finish();
	});
	await win.loadFile(join(__dirname, "index.html"));
});
