// 文本文件的编码识别与写回。模型的读写工具、右栏预览与右栏编辑共用同一套规则。

const strictUtf8 = new TextDecoder("utf-8", { fatal: true });
const strictGb18030 = new TextDecoder("gb18030", { fatal: true });

/**
 * 解码文本文件：识别 UTF-8 与 UTF-16LE 的 BOM；不是合法 UTF-8 时按 GB18030 解码并标记，含 NUL 的视为二进制。
 * @param {Buffer} bytes 文件内容
 * @returns {{text: string, bom: string, legacy?: boolean} | undefined} 文本与编码，二进制为空
 */
export function decodeText(bytes) {
	if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)
		return { text: bytes.subarray(3).toString("utf8"), bom: "utf8" };
	if (bytes[0] === 0xff && bytes[1] === 0xfe) return { text: bytes.subarray(2).toString("utf16le"), bom: "utf16le" };
	if (bytes.subarray(0, 8000).includes(0)) return undefined;
	try {
		return { text: strictUtf8.decode(bytes), bom: "" };
	} catch {
		// 中文 Windows 上的旧文本常为 GBK，按 GB18030 读出；写回时没有对应编码器，因此只读不改。
		return { text: new TextDecoder("gb18030").decode(bytes), bom: "", legacy: true };
	}
}

/**
 * 按原编码写回文本。
 * @param {string} text 文本
 * @param {string} bom decodeText 给出的编码：""、"utf8" 或 "utf16le"
 * @returns {Buffer} 文件内容
 */
export function encodeText(text, bom) {
	if (bom === "utf16le") return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
	const body = Buffer.from(text, "utf8");
	return bom === "utf8" ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body]) : body;
}

/**
 * 读出可能混有两种编码的命令输出：Windows 上有些程序不管控制台编码，一律按系统代码页（中文系统为 GBK）输出，
 * 会和别的程序的 UTF-8 混在同一段里，因此逐行判断。按字节截取的一段，首尾可能切在一个 UTF-8 字符中间，这种不算 GBK。
 * @param {Buffer} bytes 原始输出
 * @returns {string} 文字
 */
export function decodeMixed(bytes) {
	const text = bytes.toString("utf8");
	if (!text.includes("\ufffd")) return text;
	const lines = [];
	for (let from = 0; from <= bytes.length; ) {
		const found = bytes.indexOf(10, from);
		const end = found < 0 ? bytes.length : found;
		const line = bytes.subarray(from, end);
		let utf8 = line.toString("utf8");
		// 开头切断时留下的是 1 到 3 个后续字节，结尾切断时只留下一个替换字符。
		let cut = 0;
		while (!from && cut < 3 && line[cut] >> 6 === 2) cut++;
		const inner = line.subarray(cut).toString("utf8");
		if ((found < 0 ? inner.replace(/\ufffd$/, "") : inner).includes("\ufffd")) {
			try {
				utf8 = strictGb18030.decode(line);
			} catch {
				// 两种编码都不是（二进制等），保留替换字符。
			}
		}
		lines.push(utf8);
		from = end + 1;
	}
	return lines.join("\n");
}
