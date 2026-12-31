import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../workbench/ui/prompt-insert.js", import.meta.url), "utf8");

/**
 * 载入插入入口，配一个只有文字、光标与长度上限的假输入框；写入后像 syncSend 一样核对一次。
 * @param {string} value 输入框原有文字 @param {number} [caret] 光标 @param {number} [maxLength] 长度上限
 * @returns {object} 入口、输入框、已存的草稿与换会话的方法
 */
function load(value, caret = value.length, maxLength = 16000) {
	const window = {};
	runInNewContext(source, { window, Object, String, AbortController });
	const prompt = {
		value,
		maxLength,
		selectionEnd: caret,
		setSelectionRange(start, end) {
			this.selectionStart = start;
			this.selectionEnd = end;
		},
	};
	const saved = [];
	let session = "a";
	const insert = window.flowerPromptInsert({
		prompt,
		session: () => session,
		changed(text) {
			saved.push(text);
			insert.check();
		},
	});
	return {
		insert,
		prompt,
		saved,
		switchTo: (id) => {
			session = id;
		},
	};
}

test("在光标处反复替换同一段，前后文字不动，光标跟到这一段末尾，每次写入都存草稿", () => {
	const { insert, prompt, saved } = load("前面后面", 2);
	const handle = insert.open();
	assert.equal(handle.set("把报"), true);
	assert.equal(prompt.value, "前面把报后面");
	assert.equal(handle.set("把报价合并，"), true);
	assert.equal(prompt.value, "前面把报价合并，后面");
	assert.equal(prompt.selectionEnd, "前面把报价合并，".length);
	assert.equal(handle.set("把报价合并，"), true);
	assert.deepEqual(saved, ["前面把报后面", "前面把报价合并，后面"], "文字没变时不重复存");
	handle.close();
	assert.equal(prompt.value, "前面把报价合并，后面");
	assert.equal(handle.signal.aborted, true);
	assert.equal(handle.set("迟到的"), false);
	assert.equal(prompt.value, "前面把报价合并，后面");
});

test("插在末尾时跟到最新一行；用户往上翻着看时不拉回来，插在中间时不滚动", () => {
	// 假输入框：每个字高 10，看得见 100。
	const scrollable = (loaded) => {
		Object.defineProperty(loaded.prompt, "scrollHeight", {
			get() {
				return Math.max(100, this.value.length * 10);
			},
		});
		return Object.assign(loaded.prompt, { clientHeight: 100, scrollTop: 0 });
	};
	const end = load("原来已经写了很长的一段文字在这里");
	const prompt = scrollable(end);
	const handle = end.insert.open();
	handle.set("新");
	assert.equal(prompt.scrollTop, prompt.scrollHeight, "一开始没停在底部也跟过去");
	prompt.scrollTop = prompt.scrollHeight - prompt.clientHeight;
	handle.set("新的一句");
	assert.equal(prompt.scrollTop, prompt.scrollHeight);
	prompt.scrollTop = 0;
	handle.set("新的一句话说完");
	assert.equal(prompt.scrollTop, 0);

	const middle = load("前面后面", 2);
	scrollable(middle);
	middle.insert.open().set("插在中间的一长段文字，超过看得见的高度");
	assert.equal(middle.prompt.scrollTop, 0);
});

test("文字里的回车换行先统一成输入框的写法，写完不会因为比对不上而误停", () => {
	const { insert, prompt } = load("");
	const handle = insert.open();
	assert.equal(handle.set("第一行\r\n第二行"), true);
	assert.equal(prompt.value, "第一行\n第二行");
	assert.equal(handle.signal.aborted, false);
});

test("撤掉这一段时恢复原文；已停手后再撤不动别人的文字", () => {
	const { insert, prompt } = load("原文");
	const handle = insert.open();
	handle.set("识别结果");
	handle.close({ keep: false });
	assert.equal(prompt.value, "原文");

	const next = insert.open();
	next.set("又一段");
	prompt.value = "用户重写了";
	insert.check();
	next.close({ keep: false });
	assert.equal(prompt.value, "用户重写了");
});

test("换会话、改字、程序写入、发送、超长与新的插入都立即停手并触发信号，已写入的文字留着", () => {
	const cases = {
		换会话: ({ insert, switchTo }) => {
			switchTo("b");
			insert.check();
		},
		用户改字: ({ insert, prompt }) => {
			prompt.value += "！";
			insert.check();
		},
		恢复草稿等不触发输入事件的写入: ({ insert, prompt }) => {
			prompt.value = "恢复的草稿";
			insert.check();
		},
		// 首条消息受理前文字还留在输入框，比对全文看不出来，靠发送时直接停手。
		首条消息正在提交: ({ insert }) => insert.stop(),
		新的插入: ({ insert }) => insert.open(),
	};
	for (const [name, act] of Object.entries(cases)) {
		const page = load("");
		const handle = page.insert.open();
		handle.set("说了一半");
		let stopped = 0;
		handle.signal.addEventListener("abort", () => stopped++);
		act(page);
		assert.equal(stopped, 1, `${name}：应立即触发信号`);
		const { value } = page.prompt;
		assert.equal(handle.set("迟到的识别结果"), false, name);
		assert.equal(page.prompt.value, value, `${name}：不再写入`);
	}

	const { insert, prompt } = load("12345", 5, 8);
	const handle = insert.open();
	assert.equal(handle.set("678"), true);
	assert.equal(handle.set("6789"), false);
	assert.equal(prompt.value, "12345678", "超过上限时保留上一次写入的文字");
	assert.equal(handle.signal.aborted, true);
});

test("没经核对就换了内容时，写入前自己核对，不盖掉别人刚写的", () => {
	const { insert, prompt } = load("");
	const handle = insert.open();
	handle.set("识别");
	prompt.value = "追加的建议";
	assert.equal(handle.set("识别结果"), false);
	assert.equal(prompt.value, "追加的建议");
});

test("现在不能往输入框里写时，给的插入一开始就已停手，写入与撤回都不动输入框；能写之后重新开始即可", () => {
	const { insert, prompt, switchTo } = load("正在发送的话");
	switchTo(null);
	const handle = insert.open();
	assert.equal(handle.signal.aborted, true);
	assert.equal(handle.set("识别"), false);
	handle.close({ keep: false });
	assert.equal(prompt.value, "正在发送的话");
	switchTo("a");
	assert.equal(insert.open().set("，再补一句"), true);
	assert.equal(prompt.value, "正在发送的话，再补一句");

	// 录音中打开群聊：会话变成不能写，随即停手。
	const open = insert.open();
	switchTo(null);
	insert.check();
	assert.equal(open.signal.aborted, true);
});

test("工作台接上了插入入口：发送键每次更新都核对，提交前停手，插件经 actions 使用", () => {
	const renderer = readFileSync(new URL("../workbench/renderer.js", import.meta.url), "utf8");
	const body = (name) => renderer.slice(renderer.indexOf(name), renderer.indexOf("\n}\n", renderer.indexOf(name)));
	assert.match(body("function syncSend()"), /promptInsert\.check\(\)/);
	const send = body("async function sendPrompt()");
	assert.ok(send.indexOf("promptInsert.stop()") > 0);
	assert.ok(send.indexOf("promptInsert.stop()") < send.indexOf("await ui.submit("), "要在等待受理之前停手");
	assert.match(renderer, /insertPrompt: \(\) => promptInsert\.open\(\)/);
	const page = readFileSync(new URL("../workbench/index.html", import.meta.url), "utf8");
	assert.ok(page.indexOf("./ui/prompt-insert.js") < page.indexOf("./renderer.js"));
});
