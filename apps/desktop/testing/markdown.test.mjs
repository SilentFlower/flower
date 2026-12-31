import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import dos from "@highlightjs/cdn-assets/es/languages/dos.min.js";
import powershell from "@highlightjs/cdn-assets/es/languages/powershell.min.js";
import hljs from "@highlightjs/cdn-assets/highlight.min.js";
import { parseHTML } from "linkedom";
import * as marked from "marked";
import * as flowerMarkdownSyntax from "../workbench/ui/markdown-syntax.mjs";
import assert from "./dom-assert.mjs";

const source = readFileSync(new URL("../workbench/ui/markdown.js", import.meta.url), "utf8");
// 与页面中的语言文件一致：常用语言包之外另加 PowerShell 与批处理。
hljs.registerLanguage("powershell", powershell);
hljs.registerLanguage("dos", dos);

function render(markdown, workspace, check) {
	// 不注入 KaTeX：公式停在占位，由 Windows 实机验收核对绘制结果。
	const window = { marked, hljs, flowerMarkdownSyntax };
	let html;
	const document = {
		createElement() {
			return {
				set innerHTML(value) {
					html = value;
				},
				content: { childNodes: [] },
			};
		},
		head: { append() {} },
	};
	runInNewContext(source, { window, document, URL });
	const root = { addEventListener() {} };
	const paths = workspace && {
		resolve: (text) => window.flowerMarkdown.workspacePath(workspace, text),
		check,
		hydrate(_root, refresh) {
			assert.equal(typeof refresh, "function");
		},
	};
	window.flowerMarkdown.view(root, () => assert.fail("渲染不得打开链接"), paths).update(markdown);
	return html;
}

function workspacePath(root, text) {
	const window = { marked, hljs, flowerMarkdownSyntax };
	runInNewContext(source, { window, document: { createElement: () => ({}), head: { append() {} } }, URL });
	return window.flowerMarkdown.workspacePath(root, text);
}

test("渲染中文强调、嵌套列表、引用、代码和 GFM 表格", () => {
	const text =
		"# 你好\n\n- **查看工作区**：列出目录\n  - *只读*\n\n> 使用 `notes.txt`\n\n```text\n<代码>&\n```\n\n| 列 | 值 |\n| - | - |\n| 资产 | 1 |";
	const html = render(text);
	assert.match(html, /<h1>你好<\/h1>/);
	assert.match(html, /<ul>\s*<li><strong>查看工作区<\/strong>：列出目录\s*<ul>\s*<li><em>只读<\/em>/);
	assert.match(html, /<blockquote>\s*<p>使用 <code>notes\.txt<\/code>/);
	assert.match(
		html,
		/<div class="code-block" data-kind="text"><div class="code-header"><span class="code-language">text<\/span><button type="button" class="code-copy" data-code-copy><svg class="icon" aria-hidden="true"><use href="#icon-copy"\/><\/svg><span>复制<\/span><\/button><\/div><pre class="soft-scroll"[^>]*><code class="hljs language-text">&lt;代码&gt;&amp;<\/code><\/pre><\/div>/,
	);
	assert.match(html, /<div class="markdown-table-scroll soft-scroll"[^>]*><table>/);
	assert.match(render("首段\n\n等待 **半个"), /<p>等待 \*\*半个<\/p>/);
	assert.match(render("首段\n\n等待 **半个**"), /<strong>半个<\/strong>/);
});

test("HTML、图片和非网页地址以字面显示，网页地址只能通过应用交互", () => {
	const html = render(
		[
			'<img src="https://example.test/raw.png">',
			'行内 <b class="标记">文本</b> ![封面](https://example.test/cover.png)',
			"[本机](file:///notes.txt) [账号](https://user@example.test/path)",
			"[文档](https://example.test/docs?x=1&y=2)",
		].join("\n\n"),
	);
	assert.doesNotMatch(html, /<(?:img|b)\b|href="(?:file|https?):/);
	assert.match(html, /&lt;img src=&quot;https:\/\/example\.test\/raw\.png&quot;&gt;/);
	assert.match(html, /!\[封面\]\(https:\/\/example\.test\/cover\.png\)/);
	assert.match(html, /\[本机\]\(file:\/\/\/notes.txt\)/);
	assert.match(html, /href="#" data-markdown-url="https:\/\/example\.test\/docs\?x=1&amp;y=2"/);
});

test("裸网址遇到全角标点即截断，中文路径、半角结尾、www 与显式链接不变", () => {
	const links = (text) =>
		[...render(text).matchAll(/data-markdown-url="([^"]*)"[^>]*>([^<]*)<\/a>/g)].map((m) => m.slice(1));
	assert.deepEqual(links("已在右侧浏览器中打开谷歌首页（https://www.google.com），搜索框已经获得焦点。"), [
		["https://www.google.com/", "https://www.google.com"],
	]);
	assert.deepEqual(links("见 https://example.com/a?b=1。然后继续"), [
		["https://example.com/a?b=1", "https://example.com/a?b=1"],
	]);
	assert.deepEqual(links("引用“https://a.example/x”结束"), [["https://a.example/x", "https://a.example/x"]]);
	assert.deepEqual(links("百科 https://zh.wikipedia.org/wiki/杭州 。"), [
		["https://zh.wikipedia.org/wiki/%E6%9D%AD%E5%B7%9E", "https://zh.wikipedia.org/wiki/杭州"],
	]);
	assert.deepEqual(links("结尾 https://example.com/a. 下一句"), [["https://example.com/a", "https://example.com/a"]]);
	assert.deepEqual(links("见 www.example.com，然后"), [["http://www.example.com/", "www.example.com"]]);
	assert.deepEqual(links("[谷歌](https://www.google.com)，后面"), [["https://www.google.com/", "谷歌"]]);
	// 截出的前缀不成网址时按普通文字显示，不把后文链接出去。
	assert.deepEqual(links("（https://（坏）"), []);
});

test("回复中的路径只解析为当前工作区内常见文件", () => {
	const windows = "C:\\Users\\demo\\财务资料";
	assert.equal(workspacePath(windows, "资料\\报价.pdf"), "资料/报价.pdf");
	assert.equal(workspacePath(windows, "./报表/汇总.xlsx"), "报表/汇总.xlsx");
	assert.equal(workspacePath(windows, "C:\\Users\\demo\\财务资料\\报表\\汇总.xlsx"), "报表/汇总.xlsx");
	assert.equal(workspacePath(windows, "c:/users/demo/财务资料/核对报告.md"), "核对报告.md");
	assert.equal(workspacePath(windows, "`预算.xlsx`"), "预算.xlsx");
	for (const outside of [
		"C:\\Users\\demo\\其他\\a.md",
		"C:\\Users\\demo\\财务资料2\\a.md",
		"../a.md",
		"资料/../a.md",
		"https://example.test/a.md",
		"file:///C:/a.md",
		"example.com",
		"v1.2",
		"npm test",
		"资料/",
	])
		assert.equal(workspacePath(windows, outside), undefined, outside);
	assert.equal(workspacePath("/home/demo/ws", "/home/demo/ws/x/y.csv"), "x/y.csv");
	assert.equal(workspacePath("/home/demo/ws", "/home/demo/WS/y.csv"), undefined);
	assert.equal(workspacePath(undefined, "a.md"), undefined);
});

test("工作区路径渲染为可激活的链接、行内代码与图片，越界路径保持原文", () => {
	const html = render(
		[
			"[分析报告](Flower-分析-1/分析报告.md) 与 `预算.xlsx`、`npm test`",
			"![趋势](图表/趋势.png) ![外部](../趋势.png) [越界](../a.md)",
			"[文档](https://example.test/docs)",
		].join("\n\n"),
		"/home/demo/ws",
	);
	assert.match(
		html,
		/<a href="#" data-workspace-path="Flower-分析-1\/分析报告.md" title="Flower-分析-1\/分析报告.md">分析报告<\/a>/,
	);
	assert.match(
		html,
		/<code class="path-ref" data-workspace-path="预算.xlsx"[^>]*role="link" tabindex="0">预算\.xlsx<\/code>/,
	);
	assert.match(html, /<code>npm test<\/code>/);
	assert.match(html, /<img class="markdown-image" data-workspace-image="图表\/趋势.png"[^>]*alt="趋势"/);
	assert.match(html, /!\[外部\]\(\.\.\/趋势\.png\)/);
	assert.match(html, /\[越界\]\(\.\.\/a\.md\)/);
	assert.match(html, /data-markdown-url="https:\/\/example\.test\/docs"/);
	// 未提供路径交互时（工作区面板预览）保持原有行为。
	assert.doesNotMatch(render("`预算.xlsx` [a](a.md)"), /data-workspace-path/);
});

test("宿主核对前路径与普通代码一致，核对后按存在、同名候选与缺失渲染", () => {
	const states = {
		"甲.md": { state: "pending", path: "甲.md" },
		"乙.md": { state: "file", path: "文档/乙.md" },
		"丙.md": { state: "choices", path: "丙.md", candidates: ["a/丙.md", "b/丙.md"] },
		"丁.md": { state: "missing" },
	};
	const html = render(
		"`甲.md` `乙.md` `丙.md` `丁.md`\n\n[甲](甲.md) [丙](丙.md) [丁](丁.md)",
		"/home/demo/ws",
		(path) => states[path],
	);
	assert.match(html, /<code data-path-pending="甲.md">甲\.md<\/code>/);
	assert.match(
		html,
		/<code class="path-ref" data-workspace-path="文档\/乙.md" title="文档\/乙.md" role="link" tabindex="0">乙\.md<\/code>/,
	);
	assert.match(html, /<code class="path-ref" data-workspace-path="丙.md" title="工作区中有 2 个同名文件"/);
	assert.match(html, /<code>丁\.md<\/code>/);
	assert.match(html, /<span data-path-pending="甲.md">甲<\/span>/);
	assert.match(html, /<a href="#" data-workspace-path="丙.md" title="工作区中有 2 个同名文件">丙<\/a>/);
	// 缺失的文件只保留链接文字，不显示 Markdown 原文。
	assert.match(html, /<\/a> 丁<\/p>/);
	assert.doesNotMatch(html, /\(丁\.md\)/);
});

const plain = (html) =>
	html
		.replace(/<[^>]+>/g, "")
		.replaceAll("&lt;", "<")
		.replaceAll("&gt;", ">")
		.replaceAll("&quot;", '"')
		.replaceAll("&#x27;", "'")
		.replaceAll("&#39;", "'")
		.replaceAll("&amp;", "&");

test("代码块按标注语言高亮，标题栏显示原始标记，复制按钮不进入代码", () => {
	const samples = {
		ts: "const total: number = items.length; // 合计\nexport type Row = { id: string };",
		python: "def main():\n    return {'ok': True}",
		json: '{"name": "flower", "count": 3}',
		bash: 'npm test && echo "完成"',
		powershell: 'Get-ChildItem -Path "C:\\data" | Where-Object { $_.Length -gt 1 }',
		ps1: "$items = @(1, 2)",
		bat: "@echo off\nset NAME=flower",
	};
	for (const [language, code] of Object.entries(samples)) {
		const html = render(`\`\`\`${language}\n${code}\n\`\`\``);
		assert.match(html, new RegExp(`<span class="code-language">${language}</span>`), language);
		assert.match(html, /<code class="hljs language-[a-z0-9]+">[\s\S]*<span class="hljs-/, language);
		const inner = html.match(/<code[^>]*>([\s\S]*)<\/code>/)[1];
		assert.equal(plain(inner), code, `${language} 去掉标签后与原文一致`);
	}
	// 未标注语言：纯文本，标题栏显示「文本」，复制按钮照常。
	const bare = render("```\nconst a = 1;\n```");
	assert.match(
		bare,
		/<div class="code-header"><span class="code-language">文本<\/span><button[^>]*data-code-copy>.*<span>复制<\/span><\/button><\/div><pre[^>]*><code>const a = 1;<\/code>/,
	);
	// 不认识的语言（含 Mermaid）显示原始标记，不高亮，不自动识别。
	const mermaid = render("```mermaid info\ngraph TD; A-->B\n```");
	assert.match(mermaid, /<span class="code-language">mermaid<\/span>/);
	assert.match(mermaid, /<code>graph TD; A--&gt;B<\/code>/);
	assert.match(render("    const a = 1;"), /<div class="code-header"><span class="code-language">文本<\/span><button/);
	// 超长代码块按纯文本显示。
	const long = `let a = 1;\n`.repeat(flowerMarkdownSyntax.HIGHLIGHT_LIMIT / 10);
	assert.doesNotMatch(render(`\`\`\`js\n${long}\`\`\``), /hljs-/);
	assert.match(render(`\`\`\`js\n${long.slice(0, 2000)}\`\`\``), /hljs-/);
});

test("文稿卡片：邮件、文稿与带主题行的纯文本按正文显示，复制到的是原文；没标语言的文字换行，代码不受影响", () => {
	const block = (source) => {
		const { document } = parseHTML(`<main>${render(source)}</main>`);
		const node = document.querySelector(".code-block");
		return {
			kind: node.dataset.kind,
			title: node.querySelector(".code-language").textContent,
			text: node.querySelector("pre > code").textContent,
			bold: node.querySelector("strong")?.textContent,
			html: node.innerHTML,
		};
	};
	const mail = "Subject: Outage <now>\n\nHello & hi,";
	const fence = (lang, text) => `\`\`\`${lang}\n${text}\n\`\`\``;
	for (const lang of ["邮件", "email", "Email", "text", ""]) {
		const shown = block(fence(lang, mail));
		assert.deepEqual([shown.kind, shown.title, shown.text.trimEnd()], ["draft", "邮件", mail], lang);
		assert.equal(shown.bold, "Subject: Outage <now>");
	}
	assert.deepEqual(
		["文稿", "draft"].map((lang) => block(fence(lang, "各位同事：\n明天停电。")).title),
		["文稿", "文稿"],
	);
	assert.equal(block(fence("邮件", "主题：周报\n正文")).bold, "主题：周报");
	assert.deepEqual([block(fence("text", "┌──┐\n└──┘")).kind, block(fence("", "普通输出")).kind], ["text", "text"]);
	const code = block(fence("yaml", "subject: 不是邮件"));
	assert.deepEqual([code.kind, code.bold], [undefined, undefined]);
});

test("同一原文两次渲染输出一致，流式更新不会反复替换节点", () => {
	const text = "## 例子\n\n```ts\nconst a = 1;\n```\n\n面积 $x^2$，以及\n\n$$\n\\int_0^1 x\\,dx\n$$";
	assert.equal(render(text), render(text));
});

test("公式输出占位并保留原文，价格与代码中的 $ 保持原样", () => {
	const html = render(
		[
			"$$\\int_0^1 x^2\\,dx$$",
			"\\[a^2+b^2=c^2\\]",
			"欧拉 \\(e^{i\\pi}+1=0\\) 与面积 $x^2$，段内 $$y$$",
			"价格 $5 和 $10，a $ b $ c，$x$5",
			"代码 `$x$` 与 \\$5",
			"```\n$x$\n```",
			'引号 $a<"b"$',
			"参考文献 \\[1\\] 与 \\[2\\]",
			"\\[注\\] 这是说明",
			"段落第一行\n\\[\nE=mc^2\n\\]",
		].join("\n\n"),
	);
	assert.match(
		html,
		/<div class="math-block soft-scroll" tabindex="0" aria-label="公式" data-tex="\\int_0\^1 x\^2\\,dx" data-source="\$\$\\int_0\^1 x\^2\\,dx\$\$" data-display>\$\$\\int_0\^1 x\^2\\,dx\$\$<\/div>/,
	);
	assert.match(
		html,
		/<div class="math-block[^>]*data-tex="a\^2\+b\^2=c\^2" data-source="\\\[a\^2\+b\^2=c\^2\\\]" data-display>/,
	);
	assert.match(html, /<span class="math-inline" data-tex="e\^\{i\\pi\}\+1=0" data-source="\\\(e\^\{i\\pi\}\+1=0\\\)">/);
	assert.match(html, /<span class="math-inline" data-tex="x\^2" data-source="\$x\^2\$">\$x\^2\$<\/span>/);
	assert.match(html, /<span class="math-inline" data-tex="y" data-source="\$\$y\$\$" data-display>/);
	assert.match(html, /<p>价格 \$5 和 \$10，a \$ b \$ c，\$x\$5<\/p>/);
	assert.match(html, /<p>代码 <code>\$x\$<\/code> 与 \$5<\/p>/);
	assert.match(html, /<code>\$x\$<\/code><\/pre>/);
	assert.match(
		html,
		/data-tex="a&lt;&quot;b&quot;" data-source="\$a&lt;&quot;b&quot;\$">\$a&lt;&quot;b&quot;\$<\/span>/,
	);
	// 段内的 \[…\] 是 Markdown 转义的方括号；独占行时才是块级公式。
	assert.match(html, /<p>参考文献 \[1\] 与 \[2\]<\/p>/);
	assert.match(html, /<p>\[注\] 这是说明<\/p>/);
	assert.match(html, /<p>段落第一行<\/p>\s*<div class="math-block[^>]*data-tex="E=mc\^2"/);
	assert.equal(html.match(/data-tex=/g).length, 7);
	// 块级公式不跨空行：相隔几段的 $$ 不配成一对。
	const apart = render("$$x$$ 后面文字\n\n中间段\n\n$$y$$");
	assert.match(
		apart,
		/<p><span class="math-inline" data-tex="x"[^>]*>\$\$x\$\$<\/span> 后面文字<\/p>\s*<p>中间段<\/p>\s*<div class="math-block[^>]*data-tex="y"/,
	);
});

test("流式输出长代码块时，未变的代码块始终命中高亮缓存", () => {
	const counts = new Map();
	const spy = {
		getLanguage: (name) => hljs.getLanguage(name),
		highlight(code, options) {
			counts.set(code, (counts.get(code) ?? 0) + 1);
			return hljs.highlight(code, options);
		},
	};
	const window = { marked, hljs: spy, flowerMarkdownSyntax };
	const document = {
		createElement: () => ({ content: { childNodes: [] } }),
		head: { append() {} },
	};
	runInNewContext(source, { window, document, URL });
	const view = window.flowerMarkdown.view({ addEventListener() {} }, () => {});
	const stable = "const stable = true;";
	const line = `const wide = '${"x".repeat(200)}';\n`;
	// 每个中间版本约数万字符，300 个版本远超缓存的字符容量，较早的版本被淘汰。
	for (let step = 100; step <= 400; step++) view.update(`\`\`\`ts\n${stable}\n\`\`\`\n\n\`\`\`js\n${line.repeat(step)}`);
	assert.equal(counts.get(stable), 1);
	assert.equal(counts.size, 302);
});

/**
 * 在 linkedom 的真实节点上渲染：插件代码块的保留与重画靠节点比较，要真实 DOM。
 * @param {object} [blocks] 代码块渲染的登记 @param {object} [globals] 额外的全局（如 ResizeObserver 替身）
 * @returns {{root: HTMLElement, view: object, warnings: string[]}} 回复节点、视图与告警
 */
function liveView(blocks, globals = {}) {
	const { document } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
	// 给一个空的 KaTeX，免得补载缺失的库。
	const window = { marked, hljs, flowerMarkdownSyntax, katex: { render() {} } };
	const warnings = [];
	runInNewContext(source, {
		window,
		document,
		URL,
		console: { warn: (...args) => warnings.push(args.join(" ")) },
		...globals,
	});
	const root = document.getElementById("root");
	return { root, view: window.flowerMarkdown.view(root, () => {}, undefined, blocks), warnings };
}

/** 假的代码块登记：set 换掉或注销一种语言，版本加一。@returns {object} 登记 */
function blockRegistry() {
	const entries = new Map();
	let version = 0;
	return {
		find: (lang) => entries.get(lang),
		version: () => version,
		set(lang, render) {
			if (render) entries.set(lang, { render, plugin: "qa" });
			else entries.delete(lang);
			version++;
		},
	};
}

test("插件代码块：只在开启的回复里按语言交给插件；原文、完成状态或登记变了才重画，出错与注销露出普通代码块", () => {
	const blocks = blockRegistry();
	const calls = [];
	blocks.set("chart", (code, el, { done }) => {
		calls.push([code, done]);
		el.textContent = `图表 ${code} ${done ? "完成" : "生成中"}`;
	});
	const { root, view, warnings } = liveView(blocks);
	const holder = () => root.querySelector('[data-part="message-block"]');
	// 代码块还在输出：围栏没闭合也先画。
	view.update("前言\n\n```chart\na=1", false);
	assert.deepEqual(calls, [["a=1", false]]);
	assert.equal(holder().dataset.block, "chart");
	assert.equal(holder().textContent, "图表 a=1 生成中");
	// 后面的正文继续增长、代码块原文不变：已画好的块原样保留，不再调 render。
	const drawn = holder();
	view.update("前言\n\n```chart\na=1\n```\n\n后", false);
	view.update("前言\n\n```chart\na=1\n```\n\n后面的话", false);
	assert.equal(calls.length, 1);
	assert.equal(holder(), drawn);
	view.update("前言\n\n```chart\na=2\n```\n\n后面的话", false);
	assert.deepEqual(calls.at(-1), ["a=2", false]);
	// 最后一段文字显示后状态才变为完成：原文相同也再画一次最终结果，之后不再重复。
	view.update("前言\n\n```chart\na=2\n```\n\n后面的话", true);
	assert.deepEqual(calls.at(-1), ["a=2", true]);
	assert.equal(holder().textContent, "图表 a=2 完成");
	const count = calls.length;
	view.update("前言\n\n```chart\na=2\n```\n\n后面的话", true);
	view.redraw();
	assert.equal(calls.length, count);
	// 列表里的代码块：列表之后的正文增长时同样保留。
	view.update("- 一\n\n  ```chart\n  c\n  ```\n", false);
	const nested = holder();
	view.update("- 一\n\n  ```chart\n  c\n  ```\n\n尾巴", false);
	assert.equal(holder(), nested);
	assert.deepEqual(calls.at(-1), ["c", false]);
	// 同一列表后面的项还在输出：整个列表每帧都换，画好的块挪进新列表，不再调 render。
	view.update("1. 第一步\n\n   ```chart\n   d\n   ```\n2. 第", false);
	const inList = holder();
	const drawnCount = calls.length;
	view.update("1. 第一步\n\n   ```chart\n   d\n   ```\n2. 第二", false);
	view.update("1. 第一步\n\n   ```chart\n   d\n   ```\n2. 第二步", false);
	assert.equal(holder(), inList);
	assert.equal(calls.length, drawnCount);
	assert.equal(root.querySelector("ol > li:last-child").textContent.trim(), "第二步");
	// 语言取围栏后的第一个词、不分大小写；别的语言仍是普通代码块。
	view.update("```Chart 标题\nb\n```\n\n```js\nx\n```", true);
	assert.deepEqual(calls.at(-1), ["b", true]);
	assert.equal(root.querySelectorAll(":scope > .code-block").length, 1);
	// 登记变化后重画：render 抛错时显示普通代码块并告警，注销后变回普通代码块。
	blocks.set("chart", () => {
		throw new Error("坏了");
	});
	view.redraw();
	assert.ok(holder().querySelector(".code-block [data-code-copy]"), "出错时显示普通代码块");
	assert.match(warnings.join("\n"), /插件「qa」渲染的代码块「chart」未能显示/);
	blocks.set("chart");
	view.redraw();
	assert.ok(!holder());
	assert.equal(root.querySelectorAll(":scope > .code-block").length, 2);

	// 没开启的回复（群聊、侧边追问、导出）同样的语言也是普通代码块。
	const plain = liveView();
	plain.view.update("```chart\na=1\n```");
	assert.ok(!plain.root.querySelector("[data-block]"));
	assert.ok(plain.root.querySelector(".code-block"));
});

test("插件代码块：在页面里但看不见（右栏追问页没打开、设置页盖住会话）时先不画，等有了尺寸再画，插件量得到实际宽度", () => {
	const blocks = blockRegistry();
	const calls = [];
	blocks.set("chart", (code, _el, { done }) => calls.push([code, done]));
	let resized;
	let observing = 0;
	class ResizeObserver {
		constructor(callback) {
			resized = callback;
		}
		observe() {
			observing++;
		}
		disconnect() {
			observing--;
		}
	}
	const { root, view } = liveView(blocks, { ResizeObserver });
	let visible = false;
	root.getClientRects = () => (visible ? [{}] : []);
	view.update("```chart\n1\n```", true);
	view.flush();
	assert.deepEqual(calls, [], "看不见时不画");
	assert.equal(observing, 1, "只等一次");
	// 尺寸变化但仍看不见：继续等。
	resized();
	assert.deepEqual(calls, []);
	visible = true;
	resized();
	assert.deepEqual(calls, [["1", true]]);
	assert.equal(observing, 0, "画完不再观察");
	// 显示着时照常立即画。
	view.update("```chart\n2\n```", true);
	assert.deepEqual(calls.at(-1), ["2", true]);
});
