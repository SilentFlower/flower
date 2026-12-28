/**
 * 文档文字提取：把 Word、PowerPoint、Excel 与 PDF 变成可以分段阅读的纯文字，供附件证据与 read_text_file 使用。
 * 只读文字，不执行宏、不联网、不解析图片；图片与图表只报数量，让模型知道还有没读到的内容。
 */
import { extname, posix } from "node:path";
import { attachmentTextLimit, loadWorkbook, pdfEvidence, workbookEvidence } from "./attachment-reader.mjs";
import { decodeDocumentText, previewDocx } from "./document-preview.mjs";

/** 能提取文字的文档原文件上限：带图的演示文稿常有几十 MB，而真正解析的只有其中的文字部分。 */
export const documentFileLimit = 100 * 1024 * 1024;
/** 一份文档最多提取的字数，超过时如实说明没有覆盖全部。 */
const documentTextLimit = 8 * 1024 * 1024;
// 压缩包里实际解压并解析的 XML 总量，防止很小的文件展开成很大的内容。
const xmlLimit = 64 * 1024 * 1024;
const entryLimit = 10_000;
const depthLimit = 256;
const pdfTimeout = 60_000;
const extensions = new Set([".docx", ".pptx", ".xlsx", ".pdf"]);

/**
 * 是否为能提取文字的文档，按扩展名判断。
 * @param {string} name 文件名或路径
 * @returns {boolean} 能提取时为真
 */
export function isDocument(name) {
	return extensions.has(extname(name).toLowerCase());
}

/**
 * 打开演示文稿的压缩包，按名字读取其中的 XML。
 * @param {Buffer} bytes 文件字节
 * @param {AbortSignal} [signal] 取消信号
 * @returns {Promise<{read: (name: string) => Promise<string | undefined>, close: () => void}>} 读取器，没有该部件时为空
 */
async function openPackage(bytes, signal) {
	const { default: yauzl } = await import("yauzl");
	const archive = await new Promise((resolve, reject) => {
		yauzl.fromBuffer(bytes, { lazyEntries: true, autoClose: false, strictFileNames: true }, (error, opened) =>
			error ? reject(error) : resolve(opened),
		);
	});
	const entries = new Map();
	try {
		if (archive.entryCount > entryLimit) throw new Error("演示文稿超出安全解析范围。");
		await new Promise((resolve, reject) => {
			archive.on("error", reject);
			archive.on("end", resolve);
			archive.on("entry", (entry) => {
				if (signal?.aborted) return reject(signal.reason);
				// 部件名不区分大小写；重名的文件不可信。
				const name = entry.fileName.toLowerCase();
				if (entries.has(name)) return reject(new Error("演示文稿含重复的内容，没有读取。"));
				entries.set(name, entry);
				archive.readEntry();
			});
			archive.readEntry();
		});
	} catch (error) {
		archive.close();
		throw error;
	}
	let consumed = 0;
	return {
		async read(name) {
			signal?.throwIfAborted();
			const entry = entries.get(name.toLowerCase());
			if (!entry) return undefined;
			const stream = await new Promise((resolve, reject) => {
				archive.openReadStream(entry, (error, opened) => (error ? reject(error) : resolve(opened)));
			});
			const chunks = [];
			for await (const chunk of stream) {
				signal?.throwIfAborted();
				// 按实际解压量计，不信压缩包自己声明的大小。
				consumed += chunk.length;
				if (consumed > xmlLimit) throw new Error("演示文稿的文字部分超出安全解析范围。");
				chunks.push(chunk);
			}
			return decodeDocumentText(Buffer.concat(chunks), false, true);
		},
		close: () => archive.close(),
	};
}

/**
 * 逐个元素走一遍 XML，拒绝文档类型声明与过深的嵌套。
 * @param {Function} SaxesParser 解析器
 * @param {string} xml 内容
 * @param {{open?: (tag: object, depth: number) => void, close?: (tag: object, depth: number) => void, text?: (value: string) => void}} on 回调
 * @returns {void}
 */
function walkXml(SaxesParser, xml, { open, close, text }) {
	const parser = new SaxesParser({ xmlns: true });
	let depth = 0;
	parser.on("doctype", () => {
		throw new Error("演示文稿含不支持的文档类型声明。");
	});
	parser.on("opentag", (tag) => {
		if (++depth > depthLimit) throw new Error("演示文稿的层级超过解析上限。");
		open?.(tag, depth);
	});
	parser.on("closetag", (tag) => {
		close?.(tag, depth);
		depth--;
	});
	if (text) {
		parser.on("text", text);
		parser.on("cdata", text);
	}
	parser.write(xml).close();
}

/** 不带命名空间前缀的属性值。@param {object} tag 元素 @param {string} name 属性名 @returns {string | undefined} 值 */
const attribute = (tag, name) => tag.attributes[name]?.value;

/**
 * 读取部件的关系表。
 * @param {object} source openPackage 的读取器
 * @param {Function} SaxesParser 解析器
 * @param {string} part 部件路径
 * @returns {Promise<Map<string, {type: string, target: string}>>} 关系 ID → 类型（末段）与包内路径，外部链接不收
 */
async function relations(source, SaxesParser, part) {
	const found = new Map();
	const xml = await source.read(posix.join(posix.dirname(part), "_rels", `${posix.basename(part)}.rels`));
	if (!xml) return found;
	walkXml(SaxesParser, xml, {
		open(tag) {
			const target = attribute(tag, "Target");
			const id = attribute(tag, "Id");
			if (tag.local !== "Relationship" || !id || !target || attribute(tag, "TargetMode") === "External") return;
			found.set(id, {
				type: (attribute(tag, "Type") ?? "").split("/").at(-1),
				target: target.startsWith("/") ? target.slice(1) : posix.join(posix.dirname(part), target),
			});
		},
	});
	return found;
}

// 页码、日期与页脚每页重复，不算内容。
const repeated = new Set(["sldNum", "dt", "ftr", "hdr"]);

/**
 * 提取一页（或一页备注、一份 SmartArt 数据）里的文字。
 * @param {Function} SaxesParser 解析器
 * @param {string} xml 内容
 * @param {boolean} [notes] 是否为备注页：只取备注正文，不取页面缩略图与页码
 * @returns {{title: string, lines: string[], hidden: boolean, pictures: number, charts: number}} 标题、按出现顺序的正文与表格行，以及没有读到的图片与图表数量
 */
function slideText(SaxesParser, xml, notes = false) {
	const lines = [];
	const titles = [];
	let hidden = false;
	let pictures = 0;
	let charts = 0;
	// 当前形状的占位类型；不在形状里时为空。
	let shape;
	let skipped = 0;
	let row;
	let cell;
	let paragraph;
	let inText = false;

	function finishParagraph() {
		const value = paragraph.trim();
		paragraph = undefined;
		if (!value) return;
		if (cell) cell.push(value);
		else if (notes ? shape?.type !== "body" : repeated.has(shape?.type)) return;
		else if (!notes && ["title", "ctrTitle"].includes(shape?.type)) titles.push(value.replace(/\s*\n\s*/g, " "));
		else lines.push(value);
	}

	walkXml(SaxesParser, xml, {
		open(tag, depth) {
			if (skipped) return;
			switch (tag.local) {
				case "Fallback":
					// 同一内容给旧版软件的另一种写法，读了会重复。
					skipped = depth;
					break;
				case "sld":
					hidden = ["0", "false"].includes(attribute(tag, "show"));
					break;
				case "sp":
					shape = { type: undefined };
					break;
				case "ph":
					// 没写类型的占位符就是正文。
					if (shape) shape.type = attribute(tag, "type") ?? "body";
					break;
				case "pic":
					pictures++;
					break;
				case "chart":
					charts++;
					break;
				case "tr":
					row = [];
					break;
				case "tc":
					cell = [];
					break;
				case "p":
					paragraph = "";
					break;
				case "br":
					if (paragraph !== undefined) paragraph += "\n";
					break;
				case "tab":
					if (paragraph !== undefined) paragraph += "\t";
					break;
				case "t":
					inText = paragraph !== undefined;
					break;
			}
		},
		close(tag, depth) {
			if (skipped) {
				if (depth === skipped) skipped = 0;
				return;
			}
			switch (tag.local) {
				case "t":
					inText = false;
					break;
				case "p":
					if (paragraph !== undefined) finishParagraph();
					break;
				case "tc":
					row?.push(cell.join(" ").replace(/\s+/g, " ").replaceAll("|", "\\|"));
					cell = undefined;
					break;
				case "tr":
					if (row?.some(Boolean)) lines.push(`| ${row.join(" | ")} |`);
					row = undefined;
					break;
				case "sp":
					shape = undefined;
					break;
			}
		},
		text(value) {
			if (inText && !skipped) paragraph += value;
		},
	});
	return { title: titles.join(" "), lines, hidden, pictures, charts };
}

/**
 * 按放映顺序提取演示文稿的文字：每页标题、正文、表格、SmartArt 与备注，并注明隐藏页和没有读到的图片、图表。
 * @param {Buffer} bytes 文件字节
 * @param {AbortSignal} [signal] 取消信号
 * @param {number} chars 字数上限
 * @returns {Promise<{text: string, truncated: boolean}>} 文字与是否没有覆盖全部
 */
async function presentationText(bytes, signal, chars) {
	const [source, { SaxesParser }] = await Promise.all([openPackage(bytes, signal), import("saxes")]);
	try {
		const root = "ppt/presentation.xml";
		const presentation = await source.read(root);
		if (!presentation) throw new Error("没有找到演示文稿的内容，文件可能已损坏。");
		const links = await relations(source, SaxesParser, root);
		// 页的先后以清单为准，与文件名里的编号无关。
		const slides = [];
		walkXml(SaxesParser, presentation, {
			open(tag) {
				if (tag.local !== "sldId") return;
				const id = Object.values(tag.attributes).find(({ local, prefix }) => prefix && local === "id")?.value;
				slides.push(links.get(id)?.target);
			},
		});
		const sections = [`演示文稿共 ${slides.length} 页。`];
		let length = sections[0].length;
		for (const [index, part] of slides.entries()) {
			const xml = part && (await source.read(part));
			const page = xml && slideText(SaxesParser, xml);
			const body = [];
			if (page) {
				body.push(...page.lines);
				const notes = [];
				for (const { type, target } of (await relations(source, SaxesParser, part)).values()) {
					if (type !== "diagramData" && type !== "notesSlide") continue;
					const extra = await source.read(target);
					if (!extra) continue;
					const { lines } = slideText(SaxesParser, extra, type === "notesSlide");
					if (type === "diagramData") body.push(...lines);
					else if (lines.length) notes.push(`备注：${lines.join("\n")}`);
				}
				const unread = [page.pictures && `${page.pictures} 张图片`, page.charts && `${page.charts} 个图表`].filter(Boolean);
				body.push(...notes);
				if (unread.length) body.push(`（本页另有 ${unread.join("、")}，其中的内容没有提取。）`);
			} else body.push("（这一页读不出来。）");
			const heading = `## 第 ${index + 1} 页${page?.title ? `：${page.title}` : ""}${page?.hidden ? "（已隐藏）" : ""}`;
			const section = `${heading}\n${body.join("\n") || "（没有文字）"}`;
			sections.push(section);
			length += section.length + 2;
			// 至少给出这一页的开头，超出的部分由调用方裁剪。
			if (length > chars) return { text: sections.join("\n\n"), truncated: true };
		}
		return { text: sections.join("\n\n"), truncated: false };
	} finally {
		source.close();
	}
}

/**
 * 按扩展名提取，出错时抛出各解析库的原始错误。
 * @param {Buffer} bytes 文件字节
 * @param {string} name 文件名
 * @param {AbortSignal} [signal] 取消信号
 * @param {boolean} sample 是否只取附件样本
 * @returns {Promise<{text: string, truncated: boolean}>} 文字与是否没有覆盖全部
 */
async function extract(bytes, name, signal, sample) {
	const chars = sample ? attachmentTextLimit : documentTextLimit;
	const all = Number.POSITIVE_INFINITY;
	switch (extname(name).toLowerCase()) {
		case ".pptx":
			return presentationText(bytes, signal, chars);
		case ".docx": {
			const document = await previewDocx(bytes, signal, { paragraphs: all, chars, xml: xmlLimit });
			return { text: document.paragraphs.join("\n"), truncated: Boolean(document.truncated) };
		}
		case ".xlsx":
			// 样本沿用每张表取一部分的缺省上限，免得第一张大表占满篇幅、看不到其他表。
			return workbookEvidence(
				await loadWorkbook(bytes, signal),
				signal,
				sample ? undefined : { sheets: all, rows: all, cells: all, cellText: all, chars },
			);
		case ".pdf":
			return pdfEvidence(bytes, signal, sample ? undefined : { pages: all, chars, timeout: pdfTimeout });
		default:
			throw new Error("这种格式不能提取文字。");
	}
}

/**
 * 提取文档的文字。
 * @param {Buffer} bytes 已通过授权与大小校验的文件字节
 * @param {string} name 文件名，按扩展名决定格式
 * @param {AbortSignal} [signal] 取消信号
 * @param {{sample?: boolean}} [options] sample 为真时只取放进对话的样本，缺省提取全文（最多 8 MiB 字）
 * @returns {Promise<{text: string, truncated: boolean}>} 文字与是否没有覆盖全部；读不出来时抛出中文说明
 */
export async function documentText(bytes, name, signal, { sample = false } = {}) {
	try {
		return await extract(bytes, name, signal, sample);
	} catch (error) {
		signal?.throwIfAborted();
		// 解析库的报错是英文且说不清原因，常见的就是这几种。
		if (/\p{Script=Han}/u.test(error.message)) throw error;
		throw new Error("文件已损坏、加了密码，或者内容与扩展名不符。", { cause: error });
	}
}
