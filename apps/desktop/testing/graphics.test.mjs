import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { createGraphics, watchFirstFrame } from "../workbench/graphics.mjs";
import { launchDesktop } from "./desktop-harness.mjs";

/** 一台电脑：open 相当于打开一次应用，给出这次的开关与带上的启动参数。 */
async function computer(t) {
	const root = await mkdtemp(join(tmpdir(), "flower-graphics-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const path = join(root, "local-workbench", "graphics.json");
	const logs = [];
	const open = ({ version = "1.0.1", given = [] } = {}) => {
		const switches = new Set(given);
		const graphics = createGraphics({
			path,
			version,
			switches: { hasSwitch: (name) => switches.has(name), appendSwitch: (name) => switches.add(name) },
			log: (entry) => logs.push(entry),
		});
		return { ...graphics, gpu: !switches.has("disable-gpu") };
	};
	return { root, path, logs, open, saved: async () => JSON.parse(await readFile(path, "utf8")) };
}

test("画不出第一帧：记下来并重新打开一次；关掉加速后正常，只告诉用户一次，以后一直关着", async (t) => {
	const { open, logs } = await computer(t);
	const first = open();
	assert.equal(first.gpu, true);
	assert.equal(first.blank("no-frame"), true, "要重新打开");
	assert.equal(first.blank("unresponsive"), false, "一次运行只判一次");
	assert.deepEqual(logs, [{ category: "graphics-fallback", reason: "no-frame" }]);

	const second = open();
	assert.equal(second.gpu, false);
	assert.deepEqual(second.state(), { enabled: false, active: false, auto: true });
	assert.equal(second.painted(), true, "告诉用户");
	assert.equal(second.blank("unresponsive"), false, "画出来以后再卡死，与显卡无关");
	const third = open({ version: "1.0.2" });
	assert.deepEqual([third.gpu, third.painted()], [false, false], "更新后照样关着，不再说");
});

test("关掉加速还是没有画面：不是显卡的事，改回来，这个版本不再自动重开，下个版本再试", async (t) => {
	const { open, logs } = await computer(t);
	assert.equal(open().blank("no-frame"), true);
	const second = open();
	assert.equal(second.blank("no-frame"), false, "不会来回重启");
	const third = open();
	assert.deepEqual([third.gpu, third.blank("no-frame")], [true, false]);
	assert.deepEqual(
		logs.map(({ category, mode }) => [category, mode]),
		[
			["graphics-fallback", undefined],
			["graphics-blank", "off"],
			["graphics-blank", "on"],
		],
	);
	assert.equal(open({ version: "1.0.2" }).blank("no-frame"), true);
});

test("正常的电脑不留下任何记录；设置里开关下次打开生效，再开启后又画不出来时照样自动关", async (t) => {
	const { open, path, saved } = await computer(t);
	const normal = open();
	assert.equal(normal.painted(), false);
	assert.equal(normal.blank("no-frame"), false);
	await assert.rejects(readFile(path), { code: "ENOENT" });

	assert.deepEqual(normal.save(false), { enabled: false, active: true, auto: false });
	const off = open();
	assert.deepEqual([off.gpu, off.painted()], [false, false], "自己关的不用再告诉");
	assert.equal(open().blank("no-frame"), false);
	assert.deepEqual(await saved(), { disabled: true, by: "user" }, "自己关的不替用户改回来");
	assert.deepEqual(off.save(true), { enabled: true, active: false, auto: false });
	assert.equal(open().blank("no-frame"), true);
});

test("快捷方式上自己加了参数的算关着；记录损坏按开着；记不下来时不重新打开，免得一直重启", async (t) => {
	const { root, open, path, logs } = await computer(t);
	const given = open({ given: ["disable-gpu"] });
	assert.deepEqual(given.state(), { enabled: true, active: false, auto: false });
	assert.equal(given.blank("no-frame"), false);
	await mkdir(join(root, "local-workbench"), { recursive: true });
	for (const text of ["不是 JSON", "null", '{"disabled":"yes","by":"谁"}']) {
		await writeFile(path, text);
		assert.deepEqual(open().state(), { enabled: true, active: true, auto: false });
	}
	await rm(path);
	await mkdir(path);
	assert.equal(open().blank("no-frame"), false);
	assert.deepEqual([logs.at(-1).category, logs.at(-1).message.includes("EISDIR")], ["graphics-blank", true]);
});

/** 在替身页面里跑预加载脚本：frames 为能画出几帧，返回它依次报了什么。 */
async function preload({ platform = "win32", loaded = true, frames = Infinity, visible = [] }) {
	const sent = [];
	const listeners = {};
	let tick;
	const document = {
		visibilityState: "visible",
		addEventListener: (name, run) => {
			listeners[name] = run;
		},
		removeEventListener: (name) => delete listeners[name],
	};
	const context = {
		process: { platform },
		document,
		require: () => ({
			contextBridge: { exposeInMainWorld() {} },
			ipcRenderer: { sendSync: () => false, send: (channel, state) => channel === "flower:frame" && sent.push(state) },
		}),
		addEventListener: (name, run) => {
			listeners[name] = run;
		},
		setInterval: (run) => {
			tick = run;
			return 1;
		},
		clearInterval: () => {
			tick = undefined;
		},
		requestAnimationFrame: (run) => frames-- > 0 && run(),
	};
	runInNewContext(await readFile(new URL("../workbench/preload.cjs", import.meta.url), "utf8"), context);
	tick?.();
	if (loaded) listeners.DOMContentLoaded?.();
	for (const state of visible) {
		if (state !== document.visibilityState) {
			document.visibilityState = state;
			listeners.visibilitychange?.();
		}
		tick?.();
	}
	return sent;
}

test("页面每秒报一次看不看得见，画满 10 帧报画出来了就不再报；只画出开头几帧不算；Mac 不报", async () => {
	assert.deepEqual(await preload({ visible: ["visible", "hidden"] }), ["loading", "painted"]);
	assert.deepEqual(await preload({ frames: 3, visible: ["visible", "visible"] }), ["loading", "drawing", "visible"]);
	assert.deepEqual(await preload({ frames: 0, visible: ["hidden", "visible"] }), [
		"loading",
		...["hidden", "hidden"],
		...["visible", "visible"],
	]);
	assert.deepEqual(await preload({ loaded: false, visible: ["visible"] }), ["loading", "loading"]);
	assert.deepEqual(await preload({ platform: "darwin", visible: ["visible"] }), []);
});

test("看得见却 20 秒一帧没动，或 20 秒一句不回，才算卡住，只判一次；加载慢、画得慢、最小化、锁屏都不算", (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	/** 盯一次：steps 逐秒给出页面报的状态，空的为这一秒没回话。 */
	const watch = (steps, { shown = () => true } = {}) => {
		const reasons = [];
		const frame = watchFirstFrame({ shown, blank: (reason) => reasons.push(reason) });
		for (const state of steps) {
			t.mock.timers.tick(1000);
			if (state) frame.heard(state);
		}
		frame.stop();
		return reasons;
	};
	const seconds = (count, state) => Array(count).fill(state);
	assert.deepEqual(watch(seconds(19, "visible")), []);
	assert.deepEqual(watch(seconds(40, "visible")), ["no-frame"]);
	assert.deepEqual(watch(seconds(19)), []);
	assert.deepEqual(watch(seconds(60)), ["no-answer"]);
	assert.deepEqual(watch(["loading", "visible", ...seconds(20)]), ["no-answer"]);
	assert.deepEqual(watch(seconds(120, "loading")), []);
	assert.deepEqual(watch([...seconds(19, "visible"), "drawing", ...seconds(19, "visible")]), []);
	assert.deepEqual(watch([...seconds(19, "visible"), "hidden", ...seconds(19, "visible")]), []);
	// 看不见的页面定时器放慢，很久才报一次。
	assert.deepEqual(watch(["visible", "hidden", ...seconds(300)]), []);
	assert.deepEqual(watch(seconds(60), { shown: () => false }), []);
});

test("走主进程：画不出画面时关掉加速重新打开一次，开关能在诊断里改", {
	timeout: 60000,
}, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-graphics-main-"));
	const desktop = await launchDesktop(root, { computer: async () => [] });
	t.after(async () => {
		await desktop.close();
		await rm(root, { recursive: true, force: true });
	});
	await desktop.state((state) => state.ready);
	const { graphics, text } = await desktop.api.diagnostics();
	assert.deepEqual(graphics, { enabled: true, active: true, auto: false });
	assert.match(text, /^显卡加速：开启$/m);
	assert.deepEqual(await desktop.api.saveGraphics(false), { enabled: false, active: true, auto: false });
	assert.match((await desktop.api.diagnostics()).text, /^显卡加速：关闭，这次运行用着$/m);
	await assert.rejects(desktop.api.saveGraphics("关"), /无效/);
	await desktop.api.saveGraphics(true);

	for (let count = 0; count < 22; count++) desktop.sendSync("flower:frame", "visible");
	for (let wait = 0; wait < 100 && !desktop.window.isDestroyed(); wait++) await delay(50);
	assert.deepEqual([desktop.relaunches.length, desktop.window.isDestroyed()], [1, true]);
	// 退出前原因已经写进日志，万一只能强行结束也查得到。
	const log = await readFile(join(root, "profile", "logs", "flower-desktop.log"), "utf8");
	assert.match(log, /"c":"graphics-fallback","reason":"no-frame"/);
	const saved = JSON.parse(await readFile(join(root, "profile", "local-workbench", "graphics.json"), "utf8"));
	assert.deepEqual(saved, { disabled: true, by: "auto" });
});

test("走主进程：自动关掉以后第一次正常打开，告诉用户一次", { timeout: 60000 }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-graphics-main-"));
	const path = join(root, "profile", "local-workbench", "graphics.json");
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, JSON.stringify({ disabled: true, by: "auto" }));
	const desktop = await launchDesktop(root, { computer: async () => [] });
	t.after(async () => {
		await desktop.close();
		await rm(root, { recursive: true, force: true });
	});
	await desktop.state((state) => state.ready);
	const told = () => desktop.updates.filter(({ kind }) => kind === "graphics-off").length;
	desktop.sendSync("flower:frame", "painted");
	assert.equal(told(), 1);
	desktop.sendSync("flower:frame", "painted");
	assert.deepEqual([told(), desktop.relaunches.length], [1, 0]);
	assert.equal(JSON.parse(await readFile(path, "utf8")).told, true);
});
