import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { createWebRenderer } from "../workbench/web-render.mjs";

/** 假窗口：记下创建参数；loadURL 按网址回放跨网站跳转或加载完成，取 HTML 时返回带网址的正文。 */
function windows() {
	const created = [];
	class BrowserWindow {
		constructor(options) {
			this.options = options;
			this.destroyed = false;
			const contents = Object.assign(new EventEmitter(), {
				url: "",
				setAudioMuted() {},
				setWindowOpenHandler(handler) {
					contents.openHandler = handler;
				},
				getURL: () => contents.url,
				executeJavaScript: async () => `<html><body>${contents.url} 的正文</body></html>`,
				async loadURL(url) {
					// 一直加载不完，用来在渲染途中停下。
					if (url.includes("/hang")) return;
					if (url.includes("/away")) {
						const event = { url: "https://other.example/", isMainFrame: true, preventDefault() {} };
						contents.emit("will-redirect", event);
						return;
					}
					contents.url = url;
					contents.emit("did-finish-load");
				},
			});
			this.webContents = contents;
			created.push(this);
		}
		destroy() {
			assert.equal(this.destroyed, false, "窗口只销毁一次");
			this.destroyed = true;
		}
		isDestroyed() {
			return this.destroyed;
		}
	}
	return { BrowserWindow, created };
}

test("脚本渲染：在右栏浏览器的分区里打开、不弹窗、不清空存储，跨网站跳转交回审批，等分区时取消不开窗口，清除浏览数据前停下进行中的渲染", async () => {
	const { BrowserWindow, created } = windows();
	const cleared = [];
	const partition = { clearStorageData: async () => cleared.push("storage") };
	let waiting = Promise.resolve(partition);
	const renderer = createWebRenderer({ BrowserWindow }, () => waiting);
	// 代理随浏览器分区由宿主同步，渲染器不再自己设。
	assert.equal(renderer.setProxy, undefined);

	const page = await renderer.render("https://example.com/app");
	assert.deepEqual(page, {
		url: "https://example.com/app",
		html: "<html><body>https://example.com/app 的正文</body></html>",
	});
	const [window] = created;
	assert.equal(window.options.show, false);
	assert.equal(window.options.webPreferences.session, partition);
	assert.equal(window.options.webPreferences.disableDialogs, true);
	assert.equal(window.options.webPreferences.sandbox, true);
	assert.deepEqual(window.webContents.openHandler(), { action: "deny" });
	assert.ok(window.destroyed);
	// 用户在右栏的登录留在分区里，渲染结束后不清空。
	assert.deepEqual(cleared, []);

	assert.deepEqual(await renderer.render("https://example.com/away"), { redirect: "https://other.example/" });

	// 正在清除浏览数据：等分区期间取消，不开窗口，也不占着并发名额。
	const clearing = Promise.withResolvers();
	waiting = clearing.promise;
	const controller = new AbortController();
	const pending = renderer.render("https://example.com/app", controller.signal);
	controller.abort(new Error("已取消"));
	clearing.resolve(partition);
	await assert.rejects(pending, /已取消/);
	assert.equal(created.length, 2);
	await Promise.all([renderer.render("https://example.com/a"), renderer.render("https://example.com/b")]);
	assert.equal(created.length, 4);

	// 清除浏览数据前停下：进行中的渲染立即失败、窗口当场关掉；之后的渲染照常。
	const hanging = renderer.render("https://example.com/hang");
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(created.length, 5);
	renderer.stop();
	assert.equal(created[4].destroyed, true);
	await assert.rejects(hanging, /浏览数据已清除，请重新读取网页/);
	assert.equal((await renderer.render("https://example.com/c")).url, "https://example.com/c");
});
