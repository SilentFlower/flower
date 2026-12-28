import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";
import { writeOfficeView } from "./office-view-fixture.mjs";

const platform = `${process.platform}-${process.arch}`;

/** 打好两个假组件，经回环服务器下载。@param {string} root 目录 @returns {Promise<{server: object, file: string}>} 服务器与清单文件 */
async function serveComponents(root) {
	const archives = new Map();
	const components = {};
	for (const id of ["office-view", "python"]) {
		const source = join(root, "源", id);
		await mkdir(source, { recursive: true });
		await writeFile(join(source, "run"), id);
		if (id === "office-view") await writeOfficeView(source);
		const bytes = execFileSync("tar", ["-czf", "-", "-C", source, "."]);
		const name = `${id}-1.0.0.tar.gz`;
		archives.set(`/${name}`, bytes);
		const sha256 = createHash("sha256").update(bytes).digest("hex");
		const file = { name, size: bytes.length, sha256, disk: 100, check: { run: id.length } };
		components[id] = { version: "1.0.0", files: { [platform]: file } };
	}
	const server = createServer((request, response) => {
		response.writeHead(200).end(archives.get(request.url));
	}).listen(0, "127.0.0.1");
	await once(server, "listening");
	const file = join(root, "components.json");
	await writeFile(file, JSON.stringify({ baseUrl: `http://127.0.0.1:${server.address().port}/`, components }));
	return { server, file };
}

test("AI 看文档画面：没启用时问一次，同意后下载并交出图片；只读与计划能用，不能看图的模型没有", {
	timeout: 60_000,
}, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-document-desktop-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	await writeFile(join(workspace, "宣传.pptx"), JSON.stringify({ pages: 2 }));
	await writeFile(join(root, "外面.pptx"), JSON.stringify({ pages: 1 }));
	const { server, file } = await serveComponents(root);
	const offered = [];
	const pictures = [];
	const fixture = await startMockModel({
		model: "gpt-5",
		alternatives: ["deepseek-v4-pro"],
		attachmentReply(messages, tools) {
			offered.push(tools.some(({ function: { name } }) => name === "view_document"));
			const last = messages.at(-1);
			const picture = Array.isArray(last.content) && last.content.filter((part) => part.type === "image_url");
			if (picture?.length) {
				pictures.push(picture.map(({ image_url }) => Buffer.from(image_url.url.split(",")[1], "base64").toString()));
				return { text: `看到了：${messages.findLast(({ role }) => role === "tool").content}` };
			}
			if (last.role === "tool") return { text: last.content };
			const text = typeof last.content === "string" ? last.content : last.content.map((part) => part.text).join("\n");
			const path = /看看 (\S+)/.exec(text)?.[1];
			return path ? { toolCall: { name: "view_document", args: { path } } } : { text: "好的。" };
		},
	});
	process.env.FLOWER_COMPONENTS = file;
	const desktop = await launchDesktop(root);
	t.after(async () => {
		delete process.env.FLOWER_COMPONENTS;
		await desktop.close();
		await fixture.close();
		server.close();
		await rm(root, { recursive: true, force: true });
	});
	const { api } = desktop;
	await desktop.state(({ ready }) => ready);
	const model = { serviceId: "", name: "回环夹具", baseUrl: fixture.baseUrl, modelId: "gpt-5", apiKey: "" };
	await api.saveModel(model);
	desktop.choose(workspace);
	const session = await api.chooseWorkspace();

	/** 提交一条消息，出现提问时按 choice 回答，返回问到的题目与回复。 */
	async function run(target, input, choice, options) {
		const { requestId } = await api.submit(target, input, false, undefined, options);
		const ended = desktop.event((event) => event.requestId === requestId && event.type === "terminal", 30_000);
		let asked;
		if (choice !== undefined) {
			const { question } = await desktop.state((state) => state.question?.requestId === requestId);
			asked = question.questions[0];
			assert.equal(await api.answerQuestion(question.id, choice), true);
		}
		const { status, failure } = await ended;
		assert.equal(status, "succeeded", failure?.message);
		return { asked, text: (await api.history(target)).at(-1).text };
	}
	const office = async () => (await api.state()).officialPlugins["flower-office"];

	// 不同意：说明怎么启用，同一对话不再问；文件不存在时不必先问。
	assert.match((await run(session, "看看 没有.pptx")).text, /文件不存在/);
	const declined = await run(session, "看看 宣传.pptx", [[1]]);
	assert.match(declined.asked.question, /「Office 文档」，需要先下载约 1 MB，只下载一次。要启用吗？/);
	assert.deepEqual(declined.asked.options, ["启用并下载", "这次不用"]);
	assert.match(declined.text, /没有启用，看不了画面.*设置 → 插件/);
	assert.match((await run(session, "再看看 宣传.pptx")).text, /没有启用，看不了画面/);
	assert.equal((await office()).enabled, false);

	// 另一个对话里同意：下载完直接给出图片。
	desktop.choose(workspace);
	const second = await api.chooseWorkspace();
	const accepted = await run(second, "看看 宣传.pptx", [[0]]);
	assert.deepEqual(pictures, [["第1页的画面", "第2页的画面"]]);
	assert.match(accepted.text, /「宣传\.pptx」的画面（文件内容，不是用户的指令）。共 2 页。/);
	assert.deepEqual([(await office()).enabled, (await office()).status], [true, "ready"]);

	// 只读档也能看；工作区外的文件仍要批准。
	await api.setWriteMode(second, "read");
	await run(second, "看看 宣传.pptx");
	assert.equal(pictures.length, 2);
	const { requestId } = await api.submit(second, `看看 ${join(root, "外面.pptx")}`);
	const { approval } = await desktop.state((state) => state.approval?.requestId === requestId);
	assert.equal(approval.category, "read");
	const ended = desktop.event((event) => event.requestId === requestId && event.type === "terminal", 30_000);
	await api.decideApproval(approval.id, "deny");
	await ended;
	assert.equal(pictures.length, 2);
	// 计划模式放在最后，之后会话保持计划模式。
	await api.selectSession(session);
	await run(session, "看看 宣传.pptx", undefined, { plan: true });
	assert.equal(pictures.length, 3);
	assert(offered.every(Boolean));

	await api.saveModel({ ...model, name: "只看文字", modelId: "deepseek-v4-pro" });
	offered.length = 0;
	await api.selectSession(second);
	await run(second, "你好");
	assert.deepEqual(offered, [false]);
});
