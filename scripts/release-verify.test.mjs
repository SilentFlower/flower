import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { installReviewer } from "./release-verify.mjs";

const exec = promisify(execFile);
const core = { name: "@flower-ai/agent-runtime", version: "3.2.1", private: true };
const reviewer = {
	name: "@flower-ai/flower-code-reviewer",
	version: "1.2.3",
	dependencies: { [core.name]: core.version },
};

async function packFixture(root, manifest, readme) {
	const dir = await mkdtemp(join(root, "source-"));
	await writeFile(join(dir, "package.json"), JSON.stringify(manifest));
	if (readme) await writeFile(join(dir, "README.md"), readme);
	const { stdout } = await exec("npm", ["pack", "--json"], { cwd: dir });
	const [{ filename, integrity, shasum }] = JSON.parse(stdout);
	return { manifest, integrity, shasum, bytes: await readFile(join(dir, filename)) };
}

test("真实 npm 试装", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-release-test-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const [reviewerArchive, wrongCoreArchive] = await Promise.all([
		packFixture(root, reviewer),
		packFixture(root, { ...core, version: "3.2.0" }),
	]);

	for (const [name, archives, code] of [
		["仅缺核心", [reviewerArchive], "E404"],
		["核心版本不符", [reviewerArchive, wrongCoreArchive], "ETARGET"],
	]) {
		await t.test(`单装 Reviewer ${name}时 npm 失败`, async () => {
			const consumer = await mkdtemp(join(root, "consumer-"));
			await assert.rejects(installReviewer(consumer, reviewer, archives), ({ stderr }) => {
				assert.match(stderr, new RegExp(code));
				assert(stderr.includes(`${core.name}@${core.version}`));
				return true;
			});
		});
	}
});
