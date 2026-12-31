import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	readlink,
	realpath,
	rename,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
	currentPath,
	currentRoots,
	mergeRenamedUsage,
	migrateProfile,
	profileForReturn,
	useProfileAliases,
} from "../workbench/rename-migration.mjs";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

const windows = process.platform === "win32";

/** 一个放资料目录的位置，旧目录里有一份资料。 */
async function fixture(t, { former = true } = {}) {
	const base = await mkdtemp(join(await realpath(tmpdir()), "flower-rename-"));
	t.after(() => rm(base, { recursive: true, force: true }));
	const old = join(base, "OldOffice");
	const profile = join(base, "newWork");
	if (former) {
		await mkdir(join(old, "local-workbench"), { recursive: true });
		await writeFile(join(old, "local-workbench", "workbench.json"), "对话");
	}
	return { base, old, profile, saved: (path) => readFile(join(path, "local-workbench", "workbench.json"), "utf8") };
}

test("资料目录改名：资料整个到新目录，旧位置是指向它的联接，再打开什么都不变", async (t) => {
	const { base, old, profile, saved } = await fixture(t);
	for (let open = 0; open < 2; open++) {
		assert.deepEqual(migrateProfile(profile, [join(base, "没用过"), old]), { profile });
		assert.equal(await saved(profile), "对话");
		assert.equal((await lstat(old)).isSymbolicLink(), true);
		assert.equal(await realpath(old), profile);
		assert.deepEqual((await readdir(base)).sort(), ["OldOffice", "newWork"], "没有多出别的目录");
		assert.deepEqual(await readdir(profile), ["local-workbench"], "标记已清掉");
	}
	// 装回的旧版照旧名字读写，落在同一份资料里。
	await writeFile(join(old, "local-workbench", "workbench.json"), "旧版写的");
	assert.equal(await saved(profile), "旧版写的");
});

test("全新安装：没有旧目录时用新名字，不建目录也不留联接", async (t) => {
	const { base, old, profile } = await fixture(t, { former: false });
	assert.deepEqual(migrateProfile(profile, [old]), { profile });
	assert.deepEqual(await readdir(base), []);
});

/** 像 Chromium 一样占着单实例锁：Windows 独占锁文件，其他系统是记着进程号的链接。@returns {Promise<() => Promise<void>>} 放开 */
async function hold(t, path) {
	const holder = windows
		? spawn("powershell.exe", [
				"-NoProfile",
				"-Command",
				`$f = New-Object IO.FileStream('${join(path, "lockfile")}', 'Create', 'Write', 'Read', 4096, 'DeleteOnClose'); 'held'; Start-Sleep 30`,
			])
		: spawn(process.execPath, ["-e", "console.log('held'); setInterval(() => {}, 1000)"]);
	t.after(() => holder.kill());
	await once(holder.stdout, "data");
	if (!windows) await symlink(`这台电脑-${holder.pid}`, join(path, "SingletonLock"));
	return async () => {
		holder.kill();
		await once(holder, "exit");
		await new Promise((resolve) => setTimeout(resolve, windows ? 300 : 0));
	};
}

test("旧版还开着时不搬，这次用旧目录；关掉以后再打开就搬", async (t) => {
	const { base, old, profile, saved } = await fixture(t);
	const release = await hold(t, old);
	const waiting = migrateProfile(profile, [old]);
	assert.equal(waiting.profile, old);
	assert.match(waiting.problem, /还开着/);
	assert.deepEqual(await readdir(base), ["OldOffice"]);
	assert.equal(await saved(old), "对话");
	await release();
	assert.deepEqual(migrateProfile(profile, [old]), { profile });
	assert.equal(await saved(profile), "对话");
});

test("断在中间时旧版又开着自己新建的那份：这次也用那份，不会两边同时各写各的；关掉后接着换", async (t) => {
	const { old, profile, saved } = await fixture(t);
	await writeFile(join(old, "renaming"), "OldOffice");
	await rename(old, profile);
	await mkdir(old);
	const release = await hold(t, old);
	const waiting = migrateProfile(profile, [old]);
	assert.equal(waiting.profile, old);
	assert.match(waiting.problem, /还开着/);
	await release();
	assert.deepEqual(migrateProfile(profile, [old]), { profile });
	assert.equal(await saved(old), "对话");
});

test("标记读不出或清不掉时照样能打开，留到下次", async (t) => {
	const { old, profile, saved } = await fixture(t);
	// 用同名文件夹代替被占用的标记：读和删都会失败。
	await mkdir(join(old, "renaming", "占着"), { recursive: true });
	const blocked = migrateProfile(profile, [old]);
	assert.equal(blocked.profile, old);
	assert.ok(blocked.problem);
	assert.equal(await saved(old), "对话");
	await rename(old, profile);
	const unread = migrateProfile(profile, [old]);
	assert.equal(unread.profile, profile);
	assert.ok(unread.problem);
	assert.equal(await saved(profile), "对话");
	await rm(join(profile, "renaming"), { recursive: true });
});

test("断在改名与建联接之间：下次补上联接；期间旧版又建了旧目录时，两份都留着，以完整的那份为准", async (t) => {
	const first = await fixture(t);
	await writeFile(join(first.old, "renaming"), "OldOffice");
	await rename(first.old, first.profile);
	assert.deepEqual(migrateProfile(first.profile, [first.old]), { profile: first.profile });
	assert.equal(await realpath(first.old), first.profile);
	assert.deepEqual(await readdir(first.profile), ["local-workbench"]);

	const second = await fixture(t);
	await writeFile(join(second.old, "renaming"), "OldOffice");
	await rename(second.old, second.profile);
	await mkdir(join(second.old, "local-workbench"), { recursive: true });
	await writeFile(join(second.old, "local-workbench", "workbench.json"), "旧版新建的");
	assert.deepEqual(migrateProfile(second.profile, [second.old]), { profile: second.profile });
	assert.equal(await second.saved(second.profile), "对话");
	assert.equal(await realpath(second.old), second.profile);
	const kept = (await readdir(second.base)).find((name) => /^OldOffice-old-\d+$/.test(name));
	assert.equal(await second.saved(join(second.base, kept)), "旧版新建的");

	// 断在写完标记、还没改名：重新来一遍。
	const third = await fixture(t);
	await writeFile(join(third.old, "renaming"), "OldOffice");
	assert.deepEqual(migrateProfile(third.profile, [third.old]), { profile: third.profile });
	assert.deepEqual(await readdir(third.profile), ["local-workbench"]);
});

test("新旧目录都有资料时用新的，旧的不动，并说明", async (t) => {
	const { old, profile, saved } = await fixture(t);
	await mkdir(join(profile, "local-workbench"), { recursive: true });
	await writeFile(join(profile, "local-workbench", "workbench.json"), "新的");
	const result = migrateProfile(profile, [old]);
	assert.equal(result.profile, profile);
	assert.match(result.problem, /都在/);
	assert.deepEqual([await saved(profile), await saved(old)], ["新的", "对话"]);
	assert.equal((await lstat(old)).isDirectory(), true);
});

test("以前记下的旧路径读出时换成现在的，别处的路径不碰；没有旧名字时原样返回", (t) => {
	t.after(() => useProfileAliases("", []));
	const at = (...parts) => join(tmpdir(), ...parts);
	const stored = {
		sessions: [
			{ title: at("Old", "a"), workspace: { root: at("Old", "对话文件", "a"), from: { root: at("Old", "b") } } },
			{ workspace: { root: at("OldOther", "c") }, folders: [{ root: at("别处") }] },
		],
		selected: null,
	};
	useProfileAliases(at("New"), []);
	assert.equal(currentRoots(stored), stored);
	useProfileAliases(at("New"), [at("New"), at("Old")]);
	assert.equal(currentPath(at("Old", "撤销恢复", "x")), at("New", "撤销恢复", "x"));
	assert.equal(currentPath(at("OldOther")), at("OldOther"), "只是开头几个字相同的不算");
	assert.equal(currentPath(undefined), undefined);
	assert.deepEqual(currentRoots(stored), {
		sessions: [
			{ title: at("Old", "a"), workspace: { root: at("New", "对话文件", "a"), from: { root: at("New", "b") } } },
			{ workspace: { root: at("OldOther", "c") }, folders: [{ root: at("别处") }] },
		],
		selected: null,
	});
	// 这次没搬成、仍在旧目录时，以前搬成过期间记下的新路径反过来换。
	useProfileAliases(at("Old"), [at("New"), at("Old")]);
	assert.equal(currentPath(at("New", "x")), at("Old", "x"));
});

test("用量：旧产品名并进新名字，同一天两个都有时相加，别的服务不动", () => {
	const key = (...parts) => parts.join("\u0000");
	const data = {
		version: 1,
		days: {
			"2026-12-29": { [key("旧名", "m", "USD")]: { calls: 2, input: 10, cost: 0.5 } },
			"2026-12-30": {
				[key("旧名", "m", "USD")]: { calls: 1, input: 5, cost: 0.25 },
				[key("新名", "m", "USD")]: { calls: 3, input: 7, cost: 0.5 },
				[key("旧名", "m", "")]: { calls: 1, input: 1, cost: 0 },
				[key("自建", "m", "USD")]: { calls: 9, input: 9, cost: 9 },
			},
		},
	};
	assert.deepEqual(mergeRenamedUsage(data, ["旧名"], "新名").days, {
		"2026-12-29": { [key("新名", "m", "USD")]: { calls: 2, input: 10, cost: 0.5 } },
		"2026-12-30": {
			[key("新名", "m", "USD")]: { calls: 4, input: 12, cost: 0.75 },
			[key("新名", "m", "")]: { calls: 1, input: 1, cost: 0 },
			[key("自建", "m", "USD")]: { calls: 9, input: 9, cost: 9 },
		},
	});
});

test("装回旧版：先让它的资料目录名指向现在的资料，再按那个名字传；改名后才装的也一样", async (t) => {
	const { base, old, profile } = await fixture(t, { former: false });
	t.after(() => useProfileAliases("", []));
	await mkdir(profile);
	const resources = join(base, "resources");
	await mkdir(resources);
	const policy = (userDataName) =>
		writeFile(join(resources, "enterprise.json"), JSON.stringify({ product: { userDataName } }));
	useProfileAliases(profile, [profile, old]);
	assert.equal(profileForReturn(resources, profile), profile, "开源版没有策略");
	await policy("newWork");
	assert.equal(profileForReturn(resources, profile), profile);
	await policy("别的产品");
	assert.equal(profileForReturn(resources, profile), profile);
	assert.deepEqual((await readdir(base)).sort(), ["newWork", "resources"], "不认得的名字不留东西");

	await policy("OldOffice");
	assert.equal(profileForReturn(resources, profile), old);
	assert.equal(await realpath(old), profile, "以后从图标打开旧版也是这份资料");
	assert.equal(profileForReturn(resources, old), old);
	// 那个名字下是另一份资料：装回后会看到那一份，所以拒绝，也不动它。
	await rm(old);
	await mkdir(old);
	assert.throws(() => profileForReturn(resources, profile), /另一份资料/);
	assert.equal((await lstat(old)).isDirectory(), true);
});

test("改名前装的员工更新后平常打开：对话、模型 Key 与用量都在，能接着聊，日志写到新目录", {
	timeout: 60000,
}, async (t) => {
	const root = await mkdtemp(join(await realpath(tmpdir()), "flower-renamed-"));
	const appData = join(root, "Roaming");
	const policy = join(root, "policy");
	const workspace = join(root, "工作区");
	for (const path of [appData, policy, workspace]) await mkdir(path);
	const fixture = await startMockModel({ apiKey: "staff-key-1", attachmentReply: () => ({ text: "模型的回复" }) });
	const safeStorage = {
		isEncryptionAvailable: () => true,
		getSelectedStorageBackend: () => "dpapi",
		encryptString: (text) => Buffer.from(text, "utf8").map((byte) => byte ^ 0x5a),
		decryptString: (buffer) => Buffer.from(buffer.map((byte) => byte ^ 0x5a)).toString("utf8"),
	};
	let desktop;
	t.after(async () => {
		delete process.env.FLOWER_ENTERPRISE_DIR;
		await desktop?.close();
		await fixture.close();
		await rm(root, { recursive: true, force: true });
	});
	process.env.FLOWER_ENTERPRISE_DIR = policy;
	const open = async (product) => {
		await writeFile(
			join(policy, "enterprise.json"),
			JSON.stringify({ product: { appId: "example.office", ...product }, extensions: [] }),
		);
		desktop = await launchDesktop(root, { safeStorage, appData });
		await desktop.state((state) => state.ready);
		return desktop.api;
	};
	const ask = async (api, id, text) => {
		const { requestId } = await api.submit(id, text);
		const terminal = await desktop.event((event) => event.requestId === requestId && event.type === "terminal");
		assert.equal(terminal.status, "succeeded", terminal.failure?.message);
	};

	let api = await open({ name: "示例工作台", userDataName: "OldOffice" });
	await api.saveModel({
		serviceId: "",
		name: "示例工作台",
		baseUrl: fixture.baseUrl,
		modelId: "local-test",
		apiKey: "staff-key-1",
		capability: { mode: "none", contextWindow: "65536", levels: [] },
	});
	desktop.choose(workspace);
	const id = await api.chooseWorkspace();
	await ask(api, id, "改名前的提问");
	const usagePath = join(appData, "OldOffice", "local-workbench", "usage.json");
	const recorded = async () =>
		Object.values(JSON.parse(await readFile(usagePath, "utf8")).days)
			.flatMap(Object.values)
			.reduce((total, entry) => total + entry.calls, 0);
	// 对话与自动起标题各记一次，都在终态之后才落盘，机器忙时要等一会儿。
	for (let wait = 0; wait < 100 && (await recorded().catch(() => 0)) < 2; wait++) await delay(50);
	await desktop.close();
	assert.deepEqual(await readdir(appData), ["OldOffice"]);
	const calls = await recorded();
	assert.equal(calls, 2);

	api = await open({
		name: "示例办公",
		formerNames: ["示例工作台"],
		userDataName: "newWork",
		formerUserDataNames: ["OldOffice"],
	});
	assert.deepEqual((await readdir(appData)).sort(), ["OldOffice", "newWork"]);
	assert.equal(await realpath(await readlink(join(appData, "OldOffice"))), join(appData, "newWork"));
	assert.equal((await api.history(id)).at(-1).text, "模型的回复");
	const { models } = await api.usageStats("today");
	// 以前的用量一次不少地并进新名字。这里的服务是自建的、仍叫旧名字，打开后新记的不算在内；企业的托管服务由扩展给出新名字。
	assert.equal(models.find(({ service }) => service === "示例办公")?.calls, calls);
	await ask(api, id, "改名后接着问");
	const log = await readFile(join(appData, "newWork", "logs", "flower-desktop.log"), "utf8");
	assert.equal(log.match(/"c":"app-start"/g).length, 2);
	assert.doesNotMatch(log, /profile-move-failed/);
});
