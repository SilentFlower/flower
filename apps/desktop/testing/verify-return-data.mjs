/**
 * 核对「装回稳定版」不丢东西：这一版写的资料，稳定版要能打开并接着用，再回到这一版也正常。发测试版前跑一次。
 * 用法：node testing/verify-return-data.mjs <当前稳定版的标签，如 flower-desktop-v0.1.32>
 * 两版都用各自源码的真实主进程与工作进程、本机回环模型和虚构对话，不碰真实资料。依赖共用本仓库的 node_modules。
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = fileURLToPath(new URL("../", import.meta.url));
const repository = fileURLToPath(new URL("../../../", import.meta.url));
const pasted = Array.from({ length: 900 }, (_, index) => `第 ${index + 1} 行虚构内容`).join("\n");
const textOf = ({ content } = {}) =>
	typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : "";

/**
 * 用一份源码打开资料目录走一步：write 写下各类内容，其余核对前面每一步说过的话都在，再接着聊一句。
 * @param {string} source 那份源码的 apps/desktop @param {string} root 资料所在目录 @param {"write" | "old" | "back"} mode 写、旧版打开还是回到这一版
 * @returns {Promise<void>} 完成
 */
async function step(source, root, mode) {
	const load = (name) => import(pathToFileURL(join(source, "testing", name)).href);
	const { launchDesktop } = await load("desktop-harness.mjs");
	const { startMockModel } = await load("mock-model.mjs");
	const model = await startMockModel({
		titleReply: () => ({ text: "往返" }),
		attachmentReply(messages) {
			if (messages.at(-1).role === "tool") return { text: "工具用完了" };
			const said = textOf(messages.findLast(({ role }) => role === "user"));
			// 新版才有的工具：旧版要能显示这段记录，并带着它继续聊。
			if (said.startsWith("改设置"))
				return { toolCall: { name: "app", args: { action: "set", key: "compaction", value: "60" } } };
			return { text: `收到：${said.slice(0, 20)}` };
		},
	});
	const desktop = await launchDesktop(root);
	const { api } = desktop;
	const notes = join(root, "往返.json");
	const service = (id) => ({
		serviceId: id,
		name: "回环夹具",
		baseUrl: model.baseUrl,
		modelId: "local-test",
		apiKey: "",
		capability: { mode: "none", contextWindow: "400000", levels: [] },
	});
	/** 发一条消息并等它做完，出现确认卡就同意。 */
	async function say(session, input) {
		const { requestId } = await api.submit(session, input);
		let done;
		void desktop
			.event((event) => event.requestId === requestId && event.type === "terminal", 30_000)
			.then((event) => {
				done = event;
			});
		for (const seen = new Set(); !done; await delay(30)) {
			const { approval } = await api.state();
			if (approval?.requestId !== requestId || seen.has(approval.id)) continue;
			seen.add(approval.id);
			await api.decideApproval(approval.id, "once");
		}
		assert.equal(done.status, "succeeded", done.failure?.message);
	}
	try {
		await desktop.state((state) => state.ready);
		if (mode === "write") {
			const workspace = join(root, "工作区");
			await mkdir(workspace);
			await api.saveModel(service(""));
			desktop.choose(workspace);
			const session = await api.chooseWorkspace();
			await say(session, "你好");
			await say(session, "改设置");
			await api.pasteText(session, pasted);
			await say(session, "看附件");
			const { workspaceId } = (await api.state()).sessions.find(({ id }) => id === session);
			await api.saveAutomation(undefined, {
				workspaceId,
				title: "日报",
				prompt: "写日报",
				frequency: "daily",
				time: "03:00",
				weekday: 0,
				writeMode: "auto",
			});
			await writeFile(notes, JSON.stringify({ session, said: ["你好", "改设置", "看附件"] }));
			return;
		}
		const { session, said } = JSON.parse(await readFile(notes, "utf8"));
		const state = await api.state();
		assert.ok(
			state.sessions.some(({ id }) => id === session),
			"对话还在",
		);
		assert.deepEqual(state.compaction, { auto: true, threshold: 60 }, "设置还在");
		assert.ok(JSON.stringify(await api.automationState()).includes("日报"), "定时任务还在");
		const before = await api.history(session);
		assert.equal(before.length, said.length, "一条不多一条不少");
		for (const [index, text] of said.entries())
			assert.ok(JSON.stringify(before[index]).includes(text), `还能看到「${text}」`);
		assert.ok(JSON.stringify(before).includes("粘贴的文本"), "附件还在");
		// 回环服务每次换端口，照原来的服务更新地址再接着聊。
		await api.saveModel(service(state.modelServices.find(({ name }) => name === "回环夹具").id));
		const next = `接着说（${mode}）`;
		await say(session, next);
		assert.ok(JSON.stringify((await api.history(session)).at(-1)).includes(next));
		await writeFile(notes, JSON.stringify({ session, said: [...said, next] }));
	} finally {
		await desktop.close();
		await model.close();
	}
}

const [first, ...rest] = process.argv.slice(2);
if (first === "--step") {
	await step(...rest);
	process.exit(0);
}
assert(first, "参数为当前稳定版的标签");
const root = await mkdtemp(join(tmpdir(), "flower-return-"));
try {
	const old = join(root, "旧版源码");
	const profile = join(root, "资料");
	await mkdir(old);
	await mkdir(profile);
	const archive = execFileSync("git", ["archive", first, "package.json", "apps/desktop", "packages"], {
		cwd: repository,
		maxBuffer: 1024 ** 3,
	});
	execFileSync("tar", ["-x", "-C", old], { input: archive });
	await symlink(join(repository, "node_modules"), join(old, "node_modules"), "dir");
	for (const [name, source, mode] of [
		["这一版写", here, "write"],
		[`${first} 打开并接着聊`, join(old, "apps", "desktop"), "old"],
		["回到这一版接着聊", here, "back"],
	]) {
		const { status } = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--step", source, profile, mode], {
			stdio: "inherit",
			timeout: 60_000,
		});
		assert.equal(status, 0, `${name}：没通过`);
		console.log(`${name}：正常`);
	}
} finally {
	await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
