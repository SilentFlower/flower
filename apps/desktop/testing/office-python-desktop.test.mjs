import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";
import { serveComponents } from "./office-view-fixture.mjs";

const names = (tools) => tools.map(({ function: { name } }) => name);
const skillsOf = (tools) =>
	tools.find(({ function: { name } }) => name === "skill").function.parameters.properties.skill.enum;

test("AI 制作 PPT：询问并备好 Python，运行脚本仍要审批；只读档拒绝，计划消息没有这个工具", {
	timeout: 60_000,
	skip: process.platform === "win32" && "假的 python3 是 shell 脚本",
}, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-python-desktop-"));
	const workspace = join(root, "工作区");
	await mkdir(workspace);
	await writeFile(join(workspace, "make.py"), "脚本内容");
	const { server, file } = await serveComponents(root);
	const offered = [];
	const fixture = await startMockModel({
		// 只支持文字的模型。
		model: "deepseek-v4-pro",
		attachmentReply(messages, tools) {
			offered.push(tools);
			const last = messages.at(-1);
			const text = typeof last.content === "string" ? last.content : last.content.map((part) => part.text).join("\n");
			if (last.role !== "tool")
				return text.includes("做 PPT") ? { toolCall: { name: "prepare_python", args: {} } } : { text: "好的。" };
			const command = /^(.+ -I -X utf8) 脚本\.py$/m.exec(text)?.[1];
			return command ? { toolCall: { name: "run_command", args: { command: `${command} make.py` } } } : { text };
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
	await api.saveModel({ serviceId: "", baseUrl: fixture.baseUrl, modelId: "deepseek-v4-pro", apiKey: "" });
	desktop.choose(workspace);
	const session = await api.chooseWorkspace();
	const submit = async (input, options) => {
		const { requestId } = await api.submit(session, input, false, undefined, options);
		const ended = desktop.event((event) => event.requestId === requestId && event.type === "terminal", 30_000);
		return { requestId, reply: () => ended.then(async () => (await api.history(session)).at(-1).text) };
	};

	// 只读档：不询问、不下载，直接拒绝。
	await api.setWriteMode(session, "read");
	assert.match(await (await submit("做 PPT")).reply(), /当前会话为只读，不能制作文档/);
	assert.equal((await api.state()).officialPlugins["flower-office"].enabled, false);

	await api.setWriteMode(session, "auto");
	const run = await submit("做 PPT");
	const { question } = await desktop.state((state) => state.question?.requestId === run.requestId);
	assert.match(question.questions[0].question, /^制作和修改文档要用官方插件「Office 文档」，需要先下载约 1 MB/);
	await api.answerQuestion(question.id, [{ selected: [0] }]);
	const { approval } = await desktop.state((state) => state.approval?.requestId === run.requestId);
	assert.equal(approval.category, "command");
	await api.decideApproval(approval.id, "once");
	const text = await run.reply();
	assert.match(text, /假的 Python：-I -X utf8 make\.py\n脚本内容/);
	assert(names(offered.at(-1)).includes("prepare_python"));
	assert(!names(offered.at(-1)).includes("view_document"), "不能看图的模型没有看画面，照样能制作");
	assert(skillsOf(offered.at(-1)).includes("office-pptx"));

	// 技能列在「Office 文档」名下；停用插件后技能与工具一起撤下，再启用又回来。
	const listed = async () => (await api.listSkills(session)).skills.find(({ id }) => id === "office-pptx");
	assert.equal((await listed()).plugin.name, "Office 文档");
	await api.setOfficialPlugin("flower-office", false);
	assert.equal(await listed(), undefined);
	await (await submit("你好")).reply();
	assert(!names(offered.at(-1)).includes("prepare_python"));
	assert(!skillsOf(offered.at(-1)).includes("office-pptx"));
	await api.setOfficialPlugin("flower-office", true);
	await (await submit("你好")).reply();
	assert(names(offered.at(-1)).includes("prepare_python"));
	assert(skillsOf(offered.at(-1)).includes("office-pptx"));

	// 计划消息放在最后，之后会话保持计划模式。
	await (await submit("你好", { plan: true })).reply();
	assert(!names(offered.at(-1)).includes("prepare_python"));
});
