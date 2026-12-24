import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSpool, reserveSnapshots } from "../workbench/audit-spool.mjs";

async function folder(t) {
	const base = await mkdtemp(join(tmpdir(), "flower-spool-"));
	t.after(() => rm(base, { recursive: true, force: true }));
	return join(base, "spool");
}
const bytes = (text) => new TextEncoder().encode(text);
const text = (data) => new TextDecoder().decode(data);

test("快照队列：预留、写入、提交后按序交出并能读到字节；确认后删掉文件；放弃的预留不入队", async (t) => {
	const directory = await folder(t);
	const spool = createSpool({ directory });
	const first = await spool.reserve(6);
	await assert.rejects(spool.stage(first, bytes("多出来")), /大小不符/);
	await spool.stage(first, bytes("第一"));
	const dropped = await spool.reserve(3);
	await spool.stage(dropped, bytes("丢"));
	await spool.release(dropped);
	await spool.commit(first, "file.written", { path: "/a.txt" });
	await spool.put("file.read", { path: "/b.txt" }, bytes("读到的"));
	await spool.put("file.written", { path: "/c.bin" }, undefined, "too-large");

	const one = await spool.next();
	assert.deepEqual(
		[one.seq, one.event, one.payload, one.size, text(await one.read())],
		[first, "file.written", { path: "/a.txt" }, 6, "第一"],
	);
	const two = await spool.next();
	assert.equal(text(await two.read()), "读到的");
	const three = await spool.next();
	assert.deepEqual([three.gap, three.size, await three.read()], ["too-large", undefined, undefined]);
	assert.deepEqual((await readdir(directory)).sort(), [`${first}.bin`, `${two.seq}.bin`, "spool.json"].sort());
	assert.equal(await spool.ack(first), true);
	assert.equal(await spool.ack(first), false, "重复确认无事");
	await assert.rejects(one.read(), { code: "ENOENT" });
	assert.ok(!(await readdir(directory)).includes(`${first}.bin`));
	spool.close();
});

test("容量：快照与预留合计不超过上限，超了预留拿不到、直接入队的记缺口；确认或放弃后腾出", async (t) => {
	const directory = await folder(t);
	const spool = createSpool({ directory, limit: 10 });
	const held = await spool.reserve(8);
	assert.equal(await spool.reserve(5), undefined);
	await spool.put("file.read", { n: 1 }, bytes("12345"));
	await spool.release(held);
	const seq = await spool.reserve(5);
	assert.ok(seq);
	await spool.stage(seq, bytes("12345"));
	await spool.commit(seq, "file.written", { n: 2 });
	const full = await spool.next();
	assert.deepEqual([full.payload, full.gap], [{ n: 1 }, "full"]);
	const kept = await spool.next();
	assert.equal(kept.size, 5);
	assert.equal(await spool.reserve(6), undefined);
	await spool.ack(kept.seq);
	assert.ok(await spool.reserve(6));
	spool.close();
});

test("重启：没确认的从最旧一条重新投递；没提交的预留与不在队列里的文件删掉；等待可取消", async (t) => {
	const directory = await folder(t);
	let spool = createSpool({ directory });
	await spool.put("file.written", { n: 1 }, bytes("一"));
	await spool.put("file.written", { n: 2 }, bytes("二"));
	const pending = await spool.reserve(1);
	await spool.stage(pending, bytes("x"));
	assert.equal((await spool.next()).payload.n, 1);
	spool.close();
	await writeFile(join(directory, "99.bin"), "孤儿");

	spool = createSpool({ directory });
	await spool.ready;
	assert.ok(!(await readdir(directory)).some((name) => name.endsWith(".part") || name === "99.bin"));
	const again = await spool.next();
	assert.deepEqual([again.payload.n, text(await again.read())], [1, "一"]);
	await spool.ack(again.seq);
	assert.equal((await spool.next()).payload.n, 2);
	// 没有新条目时等着：新入队的交出；取消时以取消结束。
	const waiting = spool.next();
	await spool.put("attachment.added", { n: 3 }, bytes("三"));
	assert.equal((await waiting).payload.n, 3);
	const controller = new AbortController();
	const stopped = spool.next({ signal: controller.signal });
	controller.abort(new Error("停"));
	await assert.rejects(stopped, /停/);
	const closing = spool.next();
	spool.close();
	await assert.rejects(closing, /已关闭/);
	assert.ok((await spool.reserve(1)) === undefined, "关闭后不再预留");
});

test("索引读不出：整个目录挪开留给人工处理，从空队列开始", async (t) => {
	const directory = await folder(t);
	const spool = createSpool({ directory });
	await spool.put("file.written", { n: 1 }, bytes("一"));
	spool.close();
	await writeFile(join(directory, "spool.json"), "{坏");
	const fresh = createSpool({ directory });
	await fresh.ready;
	assert.deepEqual(await readdir(directory), []);
	const parent = join(directory, "..");
	const aside = (await readdir(parent)).find((name) => name.startsWith("spool.bad-"));
	assert.ok(aside, "旧目录挪到一边");
	assert.ok((await readdir(join(parent, aside))).includes("1.bin"), "快照原样保留");
	fresh.close();
});

test("写入的快照预留：每个队列各自预留；写满时 gap 记缺口照常写、block 退回全部并拒绝；放弃退回；结算只第一次生效", async (t) => {
	const base = await folder(t);
	const roomy = createSpool({ directory: `${base}-a` });
	const tight = createSpool({ directory: `${base}-b`, limit: 4 });
	t.after(async () => {
		roomy.close();
		tight.close();
		await rm(`${base}-a`, { recursive: true, force: true });
		await rm(`${base}-b`, { recursive: true, force: true });
	});
	const content = bytes("五个字节");

	// gap：放得下的留快照，放不下的记缺口；提交后各自入队。
	const kept = await reserveSnapshots([roomy, tight], content, "gap");
	assert.equal(kept.settle("commit", { path: "/a" }), true);
	assert.equal(kept.settle("commit", { path: "/a" }), false, "只结算一次");
	const [snap, gap] = [await roomy.next(), await tight.next()];
	assert.equal(text(await snap.read()), "五个字节");
	assert.deepEqual([gap.payload, gap.gap], [{ path: "/a" }, "full"]);

	// block：任一放不下就拒绝，已经预留的退回（不留 .part）。
	const blocked = await reserveSnapshots([roomy, tight], content, "block");
	assert.match(blocked.deny, /企业策略不允许这次写入/);
	await roomy.ready;
	assert.ok(!(await readdir(`${base}-a`)).some((name) => name.endsWith(".part")));

	// 放弃：快照退回，不入队；超过 50 MB（不带内容）时记 too-large，block 下同样拒绝。
	const dropped = await reserveSnapshots([roomy], content, "gap");
	assert.equal(dropped.settle("release"), false);
	const large = await reserveSnapshots([roomy], undefined, "gap");
	assert.equal(large.settle("unknown", { path: "/big", unconfirmed: true }), true);
	const next = await roomy.next();
	assert.deepEqual([next.payload, next.gap], [{ path: "/big", unconfirmed: true }, "too-large"]);
	assert.match((await reserveSnapshots([roomy], undefined, "block")).deny, /不允许/);
	await roomy.ack(-1); // 排在放弃之后的空操作：等退回做完
	assert.ok(!(await readdir(`${base}-a`)).some((name) => name.endsWith(".part")), "放弃的预留已删");
});

test("乱序提交不漏投：先预留的写入晚于后入队的条目提交时照样交出，重启后也不跳过；提交时快照挪不进队列记缺口；确认没写进索引时条目放回", async (t) => {
	const directory = await folder(t);
	let spool = createSpool({ directory });
	const early = await spool.reserve(3);
	await spool.stage(early, bytes("早"));
	await spool.put("file.read", { n: "后入队" }, bytes("后"));
	const later = await spool.next();
	assert.equal(later.payload.n, "后入队");
	await spool.commit(early, "file.written", { n: "先预留" });
	assert.equal((await spool.next()).payload.n, "先预留", "seq 小但提交晚的照样交出");
	await spool.ack(later.seq);
	spool.close();
	spool = createSpool({ directory });
	assert.equal((await spool.next()).payload.n, "先预留", "重启后没确认的照样交出");

	// 快照文件在提交前没了（如被杀毒软件挪走）：条目仍入队，记缺口 error。
	const lost = await spool.reserve(3);
	await spool.stage(lost, bytes("丢"));
	await rm(join(directory, `${lost}.part`));
	await spool.commit(lost, "file.written", { n: "丢了快照" });
	const gap = await spool.next();
	assert.deepEqual([gap.payload.n, gap.gap, gap.size], ["丢了快照", "error", undefined]);

	// 确认时索引写不进（spool.json 被占成目录）：确认报错，条目还在，恢复后再确认成功。
	await rm(join(directory, "spool.json"));
	await mkdir(join(directory, "spool.json", "占位"), { recursive: true });
	await assert.rejects(spool.ack(gap.seq));
	await rm(join(directory, "spool.json"), { recursive: true });
	assert.equal(await spool.ack(gap.seq), true, "条目放回了，可以再确认");
	await spool.close();
});

test("关闭前已排队的条目照常写完：连续入队后立刻关闭，重启后都在；关闭后再入队的不收", async (t) => {
	const directory = await folder(t);
	const spool = createSpool({ directory });
	void spool.put("file.read", { n: 1 }, bytes("一"));
	void spool.put("attachment.added", { n: 2 }, bytes("二"));
	await spool.close();
	await spool.put("file.read", { n: 3 }, bytes("三"));
	const reopened = createSpool({ directory });
	assert.deepEqual([(await reopened.next()).payload.n, (await reopened.next()).payload.n], [1, 2]);
	const index = JSON.parse(await readFile(join(directory, "spool.json"), "utf8"));
	assert.deepEqual(
		index.items.map(({ payload }) => payload.n),
		[1, 2],
		"关闭后入队的没有收",
	);
	await reopened.close();
});
