import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { launchDesktop } from "./desktop-harness.mjs";
import { startMockModel } from "./mock-model.mjs";

const safeStorage = {
	isEncryptionAvailable: () => true,
	encryptString: (value) => Buffer.from(`测试保护:${value}`),
	decryptString: (value) => value.toString().slice("测试保护:".length),
};

test("设置页删除模型、删除服务与批量添加经真实 preload 写盘，过期版本与运行中被拒", { timeout: 30_000 }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "flower-model-manage-"));
	const dir = join(root, "工作区");
	const modelFile = join(root, "profile", "local-workbench", "model.json");
	await mkdir(dir);
	const fixture = await startMockModel();
	t.after(() => fixture.close());
	const desktop = await launchDesktop(root, { safeStorage });
	t.after(async () => {
		await desktop.close();
		await rm(root, { recursive: true, force: true });
	});
	const { api } = desktop;
	await desktop.state(({ ready }) => ready);
	await api.saveModel({ serviceId: "", name: "甲", baseUrl: fixture.baseUrl, modelId: "local-test", apiKey: "" });
	await api.saveModel({
		serviceId: "",
		name: "乙",
		baseUrl: "http://localhost:4999/v1",
		modelId: "other-1",
		apiKey: "key-to-delete",
	});
	let state = await api.state();
	const [first, second] = state.modelServices;
	assert.equal(state.modelSettings.id, second.id);

	// 批量添加不改变当前服务与当前模型。
	await assert.rejects(api.addModels(first.id, ["m-2"], state.modelRevision - 1), /模型设置已变化/);
	await api.addModels(first.id, ["m-2", "m-3"], state.modelRevision);
	state = await api.state();
	assert.equal(state.modelSettings.id, second.id);
	const added = state.modelServices.find(({ id }) => id === first.id);
	assert.equal(added.modelId, "local-test");
	assert.deepEqual(
		added.models.map(({ id }) => id),
		["local-test", "m-2", "m-3"],
	);
	assert.deepEqual(added.models[1].context, { limit: 32768, source: "fallback" });

	await api.deleteModel(first.id, "m-2", state.modelRevision);
	state = await api.state();
	assert.deepEqual(
		state.modelServices.find(({ id }) => id === first.id).models.map(({ id }) => id),
		["local-test", "m-3"],
	);
	await assert.rejects(api.deleteModel(second.id, "other-1", state.modelRevision), /至少保留一个模型。/);

	// 删除当前服务后切到前一个，被删服务的 Key 不再写盘。
	assert.match(await readFile(modelFile, "utf8"), /localhost:4999/);
	await api.deleteService(second.id, state.modelRevision);
	state = await api.state();
	assert.equal(state.modelSettings.id, first.id);
	assert.equal(state.modelServices.length, 1);
	const disk = await readFile(modelFile, "utf8");
	assert.doesNotMatch(disk, /localhost:4999/);
	assert.ok(!disk.includes(Buffer.from("测试保护:key-to-delete").toString("base64")));
	await assert.rejects(api.deleteService(first.id, state.modelRevision), /至少保留一个模型服务。/);

	// 运行中与切换模型一样拒绝。
	fixture.faults.push({ silenceMs: 2500, text: "先输出一段。" });
	desktop.choose(dir);
	const session = await api.chooseWorkspace();
	const { requestId } = await api.submit(session, "请慢慢回答", true);
	await desktop.event((event) => event.requestId === requestId && event.type === "started");
	const revision = (await api.state()).modelRevision;
	await assert.rejects(api.deleteModel(first.id, "m-3", revision), /请等待运行和排队任务结束/);
	await assert.rejects(api.addModels(first.id, ["m-4"], revision), /请等待运行和排队任务结束/);
	await desktop.event((event) => event.requestId === requestId && event.type === "terminal");
	await desktop.state(({ modelRevision }) => modelRevision === revision);
	await api.deleteModel(first.id, "m-3", revision);
	assert.deepEqual(
		(await api.state()).modelServices[0].models.map(({ id }) => id),
		["local-test"],
	);
});
