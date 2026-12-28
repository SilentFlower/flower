import { appendFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { logRecord } from "./run-log.mjs";

const sessionPattern = /^[\w-]{1,80}$/;

/**
 * 每条对话的模型调用记录：当时的版本、模型、档位、权限、工具与技能，以及每次调用怎么结束的。随会话保存与删除。
 * 运行日志只留 7 天，对话快照又不存失败轮次的消息，查旧问题靠这一份。不记系统提示与发出的内容。
 * 只追加、按会话串行写；任何文件错误都静默，记录失败不能影响对话。
 * @param {{directory: string, home?: string, now?: () => number}} options 会话目录、主目录（脱敏用）与可替换的时钟
 * @returns {{setup: Function, add: Function, copy: Function, remove: Function, flush: Function}} 记录入口
 */
export function createSessionTrace({ directory, home, now = Date.now }) {
	const folder = join(directory, "trace");
	const pathOf = (id) => join(folder, `${id}.jsonl`);
	// 会话 → 上次写下的配置；应用重启后重新写一次，版本变化就在那时出现。
	const written = new Map();
	const writes = new Map();
	const removed = new Set();

	function queue(id, task) {
		const next = (writes.get(id) ?? Promise.resolve()).then(() => !removed.has(id) && task()).catch(() => {});
		writes.set(id, next);
		void next.then(() => {
			if (writes.get(id) === next) writes.delete(id);
		});
		return next;
	}

	/** 排队追加一行。@param {string} id 会话 @param {object} line 内容 @returns {void} */
	function append(id, line) {
		if (!sessionPattern.test(id) || removed.has(id)) return;
		void queue(id, async () => {
			await mkdir(folder, { recursive: true, mode: 0o700 });
			await appendFile(pathOf(id), `${JSON.stringify(line)}\n`, { mode: 0o600 });
		});
	}

	return {
		/**
		 * 记下这条对话此刻的配置，与上次相同时不写。
		 * @param {string} id 会话 ID
		 * @param {object} facts 版本、服务、模型、接口、档位、权限档、工具名与技能名
		 * @returns {void}
		 */
		setup(id, facts) {
			const key = JSON.stringify(facts);
			if (written.get(id) === key) return;
			written.set(id, key);
			append(id, { t: new Date(now()).toISOString(), setup: facts });
		},
		/**
		 * 记一次模型调用的经过，字段按运行日志的白名单整理。
		 * @param {string} id 会话 ID
		 * @param {object} entry 运行日志条目，带 request（请求 ID）与 stop（停止原因）
		 * @returns {void}
		 */
		add(id, entry) {
			append(id, logRecord(entry, now(), home));
		},
		/**
		 * 分叉会话时带上保留轮次的记录。
		 * @param {string} source 原会话 ID @param {string} target 新会话 ID @param {string[]} requestIds 保留的请求
		 * @returns {Promise<void>} 写完
		 */
		async copy(source, target, requestIds) {
			if (![source, target].every((id) => sessionPattern.test(id))) return;
			await writes.get(source);
			const kept = new Set(requestIds);
			await queue(target, async () => {
				const lines = (await readFile(pathOf(source), "utf8")).split("\n").filter((line) => {
					try {
						const { setup, request } = JSON.parse(line);
						return setup || kept.has(request);
					} catch {
						return false;
					}
				});
				if (lines.length) await writeFile(pathOf(target), `${lines.join("\n")}\n`, { mode: 0o600 });
			});
		},
		/** 随会话删除，之后到达的记录丢弃。@param {string[]} ids 会话 ID @returns {Promise<void>} 删除完成 */
		async remove(ids) {
			for (const id of ids) {
				if (!sessionPattern.test(id)) continue;
				removed.add(id);
				written.delete(id);
				await writes.get(id);
				await rm(pathOf(id), { force: true });
			}
		},
		/** 等待已排队的写入完成。@returns {Promise<void>} */
		async flush() {
			await Promise.all(writes.values());
		},
	};
}
