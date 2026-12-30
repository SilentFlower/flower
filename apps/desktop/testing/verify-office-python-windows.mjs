/**
 * Windows 实测制作 PPT：<EXE> <新的证据目录> <Playwright 目录> <组件目录> [WSL 里的新目录，如 \\wsl.localhost\Ubuntu\tmp\新目录]。
 * EXE 要是带 resources\flower-dev-package 标记的包；组件目录是 build-components.mjs 的输出。不访问外网。
 * 要和 office-pptx-skill.py、SKILL.md 放在同一个目录（后者从 workbench/official-skills/flower-office/office-pptx 复制）。
 * 回环模型照技能里的示例脚本走完整个过程：读技能 → 备好 Python → 写脚本 → 审批后运行 → 看成品。给出 WSL 目录时在那里再走一遍。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { basename, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";

const [binary, output, tooling, built, linux] = process.argv.slice(2);
assert(process.platform === "win32" && built, "需要 Windows 应用、独立证据目录、Playwright 与组件目录。");
const evidence = resolve(output);
const profile = join(evidence, "资料 𠮷野家");
const local = join(evidence, "工作区 𠮷");
const store = join(profile, "local-workbench");
await mkdir(evidence);
await mkdir(local);
await mkdir(store, { recursive: true });
if (linux) await mkdir(linux);
const { _electron: electron } = createRequire(join(resolve(tooling), "package.json"))("playwright");

const server = createServer((request, response) =>
	createReadStream(join(built, basename(request.url)))
		.on("error", () => response.writeHead(404).end())
		.pipe(response),
).listen(0, "127.0.0.1");
await once(server, "listening");
const catalog = join(evidence, "components.json");
const components = JSON.parse(await readFile(join(built, "components.json"), "utf8"));
await writeFile(catalog, JSON.stringify({ baseUrl: `http://127.0.0.1:${server.address().port}/`, components }));

const textOf = (message) =>
	typeof message?.content === "string"
		? message.content
		: (message?.content ?? []).map((part) => part.text ?? "").join("");
let picture;
let steps = [];
const fixture = await startMockModel({
	model: "gpt-5",
	attachmentReply(messages) {
		const last = messages.at(-1);
		const image = Array.isArray(last.content) && last.content.find((part) => part.type === "image_url");
		if (image) {
			picture = Buffer.from(image.image_url.url.split(",")[1], "base64");
			return { text: "做好了：成品.pptx" };
		}
		const call = (name, args) => ({ toolCall: { name, args } });
		if (last.role !== "tool") {
			steps = [];
			return textOf(last).includes("做一份 PPT") ? call("skill", { skill: "office-pptx" }) : { text: "好的" };
		}
		const result = textOf(last);
		steps.push(result);
		if (steps.length === 1) return call("prepare_python", {});
		const command = /^(.+ -I -X utf8) 脚本\.py$/m.exec(steps[1])?.[1];
		if (!command) return { text: `没有备好：${result}` };
		if (steps.length === 2) {
			// 技能里最后一段 Python 是完整的示例。
			const script = [...steps[0].matchAll(/```python\n([\s\S]*?)```/g)].at(-1)[1];
			return call("write_file", { path: "make_deck.py", content: `${script}\nprint("已保存 𠮷")\n` });
		}
		if (steps.length === 3) return call("run_command", { command: `${command} make_deck.py` });
		if (steps.length === 4) return call("view_document", { path: "成品.pptx" });
		return { text: `没看成：${result}` };
	},
});
await writeFile(join(store, "model.json"), JSON.stringify({ baseUrl: fixture.baseUrl, modelId: fixture.modelId }));

let application;
let page;
const watchdog = globalThis.setTimeout(() => {
	console.error("超时，强制结束");
	application?.process().kill();
	process.exit(2);
}, 110_000);
const state = () => page.evaluate(() => window.flower.state());
async function until(check, label, ms = 40_000) {
	const deadline = Date.now() + ms;
	for (;;) {
		const value = await check();
		if (value) return value;
		if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
		await delay(100);
	}
}

/** 在一个工作区里走一遍制作。@param {string} workspace 工作区 @param {string} name 证据名 @returns {Promise<void>} 通过 */
async function make(workspace, name) {
	await application.evaluate(({ dialog }, path) => {
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
	}, workspace);
	const session = await page.evaluate(() => window.flower.chooseWorkspace());
	const started = Date.now();
	picture = undefined;
	const { requestId } = await page.evaluate((id) => window.flower.submit(id, "做一份 PPT"), session);
	const approvals = [];
	const turn = await until(
		async () => {
			const { question, approval } = await state();
			if (question?.requestId === requestId)
				await page.evaluate((id) => window.flower.answerQuestion(id, [{ selected: [0] }]), question.id);
			if (approval?.requestId === requestId) {
				approvals.push(approval.category);
				if (approval.category === "command") await page.screenshot({ path: join(evidence, `${name}-审批.png`) });
				await page.evaluate((id) => window.flower.decideApproval(id, "once"), approval.id);
			}
			const found = (await page.evaluate((id) => window.flower.history(id), session)).find(
				(item) => item.requestId === requestId,
			);
			return ["succeeded", "failed", "cancelled"].includes(found?.status) && found;
		},
		"做完",
		60_000,
	);
	console.log(`${name}：${Date.now() - started} 毫秒，审批 ${approvals.join("、")}`);
	console.log(steps[1]);
	console.log(steps[3]);
	assert.equal(turn.status, "succeeded");
	assert.match(turn.text, /做好了/);
	assert(approvals.includes("command"), "运行脚本要审批");
	assert.match(steps[3], /已保存 𠮷/);
	assert((await stat(join(workspace, "成品.pptx"))).size > 10_000);
	await writeFile(join(evidence, `${name}.jpg`), picture);
	await page.screenshot({ path: join(evidence, `${name}-完成.png`) });
}

try {
	application = await electron.launch({
		executablePath: resolve(binary),
		args: [`--user-data-dir=${profile}`],
		env: { ...process.env, FLOWER_COMPONENTS: catalog },
	});
	page = await application.firstWindow();
	page.on("pageerror", (error) => console.error("页面报错", error));
	await application.evaluate(({ app, BrowserWindow, dialog }, expected) => {
		if (app.getPath("userData").toLowerCase() !== expected.toLowerCase()) throw new Error("验收资料路径不符");
		BrowserWindow.getAllWindows()[0].setContentSize(1180, 790);
		dialog.showMessageBox = async () => ({ response: 0 });
	}, profile);
	await until(async () => (await state()).ready, "工作台就绪");
	await make(local, "本机工作区");
	if (linux) await make(linux, "WSL工作区");
	// 技能列在「Office 文档」名下；打包在 asar 里也能复制成自己的，停用插件后撤下。
	const skill = async () =>
		(await page.evaluate(async () => window.flower.listSkills((await window.flower.state()).selected))).skills.filter(
			({ id }) => id === "office-pptx",
		);
	const [official] = await skill();
	assert.equal(official.plugin.name, "Office 文档");
	await page.getByRole("button", { name: "技能与扩展" }).first().click();
	await delay(800);
	await page.screenshot({ path: join(evidence, "技能页.png") });
	await page.evaluate(
		async (ref) => window.flower.copySkillToPersonal((await window.flower.state()).selected, ref),
		official.ref,
	);
	assert.deepEqual((await skill()).map(({ place }) => place).sort(), ["personal", "plugin"]);
	await page.evaluate(() => window.flower.setOfficialPlugin("flower-office", false));
	assert.deepEqual(
		(await skill()).map(({ place }) => place),
		["personal"],
	);
	// 技能里的每段示例代码都用组件里的 Python 实跑一遍。
	const checked = join(evidence, "技能检查");
	await mkdir(checked);
	const python = join(profile, "components", `python-${components.python.version}`, "python", "python.exe");
	const beside = (name) => join(import.meta.dirname, name);
	const args = ["-I", "-X", "utf8", beside("office-pptx-skill.py"), beside("SKILL.md"), checked];
	console.log(execFileSync(python, args, { encoding: "utf8" }).trim());
	console.log("制作 PPT：读技能、备好 Python、审批后运行、看成品，全部通过。");
} catch (error) {
	await page?.screenshot({ path: join(evidence, "失败现场.png") }).catch(() => {});
	console.error(error);
	process.exitCode = 1;
} finally {
	clearTimeout(watchdog);
	await application?.close().catch(() => {});
	await fixture.close();
	server.closeAllConnections();
	server.close();
}
