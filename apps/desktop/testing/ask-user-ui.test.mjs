import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { parseHTML } from "linkedom";
import assert from "./dom-assert.mjs";

const read = (path) => readFileSync(new URL(`../workbench/${path}`, import.meta.url), "utf8");
/** 真实页面里的提问卡与读屏提示，免得测试另写一份结构。 */
const markup = /<section class="ask-user"[\s\S]*?id="ask-user-live"[^>]*><\/p>/.exec(read("index.html"))[0];

const single = {
	id: "q1",
	session: "s1",
	questions: [{ question: "用哪种口径？", options: ["原始", "调整后"], multiple: false }],
};
const several = {
	id: "q2",
	session: "s2",
	questions: [
		{ question: "用哪种口径？", options: ["原始", "调整后"], multiple: false },
		{ question: "还要哪些章节？", options: ["差异", "来源"], multiple: true },
	],
};

/**
 * 在 linkedom 页面里载入提问卡。linkedom 没有 checked 与焦点，这里按属性补上；单选互斥与点选的默认动作由测试自己做。
 * @returns {object} 更新函数、收到的回答与页面操作
 */
function load() {
	const { window, document } = parseHTML(`<html><body>${markup}</body></html>`);
	// 各页面共用 linkedom 的原型，每次载入都会重设一遍。
	Object.defineProperty(window.HTMLInputElement.prototype, "checked", {
		configurable: true,
		get() {
			return this.hasAttribute("checked");
		},
		set(value) {
			this.toggleAttribute("checked", Boolean(value));
		},
	});
	let focused;
	window.HTMLElement.prototype.focus = function () {
		focused = this;
	};
	const scope = { window, document, setTimeout, clearTimeout };
	runInNewContext(read("ui/foundation.js"), scope);
	runInNewContext(read("ui/ask-user.js"), scope);
	const answers = [];
	const root = document.getElementById("ask-user");
	const show = window.flowerQuestion(root, {
		answer: async (id, selection) => {
			answers.push({ id, selection: JSON.parse(JSON.stringify(selection)) });
			return true;
		},
		cancel() {},
		restoreFocus() {},
	});
	const event = (node, type, fields = {}) => {
		const item = new window.Event(type, { bubbles: true, cancelable: true });
		Object.assign(item, fields);
		node.dispatchEvent(item);
		return item;
	};
	return {
		show,
		answers,
		root,
		focused: () => focused,
		send: document.getElementById("answer-question"),
		hint: document.getElementById("ask-user-hint"),
		inputs: () => [...root.querySelectorAll("input")],
		texts: () => [...root.querySelectorAll("textarea")],
		/** 写字。@param {HTMLElement} node 输入框 @param {string} value 文字 */
		write(node, value) {
			node.value = value;
			event(node, "input");
		},
		/** 按键。@param {HTMLElement} node 焦点所在 @param {string} key 键名 @param {object} [fields] 修饰键 */
		press: (node, key, fields) => event(node, "keydown", { key, ...fields }),
		/** 鼠标点一个选项：行收到点击，原生动作选中它，再触发它自己的点击；点击里取消了选中时浏览器不发 change。 */
		pick(input) {
			event(input.parentElement, "click", { detail: 1 });
			if (input.type === "radio")
				for (const other of input.closest(".ask-user-options").querySelectorAll("input")) other.checked = false;
			input.checked = input.type === "radio" || !input.checked;
			const { checked } = input;
			event(input, "click", { detail: 0 });
			if (input.checked === checked) event(input, "change");
		},
	};
}

test("一道单选题：没写字时点选即回答；写了字就等用户提交，选项与文字一起交", async () => {
	const plain = load();
	plain.show(single);
	assert.equal(plain.root.hasAttribute("data-quick"), true);
	plain.pick(plain.inputs()[1]);
	assert.deepEqual(plain.answers, [{ id: "q1", selection: [{ selected: [1], text: "" }] }]);

	const card = load();
	card.show(single);
	card.write(card.texts()[0], " 按月拆开 ");
	assert.equal(card.root.hasAttribute("data-quick"), false, "提交按钮出现");
	assert.equal(card.send.disabled, false, "只写字也能提交");
	assert.match(card.hint.textContent, /Enter 提交/);
	card.pick(card.inputs()[0]);
	assert.deepEqual(card.answers, [], "点选项只选中");
	card.press(card.texts()[0], "Enter");
	assert.deepEqual(card.answers, [{ id: "q1", selection: [{ selected: [0], text: "按月拆开" }] }]);
});

test("选中的单选项再点一次或再按数字键就取消，可以改成只写自己的回答", () => {
	const card = load();
	card.show(several);
	const [first] = card.inputs();
	card.pick(first);
	assert.equal(first.checked, true);
	card.pick(first);
	assert.equal(first.checked, false);
	card.pick(first);
	assert.equal(first.checked, true, "取消后还能再选上");
	card.pick(first);
	card.press(first, "1");
	assert.equal(first.checked, true);
	card.press(first, "1");
	assert.equal(first.checked, false);
	assert.deepEqual(card.answers, []);
});

test("输入框里的按键：数字与 Shift+Enter 照常输入，组字时不提交，写了字按 Esc 不跳过", () => {
	const card = load();
	card.show(single);
	const [text] = card.texts();
	assert.equal(card.press(text, "1").defaultPrevented, false);
	assert.equal(card.inputs()[0].checked, false);
	card.write(text, "分两张表");
	assert.equal(card.press(text, "Enter", { shiftKey: true }).defaultPrevented, false);
	card.press(text, "Enter", { isComposing: true });
	card.press(text, "Escape");
	assert.deepEqual(card.answers, []);
	assert.equal(card.focused(), card.inputs()[0], "焦点回到选项");
	card.press(card.inputs()[0], "Escape");
	assert.deepEqual(card.answers, [], "字还在就不跳过");
	card.write(text, "");
	card.press(text, "Escape");
	assert.deepEqual(card.answers, [{ id: "q1", selection: null }]);
});

test("多题：每题选了或写了才能提交，没答完时提示不说可以提交", () => {
	const card = load();
	card.show(several);
	card.write(card.texts()[0], "两种都给");
	assert.equal(card.send.disabled, true);
	assert.match(card.hint.textContent, /还有题没答/);
	card.pick(card.inputs()[3]);
	assert.equal(card.send.disabled, false);
	card.press(card.inputs()[3], "Enter");
	assert.deepEqual(card.answers, [
		{
			id: "q2",
			selection: [
				{ selected: [], text: "两种都给" },
				{ selected: [1], text: "" },
			],
		},
	]);
});

test("切换会话再回来，选项与写了一半的字还在；同一会话的下一张卡是空的", () => {
	const card = load();
	card.show(several);
	card.pick(card.inputs()[2]);
	card.write(card.texts()[1], "写明来源");
	card.show(undefined);
	card.show(single);
	assert.equal(card.texts()[0].value, "");
	card.show(several);
	assert.deepEqual(
		card.inputs().map(({ checked }) => checked),
		[false, false, true, false],
	);
	assert.deepEqual(
		card.texts().map(({ value }) => value),
		["", "写明来源"],
	);
	card.show({ ...several, id: "q3" });
	assert.equal(card.root.querySelectorAll("input:checked").length, 0);
	assert.equal(card.texts()[1].value, "");
});

test("只认选项的询问不显示输入框", () => {
	const card = load();
	card.show({ ...single, questions: [{ ...single.questions[0], choicesOnly: true }] });
	assert.equal(card.texts().length, 0);
	card.pick(card.inputs()[0]);
	assert.deepEqual(card.answers, [{ id: "q1", selection: [{ selected: [0], text: "" }] }]);
});
