import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import JSZip from "jszip";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

const drawing =
	'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';

/** 每页一段文字的演示文稿。@param {string[]} pages 各页文字 @returns {Promise<Buffer>} 文件字节 */
function pptx(pages) {
	const zip = new JSZip();
	zip.file(
		"ppt/presentation.xml",
		`<p:presentation ${drawing}><p:sldIdLst>${pages.map((_, index) => `<p:sldId id="${256 + index}" r:id="r${index}"/>`).join("")}</p:sldIdLst></p:presentation>`,
	);
	zip.file(
		"ppt/_rels/presentation.xml.rels",
		`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${pages.map((_, index) => `<Relationship Id="r${index}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/${index}.xml"/>`).join("")}</Relationships>`,
	);
	for (const [index, value] of pages.entries())
		zip.file(
			`ppt/slides/${index}.xml`,
			`<p:sld ${drawing}><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${value}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
		);
	return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

test("任何文件都能加入对话：部分失败不影响其余，只读会话里能接着读完长演示文稿", { timeout: 60_000 }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-attachment-files-"));
	const workspace = join(root, "工作区");
	const outside = join(root, "资料");
	await mkdir(workspace);
	await mkdir(outside);
	await writeFile(
		join(outside, "宣传.pptx"),
		await pptx(Array.from({ length: 40 }, (_, index) => `${"花".repeat(1000)}第${index + 1}张`)),
	);
	await writeFile(join(outside, "损坏.docx"), "不是压缩包");
	await writeFile(join(workspace, "归档.zip"), Buffer.from([80, 75, 3, 4, 0, 0, 0, 0]));
	for (let index = 0; index < 6; index++) await writeFile(join(outside, `备注${index}.txt`), `备注 ${index}`);
	const results = [];
	const model = await startMockModel({
		attachmentReply(messages) {
			const last = messages.at(-1);
			if (last.role === "tool") {
				results.push(typeof last.content === "string" ? last.content : JSON.stringify(last.content));
				const next = /offset 为 (\d+)/.exec(results.at(-1))?.[1];
				if (!next) return { text: "读完了。" };
				return { toolCall: { name: "read_text_file", args: { path: reference, offset: Number(next) } } };
			}
			prompt = JSON.stringify(last.content);
			reference = /对话附件：宣传\.pptx；文件工具使用引用 (attachment:[a-f\d]{64})/.exec(prompt)?.[1];
			return { toolCall: { name: "read_text_file", args: { path: reference } } };
		},
	});
	let prompt = "";
	let reference;
	t.after(() => model.close());
	const desktop = await launchDesktop(root);
	t.after(async () => {
		await desktop.close();
		await rm(root, { recursive: true, force: true });
	});
	const { api } = desktop;
	await desktop.state(({ ready }) => ready);
	await api.saveModel({
		serviceId: "",
		baseUrl: model.baseUrl,
		modelId: "local-test",
		apiKey: "",
		capability: { mode: "none", contextWindow: "400000", levels: [] },
	});
	desktop.choose(workspace);
	const session = await api.chooseWorkspace();
	await api.setWriteMode(session, "read");
	const attached = async () => (await api.state()).draft.attachments.map(({ name }) => name);

	assert.deepEqual(await api.workspaceFiles(session, "归档"), ["归档.zip"]);
	await api.referenceFile(session, "归档.zip");
	desktop.choose(["宣传.pptx", "已删除.pptx", "损坏.docx"].map((name) => join(outside, name)));
	await assert.rejects(
		api.chooseFile(session),
		/已加入 2 个文件。「已删除\.pptx」没有加入：读不了这个文件，请检查它是否还在、是否有权限。$/,
	);
	assert.deepEqual(await attached(), ["归档.zip", "宣传.pptx", "损坏.docx"]);
	desktop.choose(Array.from({ length: 6 }, (_, index) => join(outside, `备注${index}.txt`)));
	await assert.rejects(api.chooseFile(session), /已加入 5 个文件。每条消息最多添加 8 个附件，有 1 个没有加入。$/);
	assert.equal((await attached()).length, 8);
	assert.equal((await attached()).at(-1), "备注4.txt");

	const { requestId } = await api.submit(session, "看看这些资料", true);
	await desktop.event(
		(event) => event.requestId === requestId && event.type === "terminal" && event.status === "succeeded",
	);
	assert.match(prompt, /附件：归档\.zip（8 字节）\\n没有读到内容：这种格式不能提取文字/);
	assert.match(prompt, /附件：损坏\.docx.*没有读到内容：文件已损坏/);
	assert.match(prompt, /演示文稿共 40 页/);
	// 命令要用的副本路径确实是这份文件。
	const copy = /宣传\.pptx；文件工具使用引用 [^；]+；命令中用 ([^，]+)，只读/.exec(prompt)[1];
	assert.deepEqual(await readFile(copy), await readFile(join(outside, "宣传.pptx")));
	assert.doesNotMatch(prompt, /第40张/);
	assert(results.length > 1);
	assert.match(results.at(-1), /第40张$/);
});

test("只有附件没写字也能发送：补一句固定的话，附件照常交给模型；粘贴的长文字按开头给会话起名", {
	timeout: 60_000,
}, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-attachment-only-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	await writeFile(join(workspace, "报价单.txt"), "单价 100 元");
	const prompts = [];
	const model = await startMockModel({
		attachmentReply(messages) {
			prompts.push(JSON.stringify(messages.at(-1).content));
			return { text: "看过了。" };
		},
	});
	t.after(() => model.close());
	const desktop = await launchDesktop(root);
	t.after(async () => {
		await desktop.close();
		await rm(root, { recursive: true, force: true });
	});
	const { api } = desktop;
	await desktop.state(({ ready }) => ready);
	await api.saveModel({ serviceId: "", baseUrl: model.baseUrl, modelId: "local-test", apiKey: "" });
	desktop.choose(workspace);
	const session = await api.chooseWorkspace();
	await assert.rejects(api.submit(session, "  ", true), /请输入任务说明或添加附件/);

	const pasted = `核对下面的合同条款\n${"甲方应当按期付款。\n".repeat(1500)}`;
	await api.pasteText(session, pasted);
	const finish = (requestId) =>
		desktop.event((event) => event.requestId === requestId && event.type === "terminal" && event.status === "succeeded");
	const first = await api.submit(session, "", true);
	await finish(first.requestId);
	assert.equal(first.input, "请看附件内容。");
	assert.match(prompts.at(-1), /核对下面的合同条款/);
	const titled = (await api.state()).sessions.find(({ id }) => id === session);
	// 夹具模型把收到的命名内容前加「标题·」返回：起名看的是粘贴的开头，不是补的那句。
	assert.match(titled.title, /核对下面的合同条款/);

	// 已有会话里同样可以；重试与编辑按补的这句走，不需要另外处理。
	await api.referenceFile(session, "报价单.txt");
	const second = await api.submit(session, "");
	await finish(second.requestId);
	assert.equal(second.input, "请看附件内容。");
	assert.match(prompts.at(-1), /单价 100 元/);
	assert.deepEqual((await api.state()).sessions.find(({ id }) => id === session).attachments ?? [], []);
});
