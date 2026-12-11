// 服务商接口的名称与按地址推测接口。Main 的模型设置与渲染层的服务商表单共用同一份规则。

/** 各接口的完整名称，首项为缺省接口（旧服务没有该字段）。 */
export const modelApiNames = Object.freeze({
	"openai-completions": "OpenAI 兼容（Chat Completions）",
	"openai-responses": "OpenAI Responses",
	"anthropic-messages": "Anthropic Messages",
	"google-generative-ai": "Google Gemini",
});

/** 按服务地址推测接口，用于表单自动切换。
 * @param {unknown} value 地址
 * @returns {string|undefined} 推测不出时为空
 */
export function guessModelApi(value) {
	const url = URL.parse(String(value ?? "").trim());
	if (!url) return undefined;
	const host = url.hostname.toLowerCase();
	// DeepSeek、Kimi、智谱等的 Anthropic 兼容地址都以 anthropic 路径段区分。
	if (host === "api.anthropic.com" || url.pathname.toLowerCase().split("/").includes("anthropic"))
		return "anthropic-messages";
	if (host === "generativelanguage.googleapis.com") return "google-generative-ai";
	if (host === "api.openai.com") return "openai-responses";
	return undefined;
}

if (typeof window !== "undefined") window.flowerModelApis = { modelApiNames, guessModelApi };
