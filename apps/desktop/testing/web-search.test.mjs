import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createWebSearch, searchProviders, webSearch } from "../workbench/web-search.mjs";

const json = (body, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** 记录请求并按服务返回预设响应的 fetch。 */
function recorder(response) {
	const calls = [];
	return {
		calls,
		fetch: async (url, init) => {
			calls.push({ url, method: init.method, headers: init.headers, body: init.body && JSON.parse(init.body) });
			return typeof response === "function" ? response(url) : response;
		},
	};
}

const sealed = {
	isEncryptionAvailable: () => true,
	getSelectedStorageBackend: () => "dpapi",
	encryptString: (text) => Buffer.from(`enc:${text}`),
	decryptString: (bytes) => bytes.toString().slice(4),
};

test("各服务的请求与结果映射：统一为标题、网址、摘要与日期，去掉标签与非 http 结果", async () => {
	const cases = {
		tavily: [
			{ results: [{ title: "T", url: "https://t.example/", content: "<b>摘要</b>", published_date: "2026-12-01" }] },
			(call) => {
				assert.equal(call.url, "https://api.tavily.com/search");
				assert.equal(call.headers.authorization, "Bearer k");
				assert.deepEqual(call.body, { query: "flower", max_results: 3, time_range: "week" });
			},
		],
		baidu: [
			{ references: [{ title: "B", url: "https://b.example/", snippet: "", content: "正文摘要", date: "2026-12-02" }] },
			(call) => {
				assert.equal(call.url, "https://qianfan.baidubce.com/v2/ai_search/web_search");
				assert.deepEqual(call.body.resource_type_filter, [{ type: "web", top_k: 3 }]);
				assert.equal(call.body.search_recency_filter, "week");
			},
		],
		langsearch: [
			{
				code: 200,
				data: {
					webPages: { value: [{ name: "L", url: "https://l.example/", snippet: "片段", datePublished: "2026-12-03" }] },
				},
			},
			(call) => assert.deepEqual(call.body, { query: "flower", count: 3, freshness: "oneWeek" }),
		],
		bocha: [
			{
				code: 200,
				data: { webPages: { value: [{ name: "C", url: "https://c.example/", snippet: "短", summary: "长摘要" }] } },
			},
			(call) => assert.equal(call.body.summary, true),
		],
		zhipu: [
			{ search_result: [{ title: "Z", link: "https://z.example/", content: "智谱摘要", publish_date: "2026-12-04" }] },
			(call) =>
				assert.deepEqual(call.body, {
					search_query: "flower",
					search_engine: "search_std",
					search_intent: false,
					count: 3,
					search_recency_filter: "oneWeek",
				}),
		],
		exa: [
			{ results: [{ title: "E", url: "https://e.example/", highlights: ["一", "二"], publishedDate: "2026-12-05" }] },
			(call) => {
				assert.equal(call.headers["x-api-key"], "k");
				assert.equal(call.body.numResults, 3);
				assert.ok(Date.parse(call.body.startPublishedDate) < Date.now());
			},
		],
		brave: [
			{ web: { results: [{ title: "R", url: "https://r.example/", description: "Brave 摘要", age: "2 天前" }] } },
			(call) => {
				assert.equal(call.method, "GET");
				assert.equal(call.headers["x-subscription-token"], "k");
				const params = new URL(call.url).searchParams;
				assert.deepEqual([params.get("q"), params.get("count"), params.get("freshness")], ["flower", "3", "pw"]);
			},
		],
	};
	// 每个服务都有样例；显示顺序为国内与免费额度的在前，Tavily 排在其他服务之后。
	assert.deepEqual(Object.keys(cases).toSorted(), searchProviders.map(({ id }) => id).toSorted());
	assert.deepEqual(
		searchProviders.map(({ id }) => id),
		["baidu", "langsearch", "bocha", "zhipu", "tavily", "exa", "brave"],
	);
	for (const [provider, [body, check]] of Object.entries(cases)) {
		const { calls, fetch } = recorder(json(body));
		const results = await webSearch({ provider, key: "k", query: " flower ", count: 3, freshness: "week", fetch });
		check(calls[0]);
		assert.equal(results.length, 1, provider);
		assert.match(results[0].url, /^https:\/\/\w\.example\/$/);
		assert.ok(results[0].title && results[0].snippet, provider);
	}
	const { fetch } = recorder(
		json({
			results: [
				{ title: "x", url: "javascript:alert(1)" },
				{ title: "<i>好</i>", url: "https://ok/", content: "a\n\nb" },
			],
		}),
	);
	assert.deepEqual(await webSearch({ provider: "tavily", query: "q", fetch }), [
		{ title: "好", url: "https://ok/", snippet: "a b" },
	]);
});

test("Tavily 不填 Key 用免 Key 模式；百度按汉字计宽截断查询，一天用日期范围", async () => {
	const tavily = recorder(json({ results: [] }));
	await webSearch({ provider: "tavily", query: "q", fetch: tavily.fetch });
	assert.equal(tavily.calls[0].headers["x-tavily-access-mode"], "keyless");
	assert.equal(tavily.calls[0].headers.authorization, undefined);
	const baidu = recorder(json({ references: [] }));
	await webSearch({ provider: "baidu", key: "k", query: "汉".repeat(40), freshness: "day", fetch: baidu.fetch });
	assert.equal(baidu.calls[0].body.messages[0].content, "汉".repeat(36));
	assert.deepEqual(baidu.calls[0].body.search_filter, { range: { page_time: { gte: "now-1d/d", lte: "now/d" } } });
	await assert.rejects(webSearch({ provider: "baidu", query: "q", fetch: baidu.fetch }), /填写 百度千帆 的 Key/);
	await assert.rejects(webSearch({ provider: "nope", query: "q", fetch: baidu.fetch }), /选择搜索服务/);
	await assert.rejects(webSearch({ provider: "tavily", query: "  ", fetch: baidu.fetch }), /搜索内容/);
});

test("错误翻译：Key 无效、额度、业务错误码与连不上", async () => {
	const run = (provider, response, key = "k") =>
		webSearch({ provider, key, query: "q", fetch: typeof response === "function" ? response : async () => response });
	await assert.rejects(run("exa", json({ error: "bad" }, 401)), /Exa 的 Key 无效或没有权限/);
	await assert.rejects(run("bocha", json({}, 429)), /博查 的额度已用完或请求太频繁/);
	await assert.rejects(run("tavily", json({}, 432), ""), /Tavily 免 Key 额度已用完，可以在设置 › 联网 填一个免费 Key/);
	await assert.rejects(
		run("baidu", json({ code: "QUOTA_USER_DAILY_FREE", message: "Daily free quota" }, 429)),
		/百度搜索今天的免费额度已用完/,
	);
	await assert.rejects(run("langsearch", json({ code: 500, msg: "内部错误" })), /LangSearch 返回 500：内部错误/);
	await assert.rejects(
		run("tavily", async () => {
			throw new TypeError("fetch failed");
		}),
		/无法连接 Tavily，请检查网络或代理设置。Tavily 服务器在海外，国内需要代理/,
	);
});

test("设置：缺省为模型自带搜索、服务为 Tavily 免 Key，Key 加密保存，留空保留、null 清除，加密不可用时拒绝保存", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "flower-web-search-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const path = join(directory, "web-search.json");
	// 响应体只能读一次，每次请求返回新的响应。
	const { calls, fetch } = recorder(() =>
		json({ references: [{ title: "B", url: "https://b.example/", content: "x" }] }),
	);
	const search = createWebSearch({ path, safeStorage: sealed, fetch });
	assert.deepEqual(await search.view().then(({ mode, provider, ready }) => ({ mode, provider, ready })), {
		mode: "native",
		provider: "tavily",
		ready: true,
	});
	assert.equal(await search.available(), "tavily");
	assert.equal(await search.origin(), "https://api.tavily.com", "检查的是接口，不是官网");
	// 搜索不看联网方式：是否提供 web_search 在授权时决定，一轮中途切换方式不影响这一轮已有的搜索。
	assert.equal((await search.search({ query: "flower" })).provider, "Tavily");
	assert.equal(calls.length, 1);
	await search.save({ mode: "service" });
	await search.save({ provider: "baidu", key: "" });
	// 选了需要 Key 的服务却没填 Key，视为没有可用的搜索。
	assert.equal(await search.available(), null);
	await search.save({ provider: "baidu", key: " secret-key " });
	assert.doesNotMatch(await readFile(path, "utf8"), /secret-key/);
	assert.deepEqual((await search.view()).configured.baidu, true);
	await search.save({ provider: "baidu", key: "" });
	const found = await search.search({ query: "flower" });
	assert.equal(found.provider, "百度千帆");
	assert.equal(await search.origin(), "https://qianfan.baidubce.com");
	assert.equal(calls.at(-1).headers.authorization, "Bearer secret-key");
	assert.deepEqual(await search.test({ provider: "baidu" }).then(({ count }) => count), 1);
	await search.save({ provider: "baidu", key: null });
	assert.equal((await search.view()).configured.baidu, false);
	assert.equal((await search.view()).ready, false);
	await search.save({ mode: "off" });
	// 「关闭」只是联网方式，不再是搜索服务。
	await assert.rejects(search.save({ provider: "off" }), /选择搜索服务/);
	await assert.rejects(search.save({ provider: "unknown" }), /选择搜索服务/);
	await assert.rejects(search.save({ mode: "auto" }), /选择联网方式/);
	await assert.rejects(search.save({}), /选择联网方式或搜索服务/);
	const plain = createWebSearch({
		path: join(directory, "plain.json"),
		safeStorage: { ...sealed, getSelectedStorageBackend: () => "basic_text" },
		fetch,
	});
	await assert.rejects(plain.save({ provider: "exa", key: "k" }), /系统加密不可用/);
	await writeFile(join(directory, "broken.json"), "{");
	assert.deepEqual(
		await createWebSearch({ path: join(directory, "broken.json"), safeStorage: sealed, fetch })
			.view()
			.then(({ mode, provider }) => ({ mode, provider })),
		{ mode: "native", provider: "tavily" },
	);
});

test("联网方式：旧文件按所存服务迁移，只改方式时服务与 Key 不变，没有文件时不写盘", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "flower-web-mode-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const fetch = async () => json({});
	const open = async (name, stored) => {
		const path = join(directory, name);
		if (stored) await writeFile(path, JSON.stringify(stored));
		const search = createWebSearch({ path, safeStorage: sealed, fetch });
		const { mode, provider } = await search.view();
		return { search, path, mode, provider };
	};
	// 存过服务（含代搜，代搜缺少选择时服务回落 Tavily）的继续用搜索服务；旧「关闭」不影响自带搜索，改为模型自带。
	assert.deepEqual(
		await open("baidu.json", { provider: "baidu", keys: {} }).then(({ mode, provider }) => [mode, provider]),
		["service", "baidu"],
	);
	const delegate = { provider: "model", model: { serviceId: "s-1", modelId: "m" }, keys: {} };
	assert.deepEqual(await open("model.json", delegate).then(({ mode, provider }) => [mode, provider]), [
		"service",
		"model",
	]);
	assert.deepEqual(
		await open("bad-model.json", { provider: "model", keys: {} }).then(({ mode, provider }) => [mode, provider]),
		["service", "tavily"],
	);
	assert.deepEqual(
		await open("off.json", { provider: "off", keys: {} }).then(({ mode, provider }) => [mode, provider]),
		["native", "tavily"],
	);
	assert.deepEqual(await open("empty.json", {}).then(({ mode }) => mode), "native");
	assert.deepEqual(
		await open("kept.json", { mode: "off", provider: "exa", keys: {} }).then(({ mode, provider }) => [mode, provider]),
		["off", "exa"],
	);
	// 没有文件时按缺省读取、不写盘；只改方式时所选服务与已存的 Key 原样保留。
	const fresh = await open("fresh.json");
	await assert.rejects(readFile(fresh.path, "utf8"), { code: "ENOENT" });
	await fresh.search.save({ provider: "exa", key: "exa-key" });
	const sealedKey = JSON.parse(await readFile(fresh.path, "utf8")).keys.exa;
	const view = await fresh.search.save({ mode: "service" });
	assert.deepEqual([view.mode, view.provider, view.configured.exa, view.ready], ["service", "exa", true, true]);
	assert.equal(JSON.parse(await readFile(fresh.path, "utf8")).keys.exa, sealedKey);
});

test("企业策略限定搜索服务：只列允许的，别的不能选、不能测；以前选的不在其中时改用允许的，存过的 Key 还在", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "flower-web-allowed-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const path = join(directory, "web-search.json");
	const fetch = async () => json({});
	const open = createWebSearch({ path, safeStorage: sealed, fetch });
	assert.equal((await open.view()).providers, undefined, "开源版不限定，不带这一项");
	await open.save({ mode: "service", provider: "exa", key: "exa-key" });
	const limited = createWebSearch({ path, safeStorage: sealed, fetch, allowed: ["baidu", "bocha"] });
	const view = await limited.view();
	assert.deepEqual(
		[view.mode, view.provider, view.ready, view.providers],
		["service", "baidu", false, ["baidu", "bocha"]],
	);
	await assert.rejects(limited.save({ provider: "exa" }), /企业策略只允许使用指定的搜索服务/);
	await assert.rejects(limited.save({ provider: "model", model: { serviceId: "s", modelId: "m" } }), /企业策略/);
	await assert.rejects(limited.test({ provider: "exa" }), /企业策略/);
	assert.throws(() => limited.requirePermitted("model"), /企业策略/, "代搜由 Main 执行，测试前也先过这里");
	limited.requirePermitted("baidu");
	assert.equal((await limited.save({ provider: "bocha", key: "k" })).ready, true);
	assert.ok(JSON.parse(await readFile(path, "utf8")).keys.exa, "策略撤掉后原来的 Key 照常可用");
	// 只允许代搜、还没选过模型时没有可用的服务，而不是回落到不允许的 Tavily。
	const delegate = createWebSearch({
		path: join(directory, "none.json"),
		safeStorage: sealed,
		fetch,
		allowed: ["model"],
	});
	assert.deepEqual(await delegate.view().then(({ provider, ready }) => [provider, ready]), ["model", false]);
});

test("用模型自带搜索：保存服务商与模型，缺少选择时拒绝，可用性与代搜选择随设置变化", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "flower-web-model-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const path = join(directory, "web-search.json");
	const search = createWebSearch({ path, safeStorage: sealed, fetch: async () => json({}) });
	await assert.rejects(search.save({ provider: "model" }), /请选择用于搜索的服务商与模型/);
	await search.save({ provider: "model", model: { serviceId: "s-1", modelId: "deepseek-flash" } });
	assert.equal(await search.available(), "model");
	assert.deepEqual(await search.searchModel(), { serviceId: "s-1", modelId: "deepseek-flash" });
	assert.deepEqual((await search.view()).model, { serviceId: "s-1", modelId: "deepseek-flash" });
	// 再次保存不给 model 时沿用；给了却无效（服务商还没有模型）时拒绝，已保存的选择不变。
	await search.save({ provider: "model" });
	assert.deepEqual(await search.searchModel(), { serviceId: "s-1", modelId: "deepseek-flash" });
	const before = await readFile(path, "utf8");
	await assert.rejects(
		search.save({ provider: "model", model: { serviceId: "s-2", modelId: "" } }),
		/请选择用于搜索的服务商与模型/,
	);
	assert.equal(await readFile(path, "utf8"), before);
	assert.deepEqual(await search.searchModel(), { serviceId: "s-1", modelId: "deepseek-flash" });
	// 切到别的服务后不再代搜，选择仍保留。
	await search.save({ provider: "tavily" });
	assert.equal(await search.searchModel(), undefined);
	assert.deepEqual((await search.view()).model, { serviceId: "s-1", modelId: "deepseek-flash" });
	// 文件里的代搜缺少选择时按缺省处理。
	await writeFile(join(directory, "bad.json"), JSON.stringify({ provider: "model", model: { serviceId: "" } }));
	assert.equal(
		(await createWebSearch({ path: join(directory, "bad.json"), safeStorage: sealed, fetch }).view()).provider,
		"tavily",
	);
});
