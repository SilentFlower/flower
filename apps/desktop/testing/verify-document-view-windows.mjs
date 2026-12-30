/**
 * Windows 实测看文档画面：<EXE> <新的证据目录> <Playwright 目录> <组件目录> <演示文稿>。
 * EXE 要是带 resources\flower-dev-package 标记的包；组件目录是 build-components.mjs 的输出。不访问外网：组件经本机服务下载，模型为回环模型。
 * 资料目录带系统代码页以外的字。交给模型的图片存进证据目录，另核对取消时引擎进程会结束。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";
import { clickSend } from "./workspace-chip.mjs";

const [binary, output, tooling, built, deck] = process.argv.slice(2);
assert(process.platform === "win32" && deck, "需要 Windows 应用、独立证据目录、Playwright、组件目录与演示文稿。");
const evidence = resolve(output);
const profile = join(evidence, "资料 𠮷野家");
const workspace = join(evidence, "工作区 𠮷");
const store = join(profile, "local-workbench");
await mkdir(evidence);
await mkdir(workspace);
await mkdir(store, { recursive: true });
await copyFile(deck, join(workspace, "宣传 𠮷.pptx"));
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
let pictures = [];
const fixture = await startMockModel({
	model: "gpt-5",
	attachmentReply(messages) {
		const last = messages.at(-1);
		const images = Array.isArray(last.content) ? last.content.filter((part) => part.type === "image_url") : [];
		if (images.length) {
			pictures = images.map(({ image_url }) => Buffer.from(image_url.url.split(",")[1], "base64"));
			return { text: `结果：${textOf(messages.findLast(({ role }) => role === "tool"))}` };
		}
		if (last.role === "tool") return { text: `结果：${textOf(last)}` };
		const input = textOf(messages.findLast(({ role }) => role === "user")).trim();
		return input.startsWith("看 ")
			? { toolCall: { name: "view_document", args: JSON.parse(input.slice(2)) } }
			: { text: "好的" };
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
const shot = (name) => page.screenshot({ path: join(evidence, `${name}.png`) });
const engines = () =>
	execFileSync("tasklist", ["/FI", "IMAGENAME eq dsoffice.exe", "/NH", "/FO", "CSV"], { encoding: "utf8" })
		.split("\n")
		.filter((line) => line.startsWith('"dsoffice.exe"')).length;
const leftovers = async () => (await readdir(tmpdir())).filter((name) => name.startsWith("flower-view-"));

try {
	const before = { engines: engines(), leftovers: await leftovers() };
	application = await electron.launch({
		executablePath: resolve(binary),
		args: [`--user-data-dir=${profile}`],
		env: { ...process.env, FLOWER_COMPONENTS: catalog },
	});
	page = await application.firstWindow();
	page.setDefaultTimeout(10_000);
	page.on("pageerror", (error) => console.error("页面报错", error));
	await application.evaluate(
		({ app, BrowserWindow, dialog }, expected) => {
			if (app.getPath("userData").toLowerCase() !== expected.profile.toLowerCase()) throw new Error("验收资料路径不符");
			BrowserWindow.getAllWindows()[0].setContentSize(1180, 790);
			dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [expected.workspace] });
			// 有任务时关窗会问一句，选「仍然关闭」。
			dialog.showMessageBox = async () => ({ response: 0 });
		},
		{ profile, workspace },
	);
	await until(async () => (await state()).ready, "工作台就绪");
	const send = async (text) => {
		await page.locator("#prompt").fill(text);
		await clickSend(page);
	};
	const lastTurn = () =>
		page.evaluate(async () => {
			const { selected } = await window.flower.state();
			return selected ? (await window.flower.history(selected)).at(-1) : undefined;
		});
	const finished = (text) =>
		until(async () => {
			const turn = await lastTurn();
			return turn && ["succeeded", "failed", "cancelled"].includes(turn.status) && turn.text?.includes(text) && turn;
		}, text);

	const deckName = "宣传 𠮷.pptx";
	await send(`看 ${JSON.stringify({ path: deckName })}`);
	await until(async () => (await state()).question, "出现提问");
	await delay(300);
	await shot("1-询问启用");
	const { question } = await state();
	console.log(question.questions[0].question);
	const started = Date.now();
	await page.evaluate((id) => window.flower.answerQuestion(id, [{ selected: [0] }]), question.id);
	await delay(1200);
	await shot("2-下载安装中");
	const first = await finished("第 3 页");
	console.log(`同意后到看见画面 ${Date.now() - started} 毫秒`);
	console.log(first.text);
	assert.equal(pictures.length, 3);
	for (const [index, bytes] of pictures.entries()) await writeFile(join(evidence, `第${index + 1}页.jpg`), bytes);
	console.log(
		"图片字节",
		pictures.map(({ length }) => length),
	);
	await shot("3-看到画面");
	const again = Date.now();
	await send(`看 ${JSON.stringify({ path: deckName, pages: "2" })}`);
	await finished("第 2 页");
	console.log(`再看一页 ${Date.now() - again} 毫秒`);
	assert.equal(pictures.length, 1);

	// 引擎用的运行库应是组件自带的那份；看到引擎进程后取消，进程与临时目录都不留下。
	await send(`看 ${JSON.stringify({ path: deckName, pages: "1-6" })}`);
	await until(() => engines() > before.engines, "引擎启动", 10_000);
	const modules = execFileSync(
		"powershell.exe",
		[
			"-NoProfile",
			"-Command",
			"(Get-Process dsoffice -ErrorAction SilentlyContinue).Modules | Where-Object ModuleName -match '^(msvcp|vcruntime)' | ForEach-Object FileName",
		],
		{ encoding: "utf8" },
	);
	for (const name of ["msvcp140.dll", "vcruntime140.dll"])
		assert.match(
			modules.toLowerCase(),
			new RegExp(`components\\\\office-view-.+\\\\bin\\\\${name}`),
			`${name} 应来自组件目录`,
		);
	await page.locator('#send[data-state="stop"]').click();
	await until(() => engines() <= before.engines, "引擎结束", 10_000);
	await until(async () => (await leftovers()).length <= before.leftovers.length, "临时目录清掉", 10_000);

	// 正在看的时候退出：等文件副本删掉才退出。退出后立即看，不等。
	await send(`看 ${JSON.stringify({ path: deckName, pages: "1-6" })}`);
	await until(() => engines() > before.engines, "引擎启动", 10_000);
	await application.close();
	assert.deepEqual(await leftovers(), before.leftovers, "退出后不留文件副本");
	assert.equal(engines(), before.engines, "退出后不留引擎");
	console.log("看文档画面：询问、下载、出图、再次查看，取消与退出后不留进程和临时目录，全部通过。");
} catch (error) {
	await shot("失败现场").catch(() => {});
	console.error(error);
	process.exitCode = 1;
} finally {
	clearTimeout(watchdog);
	await application?.close().catch(() => {});
	await fixture.close();
	server.closeAllConnections();
	server.close();
}
