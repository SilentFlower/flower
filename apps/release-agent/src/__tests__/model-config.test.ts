/**
 * resolveModelConfig 单元测试(CHK-005 / FBK-001)
 *
 * 覆盖:推理强度取 LLM_REASONING_EFFORT;漏配 LLM_* 时启动期直接抛错。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveModelConfig } from "../agent/session.js";

describe("resolveModelConfig", () => {
	beforeEach(() => {
		vi.stubEnv("LLM_PROVIDER", "havefun-openai-responses");
		vi.stubEnv("LLM_MODEL", "gpt-6.1-sol");
		vi.stubEnv("LLM_BASE_URL", "https://llm.example.com");
		vi.stubEnv("LLM_API_KEY", "key");
		vi.stubEnv("LLM_REASONING_EFFORT", "low");
	});

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("推理强度取 LLM_REASONING_EFFORT", () => {
		expect(resolveModelConfig()).toEqual({
			provider: "havefun-openai-responses",
			modelId: "gpt-6.1-sol",
			thinkingLevel: "low",
		});
	});

	it("漏配 LLM_PROVIDER 时抛错", () => {
		vi.stubEnv("LLM_PROVIDER", "");
		expect(() => resolveModelConfig()).toThrow("LLM_PROVIDER");
	});

	it("漏配 LLM_BASE_URL 时抛错", () => {
		vi.stubEnv("LLM_BASE_URL", "");
		expect(() => resolveModelConfig()).toThrow("LLM_BASE_URL");
	});

	it("漏配 LLM_API_KEY 时抛错", () => {
		vi.stubEnv("LLM_API_KEY", "");
		expect(() => resolveModelConfig()).toThrow("LLM_API_KEY");
	});
});
