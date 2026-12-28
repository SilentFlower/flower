import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { launchDesktop } from "./desktop-harness.mjs";

test("官方插件：经真实主进程启用后下载，选择与文件重启后都在，停用后可删除", { timeout: 60_000 }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-official-desktop-"));
	const archives = new Map();
	const components = {};
	for (const id of ["office-view", "python"]) {
		const source = join(root, "源", id);
		await mkdir(source, { recursive: true });
		await writeFile(join(source, "run"), id);
		const bytes = execFileSync("tar", ["-czf", "-", "-C", source, "."]);
		const name = `${id}-1.0.0.tar.gz`;
		archives.set(`/${name}`, bytes);
		const sha256 = createHash("sha256").update(bytes).digest("hex");
		components[id] = {
			version: "1.0.0",
			files: {
				[`${process.platform}-${process.arch}`]: {
					name,
					size: bytes.length,
					sha256,
					disk: 100,
					check: { run: id.length },
				},
			},
		};
	}
	const server = createServer((request, response) => {
		response.writeHead(200).end(archives.get(request.url));
	}).listen(0, "127.0.0.1");
	await once(server, "listening");
	const file = join(root, "components.json");
	await writeFile(file, JSON.stringify({ baseUrl: `http://127.0.0.1:${server.address().port}/`, components }));
	process.env.FLOWER_COMPONENTS = file;
	const desktop = await launchDesktop(root);
	t.after(async () => {
		delete process.env.FLOWER_COMPONENTS;
		await desktop.close();
		server.close();
		await rm(root, { recursive: true, force: true });
	});
	const { api } = desktop;
	await desktop.state(({ ready }) => ready);
	const office = async () => (await api.state()).officialPlugins["flower-office"];
	assert.deepEqual([(await office()).enabled, (await office()).status], [false, "absent"], "开源版默认不启用、不下载");
	await assert.rejects(api.setOfficialPlugin("其他", true), /不支持这个插件/);
	await assert.rejects(api.setOfficialPlugin("flower-office", "是"), /无效的插件设置/);
	await api.setOfficialPlugin("flower-office", true);
	await desktop.state(({ officialPlugins }) => officialPlugins["flower-office"].status === "ready");
	const folder = join(root, "profile", "components");
	assert.deepEqual((await readdir(folder)).sort(), ["office-view-1.0.0", "python-1.0.0", "skills"]);
	const saved = JSON.parse(await readFile(join(root, "profile", "local-workbench", "workbench.json"), "utf8"));
	assert.deepEqual(saved.officialPlugins, { "flower-office": true });
	assert.match(
		(await api.diagnostics()).text,
		/官方插件 flower-office：已启用，已装好，组件 office-view 1\.0\.0、python 1\.0\.0，技能 \d+\.\d+\.\d+/,
	);

	await desktop.restart();
	await desktop.state(({ ready }) => ready);
	assert.deepEqual([(await office()).enabled, (await office()).status], [true, "ready"]);
	await assert.rejects(api.removeOfficialPlugin("flower-office"), /请先停用/);
	// 删到一半又启用：删完后重新下载，不会停在「已启用却没有文件」。
	await api.setOfficialPlugin("flower-office", false);
	await Promise.all([api.removeOfficialPlugin("flower-office"), api.setOfficialPlugin("flower-office", true)]);
	await desktop.state(({ officialPlugins }) => officialPlugins["flower-office"].status === "ready");
	assert.deepEqual((await readdir(folder)).sort(), ["office-view-1.0.0", "python-1.0.0", "skills"]);
	await api.setOfficialPlugin("flower-office", false);
	await api.removeOfficialPlugin("flower-office");
	assert.deepEqual(await readdir(folder), ["skills"], "技能只有几份文字，不算下载的组件，留着");
	assert.equal((await office()).disk, 0);
});
