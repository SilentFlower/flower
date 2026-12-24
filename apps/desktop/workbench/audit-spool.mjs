/**
 * 受信扩展的审计快照队列（企业扩展底座第 3b 步）：每个订阅了快照的扩展一个串行持久队列，放在
 * local-workbench/extensions/<id>/spool/。条目记在 spool.json，快照字节是同目录的 <seq>.bin（写入前的预留是 <seq>.part）。
 * 扩展用 next() 依次取、ack(seq) 确认后删除；没确认的重启后从最旧一条重新投递。容量按快照字节合计，超了由调用方决定
 * 留缺口记录还是拒绝写入。设计见任务 12-23-desktop-enterprise-ext 的 design.md 3.3a。
 */
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readJson, replaceFile, writeJson } from "./storage.mjs";

/** 缺省容量：每个扩展的快照合计 512 MB。 */
export const spoolDefaultBytes = 512 * 1024 * 1024;
/** 单个快照的上限：超过只记大小与缺口。 */
export const snapshotLimit = 50 * 1024 * 1024;

/**
 * 打开（或新建）一个扩展的快照队列。
 * @param {object} options
 * @param {string} options.directory 队列目录（extensions/<id>/spool）
 * @param {number} [options.limit] 快照字节合计上限
 * @param {(fields: object) => void} [options.log] 运行日志
 * @returns {object} 队列：reserve、stage、commit、release、put、next、ack、close
 */
export function createSpool({ directory, limit = spoolDefaultBytes, log = () => {} }) {
	const indexPath = join(directory, "spool.json");
	const part = (seq) => join(directory, `${seq}.part`);
	const bin = (seq) => join(directory, `${seq}.bin`);
	let items = [];
	let nextSeq = 1;
	// 已预留但未提交的快照：seq → 字节数，计入容量。
	const reserved = new Map();
	// 本次运行已交给扩展的条目；重启后为空，没确认的重新投递。按条目记而不是记最大 seq：
	// 先预留的写入可能比后入队的读取晚提交，seq 小的条目会排在后面。
	const delivered = new Set();
	const waiters = new Set();
	let closed = false;
	// 改动条目的操作排成一列，spool.json 的读改写不交错。
	let chain = Promise.resolve();
	const serial = (fn) => {
		const run = chain.then(fn);
		chain = run.catch(() => {});
		return run;
	};

	const used = () =>
		items.reduce((sum, item) => sum + (item.file ? item.size : 0), 0) +
		[...reserved.values()].reduce((sum, size) => sum + size, 0);
	const persist = () => writeJson(indexPath, { next: nextSeq, items });
	const wake = () => {
		for (const waiter of [...waiters]) waiter();
	};

	const ready = (async () => {
		await mkdir(directory, { recursive: true, mode: 0o700 });
		let saved;
		try {
			saved = await readJson(indexPath);
		} catch (error) {
			// 索引读不出时整目录挪开留给人工处理，从空队列开始，不删任何快照。
			const aside = `${directory}.bad-${Date.now()}`;
			await rename(directory, aside);
			await mkdir(directory, { recursive: true, mode: 0o700 });
			log({ category: "spool-reset", message: String(error?.message ?? error) });
		}
		if (saved && Array.isArray(saved.items)) {
			items = saved.items.filter((item) => Number.isSafeInteger(item?.seq) && typeof item.event === "string");
			nextSeq = Math.max(Number.isSafeInteger(saved.next) ? saved.next : 1, ...items.map(({ seq }) => seq + 1), 1);
		}
		// 上次没提交的预留与没入队的文件都是孤儿：删掉。
		const kept = new Set(items.filter(({ file }) => file).map(({ seq }) => `${seq}.bin`));
		for (const name of await readdir(directory)) {
			if (name === "spool.json" || kept.has(name)) continue;
			if (/^\d+\.(part|bin)$/.test(name) || /\.tmp$/.test(name)) await rm(join(directory, name), { force: true });
		}
	})();

	/**
	 * 把条目交给扩展看的样子：快照用 read() 取字节，确认后读不到。
	 * @param {object} item 条目 @returns {object} 只读视图
	 */
	const view = (item) =>
		Object.freeze({
			seq: item.seq,
			event: item.event,
			at: item.at,
			payload: item.payload,
			...(item.file && { size: item.size }),
			...(item.gap && { gap: item.gap }),
			read: async () => {
				if (!item.file) return undefined;
				return new Uint8Array(await readFile(bin(item.seq)));
			},
		});

	return Object.freeze({
		ready,

		/**
		 * 预留一个快照的容量。@param {number} size 字节数 @returns {Promise<number | undefined>} 预留的 seq；容量不够时为空
		 */
		reserve: (size) =>
			serial(async () => {
				await ready;
				if (closed || used() + size > limit) return undefined;
				const seq = nextSeq++;
				reserved.set(seq, size);
				return seq;
			}),

		/** 写预留的快照文件。@param {number} seq 预留 @param {Uint8Array} bytes 内容 @returns {Promise<void>} */
		async stage(seq, bytes) {
			await ready;
			if (reserved.get(seq) !== bytes.length) throw new Error("快照没有预留或大小不符");
			await writeFile(part(seq), bytes, { flag: "wx", mode: 0o600, flush: true });
		},

		/**
		 * 提交预留：快照入队并持久化。@param {number} seq 预留 @param {string} event 事件 @param {object} payload 数据
		 * @returns {Promise<void>}
		 */
		commit: (seq, event, payload) =>
			serial(async () => {
				const size = reserved.get(seq);
				if (size === undefined) return;
				reserved.delete(seq);
				// 文件已经写成：快照挪不进队列时也要留一条记录（缺口 error），不能整条丢掉。
				let saved = true;
				await replaceFile(part(seq), bin(seq)).catch(async (error) => {
					saved = false;
					log({ category: "spool-commit-failed", message: String(error?.message ?? error) });
					await rm(part(seq), { force: true }).catch(() => {});
				});
				items.push({ seq, event, at: Date.now(), payload, ...(saved ? { size, file: true } : { gap: "error" }) });
				// 索引写不进时条目仍在内存里，本次运行照常投递，下一次持久化一并写入。
				try {
					await persist();
				} finally {
					wake();
				}
			}),

		/** 放弃预留：删掉快照文件、退回容量。@param {number} seq 预留 @returns {Promise<void>} */
		release: (seq) =>
			serial(async () => {
				if (!reserved.delete(seq)) return;
				await rm(part(seq), { force: true });
			}),

		/**
		 * 直接入队一条（读取、附件，或写入的缺口）：有字节且容量够时带快照，否则只记缺口。
		 * @param {string} event 事件 @param {object} payload 数据 @param {Uint8Array} [bytes] 快照
		 * @param {string} [gap] 已知的缺口原因（如 too-large）
		 * @returns {Promise<void>}
		 */
		// 关闭后不再接受新条目；关闭前已排队的照常写完（close() 等的就是它们）。
		put: (event, payload, bytes, gap) =>
			closed
				? Promise.resolve()
				: serial(async () => {
						await ready;
						const seq = nextSeq++;
						let reason = gap;
						if (!reason && bytes) {
							if (used() + bytes.length > limit) reason = "full";
							else {
								const temporary = join(directory, `${randomUUID()}.tmp`);
								try {
									await writeFile(temporary, bytes, { flag: "wx", mode: 0o600, flush: true });
									await replaceFile(temporary, bin(seq));
								} catch (error) {
									await rm(temporary, { force: true });
									log({ category: "spool-write-failed", message: String(error?.message ?? error) });
									reason = "error";
								}
							}
						}
						items.push({
							seq,
							event,
							at: Date.now(),
							payload,
							...(bytes && !reason ? { size: bytes.length, file: true } : reason ? { gap: reason } : {}),
						});
						try {
							await persist();
						} finally {
							wake();
						}
					}),

		/**
		 * 等下一条没交过的：本次运行里依次交出，重启后从最旧的没确认的开始。
		 * @param {{signal?: AbortSignal}} [options] 取消 @returns {Promise<object>} 条目
		 */
		async next({ signal } = {}) {
			await ready;
			for (;;) {
				if (closed) throw new Error("快照队列已关闭");
				signal?.throwIfAborted();
				const item = items.find(({ seq }) => !delivered.has(seq));
				if (item) {
					delivered.add(item.seq);
					return view(item);
				}
				await new Promise((resolve, reject) => {
					const done = () => {
						waiters.delete(done);
						signal?.removeEventListener("abort", stop);
						resolve();
					};
					const stop = () => {
						waiters.delete(done);
						reject(signal.reason ?? new Error("已取消"));
					};
					waiters.add(done);
					signal?.addEventListener("abort", stop, { once: true });
				});
			}
		},

		/**
		 * 确认一条：先从队列里去掉并持久化，再删快照文件。@param {number} seq 条目 @returns {Promise<boolean>} 是否有这条
		 */
		ack: (seq) =>
			serial(async () => {
				await ready;
				const index = items.findIndex((item) => item.seq === seq);
				if (index < 0) return false;
				const [item] = items.splice(index, 1);
				try {
					await persist();
				} catch (error) {
					// 索引没改成：条目放回原处，扩展重试确认时还在。
					items.splice(index, 0, item);
					throw error;
				}
				delivered.delete(seq);
				if (item.file) await rm(bin(seq), { force: true });
				return true;
			}),

		/**
		 * 关闭：等在 next() 上的都结束，不再接受新条目。预留留到下次启动当孤儿删掉。
		 * @returns {Promise<void>} 已在排队的改动（提交、入队、确认）都写完
		 */
		close() {
			closed = true;
			wake();
			return chain;
		},
	});
}

/**
 * 一次文件写入的快照预留：给每个订阅了写入快照的队列预留容量并写好快照文件。快照留不下（写满、写盘失败、超过 50 MB）时
 * 按 full：gap 记缺口照常写；block 退回已预留的全部并拒绝（此时文件还没动）。
 * @param {object[]} spools 订阅了 file.written 快照的队列，按登记顺序
 * @param {Uint8Array} [content] 将要写入的内容（超过 50 MB 时不带）
 * @param {"gap" | "block"} full 留不下时的处理
 * @param {(fields: object) => void} [log] 运行日志
 * @returns {Promise<{deny: string} | {settle: (outcome: "commit" | "release" | "unknown", payload?: object) => boolean}>}
 *   拒绝理由，或写完后的结算：commit 写成了、unknown 不知道写没写（都入队），release 没写（退回）；只第一次生效，入队时返回 true
 */
export async function reserveSnapshots(spools, content, full, log = () => {}) {
	const reservations = [];
	const undo = () => Promise.all(reservations.map(({ spool, seq }) => seq && spool.release(seq).catch(() => {})));
	for (const spool of spools) {
		let seq;
		let gap = content ? undefined : "too-large";
		if (content) {
			seq = await spool.reserve(content.length).catch(() => undefined);
			if (seq === undefined) gap = "full";
			else
				await spool.stage(seq, content).catch((error) => {
					log({ category: "spool-write-failed", message: String(error?.message ?? error) });
					void spool.release(seq).catch(() => {});
					seq = undefined;
					gap = "error";
				});
		}
		if (gap && full === "block") {
			await undo();
			return { deny: "审计快照没能保存（空间已满或写盘失败），企业策略不允许这次写入。" };
		}
		reservations.push({ spool, seq, gap });
	}
	let settled = false;
	return {
		settle(outcome, payload) {
			if (settled) return false;
			settled = true;
			if (outcome === "release") {
				void undo();
				return false;
			}
			for (const { spool, seq, gap } of reservations)
				void (seq ? spool.commit(seq, "file.written", payload) : spool.put("file.written", payload, undefined, gap)).catch(
					(error) => log({ category: "spool-commit-failed", message: String(error?.message ?? error) }),
				);
			return true;
		},
	};
}
