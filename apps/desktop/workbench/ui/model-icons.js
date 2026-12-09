window.flowerModelIcons = (() => {
	// 按模型名（转小写）开头匹配厂商。新增厂商追加在末尾，不改变已有厂商的匹配结果。
	const families = [
		[/^(?:openai\/)?(?:gpt-|o[134](?:-|$))/, "openai", "openai.svg"],
		[/^(?:deepseek-ai\/)?deepseek/, "deepseek", "deepseek-color.svg"],
		[/^(?:anthropic\/)?claude/, "anthropic", "claude-color.svg"],
		[/^(?:google\/)?gemini/, "gemini", "gemini-color.svg"],
		[/^(?:alibaba\/)?(?:qwen|qwq)/, "qwen", "qwen-color.svg"],
		[/^(?:x-ai\/|xai\/)?grok/, "grok", "grok.svg"],
		[/^(?:moonshot(?:ai)?\/)?(?:kimi|moonshot)/, "moonshot", "moonshot.svg"],
		[/^(?:z-ai\/|zhipu\/)?glm-/, "zhipu", "zhipu-color.svg"],
		[/^(?:mistralai\/)?(?:mistral|codestral|pixtral|ministral)/, "mistral", "mistral-color.svg"],
		[/^(?:bytedance\/)?doubao/, "doubao", "doubao-color.svg"],
		[/^(?:baidu\/)?(?:ernie|wenxin)/, "wenxin", "wenxin-color.svg"],
		[/^(?:tencent\/)?hunyuan/, "hunyuan", "hunyuan-color.svg"],
		[/^(?:minimax\/)?(?:minimax|abab)/, "minimax", "minimax-color.svg"],
		[/^(?:01-ai\/)?yi-/, "yi", "yi-color.svg"],
		[/^(?:stepfun\/)?step-/, "stepfun", "stepfun-color.svg"],
		[/^(?:baichuan-inc\/)?baichuan/, "baichuan", "baichuan-color.svg"],
		[/^(?:meta-llama\/)?llama/, "meta", "meta-color.svg"],
		[/^(?:google\/)?gemma/, "gemma", "gemma-color.svg"],
		[/^(?:iflytek\/)?(?:spark|generalv)/, "spark", "spark-color.svg"],
	];

	/**
	 * 按模型名找厂商图标。
	 * @param {string} id 模型名
	 * @returns {{family: string, file: string}} 厂商键与 ui/models 下的文件名，认不出时为 other 与 unknown.svg
	 */
	function match(id = "") {
		const found = families.find(([pattern]) => pattern.test(id.toLowerCase()));
		return found ? { family: found[1], file: found[2] } : { family: "other", file: "unknown.svg" };
	}

	return { match };
})();
