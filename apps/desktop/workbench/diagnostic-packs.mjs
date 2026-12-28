import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";

const timeout = 3 * 60_000;
/** 停下子进程后最多等它这么久退出，再去删它写了一半的文件。 */
const exitWait = 5000;
const stopped = "已停止准备诊断包。";
const crashed = "没有导出成功，请重试。";

/**
 * 诊断包的主进程一侧：每件活开一个子进程，做完就结束；同时只做一件，新的来了停下旧的。
 * 准备好的文件夹只留最近一份，用户预览与保存的是同一份。
 * @param {{directory: string, fork: (path: URL) => object, limit?: number}} options 放准备好的文件夹的目录、启动子进程，以及一件活的时间上限（测试可调低）
 * @returns {{contents: Function, prepare: Function, folder: Function, save: Function, discard: Function, close: Function}} 操作入口
 */
export function createDiagnosticPacks({ directory, fork, limit = timeout }) {
	let running;
	let current;
	// 每次重新准备或清理加一：途中被作废的那次准备据此停手，不再留下文件夹。
	let generation = 0;
	// 已经叫停的子进程都退出了；清理排在它后面，免得边删边写。
	let exits = Promise.resolve();
	let cleaning = Promise.resolve();
	let sweeping = 0;
	// 正在压缩的临时文件：在用户选的目录里，不随文件夹一起删。
	let zipping;

	/** 在子进程里做一件活。@param {string} method 名称 @param {object} args 参数 @returns {Promise<object>} 结果 */
	function run(method, args) {
		running?.(stopped);
		const child = fork(new URL("./diagnostic-host.mjs", import.meta.url));
		const exited = new Promise((resolve) => child.on("exit", resolve));
		return new Promise((resolve, reject) => {
			let ended = false;
			const end = (settle, value) => {
				if (ended) return;
				ended = true;
				clearTimeout(timer);
				if (running === stop) running = undefined;
				child.kill();
				let wait;
				const late = new Promise((done) => {
					wait = setTimeout(done, exitWait);
				});
				exits = Promise.all([exits, Promise.race([exited, late]).then(() => clearTimeout(wait))]);
				settle(value);
			};
			const stop = (message) => end(reject, new Error(message));
			const timer = setTimeout(() => stop("准备诊断包超时，可以不带附件再试。"), limit);
			running = stop;
			child.on("message", ({ result, error }) => (error === undefined ? end(resolve, result) : stop(error)));
			child.on("exit", () => stop(crashed));
			child.postMessage({ id: 1, method, args });
		});
	}

	/** 等叫停的子进程退出后删除，按先后一批批来。@param {string[]} paths 文件或文件夹 @returns {Promise<void>} 删完 */
	function sweep(paths) {
		sweeping++;
		cleaning = cleaning
			.then(() => exits)
			.then(() => Promise.allSettled(paths.map((path) => rm(path, { recursive: true, force: true, maxRetries: 3 }))))
			.then(() => {
				sweeping--;
			});
		return cleaning;
	}

	/** 停下正在做的，作废准备到一半的，清掉文件夹（含上次异常退出留下的）与压缩到一半的文件。@returns {Promise<void>} 清完 */
	function discard() {
		generation++;
		running?.(stopped);
		current = undefined;
		return sweep(zipping ? [directory, zipping] : [directory]);
	}

	const folder = (id) => {
		if (!current || current.id !== id) throw new Error("诊断包已经清理，请重新准备。");
		return current.folder;
	};
	return {
		/** 弹窗要显示的数量与大小。@param {object} job 见 packContents @returns {Promise<object>} 内容 */
		contents: (job) => run("contents", job),
		/**
		 * 准备一份脱敏后的文件夹，替换上一份。收集数据的途中被清理或被新的一次替换时停手。
		 * @param {() => Promise<object>} collect 收集要写的数据，见 preparePack，不含 folder
		 * @returns {Promise<{id: string, files: object[], omitted: string[]}>} 编号、文件清单与省略了什么
		 */
		async prepare(collect) {
			const cleared = discard();
			const own = generation;
			const check = () => {
				if (own !== generation) throw new Error(stopped);
			};
			await cleared;
			check();
			const job = await collect();
			check();
			const id = randomUUID();
			const path = join(directory, id);
			try {
				const result = await run("prepare", { ...job, folder: path });
				check();
				current = { id, folder: path };
				return { id, ...result };
			} catch (error) {
				// 超时、出错时写了一半的也有对话内容；已被作废的那次由作废它的一方清理。
				if (own === generation) await discard();
				throw error;
			}
		},
		/** 准备好的文件夹。@param {string} id 编号 @returns {string} 路径，已清理时抛错 */
		folder,
		/**
		 * 压缩到目标路径：先写同目录的临时文件再换名；中途停下时子进程来不及删，由这里等它退出后删。
		 * @param {string} id 编号 @param {string} target 目标 @returns {Promise<{size: number}>} 大小
		 */
		async save(id, target) {
			const source = folder(id);
			const temporary = `${target}.${randomUUID()}.tmp`;
			zipping = temporary;
			try {
				return await run("zip", { folder: source, target, temporary });
			} catch (error) {
				await sweep([temporary]);
				throw error;
			} finally {
				if (zipping === temporary) zipping = undefined;
			}
		},
		discard,
		/** 应用退出时停下并清理，刚取消的还没删完也等它；没有要收尾的返回 undefined。@returns {Promise<void> | undefined} 清完 */
		close() {
			if (running || current || sweeping) return discard();
			// 还在收集数据的那次也不再往下走。
			generation++;
		},
	};
}
