// 墨刻代码区配色：底色与回复代码块一致（--code-bg #1c1e23），语法色取 GitHub 深色。
document.addEventListener("securitypolicyviolation", (e) => console.error(`FRAME-CSP ${e.violatedDirective} ${e.blockedURI} ${e.sample}`));
self.MonacoEnvironment = {
	getWorkerUrl: () => "./monaco/vs/assets/editor.worker-Dpo8bqBT.js",
};
const started = performance.now();
require.config({ paths: { vs: "./monaco/vs" } });
require(["vs/editor/editor.main"], () => {
	console.log(`LOADED ${Math.round(performance.now() - started)}ms`);
	monaco.editor.defineTheme("moke-ink", {
		base: "vs-dark",
		inherit: true,
		rules: [
			{ token: "comment", foreground: "8b949e" },
			{ token: "keyword", foreground: "ff7b72" },
			{ token: "string", foreground: "a5d6ff" },
			{ token: "number", foreground: "79c0ff" },
			{ token: "type", foreground: "ffa657" },
			{ token: "identifier", foreground: "e6e8ed" },
			{ token: "delimiter", foreground: "c9ccd3" },
		],
		colors: {
			"editor.background": "#1c1e23",
			"editor.foreground": "#e6e8ed",
			"editorLineNumber.foreground": "#5c616e",
			"editorLineNumber.activeForeground": "#c9ccd3",
			"editor.lineHighlightBackground": "#23262d",
			"editor.lineHighlightBorder": "#00000000",
			"editor.selectionBackground": "#3a4252",
			"editorGutter.background": "#1c1e23",
			"minimap.background": "#1c1e23",
			"editorWidget.background": "#25282f",
			"editorWidget.border": "#2d3038",
			"input.background": "#1c1e23",
			"focusBorder": "#e4587a",
			"scrollbarSlider.background": "#ffffff1a",
			"diffEditor.insertedLineBackground": "#2ea04324",
			"diffEditor.removedLineBackground": "#f8514926",
			"diffEditor.insertedTextBackground": "#2ea04355",
			"diffEditor.removedTextBackground": "#f8514955",
			"diffEditorGutter.insertedLineBackground": "#2ea04333",
			"diffEditorGutter.removedLineBackground": "#f8514933",
			"editorStickyScroll.background": "#1c1e23",
			"editorStickyScrollHover.background": "#23262d",
		},
	});
	const font = { fontFamily: '"JetBrains Mono", "HarmonyOS Sans SC", Consolas, monospace', fontSize: 12.5, lineHeight: 20 };
	const source = [
		"// 订单报表：读取工作簿，按类别汇总并写出报告",
		'import { readWorkbook } from "./workbook.js";',
		"",
		"/** 按类别汇总金额。 */",
		"export function summarize(rows) {",
		"  const totals = new Map();",
		"  for (const row of rows) {",
		"    if (!row.amount) continue;",
		"    const key = row.category ?? \"未分类\";",
		"    totals.set(key, (totals.get(key) ?? 0) + row.amount);",
		"  }",
		"  return [...totals].sort((a, b) => b[1] - a[1]);",
		"}",
		"",
		"export async function report(path) {",
		"  const rows = await readWorkbook(path);",
		"  const lines = summarize(rows).map(([name, total]) => `${name}: ${total.toFixed(2)}`);",
		"  return [\"# 订单报告\", \"\", ...lines].join(\"\\n\");",
		"}",
		...Array.from({ length: 40 }, (_, i) => `// 第 ${i + 20} 行：后续处理步骤 ${i + 1}`),
	].join("\n");
	const isDiff = location.hash === "#diff";
	if (!isDiff) {
		const editor = monaco.editor.create(document.getElementById("editor"), {
			value: source, language: "javascript", theme: "moke-ink", readOnly: true, domReadOnly: true, automaticLayout: true,
			minimap: { enabled: true, renderCharacters: false }, stickyScroll: { enabled: true }, scrollBeyondLastLine: false,
			renderLineHighlight: "line", padding: { top: 8 }, ...font,
		});
		window.addEventListener("message", (event) => {
			if (event.data === "find") { editor.focus(); editor.getAction("actions.find").run(); }
			if (event.data === "sticky") { editor.trigger("spike", "closeFindWidget"); editor.setScrollTop(200); }
		});
	} else {
		const before = "# 项目计划\n\n周三提交初稿。\n评审安排在下周一。\n\n## 风险\n- 数据延迟\n";
		const after = "# 项目计划\n\n周五提交初稿。\n负责人：林晓\n评审安排在下周一。\n\n## 风险\n- 数据延迟\n- 客户反馈未齐\n";
		const diff = monaco.editor.createDiffEditor(document.getElementById("editor"), {
			theme: "moke-ink", readOnly: true, automaticLayout: true, renderSideBySide: false, minimap: { enabled: false },
			scrollBeyondLastLine: false, padding: { top: 8 }, ...font,
		});
		diff.setModel({ original: monaco.editor.createModel(before, "markdown"), modified: monaco.editor.createModel(after, "markdown") });
		window.addEventListener("message", (event) => {
			if (event.data === "last") diff.updateOptions({ renderSideBySide: true, useInlineViewWhenSpaceIsLimited: false });
		});
	}
	setTimeout(() => parent.postMessage("ready", "*"), 900);
}, (error) => console.error(`LOAD-FAIL ${error}`));
