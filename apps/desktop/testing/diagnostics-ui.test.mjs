import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { parseHTML } from "linkedom";
import assert from "./dom-assert.mjs";

const read = (path) => readFileSync(new URL(`../workbench/${path}`, import.meta.url), "utf8");
const settled = async () => {
	for (let index = 0; index < 4; index++) await new Promise((resolve) => setImmediate(resolve));
};
const rows = (root) =>
	[...root.querySelectorAll(".settings-row")].map((row) => [
		row.querySelector(".settings-row-name").textContent,
		row.querySelector(".settings-row-hint").textContent,
		row.querySelector(".management-badge").textContent,
	]);

/** 真实页面加诊断脚本；host 里的方法可以换掉。 */
function page(overrides = {}) {
	const { window, document } = parseHTML(read("index.html"));
	const prototype = window.HTMLElement.prototype;
	prototype.showModal = function () {
		this.setAttribute("open", "");
	};
	prototype.close = function () {
		this.removeAttribute("open");
		this.dispatchEvent(new window.Event("close"));
	};
	Object.defineProperty(document.getElementById("diagnostics-dialog"), "open", {
		get() {
			return this.hasAttribute("open");
		},
	});
	prototype.checkVisibility = () => true;
	// linkedom 的下拉框不能按值选中：补上浏览器的行为，换掉选项后没选中的取第一项。
	const picked = new WeakMap();
	Object.defineProperty(document.getElementById("diagnostics-session"), "value", {
		get() {
			const options = [...this.querySelectorAll("option")];
			const chosen = options.find((option) => option === picked.get(this)) ?? options[0];
			return chosen?.getAttribute("value") ?? "";
		},
		set(value) {
			picked.set(
				this,
				[...this.querySelectorAll("option")].find((option) => (option.getAttribute("value") ?? "") === value),
			);
		},
	});
	// linkedom 没有 options 与 option.label，主题下拉照着它们画选项。
	Object.defineProperty(document.getElementById("diagnostics-session"), "options", {
		get() {
			return [...this.querySelectorAll("option")].map((option) => ({
				value: option.getAttribute("value") ?? "",
				label: option.textContent,
				title: "",
			}));
		},
	});
	window.flowerManagement = { guard() {} };
	const calls = [];
	const host = {
		diagnostics: async () => ({
			version: "0.1.31",
			channel: "stable",
			platform: "win32",
			arch: "x64",
			logDirectory: "D:\\logs",
			proxy: { mode: "system" },
		}),
		diagnosticChecks: async () => [{ id: "model", name: "模型服务", state: "ok", detail: "连接正常。" }],
		wslAcceleration: async () => [],
		diagnosticSessions: async (wanted) => {
			calls.push(["sessions", wanted]);
			return [
				{ id: "a", title: "最近的", at: Date.parse("2026-12-28T10:00:00Z"), failed: true },
				{ id: "b", title: "较早的", at: Date.parse("2026-12-27T10:00:00Z") },
			];
		},
		diagnosticContents: async (id) => {
			calls.push(["contents", id]);
			return {
				turns: 3,
				bytes: 2_097_152,
				attachments: id === "a" ? [{ name: "合同.txt", size: 1024 }, { name: "表.csv" }] : [],
			};
		},
		prepareDiagnosticPack: async (options) => {
			calls.push(["prepare", { ...options }]);
			return { id: `pack-${calls.length}`, files: [], omitted: [] };
		},
		openDiagnosticPack: async (id) => calls.push(["open", id]),
		saveDiagnosticPack: async (id) => {
			calls.push(["save", id]);
			return "D:\\诊断.zip";
		},
		discardDiagnosticPack: async () => calls.push(["discard"]),
		...overrides,
	};
	const notes = [];
	const scope = { window, document, Event: window.Event, queueMicrotask };
	for (const path of ["ui/kernel/brand.js", "ui/foundation.js", "ui/select.js", "ui/diagnostics.js"]) {
		runInNewContext(read(path), scope);
		scope.flowerUI = window.flowerUI;
	}
	const diagnostics = window.createDiagnostics(host, { notify: (text) => notes.push(text) });
	const by = (id) => document.getElementById(id);
	const submit = () => by("diagnostics-form").dispatchEvent(new window.Event("submit", { cancelable: true }));
	const change = (id) => by(id).dispatchEvent(new window.Event("change", { bubbles: true }));
	return { window, document, by, calls, notes, diagnostics, submit, change };
}

test("诊断页：进入时检查一次，各项给出结论与原因，WSL 加速并在一起，能重新检查；检查失败时说明", async () => {
	let answer = [
		{ id: "model", name: "模型服务", state: "error", detail: "连不上。" },
		{ id: "web", name: "联网", state: "warn", detail: "不支持。" },
		{ id: "mcp", name: "MCP 服务", state: "off", detail: "没有启用的服务。" },
	];
	const { window, by } = page({
		diagnosticChecks: async () => {
			if (answer instanceof Error) throw answer;
			return answer;
		},
		wslAcceleration: async () => [{ distro: "Ubuntu", state: "failed", reason: "启动不了。" }],
	});
	by("diagnostics-settings").dispatchEvent(new window.Event("managemententer"));
	assert.equal(by("diagnostics-recheck").disabled, true);
	await settled();
	assert.deepEqual(
		JSON.stringify(rows(by("diagnostics-checks"))),
		JSON.stringify([
			["模型服务", "连不上。", "有问题"],
			["联网", "不支持。", "留意"],
			["MCP 服务", "没有启用的服务。", "未启用"],
		]),
	);
	assert.match(JSON.stringify(rows(by("diagnostics-wsl"))), /WSL 加速 · Ubuntu.*启动不了。现已退回逐个读取.*不可用/);
	assert.match(by("diagnostics-facts").textContent, /0\.1\.31（正式版）/);
	answer = new Error("Error invoking remote method 'x': Error: 出错了");
	by("diagnostics-recheck").click();
	await settled();
	assert.deepEqual(JSON.stringify(rows(by("diagnostics-checks"))), JSON.stringify([["没有查完", "出错了", "有问题"]]));
	assert.equal(by("diagnostics-recheck").disabled, false);
});

test("导出：默认选最近一条并写明大小，附件不勾选；看过之后没改就保存同一份，改了描述重新准备；关掉后清理", async () => {
	const { by, calls, notes, diagnostics, submit, change } = page();
	by("diagnostics-report").click();
	await settled();
	assert.equal(by("diagnostics-dialog").open, true);
	assert.equal(by("diagnostics-session").value, "a");
	assert.match(by("diagnostics-session").querySelector("option").textContent, /^最近的 · .* · 最后一轮没有完成$/);
	assert.match(by("diagnostics-conversation").textContent, /3 轮，2\.0 MB/);
	assert.equal(by("diagnostics-attachments").checked, false);
	assert.match(by("diagnostics-attachments-row").textContent, /1 个附件，1 KB）；原样带上，里面的密钥不会去掉/);
	by("diagnostics-view").click();
	await settled();
	submit();
	await settled();
	const packs = calls.filter(([name]) => ["prepare", "open", "save"].includes(name));
	assert.equal(packs.filter(([name]) => name === "prepare").length, 1);
	assert.equal(packs[1][1], packs[2][1], "保存的就是看过的那一份");
	assert.deepEqual(
		[by("diagnostics-dialog").open, notes[0], calls.at(-1)[0]],
		[false, "诊断包已保存到 D:\\诊断.zip", "discard"],
	);

	// 从某条对话进来直接选好；改描述后重新准备；不带对话时不问附件。
	diagnostics.open("b");
	await settled();
	assert.equal(by("diagnostics-session").value, "b");
	assert.deepEqual(calls.findLast(([name]) => name === "sessions")[1], "b", "列表里一定要有它，所以带上编号去取");
	assert.match(by("diagnostics-session-choice").textContent, /较早的/);
	assert.equal(by("diagnostics-attachments-row").hidden, true);
	by("diagnostics-note").value = " 停住了 ";
	by("diagnostics-view").click();
	await settled();
	assert.equal(
		JSON.stringify(calls.findLast(([name]) => name === "prepare")[1]),
		JSON.stringify({ session: "b", note: "停住了", attachments: false }),
	);
	by("diagnostics-session").value = "";
	change("diagnostics-session");
	await settled();
	assert.deepEqual([by("diagnostics-conversation").hidden, by("diagnostics-privacy").hidden], [true, true]);
	submit();
	await settled();
	assert.equal(
		JSON.stringify(calls.findLast(([name]) => name === "prepare")[1]),
		JSON.stringify({ note: "停住了", attachments: false }),
	);
});

test("从已经删除的对话打开：不换成别的对话，写明并请用户重新选", async () => {
	const { by, calls, diagnostics } = page();
	diagnostics.open("gone");
	await settled();
	assert.equal(by("diagnostics-session").value, "");
	assert.match(by("diagnostics-session-choice").textContent, /不带对话/);
	assert.equal(by("diagnostics-feedback").textContent, "这条对话已经不在了，请重新选择。");
	assert.equal(calls.filter(([name]) => name === "contents").length, 0);
});

test("关掉再从别的对话打开：上一次还没返回的列表与整理结果不改到这一次，导出的是现在选的对话", async () => {
	const waiting = [];
	const list = [
		{ id: "a", title: "甲", at: 2 },
		{ id: "b", title: "乙", at: 1 },
	];
	let slow = true;
	const { by, calls, diagnostics, submit } = page({
		diagnosticSessions: () =>
			slow ? new Promise((resolve) => waiting.push(() => resolve(list))) : Promise.resolve(list),
	});
	diagnostics.open("a");
	by("diagnostics-cancel").click();
	slow = false;
	diagnostics.open("b");
	await settled();
	assert.equal(by("diagnostics-session").value, "b");
	waiting[0]();
	await settled();
	assert.equal(by("diagnostics-session").value, "b");
	submit();
	await settled();
	assert.equal(calls.find(([name]) => name === "prepare")[1].session, "b");
});

test("取消保存框留在弹窗里；出错写在弹窗里、按钮恢复可用；「诊断」插件停用后入口不可用", async () => {
	let result = false;
	const { document, by, submit, diagnostics, notes } = page({
		saveDiagnosticPack: async () => {
			if (result instanceof Error) throw result;
			return result;
		},
	});
	diagnostics.open();
	await settled();
	submit();
	await settled();
	assert.deepEqual([by("diagnostics-dialog").open, notes.length], [true, 0]);
	result = new Error("磁盘满了");
	submit();
	await settled();
	assert.equal(by("diagnostics-feedback").textContent, "磁盘满了");
	assert.equal(by("diagnostics-save").disabled, false);
	assert.equal(diagnostics.available(), false);
	const entry = document.createElement("button");
	entry.id = "settings-diagnostics";
	document.body.append(entry);
	assert.equal(diagnostics.available(), true);
});
