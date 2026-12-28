/**
 * Windows 实测「Office 文档」的技能单独更新：<EXE> <新的证据目录> <Playwright 目录>。
 * EXE 要是带 resources\flower-dev-package 标记的包（正式包不认 FLOWER_COMPONENTS）。不访问外网：组件、技能清单与模型都由本机服务提供，签名密钥当场生成。
 * 资料目录带系统代码页以外的字；「文档」换成证据目录里的文件夹。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { signFeed } from "../scripts/skills-feed.mjs";
import { startMockModel } from "./mock-model.mjs";

const [binary, output, tooling] = process.argv.slice(2);
assert(process.platform === "win32" && tooling, "需要 Windows 应用、独立证据目录和 Playwright 路径。");
const { _electron: electron } = createRequire(join(resolve(tooling), "package.json"))("playwright");
const evidence = resolve(output);
const profile = join(evidence, "资料 𠮷野家");
const documents = join(evidence, "文档");
await mkdir(evidence);
await mkdir(documents);

const plugin = "flower-office";
const skill = "office-pptx";
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
/** 一版技能：正文与附带文件都写明版本。 */
const release = (version) => ({
	version,
	minApp: "0.1.0",
	needs: {},
	files: {
		[`${skill}/SKILL.md`]: `---\nname: ${skill}\ndescription: 制作和修改 PPT（${version}）\n---\n正文 ${version}\n`,
		[`${skill}/scripts/version.txt`]: `脚本 ${version}\n`,
	},
});
const online = { serial: 0, text: undefined };
const publish = (...versions) => {
	online.text = signFeed({ plugin, track: "stable", serial: ++online.serial, versions }, privateKey);
};

const tar = join(process.env.SystemRoot, "System32", "tar.exe");
const archives = new Map();
const components = {};
for (const id of ["office-view", "python"]) {
	const source = join(evidence, "源", id);
	await mkdir(source, { recursive: true });
	await writeFile(join(source, "run.exe"), id);
	const name = `${id}-1.0.0-win32-x64.tar.gz`;
	execFileSync(tar, ["-czf", join(evidence, name), "-C", source, "."]);
	const bytes = await readFile(join(evidence, name));
	archives.set(`/${name}`, bytes);
	const sha256 = createHash("sha256").update(bytes).digest("hex");
	const file = { name, size: bytes.length, sha256, disk: 1024, check: { "run.exe": id.length } };
	components[id] = { version: "1.0.0", files: { "win32-x64": file } };
}
const server = createServer((request, response) => {
	const body = archives.get(request.url) ?? (request.url === `/${plugin}-skills.json` ? online.text : undefined);
	response.writeHead(body ? 200 : 404).end(body ?? "");
}).listen(0, "127.0.0.1");
await once(server, "listening");
const catalog = join(evidence, "components.json");
await writeFile(
	catalog,
	JSON.stringify({
		baseUrl: `http://127.0.0.1:${server.address().port}/`,
		components,
		skillKey: publicKey.export({ type: "spki", format: "pem" }),
	}),
);

const textOf = ({ content }) =>
	typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join("");
const model = await startMockModel({
	attachmentReply(messages) {
		const last = messages.at(-1);
		const heard = textOf(last);
		if (last.role !== "tool") return { toolCall: { name: "skill", args: { skill } } };
		// 按技能给的目录运行里面的东西，证明它是命令够得着的真实文件夹。
		const folder = /技能目录：(.+)$/m.exec(heard)?.[1];
		if (folder)
			return { toolCall: { name: "run_command", args: { command: `Get-Content '${folder}\\scripts\\version.txt'` } } };
		return { text: `命令看到：${/脚本 [\d.]+/.exec(heard)?.[0] ?? heard}` };
	},
});

let app;
let page;
const state = () => page.evaluate(() => window.flower.state());
const shot = (name) => page.screenshot({ path: join(evidence, `${name}.png`) });
const card = () => page.locator(`#plugins-official [data-plugin="${plugin}"]`);
const hint = (text) => card().locator(".settings-row-hint", { hasText: text }).waitFor();
const feedback = (text) =>
	page
		.locator("#plugins-official")
		.locator("xpath=ancestor::*[contains(@class,'management-pane')]")
		.locator(".feedback", { hasText: text })
		.waitFor();
async function until(check, label) {
	const end = Date.now() + 15_000;
	do {
		const found = await check();
		if (found) return found;
		await delay(100);
	} while (Date.now() < end);
	throw new Error(`等不到：${label}`);
}
async function boot() {
	app = await electron.launch({
		executablePath: resolve(binary),
		args: [`--user-data-dir=${profile}`, "--force-device-scale-factor=1"],
		env: { ...process.env, FLOWER_COMPONENTS: catalog },
	});
	page = await app.firstWindow();
	page.setDefaultTimeout(12_000);
	page.on("pageerror", (error) => console.error("页面报错", error));
	await app.evaluate(({ app, BrowserWindow }, folder) => {
		app.setPath("documents", folder);
		BrowserWindow.getAllWindows()[0].setContentSize(1180, 790);
	}, documents);
	await until(async () => (await state()).ready, "工作台就绪");
	await page.locator("#new-session:not(:disabled)").waitFor();
}
async function settings(tab) {
	if (await page.locator("#theme-open").isVisible()) await page.locator("#theme-open").click();
	await page.locator(`#sidebar-settings [data-setting="${tab}"]`).click();
	await page.waitForFunction((name) => document.getElementById("workbench").dataset.management === name, tab);
}
/** 检查一次技能更新，等到提示出现这句话。 */
async function check(text) {
	await card().getByRole("button", { name: "检查技能更新" }).click();
	await feedback(text);
}
/** 在一条对话里发一句并等它结束。@returns {Promise<string>} 回复 */
const ask = (id, text) =>
	page.evaluate(
		async ([session, input]) => {
			const { requestId } = await window.flower.submit(session, input);
			for (let tries = 0; tries < 200; tries++) {
				const row = (await window.flower.history(session)).find((entry) => entry.requestId === requestId);
				if (row && ["succeeded", "failed", "cancelled"].includes(row.status)) return `${row.status} ${row.text}`;
				await new Promise((done) => setTimeout(done, 100));
			}
			return "等不到结束";
		},
		[id, text],
	);
/** 新开一条对话，用完全访问，读技能时不用逐条同意命令。@returns {Promise<string>} 会话 */
const open = async () => {
	const id = await page.evaluate(async () => {
		const { selected } = await window.flower.state();
		return window.flower.newSession(selected);
	});
	await page.evaluate((session) => window.flower.setWriteMode(session, "full"), id);
	return id;
};
const watchdog = globalThis.setTimeout(() => {
	console.error("验收超时");
	app?.process().kill();
	process.exit(2);
}, 150_000);

try {
	await boot();
	await page.evaluate((input) => window.flower.saveModel(input), {
		serviceId: "",
		name: "回环",
		baseUrl: model.baseUrl,
		modelId: model.modelId,
		apiKey: "",
	});
	await settings("plugins");
	assert.equal(await card().getByRole("button", { name: "检查技能更新" }).isVisible(), false, "没启用时不给按钮");
	await card().locator(".switch").click();
	await hint(/^已启用 · 转图片 1\.0\.0 · Python 1\.0\.0 · 技能 \d+\.\d+\.\d+$/);
	const { version: bundled } = (await state()).officialPlugins[plugin].skills;
	await check("技能已是最新");
	console.log(`一、自带 ${bundled}，线上还没发布过：已是最新`);

	publish(release("8.1.0"));
	await check("技能已换成 8.1.0，之后的新对话会用它");
	await hint("技能 8.1.0");
	await shot("1-已换新版");
	const first = await open();
	assert.equal(await ask(first, "看技能"), "succeeded 命令看到：脚本 8.1.0");
	const folder = join(profile, "components", "skills");
	assert.ok((await readdir(folder)).includes("flower-office-8.1.0"));
	console.log("二、换新版，技能目录里的文件命令读得到（资料目录带生僻字）");

	publish(release("8.2.0"), release("8.1.0"));
	await settings("plugins");
	await check("技能已换成 8.2.0");
	const second = await open();
	assert.equal(await ask(second, "看技能"), "succeeded 命令看到：脚本 8.2.0");
	await page.evaluate((id) => window.flower.selectSession(id), first);
	assert.equal(await ask(first, "再看"), "succeeded 命令看到：脚本 8.1.0");
	await app.close();
	await boot();
	await page.evaluate((id) => window.flower.selectSession(id), first);
	assert.equal(await ask(first, "重启后再看"), "succeeded 命令看到：脚本 8.1.0");
	console.log("三、已有对话不换版，重启后也一样；新对话用新的");

	const good = online.text;
	online.text = good.replace("8.2.0", "9.9.9");
	await settings("plugins");
	await check("技能清单损坏或签名不对");
	await hint("技能 8.2.0");
	await shot("2-签名不对");
	online.text = good;
	publish({ version: "8.2.0", revoked: true }, release("8.1.0"));
	await check("技能已换成 8.1.0");
	await shot("3-作废后退回");
	await page.evaluate((id) => window.flower.selectSession(id), second);
	assert.equal(await ask(second, "作废后再看"), "succeeded 命令看到：脚本 8.1.0");
	const { text } = await page.evaluate(() => window.flower.diagnostics());
	assert.match(text, /官方插件 flower-office：已启用，已装好，.*，技能 8\.1\.0$/m);
	console.log("四、签名不对不采用，作废后退回上一版，诊断信息写明版本");

	await page.locator("#settings-close-dialog").click();
	await page.locator("#sidebar-extensions").click();
	await page.waitForFunction(() => document.getElementById("workbench").dataset.management === "extensions");
	await page
		.getByRole("button", { name: new RegExp(skill) })
		.first()
		.click();
	await shot("4-技能详情");
	await page.getByRole("button", { name: `更多操作：${skill}` }).click();
	await page.getByRole("menuitem", { name: "复制为个人技能" }).click();
	await page.getByText(`已复制为个人技能「${skill}」`).waitFor();
	await shot("5-已复制为个人技能");
	// 直接对话里同样能从详情选用。
	await page.locator("#extension-crumbs").getByRole("button", { name: "技能与扩展", exact: true }).click();
	await page.locator(`[data-package-place="personal"][aria-label="${skill}"]`).click();
	await page.getByRole("button", { name: "用于本次对话" }).click();
	await page.locator("#prompt").waitFor();
	await shot("6-用于本次对话");
	const third = await open();
	publish({ version: "8.2.0", revoked: true }, release("8.3.0"), release("8.1.0"));
	assert.equal((await page.evaluate(() => window.flower.checkOfficialSkills())).version, "8.3.0");
	assert.equal(await ask(third, "看技能"), "succeeded 命令看到：脚本 8.1.0");
	console.log("五、直接对话里能复制为个人技能，附带文件一起，之后不随更新变");
	console.log("技能单独更新：全部通过。");
} catch (error) {
	await shot("失败现场").catch(() => {});
	console.error(error);
	process.exitCode = 1;
} finally {
	clearTimeout(watchdog);
	await app?.close().catch(() => {});
	await model.close();
	server.closeAllConnections();
	server.close();
}
