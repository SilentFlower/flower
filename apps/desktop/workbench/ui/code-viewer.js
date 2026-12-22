(() => {
	// 只认一次父页面交来的私有端口；之后所有内容都经端口传入，本页不读文件、不访问主进程。
	const vs = new URL("../../node_modules/monaco-editor/min/vs", location.href).href;
	// 后台线程文件名带构建哈希，随 monaco-editor 版本固定；打包脚本逐个核对这些文件存在。
	const workers = {
		json: "json.worker-BJDtq78O.js",
		css: "css.worker-lEaMCAnc.js",
		scss: "css.worker-lEaMCAnc.js",
		less: "css.worker-lEaMCAnc.js",
		html: "html.worker-rsc3ukne.js",
		handlebars: "html.worker-rsc3ukne.js",
		razor: "html.worker-rsc3ukne.js",
		typescript: "ts.worker-UVPVlqGu.js",
		javascript: "ts.worker-UVPVlqGu.js",
	};
	self.MonacoEnvironment = {
		getWorkerUrl: (_module, label) => `${vs}/assets/${workers[label] ?? "editor.worker-Dpo8bqBT.js"}`,
	};
	// 语法色与 ui/code-highlight.css 一致，按代码区深浅（父页面的 --code-scheme，默认深色）取深色或浅色一组。
	const syntax = Object.fromEntries(
		Object.entries({
			dark: [
				["comment", "8b949e"],
				["keyword", "ff7b72"],
				["string", "a5d6ff"],
				["number", "79c0ff"],
				["regexp", "a5d6ff"],
				["type", "ffa657"],
				["tag", "7ee787"],
				["attribute.name", "79c0ff"],
				["attribute.value", "a5d6ff"],
				["delimiter", "c9ccd3"],
				["variable.predefined", "ffa657"],
				["predefined", "d2a8ff"],
			],
			light: [
				["comment", "57606a"],
				["keyword", "cf222e"],
				["string", "0a3069"],
				["number", "0550ae"],
				["regexp", "0a3069"],
				["type", "953800"],
				["tag", "116329"],
				["attribute.name", "0550ae"],
				["attribute.value", "0a3069"],
				["delimiter", "24292f"],
				["variable.predefined", "953800"],
				["predefined", "6f42c1"],
			],
		}).map(([scheme, rules]) => [scheme, rules.map(([token, foreground]) => ({ token, foreground }))]),
	);
	const font = {
		fontFamily: '"JetBrains Mono", "HarmonyOS Sans SC", Consolas, monospace',
		fontSize: 12.5,
		lineHeight: 20,
	};
	let port;
	let monaco;
	let code;
	let diff;
	let colors;
	let wrap = false;
	let pending = [];
	// 编辑：是否可编辑、最近一次保存时的模型版本，以及上次回报的未保存状态（变化时才发）。
	let editable = false;
	let savedVersion = 0;
	let reportedDirty = false;

	/** 按父页面的墨刻配色定义主题；颜色缺失时沿用浅色主题下的代码区取值。 */
	function theme(next = colors) {
		colors = next ?? {
			background: "#1c1e23",
			foreground: "#e6e8ed",
			line: "#2d3038",
			muted: "#8d929c",
			accent: "#e4587a",
		};
		const light = colors.scheme === "light";
		document.body.style.setProperty("--viewer-bg", colors.background);
		if (!monaco) return;
		// 浅色代码区的行高亮、选区与滚动条改用黑色半透明，深色沿用白色半透明。
		const shade = light ? "#000000" : "#ffffff";
		monaco.editor.defineTheme("flower-ink", {
			base: light ? "vs" : "vs-dark",
			inherit: true,
			rules: syntax[light ? "light" : "dark"],
			colors: {
				"editor.background": colors.background,
				"editor.foreground": colors.foreground,
				"editorGutter.background": colors.background,
				"minimap.background": colors.background,
				"editorStickyScroll.background": colors.background,
				"editorLineNumber.foreground": `${colors.muted}b3`,
				"editorLineNumber.activeForeground": colors.foreground,
				"editor.lineHighlightBackground": `${shade}0a`,
				"editor.lineHighlightBorder": "#00000000",
				"editor.selectionBackground": light ? "#c8d7f0" : "#3a4252",
				"editorWidget.background": colors.background,
				"editorWidget.border": colors.line,
				"input.background": colors.background,
				focusBorder: colors.accent,
				"scrollbarSlider.background": `${shade}1a`,
				"scrollbarSlider.hoverBackground": `${shade}2e`,
				"diffEditor.insertedLineBackground": "#2ea04324",
				"diffEditor.removedLineBackground": "#f8514926",
				"diffEditor.insertedTextBackground": "#2ea04355",
				"diffEditor.removedTextBackground": "#f8514955",
				"diffEditorGutter.insertedLineBackground": "#2ea04333",
				"diffEditorGutter.removedLineBackground": "#f8514933",
			},
		});
		monaco.editor.setTheme("flower-ink");
	}

	/** 按文件名或扩展名找 Monaco 内置语言，找不到时为纯文本。 */
	function language(path) {
		const name = path.split("/").pop().toLowerCase();
		const extension = name.includes(".") ? name.slice(name.lastIndexOf(".")) : "";
		for (const item of monaco.languages.getLanguages()) {
			if (item.filenames?.some((value) => value.toLowerCase() === name)) return item.id;
		}
		for (const item of monaco.languages.getLanguages()) {
			if (extension && item.extensions?.some((value) => value.toLowerCase() === extension)) return item.id;
		}
		return "plaintext";
	}

	/** 只读查看不显示语言服务的诊断波浪线。 */
	function quietDiagnostics() {
		for (const defaults of [monaco.typescript?.typescriptDefaults, monaco.typescript?.javascriptDefaults])
			defaults?.setDiagnosticsOptions({
				noSemanticValidation: true,
				noSyntaxValidation: true,
				noSuggestionDiagnostics: true,
			});
		monaco.json?.jsonDefaults?.setDiagnosticsOptions({ validate: false });
		for (const defaults of [monaco.css?.cssDefaults, monaco.css?.scssDefaults, monaco.css?.lessDefaults])
			defaults?.setOptions?.({ ...defaults.options, validate: false });
	}

	const shared = {
		readOnly: true,
		domReadOnly: true,
		automaticLayout: true,
		scrollBeyondLastLine: false,
		links: false,
		padding: { top: 8 },
		theme: "flower-ink",
		...font,
	};

	function report() {
		// 光标所在行在可见范围内就报光标行，否则报可见区域的第一行，供「打开方式」带上行号。
		const position = code.getPosition();
		const visible = code.getVisibleRanges()[0];
		const line =
			position && visible && position.lineNumber >= visible.startLineNumber && position.lineNumber <= visible.endLineNumber
				? position.lineNumber
				: (visible?.startLineNumber ?? 1);
		port?.postMessage({ type: "line", line });
	}

	/** 回报是否有未保存的修改，只在状态变化时发送。 */
	function reportDirty() {
		const dirty = editable && Boolean(code?.getModel()) && code.getModel().getAlternativeVersionId() !== savedVersion;
		if (dirty === reportedDirty) return;
		reportedDirty = dirty;
		port?.postMessage({ type: "dirty", dirty });
	}

	/** 交出当前全文供主页面保存；换行符按模型统一的 LF 或 CRLF。 */
	function requestSave() {
		const model = code?.getModel();
		if (!editable || !model) return;
		port?.postMessage({ type: "save", text: model.getValue(), version: model.getAlternativeVersionId() });
	}

	/** 切换可编辑状态，不换模型。@param {boolean} on 是否可编辑 */
	function setEditable(on) {
		editable = on;
		code?.updateOptions({ readOnly: !on, domReadOnly: !on });
		if (on) code?.focus();
		reportDirty();
	}

	function showCode({ path, text, line, editable: edit = false, dirty = false }) {
		document.getElementById("diff").hidden = true;
		document.getElementById("code").hidden = false;
		if (!code) {
			code = monaco.editor.create(document.getElementById("code"), {
				...shared,
				minimap: { enabled: true, renderCharacters: false },
				stickyScroll: { enabled: true },
				wordWrap: wrap ? "on" : "off",
			});
			code.onDidChangeCursorPosition(report);
			code.onDidScrollChange(report);
			code.onDidChangeModelContent(reportDirty);
			// Ctrl+S 只在内嵌页有焦点时到达这里，交给主页面保存；只读时不拦截。
			code.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, requestSave);
		}
		const previous = code.getModel();
		code.setModel(monaco.editor.createModel(text, language(path)));
		previous?.dispose();
		// 恢复未保存的草稿时没有对应的已保存版本，打开即为未保存。
		savedVersion = dirty ? -1 : code.getModel().getAlternativeVersionId();
		reportedDirty = false;
		setEditable(edit);
		if (line > 1) {
			code.revealLineInCenter(line);
			code.setPosition({ lineNumber: line, column: 1 });
		} else code.setScrollTop(0);
		report();
	}

	function showDiff({ path, original, modified, sideBySide }) {
		document.getElementById("code").hidden = true;
		document.getElementById("diff").hidden = false;
		diff ??= monaco.editor.createDiffEditor(document.getElementById("diff"), {
			...shared,
			minimap: { enabled: false },
			renderSideBySide: false,
			// 右栏通常窄于 Monaco 缺省的 900 像素，放宽到 520 像素才自动退回合并显示。
			useInlineViewWhenSpaceIsLimited: true,
			renderSideBySideInlineBreakpoint: 520,
			renderOverviewRuler: true,
			wordWrap: wrap ? "on" : "off",
		});
		diff.updateOptions({ renderSideBySide: Boolean(sideBySide) });
		const previous = diff.getModel();
		const id = language(path);
		diff.setModel({
			original: monaco.editor.createModel(original, id),
			modified: monaco.editor.createModel(modified, id),
		});
		previous?.original.dispose();
		previous?.modified.dispose();
	}

	function receive(data) {
		if (!monaco) {
			pending.push(data);
			return;
		}
		if (data.type === "theme") theme(data.colors);
		if (data.type === "code") showCode(data);
		if (data.type === "diff") showDiff(data);
		if (data.type === "wrap") {
			wrap = Boolean(data.on);
			for (const editor of [code, diff]) editor?.updateOptions({ wordWrap: wrap ? "on" : "off" });
		}
		if (data.type === "layout") diff?.updateOptions({ renderSideBySide: Boolean(data.sideBySide) });
		if (data.type === "edit") setEditable(Boolean(data.on));
		if (data.type === "request-save") requestSave();
		if (data.type === "saved") {
			savedVersion = data.version;
			reportDirty();
		}
		if (data.type === "clear") {
			editable = false;
			reportedDirty = false;
			code?.getModel()?.dispose();
			code?.setModel(null);
			const models = diff?.getModel();
			diff?.setModel(null);
			models?.original.dispose();
			models?.modified.dispose();
		}
	}

	window.addEventListener("message", (event) => {
		if (port || event.source !== window.parent || event.data?.type !== "flower-code-viewer" || event.ports.length !== 1)
			return;
		[port] = event.ports;
		port.onmessage = ({ data }) => receive(data);
		theme(event.data.colors);
		window.require.config({ paths: { vs } });
		window.require(
			["vs/editor/editor.main"],
			async () => {
				monaco = window.monaco;
				// 等内置等宽字体就绪再建编辑器，避免先按回退字体量出错位的字宽。
				await document.fonts.load('12.5px "JetBrains Mono"').catch(() => {});
				monaco.editor.remeasureFonts();
				quietDiagnostics();
				theme();
				port.postMessage({ type: "ready" });
				const queued = pending;
				pending = [];
				for (const data of queued) receive(data);
			},
			(error) => port.postMessage({ type: "error", message: String(error?.message ?? error) }),
		);
	});
})();
