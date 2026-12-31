import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createDesktopUpdater, desktopUpdateChannel, electronReleaseFetch } from "../workbench/desktop-update.mjs";
import { launchDesktop } from "./desktop-harness.mjs";

const archive = Buffer.alloc(160, 1);
const manifest = {
	product: "Flower Desktop",
	platform: "win32-x64",
	channel: "qa",
	version: "1.0.1",
	download: "Flower-Desktop-1.0.1-win32-x64.zip",
	size: archive.length,
	sha256: createHash("sha256").update(archive).digest("hex"),
	notes: "中文版本说明",
};

async function host(t, config, overrides = {}, current = "1.0.0") {
	const directory = await mkdtemp(join(tmpdir(), "flower-update-"));
	t.after(() => rm(directory, { force: true, recursive: true }));
	const phases = [];
	const staged = [];
	const handoff = [];
	const profile = join(directory, "隔离资料");
	const installation = { root: directory, version: current, channel: config.id };
	const launch = (options = {}) => {
		const updater = createDesktopUpdater({
			available: true,
			config,
			version: installation.version,
			executable: join(directory, "Flower Desktop.exe"),
			userData: profile,
			directory,
			findInstallation: async () => installation,
			busy: () => false,
			notify: () => phases.push(updater.state()),
			stage: async (root, zip, candidate) => {
				assert.equal(root, installation);
				assert.deepEqual(await readFile(zip), archive);
				staged.push(candidate.version);
			},
			startInstall: async (root, candidate, plan) => {
				assert.equal(root, installation);
				handoff.push({ version: candidate.version, ...plan });
			},
			storage: {
				isEncryptionAvailable: () => true,
				encryptString: (s) => Buffer.from(s),
				decryptString: (b) => b.toString(),
			},
			...overrides,
			...options,
		});
		t.after(updater.stop);
		return updater;
	};
	return { launch, phases, staged, handoff, profile, directory };
}

async function serve(t, serveRequest) {
	const server = createServer(serveRequest);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => new Promise((resolve) => server.close(resolve)));
	return desktopUpdateChannel({
		id: "qa",
		manifestUrl: `http://127.0.0.1:${server.address().port}/flower-desktop-update.json`,
	});
}

test("正式包绑定 Flower 稳定 Release，仅允许受信的 GitHub 附件跳转", async (t) => {
	const config = desktopUpdateChannel({ id: "stable", manifestUrl: "https://example.org/fake.json" });
	assert.equal(
		config.url.href,
		"https://github.com/SilentFlower/flower/releases/download/flower-desktop-stable/flower-desktop-update.json",
	);
	for (const url of [
		"http://example.org:9090/flower-desktop-update.json",
		"http://127.0.0.1:9090/wrong.json",
		"http://127.0.0.1:9090/flower-desktop-update.json?source=other",
	]) {
		assert.throws(() => desktopUpdateChannel({ id: "qa", manifestUrl: url }), /频道/);
	}
	const calls = [];
	const { launch } = await host(t, config);
	const asset =
		"https://release-assets.githubusercontent.com/github-production-release-asset/flower/manifest?signature=fixture";
	let redirect = "http://127.0.0.1:9090/flower-desktop-update.json";
	const updater = launch({
		fetcher: async (url, options) => {
			calls.push(url.href);
			assert.equal(options.redirect, "manual");
			assert.equal(options.credentials, "omit");
			if (url.href === config.url.href) return Response.redirect(redirect);
			if (url.href === asset) return Response.json({ ...manifest, channel: "stable" });
			assert.equal(url.href, new URL(manifest.download, config.url).href);
			return new Response(archive);
		},
	});
	assert.match((await updater.check()).error, /信任/);
	assert.deepEqual(calls, [config.url.href]);
	redirect = asset;
	assert.equal((await updater.check()).phase, "ready");
	assert.deepEqual(calls, [config.url.href, config.url.href, asset, new URL(manifest.download, config.url).href]);
});

test("企业频道：策略里的 https 清单要写明这个企业包，只跟随同源的 HTTPS 跳转；暂缓安装的回执保留企业标识，重启后照样核对", async (t) => {
	const manifestUrl = "https://updates.example.com/office/flower-desktop-update.json";
	const config = desktopUpdateChannel({ id: "enterprise", manifestUrl, appId: "example.office" });
	assert.deepEqual([config.id, config.url.href, config.appId], ["enterprise", manifestUrl, "example.office"]);
	for (const url of [
		"http://updates.example.com/office/flower-desktop-update.json",
		"https://user:secret@updates.example.com/office/flower-desktop-update.json",
		"https://updates.example.com/office/feed.json",
		"https://updates.example.com/office/flower-desktop-update.json?token=1",
	])
		assert.throws(() => desktopUpdateChannel({ id: "enterprise", manifestUrl: url, appId: "example.office" }), /频道/);
	assert.throws(() => desktopUpdateChannel({ id: "enterprise", manifestUrl, appId: "" }), /频道/);
	const mirror = "https://updates.example.com/mirror/flower-desktop-update.json";
	const { launch, staged } = await host(t, config);
	let body = { ...manifest, channel: "enterprise", enterprise: "other.office" };
	let redirect;
	const fetcher = async (url) => {
		if (url.href === config.url.href) return redirect ? Response.redirect(redirect) : Response.json(body);
		if (url.href === mirror) return Response.json(body);
		assert.equal(url.href, new URL(manifest.download, config.url).href, "制品按清单地址解析，同源");
		return new Response(archive);
	};
	const updater = launch({ fetcher });
	assert.match((await updater.check()).error, /清单/, "别的企业包的清单不认");
	body = { ...manifest, channel: "enterprise" };
	assert.match((await updater.check()).error, /清单/, "没写企业标识的清单不认");
	body = { ...manifest, channel: "enterprise", enterprise: "example.office" };
	redirect = "https://cdn.example.net/office/flower-desktop-update.json";
	assert.match((await updater.check()).error, /信任/, "跨源跳转不跟");
	redirect = mirror;
	assert.equal((await updater.check()).phase, "ready");
	assert.deepEqual(staged, ["1.0.1"]);
	await updater.schedule(true);
	// 重启后从加密回执恢复：回执里带着企业标识，按同样的规则核对通过。
	const reopened = launch({ fetcher });
	await reopened.check();
	assert.equal(reopened.state().phase, "ready");
	assert.deepEqual(staged, ["1.0.1", "1.0.1"]);
	assert.equal(reopened.wantsInstall(), true);
});

test("企业 Mac 频道：读策略地址同目录下按芯片命名的清单，清单与更新包都要是这个平台的；回执恢复照样核对", async (t) => {
	const manifestUrl = "https://updates.example.com/office/flower-desktop-update.json";
	const config = desktopUpdateChannel({
		id: "enterprise",
		manifestUrl,
		appId: "example.office",
		platform: "darwin-arm64",
	});
	assert.equal(config.url.href, "https://updates.example.com/office/flower-desktop-update-darwin-arm64.json");
	assert.equal(config.platform, "darwin-arm64");
	assert.equal(
		desktopUpdateChannel({ id: "enterprise", manifestUrl, appId: "example.office", platform: "win32-x64" }).url.href,
		manifestUrl,
		"Windows 仍读策略地址本身",
	);
	assert.throws(
		() => desktopUpdateChannel({ id: "enterprise", manifestUrl, appId: "example.office", platform: "linux-x64" }),
		/频道/,
	);
	const mac = {
		...manifest,
		channel: "enterprise",
		enterprise: "example.office",
		platform: "darwin-arm64",
		download: "Flower-Desktop-1.0.1-darwin-arm64.zip",
	};
	let body = { ...mac, platform: "win32-x64", download: manifest.download };
	const fetcher = async (url) => {
		if (url.href === config.url.href) return Response.json(body);
		assert.equal(url.href, new URL(mac.download, config.url).href);
		return new Response(archive);
	};
	const { launch, staged } = await host(t, config);
	const updater = launch({ fetcher });
	assert.match((await updater.check()).error, /清单/, "Windows 的清单不认");
	body = { ...mac, platform: "darwin-x64", download: "Flower-Desktop-1.0.1-darwin-x64.zip" };
	assert.match((await updater.check()).error, /清单/, "另一种芯片的清单不认");
	body = { ...mac, download: "Flower-Desktop-1.0.1-win32-x64.zip" };
	assert.match((await updater.check()).error, /清单/, "包名与平台对不上不认");
	body = mac;
	assert.equal((await updater.check()).phase, "ready");
	await updater.schedule(true);
	const reopened = launch({ fetcher });
	await reopened.check();
	assert.equal(reopened.state().phase, "ready");
	assert.deepEqual(staged, ["1.0.1", "1.0.1"]);
	assert.equal(reopened.wantsInstall(), true, "退出时安装的安排从回执恢复，不是重新下载");
	// 更新后换了加密的存法，上一版写的回执解不开：不报错，照常重新检查。
	const phases = [];
	const changed = launch({
		fetcher,
		notify: () => phases.push(changed.state().phase),
		storage: {
			isEncryptionAvailable: () => true,
			encryptString: (text) => Buffer.from(`新${text}`),
			decryptString() {
				throw new Error("解不开");
			},
		},
	});
	assert.equal((await changed.check()).phase, "ready");
	assert.ok(!phases.includes("error"), phases.join("、"));
});

test("认出了安装却换不了时不检查更新，更新页显示原因", async (t) => {
	const config = desktopUpdateChannel({
		id: "enterprise",
		manifestUrl: "https://updates.example.com/office/flower-desktop-update.json",
		appId: "example.office",
		platform: "darwin-x64",
	});
	const { launch } = await host(t, config);
	const updater = launch({
		findInstallation: async () => ({ unavailable: "请先把示例拖进「应用程序」文件夹，再从那里打开。" }),
		fetcher: async () => assert.fail("换不了时不联网"),
	});
	const state = await updater.check();
	assert.equal(state.phase, "unavailable");
	assert.match(state.error, /拖进「应用程序」/);
	assert.equal(updater.wantsInstall(), false);
});

test("企业构建号：开源版本相同时比构建号，旧的与相同的不下载；缓存清理认带构建号的更新包", async (t) => {
	const config = desktopUpdateChannel({
		id: "enterprise",
		manifestUrl: "https://updates.example.com/office/flower-desktop-update.json",
		appId: "example.office",
	});
	let body;
	let downloads = 0;
	const fetcher = async (url) => {
		if (url.href === config.url.href) return Response.json(body);
		downloads++;
		return new Response(archive);
	};
	const rebuilt = (version) => ({
		...manifest,
		channel: "enterprise",
		enterprise: "example.office",
		version,
		download: `Flower-Desktop-${version}-win32-x64.zip`,
	});
	const first = await host(t, config);
	body = rebuilt("1.0.0-2");
	const updater = first.launch({ fetcher });
	assert.equal((await updater.check()).phase, "ready", "1.0.0 → 1.0.0-2");
	assert.deepEqual(first.staged, ["1.0.0-2"]);
	await updater.schedule(true);
	// 重启后从加密回执恢复：带构建号的版本按同样的比较认作更新，沿用缓存的更新包、仍在退出时安装（恢复失败会重新下载、不再安排安装）。
	const reopened = first.launch({ fetcher });
	await reopened.check();
	assert.equal(reopened.state().phase, "ready");
	assert.deepEqual(first.staged, ["1.0.0-2", "1.0.0-2"]);
	assert.equal(reopened.wantsInstall(), true);
	assert.equal(downloads, 1);

	const second = await host(t, config, {}, "1.0.0-3");
	const current = second.launch({ fetcher });
	assert.equal(current.state().currentVersion, "1.0.0-3");
	const stale = join(second.directory, "updates", `1.0.0-2-${manifest.sha256}.zip`);
	await mkdir(join(second.directory, "updates"), { recursive: true });
	await writeFile(stale, archive);
	for (const version of ["1.0.0-2", "1.0.0", "1.0.0-3"]) {
		body = rebuilt(version);
		assert.equal((await current.check()).phase, "current", version);
	}
	await assert.rejects(lstat(stale), { code: "ENOENT" }, "用不上的带构建号更新包清掉");
	body = rebuilt("1.0.0-1");
	assert.match((await current.check()).error, /清单/, "构建号 1 无效");
	body = rebuilt("1.0.1");
	assert.equal((await current.check()).phase, "ready", "开源版本更新时不看构建号");
	assert.deepEqual(second.staged, ["1.0.1"]);
});

test("正式清单尚未发布显示中立状态，区分失联和制品缺失", async (t) => {
	const config = desktopUpdateChannel();
	const { launch } = await host(t, config);
	let mode = "unpublished";
	const requests = [];
	const updater = launch({
		fetcher: async (url) => {
			requests.push(url.href);
			if (mode === "offline") throw new Error("连接失败");
			if (mode === "published" && url.href.endsWith(".zip")) return new Response(archive);
			if (mode === "unpublished" || url.href !== config.url.href) return new Response(null, { status: 404 });
			return Response.json({ ...manifest, channel: "stable" });
		},
	});
	const unpublished = await updater.check();
	assert.equal(unpublished.phase, "unpublished");
	assert.equal(unpublished.error, undefined);
	assert.equal(unpublished.canRestart, false);
	assert.deepEqual(requests, [config.url.href]);
	mode = "offline";
	assert.match((await updater.check()).error, /无法连接/);
	mode = "assetMissing";
	assert.match((await updater.check()).error, /制品暂时不可用/);
	// 发布器换清单时会短暂取不到：已备好的更新与退出时安装的安排都留着。
	mode = "published";
	assert.equal((await updater.check()).phase, "ready");
	await updater.schedule(true);
	mode = "unpublished";
	const kept = await updater.check();
	assert.deepEqual([kept.phase, kept.version, kept.scheduled], ["ready", "1.0.1", true]);
	assert.equal(updater.wantsInstall(), true);
});

test("系统代理传输暴露手动跳转和续传响应，超时会取消请求", async () => {
	let mode = "redirect";
	const events = [];
	const fetcher = electronReleaseFetch((options) => {
		assert.equal(options.credentials, "omit");
		assert.equal(options.redirect, "manual");
		const request = new EventEmitter();
		request.setHeader = (name, value) => events.push({ name, value });
		request.abort = () => {
			events.push("abort");
			request.emit("close");
		};
		request.end = () => {
			if (mode === "redirect") {
				request.emit("redirect", 302, "GET", "https://example.org/asset");
				request.emit("error", new Error("Electron 取消未跟随的跳转"));
				request.emit("close");
			}
			if (mode === "range") {
				const body = Readable.from([archive.subarray(55)]);
				body.statusCode = 206;
				body.headers = { "content-range": "bytes 55-159/160" };
				request.emit("response", body);
				body.once("end", () => request.emit("close"));
			}
		};
		return request;
	});
	const url = desktopUpdateChannel().url;
	const signal = new AbortController();
	const redirect = await fetcher(url, { headers: {}, signal: signal.signal });
	assert.equal(redirect.status, 302);
	assert.equal(redirect.headers.get("location"), "https://example.org/asset");
	mode = "range";
	const range = await fetcher(url, { headers: { range: "bytes=55-" }, signal: signal.signal });
	assert.equal(range.status, 206);
	assert.equal(range.headers.get("content-range"), "bytes 55-159/160");
	assert.deepEqual(Buffer.from(await range.arrayBuffer()), archive.subarray(55));
	mode = "hold";
	const held = fetcher(url, { headers: {}, signal: signal.signal });
	signal.abort();
	await assert.rejects(held, { name: "AbortError" });
	assert.deepEqual(events, [{ name: "range", value: "bytes=55-" }, "abort"]);
});

test("真实回环断线后重新启动续传，只有实际退出才触发安排的完整更新", async (t) => {
	const ranges = [];
	const fragmentStored = Promise.withResolvers();
	const config = await serve(t, (req, res) => {
		if (req.url === "/flower-desktop-update.json") return res.end(JSON.stringify(manifest));
		assert.equal(req.url, `/${manifest.download}`);
		ranges.push(req.headers.range);
		if (ranges.length === 1) {
			res.setHeader("Content-Length", archive.length);
			res.write(archive.subarray(0, 55));
			// 等主进程落盘后才断线，避免慢机器还未收到第一段就被夹具关闭。
			const fallback = setTimeout(() => res.destroy(), 5000).unref();
			void fragmentStored.promise.then(() => {
				clearTimeout(fallback);
				res.destroy();
			});
			return;
		}
		assert.equal(req.headers.range, "bytes=55-");
		res.writeHead(206, { "Content-Range": "bytes 55-159/160" });
		res.end(archive.subarray(55));
	});
	const { launch, phases, staged, handoff, profile } = await host(t, config);
	const first = launch({
		notify: () => {
			if (first.state().received === 55) fragmentStored.resolve();
		},
	});
	assert.equal((await first.check()).phase, "error");
	assert.equal(first.state().received, 55);
	first.stop();
	let busy = true;
	const second = launch({ busy: () => busy });
	assert.equal((await second.check()).phase, "ready");
	assert.deepEqual(ranges, [undefined, "bytes=55-"]);
	assert.ok(phases.some(({ phase, received }) => phase === "downloading" && received === 55));
	assert.equal(second.state().notes, manifest.notes);
	assert.equal(second.state().canRestart, false);
	assert.throws(() => second.restart(), /正在处理/);
	assert.equal(second.wantsInstall(), false);
	await second.schedule(true);
	assert.equal(second.wantsInstall(), true);
	await second.schedule(false);
	assert.equal(second.wantsInstall(), false);
	await second.schedule(true);
	assert.deepEqual(handoff, []);
	second.stop();
	busy = false;
	const third = launch();
	assert.equal((await third.check()).scheduled, true);
	assert.deepEqual(staged, ["1.0.1", "1.0.1"]);
	assert.deepEqual(handoff, []);
	await third.onQuit();
	assert.deepEqual(handoff, [{ version: "1.0.1", restart: false, userData: profile }]);
});

test("失败清单、摘要、降级及退出取消均保留当前版", async (t) => {
	let published = { ...manifest, channel: "stable" };
	let archiveRequests = 0;
	const config = await serve(t, (req, res) => {
		if (req.url === "/flower-desktop-update.json") return res.end(JSON.stringify(published));
		archiveRequests++;
		res.end(archive);
	});
	const { launch, handoff, profile } = await host(t, config);
	const updater = launch();
	for (const invalid of [
		{ channel: "stable" },
		{ platform: "linux" },
		{ download: "../arbitrary.zip" },
		{ version: "1.0.1\n", download: "Flower-Desktop-1.0.1\n-win32-x64.zip" },
		{ sha256: `${manifest.sha256}\n` },
	]) {
		published = { ...manifest, ...invalid };
		assert.match((await updater.check()).error, /清单/);
	}
	published = { ...manifest, version: "0.9.9", download: "Flower-Desktop-0.9.9-win32-x64.zip" };
	assert.equal((await updater.check()).phase, "current");
	assert.equal(archiveRequests, 0);
	published = { ...manifest, sha256: "0".repeat(64) };
	assert.match((await updater.check()).error, /SHA-256/);
	assert.equal(updater.wantsInstall(), false);
	published = manifest;
	assert.equal((await updater.check()).phase, "ready");
	assert.equal(updater.restart().phase, "installing");
	updater.cancelRestart();
	assert.equal(updater.wantsInstall(), false);
	assert.deepEqual(handoff, []);
	assert.equal(updater.restart().phase, "installing");
	await updater.onQuit();
	assert.deepEqual(handoff, [{ version: "1.0.1", restart: true, userData: profile }]);
});

test("检查有了结果才清理旧版本，不拖住检查；要装的新版等清理结束再放进去，没查成时不清", async (t) => {
	let online = "1.0.0";
	let broken = true;
	const config = await serve(t, (request, response) => {
		if (broken) return response.writeHead(500).end();
		if (request.url.endsWith(".zip")) return response.end(archive);
		response.end(JSON.stringify({ ...manifest, version: online, download: `Flower-Desktop-${online}-win32-x64.zip` }));
	});
	const steps = [];
	let finish;
	const { launch } = await host(t, config, {
		prune: (installation, ready) => {
			steps.push(["prune", installation.version, ready]);
			return new Promise((resolve) => {
				finish = () => {
					steps.push(["pruned"]);
					resolve([]);
				};
			});
		},
		stage: async (_installation, _zip, candidate) => void steps.push(["stage", candidate.version]),
	});
	const updater = launch();
	assert.equal((await updater.check()).phase, "error");
	assert.deepEqual(steps, []);

	broken = false;
	assert.equal((await updater.check()).phase, "current", "清理没做完时检查已经有结果");
	await new Promise(setImmediate);
	assert.deepEqual(steps, [["prune", "1.0.0", undefined]]);

	online = "1.0.1";
	const next = updater.check();
	while (updater.state().received !== archive.length) await new Promise((resolve) => setTimeout(resolve, 5));
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(steps.length, 1, "清理结束前不放新版本");
	finish();
	assert.equal((await next).phase, "ready");
	await new Promise(setImmediate);
	assert.deepEqual(steps.slice(1), [["pruned"], ["stage", "1.0.1"], ["prune", "1.0.0", "1.0.1"]]);
	finish();
});

test("要换安装目录时改用同版本的安装程序：只下它一个，重启恢复后照样，退出时交给它；清单没带或不要时照常用更新包", async (t) => {
	const installer = Buffer.alloc(200, 7);
	const setup = {
		download: "示例办公-1.0.1-安装程序.exe",
		sha256: createHash("sha256").update(installer).digest("hex"),
		size: installer.length,
	};
	let online = { ...manifest, setup };
	const asked = [];
	let blocked = false;
	let silent = false;
	const config = await serve(t, (request, response) => {
		const name = decodeURIComponent(request.url.slice(1));
		if (name.endsWith(".json")) return response.end(JSON.stringify(online));
		asked.push(name);
		if (blocked && name === setup.download) return response.writeHead(403).end();
		if (silent && name === setup.download) return;
		response.end(name === setup.download ? installer : archive);
	});
	const calls = [];
	let wanted = true;
	let moved = false;
	const skipped = new Set();
	const relocation = {
		wants: (candidate) => wanted && Boolean(candidate.setup) && !skipped.has(candidate.version),
		skip: (version) => skipped.add(version),
		moved: async () => moved,
		stage: async (candidate, file) => {
			assert.deepEqual(await readFile(file), installer);
			calls.push(["stage", candidate.version]);
		},
		install: async (candidate, file, plan) => {
			assert.deepEqual(await readFile(file), installer);
			calls.push(["install", candidate.version, plan]);
		},
	};
	const { launch, staged, handoff } = await host(t, config, { relocation });
	const updater = launch();
	assert.equal((await updater.check()).phase, "ready");
	assert.equal(updater.state().size, installer.length);
	assert.deepEqual(asked, [setup.download]);
	assert.deepEqual(staged, [], "没有往旧目录放新版本");
	await updater.schedule(true);

	const reopened = launch();
	await reopened.check();
	assert.equal(reopened.state().phase, "ready");
	assert.deepEqual(asked, [setup.download], "恢复后不重下");
	await reopened.onQuit();
	assert.deepEqual(calls, [
		["stage", "1.0.1"],
		["stage", "1.0.1"],
		["install", "1.0.1", { restart: false }],
	]);
	assert.deepEqual(handoff, []);

	// 这一版没装成过（不再要）：备好的安装程序作废、不报错，改下更新包。
	wanted = false;
	const fallback = launch();
	assert.equal((await fallback.check()).phase, "ready");
	assert.equal(fallback.state().error, undefined);
	assert.deepEqual([asked.at(-1), staged], [manifest.download, ["1.0.1"]]);

	// 公司网络拦下安装程序：当次就改用更新包。
	wanted = true;
	blocked = true;
	const filtered = await host(t, config, { relocation });
	const around = filtered.launch();
	assert.equal((await around.check()).phase, "ready");
	assert.equal(around.state().size, archive.length);
	assert.deepEqual([...skipped], ["1.0.1"]);
	assert.deepEqual(filtered.staged, ["1.0.1"]);

	// 备好以后，新目录里的已经装好：旧应用不再装，也不再检查。
	moved = true;
	await around.schedule(true);
	await around.onQuit();
	assert.deepEqual(filtered.handoff, []);
	// 点的是重启：照样重新打开，由旧应用转去新的。
	const opened = [];
	moved = false;
	const restarting = filtered.launch({ relaunch: (options) => opened.push(options) });
	await restarting.check();
	restarting.restart();
	moved = true;
	await restarting.onQuit();
	assert.deepEqual([opened, filtered.handoff], [[{}], []]);
	const stale = filtered.launch();
	assert.deepEqual(
		[(await stale.check()).phase, stale.state().error],
		["unavailable", "新版已经装好，退出后重新打开就能用。"],
	);
	assert.equal(stale.wantsInstall(), false);
	moved = false;
	skipped.clear();
	blocked = false;

	// 网关对安装程序一直不给数据：等到超时，下一次检查改下更新包，不会每次都卡在这里。
	const timeout = AbortSignal.timeout;
	const expired = new AbortController();
	t.mock.method(AbortSignal, "timeout", (ms) => (ms > 60_000 ? expired.signal : timeout.call(AbortSignal, ms)));
	silent = true;
	const stuck = await host(t, config, { relocation });
	const waiting = stuck.launch();
	const first = waiting.check();
	while (asked.at(-1) !== setup.download) await delay(10);
	expired.abort(new Error("超时"));
	assert.equal((await first).phase, "error");
	t.mock.restoreAll();
	assert.equal((await waiting.check()).phase, "ready");
	assert.deepEqual(stuck.staged, ["1.0.1"]);
	skipped.clear();
	silent = false;

	// 写得不对的当没有，更新照常。
	wanted = true;
	for (const broken of [
		{ ...setup, download: "../外面.exe" },
		{ ...setup, download: "https://example.org/a.exe" },
		{ ...setup, sha256: "abc" },
		{ ...setup, size: 0 },
	]) {
		online = { ...manifest, setup: broken };
		const other = await host(t, config, { relocation });
		const next = other.launch();
		assert.equal((await next.check()).phase, "ready");
		assert.deepEqual(other.staged, ["1.0.1"]);
	}
});

test("回执解不开时，上次没装成的原因照样告诉用户", async (t) => {
	const config = await serve(t, (req, res) => {
		if (req.url === "/flower-desktop-update.json") return res.end(JSON.stringify(manifest));
		res.end(archive);
	});
	const { launch } = await host(t, config);
	const first = launch({
		startInstall: async () => {
			throw new Error("测试助手未准备好");
		},
	});
	await first.check();
	await first.schedule(true);
	await assert.rejects(first.onQuit(), /测试助手/);
	const errors = [];
	const changed = launch({
		notify: () => errors.push(changed.state().error),
		storage: {
			isEncryptionAvailable: () => true,
			encryptString: (text) => Buffer.from(text),
			decryptString() {
				throw new Error("解不开");
			},
		},
	});
	await changed.check();
	assert.ok(errors.some((text) => /上次更新未能交给启动器/.test(text)));
});

test("助手交接失败后恢复已准备版本并撤销旧的退出安排", async (t) => {
	const config = await serve(t, (req, res) => {
		if (req.url === "/flower-desktop-update.json") return res.end(JSON.stringify(manifest));
		res.end(archive);
	});
	const { launch, handoff } = await host(t, config);
	const first = launch({
		startInstall: async () => {
			throw new Error("测试助手未准备好");
		},
	});
	assert.equal((await first.check()).phase, "ready");
	await first.schedule(true);
	await assert.rejects(first.onQuit(), /测试助手/);
	const reopened = launch();
	await reopened.check();
	assert.equal(reopened.state().phase, "ready");
	assert.match(reopened.state().error, /上次更新未能交给启动器/);
	assert.equal(reopened.wantsInstall(), false);
	await reopened.onQuit();
	assert.deepEqual(handoff, []);
});

/** 两个渠道各一份清单的回环下载源；versions 可随时改，hold 为真时制品请求停住不回。 */
async function tracks(t, versions) {
	const requests = [];
	const waiting = [];
	const release = () => {
		for (const send of waiting.splice(0)) send();
	};
	const source = { versions, requests, hold: false, release };
	source.config = await serve(t, (request, response) => {
		requests.push(request.url);
		const track = request.url.startsWith("/beta/") ? "beta" : "stable";
		const version = source.versions[track];
		if (request.url.endsWith(".json")) {
			if (request.url.includes("changelog"))
				return response.end(JSON.stringify({ product: "Flower Desktop", versions: [] }));
			if (!version) return response.writeHead(404).end();
			const download = `Flower-Desktop-${version}-win32-x64.zip`;
			return response.end(JSON.stringify({ ...manifest, version, download, notes: track }));
		}
		if (!source.hold) return response.end(archive);
		waiting.push(() => response.end(archive));
	});
	t.after(source.release);
	return source;
}
const settled = async (updater, check) => {
	const deadline = Date.now() + 5000;
	while (!check(updater.state())) {
		assert(Date.now() < deadline, `状态没有到位：${JSON.stringify(updater.state())}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	return updater.state();
};

test("更新渠道：缺省稳定版；切到测试版立即检查并记住，切回后留在当前版本并说明，稳定版追上后照常更新", async (t) => {
	const source = await tracks(t, { stable: "1.0.0" });
	const logs = [];
	const host1 = await host(t, source.config, { changelog: async (data) => logs.push(data) });
	const updater = host1.launch();
	assert.deepEqual([updater.state().track, updater.state().tracks], ["stable", ["stable", "beta"]]);
	assert.equal((await updater.check()).phase, "current");
	assert.equal(logs.length, 1, "每次检查后另取更新日志");
	assert(updater.state().checkedAt > 0);

	updater.setTrack("beta");
	assert.equal((await settled(updater, ({ phase }) => phase === "unpublished")).track, "beta", "测试版还没有发布");
	source.versions = { stable: "1.0.0", beta: "1.0.3" };
	const ready = await updater.check();
	assert.deepEqual([ready.phase, ready.version, ready.notes], ["ready", "1.0.3", "beta"]);
	assert(source.requests.includes("/beta/Flower-Desktop-1.0.3-win32-x64.zip"));
	assert.equal(host1.launch().state().track, "beta", "重启后仍是测试版");

	// 装上 1.0.3 后切回稳定版：不降级，写明稳定版到哪了。
	const installed = await host(t, source.config, {}, "1.0.3");
	const after = installed.launch();
	after.setTrack("beta");
	await settled(after, ({ phase }) => phase === "current");
	assert.equal(after.state().ahead, undefined);
	after.setTrack("stable");
	assert.equal((await settled(after, ({ phase }) => phase === "current")).ahead, "1.0.0");
	source.versions.stable = "1.0.4";
	const next = await after.check();
	assert.deepEqual([next.phase, next.version, next.ahead], ["ready", "1.0.4", undefined]);

	assert.throws(() => after.setTrack("nightly"), /不支持切换/);
	const plain = await host(t, { ...source.config, beta: undefined });
	assert.equal(plain.launch().state().tracks, undefined, "没有测试版清单时没得选");
	assert.throws(() => plain.launch().setTrack("beta"), /不支持切换/);
});

test("装回稳定版：点了才下载更低的版本，备好后由用户重启；不留回执、不能等退出时装，再检查也保持", async (t) => {
	const source = await tracks(t, { stable: "1.0.0", beta: "1.0.3" });
	let working = false;
	const relaunch = () => {};
	const { launch, handoff, staged, phases, directory } = await host(
		t,
		source.config,
		{ busy: () => working, relaunch },
		"1.0.3",
	);
	const updater = launch();
	assert.throws(() => updater.returnToStable(), /不需要装回/, "还没查过，不知道稳定版是哪一版");
	assert.equal((await updater.check()).ahead, "1.0.0");
	assert.deepEqual(staged, [], "没点之前不下载");

	assert.equal(updater.returnToStable().phase, "checking");
	const ready = await settled(updater, ({ phase }) => phase === "ready");
	assert.deepEqual([ready.version, ready.returning, ready.ahead, staged], ["1.0.0", true, "1.0.0", ["1.0.0"]]);
	assert(phases.some(({ phase, returning }) => phase === "downloading" && returning));
	// 退回只在这一次运行里有效：没有回执，也不能安排退出时安装；用户主动退出不会顺带换版。
	await assert.rejects(lstat(join(directory, "updates", "ready.json")), /ENOENT/);
	await assert.rejects(updater.schedule(true), /现在重启/);
	assert.equal(updater.wantsInstall(), false);
	assert.equal((await launch().check()).phase, "current", "重新打开还是当前版本");

	// 后台定时检查不会把备好的撤掉，也不重新下载。
	const again = await updater.check();
	assert.deepEqual([again.phase, again.returning, staged.length], ["ready", true, 1]);
	working = true;
	assert.throws(() => updater.restart(), /有任务正在处理/);
	working = false;
	updater.restart();
	updater.cancelRestart();
	assert.equal(updater.state().phase, "ready", "关窗时点了取消，还能再点");
	updater.restart();
	await updater.onQuit();
	assert.deepEqual(handoff, [{ version: "1.0.0", restart: true, userData: join(directory, "隔离资料"), relaunch }]);
});

test("换到稳定版时选了现在装回：查完直接下载备好；紧接着又换渠道时，这个选择不带到别的渠道", async (t) => {
	const source = await tracks(t, { stable: "1.0.0", beta: "1.0.2" });
	const { launch, staged } = await host(t, source.config, {}, "1.0.3");
	const updater = launch();
	updater.setTrack("beta");
	assert.equal((await settled(updater, ({ phase }) => phase === "current")).ahead, "1.0.2");
	updater.setTrack("stable", true);
	const ready = await settled(updater, ({ phase }) => phase === "ready");
	assert.deepEqual([ready.version, ready.returning, ready.track, staged], ["1.0.0", true, "stable", ["1.0.0"]]);

	updater.setTrack("beta");
	await settled(updater, ({ phase }) => phase === "current");
	updater.setTrack("stable", true);
	updater.setTrack("beta");
	const back = await settled(updater, ({ phase, track }) => track === "beta" && phase === "current");
	assert.deepEqual([back.returning, back.ahead, staged], [undefined, "1.0.2", ["1.0.0"]], "没有去装更低的测试版");
});

test("备好装回后稳定版换了：旧的那个不能再装，新的下载失败也不退回去；稳定版追上时按普通更新", async (t) => {
	const source = await tracks(t, { stable: "1.0.0", beta: "1.0.3" });
	let broken = false;
	const { launch } = await host(
		t,
		source.config,
		{
			stage: async () => {
				if (broken) throw new Error("更新包 SHA-256 校验失败。");
			},
		},
		"1.0.3",
	);
	const updater = launch();
	const prepare = async () => {
		await updater.check();
		updater.returnToStable();
		await settled(updater, ({ phase }) => phase === "ready");
	};
	await prepare();
	broken = true;
	source.versions.stable = "1.0.1";
	const older = await updater.check();
	assert.deepEqual([older.phase, older.version, older.returning, older.ahead], ["error", "1.0.1", true, "1.0.1"]);
	assert.throws(() => updater.restart(), /尚未准备好/);
	broken = false;
	updater.returnToStable();
	assert.equal((await settled(updater, ({ phase }) => phase === "ready")).version, "1.0.1", "重试装回的是新的稳定版");

	broken = true;
	source.versions.stable = "1.0.4";
	const newer = await updater.check();
	assert.deepEqual([newer.phase, newer.version, newer.returning, newer.ahead], ["error", "1.0.4", undefined, undefined]);
	assert.throws(() => updater.restart(), /尚未准备好/);
	broken = false;
	const caught = await updater.check();
	assert.deepEqual([caught.phase, caught.version, caught.returning], ["ready", "1.0.4", undefined]);
	await updater.schedule(true);
	assert.equal(updater.wantsInstall(), true);
});

test("装回稳定版途中换渠道就作废；测试版渠道、没有测试版的包都不能装回；下载失败留在原版并能重来", async (t) => {
	const source = await tracks(t, { stable: "1.0.0", beta: "1.0.3" });
	const { launch, handoff } = await host(t, source.config, {}, "1.0.3");
	const updater = launch();
	await updater.check();
	source.hold = true;
	updater.returnToStable();
	await settled(updater, ({ phase }) => phase === "downloading");
	updater.setTrack("beta");
	source.hold = false;
	source.release();
	const beta = await settled(updater, ({ phase }) => phase === "current");
	assert.deepEqual([beta.version, beta.returning, updater.wantsInstall()], [undefined, undefined, false]);
	assert.throws(() => updater.returnToStable(), /不需要装回/);

	const single = await host(t, { ...source.config, beta: undefined }, {}, "1.0.3");
	const plain = single.launch();
	assert.equal((await plain.check()).ahead, "1.0.0");
	assert.throws(() => plain.returnToStable(), /不需要装回/);

	let broken = true;
	const retry = await host(
		t,
		source.config,
		{
			stage: async () => {
				if (broken) throw new Error("更新包 SHA-256 校验失败。");
			},
		},
		"1.0.3",
	);
	const failing = retry.launch();
	await failing.check();
	failing.returnToStable();
	const failed = await settled(failing, ({ phase }) => phase === "error");
	assert.deepEqual([failed.error, failed.returning], ["更新包 SHA-256 校验失败。", true]);
	broken = false;
	failing.returnToStable();
	assert.equal((await settled(failing, ({ phase }) => phase === "ready")).version, "1.0.0");
	assert.deepEqual(handoff, []);
});

test("换版没成又回到原来这一版：失败原因留到用户重试，不被启动后的自动检查盖掉", async (t) => {
	const source = await tracks(t, { stable: "1.0.0", beta: "1.0.3" });
	const { launch, directory } = await host(t, source.config, {}, "1.0.3");
	await writeFile(join(directory, "last-update-error.txt"), "当前版本启动失败，已恢复上一版。");
	const updater = launch();
	const state = await updater.check();
	assert.deepEqual([state.phase, state.ahead, state.error], ["current", "1.0.0", "当前版本启动失败，已恢复上一版。"]);
	assert.equal((await updater.check()).error, "当前版本启动失败，已恢复上一版。");
	updater.returnToStable();
	assert.equal((await settled(updater, ({ phase }) => phase === "ready")).error, undefined);
});

test("切换渠道立刻作废旧渠道的安装安排：下载中、已安排退出安装、启动恢复途中都不会装上", async (t) => {
	const source = await tracks(t, { stable: "1.0.0", beta: "1.0.3" });
	const { launch, handoff, directory } = await host(t, source.config);
	const updater = launch();
	updater.setTrack("beta");
	await settled(updater, ({ phase }) => phase === "ready");
	await updater.schedule(true);
	assert(updater.wantsInstall());
	// 旧版应用读 ready.json：测试版的回执不能放在那里。
	await assert.rejects(lstat(join(directory, "updates", "ready.json")), /ENOENT/);
	await lstat(join(directory, "updates", "ready-beta.json"));

	// 启动时正在恢复这份安排，用户马上切回稳定版。
	let staging;
	const entered = new Promise((resolve) => {
		staging = resolve;
	});
	let finish;
	const restoring = launch({
		stage: () =>
			new Promise((resolve) => {
				finish = resolve;
				staging();
			}),
	});
	await entered;
	restoring.setTrack("stable");
	assert.equal(restoring.wantsInstall(), false);
	finish();
	assert.equal((await settled(restoring, ({ phase }) => phase === "current")).scheduled, false);
	await assert.rejects(lstat(join(directory, "updates", "ready-beta.json")), /ENOENT/);
	await restoring.onQuit();
	assert.deepEqual(handoff, []);
	assert.equal(launch().state().track, "stable", "切换当时就已写盘");

	// 下载到一半切换：旧下载收尾后不改状态。
	source.hold = true;
	restoring.setTrack("beta");
	await settled(restoring, ({ phase }) => phase === "downloading");
	restoring.setTrack("stable");
	source.release();
	const state = await settled(restoring, ({ phase }) => phase === "current");
	assert.deepEqual([state.track, state.version, restoring.wantsInstall()], ["stable", undefined, false]);
});

test("两个渠道是同一版本时不重新下载；渠道设置写不进去时什么都不变", async (t) => {
	const source = await tracks(t, { stable: "1.0.3", beta: "1.0.3" });
	const { launch, directory } = await host(t, source.config);
	const updater = launch();
	assert.equal((await updater.check()).phase, "ready");
	const downloads = () => source.requests.filter((url) => url.endsWith(".zip")).length;
	assert.equal(downloads(), 1);
	updater.setTrack("beta");
	await settled(updater, ({ phase }) => phase === "ready");
	assert.equal(downloads(), 1);

	await updater.schedule(true);
	await rm(join(directory, "update-track.json"));
	await mkdir(join(directory, "update-track.json", "占位"), { recursive: true });
	assert.throws(() => updater.setTrack("stable"), /没能保存更新渠道/);
	assert.deepEqual([updater.state().track, updater.wantsInstall()], ["beta", true]);
	updater.restart();
	assert.throws(() => updater.setTrack("stable"), /正在安装更新/);
});

test("旧平铺或开发入口通过受限 preload 返回迁移状态", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-update-legacy-"));
	const desktop = await launchDesktop(root, { version: "1.0.0" });
	t.after(async () => {
		await desktop.close();
		await rm(root, { force: true, recursive: true });
	});
	const state = await desktop.state((value) => value.ready);
	assert.equal(state.desktopUpdate.phase, "unavailable");
	assert.equal((await desktop.api.desktopUpdateState()).currentVersion, "1.0.0");
	assert.equal((await desktop.api.checkDesktopUpdate()).phase, "unavailable");
});
