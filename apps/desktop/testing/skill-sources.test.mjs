import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { claudeSkillSources, sourceKey, syncPreview } from "../workbench/skill-sources.mjs";

async function skill(root, name, description = `${name} 说明`) {
	await mkdir(root, { recursive: true });
	await writeFile(join(root, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n`);
}

/** 一个 Claude Code 主目录：用户技能 alpha，插件 tools@market 的技能 beta。插件记录写 pluginRoot 下的路径。 */
async function claudeHome(home, pluginRoot = home) {
	await skill(join(home, ".claude", "skills", "alpha"), "alpha");
	await mkdir(join(home, ".claude", "skills", ".hidden"), { recursive: true });
	await skill(join(home, ".claude", "plugins", "cache", "tools", "skills", "beta"), "beta");
	await writeFile(
		join(home, ".claude", "plugins", "installed_plugins.json"),
		JSON.stringify({
			version: 2,
			plugins: { "tools@market": [{ scope: "user", installPath: `${pluginRoot}/.claude/plugins/cache/tools` }] },
		}),
	);
}

test("本机与插件的技能文件夹，WSL 按发行版读取并只跳过失败的发行版", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-skill-sources-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const home = join(root, "windows");
	await claudeHome(home);
	const local = await claudeSkillSources({ home, platform: "linux" });
	assert.deepEqual(local, [
		{ source: "本机", directory: join(home, ".claude", "skills", "alpha") },
		{ source: "本机", plugin: "tools", directory: join(home, ".claude", "plugins", "cache", "tools", "skills", "beta") },
	]);

	// WSL：发行版列表为 UTF-16LE；docker-desktop 不读取，Broken 超时只跳过它。
	const linux = join(root, "Ubuntu");
	await claudeHome(join(linux, "home", "dev"), "/home/dev");
	const calls = [];
	const wsl = async (args) => {
		calls.push(args.join(" "));
		if (args[0] === "--list") return Buffer.from("﻿Ubuntu\r\ndocker-desktop\r\nBroken\r\n", "utf16le");
		if (args[1] === "Ubuntu") return Buffer.from("/home/dev\n");
		throw Object.assign(new Error("timeout"), { killed: true });
	};
	const mapShare = (distro, path) => join(root, distro, ...path.split("/").filter(Boolean));
	const rows = await claudeSkillSources({ home, platform: "win32", wsl, mapShare });
	assert.deepEqual(
		rows.map(({ source, plugin, directory, error }) => [source, plugin, directory?.slice(root.length), error]),
		[
			["Windows", undefined, join("/windows", ".claude", "skills", "alpha"), undefined],
			["Windows", "tools", join("/windows", ".claude", "plugins", "cache", "tools", "skills", "beta"), undefined],
			["WSL（Ubuntu）", undefined, join("/Ubuntu", "home", "dev", ".claude", "skills", "alpha"), undefined],
			[
				"WSL（Ubuntu）",
				"tools",
				join("/Ubuntu", "home", "dev", ".claude", "plugins", "cache", "tools", "skills", "beta"),
				undefined,
			],
			["WSL（Broken）", undefined, undefined, "启动超时，已跳过。"],
		],
	);
	assert.ok(!calls.some((call) => call.includes("docker-desktop")));

	// 没装 WSL：只列 Windows。
	const without = await claudeSkillSources({
		home,
		platform: "win32",
		wsl: async () => {
			throw new Error("ENOENT");
		},
	});
	assert.deepEqual(
		without.map(({ source }) => source),
		["Windows", "Windows"],
	);

	// 预览：新技能、已同步、与个人技能同名、无法导入、来源不可用。
	await mkdir(join(home, ".claude", "skills", "broken"));
	await skill(join(home, ".claude", "skills", "gamma"), "gamma");
	const scanned = await claudeSkillSources({ home, platform: "win32", wsl, mapShare });
	const alpha = join(home, ".claude", "skills", "alpha");
	const preview = await syncPreview(scanned, { origins: new Map([[alpha, "alpha"]]), personal: new Set(["gamma"]) });
	const status = (name, source = "Windows") => preview.find((row) => row.name === name && row.source === source);
	assert.equal(status("alpha").status, "synced");
	assert.equal(status("alpha").key, sourceKey(alpha));
	assert.equal(status("beta", "Windows · 插件 tools").status, "new");
	assert.equal(status("gamma").status, "conflict");
	assert.deepEqual([status("broken").status, status("broken").error], ["invalid", "所选文件夹里没有 SKILL.md。"]);
	assert.equal(status("alpha", "WSL（Ubuntu）").status, "new");
	assert.deepEqual(
		preview.filter(({ status }) => status === "unavailable"),
		[{ source: "WSL（Broken）", status: "unavailable", error: "启动超时，已跳过。" }],
	);
});
