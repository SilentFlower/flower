import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { changelogLimit } from "./changelog.mjs";
import { newerVersion, versionPattern } from "./desktop-version.mjs";
import { downloadFile, trustedFile } from "./download.mjs";
import { findPortableInstallation, stagePortableVersion, startPortableUpdate } from "./portable-update-install.mjs";
import { readJson, writeJson } from "./storage.mjs";

const releases = "https://github.com/SilentFlower/flower/releases/download/";
const releaseRoot = `${releases}flower-desktop-stable/`;
const betaRoot = `${releases}flower-desktop-beta/`;
const manifestName = "flower-desktop-update.json";
const changelogName = "flower-desktop-changelog.json";
const assetHosts = new Set(["release-assets.githubusercontent.com", "objects.githubusercontent.com"]);
const digestPattern = /^[a-f\d]{64}$/;
const maxArchive = 1024 ** 3;
const maxManifest = 32 * 1024;
const product = "Flower Desktop";
const windowsPlatform = "win32-x64";
// 企业频道的平台：Windows 读策略里的清单地址本身，Mac 读同目录下按平台命名的清单（策略只写一个地址）。
const enterprisePlatforms = new Set([windowsPlatform, "darwin-arm64", "darwin-x64"]);
/** 频道对应的平台，只有企业 Mac 频道写明。@param {{platform?: string}} config 频道 @returns {string} 平台 */
const platformOf = (config) => config.platform ?? windowsPlatform;
const networkError = "暂时无法连接更新频道。可继续使用当前版本，稍后重试。";

/** 从包内配置确定更新频道。正式包使用固定的 GitHub Release；企业包用策略里的 https 清单地址（只认同源制品与跳转）。
 * @param config 构建写入应用包内的配置，或企业策略给出的 { id: "enterprise", manifestUrl, betaManifestUrl?, appId, platform? }
 *   （platform 缺省 win32-x64；darwin-arm64、darwin-x64 读同目录的 flower-desktop-update-<平台>.json）
 * @returns 频道、稳定版清单地址 url、测试版清单地址 beta（企业没配时没有）与更新日志地址 changelog
 *   （企业频道另带应用标识与平台，清单与更新包都要对得上）。测试版与稳定版是同一个包，只是读的清单不同
 */
export function desktopUpdateChannel(config = { id: "stable" }) {
	if (config?.id === "stable")
		return {
			id: "stable",
			url: new URL(manifestName, releaseRoot),
			beta: new URL(manifestName, betaRoot),
			changelog: new URL(changelogName, releaseRoot),
		};
	const platform = config?.platform ?? windowsPlatform;
	if (
		config?.id === "enterprise" &&
		typeof config.manifestUrl === "string" &&
		typeof config.appId === "string" &&
		config.appId &&
		enterprisePlatforms.has(platform)
	) {
		/** 企业策略里的清单地址；Mac 换成同目录下按芯片命名的那份。 */
		const manifest = (address) => {
			const url = URL.parse(address);
			if (
				url?.protocol !== "https:" ||
				!url.pathname.endsWith(`/${manifestName}`) ||
				url.username ||
				url.password ||
				url.search ||
				url.hash
			)
				return undefined;
			return platform === windowsPlatform ? url : new URL(`flower-desktop-update-${platform}.json`, url);
		};
		const url = manifest(config.manifestUrl);
		const beta = config.betaManifestUrl === undefined ? undefined : manifest(config.betaManifestUrl);
		if (url && (beta || config.betaManifestUrl === undefined))
			return {
				id: "enterprise",
				url,
				...(beta && { beta }),
				changelog: new URL(changelogName, url),
				appId: config.appId,
				...(platform !== windowsPlatform && { platform }),
			};
	}
	if (config?.id === "qa" && typeof config.manifestUrl === "string") {
		const url = URL.parse(config.manifestUrl);
		if (
			url?.protocol === "http:" &&
			["127.0.0.1", "[::1]"].includes(url.hostname) &&
			url.port &&
			url.pathname === `/${manifestName}` &&
			!url.username &&
			!url.password &&
			!url.search &&
			!url.hash
		)
			return {
				id: "qa",
				url,
				beta: new URL(`beta/${manifestName}`, url),
				changelog: new URL(changelogName, url),
			};
	}
	throw new Error("安装包的更新频道配置无效。");
}

/** 读取应用包内的频道。旧平铺包缺少此文件时沿用稳定频道。
 * @returns 已绑定发行源的频道
 */
export function bundledUpdateChannel() {
	try {
		const config = JSON.parse(readFileSync(new URL("./update-channel.json", import.meta.url), "utf8"));
		return desktopUpdateChannel(config);
	} catch (problem) {
		if (problem.code === "ENOENT") return desktopUpdateChannel();
		return undefined;
	}
}

/** 将 Electron 的系统代理网络请求接入更新校验，保留逐跳检查和流式下载。
 * @param request Electron 主进程的 net.request
 * @returns 更新下载器使用的请求函数
 */
export function electronReleaseFetch(request) {
	return (url, { headers, signal }) => {
		signal.throwIfAborted();
		return new Promise((resolve, reject) => {
			const connection = request({ url: url.href, method: "GET", redirect: "manual", credentials: "omit" });
			for (const [name, value] of Object.entries(headers)) connection.setHeader(name, value);
			let incoming;
			const abort = () => {
				incoming?.destroy(signal.reason);
				connection.abort();
				reject(signal.reason);
			};
			connection.once("error", reject);
			connection.once("close", () => signal.removeEventListener("abort", abort));
			connection.once("redirect", (status, _method, location) => {
				// Electron 会取消未同步跟随的跳转。由调用方核对目标后另发一条请求。
				resolve(new Response(null, { status, headers: { location } }));
			});
			connection.once("response", (response) => {
				incoming = response;
				response.once("error", reject);
				const status = response.statusCode;
				const body = [204, 205, 304].includes(status)
					? null
					: Readable.toWeb(response, { strategy: { highWaterMark: 256 * 1024, size: (chunk) => chunk.byteLength } });
				if (!body) response.resume();
				resolve(new Response(body, { status, headers: response.headers }));
			});
			signal.addEventListener("abort", abort, { once: true });
			connection.end();
		});
	};
}

function candidateOf(config, manifest) {
	const version = manifest?.version;
	const platform = platformOf(config);
	if (
		manifest?.product !== product ||
		manifest.platform !== platform ||
		manifest.channel !== config.id ||
		// 企业频道的清单要写明是哪个企业包：同一更新服务上别的企业包或开源版的清单不认。
		(config.id === "enterprise" && manifest.enterprise !== config.appId) ||
		typeof version !== "string" ||
		version !== version.trim() ||
		!versionPattern.test(version) ||
		manifest.download !== `Flower-Desktop-${version}-${platform}.zip` ||
		typeof manifest.sha256 !== "string" ||
		manifest.sha256.length !== 64 ||
		!digestPattern.test(manifest.sha256) ||
		!Number.isSafeInteger(manifest.size) ||
		manifest.size < 22 ||
		manifest.size > maxArchive
	)
		throw new Error("更新清单的产品、版本、平台或制品校验信息无效。");
	const setup = manifest.setup;
	return {
		version,
		channel: config.id,
		// 同版本的安装程序，只在要换安装目录时用；写得不对就当没有，照常用更新包。
		...(typeof setup?.download === "string" &&
			/^[^\\/:?#%]{1,120}\.exe$/.test(setup.download) &&
			digestPattern.test(setup.sha256) &&
			Number.isSafeInteger(setup.size) &&
			setup.size > 0 &&
			setup.size <= maxArchive && {
				setup: { download: setup.download, digest: setup.sha256, size: setup.size },
			}),
		...(config.id === "enterprise" && { enterprise: config.appId }),
		download: manifest.download,
		digest: manifest.sha256,
		size: manifest.size,
		notes: typeof manifest.notes === "string" ? manifest.notes.slice(0, 4000) : "",
	};
}

/** 这个候选要下载的文件：平常是更新包，要换安装目录时是安装程序。@param {object} candidate 候选 @returns {{download: string, digest: string, size: number}} 文件 */
const fileOf = (candidate) => candidate.installer ?? candidate;

function archiveUrl(config, candidate) {
	return new URL(fileOf(candidate).download, config.url);
}

/**
 * 请求发行文件，跳转只认同一来源：正式频道限 GitHub 发行附件，企业频道限同源。更新与官方插件的组件共用。
 * @param {{id: string, url: URL, offline?: string, missing?: string, optional?: boolean}} config 频道与它的根地址；offline、missing 为连不上与文件不存在时的说明，
 *   optional 为 url 指向的文件可以还没发布（验收频道缺省要求它存在）
 * @param {URL} requested 要取的地址
 * @param {AbortSignal} signal 取消信号
 * @param {Function} fetcher 网络请求
 * @param {number} [range] 从第几个字节接着取
 * @returns {Promise<Response | undefined>} 响应；更新清单还没发布时为空
 */
export async function releaseFetch(config, requested, signal, fetcher, range) {
	let url = requested;
	for (let redirect = 0; redirect < 4; redirect++) {
		let response;
		try {
			const headers = { "accept-encoding": "identity" };
			if (range) headers.range = `bytes=${range}-`;
			response = await fetcher(url, { headers, redirect: "manual", signal, credentials: "omit" });
		} catch {
			throw new Error(config.offline ?? networkError);
		}
		if (response.status >= 300 && response.status < 400 && response.headers.has("location")) {
			const next = URL.parse(response.headers.get("location"), url);
			await response.body?.cancel().catch(() => {});
			// 清单和版本化制品名称由应用指定。正式频道只接受 GitHub 发行附件的 HTTPS 跳转，企业频道只接受同源的 HTTPS 跳转。
			const trusted =
				config.id === "stable"
					? next &&
						next.protocol === "https:" &&
						!next.username &&
						!next.password &&
						!next.port &&
						!next.hash &&
						assetHosts.has(next.hostname) &&
						next.pathname.startsWith("/github-production-release-asset")
					: config.id === "enterprise" &&
						next?.origin === config.url.origin &&
						!next.username &&
						!next.password &&
						!next.hash;
			if (!trusted) throw new Error("下载地址跳转到了未经信任的来源。");
			url = next;
			continue;
		}
		if ((response.ok && response.body) || (range && response.status === 416)) return response;
		await response.body?.cancel().catch(() => {});
		if (response.status === 404) {
			// 清单还没发布：正式频道、企业频道与各测试版清单都按「暂无更新」处理。
			if ((config.id !== "qa" || config.track === "beta" || config.optional) && url.href === config.url.href)
				return undefined;
			throw new Error(
				requested.href === config.url.href
					? "更新清单暂时不可用，请稍后重试。"
					: (config.missing ?? "更新制品暂时不可用，请稍后重试。"),
			);
		}
		throw new Error(config.offline ?? networkError);
	}
	throw new Error("下载地址跳转次数过多。");
}

/**
 * 取一份不大的文字文件。更新清单、更新日志与官方技能共用。
 * @param {object} config 频道，同 releaseFetch @param {URL} url 地址 @param {number} limit 字节上限
 * @param {AbortSignal} signal 取消信号 @param {Function} fetcher 网络请求
 * @returns {Promise<string | undefined>} 内容；config.url 指向的文件还没发布时为空。读不完整或超过上限时抛错
 */
export async function fetchText(config, url, limit, signal, fetcher) {
	const response = await releaseFetch(config, url, signal, fetcher);
	if (!response) return undefined;
	const reader = response.body.getReader();
	try {
		const chunks = [];
		let size = 0;
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > limit) throw new Error();
			chunks.push(value);
		}
		return Buffer.concat(chunks, size).toString("utf8");
	} catch {
		throw new Error("无法读取更新清单。");
	} finally {
		await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}

/**
 * 取一份 JSON 文件。
 * @param {object} config 频道 @param {URL} url 地址 @param {number} limit 字节上限
 * @param {AbortSignal} signal 取消信号 @param {Function} fetcher 网络请求
 * @returns {Promise<unknown>} 内容；更新清单还没发布时为空
 */
async function readRemote(config, url, limit, signal, fetcher) {
	const text = await fetchText(config, url, limit, signal, fetcher);
	if (text === undefined) return undefined;
	try {
		return JSON.parse(text);
	} catch {
		throw new Error("无法读取更新清单。");
	}
}

/**
 * 取线上更新日志。
 * @param {object} config 频道，要有 changelog 地址 @param {AbortSignal} signal 取消信号 @param {Function} fetcher 网络请求
 * @returns {Promise<unknown>} 日志内容，格式由 changelog.mjs 核对；取不到时抛错
 */
export function fetchChangelog(config, signal, fetcher) {
	return readRemote(config, config.changelog, changelogLimit, signal, fetcher);
}

const archiveName = (candidate) =>
	`${candidate.version}-${fileOf(candidate).digest}.${candidate.installer ? "exe" : "zip"}`;
// 回执按渠道分文件：同一资料目录里打开 0.1.30 及以前的应用时，它只认 ready.json，不会恢复出测试版更新。
const receiptNames = { stable: "ready.json", beta: "ready-beta.json" };
const trackName = "update-track.json";

/** 下载一个版本的更新包，断开后从断开处继续。@returns {Promise<string>} 核对过摘要的更新包 */
function downloadArchive(config, candidate, folder, signal, fetcher, progress) {
	return downloadFile({
		path: join(folder, archiveName(candidate)),
		size: fileOf(candidate).size,
		digest: fileOf(candidate).digest,
		request: (offset) => releaseFetch(config, archiveUrl(config, candidate), signal, fetcher, offset),
		signal,
		progress,
		label: "更新",
	});
}

async function pruneCache(folder, keep) {
	const files = await readdir(folder, { withFileTypes: true });
	const stale = files.filter(
		(entry) =>
			entry.isFile() &&
			/^\d+\.\d+\.\d+(?:-\d+)?-[a-f\d]{64}\.(?:zip|exe)(?:\.part)?$/.test(entry.name) &&
			entry.name !== keep,
	);
	await Promise.allSettled(stale.map(({ name }) => rm(join(folder, name), { force: true })));
}

/** 管理应用固定更新源、更新渠道、下载进度、待安装版本与用户的退出选择。
 * @param options 当前版本、安装归属、缓存和宿主生命周期入口；changelog 在每次检查后收到线上更新日志的内容；
 *   relaunch 在本进程退出后打开指定程序（Electron 的 app.relaunch），Windows 装回稳定版时用；
 *   prune 在检查完成后清理旧版本（参数为当前安装与备好待装的版本），没有旧版本可清的平台不传；
 *   relocation 为要换安装目录时的几个动作（见 install-relocation.mjs），不用换时不传
 * @returns 状态、检查、渠道与安装选择及退出处理入口
 */
export function createDesktopUpdater({
	config,
	version,
	executable,
	userData,
	directory,
	available,
	notify,
	busy,
	storage,
	fetcher = fetch,
	findInstallation = findPortableInstallation,
	stage = stagePortableVersion,
	startInstall = startPortableUpdate,
	relaunch,
	prune,
	relocation,
	changelog,
}) {
	let phase = available ? "idle" : "unavailable";
	let installation;
	let checking;
	let pruning;
	let stopping = false;
	let prepared;
	let scheduled = false;
	let restart = false;
	let current;
	let received;
	let error;
	let installFailure;
	let checkedAt;
	let ahead;
	const cancellation = new AbortController();
	const folder = join(directory, "updates");
	const trackFile = join(directory, trackName);
	let track = readTrack();
	// 切换渠道后，旧渠道还没做完的恢复、检查与下载作废：它们异步返回后不再写状态。
	let operation = new AbortController();
	const receipt = () => join(folder, receiptNames[track]);
	/** 所选渠道的清单与下载地址。 */
	const feed = () => (track === "beta" ? { ...config, url: config.beta, track } : config);
	const canSeal = () => storage?.isEncryptionAvailable?.() === true;
	const state = () => ({
		phase,
		currentVersion: version,
		channel: config.id,
		track,
		...(config.beta && { tracks: ["stable", "beta"] }),
		...(checkedAt && { checkedAt }),
		...(ahead && { ahead }),
		...(current && { version: current.version, notes: current.notes, size: fileOf(current).size }),
		...(current?.returning && { returning: true }),
		...(received !== undefined && { received }),
		...(error && { error }),
		scheduled,
		canRestart: phase === "ready" && !busy(),
	});
	function publish(next, problem) {
		phase = next;
		error = problem;
		notify();
	}

	/** 上次选的渠道；没选过、读不出或现在没有测试版时为稳定版。@returns {"stable" | "beta"} 渠道 */
	function readTrack() {
		if (!config.beta) return "stable";
		try {
			return JSON.parse(readFileSync(trackFile, "utf8")).track === "beta" ? "beta" : "stable";
		} catch {
			return "stable";
		}
	}

	async function saveReceipt() {
		// 装回稳定版只在这一次运行里有效：不留回执，下次启动仍是当前版本。
		if (!canSeal() || !prepared || prepared.returning) return;
		const candidate = prepared;
		const sealed = storage
			.encryptString(
				JSON.stringify({
					manifest: {
						product,
						platform: platformOf(config),
						version: candidate.version,
						download: candidate.download,
						channel: candidate.channel,
						...(candidate.enterprise && { enterprise: candidate.enterprise }),
						sha256: candidate.digest,
						size: candidate.size,
						notes: candidate.notes,
						...(candidate.setup && {
							setup: {
								download: candidate.setup.download,
								sha256: candidate.setup.digest,
								size: candidate.setup.size,
							},
						}),
					},
					...(candidate.installer && { installer: true }),
					scheduled,
				}),
			)
			.toString("base64");
		await writeJson(receipt(), { sealed });
	}

	/** 要换安装目录时，这次改用安装程序。@param {object} candidate 候选 @returns {object} 候选，要用安装程序时带 installer */
	const choose = (candidate) =>
		relocation?.wants(candidate) ? { ...candidate, installer: candidate.setup } : candidate;
	/** 备好下载的文件：更新包解到版本目录，安装程序只核对。@param {object} candidate 候选 @param {string} file 文件 @param {AbortSignal} signal 取消 @returns {Promise<unknown>} 备好了 */
	const place = (candidate, file, signal) =>
		candidate.installer ? relocation.stage(candidate, file, signal) : stage(installation, file, candidate, signal);

	const init = available
		? (async () => {
				const { signal } = operation;
				try {
					installation = await findInstallation(executable, version, config.id, config.appId);
					// 认出了安装却换不了（Mac 包没拖进「应用程序」、没有写权限等）：不检查更新，更新页显示原因。
					if (!installation || installation.unavailable) {
						const reason = installation?.unavailable;
						installation = undefined;
						return publish("unavailable", reason);
					}
					await mkdir(folder, { recursive: true, mode: 0o700 });
					if (!(await lstat(folder)).isDirectory()) throw new Error("本机更新缓存目录位置已变化。");
					const failure = join(installation.root, "last-update-error.txt");
					const info = await trustedFile(failure);
					if (info?.size > 0 && info.size <= 4096) {
						installFailure = (await readFile(failure, "utf8")).trim().slice(0, 400);
						await rm(failure, { force: true }).catch(() => {});
					}
					const failedStart = join(folder, "failed.json");
					if (await trustedFile(failedStart)) {
						installFailure ||= "上次更新未能交给启动器。可继续使用当前版本并重试。";
						await rm(failedStart, { force: true }).catch(() => {});
					}
					const saved = await trustedFile(receipt());
					if (signal.aborted) return;
					if (!canSeal() || !saved) {
						if (installFailure) publish("error", installFailure);
						return;
					}
					const { sealed } = await readJson(receipt());
					let text;
					try {
						text = storage.decryptString(Buffer.from(sealed, "base64"));
					} catch {
						// 回执是换存法之前写的（Mac 见 local-secrets.mjs），或换了系统账户：当作没下载过，重新检查就行，不报错。
						await rm(receipt(), { force: true });
						await pruneCache(folder);
						if (installFailure) publish("error", installFailure);
						return;
					}
					const stored = JSON.parse(text);
					const found = candidateOf(config, stored.manifest);
					if (signal.aborted) return;
					// 备好的是安装程序，现在却不该用它了（这一版没装成过）：当作没下载过，接下来的检查会改下更新包。
					if (stored.installer === true && !relocation?.wants(found)) {
						await rm(receipt(), { force: true });
						if (installFailure) publish("error", installFailure);
						return;
					}
					const candidate = stored.installer === true ? { ...found, installer: found.setup } : found;
					if (!newerVersion(candidate.version, version)) {
						await rm(receipt(), { force: true });
						await pruneCache(folder);
						return;
					}
					const archive = join(folder, archiveName(candidate));
					await place(candidate, archive, AbortSignal.any([cancellation.signal, signal]));
					if (signal.aborted) return;
					current = candidate;
					prepared = candidate;
					scheduled = !installFailure && stored.scheduled === true;
					if (installFailure) await saveReceipt();
					if (signal.aborted) return;
					publish("ready", installFailure);
				} catch {
					if (cancellation.signal.aborted || signal.aborted) return;
					await rm(receipt(), { force: true }).catch(() => {});
					publish("error", "无法恢复本机更新，请重新检查。");
				}
			})()
		: Promise.resolve();

	/**
	 * 按所选渠道检查，有要装的就下载并备好。
	 * @param {boolean} [returning] 是否收比当前更低的版本：只有用户要求装回稳定版时才收，已经备好的那次再检查时保持
	 * @returns {Promise<object>} 状态
	 */
	async function check(returning = prepared?.returning === true) {
		await init;
		if (!installation || stopping || restart) return state();
		if (checking) return checking;
		if (await superseded()) return state();
		if (checking) return checking;
		const own = operation.signal;
		const source = feed();
		checking = (async () => {
			try {
				publish("checking");
				const signal = AbortSignal.any([cancellation.signal, own, AbortSignal.timeout(10000)]);
				void readChangelog(source, own);
				const manifest = await readRemote(source, source.url, maxManifest, signal, fetcher);
				const found = manifest === undefined ? undefined : candidateOf(config, manifest);
				own.throwIfAborted();
				checkedAt = Date.now();
				if (found) ahead = newerVersion(version, found.version) ? found.version : undefined;
				if (!found) {
					// 发布器换清单时会短暂取不到，不能据此撤掉已备好的更新与用户的安装安排，缓存也留着。
					current = prepared;
					received = prepared && fileOf(prepared).size;
					publish(prepared ? "ready" : "unpublished", prepared && installFailure);
					return state();
				}
				// 标记只在这里加，清单里带不进来；安装模块按它只收更低的版本。
				let candidate = returning && ahead ? { ...found, returning: true } : choose(found);
				if (!candidate.returning && !newerVersion(candidate.version, version)) {
					current = prepared = received = undefined;
					scheduled = false;
					await rm(receipt(), { force: true });
					await pruneCache(folder);
					own.throwIfAborted();
					// 上次换版失败的原因留着：启动后马上会自动检查一次，不能把它盖掉。
					publish("current", installFailure);
					return state();
				}
				const same = prepared?.version === candidate.version && fileOf(prepared).digest === fileOf(candidate).digest;
				// 备好要装回的已经不是现在的稳定版：撤掉它，免得新的下载失败时又退回去让用户装。
				if (prepared?.returning && !same) prepared = undefined;
				if (same) {
					current = candidate;
					publish("ready", installFailure);
					return state();
				}
				current = candidate;
				received = 0;
				publish("downloading");
				const downloadSignal = AbortSignal.any([cancellation.signal, own, AbortSignal.timeout(12 * 60_000)]);
				const fetchAndPlace = async () => {
					const archive = await downloadArchive(source, candidate, folder, downloadSignal, fetcher, (bytes) => {
						if (own.aborted) return;
						received = bytes;
						notify();
					});
					// 上次检查后的清理可能还没删完，要装的恰好是被清掉的版本时会撞在一起。
					await pruning;
					await place(candidate, archive, downloadSignal);
				};
				await fetchAndPlace().catch((problem) => {
					if (!candidate.installer || cancellation.signal.aborted || own.aborted) throw problem;
					// 安装程序下不下来（公司网络可能只拦 EXE）：马上改用更新包，安装目录下次再换。
					relocation.skip(candidate.version);
					// 一直不给数据、等到超时的，留给下一次检查去下更新包。
					if (downloadSignal.aborted) throw problem;
					current = candidate = found;
					received = 0;
					return fetchAndPlace();
				});
				own.throwIfAborted();
				prepared = candidate;
				installFailure = undefined;
				received = fileOf(candidate).size;
				scheduled = false;
				await saveReceipt();
				await pruneCache(folder, archiveName(candidate));
				own.throwIfAborted();
				publish("ready");
			} catch (problem) {
				if (!cancellation.signal.aborted && !own.aborted) {
					if (prepared) {
						current = prepared;
						received = fileOf(current).size;
					}
					publish(prepared ? "ready" : "error", problem.message || networkError);
				}
			}
			return state();
		})().finally(() => {
			checking = undefined;
			tidy();
		});
		return checking;
	}

	/** 装到新目录的途中又打开了旧应用，现在新的已经装好：旧的不再更新自己，说明怎么打开新的。@returns {Promise<boolean>} 是否如此 */
	async function superseded() {
		if (!(await relocation?.moved())) return false;
		current = prepared = received = ahead = undefined;
		scheduled = false;
		publish("unavailable", "新版已经装好，退出后重新打开就能用。");
		return true;
	}

	/** 检查有了结果就在后台清理旧版本，不拖住检查；没查成时不清。@returns {void} */
	function tidy() {
		if (!prune || pruning || stopping || restart || !["current", "ready"].includes(phase)) return;
		pruning = Promise.resolve(prune(installation, prepared?.version))
			.catch(() => {})
			.finally(() => {
				pruning = undefined;
			});
	}

	/** 取线上更新日志交给宿主。取不到时不影响检查更新，界面用已有的内容。@param {object} source 所选渠道 @param {AbortSignal} own 所属操作 */
	async function readChangelog(source, own) {
		if (!changelog || !config.changelog) return;
		try {
			const signal = AbortSignal.any([cancellation.signal, own, AbortSignal.timeout(15000)]);
			await changelog(await fetchChangelog(source, signal, fetcher));
		} catch {
			// 离线或还没有日志文件。
		}
	}

	/**
	 * 切换更新渠道。写设置、删回执、清掉旧渠道的安装安排在同一步同步完成，切换后立刻退出应用也不会装旧渠道的包。
	 * 不自动降级：切回稳定版时留在当前版本，等稳定版超过它；用户选了现在装回（returning），或之后点「装回稳定版」（returnToStable）才降。
	 * @param {"stable" | "beta"} next 渠道
	 * @param {boolean} [returning] 换到稳定版后马上下载并备好更低的稳定版，由用户再点重启
	 * @returns {object} 切换后的状态；随后在后台按新渠道检查
	 */
	function setTrack(next, returning = false) {
		if (!config.beta || !["stable", "beta"].includes(next)) throw new Error("这个安装包不支持切换更新渠道。");
		if (next === track) return state();
		if (restart || stopping) throw new Error("正在安装更新，稍后再切换。");
		const temporary = `${trackFile}.tmp`;
		try {
			mkdirSync(dirname(trackFile), { recursive: true, mode: 0o700 });
			writeFileSync(temporary, JSON.stringify({ track: next }), { mode: 0o600 });
			renameSync(temporary, trackFile);
		} catch {
			throw new Error("没能保存更新渠道，请重试。");
		}
		for (const name of Object.values(receiptNames)) {
			try {
				rmSync(join(folder, name), { force: true });
			} catch {
				// 删不掉的回执属于另一个渠道，或在下次检查时按当前版本重写。
			}
		}
		operation.abort();
		const own = new AbortController();
		operation = own;
		track = next;
		current = prepared = received = checkedAt = ahead = installFailure = undefined;
		scheduled = false;
		if (phase !== "unavailable") {
			const previous = checking;
			publish("checking");
			void Promise.resolve(previous)
				.then(() => init)
				// 等待期间又换了渠道时，这次「收低版本」的要求作废，不能用到另一个渠道上。
				.then(() => check(returning && next === "stable" && own === operation));
		}
		return state();
	}

	/**
	 * 装回比当前更低的稳定版：下载并备好，用户再点重启才换。只在用着稳定版渠道、当前版本更高时可用。
	 * @returns {object} 状态；随后在后台下载
	 */
	function returnToStable() {
		if (!config.beta || track !== "stable" || !ahead) throw new Error("现在不需要装回稳定版。");
		if (restart || stopping) throw new Error("正在安装更新，稍后再试。");
		const own = operation;
		installFailure = undefined;
		// 正在进行的检查先收尾，再按「收低版本」重查一次；期间换了渠道就作废。
		const previous = checking;
		publish("checking");
		void Promise.resolve(previous).then(() => own === operation && check(true));
		return state();
	}

	return {
		state,
		check: () => check(),
		setTrack,
		returnToStable,
		async schedule(value) {
			if (typeof value !== "boolean" || phase !== "ready" || !prepared) throw new Error("新版尚未准备好。");
			if (prepared.returning) throw new Error("装回稳定版要现在重启，不能等退出时再装。");
			const previous = scheduled;
			scheduled = value;
			try {
				await saveReceipt();
			} catch (problem) {
				scheduled = previous;
				throw problem;
			}
			notify();
			return state();
		},
		restart() {
			if (phase !== "ready" || !prepared) throw new Error("新版尚未准备好。");
			if (busy()) throw new Error("有任务正在处理，请等待任务结束后重启。");
			restart = true;
			publish("installing");
			return state();
		},
		cancelRestart() {
			if (!restart) return;
			restart = false;
			publish("ready");
		},
		wantsInstall() {
			return Boolean(installation && prepared && (restart || scheduled));
		},
		async onQuit() {
			if (!installation || !prepared || (!restart && !scheduled)) return;
			stopping = true;
			cancellation.abort();
			// 备好以后新的才装完：旧安装不用再动，下次打开就是新的；要重启的照样重新打开，旧的会转去新的。
			if (await relocation?.moved()) {
				if (restart) relaunch?.({});
				return;
			}
			try {
				if (prepared.installer) await relocation.install(prepared, join(folder, archiveName(prepared)), { restart });
				else await startInstall(installation, prepared, { restart, userData, ...(relaunch && { relaunch }) });
			} catch (problem) {
				scheduled = false;
				await saveReceipt().catch(() => {});
				await writeJson(join(folder, "failed.json"), { failed: true }).catch(() => {});
				throw problem;
			}
		},
		stop() {
			stopping = true;
			cancellation.abort();
		},
	};
}
