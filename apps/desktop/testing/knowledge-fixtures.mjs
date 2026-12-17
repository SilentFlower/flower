import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ExcelJS from "exceljs";
import JSZip from "jszip";

/**
 * 每页一行 ASCII 文字的 PDF；空字符串的页没有文字层，相当于扫描件的一页。
 * @param {string[]} pages 各页文字
 * @returns {Buffer} PDF 字节
 */
export function pdf(pages) {
	const pageNumbers = pages.map((_content, index) => `${4 + index * 2} 0 R`).join(" ");
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		`<< /Type /Pages /Count ${pages.length} /Kids [${pageNumbers}] >>`,
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
		...pages.flatMap((content, index) => {
			const commands = content && `BT /F1 10 Tf 12 42 Td (${content}) Tj ET`;
			return [
				`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 80] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + index * 2} 0 R >>`,
				`<< /Length ${commands.length} >>\nstream\n${commands}\nendstream`,
			];
		}),
	];
	let body = "%PDF-1.4\n";
	const offsets = objects.map((object, index) => {
		const offset = body.length;
		body += `${index + 1} 0 obj\n${object}\nendobj\n`;
		return `${String(offset).padStart(10, "0")} 00000 n \n`;
	});
	return Buffer.from(
		`${body}xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${body.length}\n%%EOF\n`,
	);
}

/**
 * 只有 Word 正文的 .docx，每段一个 w:p。
 * @param {string[]} paragraphs 各段文字
 * @returns {Promise<Buffer>} DOCX 字节
 */
export async function docx(paragraphs) {
	const zip = new JSZip();
	const body = paragraphs.map((text) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`).join("");
	zip.file(
		"word/document.xml",
		`<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
	);
	return zip.generateAsync({ type: "nodebuffer" });
}

/**
 * 一张工作表「预算」的 .xlsx。
 * @param {unknown[][]} rows 各行单元格
 * @returns {Promise<Buffer>} XLSX 字节
 */
export async function xlsx(rows) {
	const book = new ExcelJS.Workbook();
	const sheet = book.addWorksheet("预算");
	for (const row of rows) sheet.addRow(row);
	return Buffer.from(await book.xlsx.writeBuffer());
}

/**
 * 伙伴参考资料的 Windows 验收夹具：30 页 PDF（第 28 页是退货政策）、Word、Excel、Markdown 与一份扫描件 PDF。
 * Windows 侧的验收脚本解析不了 jszip、ExcelJS，在 WSL 里先生成再把目录传过去。
 * @param {string} directory 输出目录
 * @returns {Promise<void>} 写完
 */
export async function writeKnowledgeFixtures(directory) {
	await mkdir(directory, { recursive: true });
	const pages = Array.from({ length: 30 }, (_unused, index) =>
		index === 27 ? "Refund policy: returns within 14 days, code SEASALT" : `Page ${index + 1} filler text`,
	);
	await writeFile(join(directory, "产品手册.pdf"), pdf(pages));
	await writeFile(join(directory, "扫描件.pdf"), pdf(["", "", ""]));
	await writeFile(
		join(directory, "交付说明.docx"),
		await docx(Array.from({ length: 250 }, (_unused, index) => `第 ${index + 1} 段交付说明`)),
	);
	await writeFile(
		join(directory, "预算.xlsx"),
		await xlsx(Array.from({ length: 100 }, (_unused, index) => [`项目 ${index + 1}`, index * 10])),
	);
	await writeFile(join(directory, "退货流程.md"), "# 退货流程\n\n第一版：签收后 7 天内可退。\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const [directory] = process.argv.slice(2);
	if (!directory) throw new Error("用法：node knowledge-fixtures.mjs <输出目录>");
	await writeKnowledgeFixtures(resolve(directory));
}
