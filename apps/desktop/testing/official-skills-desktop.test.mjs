import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { signFeed } from "../scripts/skills-feed.mjs";
import { directId } from "../workbench/direct-chat.mjs";
import { feedName } from "../workbench/official-skills.mjs";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

const plugin = "flower-office";
const skill = "office-pptx";
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
/** 一版技能，正文与附带脚本都写明版本。 */
const release = (version) => ({
	version,
	minApp: "0.1.31",
	needs: { python: "1.0.0" },
	files: {
		[`${skill}/SKILL.md`]: `---\nname: ${skill}\ndescription: 做 PPT ${version}\n---\n正文 ${version}\n`,
		[`${skill}/scripts/make.py`]: `print("${version}")\n`,
	},
});
const textOf = ({ content }) =>
	typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join("");

async function until(check, label) {
	for (let tries = 0; tries < 300; tries++) {
		const found = await check();
		if (found) return found;
		await delay(20);
	}
	throw new Error(`等不到：${label}`);
}

/** 真实主进程与工作进程，技能的线上文件由本机服务器给。消息里有「看技能」就读技能说明，「看脚本」读附带脚本，「等一下」先停住。 */
async function setup(t) {
	const root = await mkdtemp(join(tmpdir(), "flower-official-skills-"));
	const online = { serial: 0, text: undefined, requests: 0 };
	online.put = (...versions) => {
		online.text = signFeed({ plugin, track: "stable", serial: ++online.serial, versions }, privateKey);
	};
	const server = createServer((request, response) => {
		online.requests++;
		const found = request.url === `/${feedName(plugin, "stable")}` && online.text;
		response.writeHead(found ? 200 : 404).end(found || "");
	}).listen(0, "127.0.0.1");
	await once(server, "listening");
	const file = join(root, "components.json");
	const component = { version: "1.0.0", files: {} };
	component.files[`${process.platform}-${process.arch}`] = {
		name: "x.tar.gz",
		size: 1,
		sha256: "0".repeat(64),
		disk: 1,
		check: { run: 1 },
	};
	await writeFile(
		file,
		JSON.stringify({
			baseUrl: `http://127.0.0.1:${server.address().port}/`,
			components: { "office-view": component, python: component },
			skillKey: publicKey.export({ type: "spki", format: "pem" }),
		}),
	);
	const gate = {
		/** 之后的「等一下」都停住，直到 release。@returns {Promise<void>} 有请求停住了 */
		close() {
			gate.held = new Promise((resolve) => {
				gate.release = resolve;
			});
			return new Promise((resolve) => {
				gate.reached = resolve;
			});
		},
	};
	const model = await startMockModel({
		async attachmentReply(messages) {
			const last = messages.at(-1);
			if (last.role === "tool") return { text: `读到：${textOf(last)}` };
			const prompt = textOf(messages.findLast(({ role }) => role === "user"));
			const [, partner, task] = /交给([^：]+)：(.+)$/m.exec(prompt) ?? [];
			if (partner) return { toolCall: { name: "ask_partner", args: { partner, task } } };
			if (prompt === "派出") {
				const args = { agent: "scout", task: "等一下", title: "调研", mode: "background" };
				return { toolCall: { name: "subagent", args } };
			}
			if (prompt.includes("等一下")) {
				gate.reached?.();
				await gate.held;
			}
			if (prompt.includes("看技能")) return { toolCall: { name: "skill", args: { skill } } };
			if (prompt.includes("看脚本")) return { toolCall: { name: "skill", args: { skill, path: "scripts/make.py" } } };
			return { text: "好的。" };
		},
	});
	process.env.FLOWER_COMPONENTS = file;
	const desktop = await launchDesktop(root, { version: "0.1.31" });
	t.after(async () => {
		delete process.env.FLOWER_COMPONENTS;
		gate.release?.();
		await desktop.close();
		await model.close();
		server.close();
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	});
	await desktop.state(({ ready }) => ready);
	await desktop.api.saveModel({
		serviceId: "",
		name: "回环",
		baseUrl: model.baseUrl,
		modelId: model.modelId,
		apiKey: "",
	});
	/** 发一条并等它结束，返回这一轮的回复。 */
	const ask = async (id, text, chosen) => {
		const { requestId } = await desktop.api.submit(id, text, undefined, chosen);
		const { status } = await desktop.event((event) => event.requestId === requestId && event.type === "terminal", 30000);
		assert.equal(status, "succeeded", text);
		return (await desktop.api.history(id)).find((row) => row.requestId === requestId).text;
	};
	/** 换上线上的各版并检查。 */
	const publish = async (...versions) => {
		online.put(...versions);
		const { version, error } = await desktop.api.checkOfficialSkills();
		assert.equal(error, undefined);
		return version;
	};
	const stored = async () =>
		JSON.parse(await readFile(join(root, "profile", "local-workbench", "workbench.json"), "utf8")).skillVersions;
	const office = async () => (await desktop.api.state()).officialPlugins[plugin];
	return { root, online, gate, desktop, ask, publish, stored, office };
}

test("技能更新：进行中的对话与它的分叉不换版，新对话用新的，重启后不变；附带的脚本能读也有目录", {
	timeout: 90_000,
}, async (t) => {
	const { root, desktop, ask, publish, stored, office } = await setup(t);
	assert.deepEqual((await office()).skills, { version: "1.0.0", online: true }, "没检查过用自带的");
	assert.deepEqual(await desktop.api.checkOfficialSkills(), { version: "1.0.0", online: true }, "还没发布过不算失败");
	assert.equal(await publish(release("1.1.0")), "1.1.0");
	assert.equal((await office()).skills.version, "1.1.0");
	const first = (await desktop.api.state()).selected;
	const reply = await ask(first, "看技能");
	assert.match(reply, /正文 1\.1\.0/);
	const folder = join(root, "profile", "components", "skills", "flower-office-1.1.0", skill);
	assert.ok(reply.includes(`技能目录：${folder}`), reply);
	assert.match(reply, /- scripts\/make\.py/);

	// 两轮之间线上换了新版。
	assert.equal(await publish(release("1.2.0"), release("1.1.0")), "1.2.0");
	assert.match(await ask(first, "看脚本"), /print\("1\.1\.0"\)/);
	assert.match(await ask(first, "看技能", skill), /正文 1\.1\.0/, "从「/」菜单选用的也是原来那一版");
	assert.match((await desktop.api.composerSkills(first)).find(({ id }) => id === skill).description, /1\.1\.0/);
	const second = await desktop.api.newSession(first);
	assert.match((await desktop.api.composerSkills(second)).find(({ id }) => id === skill).description, /1\.2\.0/);
	assert.match(await ask(second, "看技能"), /正文 1\.2\.0/);

	await desktop.api.selectSession(first);
	const { requestId } = (await desktop.api.history(first)).at(-1);
	const { revision } = await desktop.api.sessionRevisionPreview(first, requestId, "fork");
	const fork = (await desktop.api.applySessionRevision(first, requestId, "fork", revision, "", [])).id;
	assert.match(await ask(fork, "看技能"), /正文 1\.1\.0/, "分叉接着原来的");
	// 改写首条消息没有前文可复制，按新会话提交，技能仍是原来那一版。
	const opening = (await desktop.api.history(fork))[0].requestId;
	const preview = await desktop.api.sessionRevisionPreview(fork, opening, "edit");
	const edited = await desktop.api.applySessionRevision(fork, opening, "edit", preview.revision, "再看技能", []);
	await until(async () => (await desktop.api.history(edited.id)).at(-1)?.status === "succeeded", "改写后的回答");
	assert.match((await desktop.api.history(edited.id)).at(-1).text, /正文 1\.1\.0/);

	await desktop.restart();
	await desktop.state(({ ready }) => ready);
	assert.deepEqual(await stored(), { [first]: "1.1.0", [second]: "1.2.0", [fork]: "1.1.0", [edited.id]: "1.1.0" });
	assert.equal((await office()).skills.version, "1.2.0", "重启后不联网也还是手上的那版");
	await desktop.api.selectSession(first);
	assert.match(await ask(first, "看技能"), /正文 1\.1\.0/);
	assert.match(
		(await desktop.api.diagnostics()).text,
		/官方插件 flower-office：未启用，没有下载，组件 office-view 1\.0\.0、python 1\.0\.0，技能 1\.2\.0/,
	);
	// 停用后技能撤下，也不再联网。
	await desktop.api.setOfficialPlugin(plugin, false);
	assert.ok(!(await desktop.api.composerSkills(first)).some(({ id }) => id === skill));
});

test("作废：正在跑的一轮做完再换，看历史不打断；个人技能不受影响", { timeout: 90_000 }, async (t) => {
	const { gate, desktop, ask, publish } = await setup(t);
	const { api } = desktop;
	await publish(release("1.2.0"), release("1.1.0"));
	const first = (await api.state()).selected;
	assert.match(await ask(first, "看技能"), /正文 1\.2\.0/);

	const reached = gate.close();
	const { requestId } = await api.submit(first, "等一下，看技能", undefined, skill);
	await reached;
	assert.equal(await publish({ version: "1.2.0", revoked: true }, release("1.1.0")), "1.1.0");
	await api.history(first);
	gate.release();
	const { status } = await desktop.event((event) => event.requestId === requestId && event.type === "terminal", 30000);
	assert.equal(status, "succeeded");
	assert.match((await api.history(first)).at(-1).text, /正文 1\.2\.0/, "这一轮按开始时的做完");
	assert.match(await ask(first, "看技能"), /正文 1\.1\.0/, "下一轮换成没有问题的");

	// 后台子代理还在跑、父会话接着发消息：不能因此再给它作废的那版。
	await publish({ version: "1.2.0", revoked: true }, release("1.1.1"), release("1.1.0"));
	const parent = await api.newSession(first);
	const working = gate.close();
	await ask(parent, "派出");
	await working;
	await publish({ version: "1.2.0", revoked: true }, { version: "1.1.1", revoked: true }, release("1.1.0"));
	assert.match(await ask(parent, "看技能"), /正文 1\.1\.0/);
	gate.release();
	await until(async () => (await api.subagents(parent)).every(({ status }) => status === "succeeded"), "子代理结束");

	// 复制成个人技能的是用户自己的，之后怎么更新都不动它。
	const { ref } = (await api.listSkills(parent)).skills.find(({ id }) => id === skill);
	await api.copySkillToPersonal(parent, ref);
	const withdrawn = ["1.2.0", "1.1.1"].map((version) => ({ version, revoked: true }));
	assert.equal(await publish(...withdrawn, release("1.3.0"), release("1.1.0")), "1.3.0");
	const second = await api.newSession(parent);
	const reply = await ask(second, "看技能");
	assert.match(reply, /正文 1\.1\.0/);
	assert.match(reply, /local-workbench/, "用的是个人技能的目录");
	assert.match(await ask(second, "看脚本"), /1\.1\.0/, "附带的脚本一起复制了");
});

test("侧边追问跟着主对话，交给伙伴的往来与群成员各记各的；删掉的对话重启后不再记", { timeout: 90_000 }, async (t) => {
	const { desktop, ask, publish, stored } = await setup(t);
	const { api } = desktop;
	await publish(release("1.1.0"));
	const first = (await api.state()).selected;
	await ask(first, "你好");
	const members = [];
	for (const name of ["小助手", "二号"])
		members.push(
			await api.savePartner({
				name,
				intro: "",
				persona: "",
				writeMode: "auto",
				model: null,
				avatar: { preset: "a01" },
			}),
		);
	const group = await api.saveGroup({
		name: "评审群",
		members: members.map(({ id }) => id),
		autoDivide: false,
		workspaceId: directId,
	});
	/** 点名第一位成员，返回它的回答。 */
	const mention = async (count) => {
		await api.selectGroup(group.id);
		await api.sendGroup(group.id, "@小助手 看技能");
		return until(async () => {
			const spoken = (await api.groupHistory(group.id)).filter(({ record }) => record?.status === "succeeded");
			return spoken.length === count && spoken.at(-1).record.text;
		}, "群成员回答");
	};
	assert.match(await mention(1), /正文 1\.1\.0/);

	await publish(release("1.2.0"), release("1.1.0"));
	assert.match(await mention(2), /正文 1\.1\.0/, "群成员也不换");
	await api.selectSession(first);
	await ask(first, "交给小助手：看技能");
	await api.openSideChat(first);
	const { requestId } = await api.submitSideChat(first, "看技能");
	await desktop.event((event) => event.requestId === requestId && event.type === "terminal", 30000);
	assert.match((await api.sideChatHistory(first)).at(-1).text, /正文 1\.1\.0/, "侧边追问与主对话同一版");

	await desktop.restart();
	await desktop.state(({ ready }) => ready);
	const kept = await stored();
	assert.deepEqual(Object.values(kept).sort(), ["1.1.0", "1.1.0", "1.2.0"], "主对话、群成员与新交给伙伴的往来各一条");
	assert.equal(kept[first], "1.1.0");
	await desktop.api.manageSidebar("session", first, "delete");
	await desktop.restart();
	await desktop.state(({ ready }) => ready);
	const next = await desktop.api.newSession((await desktop.api.state()).selected);
	await ask(next, "你好");
	assert.deepEqual(Object.values(await stored()).sort(), ["1.1.0", "1.2.0"], "只剩群成员与新对话");
});
