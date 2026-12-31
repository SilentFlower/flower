import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

// 组件只在使用时调用 DOM 工具，加载时提供同名替身即可测试纯逻辑。
function load(file) {
	const window = { flowerUI: { element() {}, icon() {}, button() {}, mark() {} } };
	runInNewContext(readFileSync(new URL(`../workbench/ui/${file}`, import.meta.url), "utf8"), { window });
	return window;
}

test("空输入框按方向键召回历史输入，越过最新或 Esc 恢复草稿，修改后退出召回", () => {
	const recall = load("agent.js").agentUI.inputRecall();
	const entries = ["第一问", "第二问", "第三问"];
	assert.equal(recall.key("ArrowUp", "已有草稿", entries), undefined);
	assert.equal(recall.key("ArrowDown", "", entries), undefined);
	assert.equal(recall.key("ArrowUp", "", []), undefined);
	assert.equal(recall.key("ArrowUp", "", entries), "第三问");
	assert.equal(recall.key("ArrowUp", "第三问", entries), "第二问");
	assert.equal(recall.key("ArrowUp", "第二问", entries), "第一问");
	assert.equal(recall.key("ArrowUp", "第一问", entries), "第一问");
	assert.equal(recall.key("ArrowDown", "第一问", entries), "第二问");
	assert.equal(recall.key("ArrowDown", "第二问", entries), "第三问");
	assert.equal(recall.key("ArrowDown", "第三问", entries), "");
	assert.equal(recall.key("ArrowDown", "", entries), undefined);
	assert.equal(recall.key("ArrowUp", "", entries), "第三问");
	assert.equal(recall.key("Escape", "第三问", entries), "");
	assert.equal(recall.key("Escape", "", entries), undefined);
	assert.equal(recall.key("ArrowUp", "", entries), "第三问");
	// 用户改动召回内容后，方向键交还给光标移动。
	assert.equal(recall.key("ArrowUp", "第三问，补充", entries), undefined);
	assert.equal(recall.key("Escape", "第三问，补充", entries), undefined);
});

test("发送键：空输入且有可停止的运行时是停止，有字时会话忙为排队；回车只发送，空输入回车不会停止", () => {
	const { sendState, bindComposer } = load("agent.js").agentUI;
	assert.equal(sendState({ text: "", running: true, busy: true }), "stop");
	assert.equal(sendState({ text: "  ", running: true, busy: true }), "stop");
	assert.equal(sendState({ text: "", running: false, busy: true }), "send");
	assert.equal(sendState({ text: "接着", running: true, busy: true }), "queue");
	// 取消后暂停的队列：没有运行但队列还有消息，有字时仍入队。
	assert.equal(sendState({ text: "接着", running: false, busy: true }), "queue");
	assert.equal(sendState({ text: "你好", running: false, busy: false }), "send");
	// 只有附件也算有要发的。
	assert.equal(sendState({ text: "", files: 1, running: false, busy: false }), "send");
	assert.equal(sendState({ text: " ", files: 2, running: true, busy: true }), "queue");
	// 能直接插进正在进行的回复时是发送；没有要发的仍是停止。
	assert.equal(sendState({ text: "先别删", running: true, busy: true, steer: true }), "send");
	assert.equal(sendState({ text: "", running: true, busy: true, steer: true }), "stop");

	const handlers = {};
	const input = { value: "", addEventListener: (name, callback) => (handlers[name] = callback) };
	let clicks = 0;
	const submit = { disabled: false, dataset: { state: "stop" }, click: () => clicks++ };
	bindComposer(input, submit);
	const enter = (extra = {}) => {
		const event = {
			key: "Enter",
			keyCode: 13,
			prevented: false,
			preventDefault: () => (event.prevented = true),
			...extra,
		};
		handlers.keydown(event);
		return event;
	};
	// 空输入（发送键这时是停止键）回车：不换行也不点发送键。
	assert.equal(enter().prevented, true);
	input.value = " \n ";
	enter();
	assert.equal(clicks, 0);
	input.value = "你好";
	submit.dataset.state = "send";
	enter();
	assert.equal(clicks, 1);
	enter({ repeat: true });
	enter({ shiftKey: true });
	assert.equal(clicks, 1);
	// 没有第二种发法的输入框（群聊、侧边追问）：Ctrl + 回车照旧不处理。
	assert.equal(enter({ ctrlKey: true }).prevented, false);

	let laters = 0;
	bindComposer(input, submit, undefined, () => laters++);
	assert.equal(enter({ ctrlKey: true }).prevented, true);
	enter({ metaKey: true });
	enter({ ctrlKey: true, repeat: true });
	enter({ ctrlKey: true, isComposing: true });
	assert.deepEqual([laters, clicks], [2, 1], "只走另一种发法，不点发送键");
	enter();
	assert.deepEqual([laters, clicks], [2, 2]);
	submit.dataset.state = "stop";
	input.value = "";
	enter({ ctrlKey: true });
	assert.equal(laters, 2, "没有要发的什么也不做");
});

test("还没发出的附件：首个状态到来之前为空（那时会话与草稿都没有，发送键已经在算），之后取当前会话或草稿的", () => {
	const source = readFileSync(new URL("../workbench/renderer.js", import.meta.url), "utf8");
	const body = /^function draftFiles\(\) \{[\s\S]*?^\}/m.exec(source)[0];
	const files = (state, session) => new Function("state", "session", `${body}\nreturn draftFiles();`)(state, session);
	assert.deepEqual(files(undefined, undefined), []);
	assert.deepEqual(files({ sessions: [] }, undefined), []);
	assert.deepEqual(files({ sessions: [{ id: "a", attachments: [1] }], draft: { id: "b", attachments: [2] } }, "b"), [2]);
	assert.deepEqual(files({ sessions: [{ id: "a", attachments: [1] }, { id: "c" }] }, "a"), [1]);
	assert.deepEqual(files({ sessions: [{ id: "a", attachments: [1] }, { id: "c" }] }, "c"), []);
});

test("长粘贴：1 万字以内直接进输入框（多少行都行），更长或放不下时转为附件", () => {
	const { longPaste } = load("attachments.js").flowerAttachments;
	const field = (value = "", start = value.length, end = start) => ({
		value,
		selectionStart: start,
		selectionEnd: end,
		maxLength: 16000,
	});
	assert.equal(longPaste("字".repeat(10_000), field()), false);
	assert.equal(longPaste("字".repeat(10_001), field()), true);
	assert.equal(longPaste(Array(300).fill("行").join("\r\n"), field()), false);
	assert.equal(longPaste("字".repeat(1000), field("草".repeat(15000))), false);
	assert.equal(longPaste("字".repeat(1000), field("草".repeat(15001))), true);
	// 替换选区后不超限时仍直接粘贴。
	assert.equal(longPaste("字".repeat(1000), field("草".repeat(15001), 0, 1000)), false);
	assert.equal(longPaste("", field()), false);
});

test("引用选中文字：逐行加引用符，前后留空行，光标停在引用之后，超出上限不插入", () => {
	const { quoteInsertion } = load("agent.js").agentUI;
	assert.deepEqual(
		{ ...quoteInsertion("", 0, 0, "  报价 537\r\n\r\n预算 500  ", 16000) },
		{
			value: "> 报价 537\n>\n> 预算 500\n\n",
			caret: "> 报价 537\n>\n> 预算 500\n\n".length,
		},
	);
	// 已有文字时与前文隔一空行，替换选中的部分。
	const result = quoteInsertion("请核对：旧文字", 4, 7, "差额 37", 16000);
	assert.equal(result.value, "请核对：\n\n> 差额 37\n\n");
	assert.equal(quoteInsertion("第一段\n", 4, 4, "引用", 16000).value, "第一段\n\n> 引用\n\n");
	assert.equal(quoteInsertion("草".repeat(15995), 15995, 15995, "超出上限", 16000), undefined);
});

test("@ 查询只在行首或空白之后识别，查询中不含空白与 @", () => {
	const { mentionQuery } = load("agent.js").agentUI;
	const at = (value, caret = value.length) => {
		const found = mentionQuery(value, caret);
		return found && { ...found };
	};
	assert.deepEqual(at("@"), { start: 0, query: "" });
	assert.deepEqual(at("请看 @预算"), { start: 3, query: "预算" });
	assert.deepEqual(at("第一行\n@报价.pdf"), { start: 4, query: "报价.pdf" });
	assert.equal(at("邮箱 a@b.com"), undefined);
	assert.equal(at("@预算 表"), undefined);
	assert.deepEqual(at("@预算 表", 3), { start: 0, query: "预算" });
	assert.equal(at("@@"), undefined);
});

test("「/」查询只在输入框开头识别，光标仍在第一个词里", () => {
	const { slashQuery } = load("agent.js").agentUI;
	const at = (value, caret = value.length) => {
		const found = slashQuery(value, caret);
		return found && { ...found };
	};
	assert.deepEqual(at("/"), { start: 0, query: "" });
	assert.deepEqual(at("/com"), { start: 0, query: "com" });
	assert.deepEqual(at("/权限"), { start: 0, query: "权限" });
	assert.deepEqual(at("/compact 之后", 4), { start: 0, query: "com" });
	assert.equal(at("/compact 之后"), undefined);
	assert.equal(at("请看 /tmp"), undefined);
	assert.equal(at("第一行\n/new"), undefined);
	assert.equal(at("/usr/bin"), undefined);
});

/**
 * 补全器的最小 DOM 替身与输入模拟：补全器只用到这些属性与方法。
 * @returns {object} agentUI、输入框与列表替身，以及输入、按键、读取候选与高亮项的工具
 */
function pickerHarness() {
	const node = (text) => ({
		text,
		children: [],
		attributes: {},
		hidden: true,
		setAttribute(name, value) {
			this.attributes[name] = value;
		},
		removeAttribute(name) {
			delete this.attributes[name];
		},
		append(...items) {
			this.children.push(...items);
		},
		replaceChildren(...items) {
			this.children = items;
		},
		scrollIntoView() {},
		addEventListener() {},
	});
	const window = {
		flowerUI: { element: (_tag, _className, text) => node(text), icon() {}, button() {}, mark() {}, softScroll() {} },
	};
	runInNewContext(readFileSync(new URL("../workbench/ui/agent.js", import.meta.url), "utf8"), {
		window,
		setTimeout,
		clearTimeout,
		Event,
	});
	const listeners = {};
	const input = {
		...node(),
		value: "",
		selectionStart: 0,
		selectionEnd: 0,
		addEventListener(kind, listener) {
			listeners[kind] = listener;
		},
	};
	const list = node();
	const optionNames = (children) =>
		children.filter((child) => child.attributes.role === "option").map((option) => option.children[0].text);
	// 每次渲染列表时的候选名称，用来断言某一项（如占位行）从未出现。
	const rendered = [];
	const replace = list.replaceChildren;
	list.replaceChildren = function (...items) {
		replace.apply(this, items);
		rendered.push(optionNames(items));
	};
	return {
		agentUI: window.agentUI,
		input,
		list,
		rendered,
		type(value) {
			input.value = value;
			input.selectionStart = input.selectionEnd = value.length;
			listeners.input();
		},
		press(key) {
			listeners.keydown({ key, keyCode: 0, preventDefault() {}, stopImmediatePropagation() {} });
		},
		// 插件替换输入区后只移光标：内核在输入框上发 flower-caret（ui/kernel/slots.js）。
		caret(at) {
			input.selectionStart = input.selectionEnd = at;
			listeners["flower-caret"]();
		},
		// 候选名称，不含分组标题；列表收起时为空。
		names: () => (list.hidden ? [] : optionNames(list.children)),
		highlighted: () =>
			list.children.find((option) => option.id === input.attributes["aria-activedescendant"])?.children[0].text,
	};
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// 「/」菜单首屏：120 ms 合并输入，没有缓存时再等读取最多 150 ms。
const settle = 350;

/** 可以从外部决定结果的读取，记录调用次数。 */
function deferredLoads() {
	const pending = [];
	return {
		pending,
		load: () =>
			new Promise((resolve, reject) => {
				pending.push({ resolve, reject });
			}),
	};
}

// /compact 停用，与首页草稿一致：方向键可以停在停用项上，补入技能时高亮也要保持在它上面。
const slashCommands = [
	{ name: "new", label: "新会话", blocked: () => "" },
	{ name: "compact", label: "压缩上下文", blocked: () => "发送第一条消息后可用" },
];
const qaSkill = { id: "qa-report", name: "qa-report", description: "整理测试日报" };

test("补全列表刚打开时连续输入，合并后的查询仍标记为打开后的第一次", async () => {
	const { agentUI, input, list, type } = pickerHarness();
	const calls = [];
	agentUI.completionPicker(input, list, [
		{
			detect: agentUI.slashQuery,
			async search(query, fresh) {
				calls.push([query, fresh]);
				return [query];
			},
			describe: (item) => ({ name: item }),
			empty: "",
			pick() {},
		},
	]);
	type("/");
	await pause(40);
	type("/q");
	await pause(200);
	assert.deepEqual(calls, [["q", true]]);
	type("/qa");
	await pause(200);
	assert.deepEqual(calls.at(-1), ["qa", false]);
	assert.equal(list.hidden, false);
	// 关闭后再打开，又是第一次查询。
	type("请看");
	type("/");
	await pause(200);
	assert.deepEqual(calls.at(-1), ["", true]);
});

test("「/」先列出命令，技能读完后补入仍开着的菜单，高亮保持在原命令上（含停用命令）", async () => {
	const { agentUI, input, list, type, press, names, highlighted } = pickerHarness();
	const skills = deferredLoads();
	let picker;
	const source = agentUI.slashSource({
		commands: slashCommands,
		workspace: () => "甲",
		loadSkills: skills.load,
		onSkills: () => picker.update(),
		pick() {},
	});
	picker = agentUI.completionPicker(input, list, [source]);
	type("/");
	await pause(settle);
	assert.deepEqual(names(), ["/new", "/compact", "正在读取技能…"]);
	assert.equal(highlighted(), "/new");
	press("ArrowDown");
	assert.equal(highlighted(), "/compact");
	skills.pending[0].resolve([qaSkill]);
	await pause(settle);
	assert.deepEqual(names(), ["/new", "/compact", "/qa-report"]);
	assert.equal(highlighted(), "/compact");
	assert.equal(skills.pending.length, 1);
});

test("「/」读取中关闭后读完不重新打开；再次打开先用缓存并后台重读，失败保留旧列表", async () => {
	const { agentUI, input, list, type, press, names } = pickerHarness();
	const skills = deferredLoads();
	let picker;
	const source = agentUI.slashSource({
		commands: slashCommands,
		workspace: () => "甲",
		loadSkills: skills.load,
		onSkills: () => picker.update(),
		pick() {},
	});
	picker = agentUI.completionPicker(input, list, [source]);
	type("/");
	await pause(settle);
	press("Escape");
	assert.equal(list.hidden, true);
	skills.pending[0].resolve([qaSkill]);
	await pause(settle);
	assert.equal(list.hidden, true);
	assert.equal(input.value, "/");
	// 再次打开：缓存立即显示，同时发起第二次读取；读取失败时仍是旧列表。
	type("/");
	await pause(settle);
	assert.deepEqual(names(), ["/new", "/compact", "/qa-report"]);
	assert.equal(skills.pending.length, 2);
	skills.pending[1].reject(new Error("工作区已切换"));
	await pause(settle);
	assert.deepEqual(names(), ["/new", "/compact", "/qa-report"]);
});

test("「/」只匹配技能时读取中显示占位、读完无匹配即收起；同一工作区不重复读取，清空后重读，没有工作区时不读", async () => {
	const { agentUI, input, list, type, names } = pickerHarness();
	const skills = deferredLoads();
	let space = "甲";
	let picker;
	const source = agentUI.slashSource({
		commands: slashCommands,
		workspace: () => space,
		loadSkills: skills.load,
		onSkills: () => picker.update(),
		pick() {},
	});
	picker = agentUI.completionPicker(input, list, [source]);
	type("/zz");
	await pause(settle);
	assert.deepEqual(names(), ["正在读取技能…"]);
	type("/zzz");
	await pause(settle);
	assert.equal(skills.pending.length, 1);
	skills.pending[0].resolve([qaSkill]);
	await pause(settle);
	assert.equal(list.hidden, true);
	// 清空缓存后重新读取，命令照常列出。
	source.clear();
	type("请看");
	type("/");
	await pause(settle);
	assert.deepEqual(names(), ["/new", "/compact", "正在读取技能…"]);
	assert.equal(skills.pending.length, 2);
	// 没有工作区：只有命令，不读取技能。
	space = undefined;
	type("请看");
	type("/");
	await pause(settle);
	assert.deepEqual(names(), ["/new", "/compact"]);
	assert.equal(skills.pending.length, 2);
});

test("「/」打开时读取在等待窗口内完成：首屏直接带技能，不出现占位行", async () => {
	const { agentUI, input, list, type, names, rendered } = pickerHarness();
	let picker;
	const source = agentUI.slashSource({
		commands: slashCommands,
		workspace: () => "甲",
		loadSkills: () => pause(40).then(() => [qaSkill]),
		onSkills: () => picker.update(),
		pick() {},
	});
	picker = agentUI.completionPicker(input, list, [source]);
	type("/");
	await pause(settle);
	assert.deepEqual(names(), ["/new", "/compact", "/qa-report"]);
	assert(!rendered.some((shown) => shown.includes("正在读取技能…")), "本地读取很快时不应闪出占位行");
});

test("「/」技能读完后立即补入，不再等输入合并", async () => {
	const { agentUI, input, list, type, names } = pickerHarness();
	const skills = deferredLoads();
	let picker;
	const source = agentUI.slashSource({
		commands: slashCommands,
		workspace: () => "甲",
		loadSkills: skills.load,
		onSkills: () => picker.update(),
		pick() {},
	});
	picker = agentUI.completionPicker(input, list, [source]);
	type("/");
	await pause(settle);
	assert.deepEqual(names(), ["/new", "/compact", "正在读取技能…"]);
	skills.pending[0].resolve([qaSkill]);
	// 输入合并是 120 ms；数据到达后的重查不经过它。
	await pause(40);
	assert.deepEqual(names(), ["/new", "/compact", "/qa-report"]);
});

test("插件编辑器只移光标（flower-caret）时补全列表按新光标重查：移出查询就关上，移回再打开", async () => {
	const { agentUI, input, list, type, caret, names } = pickerHarness();
	agentUI.completionPicker(input, list, [
		{
			detect: agentUI.slashQuery,
			search: async (query) => ["new", "compact"].filter((name) => name.startsWith(query)),
			describe: (item) => ({ name: item }),
			empty: "",
			pick() {},
		},
	]);
	type("/n");
	await pause(200);
	assert.deepEqual(names(), ["new"]);
	caret(0);
	assert.equal(list.hidden, true);
	caret(2);
	await pause(200);
	assert.deepEqual(names(), ["new"]);
});

test("「@」子代理排在文件前并分组，计划模式只列只读角色，选中走点名；没有角色时文件不加分组", async () => {
	const { agentUI, input, list, type, press, names } = pickerHarness();
	// 选中候选时补全器删去查询文字并通知输入框；替身只需记下光标。
	input.setSelectionRange = (start, end) => {
		input.selectionStart = start;
		input.selectionEnd = end;
	};
	input.dispatchEvent = () => true;
	const roles = [
		{ name: "code-reviewer", label: "code-reviewer", description: "审查改动", write: false },
		{ name: "worker", label: "执行", description: "执行子代理", write: true },
	];
	let plan = false;
	const picked = [];
	let picker;
	const source = agentUI.mentionSource({
		search: async (query) => ["src/review.md", "docs/a.md"].filter((path) => path.includes(query)),
		pick: (path) => picked.push(["file", path]),
		agents: {
			workspace: () => "甲",
			load: async () => roles,
			onLoad: () => picker.update(),
			allowed: (agent) => !plan || !agent.write,
			pick: (agent) => picked.push(["agent", agent.name]),
		},
	});
	picker = agentUI.completionPicker(input, list, [source]);
	type("请 @");
	await pause(settle);
	assert.deepEqual(names(), ["@code-reviewer", "@执行", "review.md", "a.md"]);
	const groups = list.children.filter((child) => child.attributes.role === "presentation").map(({ text }) => text);
	assert.deepEqual(groups, ["子代理", "文件"]);
	type("请 @rev");
	await pause(settle);
	assert.deepEqual(names(), ["@code-reviewer", "review.md"]);
	press("Enter");
	assert.deepEqual(picked, [["agent", "code-reviewer"]]);
	assert.equal(input.value, "请 ");

	plan = true;
	type("请 @");
	await pause(settle);
	assert.deepEqual(names(), ["@code-reviewer", "review.md", "a.md"]);
	type("请 @docs");
	await pause(settle);
	assert.deepEqual(names(), ["a.md"]);
	assert.equal(list.children.filter((child) => child.attributes.role === "presentation").length, 0);
});
