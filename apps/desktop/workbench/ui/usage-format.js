window.flowerUsage = (() => {
	const symbols = { USD: "$", CNY: "¥" };
	const order = ["USD", "CNY"];

	/** 一次或一轮用量的总 tokens：输入（含缓存读写）加输出。@param {object} usage 用量 @returns {number} 总数 */
	function total(usage) {
		return (usage?.input ?? 0) + (usage?.cacheRead ?? 0) + (usage?.cacheWrite ?? 0) + (usage?.output ?? 0);
	}

	/** 精确数字，千分位分隔。@param {number} value 数值 @returns {string} 如「12,340」 */
	function exact(value) {
		return Math.round(value).toLocaleString("en-US");
	}

	/** 简写的 tokens 数：1 万以下写全，以上按万、亿保留一位小数。@param {number} value 数值 @returns {string} 如「8,412」「1.8 万」 */
	function tokens(value) {
		if (value < 10_000) return exact(value);
		const [unit, size] = value < 100_000_000 ? ["万", 10_000] : ["亿", 100_000_000];
		return `${String(Math.round((value / size) * 10) / 10)} ${unit}`;
	}

	/**
	 * 费用：不小于 1 保留 2 位，0.01 起保留 3 位，更小保留 4 位，再小写「<$0.0001」。
	 * 企业的积分写在数字后面：100 起取整，1 起最多 1 位小数，更小最多 2 位。
	 * @param {number} amount 金额 @param {string} currency 币种或积分的名字 @returns {string} 如「$0.042」「3.2 积分」
	 */
	function money(amount, currency) {
		if (currency === unified()?.points?.name) {
			if (amount > 0 && amount < 0.01) return `<0.01 ${currency}`;
			const maximumFractionDigits = amount >= 100 ? 0 : amount >= 1 ? 1 : 2;
			return `${amount.toLocaleString("en-US", { maximumFractionDigits })} ${currency}`;
		}
		const symbol = symbols[currency] ?? `${currency} `;
		if (amount > 0 && amount < 0.0001) return `<${symbol}0.0001`;
		const digits = amount >= 1 || amount === 0 ? 2 : amount >= 0.01 ? 3 : 4;
		return `${symbol}${amount.toFixed(digits)}`;
	}

	/**
	 * 企业策略指定的显示币种、汇率（1 美元折合的人民币）与积分（1 个显示币种折合多少），开源版没有。
	 * @returns {{currency: string, rate: number, points?: {name: string, per: number}} | undefined} 设置
	 */
	const unified = () => window.flower?.policy?.usage;

	/**
	 * 要显示的各币种金额，美元在前。企业策略指定了显示币种或积分时全部折算成那一种；记账仍按单价原来的币种，这里只改显示。
	 * @param {object} costs 币种 → 金额 @returns {{currency: string, amount: number}[]} 金额，没有单价时为空
	 */
	function amounts(costs) {
		const list = Object.entries(costs ?? {})
			.map(([currency, amount]) => ({ currency, amount }))
			.sort((left, right) => (order.indexOf(left.currency) + 1 || 9) - (order.indexOf(right.currency) + 1 || 9));
		const target = unified();
		if (!target || !list.length) return list;
		const convert = ({ currency, amount }) =>
			currency === target.currency ? amount : target.currency === "CNY" ? amount * target.rate : amount / target.rate;
		const amount = list.reduce((sum, item) => sum + convert(item), 0);
		const { points } = target;
		return [points ? { currency: points.name, amount: amount * points.per } : { currency: target.currency, amount }];
	}

	/** 按币种分开的费用，美元在前，用「 + 」连接；没有单价时为空。@param {object} costs 币种 → 金额 @returns {string} 费用 */
	function costs(costs) {
		return amounts(costs)
			.map(({ currency, amount }) => money(amount, currency))
			.join(" + ");
	}

	/** 输出速度。@param {number} output 输出 tokens @param {number} outputMs 输出用时 @returns {string} 如「42 tokens/秒」，没有用时为空 */
	function speed(output, outputMs) {
		return outputMs > 0 && output > 0 ? `${exact(output / (outputMs / 1000))} tokens/秒` : "";
	}

	/** 标题行的一句话用量：总 tokens 与费用，总数为 0 时为空。@param {object} usage 用量 @returns {string} 如「1.8 万 tokens · $0.042」 */
	function summary(usage) {
		const count = total(usage);
		if (!count) return "";
		const cost = costs(usage.costs);
		return `${tokens(count)} tokens${cost ? ` · ${cost}` : ""}`;
	}

	/**
	 * 「本轮用量」的明细行。升级前的回答只有归档的 tokens（legacy），不列模型、速度、调用次数与费用。
	 * @param {object} usage 用量 @param {boolean} legacy 是否只有归档 tokens
	 * @returns {[string, string][]} 名称与值
	 */
	function details(usage, legacy) {
		const input = usage.input + usage.cacheRead + usage.cacheWrite;
		const rows = [];
		if (!legacy && usage.models?.length) rows.push(["模型", usage.models.join("、")]);
		rows.push(["输入", `${exact(input)}${usage.cacheRead ? `（缓存命中 ${exact(usage.cacheRead)}）` : ""}`]);
		rows.push(["输出", `${exact(usage.output)}${usage.reasoning ? `（推理 ${exact(usage.reasoning)}）` : ""}`]);
		if (legacy) return rows;
		const rate = speed(usage.output, usage.outputMs);
		if (rate) rows.push(["速度", rate]);
		rows.push(["调用", `${usage.calls} 次模型${usage.subagentCalls ? `（子代理 ${usage.subagentCalls} 次）` : ""}`]);
		const cost = costs(usage.costs);
		if (cost) rows.push(["费用", cost]);
		return rows;
	}

	return { total, exact, tokens, money, unified, amounts, costs, speed, summary, details };
})();
