window.flowerMarkdown = (() => {
	const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
	const escapeText = (value) => value.replace(/[&<>"']/g, (character) => entities[character]);
	const syntax = window.flowerMarkdownSyntax;

	function safeLink(value) {
		if (typeof value !== "string" || value.length > 2048 || !/^https?:\/\//i.test(value) || /[\p{Cc}\\]/u.test(value))
			return;
		try {
			const target = new URL(value);
			if (target.hostname && !target.username && !target.password && target.href.length <= 2048) return target.href;
		} catch {
			// 无效地址按原文显示。
		}
	}

	// 只认常见文件扩展名，避免把 example.com、v1.2 之类的行内代码当成文件。
	const fileExtension =
		/\.(?:md|mdx|txt|csv|tsv|xlsx|xlsm|xls|docx|doc|pdf|pptx|png|jpe?g|jpe|jfif|gif|webp|bmp|json|ya?ml|xml|html?|[cm]?[jt]sx?|py|css|sh|go|rs|java|sql|log|ini|toml)$/i;
	/**
	 * 把回复中提到的路径转成工作区相对路径。只接受常见扩展名的文件路径，工作区外与含 .. 的路径不解析。
	 * @param {string | undefined} root 当前会话工作区的本机路径
	 * @param {string} text 链接地址或行内代码
	 * @returns {string | undefined} 以 / 分隔的相对路径
	 */
	function workspacePath(root, text) {
		if (!root || typeof text !== "string") return;
		let value = text.trim().replace(/^[<"'`]+|[>"'`]+$/g, "");
		if (!value || value.length > 1024 || /\p{Cc}/u.test(value)) return;
		// 带协议的地址（含 file:）不是工作区路径；盘符路径允许继续按绝对路径处理。
		if (/^[a-z][a-z\d+.-]*:/i.test(value) && !/^[a-z]:[\\/]/i.test(value)) return;
		value = value.replaceAll("\\", "/");
		const base = root.replaceAll("\\", "/").replace(/\/+$/, "");
		if (value.startsWith("/") || /^[a-z]:\//i.test(value)) {
			const windows = /^[a-z]:\//i.test(base) || base.startsWith("//");
			const head = value.slice(0, base.length);
			if (value[base.length] !== "/" || (windows ? head.toLowerCase() !== base.toLowerCase() : head !== base)) return;
			value = value.slice(base.length + 1);
		}
		const parts = value.replace(/^\.\//, "").split("/");
		if (parts.some((part) => !part || part === "." || part === "..")) return;
		const name = parts.at(-1);
		if (!fileExtension.test(name) || Array.from(name).length > 255) return;
		return parts.join("/");
	}

	// 解析器全局共用，路径按当前渲染的回复所属会话解析；parse 同步执行，渲染前后切换即可。
	let resolvePath;
	let checkPath;
	// 插件代码块（主会话回复才有）：登记表与本次解析的状态（登记版本与回复是否完成），解析时是否遇到代码块。
	let blockSource;
	let blockState = "";
	let sawCode = false;
	let sawBlock = false;
	const imageFile = /\.(png|jpe?g|jpe|jfif|gif|webp|bmp)$/i;

	/**
	 * 解析并查询路径的核对结果。没有核对接口时视为已存在，保持旧调用方行为。
	 * @param {string} text 链接地址或行内代码
	 * @returns {{state: string, path?: string, candidates?: string[]} | undefined} 不像路径时为 undefined
	 */
	function linkPath(text) {
		const path = resolvePath?.(text);
		if (!path) return;
		return checkPath ? checkPath(path) : { state: "file", path };
	}

	function pathAttributes(found) {
		const name = escapeText(found.path);
		// 多个同名文件时点击列出候选，悬停提示同名数量。
		const title = found.state === "choices" ? `工作区中有 ${found.candidates.length} 个同名文件` : name;
		return `data-workspace-path="${name}" title="${escapeText(title)}"`;
	}

	/**
	 * 读取或写入有容量上限的缓存。命中的条目移到末尾，流式更新中每帧都用到的结果不会被正在增长的块挤掉；
	 * 总占用超过上限时从最早的条目淘汰，至少保留刚写入的一条。
	 * @param {{entries: Map, size: number, limit: number, weigh: (key: string, value: unknown) => number}} cache 缓存、当前占用、上限与单条占用
	 * @param {string} key 键
	 * @param {() => unknown} compute 未命中时计算
	 * @returns {unknown} 缓存值
	 */
	function cached(cache, key, compute) {
		const { entries } = cache;
		if (entries.has(key)) {
			const value = entries.get(key);
			entries.delete(key);
			entries.set(key, value);
			return value;
		}
		const value = compute();
		entries.set(key, value);
		cache.size += cache.weigh(key, value);
		for (const [oldest, old] of entries) {
			if (cache.size <= cache.limit || entries.size === 1) break;
			entries.delete(oldest);
			cache.size -= cache.weigh(oldest, old);
		}
		return value;
	}
	const emptyCache = (cache) => {
		cache.entries.clear();
		cache.size = 0;
	};

	// 流式更新时每帧都重新解析整篇回复，未变的代码块与公式直接复用上次结果。
	// 正在输出的代码块每帧产生一个新键，高亮缓存按字符数计容量，避免长代码块的中间版本占住大量内存。
	const highlights = {
		entries: new Map(),
		size: 0,
		limit: 1_000_000,
		weigh: (key, value) => key.length + (value.html?.length ?? 0),
	};
	const formulas = { entries: new Map(), size: 0, limit: 500, weigh: () => 1 };
	const highlight = (text, info) =>
		cached(highlights, `${info ?? ""}\0${text}`, () => syntax.highlightCode(window.hljs, text, info));

	/** 围栏后的第一个词，小写。@param {string} [lang] 围栏标注 @returns {string} 语言名，没有时为空 */
	const fenceOf = (lang) => (lang ?? "").match(/^\S*/)[0].toLowerCase();
	const drafts = new Map([
		["邮件", "邮件"],
		["email", "邮件"],
		["文稿", "文稿"],
		["draft", "文稿"],
	]);
	const plainText = new Set(["", "text", "txt", "plaintext", "markdown"]);
	/**
	 * 代码块是不是写给用户直接拿去用的文稿：看语言名；没标语言的看首行是不是邮件主题。
	 * @param {string} text 原文 @param {string} [lang] 围栏标注 @returns {string | undefined} 标题「邮件」或「文稿」，不是时为空
	 */
	function draftKind(text, lang) {
		const fence = fenceOf(lang);
		if (drafts.has(fence)) return drafts.get(fence);
		return plainText.has(fence) && /^\s*(?:subject\s*:|主题\s*[:：])/i.test(text) ? "邮件" : undefined;
	}

	/** 文稿正文：原样转义，邮件的主题行加粗；复制取的是文字，不受影响。@param {string} text 原文 @returns {string} HTML */
	const draftHtml = (text) =>
		escapeText(text).replace(/^(\s*)((?:subject\s*:|主题\s*[:：])[^\n]*)/i, "$1<strong>$2</strong>");

	function mathHtml({ tex, source, display, block }) {
		const attributes = `data-tex="${escapeText(tex)}" data-source="${escapeText(source)}"${display ? " data-display" : ""}`;
		// 解析后由 KaTeX 绘制；绘制前、出错或缺少 KaTeX 时显示原文。
		return block
			? `<div class="math-block soft-scroll" tabindex="0" aria-label="公式" ${attributes}>${escapeText(source)}</div>\n`
			: `<span class="math-inline" ${attributes}>${escapeText(source)}</span>`;
	}

	/**
	 * 在解析结果进入页面前绘制公式。CSP 拦截 innerHTML 中的 style 属性，只能用 katex.render 经 CSSOM 写入样式；
	 * 同一公式的绘制结果相同，流式更新时 isEqualNode 相等，公式节点不会被反复替换。
	 * @param {DocumentFragment} fragment 解析得到的模板内容
	 */
	function drawMath(fragment) {
		for (const node of fragment.querySelectorAll("[data-tex]")) {
			const display = node.hasAttribute("data-display");
			const drawn = cached(formulas, `${display ? "D" : "I"}${node.dataset.tex}`, () => {
				// katex.render 会先清空目标再解析，绘制到临时节点，出错时占位仍是原文。
				const scratch = document.createElement("span");
				try {
					window.katex.render(node.dataset.tex, scratch, { ...syntax.katexOptions, displayMode: display });
					return scratch.firstChild;
				} catch {
					return null;
				}
			});
			if (drawn) node.replaceChildren(drawn.cloneNode(true));
		}
	}

	function createParser(marked) {
		const renderer = {
			html({ raw, block }) {
				const literal = escapeText(raw);
				return block ? `<p class="markdown-literal">${literal}</p>` : literal;
			},
			image({ href, raw, text }) {
				const path = resolvePath?.(href);
				if (!path || !imageFile.test(path)) return `<span class="markdown-literal">${escapeText(raw)}</span>`;
				const name = escapeText(path);
				// 图片字节由宿主按工作区校验后读取，渲染后再填入 blob 地址。
				return `<img class="markdown-image" data-workspace-image="${name}" data-markdown-raw="${escapeText(raw)}" alt="${escapeText(text || path)}" title="${name}" tabindex="0" role="button">`;
			},
			codespan({ text }) {
				const code = escapeText(text);
				const found = linkPath(text);
				if (!found || found.state === "missing") return `<code>${code}</code>`;
				// 核对完成前与普通代码外观一致，宿主确认文件存在后再变成链接。
				if (found.state === "pending") return `<code data-path-pending="${escapeText(found.path)}">${code}</code>`;
				return `<code class="path-ref" ${pathAttributes(found)} role="link" tabindex="0">${code}</code>`;
			},
			link({ href, raw, tokens }) {
				const target = safeLink(href);
				const found = target ? undefined : linkPath(href);
				if (found?.state === "missing") return this.parser.parseInline(tokens);
				if (found?.state === "pending")
					return `<span data-path-pending="${escapeText(found.path)}">${this.parser.parseInline(tokens)}</span>`;
				if (found) return `<a href="#" ${pathAttributes(found)}>${this.parser.parseInline(tokens)}</a>`;
				if (!target) return escapeText(raw);
				const url = escapeText(target);
				// 地址只交给 Host 处理。保留原生链接的键盘激活语义。
				return `<a href="#" data-markdown-url="${url}" title="${url}">${this.parser.parseInline(tokens)}</a>`;
			},
			text({ escaped, text, tokens }) {
				if (tokens) return this.parser.parseInline(tokens);
				return escaped ? escapeText(text) : false;
			},
			code({ text, lang }) {
				sawCode = true;
				const draft = draftKind(text, lang);
				// 文稿不高亮：按正文显示，标题写「邮件」「文稿」。
				const { label, language, html } = draft ? { label: draft, html: draftHtml(text) } : highlight(text, lang);
				// 未标注语言的输出块也给出标题，免得整条标题栏只有「复制」。
				const name = `<span class="code-language">${label ? escapeText(label) : "文本"}</span>`;
				const type = language ? ` class="hljs language-${escapeText(language)}"` : "";
				// 代码块与宽表格直接带上细滚动条样式，悬停显示滑块，流式重渲染时节点保持一致。
				// 文稿与没标语言的文字自动换行；真正的代码、字符画照旧横向滚动。
				const kind = draft ? ' data-kind="draft"' : plainText.has(fenceOf(lang)) ? ' data-kind="text"' : "";
				const block = `<div class="code-block"${kind}><div class="code-header">${name}<button type="button" class="code-copy" data-code-copy><svg class="icon" aria-hidden="true"><use href="#icon-copy"/></svg><span>复制</span></button></div><pre class="soft-scroll" tabindex="0" aria-label="${draft ?? "代码块"}"><code${type}>${html ?? escapeText(text)}</code></pre></div>`;
				// 插件登记了的语言：输出占位，原文与状态写在属性上，解析后交给插件渲染；占位里先放普通代码块，
				// 插件渲染出错时照常显示。语言即围栏后的第一个词。
				const fence = fenceOf(lang);
				if (fence && blockSource?.find(fence)) {
					sawBlock = true;
					return `<div class="message-block" data-part="message-block" data-block="${escapeText(fence)}" data-source="${escapeText(text)}" data-state="${blockState}">${block}</div>\n`;
				}
				return `${block}\n`;
			},
			table(token) {
				const table = marked.Renderer.prototype.table.call(this, token);
				return `<div class="markdown-table-scroll soft-scroll" tabindex="0" role="region" aria-label="表格">${table}</div>\n`;
			},
		};
		return new marked.Marked({
			gfm: true,
			renderer,
			tokenizer: syntax.urlTokenizer(marked.Tokenizer),
			extensions: syntax.mathExtensions(mathHtml),
		});
	}

	let parser = window.marked && createParser(window.marked);
	let ready;
	// 源码直接启动时，npm 工作区依赖位于仓根，补载缺失的库。正式包从应用本地 node_modules 同步加载。
	const libraries = [
		["marked", ["marked/lib/marked.umd.js"]],
		[
			"hljs",
			[
				"@highlightjs/cdn-assets/highlight.min.js",
				"@highlightjs/cdn-assets/languages/powershell.min.js",
				"@highlightjs/cdn-assets/languages/dos.min.js",
			],
		],
		["katex", ["katex/dist/katex.min.js"]],
	];
	const missing = libraries.filter(([name]) => !window[name]).flatMap(([, files]) => files);
	if (missing.length) {
		if (!window.katex) {
			const style = document.createElement("link");
			style.rel = "stylesheet";
			style.href = "../../../node_modules/katex/dist/katex.min.css";
			document.head.append(style);
		}
		const loads = missing.map(
			(file) =>
				new Promise((resolve) => {
					const script = document.createElement("script");
					script.src = `../../../node_modules/${file}`;
					// 动态插入的脚本默认异步；按插入顺序执行，语言文件才能注册到已加载的 hljs。
					script.async = false;
					script.onload = resolve;
					script.onerror = resolve;
					document.head.append(script);
				}),
		);
		ready = Promise.all(loads).then(() => {
			if (!parser && window.marked) parser = createParser(window.marked);
			// 补载前得到的是未高亮、未绘制的结果。
			emptyCache(highlights);
			emptyCache(formulas);
		});
	}

	const copyTimers = new WeakMap();
	/**
	 * 复制代码块原文（不含标题栏），按钮短暂显示结果。
	 * @param {HTMLButtonElement} button 代码块标题栏中的复制按钮
	 */
	async function copyCode(button) {
		const code = button.closest(".code-block")?.querySelector("pre > code");
		if (!code) return;
		let label = "已复制";
		try {
			await window.flower.copyText(code.textContent);
		} catch {
			// 超过剪贴板上限或内容为空时 Main 拒绝。
			label = "复制失败";
		}
		// 只换文字与图标，按钮节点不变，流式重渲染比较节点时不受影响。
		const show = (text, icon) => {
			button.querySelector("span").textContent = text;
			button.querySelector("use")?.setAttribute("href", icon);
			button.toggleAttribute("data-done", text === "已复制");
		};
		show(label, label === "已复制" ? "#icon-check" : "#icon-copy");
		clearTimeout(copyTimers.get(button));
		copyTimers.set(
			button,
			setTimeout(() => show("复制", "#icon-copy"), 1500),
		);
	}

	/**
	 * 新解析的节点与页面上的是否相同。插件渲染过的代码块内容与新解析的占位不同：含占位的节点比较时清空占位内容，
	 * 只看占位上的语言、原文与状态，相同就保留已渲染的块，流式输出时不反复重画。
	 * @param {Node} current 页面上的节点 @param {Node} incoming 新解析的节点 @returns {boolean} 是否相同
	 */
	function same(current, incoming) {
		if (current.isEqualNode(incoming)) return true;
		if (current.nodeType !== 1 || !(current.matches("[data-block]") || current.querySelector("[data-block]")))
			return false;
		const blank = (node) => {
			const copy = node.cloneNode(true);
			for (const holder of [copy, ...copy.querySelectorAll("[data-block]")])
				if (holder.dataset.block) holder.replaceChildren();
			return copy;
		};
		return blank(current).isEqualNode(blank(incoming));
	}

	/**
	 * 换掉旧节点前，把其中已渲染、且语言、原文与状态都相同的插件代码块挪进新节点：同一列表里后面的项还在输出时，
	 * 整个列表每帧都要换，挪过去的块不再调 render，插件里的交互状态也留着。
	 * @param {Node} current 要换掉的节点 @param {Node} incoming 新解析的节点 @returns {void}
	 */
	function keepBlocks(current, incoming) {
		if (current.nodeType !== 1 || incoming.nodeType !== 1) return;
		const drawn = [...current.querySelectorAll("[data-block]")];
		if (!drawn.length) return;
		for (const holder of incoming.querySelectorAll("[data-block]")) {
			const index = drawn.findIndex(
				(item) =>
					item.dataset.block === holder.dataset.block &&
					item.dataset.source === holder.dataset.source &&
					item.dataset.state === holder.dataset.state,
			);
			if (index < 0) continue;
			holder.replaceWith(drawn[index]);
			drawn.splice(index, 1);
		}
	}

	function updateBlocks(root, fragment) {
		let current = root.firstChild;
		for (const incoming of [...fragment.childNodes]) {
			const next = current?.nextSibling;
			if (!current) root.append(incoming);
			else if (!same(current, incoming)) {
				// 正在输出的代码块每帧都会被替换，保留读者拖到的横向位置。
				const left =
					current.classList?.contains("code-block") && incoming.classList?.contains("code-block")
						? current.querySelector("pre").scrollLeft
						: 0;
				keepBlocks(current, incoming);
				current.replaceWith(incoming);
				if (left) incoming.querySelector("pre").scrollLeft = left;
			}
			current = next;
		}
		while (current) {
			const next = current.nextSibling;
			current.remove();
			current = next;
		}
	}

	/**
	 * 把新出现的插件代码块占位交给插件渲染（保留下来的已经渲染过）。先换上插件的容器再渲染，插件能量到实际宽度；
	 * 出错时换回占位里的普通代码块。
	 * @param {HTMLElement} root 单条回复的内容节点
	 * @param {{find: (lang: string) => {render: Function, plugin: string} | undefined}} blocks 代码块渲染的登记
	 * @param {WeakSet<Element>} drawn 已渲染过的占位
	 * @param {boolean} done 回复是否已完成
	 * @returns {void}
	 */
	function drawBlocks(root, blocks, drawn, done) {
		for (const holder of root.querySelectorAll("[data-block]")) {
			if (drawn.has(holder)) continue;
			drawn.add(holder);
			const entry = blocks.find(holder.dataset.block);
			if (!entry) continue;
			const fallback = [...holder.childNodes];
			const target = document.createElement("div");
			holder.replaceChildren(target);
			try {
				entry.render(holder.dataset.source, target, { done });
			} catch (error) {
				holder.replaceChildren(...fallback);
				console.warn(`插件「${entry.plugin}」渲染的代码块「${holder.dataset.block}」未能显示：`, error);
			}
		}
	}

	/** 将助手回复渲染成 Markdown，原始回复由会话继续保存。
	 * @param {HTMLElement} root 单条回复的内容节点
	 * @param {(url: string) => void} openLink 可信链接交互
	 * @param {object} [paths] 工作区路径交互，只在聊天回复中提供
	 * @param {(text: string) => string | undefined} paths.resolve 把回复中的路径转成工作区相对路径
	 * @param {(path: string) => {state: "pending"|"file"|"choices"|"missing", path?: string, candidates?: string[]}} [paths.check] 查询宿主核对结果，不提供时视为文件存在
	 * @param {(path: string, trigger: HTMLElement) => void} paths.open 在右栏预览
	 * @param {(path: string, trigger: HTMLElement) => void} paths.menu 打开路径菜单
	 * @param {(root: HTMLElement, refresh: () => void) => void} paths.hydrate 为工作区图片填入内容、核对待定路径，结果到达后调用 refresh 重新渲染
	 * @param {(image: HTMLImageElement) => void} paths.openImage 放大查看图片
	 * @param {{find: (lang: string) => object | undefined, version: () => number}} [blocks] 插件代码块渲染的登记，只在主会话回复中提供
	 * @returns {{update: (source: string, done?: boolean) => void, redraw: () => void, flush: () => void, suspend: () => void, resume: () => void}}
	 * 流式和历史共用的更新接口（done 为回复是否已完成）、代码块登记变化后的重画、放进页面后补画插件代码块，
	 * 以及正文被插件替换期间的暂停与恢复
	 */
	function view(root, openLink, paths, blocks) {
		let previous;
		let finished = true;
		let shown = "";
		let fenced = false;
		// 有插件代码块却还没显示出来：等放进页面后由 flush 补画，在页面里但看不见时等它有了尺寸再画。
		let waiting = false;
		let sizing;
		// 正文被插件替换期间（ctx.messages.replace）：只记下最新原文，不碰根节点，恢复时按它补画。
		let suspended = false;
		let latest;
		const drawn = new WeakSet();
		// 排得出版（在页面里、没被隐藏的祖先盖住）才算显示；没有排版接口的环境按在页面里算。
		const onScreen = () => root.isConnected && (root.getClientRects?.().length ?? 1) > 0;
		/**
		 * 把待画的插件代码块交给插件：显示着就画，插件量得到实际宽度；在页面里但看不见（右栏的追问页没打开、
		 * 设置页盖住会话）时等根节点有了尺寸再画，免得插件按 0 宽度画出空白图表。
		 * @returns {void}
		 */
		const drawWhenShown = () => {
			if (!waiting) return;
			if (onScreen()) {
				waiting = false;
				drawBlocks(root, blocks, drawn, finished);
				return;
			}
			if (!root.isConnected || sizing || typeof ResizeObserver !== "function") return;
			sizing = new ResizeObserver(() => {
				if (!onScreen()) return;
				sizing.disconnect();
				sizing = undefined;
				if (!suspended) drawWhenShown();
			});
			sizing.observe(root);
		};
		const render = (source, done = true) => {
			finished = done;
			if (suspended) {
				latest = source;
				return;
			}
			const state = blocks ? `${blocks.version()}:${done}` : "";
			// 原文没变时，只有上次解析出过代码块、且代码块登记或回复完成状态变了才重画（插件按 done 画最终结果）。
			if (source === previous && (state === shown || !fenced)) return;
			previous = source;
			shown = state;
			root.hidden = !source;
			fenced = false;
			if (parser && source) {
				try {
					const template = document.createElement("template");
					// 标记由固定的 Marked 渲染器生成，HTML、图片、代码和地址在各自的入口处理。
					resolvePath = paths?.resolve;
					checkPath = paths?.check;
					blockSource = blocks;
					blockState = state;
					sawCode = false;
					sawBlock = false;
					try {
						template.innerHTML = parser.parse(source);
					} finally {
						resolvePath = undefined;
						checkPath = undefined;
						blockSource = undefined;
						fenced = sawCode;
					}
					if (window.katex) drawMath(template.content);
					updateBlocks(root, template.content);
					// 历史回复首次渲染时消息还没放进页面（时间线先更新再插入）：插入后经 flush 再交给插件，插件才量得到宽度；
					// 时间线在定滚动位置前 flush，插件画出的高度算进贴底。
					waiting = sawBlock;
					if (root.isConnected) drawWhenShown();
					paths?.hydrate(root, refresh);
					return;
				} catch {
					// 极端文档仍可阅读并复制原文。
				}
			}
			root.textContent = source;
		};
		// 路径核对结果到达后按同一原文重新渲染，已缓存的结果在解析时同步生效。
		const refresh = () => {
			if (!previous) return;
			const source = previous;
			previous = undefined;
			render(source, finished);
		};

		const pathTarget = (event) => {
			const target = event.target.closest?.("[data-workspace-path], img[data-workspace-image]");
			return target && root.contains(target) ? target : undefined;
		};
		root.addEventListener("click", (event) => {
			const copy = event.target.closest?.("[data-code-copy]");
			if (copy && root.contains(copy)) {
				if (event.isTrusted) copyCode(copy);
				return;
			}
			const target = paths && pathTarget(event);
			if (target) {
				event.preventDefault();
				if (!event.isTrusted) return;
				if (target.dataset.workspaceImage) paths.openImage(target);
				else paths.open(target.dataset.workspacePath, target);
				return;
			}
			const link = event.target.closest("a[data-markdown-url]");
			if (!link || !root.contains(link)) return;
			event.preventDefault();
			if (event.isTrusted) openLink(link.dataset.markdownUrl);
		});
		// 行内代码与图片不是原生可激活元素，补上回车与空格键。
		root.addEventListener("keydown", (event) => {
			const target = paths && pathTarget(event);
			if (!target || target.tagName === "A" || (event.key !== "Enter" && event.key !== " ")) return;
			event.preventDefault();
			if (target.dataset.workspaceImage) paths.openImage(target);
			else paths.open(target.dataset.workspacePath, target);
		});
		root.addEventListener("contextmenu", (event) => {
			const target = paths && pathTarget(event);
			if (!target) return;
			event.preventDefault();
			paths.menu(target.dataset.workspacePath ?? target.dataset.workspaceImage, target);
		});
		ready?.then(() => {
			if (parser) refresh();
		});
		return {
			update: render,
			redraw() {
				if (previous !== undefined) render(previous, finished);
			},
			flush() {
				drawWhenShown();
			},
			/**
			 * 暂停渲染并清空已画内容，根节点交给替换正文的插件；之后的更新、路径核对后的重画与补画都不碰根节点。
			 * @returns {void}
			 */
			suspend() {
				if (suspended) return;
				suspended = true;
				latest = previous;
				previous = undefined;
				waiting = false;
				fenced = false;
				root.replaceChildren();
			},
			/** 恢复渲染，按暂停期间收到的最新原文补画一次。@returns {void} */
			resume() {
				if (!suspended) return;
				suspended = false;
				const source = latest;
				latest = undefined;
				if (source !== undefined) render(source, finished);
			},
		};
	}

	return { view, workspacePath };
})();
