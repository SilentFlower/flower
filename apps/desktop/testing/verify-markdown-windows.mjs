import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { chooseFolder, clickSend } from "./workspace-chip.mjs";

const [exeArg, evidenceArg, toolingArg] = process.argv.slice(2);
assert(process.platform === "win32" && toolingArg, "用法：verify-markdown-windows.mjs <EXE> <新证据目录> <Playwright>");
const executablePath = resolve(exeArg);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "profile");
const workspace = join(evidence, "Markdown 验收");
const require = createRequire(join(resolve(toolingArg), "package.json"));
const { _electron: electron } = require("playwright");
const docsLink = "https://example.test/flower?lang=zh&format=md";
const helpLink = "http://example.test/flower-help";
const greeting = "你好！我是 Flower 桌面 Agent。";
const fragment = `${greeting}\n\n我可以帮你做这些事：\n\n- **查看`;
const greetingEnd = [
	"工作区**：列出目录、读取文本文件",
	"- **分析 Excel**：先核对工作表与列名，再按字段分组汇总（需要时生成汇总表）",
	"- **取数与核对**：基于文件内容做统计说明，结果以工具回执为准",
	"",
	"如果你想开始，可以告诉我具体任务，比如“分析某某.xlsx 里各区域的销售额”或“看看工作区里有哪些文件”。需要我先列出工作区内容吗？",
].join("\n");
const firstPrompt = "你好啊";
const errorPrompt = "验证错误 **用户原话**\n- 仍按文本";
const errorText = "模型拒绝 **保持标记** <b>普通错误</b>";
// 回环服务以 400 拒绝时界面显示的分类说明，不透出服务返回的原文。
const rejectedText = "模型服务拒绝了请求，请检查模型名与服务设置。（HTTP 400）";
const wideCell = "季度统计分组".repeat(42);
const wideCode = `const summary = '${"工作区小计".repeat(76)}';`;
const additions = [
	"## 格式验收",
	"- *强调*与 `notes.txt`\n  1. 嵌套的第一项\n  2. 嵌套的第二项",
	"> 引用一段中文说明",
	["```javascript", wideCode, "```"].join("\n"),
	`| 指标 | 说明 |\n| --- | --- |\n| 阅读 | ${wideCell} |`,
	`[查看文档](${docsLink}) · [查看帮助](${helpLink})`,
	'<img src="https://example.test/raw.png" alt="原生 HTML">',
	"![图片](https://example.test/image.png)",
	"[本机文件](file:///test-notes.txt)",
	"行内 <b>原生标签内容</b>",
].join("\n\n");
const tail = "\n\n以上条目可逐项检查。";
const raw = `${fragment}${greetingEnd}\n\n${additions}${tail}`;
// 第二轮：代码高亮、复制、公式、右栏预览、导出与复制为图片。
const richPrompt = "代码与公式验收";
const codeSamples = [
	["ts", "const total: number = items.length; // 合计"],
	["python", "def main():\n    return {'ok': True}"],
	["json", '{"name": "flower", "count": 3}'],
	["bash", 'npm test && echo "完成"'],
	["powershell", 'Get-ChildItem -Path "C:\\data" | Where-Object { $_.Length -gt 1 }'],
	["bat", "@echo off\nset NAME=flower"],
	["", "未标注语言的纯文本 <tag>"],
	["mermaid", "graph TD; A-->B"],
];
const formulas = ["$$\\int_0^1 x^2\\,dx$$", "\\[a^2+b^2=c^2\\]", "\\(e^{i\\pi}+1=0\\)", "$x^2$"];
const brokenFormula = "$\\frac{$";
const priceText = "价格 $5 和 $10";
const nestedCode = "npm install --omit=dev";
const growingCode = `const wide = '${"代码横向滚动".repeat(60)}';`;
const richHead = [
	...codeSamples.map(([language, code]) => `\`\`\`${language}\n${code}\n\`\`\``),
	formulas[0],
	formulas[1],
	`欧拉公式 ${formulas[2]}，面积 ${formulas[3]}。`,
	priceText,
	`错误公式 ${brokenFormula}`,
	// 列表中的代码块：复制为图片时同样不带标题栏文字。
	`1. 安装依赖\n   \`\`\`bash\n   ${nestedCode}\n   \`\`\``,
	"预览文件 `公式.md`",
	`\`\`\`js\n${growingCode}\n`,
].join("\n\n");
const richTail = "const after = 1;\n```\n\n代码与公式到此结束。";
const previewMarkdown = ["# 公式预览", "```ts\nconst preview = true;\n```", "$$\\sum_{i=1}^{n} i$$", "行内 $y^2$"].join(
	"\n\n",
);
// 第三轮：网址后紧跟全角标点时只链接网址本身；窄表格的外框贴合表格。
const linkPrompt = "链接与窄表格验收";
const homeLink = "https://example.test/home";
const linkReply = `已打开首页（${homeLink}），搜索框已经获得焦点。\n\n| 日期 | 天气 |\n| --- | --- |\n| 16 日 | 小雨 |`;
function deferred() {
	let resolve;
	const promise = new Promise((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
const gates = Array.from({ length: 3 }, deferred);
const richGate = deferred();
const requests = [];
const server = createServer(async (req, res) => {
	try {
		if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
			requests.push({ path: req.url });
			res.writeHead(404).end();
			return;
		}
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		const content = input.messages.findLast(({ role }) => role === "user").content;
		const prompt = typeof content === "string" ? content : content.map((part) => part.text ?? "").join("");
		requests.push({ path: req.url, model: input.model, prompt });
		if (prompt.startsWith("验证错误")) {
			res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: errorText } }));
			return;
		}
		res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
		const emit = (delta, finish_reason = null) =>
			res.write(
				`data: ${JSON.stringify({
					id: "flower-markdown-qa",
					object: "chat.completion.chunk",
					created: 1790000000,
					model: input.model,
					choices: [{ index: 0, delta, finish_reason }],
				})}\n\n`,
			);
		if (prompt.startsWith(linkPrompt)) {
			emit({ role: "assistant", content: linkReply });
			emit({}, "stop");
			res.end("data: [DONE]\n\n");
			return;
		}
		if (prompt.startsWith(richPrompt)) {
			// 先停在未闭合的长代码块，验收流式更新时的横向位置，再补完代码块。
			emit({ role: "assistant", content: richHead });
			await richGate.promise;
			emit({ content: richTail });
			emit({}, "stop");
			res.end("data: [DONE]\n\n");
			return;
		}
		emit({ role: "assistant", content: fragment });
		await gates[0].promise;
		emit({ content: greetingEnd });
		await gates[1].promise;
		emit({ content: `\n\n${additions}` });
		await gates[2].promise;
		emit({ content: tail });
		emit({}, "stop");
		res.end("data: [DONE]\n\n");
	} catch {
		res.destroy();
	}
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
await mkdir(evidence);
await mkdir(workspace);
let app;
let page;
const outbound = [];
const by = (id) => page.locator(`#${id}`);
const assistant = () => page.locator("#timeline .markdown-reply").first();
const savePath = join(evidence, "导出的会话.html");
// 回复中的工作区路径要等宿主核对完成，节点才稳定。
const pathsSettled = () => page.waitForFunction(() => !document.querySelector(".markdown-reply [data-path-pending]"));

async function boot() {
	app = await electron.launch({
		executablePath,
		chromiumSandbox: true,
		timeout: 30_000,
		args: [`--user-data-dir=${profile}`],
	});
	page = await app.firstWindow();
	page.on("request", (request) => {
		if (/^https?:/i.test(request.url())) outbound.push(request.url());
	});
	await app.evaluate(
		({ app, clipboard, dialog, shell }, ids) => {
			if (!app.isPackaged || app.getPath("userData").toLowerCase() !== ids.profile.toLowerCase()) {
				throw new Error("候选程序或隔离资料目录不匹配");
			}
			globalThis.markdownQA = { copied: [], dialogs: 0, opened: [], images: 0 };
			dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [ids.workspace] });
			dialog.showSaveDialog = async () => ({ canceled: false, filePath: ids.savePath });
			// 复制为图片只计数，不写系统剪贴板；画到图片上的文字在渲染层记录。
			clipboard.write = () => {
				globalThis.markdownQA.images++;
			};
			dialog.showMessageBox = async () => {
				globalThis.markdownQA.dialogs++;
				return { response: 0 };
			};
			const writeText = (value) => globalThis.markdownQA.copied.push(value);
			const openExternal = async (value) => {
				globalThis.markdownQA.opened.push(value);
			};
			clipboard.writeText = writeText;
			shell.openExternal = openExternal;
			if (clipboard.writeText !== writeText || shell.openExternal !== openExternal) {
				throw new Error("验收无法隔离剪贴板或外部浏览器");
			}
		},
		{ profile, workspace, savePath },
	);
	await page.waitForFunction(() => document.querySelector("#model-picker-open")?.disabled === false);
	// 正式包从应用本地 node_modules 同步加载全部渲染库，共享模块先于 markdown.js 就绪。
	assert.deepEqual(
		await page.evaluate(() => [
			typeof window.marked?.Marked,
			typeof window.hljs?.highlight,
			typeof window.katex?.render,
			typeof window.flowerMarkdownSyntax?.mathExtensions,
			Boolean(window.hljs?.getLanguage("ps1") && window.hljs.getLanguage("bat")),
		]),
		["function", "function", "function", "function", true],
	);
}

async function screenshot(name) {
	await page.screenshot({ path: join(evidence, `${name}.png`) });
}

const readEvidence = () => app.evaluate(() => globalThis.markdownQA);

async function expectOpened(urls) {
	for (let attempt = 0; attempt < 100; attempt++) {
		const { dialogs, opened } = await readEvidence();
		assert.equal(dialogs, 0, "打开网页链接无需弹窗");
		if (opened.length >= urls.length) {
			assert.deepEqual(opened, urls);
			return;
		}
		await setTimeout(25);
	}
	assert.fail("Host 未调用隔离浏览器替身");
}

async function assertFormatted() {
	const reply = assistant();
	assert.equal(await reply.locator("h2").textContent(), "格式验收");
	assert.equal(
		await reply
			.locator("li > strong")
			.allTextContents()
			.then((items) => items.join("、")),
		"查看工作区、分析 Excel、取数与核对",
	);
	assert.equal(await reply.locator("blockquote").innerText(), "引用一段中文说明");
	assert.equal(await reply.locator("li em").innerText(), "强调");
	assert.equal(await reply.locator("li code").innerText(), "notes.txt");
	assert.equal(await reply.locator("li > ol > li").count(), 2);
	assert.equal(await reply.locator("pre > code").textContent(), wideCode);
	assert.equal(await reply.locator("table tr").count(), 2);
	assert.equal(await reply.locator("table tbody td").last().textContent(), wideCell);
	assert.equal(await reply.locator("img, iframe, b, script").count(), 0);
	const rendered = await reply.textContent();
	assert(rendered.includes('<img src="https://example.test/raw.png" alt="原生 HTML">'));
	assert(rendered.includes("![图片](https://example.test/image.png)"));
	assert(rendered.includes("[本机文件](file:///test-notes.txt)"));
	assert(rendered.includes("<b>原生标签内容</b>"));
	assert.deepEqual(await reply.locator("a").allTextContents(), ["查看文档", "查看帮助"]);
	assert.deepEqual(outbound, []);
}

try {
	await boot();
	await by("theme-open").click();
	await by("service-name").fill("本地验收模型");
	await by("base-url").fill(baseUrl);
	await by("model-id").fill("markdown-local");
	await by("save-settings").click();
	await by("model-overview").waitFor();
	await by("settings-close-dialog").click();
	await chooseFolder(page);
	await page.waitForFunction(() => window.flower.state().then(({ selected }) => Boolean(selected)));
	const session = (await page.evaluate(() => window.flower.state())).selected;
	await by("prompt").fill(firstPrompt);
	await clickSend(page);
	const reply = assistant();
	await reply.getByText("**查看", { exact: true }).waitFor();
	assert.equal(await reply.locator("strong").count(), 0);
	await page.evaluate(() => {
		window.markdownQAStable = document.querySelector(".markdown-reply > p");
	});
	await screenshot("流式-半个标记");
	gates[0].resolve();
	await reply.locator("li > strong").first().waitFor();
	assert(await page.evaluate(() => window.markdownQAStable === document.querySelector(".markdown-reply > p")));
	assert.equal(await page.locator(".user-message-text").first().textContent(), firstPrompt);
	await screenshot("用户截图-中文粗体和列表");
	gates[1].resolve();
	await reply.locator("table").waitFor();
	const thread = by("thread-scroll");
	const overflow = await thread.evaluate((node) => {
		node.scrollTop = 0;
		return node.scrollHeight - node.clientHeight;
	});
	assert(overflow > 0);
	gates[2].resolve();
	await page.locator('.task[data-status="succeeded"]').first().waitFor();
	assert.equal(await thread.evaluate((node) => node.scrollTop), 0);
	await assertFormatted();
	await screenshot("浅色-完整 Markdown");
	assert.equal(await page.evaluate(async (id) => (await window.flower.history(id))[0].text, session), raw);

	const docs = reply.getByRole("link", { name: "查看文档" });
	const help = reply.getByRole("link", { name: "查看帮助" });
	await docs.evaluate((node) => node.click());
	assert.deepEqual((await readEvidence()).opened, []);
	await docs.click();
	await expectOpened([docsLink]);
	await help.press("Enter");
	await expectOpened([docsLink, helpLink]);
	const rejectedAddresses = ["file:///test-notes.txt", "https://user@example.test/flower", "https://"];
	for (const address of rejectedAddresses) {
		await assert.rejects(
			page.evaluate((url) => window.flower.openReplyLink(url), address),
			/无法打开/,
		);
	}
	const linkEvidence = await readEvidence();
	assert.deepEqual(linkEvidence.opened, [docsLink, helpLink]);
	await page.getByRole("button", { name: "复制回复原文", exact: true }).first().click();
	await page.getByText("已复制回复原文。", { exact: true }).waitFor();
	assert.deepEqual((await readEvidence()).copied, [raw]);

	await by("prompt").fill(errorPrompt);
	await clickSend(page);
	const failed = page.locator('.task[data-status="failed"]').last();
	await failed.waitFor();
	assert.equal(await failed.locator(".user-message-text").textContent(), errorPrompt);
	const printedError = failed.locator(".message-error");
	assert.equal(await printedError.textContent(), rejectedText);
	assert.equal(await printedError.locator("strong, b").count(), 0);
	assert.deepEqual(
		await page.evaluate((failure) => {
			const root = document.createElement("div");
			const scroller = document.createElement("div");
			// 第一档起 thread 需要「回到底部」按钮，这里只核对失败说明，传入临时按钮即可。
			const bottom = document.createElement("button");
			window.agentUI.thread(root, scroller, {}, bottom).update([{ requestId: "验证", status: "failed", failure }]);
			const output = root.querySelector(".message-error");
			return { text: output.textContent, childElements: output.childElementCount };
		}, errorText),
		{ text: errorText, childElements: 0 },
	);

	await pathsSettled();
	const previousHtml = await reply.innerHTML();
	await app.close();
	app = undefined;
	await boot();
	await assistant().locator("table").waitFor();
	await pathsSettled();
	await assertFormatted();
	assert.equal(await assistant().innerHTML(), previousHtml);
	assert.equal(await page.locator('.task[data-status="failed"] .message-error').textContent(), rejectedText);
	assert.equal(await page.evaluate(async (id) => (await window.flower.history(id))[0].text, session), raw);
	await page.getByRole("button", { name: "复制回复原文", exact: true }).first().click();
	await page.getByText("已复制回复原文。", { exact: true }).waitFor();
	assert.deepEqual((await readEvidence()).copied, [raw]);

	// 第二轮：代码与公式。
	await writeFile(join(workspace, "公式.md"), previewMarkdown, "utf8");
	await by("prompt").fill(richPrompt);
	await clickSend(page);
	const richTask = page.locator(".task").filter({ hasText: richPrompt }).last();
	const rich = richTask.locator(".markdown-reply").first();
	const blocks = rich.locator(".code-block");
	// 顶层示例之后依次是列表中的代码块与正在增长的长代码块。
	const growingIndex = codeSamples.length + 1;
	await blocks.nth(growingIndex).waitFor();
	const growingPre = () => blocks.nth(growingIndex).locator("pre");
	await growingPre().evaluate((node) => {
		node.scrollLeft = 200;
	});
	// 读者向上滚动后跟随停止，后续输出不改变阅读位置：比较视口顶部那段内容相对滚动区的位置。会话区开着滚动锚定，
	// 上方内容变高变矮时浏览器靠改 scrollTop 让眼前内容不动，所以不比 scrollTop。参照取视口顶部的第一个顶层块，
	// 跳过正在增长的代码块（输出中会被换成新节点）；只在测试这边记下它的序号与开头文字，不改页面 DOM
	// （渲染器按 isEqualNode 判断块是否不变，加属性会让它被换掉）。
	await by("thread-scroll").evaluate((pane) => {
		pane.scrollTop = Math.max(0, pane.scrollTop - 120);
	});
	const readingTop = (reference) =>
		rich.evaluate(
			(reply, { index, reference }) => {
				const pane = document.getElementById("thread-scroll").getBoundingClientRect();
				const blocks = [...reply.children];
				const growing = reply.querySelectorAll(".code-block")[index];
				const at = reference
					? reference.at
					: blocks.findIndex((node) => !node.contains(growing) && node.getBoundingClientRect().bottom > pane.top + 4);
				const node = blocks[at];
				const head = node?.textContent.slice(0, 40);
				if (!node || (reference && head !== reference.head)) return { at, head, top: undefined };
				return { at, head, top: Math.round(node.getBoundingClientRect().top - pane.top) };
			},
			{ index: growingIndex, reference },
		);
	const readingBefore = await readingTop();
	const streamingLeft = await growingPre().evaluate((node) => node.scrollLeft);
	richGate.resolve();
	await rich.getByText("代码与公式到此结束。", { exact: true }).waitFor();
	const streamed = {
		before: streamingLeft,
		after: await growingPre().evaluate((node) => node.scrollLeft),
		readingBefore: readingBefore.top,
		readingAfter: (await readingTop(readingBefore)).top,
		code: await growingPre().locator("code").textContent(),
	};
	assert.equal(streamed.before, 200);
	assert.equal(streamed.after, 200, "流式更新后代码块横向位置不变");
	assert(
		typeof streamed.readingBefore === "number" && Math.abs(streamed.readingAfter - streamed.readingBefore) <= 1,
		`流式更新后视口里的内容不跳：${JSON.stringify(streamed)}`,
	);
	assert.equal(streamed.code, `${growingCode}\nconst after = 1;`);
	await page.locator('.task[data-status="succeeded"]').filter({ hasText: richPrompt }).waitFor();
	await pathsSettled();

	assert.equal(await blocks.count(), growingIndex + 1);
	const codeResults = [];
	for (const [index, [language, code]] of codeSamples.entries()) {
		const result = await blocks.nth(index).evaluate((node) => ({
			label: node.querySelector(".code-language")?.textContent ?? "",
			copy: node.querySelector(".code-copy").textContent,
			text: node.querySelector("pre > code").textContent,
			type: node.querySelector("pre > code").className,
			tokens: node.querySelectorAll("pre > code [class^='hljs-']").length,
		}));
		codeResults.push({ language, ...result });
		// 未标注语言的块标题显示「文本」。
		assert.equal(result.label, language || "文本");
		assert.equal(result.copy, "复制");
		assert.equal(result.text, code);
		if (language && language !== "mermaid") {
			assert(result.tokens > 0, `${language} 有高亮`);
			assert.match(result.type, /^hljs language-/);
		} else assert.deepEqual([result.tokens, result.type], [0, ""], `${language || "无语言"} 不高亮`);
	}
	const math = await rich.evaluate((node) => ({
		drawn: [...node.querySelectorAll("[data-source]")].map((item) => [
			item.dataset.source,
			Boolean(item.querySelector(".katex")),
		]),
		integralHeight: node.querySelector(".math-block .katex-html").getBoundingClientRect().height,
		brokenText: [...node.querySelectorAll("[data-source]")].at(-1).textContent,
		price: [...node.querySelectorAll("p")].some((paragraph) => paragraph.textContent === "价格 $5 和 $10"),
		font: document.fonts.check("16px KaTeX_Main"),
	}));
	assert.deepEqual(math.drawn, [...formulas.map((source) => [source, true]), [brokenFormula, false]]);
	assert(math.integralHeight > 40, "积分上下限排版生效（CSP 未拦截 KaTeX 样式）");
	assert.equal(math.brokenText, brokenFormula);
	assert(math.price);
	assert(math.font, "KaTeX 字体随包加载");
	const showBlock = (selector, index) =>
		by("thread-scroll").evaluate(
			(pane, target) => {
				const node = pane.querySelectorAll(target.selector)[target.index];
				pane.scrollTop += node.getBoundingClientRect().top - pane.getBoundingClientRect().top - 40;
			},
			{ selector, index },
		);
	await showBlock("#timeline .markdown-reply .code-block", 4);
	await screenshot("浅色-代码高亮");
	await showBlock("#timeline .markdown-reply .math-block", 0);
	await screenshot("浅色-公式");
	const lightColor = await rich
		.locator(".hljs-keyword")
		.first()
		.evaluate((node) => getComputedStyle(node).color);

	// 复制：鼠标点击与键盘 Enter 各一次，剪贴板内容与代码原文逐字一致。
	await blocks.nth(0).getByRole("button", { name: "复制", exact: true }).click();
	await blocks.nth(0).getByRole("button", { name: "已复制", exact: true }).waitFor();
	const keyboardButton = blocks.nth(4).getByRole("button", { name: "复制", exact: true });
	await keyboardButton.focus();
	await keyboardButton.press("Enter");
	await blocks.nth(4).getByRole("button", { name: "已复制", exact: true }).waitFor();
	assert.deepEqual((await readEvidence()).copied.slice(-2), [codeSamples[0][1], codeSamples[4][1]]);
	await blocks.nth(0).getByRole("button", { name: "复制", exact: true }).waitFor({ timeout: 5000 });

	// 右栏预览工作区中的 .md 文件，渲染与回复一致。
	await rich.locator('.path-ref[data-workspace-path="公式.md"]').click();
	const preview = page.locator("#panel-content .markdown-reply");
	await preview.locator(".katex").first().waitFor();
	const panel = await preview.evaluate((node) => ({
		label: node.querySelector(".code-language")?.textContent,
		tokens: node.querySelectorAll(".code-block [class^='hljs-']").length,
		formulas: node.querySelectorAll("[data-source] .katex").length,
	}));
	assert.deepEqual([panel.label, panel.tokens > 0, panel.formulas], ["ts", true, 2]);
	await screenshot("右栏-公式预览");
	await by("workspace-panel-close").click();

	// 导出 HTML：代码有高亮类与内嵌配色，公式为 MathML。
	await by("conversation-actions-open").click();
	await by("conversation-actions").locator('[data-share="html"]').click();
	for (let attempt = 0; attempt < 100 && !(await stat(savePath).catch(() => undefined)); attempt++)
		await setTimeout(100);
	const exported = await readFile(savePath, "utf8");
	assert.match(exported, /<code class="hljs language-ts"><span class="hljs-keyword">const<\/span>/);
	assert.match(exported, /<code class="hljs language-powershell">/);
	assert(exported.includes("color: light-dark(#cf222e, #ff7b72)"));
	assert.equal(exported.match(/<math/g)?.length, 4);
	assert(exported.includes(priceText));
	assert(exported.includes(`错误公式 ${brokenFormula}`));
	assert.doesNotMatch(exported, /<script\b|<link\b|@font-face/i);

	// 复制为图片：记录画到画布上的文字，代码不含标题栏，公式写 TeX 原文。
	await page.evaluate(() => {
		window.markdownQADrawn = [];
		const fillText = CanvasRenderingContext2D.prototype.fillText;
		CanvasRenderingContext2D.prototype.fillText = function (text, ...rest) {
			window.markdownQADrawn.push(String(text));
			return fillText.call(this, text, ...rest);
		};
	});
	await by("conversation-actions-open").click();
	await by("conversation-actions").locator('[data-share="image"]').click();
	await richTask.getByRole("checkbox", { name: "选择助手回复" }).check();
	await by("conversation-selection-copy").click();
	for (let attempt = 0; attempt < 100 && (await readEvidence()).images < 1; attempt++) await setTimeout(100);
	assert.equal((await readEvidence()).images, 1);
	const drawn = await page.evaluate(() => window.markdownQADrawn);
	const drawnText = drawn.join("\n");
	for (const expected of [codeSamples[0][1], formulas[0], formulas[1], "面积 $x^2$", priceText, nestedCode]) {
		assert(drawnText.includes(expected), `图片包含 ${expected}`);
	}
	assert(!drawn.some((line) => line.includes("复制")), "图片不含复制按钮文字");
	assert(!drawn.some((line) => /^(ts|python|powershell)$/.test(line.trim())), "图片不含语言栏");
	await by("conversation-selection").waitFor({ state: "hidden" });
	assert.deepEqual(outbound, []);

	await by("theme-open").click();
	await by("settings-appearance").click();
	// 外观即改即存，没有保存按钮。
	await page.locator(".theme-settings").getByText("深色", { exact: true }).click();
	await page.locator(".theme-settings .theme-feedback").filter({ hasText: "已保存外观" }).waitFor();
	await page.locator("#settings-close-dialog").click();
	// 代码块在两种主题下都是墨色，块内始终取高亮的深色配色，切换主题后颜色不变。
	const darkColor = await rich
		.locator(".hljs-keyword")
		.first()
		.evaluate((node) => getComputedStyle(node).color);
	assert.equal(lightColor, "rgb(255, 123, 114)");
	assert.equal(darkColor, lightColor);
	await showBlock("#timeline .markdown-reply .code-block", 4);
	await screenshot("深色-代码高亮");
	await showBlock("#timeline .markdown-reply .math-block", 0);
	await screenshot("深色-公式");
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(660, 710));
	await page.waitForFunction(() => innerWidth === 660 && innerHeight === 710);
	const scroll = await assistant().evaluate((node) => {
		const sizes = (element) => [element.clientWidth, element.scrollWidth];
		const bar = (element) => [element.classList.contains("soft-scroll"), getComputedStyle(element).scrollbarWidth];
		return {
			code: sizes(node.querySelector("pre")),
			table: sizes(node.querySelector(".markdown-table-scroll")),
			thread: sizes(document.getElementById("thread-scroll")),
			bars: [bar(node.querySelector("pre")), bar(node.querySelector(".markdown-table-scroll"))],
		};
	});
	// 代码块保持不换行并横向滚动；表格单元格随宽度换行，长文本不再撑出横向滚动。
	assert(scroll.code[1] > scroll.code[0]);
	assert(scroll.table[1] <= scroll.table[0]);
	assert(scroll.thread[1] <= scroll.thread[0]);
	assert.deepEqual(scroll.bars, [
		[true, "auto"],
		[true, "auto"],
	]);
	await by("thread-scroll").evaluate((pane) => {
		const code = pane.querySelector(".markdown-reply pre");
		pane.scrollTop += code.getBoundingClientRect().top - pane.getBoundingClientRect().top - 85;
	});
	await screenshot("深色窄窗-代码和表格");
	await by("prompt").fill(linkPrompt);
	await clickSend(page);
	await page.locator('.task[data-status="succeeded"]').filter({ hasText: linkPrompt }).waitFor();
	const linkTask = page.locator(".task").filter({ hasText: linkPrompt }).last();
	const home = linkTask.getByRole("link", { name: homeLink, exact: true });
	assert.equal(await home.getAttribute("data-markdown-url"), homeLink);
	assert.match(await linkTask.locator(".markdown-reply p").first().innerText(), /），搜索框已经获得焦点。$/);
	await home.click();
	// 中途重启过应用，boot() 已清空打开记录。
	await expectOpened([homeLink]);
	const narrowTable = await linkTask.locator(".markdown-table-scroll").evaluate((node) => ({
		box: node.getBoundingClientRect().width,
		table: node.querySelector("table").getBoundingClientRect().width,
		reply: node.closest(".markdown-reply").getBoundingClientRect().width,
	}));
	assert(narrowTable.box - narrowTable.table <= 2, "窄表格外框贴合表格");
	assert(narrowTable.box < narrowTable.reply - 40, "窄表格不撑满回复宽度");
	// 窄窗下计划、目标与联网只留图标，工具栏左侧不压到模型选择上。
	const toolbar = await page.locator(".composer-toolbar").evaluateAll((nodes) => {
		const node = nodes.find((item) => item.offsetParent);
		const edges = (selector, pick) =>
			[...node.querySelector(selector).children]
				.filter((child) => child.offsetParent)
				.map((child) => child.getBoundingClientRect()[pick]);
		return { start: Math.max(...edges(".composer-start", "right")), end: Math.min(...edges(".composer-end", "left")) };
	});
	assert(toolbar.start <= toolbar.end, `窄窗下工具栏左右不重叠：${JSON.stringify(toolbar)}`);
	await screenshot("深色窄窗-链接与窄表格");

	// 输入框工具栏逐级收起：会话页打开右栏后加宽面板挤窄会话区，首页（带工作区标签）按窗口宽度核对。
	// 各宽度下发送按钮都在工具栏内、左右不重叠（或右侧整组换到下一行），模型名至少留一个词；
	// 工具栏窄于 680 时计划只留图标，会话页窄于 480、首页窄于 520 时权限也只留图标。
	const toolbars = { session: [], home: [] };
	const toolbarImages = [];
	async function checkToolbar(kind, modeLimit, note = "") {
		const shape = await by("composer").evaluate((composer) => {
			const box = (node) => node.getBoundingClientRect();
			const shown = (selector) =>
				[...composer.querySelector(selector).children].filter((child) => child.offsetParent).map(box);
			const bar = box(composer.querySelector(".composer-toolbar"));
			const start = shown(".composer-start");
			const end = shown(".composer-end");
			const send = box(composer.querySelector("#send"));
			return {
				width: Math.round(bar.width),
				wrapped: Math.min(...end.map((item) => item.top)) >= Math.max(...start.map((item) => item.bottom)) - 1,
				gap: Math.min(...end.map((item) => item.left)) - Math.max(...start.map((item) => item.right)),
				inside: send.left >= bar.left - 0.5 && send.right <= bar.right + 0.5,
				plan: box(composer.querySelector("#plan-mode span")).width > 2,
				mode: box(composer.querySelector("#write-mode-name")).width > 0,
				model: box(composer.querySelector("#model")).width,
			};
		});
		const at = `${kind} ${JSON.stringify(shape)}`;
		assert(shape.inside, `发送按钮在工具栏内：${at}`);
		assert(shape.wrapped || shape.gap >= 0, `工具栏左右不重叠：${at}`);
		assert(shape.model >= 30, `模型名至少留一个词：${at}`);
		assert.equal(shape.plan, shape.width >= 680, `计划文字按宽度收起：${at}`);
		assert.equal(shape.mode, shape.width >= modeLimit, `权限文字按宽度收起：${at}`);
		toolbars[kind].push(shape);
		const name = `工具栏-${kind === "home" ? "首页" : "会话"}-${shape.width}${note}`;
		await by("composer").screenshot({ path: join(evidence, `${name}.png`) });
		toolbarImages.push(name);
	}
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1200, 710));
	await page.waitForFunction(() => innerWidth === 1200);
	await by("workspace-panel-toggle").click();
	await page.waitForFunction(
		() => !document.getElementById("workspace-panel").hidden && !document.getElementById("workbench").dataset.windowFit,
	);
	// 面板宽度在 320 到 920 之间，且窗口宽于 980 才并排：宽档在大窗口里测，窄档把窗口收到 1000 再加宽面板。
	for (const [width, chat] of [
		[1600, 800],
		[1600, 620],
		[1000, 480],
		[1000, 440],
		[1000, 400],
		[1000, 330],
	]) {
		await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(size, 710), width);
		await page.waitForFunction((size) => innerWidth === size, width);
		await page.evaluate((target) => {
			const sidebar = document.querySelector(".sidebar").getBoundingClientRect().width;
			document.getElementById("workbench").style.setProperty("--panel-width", `${innerWidth - sidebar - target}px`);
		}, chat);
		await checkToolbar("session", 480);
	}
	await by("workspace-panel-close").click();
	await page.waitForFunction(
		() => document.getElementById("workspace-panel").hidden && !document.getElementById("workbench").dataset.windowFit,
	);
	await by("new-session").click();
	await page.locator("#workspace:not([hidden])").waitFor();
	for (const width of [1100, 860, 760, 640]) {
		await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(size, 710), width);
		await page.waitForFunction((size) => innerWidth === size, width);
		await checkToolbar("home", 520);
	}
	// 工作区名特别长时首页第一级（工具栏 520–679）也不换行：工作区标签按剩下的宽度先省略（fitComposerToolbar 的 --composer-start-rest）。
	// 首页内边距随窗口变化，窗口宽与工具栏宽不成比例，所以连试几档，只对落在第一级的档断言。
	const longName = [];
	for (const width of [880, 840, 800, 780]) {
		await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(size, 710), width);
		await page.waitForFunction((size) => innerWidth === size, width);
		await by("workspace-label").evaluate((label) => {
			label.textContent = "一个名字特别长的工作区文件夹-backend-service-archive";
		});
		await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
		await checkToolbar("home", 520, "-长工作区名");
		const shape = toolbars.home.at(-1);
		if (shape.width >= 520 && shape.width < 680) longName.push(shape);
	}
	assert(longName.length > 0, "长工作区名覆盖首页第一级");
	assert(
		longName.every((shape) => !shape.wrapped),
		`长工作区名首页第一级不换行：${JSON.stringify(longName)}`,
	);
	assert(
		toolbars.session.some((shape) => shape.width >= 680),
		"会话页覆盖完整文字",
	);
	assert(
		toolbars.session.some((shape) => shape.width < 480 && !shape.wrapped),
		"会话页覆盖权限只留图标",
	);
	assert(
		toolbars.session.some((shape) => shape.wrapped),
		"会话页覆盖右侧换行",
	);
	assert(
		toolbars.home.some((shape) => shape.width >= 680),
		"首页覆盖完整文字",
	);
	assert(
		toolbars.home.some((shape) => shape.width < 520),
		"首页覆盖工作区与权限只留图标",
	);
	const images = [
		"流式-半个标记",
		"用户截图-中文粗体和列表",
		"浅色-完整 Markdown",
		"浅色-代码高亮",
		"浅色-公式",
		"右栏-公式预览",
		"深色-代码高亮",
		"深色-公式",
		"深色窄窗-代码和表格",
		"深色窄窗-链接与窄表格",
		...toolbarImages,
	];
	await writeFile(
		join(evidence, "evidence.json"),
		JSON.stringify(
			{
				executablePath,
				profile,
				scroll,
				codeAndMath: { streamed, codeResults, math, panel, colors: [lightColor, darkColor], drawn },
				requests,
				outbound,
				copiedMatchesOriginal: true,
				reopenedMatchesOriginal: true,
				links: {
					openedByMouse: linkEvidence.opened[0],
					openedByKeyboard: linkEvidence.opened[1],
					dialogs: linkEvidence.dialogs,
					rejectedAddresses,
					bareLink: homeLink,
				},
				narrowTable,
				toolbar,
				toolbars,
				raw,
				images,
			},
			null,
			2,
		),
	);
	console.log(
		"Windows Markdown 验收通过。流式、历史、主题、窄窗、原文、剪贴板、可信链接、代码高亮与复制、公式、右栏预览、导出与复制为图片已核对。",
	);
} catch (error) {
	await page?.screenshot({ path: join(evidence, "failure.png"), timeout: 2000 }).catch(() => {});
	await writeFile(join(evidence, "failure-requests.json"), JSON.stringify(requests, null, 2)).catch(() => {});
	throw error;
} finally {
	for (const gate of [...gates, richGate]) gate.resolve();
	await app?.close();
	server.closeAllConnections();
	await new Promise((resolveClose) => server.close(resolveClose));
}
