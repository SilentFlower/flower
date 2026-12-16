import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { startMockModel } from "./mock-model.mjs";

// 只读命令与群内共享审批的 Windows 实机验收：本机工作区（PowerShell）的查看命令与 git status 不出审批卡；
// 删除命令出卡；写 .git 内的文件出卡并标「Git 内部文件」；群里「本群内」批准后另一位伙伴同一命令不再询问；
// 可选的 WSL 工作区里带 cd 与 sed 按行打印的复合查看命令不出卡。
const [productArg, evidenceArg, toolingArg, gitArg, wslArg] = process.argv.slice(2);
assert(
	process.platform === "win32" && toolingArg,
	"用法：verify-readonly-commands-windows.mjs <正式 EXE> <新证据目录> <Playwright> [Git EXE] [WSL 工作区]",
);
const evidence = resolve(evidenceArg);
const profile = join(evidence, "local-profile");
const workspace = join(evidence, "命令工作区");
const { _electron: electron } = createRequire(join(resolve(toolingArg), "package.json"))("playwright");
await mkdir(workspace, { recursive: true });
await writeFile(join(workspace, "a.txt"), "第一行\r\n第二行\r\n");
execFileSync(gitArg ? resolve(gitArg) : "git", ["-C", workspace, "init", "-q"], { windowsHide: true });

const text = (message) =>
	typeof message?.content === "string"
		? message.content
		: (message?.content ?? []).map((part) => part.text ?? "").join("");
// 普通会话按 main 脚本回复，伙伴按名字取脚本；拿到工具结果后把结果原样说出来。
const scripts = new Map();
const script = (name, ...replies) => scripts.set(name, [...(scripts.get(name) ?? []), ...replies]);
const model = await startMockModel({
	attachmentReply(messages) {
		const system = text(messages.find(({ role }) => role === "system" || role === "developer"));
		const last = messages.at(-1);
		if (last.role === "tool") return { text: `结果：${text(last)}` };
		const name = system.match(/你是用户的伙伴「(.+?)」/)?.[1] ?? "main";
		return scripts.get(name)?.shift() ?? { text: "NO_REPLY" };
	},
});
const run = (command) => ({ toolCall: { name: "run_command", args: { command } } });

const results = [];
let app;
let page;
const step = (name) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${name}`);
const watchdog = globalThis.setTimeout(() => {
	console.error("验收超时，结束应用进程");
	app?.process().kill();
	process.exit(2);
}, 600_000);
async function until(test, message = "等待 Windows 状态超时", attempts = 300) {
	for (let i = 0; i < attempts; i++) {
		const value = await test();
		if (value) return value;
		await setTimeout(100);
	}
	assert.fail(message);
}
const limit = (promise, label) =>
	Promise.race([
		promise,
		new Promise((_, reject) => globalThis.setTimeout(() => reject(new Error(`${label} 超时`)), 30_000)),
	]);
const by = (id) => page.locator(`#${id}`);
const evaluate = (fn, arg) => limit(page.evaluate(fn, arg), "页面调用");
const state = () => evaluate(() => window.flower.state());
const shot = (name) => page.screenshot({ path: join(evidence, `${name}.png`) });

/** 在会话里发一条：等它结束；中途出审批卡时交给 decide。返回最后一轮的回复正文。 */
async function ask(session, input, first, decide) {
	const record = await evaluate(({ session, input, first }) => window.flower.submit(session, input, first), {
		session,
		input,
		first,
	});
	if (decide) {
		await by("write-approval").waitFor();
		await decide();
	}
	const row = await until(async () => {
		const rows = await evaluate((id) => window.flower.history(id), session);
		const found = rows.find(({ requestId }) => requestId === record.requestId);
		return found && !["queued", "running", "cancelling"].includes(found.status) && found;
	}, `等待「${input}」结束`);
	return row;
}

async function boot() {
	app = await electron.launch({
		executablePath: resolve(productArg),
		chromiumSandbox: true,
		timeout: 30000,
		args: [`--user-data-dir=${profile}`, "--force-device-scale-factor=1"],
	});
	page = await app.firstWindow();
	page.setDefaultTimeout(20_000);
	await app.evaluate(
		({ BrowserWindow, dialog }, { folder }) => {
			BrowserWindow.getAllWindows()[0].setContentSize(1282, 801);
			globalThis.pickFolder = folder;
			dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [globalThis.pickFolder] });
			dialog.showMessageBox = async () => ({ response: 0 });
		},
		{ folder: workspace },
	);
	await page.waitForFunction(() => window.flower && document.querySelector("#prompt"));
}
const pickFolder = (folder) => app.evaluate((_, value) => (globalThis.pickFolder = value), folder);

try {
	step("准备：启动候选包，配置模型，在本机工作区开一个自动编辑的会话");
	await boot();
	await evaluate(
		(baseUrl) => window.flower.saveModel({ serviceId: "", name: "主服务", baseUrl, modelId: "local-test", apiKey: "" }),
		model.baseUrl,
	);
	const session = await evaluate(() => window.flower.chooseWorkspace());
	await evaluate((id) => window.flower.selectSession(id), session);
	assert.equal((await state()).writeMode, "auto");

	step("一、PowerShell 的查看命令与 git status 不出审批卡");
	script("main", run("Get-ChildItem | Measure-Object; Get-Content a.txt | Select-Object -First 1; git status --short"));
	let row = await ask(session, "看一下文件", true);
	assert.equal(row.status, "succeeded");
	assert.match(row.text, /Count\s*:\s*1/);
	assert.match(row.text, /第一行/);
	assert.equal((await state()).approval, undefined);
	results.push(
		"自动编辑下，本机工作区运行 `Get-ChildItem | Measure-Object; Get-Content a.txt | Select-Object -First 1; git status --short` 不出审批卡，结果直接返回",
	);

	step("二、删除命令照旧出审批卡，拒绝后文件还在");
	script("main", run("Remove-Item a.txt"));
	row = await ask(session, "删掉 a.txt", false, async () => {
		assert.match(await by("write-approval-title").textContent(), /运行命令/);
		assert.match(await by("write-details").textContent(), /Remove-Item a\.txt/);
		await by("write-deny").click();
	});
	await access(join(workspace, "a.txt"));
	results.push("`Remove-Item a.txt` 照旧出审批卡，拒绝后 a.txt 还在");

	step("三、写 .git 里的文件出审批卡，标「Git 内部文件」");
	script("main", { toolCall: { name: "write_file", args: { path: ".git/description", content: "演示" } } });
	row = await ask(session, "改一下仓库描述", false, async () => {
		assert.match(await by("write-approval-mode").textContent(), /改 Git 内部文件（\.git 目录）需要你确认/);
		assert.equal(await page.locator("#write-details .approval-outside").textContent(), "Git 内部文件");
		await shot("01-git内部文件审批");
		await by("write-allow").click();
	});
	assert.equal(await readFile(join(workspace, ".git", "description"), "utf8"), "演示");
	script("main", { toolCall: { name: "write_file", args: { path: "b.txt", content: "x" } } });
	row = await ask(session, "写 b.txt");
	assert.equal(await readFile(join(workspace, "b.txt"), "utf8"), "x");
	results.push(
		"自动编辑下写 .git/description 出审批卡，副标题写明「改 Git 内部文件」、位置标「Git 内部文件」；写 b.txt 照旧直接放行",
	);

	step("四、群里「本群内」批准后，另一位伙伴同一命令不再询问");
	const members = [];
	for (const [name, preset] of [
		["甲", "a01"],
		["乙", "a02"],
	])
		members.push(
			(
				await evaluate((input) => window.flower.savePartner(input), {
					name,
					intro: "",
					persona: "",
					writeMode: "auto",
					model: null,
					avatar: { preset },
				})
			).id,
		);
	await evaluate(async (ids) => {
		const workspaceId = await window.flower.pickGroupWorkspace();
		const saved = await window.flower.saveGroup({ name: "命令群", members: ids, workspaceId });
		await window.flower.selectGroup(saved.id);
		return saved.id;
	}, members);
	await by("group-chat").waitFor();
	const rounds = () => page.locator("#group-timeline .group-round").count();
	const touch = "New-Item -ItemType File -Force c.txt";
	script("甲", run(touch));
	await by("group-prompt").fill("@甲 建个文件");
	await by("group-send").click();
	await by("write-approval").waitFor();
	const sessionOption = page.locator('#approval-scope input[value="session"]').locator("xpath=..");
	assert.equal(await sessionOption.locator("b").textContent(), "本群内");
	assert.equal(await sessionOption.locator("small").textContent(), "这个群的伙伴都不再询问");
	await sessionOption.click();
	assert.equal(await by("write-allow").textContent(), "本群允许");
	assert.match(await by("write-approval-rule-text").textContent(), /本群内.*清空群聊记录后失效/);
	await shot("02-本群内");
	await by("write-allow").click();
	await until(async () => (await rounds()) >= 1, "等待甲说完");
	await access(join(workspace, "c.txt"));
	script("乙", run(touch));
	await by("group-prompt").fill("@乙 也建一个");
	await by("group-send").click();
	await until(async () => (await rounds()) >= 2, "等待乙说完");
	assert.equal((await state()).approval, undefined);
	assert.equal(await by("write-approval").isVisible(), false);
	await shot("03-乙不再询问");
	results.push(
		"群里甲运行 `New-Item` 时审批卡的「本会话内」改为「本群内 · 这个群的伙伴都不再询问」，主按钮「本群允许」；批准后乙运行同一命令不再出审批卡",
	);

	if (wslArg) {
		step("五、WSL 工作区：带 cd 与 sed 按行打印的复合查看命令不出审批卡");
		await mkdir(wslArg, { recursive: true });
		await writeFile(join(wslArg, "a.txt"), "第一行\n第二行\n");
		const linux = `/${wslArg.replace(/^\\\\wsl(?:\$|\.localhost)\\[^\\]+\\/i, "").replaceAll("\\", "/")}`;
		await pickFolder(wslArg);
		const wsl = await evaluate(() => window.flower.chooseWorkspace());
		await evaluate((id) => window.flower.selectSession(id), wsl);
		script("main", run(`cd ${linux} && head -1 a.txt && echo "===" && sed -n '2p' a.txt && wc -l a.txt`));
		row = await ask(wsl, "看一下 WSL 里的文件", true);
		assert.equal(row.status, "succeeded");
		assert.match(row.text, /第一行[\s\S]*===[\s\S]*第二行[\s\S]*2 a\.txt/);
		assert.equal((await state()).approval, undefined);
		results.push(
			`WSL 工作区里 \`cd ${linux} && head -1 a.txt && echo "===" && sed -n '2p' a.txt && wc -l a.txt\` 不出审批卡，结果直接返回`,
		);
	}

	await writeFile(join(evidence, "只读命令验收.json"), `${JSON.stringify({ results }, null, "\t")}\n`);
	console.log(results.join("\n"));
	console.log("全部通过");
} catch (error) {
	console.error(error);
	await page?.screenshot({ path: join(evidence, "失败.png") }).catch(() => {});
	await writeFile(
		join(evidence, "只读命令验收.json"),
		`${JSON.stringify({ results, error: String(error) }, null, "\t")}\n`,
	).catch(() => {});
	process.exitCode = 1;
} finally {
	if (app) await limit(app.close(), "关闭应用").catch(() => app.process().kill());
	await model.close();
	globalThis.clearTimeout(watchdog);
}
