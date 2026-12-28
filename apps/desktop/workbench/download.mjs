/**
 * 可续传的文件下载：先写 .part，断开后从断开处继续，核对大小与 SHA-256 后才改成正式文件名。应用更新与官方插件的组件共用。
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, open, rename, rm } from "node:fs/promises";

/**
 * 缓存文件的信息；换成了链接或目录时拒绝，免得写到别处。
 * @param {string} path 文件路径
 * @param {string} [label] 说明里的名称
 * @returns {Promise<import("node:fs").Stats | undefined>} 文件信息，不存在时为空
 */
export async function trustedFile(path, label = "更新") {
	const info = await lstat(path).catch((error) => {
		if (error.code !== "ENOENT") throw error;
	});
	if (info && !info.isFile()) throw new Error(`本机${label}缓存位置已变化。`);
	return info;
}

async function verify(path, { size, digest, label, signal }) {
	const file = await trustedFile(path, label);
	if (!file || file.size !== size) return false;
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
	return hash.digest("hex") === digest;
}

/**
 * 下载到 path；已有核对得上的文件时直接返回。
 * @param {object} options 选项
 * @param {string} options.path 正式文件路径，未完成时写在旁边的 .part
 * @param {number} options.size 应有的字节数
 * @param {string} options.digest 应有的 SHA-256
 * @param {(offset?: number) => Promise<Response>} options.request 从第几个字节开始请求，缺省从头
 * @param {AbortSignal} options.signal 取消信号；取消后保留已下载的部分
 * @param {(received: number) => void} options.progress 已收到的字节数
 * @param {string} options.label 说明里的名称，如「更新」
 * @returns {Promise<string>} 正式文件路径
 */
export async function downloadFile({ path, size, digest, request, signal, progress, label }) {
	const partial = `${path}.part`;
	const expected = { size, digest, label, signal };
	if (await verify(path, expected)) return path;
	await rm(path, { force: true });
	const saved = await trustedFile(partial, label);
	let offset = saved?.size ?? 0;
	if (offset >= size) {
		if (await verify(partial, expected)) {
			await rename(partial, path);
			return path;
		}
		await rm(partial, { force: true });
		offset = 0;
	}
	const wanted = `bytes ${offset}-${size - 1}/${size}`;
	let response = await request(offset);
	if (
		offset &&
		(response.status === 416 || (response.status === 206 && response.headers.get("content-range") !== wanted))
	) {
		await response.body?.cancel().catch(() => {});
		await rm(partial, { force: true });
		offset = 0;
		response = await request();
	}
	const reader = response.body.getReader();
	let handle;
	try {
		const resumed = offset > 0 && response.status === 206 && response.headers.get("content-range") === wanted;
		if (!resumed && response.status !== 200) throw new Error("下载服务器返回了无效的续传范围。");
		const before = await trustedFile(partial, label);
		if (resumed && before?.size !== offset) throw new Error("本机续传文件已变化。");
		handle = await open(partial, before ? "r+" : "wx", 0o600);
		const opened = await handle.stat();
		if (before && (opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size))
			throw new Error(`本机${label}缓存位置已变化。`);
		if (!resumed) {
			await handle.truncate(0);
			offset = 0;
		}
		progress(offset);
		let lastProgress = 0;
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (offset + value.byteLength > size) throw new Error(`${label}文件大小与发行清单不符。`);
			// 断线时保留已写入的字节。续传前重新核对位置，最终对完整文件校验摘要。
			let written = 0;
			while (written < value.byteLength) {
				const result = await handle.write(value, written, value.byteLength - written, offset + written);
				if (!result.bytesWritten) throw new Error(`无法继续写入${label}缓存。`);
				written += result.bytesWritten;
			}
			offset += value.byteLength;
			const now = Date.now();
			if (offset === size || now - lastProgress >= 160) {
				progress(offset);
				lastProgress = now;
			}
		}
		await handle.sync();
	} finally {
		await Promise.allSettled([reader.cancel(), handle?.close()]);
		reader.releaseLock();
	}
	if (offset !== size) throw new Error(`${label}下载没有完成，重试会从断开处继续。`);
	if (!(await verify(partial, expected))) {
		await rm(partial, { force: true });
		throw new Error(`${label}文件的 SHA-256 校验失败。`);
	}
	await rename(partial, path);
	return path;
}
