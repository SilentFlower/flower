/**
 * Markdown 代码高亮与公式分词规则。渲染层以模块脚本加载后挂到 window，Main 导出直接导入，两处输出保持一致。
 */

/** 超过此长度的代码块按纯文本显示，避免流式更新时反复整段高亮。 */
export const HIGHLIGHT_LIMIT = 100_000;

/** KaTeX 共用选项：语法错误时抛出，由调用方保留原文；公式中的中文不发出警告。 */
export const katexOptions = Object.freeze({ throwOnError: true, strict: false });

/**
 * 按围栏信息串高亮代码，不自动识别语言。
 * @param {{getLanguage(name: string): unknown, highlight(code: string, options: object): {value: string}} | undefined} hljs highlight.js 实例，缺失时不高亮
 * @param {string} text 代码原文
 * @param {string | undefined} info 围栏信息串，首个单词为语言
 * @returns {{label: string, language?: string, html?: string}} label 为原始语言标记；未高亮时没有 language 与 html
 */
export function highlightCode(hljs, text, info) {
	const label = (info ?? "").trim().split(/\s+/)[0];
	const language = label.toLowerCase();
	if (!label || !hljs?.getLanguage(language) || text.length > HIGHLIGHT_LIMIT) return { label };
	return { label, language, html: hljs.highlight(text, { language, ignoreIllegals: true }).value };
}

// 块级公式不跨空行（TeX 显示公式中也不允许空行），避免把相隔几段的分隔符配成一对。
const blockMath = /^ {0,3}(?:\$\$((?:(?!\n[ \t]*\n)[\s\S])+?)\$\$|\\\[((?:(?!\n[ \t]*\n)[\s\S])+?)\\\])[ \t]*(?:\n|$)/;
// 段内只把 $$…$$ 当显示公式；\[…\] 只在块级识别，避免把 Markdown 转义的方括号（如引用编号 \[1\]）当成公式。
const displayMath = /^\$\$([\s\S]+?)\$\$/;
const parenMath = /^\\\(([\s\S]+?)\\\)/;
// 开头 $ 后不是空白、结尾 $ 前不是空白且其后不是数字，「$5 和 $10」保持普通文字；内容不跨行，\$ 不算结尾。
const dollarMath = /^\$(?!\s)((?:\\[\s\S]|[^\\$\n])+?)(?<!\s)\$(?!\d)/;

// 全角标点不会以未编码的形式出现在真实网址中；汉字不在其列，路径带中文的网址保持完整。
const fullWidthPunctuation = /[—‘-‟…　-〿＀-￯]/u;

/**
 * 生成 marked 的分词覆盖：GFM 自动链接（裸网址与 www.）遇到全角标点时在其前截断。
 * GFM 把网址延伸到空白为止，中文句子没有空格，「（https://a.com），…」会把后面的标点和汉字都算进网址，点开的地址也错。
 * @param {{prototype: {url(src: string): object | undefined}}} Tokenizer marked 的 Tokenizer 类，提供默认的网址分词
 * @returns {{url(src: string): object | undefined}} 传给 marked 的 tokenizer，由 marked 以分词器实例为 this 调用
 */
export function urlTokenizer(Tokenizer) {
	return {
		url(src) {
			const token = Tokenizer.prototype.url.call(this, src);
			const cut = token ? token.raw.search(fullWidthPunctuation) : -1;
			// 截出的前缀交回默认实现重新识别，沿用它的结尾标点回退与 www. 补全；前缀不成网址时按普通文字显示。
			return cut < 0 ? token : Tokenizer.prototype.url.call(this, src.slice(0, cut));
		},
	};
}

function mathToken(type, raw, tex, display) {
	const value = tex.trim();
	if (value) return { type, raw, tex: value, source: raw.trim(), display };
}

/**
 * 生成 marked 公式扩展：块级 $$…$$、\[…\]；行内 \(…\)、$…$，段内的 $$…$$ 按显示公式处理。
 * 扩展分词器先于内置分词器执行，代码块与行内代码已整段消费，其中的 $ 不会进入这里。
 * @param {(token: {tex: string, source: string, display: boolean, block: boolean}) => string} render 输出公式 HTML，tex 不含分隔符，source 为含分隔符的原文
 * @returns {object[]} 传给 marked 的 extensions
 */
export function mathExtensions(render) {
	return [
		{
			name: "mathBlock",
			level: "block",
			// 段落遇到行首的 $$ 或 \[ 时截断，公式即使紧跟上一行也能单独成块。
			start: (src) => src.match(/^ {0,3}(?:\$\$|\\\[)/m)?.index,
			tokenizer(src) {
				const match = blockMath.exec(src);
				return match && mathToken("mathBlock", match[0], match[1] ?? match[2], true);
			},
			renderer: (token) => render({ tex: token.tex, source: token.source, display: true, block: true }),
		},
		{
			name: "mathInline",
			level: "inline",
			start: (src) => src.match(/\$|\\\(/)?.index,
			tokenizer(src) {
				let match = displayMath.exec(src);
				if (match) return mathToken("mathInline", match[0], match[1], true);
				match = parenMath.exec(src) ?? dollarMath.exec(src);
				return match && mathToken("mathInline", match[0], match[1], false);
			},
			renderer: (token) => render({ tex: token.tex, source: token.source, display: token.display, block: false }),
		},
	];
}

if (typeof window !== "undefined")
	window.flowerMarkdownSyntax = { HIGHLIGHT_LIMIT, katexOptions, highlightCode, mathExtensions, urlTokenizer };
