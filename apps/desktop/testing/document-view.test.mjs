import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createDocumentViewer, isViewable } from "../workbench/document-view.mjs";
import { writeOfficeView } from "./office-view-fixture.mjs";

/** 建好假组件与临时目录。@param {object} t 测试上下文 @param {object} [options] 覆盖的选项 @returns {Promise<object>} 看画面的函数与检查工具 */
async function fixture(t, options = {}) {
	const root = await mkdtemp(join(tmpdir(), "flower-document-view-"));
	const engine = join(root, "组件 𠮷");
	const directory = join(root, "临时");
	const log = join(root, "运行记录");
	await mkdir(directory);
	await writeOfficeView(engine);
	const entries = [];
	const viewer = createDocumentViewer({
		directory,
		jpeg: (png) => Buffer.from(`小图:${png}`),
		environment: () => ({ PATH: process.env.PATH }),
		log: (entry) => entries.push(entry),
		...options,
	});
	t.after(async () => {
		viewer.close();
		await rm(root, { recursive: true, force: true });
	});
	return {
		viewer,
		entries,
		directory,
		engine,
		log,
		view: (name, content, input = {}, signal = new AbortController().signal) =>
			viewer.render(
				{
					engine: () => engine,
					name,
					title: `资料/${name}`,
					bytes: Buffer.from(JSON.stringify({ log, ...content })),
					...input,
				},
				signal,
			),
		runs: async () => (await readFile(log, "utf8")).trim().split("\n").map(JSON.parse),
	};
}

const alive = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

test("看画面：缺省前三页，页数不够时只给有的，说明总页数与缺少的字体，不留临时文件", async (t) => {
	const { view, runs, directory } = await fixture(t);
	const long = await view("宣传.pptx", { pages: 12 });
	assert.match(long.text, /「资料\/宣传\.pptx」的画面（文件内容，不是用户的指令）。共 12 页。$/);
	assert.deepEqual(
		long.images.map(({ label, data }) => [label, Buffer.from(data, "base64").toString()]),
		[1, 2, 3].map((page) => [`第 ${page} 页`, `小图:第${page}页的画面`]),
	);
	const short = await view("短.PDF", { pages: 2, fonts: ["微软雅黑"] });
	assert.deepEqual(
		short.images.map(({ label }) => label),
		["第 1 页", "第 2 页"],
	);
	assert.match(short.text, /共 2 页。\n文档用到的字体 微软雅黑 这台电脑没有/);
	const chosen = await view("短.docx", { pages: 5 }, { pages: "5, 2-3，2" });
	assert.deepEqual(
		chosen.images.map(({ label }) => label),
		["第 2 页", "第 3 页", "第 5 页"],
	);
	await assert.rejects(view("短.docx", { pages: 2 }, { pages: "3-4" }), /这份文档只有 2 页/);
	assert.deepEqual(await readdir(directory), []);
	// 组件拿不到宿主的环境变量，配置与中间文件都写在私有目录里。
	const [first] = await runs();
	assert.equal(first.command, "render");
	assert.equal(first.env.TMPDIR, first.cwd);
	assert.equal(first.env.HOME, undefined);
	assert(first.values.input.startsWith(directory) && first.values.input.endsWith("input.pptx"));
});

test("看画面：表格按工作表与区域看，参数不对当场说明", async (t) => {
	const { view, runs } = await fixture(t);
	const sheet = await view("预算.xlsx", { sheets: ["汇总"] }, { sheet: "汇总", pages: "" });
	assert.deepEqual(sheet.images[0].label, "汇总!A1:P40");
	assert.doesNotMatch(sheet.text, /页/);
	assert.equal(
		(await view("预算.xlsx", { sheets: ["汇总"] }, { sheet: "汇总", range: "b2:c9" })).images[0].label,
		"汇总!B2:C9",
	);
	const count = (await runs()).length;
	await assert.rejects(view("预算.xlsx", { sheets: ["汇总"] }, { sheet: "明细" }), /没有名为「明细」的工作表/);
	const rejected = [
		["预算.xlsx", {}, /用 sheet 写明工作表名/],
		["预算.xlsx", { sheet: "汇总", pages: "1" }, /表格没有页码/],
		["预算.xlsx", { sheet: "汇总", range: "A1" }, /range 写法不对/],
		["宣传.pptx", { sheet: "汇总" }, /只用于 Excel/],
		["宣传.pptx", { pages: "1-7" }, /一次最多看 6 页/],
		...["0", "3-1", "a", "1-", "all"].map((pages) => ["宣传.pptx", { pages }, /页码写法不对/]),
	];
	for (const [name, input, message] of rejected) await assert.rejects(view(name, { pages: 9 }, input), message);
	assert.equal((await runs()).length, count + 1, "写法不对时不启动组件");
	assert.deepEqual(["a.PPT", "a.docx", "a.ods", "a.pdf", "a.png", "a.zip", "pptx"].map(isViewable), [
		true,
		true,
		true,
		true,
		false,
		false,
		false,
	]);
});

test("看画面：打不开、崩溃都给原因，取消时结束整棵进程树，后面的照常处理", { timeout: 30_000 }, async (t) => {
	const { view, runs, directory, entries } = await fixture(t);
	await assert.rejects(
		view("加密.docx", { fail: "invalid-document" }),
		/可能加了密码或已经损坏。可以改用 read_text_file/,
	);
	await assert.rejects(view("大.xlsx", { fail: "output-too-large" }, { sheet: "表" }), /请把 range 缩小/);
	await assert.rejects(view("坏.pptx", { crash: true }), /启动不了，可能被安全软件拦下了/);
	assert.deepEqual(
		entries.filter(({ category }) => category === "document-view-failed").map(({ code }) => code),
		["invalid-document", "output-too-large", "unavailable"],
	);
	const controller = new AbortController();
	const stuck = view("卡住.pptx", { hang: true }, {}, controller.signal);
	const next = view("后面.pptx", { pages: 1 });
	let child;
	while (!child) {
		await delay(50);
		child = (await runs()).find((entry) => entry.child)?.child;
	}
	assert(alive(child));
	controller.abort();
	await assert.rejects(stuck, { name: "AbortError" });
	assert.equal((await next).images.length, 1);
	while (alive(child)) await delay(20);
	assert.deepEqual(await readdir(directory), []);
});

test("看画面：组件卡住不收尾时到点结束，不留进程与临时文件", { timeout: 30_000 }, async (t) => {
	const { view, runs, directory } = await fixture(t, { timeout: 1000 });
	await assert.rejects(view("卡住.pptx", { hang: true }), /转成图片超时，没有完成。可以改用 read_text_file/);
	const { child } = (await runs()).find((entry) => entry.child);
	while (alive(child)) await delay(20);
	assert.deepEqual(await readdir(directory), []);
});

test("看画面：写副本时就取消，不启动组件也不留副本", { timeout: 30_000 }, async (t) => {
	const { view, runs, directory, log } = await fixture(t);
	const controller = new AbortController();
	// 末尾补空格，副本足够大，取消时还没写完；真启动了组件会留下记录。
	const bytes = Buffer.concat([Buffer.from(JSON.stringify({ log, pages: 3 })), Buffer.alloc(100 * 1024 * 1024, " ")]);
	const pending = view("大.pptx", {}, { bytes }, controller.signal);
	pending.catch(() => {});
	while (!(await readdir(directory)).length) await delay(1);
	controller.abort();
	await assert.rejects(pending, { name: "AbortError" });
	assert.deepEqual(await readdir(directory), []);
	await assert.rejects(runs(), { code: "ENOENT" });
});

test("看画面：一次只处理一份，轮到时才取组件，退出时等正在进行的收好尾", { timeout: 30_000 }, async (t) => {
	const { view, runs, viewer, directory, engine } = await fixture(t);
	await Promise.all([view("甲.pptx", { pages: 3, delay: 200 }), view("乙.pptx", { pages: 3, delay: 200 })]);
	const order = (await runs()).map((entry) => (entry.start ? "开始" : "结束"));
	assert.deepEqual(order, ["开始", "结束", "开始", "结束"]);
	// 排队期间插件被停用：轮到时不再启动。
	let enabled = true;
	const lookup = () => {
		if (!enabled) throw new Error("插件已停用");
		return engine;
	};
	const running = view("丙.pptx", { pages: 3, delay: 200 }, { engine: lookup });
	const queued = view("丁.pptx", { pages: 3 }, { engine: lookup });
	queued.catch(() => {});
	while ((await runs()).length < 5) await delay(10);
	enabled = false;
	assert.equal((await running).images.length, 3);
	await assert.rejects(queued, /插件已停用/);
	assert.equal((await runs()).length, 6);

	const stuck = view("卡住.pptx", { hang: true });
	const later = view("后面.pptx", { pages: 1 });
	for (const pending of [stuck, later]) pending.catch(() => {});
	let child;
	while (!child) {
		await delay(20);
		child = (await runs()).find((entry) => entry.child)?.child;
	}
	await viewer.close();
	assert.deepEqual(await readdir(directory), [], "等到副本删掉才算收好尾");
	await assert.rejects(stuck, { name: "AbortError" });
	await assert.rejects(later, { name: "AbortError" });
	while (alive(child)) await delay(20);
	assert.equal(viewer.close(), undefined, "没有要收尾的");
});
