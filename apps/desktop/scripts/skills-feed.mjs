/**
 * 发布时维护「Office 文档」技能的两份线上文件（稳定、测试）。写法与核对规则在 workbench/official-skills.mjs，上传由 publish-skills.py 做。
 *
 * node scripts/skills-feed.mjs publish <版本> <目录>   把仓库里这一版技能加进测试版
 * node scripts/skills-feed.mjs promote <版本> <目录>   把测试版里的这一版原样抄进稳定版
 * node scripts/skills-feed.mjs revoke <版本> <目录>    两边都标记作废，用户下次检查时退回别的版本。只随应用发过、没单独发布的也能作废，要在带着那一版的提交上运行
 *   目录里放着线上现有的文件，没有的当作还没发布过；改好的写回原处，内容没变的不动，所以中断后可以重跑。
 *   签名私钥（PEM）由环境变量 FLOWER_SKILL_SIGNING_KEY 给出。
 * node scripts/skills-feed.mjs new-key [--repo <所有者/仓库>]
 *   生成密钥对：私钥直接存进 GitHub 仓库的流水线密钥，不落盘、不显示；公钥写进 workbench/official-skills/signing-key.pem。
 *   换了密钥要随应用发版，旧应用不再收得到技能更新，会一直用手上的。
 */
import { execFileSync } from "node:child_process";
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { newerVersion } from "../workbench/desktop-version.mjs";
import { feedLimit, feedName, readFeed, readSource } from "../workbench/official-skills.mjs";

const plugin = "flower-office";
const secret = "FLOWER_SKILL_SIGNING_KEY";
const skills = fileURLToPath(new URL("../workbench/official-skills/", import.meta.url));
const keyFile = join(skills, "signing-key.pem");

/**
 * 签出一份线上文件。
 * @param {object} feed 插件、渠道、序号与各版 @param {object} privateKey 私钥 @returns {string} 文件内容
 */
export function signFeed({ plugin: owner, track, serial, versions }, privateKey) {
	const payload = JSON.stringify({ plugin: owner, track, serial, versions });
	const text = `${JSON.stringify({ payload, signature: sign(null, Buffer.from(payload), privateKey).toString("base64") })}\n`;
	if (Buffer.byteLength(text) > feedLimit) throw new Error("技能清单超过 2 MB，应用会拒绝读取。");
	return text;
}

/**
 * 按一个发布动作改两个渠道的版本列表。
 * @param {"publish" | "promote" | "revoke"} action 动作 @param {string} version 版本
 * @param {{stable: object[], beta: object[]}} listed 两个渠道现有的各版 @param {object} [release] 仓库里的这一版，promote 时不看
 * @returns {{stable: object[], beta: object[]}} 改后的列表；没有变化的与原来相同
 */
export function editVersions(action, version, listed, release) {
	const find = (track) => listed[track].find((entry) => entry.version === version);
	/** 放进一个渠道，新的在前。 */
	const put = (track, entry) => ({
		...listed,
		[track]: [entry, ...listed[track].filter((item) => item.version !== version)].sort((left, right) =>
			newerVersion(left.version, right.version) ? -1 : 1,
		),
	});
	if (action !== "revoke" && (find("beta")?.revoked || find("stable")?.revoked))
		throw new Error(`技能 ${version} 已经作废，请改用新的版本号。`);
	if (action === "publish") {
		if (release?.version !== version) throw new Error(`仓库里的技能是 ${release?.version}，不是 ${version}。`);
		const known = find("beta") ?? find("stable");
		if (known && !isDeepStrictEqual(known, release))
			throw new Error(`技能 ${version} 已经发布过，内容不同，请改用新的版本号。`);
		return find("beta") ? listed : put("beta", release);
	}
	const known = find("beta") ?? find("stable");
	// 只随应用发过的版本线上没有记录，核对仓库里的版本号，免得写错号还以为作废了。
	if (!known && !(action === "revoke" && release?.version === version))
		throw new Error(`技能 ${version} 还没有发布过。`);
	if (action === "promote") return find("stable") ? listed : put("stable", known);
	if (action !== "revoke") throw new Error("动作要是 publish、promote 或 revoke。");
	// 两边都记：没转正过的版本也要在稳定版里留下，免得以后又被转正；换渠道的用户也认得出。
	const gone = { version, revoked: true };
	return {
		stable: find("stable")?.revoked ? listed.stable : put("stable", gone).stable,
		beta: find("beta")?.revoked ? listed.beta : put("beta", gone).beta,
	};
}

/**
 * 改目录里的两份线上文件。
 * @param {object} options 动作、版本、目录、私钥与技能源目录
 * @returns {string[]} 改动过的文件名
 */
export function updateFeeds({ action, version, directory, privateKey, source = join(skills, plugin) }) {
	const publicKey = createPublicKey(privateKey);
	const feeds = {};
	for (const track of ["stable", "beta"]) {
		const file = join(directory, feedName(plugin, track));
		// 验不过就停：可能取坏了，也可能换过密钥，都不能接着往上写。
		feeds[track] = existsSync(file)
			? readFeed(readFileSync(file, "utf8"), { publicKey, plugin, track })
			: { serial: 0, versions: [] };
	}
	const listed = { stable: feeds.stable.versions, beta: feeds.beta.versions };
	const next = editVersions(action, version, listed, action === "promote" ? undefined : readSource(source));
	const changed = ["stable", "beta"].filter((track) => next[track] !== listed[track]);
	return changed.map((track) => {
		const name = feedName(plugin, track);
		const text = signFeed({ plugin, track, serial: feeds[track].serial + 1, versions: next[track] }, privateKey);
		// 自己先按应用的读法读一遍。
		readFeed(text, { publicKey, plugin, track });
		writeFileSync(join(directory, name), text);
		return name;
	});
}

/** 生成密钥对，见文件开头。@param {string} repo 仓库 @returns {void} */
function newKey(repo) {
	if (existsSync(keyFile)) throw new Error("已经有公钥了。要换密钥，请先删掉 signing-key.pem。");
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	execFileSync("gh", ["secret", "set", secret, "--repo", repo], {
		input: privateKey.export({ type: "pkcs8", format: "pem" }),
		stdio: ["pipe", "inherit", "inherit"],
	});
	writeFileSync(keyFile, publicKey.export({ type: "spki", format: "pem" }));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: { repo: { type: "string", default: "SilentFlower/flower" } },
	});
	const [action, version, directory] = positionals;
	if (action === "new-key") {
		newKey(values.repo);
		console.log(`私钥已存进 ${values.repo} 的 ${secret}，公钥已写进 ${keyFile}。`);
	} else {
		if (!version || !directory) throw new Error("用法：skills-feed.mjs <publish|promote|revoke> <版本> <目录>");
		if (!process.env[secret]) throw new Error(`没有签名私钥：请设置 ${secret}。`);
		const privateKey = createPrivateKey(process.env[secret]);
		const shipped = createPublicKey(readFileSync(keyFile, "utf8"));
		if (!shipped.equals(createPublicKey(privateKey))) throw new Error("签名私钥与应用里的公钥不是一对。");
		const names = updateFeeds({ action, version, directory, privateKey });
		console.log(names.length ? `已改好 ${names.join("、")}` : "没有变化");
	}
}
