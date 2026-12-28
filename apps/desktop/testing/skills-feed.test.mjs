import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { updateFeeds } from "../scripts/skills-feed.mjs";
import { feedName, readFeed } from "../workbench/official-skills.mjs";

const plugin = "flower-office";
const { publicKey, privateKey } = generateKeyPairSync("ed25519");

/** 一个仓库里的技能源与一处放线上文件的目录。 */
async function fixture(t) {
	const root = await mkdtemp(join(tmpdir(), "flower-skills-feed-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const [source, directory] = [join(root, "源"), join(root, "线上")];
	await mkdir(join(source, "office-pptx"), { recursive: true });
	await mkdir(directory);
	const write = async (version, text = version) => {
		await writeFile(join(source, "release.json"), JSON.stringify({ version, minApp: "0.1.31", needs: {} }));
		await writeFile(join(source, "office-pptx", "SKILL.md"), `---\nname: office-pptx\ndescription: 做\n---\n${text}\n`);
	};
	const run = (action, version, key = privateKey) =>
		updateFeeds({ action, version, directory, privateKey: key, source });
	/** 某个渠道现在的序号与各版，作废的带「×」。 */
	const online = async (track) => {
		const text = await readFile(join(directory, feedName(plugin, track)), "utf8").catch(() => undefined);
		if (text === undefined) return undefined;
		const { serial, versions } = readFeed(text, { publicKey, plugin, track });
		return [serial, ...versions.map(({ version, revoked, files }) => (revoked && !files ? `${version}×` : version))];
	};
	return { directory, write, run, online };
}

test("先发测试版再转正，两边各记序号；同一动作重跑不改任何字节；同号不同内容拒绝", async (t) => {
	const { directory, write, run, online } = await fixture(t);
	await write("1.0.0");
	assert.deepEqual(run("publish", "1.0.0"), ["flower-office-skills-beta.json"]);
	await write("1.1.0");
	run("publish", "1.1.0");
	assert.deepEqual([await online("stable"), await online("beta")], [undefined, [2, "1.1.0", "1.0.0"]]);
	assert.deepEqual(run("promote", "1.1.0"), ["flower-office-skills.json"]);
	run("promote", "1.0.0");
	assert.deepEqual(await online("stable"), [2, "1.1.0", "1.0.0"]);
	const before = await readFile(join(directory, feedName(plugin, "beta")));
	for (const action of ["publish", "promote"]) assert.deepEqual(run(action, "1.1.0"), []);
	assert.deepEqual(await readFile(join(directory, feedName(plugin, "beta"))), before);
	await write("1.1.0", "改了内容没换号");
	assert.throws(() => run("publish", "1.1.0"), /内容不同，请改用新的版本号/);
	assert.throws(() => run("publish", "1.2.0"), /仓库里的技能是 1\.1\.0/);
	assert.throws(() => run("promote", "1.2.0"), /还没有发布过/);
	assert.throws(() => run("删除", "1.1.0"), /动作要是/);
});

test("作废两边都记，没转正过的也留在稳定版里；之后不能再发、再转正；只做完一边时重跑补上另一边", async (t) => {
	const { directory, write, run, online } = await fixture(t);
	for (const version of ["1.0.0", "1.1.0"]) {
		await write(version);
		run("publish", version);
	}
	run("promote", "1.0.0");
	const stale = await readFile(join(directory, feedName(plugin, "beta")));
	run("revoke", "1.1.0");
	assert.deepEqual(
		[await online("stable"), await online("beta")],
		[
			[2, "1.1.0×", "1.0.0"],
			[3, "1.1.0×", "1.0.0"],
		],
	);
	const done = await readFile(join(directory, feedName(plugin, "beta")));
	// 上一次只传完稳定版就断了。
	await writeFile(join(directory, feedName(plugin, "beta")), stale);
	assert.deepEqual(run("revoke", "1.1.0"), ["flower-office-skills-beta.json"]);
	assert.deepEqual(await readFile(join(directory, feedName(plugin, "beta"))), done);
	for (const action of ["publish", "promote"]) assert.throws(() => run(action, "1.1.0"), /已经作废/);
	assert.throws(() => run("revoke", "9.0.0"), /还没有发布过/);
	// 只随应用发过、没单独发布的也能作废：版本号要与仓库里的一致。
	await write("1.2.0");
	run("revoke", "1.2.0");
	assert.deepEqual((await online("stable")).slice(1), ["1.2.0×", "1.1.0×", "1.0.0"]);
	assert.deepEqual((await online("beta")).slice(1), ["1.2.0×", "1.1.0×", "1.0.0"]);
});

test("线上文件验不过签时停下，不往上接着写", async (t) => {
	const { directory, write, run } = await fixture(t);
	await write("1.0.0");
	run("publish", "1.0.0");
	const file = join(directory, feedName(plugin, "beta"));
	const before = await readFile(file);
	assert.throws(() => run("promote", "1.0.0", generateKeyPairSync("ed25519").privateKey), /签名不对/);
	await writeFile(file, before.subarray(0, 50));
	assert.throws(() => run("promote", "1.0.0"), /损坏或签名不对/);
});
