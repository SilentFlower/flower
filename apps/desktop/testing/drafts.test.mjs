import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../workbench/ui/drafts.js", import.meta.url), "utf8");
const key = "flower.desktop.drafts.v1";

/**
 * 载入草稿存储，用假的本机存储与可手动推进的计时器。
 * @param {Record<string, string>} [stored] 已存内容
 * @param {{quota?: number}} [options] 本机存储的字数上限，超出时写入抛错
 * @returns {object} 草稿入口、存储、推进计时器与告警
 */
function load(stored = {}, { quota = Number.POSITIVE_INFINITY } = {}) {
	const store = new Map(Object.entries(stored));
	const timers = new Map();
	const warnings = [];
	const listeners = {};
	let now = 1000;
	let next = 1;
	const window = {
		localStorage: {
			getItem: (name) => store.get(name) ?? null,
			setItem: (name, value) => {
				if (String(value).length > quota) throw new Error("QuotaExceededError");
				store.set(name, String(value));
			},
		},
		addEventListener: (name, callback) => {
			listeners[name] = callback;
		},
	};
	runInNewContext(source, {
		window,
		JSON,
		Object,
		Number,
		String,
		Date: { now: () => now },
		setTimeout: (callback, delay) => {
			const id = next++;
			timers.set(id, { callback, at: now + delay });
			return id;
		},
		clearTimeout: (id) => timers.delete(id),
		console: { warn: (...args) => warnings.push(args.map(String).join(" ")) },
	});
	return {
		drafts: window.flowerDrafts,
		saved: () => JSON.parse(store.get(key) ?? "{}"),
		/** 推进时间并执行到期的计时器。@param {number} ms 毫秒 */
		advance(ms) {
			now += ms;
			for (const [id, timer] of [...timers]) {
				if (timer.at > now) continue;
				timers.delete(id);
				timer.callback();
			}
		},
		unload: () => listeners.pagehide(),
		warnings,
	};
}

test("输入停顿 400ms 才写入，期间的修改合并；切换时立即写入；关窗前写入全部待写", () => {
	const { drafts, saved, advance, unload } = load();
	drafts.schedule("session:a", "你");
	advance(200);
	drafts.schedule("session:a", "你好");
	advance(399);
	assert.equal(saved()["session:a"], undefined);
	// 待写期间读到的是最新文字。
	assert.equal(drafts.get("session:a"), "你好");
	advance(1);
	assert.equal(saved()["session:a"].text, "你好");
	drafts.schedule("session:b", "乙");
	drafts.flush();
	assert.equal(saved()["session:b"].text, "乙");
	drafts.schedule("home", "首页");
	unload();
	assert.equal(saved().home.text, "首页");
	// 写成空白即删除。
	drafts.save("home", "  ");
	assert.equal(saved().home, undefined);
	assert.equal(drafts.get("home"), "");
});

test("重启后读回草稿；损坏的记录与格式不对的条目丢弃", () => {
	const restarted = load({
		[key]: JSON.stringify({
			home: { text: "上次没发", at: 5 },
			"session:x": { text: 3, at: 1 },
			"group:g": { text: " ", at: 2 },
		}),
	});
	assert.equal(restarted.drafts.get("home"), "上次没发");
	assert.equal(restarted.drafts.get("session:x"), "");
	assert.equal(restarted.drafts.get("group:g"), "");
	assert.equal(load({ [key]: "{坏的" }).drafts.get("home"), "");
});

test("新会话各存一条互不影响；转为正式会话后保留，没发出的在下次启动时并入首页（取最近写的）", () => {
	const first = load();
	first.drafts.save("home", "首页的字");
	first.advance(10);
	first.drafts.save("session:a", "新会话甲", true);
	first.advance(10);
	first.drafts.schedule("session:b", "新会话乙", true);
	// 发出甲：只清甲，乙不受影响。
	first.drafts.clear("session:a");
	assert.equal(first.drafts.get("session:a"), "");
	assert.equal(first.drafts.get("session:b"), "新会话乙");
	// 丙首发期间又打了字、随后转为正式会话：不再算新会话。
	first.drafts.schedule("session:c", "首发后又打的字", true);
	first.drafts.adopt("session:c");
	first.unload();
	const stored = first.saved();
	assert.equal(stored["session:b"].fresh, true);
	assert.equal(stored["session:c"].fresh, undefined);

	const second = load({ [key]: JSON.stringify(stored) });
	assert.equal(second.drafts.get("home"), "新会话乙");
	assert.equal(second.drafts.get("session:b"), "");
	assert.equal(second.drafts.get("session:c"), "首发后又打的字");
	assert.equal(second.saved()["session:b"], undefined);
	// 首页比新会话写得晚时保留首页。
	const third = load({
		[key]: JSON.stringify({ home: { text: "较新的首页", at: 9 }, "session:d": { text: "较旧", at: 3, fresh: true } }),
	});
	assert.equal(third.drafts.get("home"), "较新的首页");
});

test("单条最多 20000 字，最多 200 条，超出删最旧的", () => {
	const { drafts, saved, advance } = load();
	drafts.save("session:long", "字".repeat(20005));
	assert.equal(saved()["session:long"].text.length, 20000);
	for (let index = 0; index < 200; index++) {
		advance(1);
		drafts.save(`session:${index}`, `第 ${index} 条`);
	}
	const ids = Object.keys(saved());
	assert.equal(ids.length, 200);
	assert(!ids.includes("session:long"), "最旧的一条被删掉");
	assert(ids.includes("session:0") && ids.includes("session:199"));
});

test("立即写入取代待写任务；删除草稿时一并取消待写任务", () => {
	const { drafts, saved, advance } = load();
	drafts.schedule("group:g", "打到一半");
	// 发送完成时按输入框现在的文字立即写入，之前的待写任务不再覆盖它。
	drafts.save("group:g", "插话，补充");
	advance(400);
	assert.equal(saved()["group:g"].text, "插话，补充");

	drafts.schedule("session:gone", "会被删");
	drafts.clear("session:gone");
	advance(400);
	assert.equal(saved()["session:gone"], undefined);
});

test("本机存储写满时删最旧的一条重试一次，仍失败只留在内存并告警", () => {
	const roomy = load({}, { quota: 80 });
	roomy.drafts.save("session:a", "甲".repeat(20));
	roomy.advance(1);
	roomy.drafts.save("session:b", "乙".repeat(20));
	assert.deepEqual(Object.keys(roomy.saved()), ["session:b"]);
	assert.equal(roomy.warnings.length, 0);

	const full = load({}, { quota: 10 });
	full.drafts.save("session:a", "放不下的一段草稿");
	assert.equal(full.drafts.get("session:a"), "放不下的一段草稿");
	assert.equal(full.warnings.length, 1);
});
