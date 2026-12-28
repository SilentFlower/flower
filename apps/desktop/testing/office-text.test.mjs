import assert from "node:assert/strict";
import test from "node:test";
import Excel from "exceljs";
import JSZip from "jszip";
import { documentText, isDocument } from "../workbench/office-text.mjs";

const namespaces =
	'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"';
const office = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

const relations = (items) =>
	`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items
		.map(([id, type, target]) => `<Relationship Id="${id}" Type="${office}/${type}" Target="${target}"/>`)
		.join("")}</Relationships>`;
const paragraph = (value) => `<a:p><a:r><a:t>${value}</a:t></a:r></a:p>`;
const shape = (type, ...lines) =>
	`<p:sp><p:nvSpPr><p:nvPr>${type ? `<p:ph type="${type}"/>` : ""}</p:nvPr></p:nvSpPr><p:txBody>${lines.map(paragraph).join("")}</p:txBody></p:sp>`;
const slide = (body, attributes = "") =>
	`<p:sld ${namespaces} ${attributes}><p:cSld><p:spTree>${body}</p:spTree></p:cSld></p:sld>`;

/**
 * 拼一份演示文稿：slides 按放映顺序给出 [文件编号, 页面 XML, 关系]，文件编号故意与顺序不同。
 * @param {[number, string, [string, string, string][]?][]} slides 页面 @param {Record<string, string>} [parts] 其他部件
 * @returns {Promise<Buffer>} 文件字节
 */
function pptx(slides, parts = {}) {
	const zip = new JSZip();
	zip.file(
		"ppt/presentation.xml",
		`<p:presentation ${namespaces}><p:sldIdLst>${slides.map(([number], index) => `<p:sldId id="${256 + index}" r:id="rId${number}"/>`).join("")}</p:sldIdLst></p:presentation>`,
	);
	zip.file(
		"ppt/_rels/presentation.xml.rels",
		relations(slides.map(([number]) => [`rId${number}`, "slide", `slides/slide${number}.xml`])),
	);
	for (const [number, xml, links] of slides) {
		if (xml) zip.file(`ppt/slides/slide${number}.xml`, xml);
		if (links) zip.file(`ppt/slides/_rels/slide${number}.xml.rels`, relations(links));
	}
	for (const [name, content] of Object.entries(parts)) zip.file(name, content);
	return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

test("演示文稿按放映顺序给出标题、正文、表格、SmartArt 与备注，注明隐藏页和没读到的图片", async () => {
	const table = `<p:graphicFrame><a:graphic><a:graphicData><a:tbl><a:tr><a:tc><a:txBody>${paragraph("名称")}</a:txBody></a:tc><a:tc><a:txBody>${paragraph("价格|元")}</a:txBody></a:tc></a:tr><a:tr><a:tc><a:txBody>${paragraph("花盆")}${paragraph("大号")}</a:txBody></a:tc><a:tc><a:txBody><a:p/></a:txBody></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
	const bytes = await pptx(
		[
			[
				3,
				slide(
					`${shape("title", "封面")}${shape("", "第一段", "甲 &amp; 乙")}<p:pic/><p:pic/>${shape("sldNum", "1")}${shape("ftr", "页脚")}`,
				),
			],
			[
				1,
				slide(
					`${shape("ctrTitle", "价格")}${table}<mc:AlternateContent><mc:Choice Requires="x">${shape("", "新写法")}</mc:Choice><mc:Fallback>${shape("", "旧写法")}</mc:Fallback></mc:AlternateContent>`,
					'show="0"',
				),
				[
					["rId1", "notesSlide", "../notesSlides/notesSlide1.xml"],
					["rId2", "diagramData", "/ppt/diagrams/data1.xml"],
				],
			],
			[2, slide("")],
			[4, undefined],
		],
		{
			"ppt/notesSlides/notesSlide1.xml": `<p:notes ${namespaces}><p:cSld><p:spTree>${shape("sldImg")}${shape("body", "讲到这里先停顿")}${shape("sldNum", "2")}</p:spTree></p:cSld></p:notes>`,
			"ppt/diagrams/data1.xml": `<dgm:dataModel xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" ${namespaces}><dgm:pt><dgm:t>${paragraph("流程一")}</dgm:t></dgm:pt></dgm:dataModel>`,
		},
	);
	assert(isDocument("宣传.PPTX"));
	assert.deepEqual(await documentText(bytes, "宣传.PPTX"), {
		text: [
			"演示文稿共 4 页。",
			"## 第 1 页：封面\n第一段\n甲 & 乙\n（本页另有 2 张图片，其中的内容没有提取。）",
			"## 第 2 页：价格（已隐藏）\n| 名称 | 价格\\|元 |\n| 花盆 大号 |  |\n新写法\n流程一\n备注：讲到这里先停顿",
			"## 第 3 页\n（没有文字）",
			"## 第 4 页\n（这一页读不出来。）",
		].join("\n\n"),
		truncated: false,
	});
});

test("长演示文稿的样本只取开头并标明，全文能读到最后一页", async () => {
	const bytes = await pptx(
		Array.from({ length: 30 }, (_, index) => [index + 1, slide(shape("", "花".repeat(1500) + index))]),
	);
	const sample = await documentText(bytes, "长.pptx", undefined, { sample: true });
	assert.equal(sample.truncated, true);
	assert.match(sample.text, /## 第 16 页/);
	assert.doesNotMatch(sample.text, /## 第 20 页/);
	const full = await documentText(bytes, "长.pptx");
	assert.equal(full.truncated, false);
	assert.match(full.text, /花29$/);
});

test("Word 与 Excel 的全文不受样本上限限制", async () => {
	const word = new JSZip();
	word.file(
		"word/document.xml",
		`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${Array.from({ length: 400 }, (_, index) => `<w:p><w:r><w:t>第 ${index + 1} 段</w:t></w:r></w:p>`).join("")}</w:body></w:document>`,
	);
	const { text, truncated } = await documentText(await word.generateAsync({ type: "nodebuffer" }), "长文.docx");
	assert.match(text, /第 400 段$/);
	assert.equal(truncated, false);

	const book = new Excel.Workbook();
	const sheet = book.addWorksheet("明细");
	for (let row = 1; row <= 100; row++) sheet.getCell(`A${row}`).value = `第 ${row} 行`;
	const bytes = Buffer.from(await book.xlsx.writeBuffer());
	assert.match((await documentText(bytes, "明细.xlsx")).text, /行 100｜A100="第 100 行"$/);
	const sample = await documentText(bytes, "明细.xlsx", undefined, { sample: true });
	assert.equal(sample.truncated, true);
	assert.doesNotMatch(sample.text, /行 100｜/);
});

test("损坏、不是演示文稿、带文档类型声明或嵌套过深的文件给出中文原因，取消按取消处理", async () => {
	await assert.rejects(documentText(Buffer.from("不是压缩包"), "坏.pptx"), /已损坏、加了密码，或者内容与扩展名不符/);
	await assert.rejects(documentText(Buffer.from("%PDF-1.7 坏的"), "坏.pdf"), /已损坏、加了密码/);
	const empty = new JSZip();
	empty.file("说明.txt", "别的内容");
	await assert.rejects(
		documentText(await empty.generateAsync({ type: "nodebuffer" }), "空.pptx"),
		/没有找到演示文稿的内容/,
	);
	const entity = await pptx([[1, `<!DOCTYPE p:sld [<!ENTITY a "x">]>${slide(shape("", "&a;"))}`]]);
	await assert.rejects(documentText(entity, "声明.pptx"), /不支持的文档类型声明/);
	const deep = await pptx([[1, slide(`${"<p:grpSp>".repeat(300)}${"</p:grpSp>".repeat(300)}`)]]);
	await assert.rejects(documentText(deep, "过深.pptx"), /层级超过解析上限/);
	const fine = await pptx([[1, slide(shape("", "正文"))]]);
	await assert.rejects(documentText(fine, "取消.pptx", AbortSignal.abort()), { name: "AbortError" });
});

test("解压后过大的演示文稿停在上限，不按压缩包声明的大小放行", async () => {
	const bytes = await pptx([[1, slide(shape("", " ".repeat(65 * 1024 * 1024)))]]);
	assert(bytes.length < 1024 * 1024);
	await assert.rejects(documentText(bytes, "炸弹.pptx"), /超出安全解析范围/);
});
