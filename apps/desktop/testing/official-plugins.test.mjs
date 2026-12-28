import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createOfficialPlugins, officialPlugins } from "../workbench/official-plugins.mjs";

const platform = "test-x64";

/** 两个小组件与提供它们的回环服务器；handle 可以改掉某次请求的应答。 */
async function fixture(t, { handle } = {}) {
	const root = await mkdtemp(join(tmpdir(), "flower-official-"));
	const served = new Map();
	const catalog = {};
	for (const id of officialPlugins["flower-office"]) {
		const source = join(root, "源", id);
		await mkdir(join(source, "bin"), { recursive: true });
		// 随机内容压不动，分得出「下了一半」。
		await writeFile(join(source, "bin", "run"), `${id} 程序`, { mode: 0o755 });
		await writeFile(join(source, "data"), Buffer.from(Array.from({ length: 300_000 }, () => Math.random() * 256)));
		await symlink("run", join(source, "bin", "别名"));
		const archive = execFileSync("tar", ["-czf", "-", "-C", source, "."], { maxBuffer: 8 * 1024 * 1024 });
		const name = `${id}-1.2.0-${platform}.tar.gz`;
		served.set(`/files/${name}`, archive);
		catalog[id] = {
			version: "1.2.0",
			files: {
				[platform]: {
					name,
					size: archive.length,
					sha256: createHash("sha256").update(archive).digest("hex"),
					disk: 300_020,
					check: { "bin/run": Buffer.byteLength(`${id} 程序`) },
				},
			},
		};
	}
	const requests = [];
	const server = createServer((request, response) => {
		requests.push([request.url, request.headers.range]);
		const body = served.get(request.url);
		if (handle?.(request, response, body)) return;
		if (!body) return response.writeHead(404).end();
		const from = Number(/bytes=(\d+)-/.exec(request.headers.range ?? "")?.[1] ?? 0);
		response.writeHead(from ? 206 : 200, {
			...(from && { "content-range": `bytes ${from}-${body.length - 1}/${body.length}` }),
		});
		response.end(body.subarray(from));
	}).listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(async () => {
		server.closeAllConnections();
		server.close();
		await rm(root, { recursive: true, force: true });
	});
	const directory = join(root, "资料 目录", "components");
	const on = { "flower-office": false };
	const logs = [];
	const states = [];
	const open = (extra = {}) => {
		const plugins = createOfficialPlugins({
			directory,
			catalog,
			platform,
			source: { id: "qa", url: new URL(`http://127.0.0.1:${server.address().port}/files/`) },
			enabled: (id) => on[id],
			changed: () => states.push(plugins.state()["flower-office"]),
			log: (entry) => logs.push(entry),
			...extra,
		});
		return plugins;
	};
	/** 等到状态满足条件。 */
	const until = async (plugins, match) => {
		for (let round = 0; round < 500; round++) {
			const state = plugins.state()["flower-office"];
			if (match(state)) return state;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		throw new Error(`没有等到：${JSON.stringify(plugins.state()["flower-office"])}`);
	};
	return { directory, catalog, on, open, until, requests, logs, states, served };
}

test("启用才下载：逐个下好两个组件，保住软链接与可执行权限；停用后文件保留，删除后可以重来", async (t) => {
	const { directory, catalog, on, open, until, requests, states } = await fixture(t);
	const plugins = open();
	plugins.sync();
	await new Promise((resolve) => setTimeout(resolve, 50));
	const size = Object.values(catalog).reduce((total, { files }) => total + files[platform].size, 0);
	assert.deepEqual(plugins.state()["flower-office"], {
		available: true,
		enabled: false,
		status: "absent",
		size,
		received: 0,
		disk: 0,
		versions: { "office-view": "1.2.0", python: "1.2.0" },
	});
	assert.deepEqual(requests, [], "没启用时不联网");
	assert.equal(plugins.paths("flower-office"), undefined);

	on["flower-office"] = true;
	plugins.sync();
	plugins.sync();
	const ready = await until(plugins, ({ status }) => status === "ready");
	assert.deepEqual([ready.received, ready.disk], [size, 600_040]);
	assert.equal(requests.length, 2, "重复调用也只下一次");
	assert.ok(states.some(({ status }) => status === "installing"));
	const paths = plugins.paths("flower-office");
	assert.deepEqual(Object.keys(paths), ["office-view", "python"]);
	assert.equal(await readFile(join(paths.python, "bin", "别名"), "utf8"), "python 程序");
	assert.ok((await stat(join(paths.python, "bin", "run"))).mode & 0o100);
	assert.deepEqual((await readdir(directory)).sort(), ["office-view-1.2.0", "python-1.2.0"], "不留压缩包与临时目录");

	await assert.rejects(plugins.remove("flower-office"), /请先停用/);
	on["flower-office"] = false;
	plugins.sync();
	assert.deepEqual([plugins.state()["flower-office"].status, plugins.state()["flower-office"].disk], ["ready", 600_040]);
	assert.equal(plugins.paths("flower-office"), undefined, "停用后不给用");
	await plugins.remove("flower-office");
	assert.deepEqual(await readdir(directory), []);
	assert.deepEqual([plugins.state()["flower-office"].status, plugins.state()["flower-office"].received], ["absent", 0]);
	on["flower-office"] = true;
	plugins.sync();
	await until(plugins, ({ status }) => status === "ready");
});

test("下载中停用会停下，再启用（包括重启后）从断开处继续", async (t) => {
	let hold = true;
	const { on, open, until, requests, catalog } = await fixture(t, {
		handle(_request, response, body) {
			if (!hold) return false;
			// 只给前一半，连接一直不结束。
			response.writeHead(200);
			response.write(body.subarray(0, body.length / 2));
			return true;
		},
	});
	on["flower-office"] = true;
	const plugins = open();
	plugins.sync();
	const half = Math.floor(catalog["office-view"].files[platform].size / 2);
	await until(plugins, ({ received }) => received > 0);
	assert.equal(plugins.state()["flower-office"].status, "downloading");
	await new Promise((resolve) => setTimeout(resolve, 200));
	on["flower-office"] = false;
	plugins.sync();
	const stopped = await until(plugins, ({ status, received }) => status === "absent" && received === half);
	assert.equal(stopped.error, undefined, "主动停下不算失败");
	hold = false;
	await plugins.close();
	on["flower-office"] = true;
	const again = open();
	assert.equal(again.state()["flower-office"].received, half, "重启后仍知道下了多少");
	again.sync();
	await until(again, ({ status }) => status === "ready");
	assert.equal(requests.filter(([, range]) => range === `bytes=${half}-`).length, 1);
});

test("连接不断、数据不来时到时限停下，能从断开处重试", async (t) => {
	let stall = true;
	const { on, open, until, requests } = await fixture(t, {
		handle(_request, response, body) {
			if (!stall) return false;
			response.writeHead(200);
			response.write(body.subarray(0, 1000));
			return true;
		},
	});
	on["flower-office"] = true;
	const plugins = open({ timeout: 400 });
	plugins.sync();
	const failed = await until(plugins, ({ status }) => status === "failed");
	assert.match(failed.error, /重试会从断开处继续/);
	await plugins.close();
	stall = false;
	const again = open();
	again.sync();
	await until(again, ({ status }) => status === "ready");
	assert(requests.some(([, range]) => range === "bytes=1000-"));
});

test("内容对不上、服务器没有文件、缺关键文件时报中文原因，不留半个目录，可以重试", async (t) => {
	let mode = "damaged";
	const { directory, catalog, on, open, until, logs, served } = await fixture(t, {
		handle(_request, response, body) {
			if (mode === "damaged") response.writeHead(200).end(Buffer.alloc(body.length, 1));
			else if (mode === "missing") response.writeHead(404).end();
			else return false;
			return true;
		},
	});
	on["flower-office"] = true;
	const plugins = open();
	plugins.sync();
	assert.match((await until(plugins, ({ status }) => status === "failed")).error, /SHA-256 校验失败/);
	assert.equal(plugins.paths("flower-office"), undefined);
	mode = "missing";
	plugins.retry("flower-office");
	assert.match((await until(plugins, ({ error }) => /没有这个文件/.test(error ?? ""))).error, /稍后重试/);
	assert.match(logs[0].message, /^office-view：/);

	// 压缩包本身对得上，但关键文件大小不对（如被安全软件处理过）。
	await plugins.close();
	mode = "";
	const file = catalog["office-view"].files[platform];
	const good = file.check["bin/run"];
	file.check = { "bin/run": good + 1 };
	const strict = open();
	strict.sync();
	assert.match((await until(strict, ({ status }) => status === "failed")).error, /内容不完整/);
	assert.equal(existsSync(join(directory, "office-view-1.2.0")), false);
	await strict.close();
	file.check = { "bin/run": good };
	const fixed = open();
	fixed.sync();
	await until(fixed, ({ status }) => status === "ready");
	assert.equal(served.size, 2);

	// 装好之后程序被删：视为没有，重新下载。
	await rm(join(directory, "python-1.2.0", "bin", "run"));
	assert.equal(fixed.paths("flower-office"), undefined);
	fixed.sync();
	await until(fixed, ({ status }) => status === "ready");
	assert.throws(() => plugins.retry("其他"), /没有这个官方插件/);
});

test("应用换了组件清单：启用中的自动下新版、删旧版，没变的组件不重下；上游版本不变时可以加「-2」重发", async (t) => {
	const { directory, open, catalog, on, until, requests, served } = await fixture(t);
	on["flower-office"] = true;
	const before = open();
	before.sync();
	await until(before, ({ status }) => status === "ready");
	await before.close();
	const file = catalog["office-view"].files[platform];
	const name = `office-view-1.2.0-2-${platform}.tar.gz`;
	served.set(`/files/${name}`, served.get(`/files/${file.name}`));
	const updated = { ...catalog, "office-view": { version: "1.2.0-2", files: { [platform]: { ...file, name } } } };
	requests.length = 0;
	const after = open({ catalog: updated });
	assert.equal(after.paths("flower-office"), undefined, "新版下好之前不拿旧的顶替");
	after.sync();
	const ready = await until(after, ({ status }) => status === "ready");
	assert.deepEqual(ready.versions, { "office-view": "1.2.0-2", python: "1.2.0" });
	assert.deepEqual((await readdir(directory)).sort(), ["office-view-1.2.0-2", "python-1.2.0"]);
	assert.deepEqual(
		requests.map(([url]) => url),
		[`/files/${name}`],
	);
});

test("清掉旧版本与中断留下的临时目录，不碰名字相近的别的内容；没有本平台文件或企业停用时不提供", async (t) => {
	const { directory, open, catalog, on, until } = await fixture(t);
	for (const name of ["python-1.1.0", ".staging-旧", "python-extra-1.0", "office-view-notes"])
		await mkdir(join(directory, name), { recursive: true });
	await writeFile(join(directory, `python-1.1.0-${platform}.tar.gz.part`), "旧的");
	on["flower-office"] = true;
	const plugins = open();
	plugins.sync();
	await until(plugins, ({ status }) => status === "ready");
	assert.deepEqual((await readdir(directory)).sort(), [
		"office-view-1.2.0",
		"office-view-notes",
		"python-1.2.0",
		"python-extra-1.0",
	]);
	assert.deepEqual(open({ disabled: ["flower-office"] }).state(), {});
	assert.deepEqual(open({ platform: "linux-arm64" }).state(), {});
	assert.deepEqual(open({ catalog: { python: catalog.python } }).state(), {}, "缺一个组件也不提供");
});
