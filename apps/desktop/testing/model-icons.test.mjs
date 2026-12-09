import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

function load() {
	const window = {};
	runInNewContext(readFileSync(new URL("../workbench/ui/model-icons.js", import.meta.url), "utf8"), { window });
	return window.flowerModelIcons.match;
}

test("原 9 家与新增 10 家按模型名开头匹配，带厂商前缀与大小写不影响", () => {
	const match = load();
	for (const [id, family, file] of [
		["gpt-4o", "openai", "openai.svg"],
		["o3-mini", "openai", "openai.svg"],
		["deepseek-chat", "deepseek", "deepseek-color.svg"],
		["anthropic/claude-fable-5-1", "anthropic", "claude-color.svg"],
		["gemini-2.5-pro", "gemini", "gemini-color.svg"],
		["Qwen3-235B", "qwen", "qwen-color.svg"],
		["x-ai/grok-4", "grok", "grok.svg"],
		["kimi-k2", "moonshot", "moonshot.svg"],
		["glm-4.6", "zhipu", "zhipu-color.svg"],
		["codestral-latest", "mistral", "mistral-color.svg"],
		["doubao-seed-1.6", "doubao", "doubao-color.svg"],
		["ERNIE-4.5-turbo", "wenxin", "wenxin-color.svg"],
		["baidu/wenxin-x1", "wenxin", "wenxin-color.svg"],
		["hunyuan-turbos", "hunyuan", "hunyuan-color.svg"],
		["MiniMax-M2", "minimax", "minimax-color.svg"],
		["abab6.5s-chat", "minimax", "minimax-color.svg"],
		["01-ai/yi-large", "yi", "yi-color.svg"],
		["step-2-16k", "stepfun", "stepfun-color.svg"],
		["Baichuan4", "baichuan", "baichuan-color.svg"],
		["meta-llama/Llama-3.3-70B-Instruct", "meta", "meta-color.svg"],
		["gemma-3-27b-it", "gemma", "gemma-color.svg"],
		["generalv3.5", "spark", "spark-color.svg"],
		["spark-max", "spark", "spark-color.svg"],
	])
		assert.deepEqual({ ...match(id) }, { family, file }, id);
});

test("认不出的模型为灰色芯片，相近的名字不误认", () => {
	const match = load();
	for (const id of ["local-test", "finance-assistant-v2", "stepwise-planner", "yimi-1", "", undefined])
		assert.deepEqual({ ...match(id) }, { family: "other", file: "unknown.svg" }, String(id));
	// Gemini 仍归 Google Gemini，不被 Gemma 规则吞掉。
	assert.equal(match("google/gemini-2.0-flash").family, "gemini");
});
