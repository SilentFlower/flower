(() => {
	/**
	 * 设置中的「用量」：按时间段汇总的费用、tokens、调用次数与缓存命中，每日柱状图，按模型的占比与明细表（D3）。
	 * 进入栏目、切换时间段或窗口重新获得焦点时向 Main 读取，不做定时轮询。
	 * @param host 工作台受限接口
	 * @returns {void}
	 */
	function createUsagePage(host) {
		const { element, feedback, icon } = window.flowerUI;
		const format = window.flowerUsage;
		const by = (id) => document.getElementById(id);
		const pane = by("usage-settings");
		const status = by("usage-status");
		const currencyNames = { USD: "美元", CNY: "人民币" };
		const errorMessage = (error) =>
			String(error?.message ?? error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
		let revision = 0;
		window.flowerUI.softScroll(by("usage-table-scroll"));

		const range = () => pane.querySelector('input[name="usage-range"]:checked')?.value ?? "7d";
		const day = (ms) => {
			const date = new Date(ms);
			return `${date.getFullYear()} 年 ${date.getMonth() + 1} 月 ${date.getDate()} 日`;
		};

		function showEmpty(title, text) {
			const empty = by("usage-empty");
			const mark = element("span", "management-empty-mark");
			mark.dataset.part = "list-mark";
			mark.append(icon("chart"));
			const box = element("div", "management-empty");
			box.dataset.part = "empty-state";
			box.append(mark, element("h3", "", title), element("p", "", text));
			empty.replaceChildren(box);
			empty.hidden = false;
			by("usage-content").hidden = true;
		}

		/** 选中时间段内开始记录以来的天数，用来算平均；今天不算平均。@param {object} stats 统计 @returns {number} 天数 */
		function days(stats) {
			const midnight = (ms) => new Date(ms).setHours(0, 0, 0, 0);
			// 夏令时切换的那天不是 24 小时，四舍五入到整天。
			const recorded = Math.round((midnight(Date.now()) - midnight(stats.since)) / 86_400_000) + 1;
			return Math.max(1, Math.min(recorded, { today: 1, "7d": 7, "30d": 30 }[range()] ?? recorded));
		}

		/** 合计里的一格。@param {string} name 名称 @param {Node[]} values 数值 @param {...(string | Node)} hints 小字或进度条 @returns {HTMLElement} 一格 */
		function total(name, values, ...hints) {
			const box = element("div", "usage-total");
			box.append(element("dt", "", name), ...values);
			for (const hint of hints.filter(Boolean)) {
				const line = element("dd", "usage-total-hint");
				line.append(hint);
				box.append(line);
			}
			return box;
		}

		/** 占比条。@param {number} share 0～1 @returns {HTMLElement} 占比条 */
		function meter(share) {
			const node = element("span", "usage-meter");
			const fill = element("span");
			fill.style.width = `${Math.round(share * 1000) / 10}%`;
			node.append(fill);
			node.setAttribute("aria-hidden", "true");
			return node;
		}

		const sum = (rows, field) => rows.reduce((value, row) => value + row[field], 0);

		function totals(stats) {
			const costs = format.amounts(Object.fromEntries(stats.costs.map(({ currency, amount }) => [currency, amount])));
			const span = days(stats);
			const average = (value, unit = "") => (span > 1 ? `平均每天 ${format.tokens(value / span)}${unit}` : "");
			const calls = sum(stats.models, "calls");
			const cached = sum(stats.models, "cacheRead");
			const input = sum(stats.models, "input") + cached + sum(stats.models, "cacheWrite");
			const unified = format.unified();
			// 两种币种不能相加：各占一行，字号随之缩小。
			const money = costs.map(({ currency, amount }) => {
				const value = element("dd", "usage-money", format.money(amount, currency));
				if (costs.length > 1) value.append(element("small", "", currencyNames[currency] ?? currency));
				return value;
			});
			const spent = total(
				{ today: "今天花费", "7d": "近 7 天花费", "30d": "近 30 天花费" }[range()] ?? "累计花费",
				money.length ? money : [element("dd", "usage-money", "—")],
				!costs.length
					? "用到的模型都没有单价"
					: unified
						? unified.points
							? "按模型单价估算"
							: `按 1 美元 = ${unified.rate} 元折算`
						: "按公开标价或手动单价估算",
			);
			spent.toggleAttribute("data-split", costs.length > 1);
			const used = total("tokens", [element("dd", "", format.tokens(stats.tokens))], average(stats.tokens));
			// 简写的数字悬停可看精确值。
			if (stats.tokens >= 10_000) used.title = `${format.exact(stats.tokens)} tokens`;
			const hit = input ? cached / input : 0;
			by("usage-totals").replaceChildren(
				spent,
				used,
				total("模型调用", [element("dd", "", `${format.exact(calls)} 次`)], average(calls, " 次")),
				total("缓存命中", [element("dd", "", `${Math.round(hit * 100)}%`)], meter(hit), "命中的部分更便宜"),
			);
		}

		/**
		 * 纵轴刻度：取 1、2、2.5、5 乘以 10 的幂为间隔，最多 4 格，顶端不低于最高值。
		 * @param {number} peak 最高值 @returns {number[]} 从 0 开始的刻度
		 */
		function ticks(peak) {
			if (!peak) return [0];
			const power = 10 ** Math.floor(Math.log10(peak / 4));
			const step = [1, 2, 2.5, 5, 10].map((size) => size * power).find((size) => peak / size <= 4);
			return Array.from({ length: Math.ceil(peak / step) + 1 }, (_, index) => index * step);
		}

		function chart(stats) {
			const group = by("usage-chart-group");
			group.hidden = !stats.series;
			if (!stats.series) return;
			const { series } = stats;
			const monthly = series[0]?.label.length === 7;
			by("usage-chart-title").textContent = monthly ? "每月的 tokens" : "每天的 tokens";
			const peak = Math.max(...series.map(({ tokens }) => tokens), 0);
			const scale = ticks(peak);
			const top = scale.at(-1) || 1;
			const best = peak ? series.findIndex(({ tokens }) => tokens === peak) : -1;
			// 柱条较多时隔几根标一次日期，避免文字重叠；从最后一根往前数，今天总有标签。
			const step = Math.ceil(series.length / 8);
			const nameOf = (index) => (!monthly && index === series.length - 1 ? "今天" : series[index].label);
			const plot = element("div", "usage-plot");
			for (const value of scale) {
				const line = element("div", "usage-grid");
				line.style.setProperty("--at", String(value / top));
				line.append(element("span", "", value ? format.tokens(value) : "0"));
				line.setAttribute("aria-hidden", "true");
				plot.append(line);
			}
			const bars = series.map(({ tokens }, index) => {
				const bar = element("div", "usage-bar");
				bar.setAttribute("role", "img");
				bar.setAttribute("aria-label", `${nameOf(index)}，${format.exact(tokens)} tokens`);
				// 整张图只占一个 Tab 停靠点，左右键在柱条间移动。
				bar.tabIndex = index === series.length - 1 ? 0 : -1;
				bar.style.setProperty("--value", String(tokens / top));
				bar.append(element("span", "usage-bar-fill"));
				if (index === best) bar.append(element("span", "usage-bar-peak", format.tokens(tokens)));
				const tip = element("span", "usage-tip");
				tip.append(element("strong", "", format.tokens(tokens)), element("span", "", nameOf(index)));
				bar.append(tip);
				if ((series.length - 1 - index) % step === 0) bar.append(element("span", "usage-bar-label", nameOf(index)));
				plot.append(bar);
				return bar;
			});
			plot.addEventListener("keydown", (event) => {
				const from = bars.indexOf(event.target);
				const to = { ArrowLeft: from - 1, ArrowRight: from + 1, Home: 0, End: bars.length - 1 }[event.key];
				if (from < 0 || !bars[to]) return;
				event.preventDefault();
				bars[from].tabIndex = -1;
				bars[to].tabIndex = 0;
				bars[to].focus();
			});
			by("usage-chart").replaceChildren(plot);
			by("usage-chart-summary").textContent = peak
				? `共 ${series.length} 根柱条，最高是${nameOf(best)}的 ${format.exact(peak)} tokens。`
				: "这段时间没有用量。";
		}

		function models(stats) {
			const tokensOf = (row) => row.input + row.cacheRead + row.cacheWrite + row.output;
			const costs = stats.models.map((row) => format.amounts(row.costs));
			// 只有一种币种时按花费比，否则（没有单价，或美元与人民币并存）按 tokens 比。
			const byCost = new Set(costs.flat().map(({ currency }) => currency)).size === 1;
			const weights = stats.models.map((row, index) => (byCost ? (costs[index][0]?.amount ?? 0) : tokensOf(row)));
			const whole = weights.reduce((value, weight) => value + weight, 0);
			by("usage-shares").replaceChildren(
				...stats.models
					.map((row, index) => ({ row, weight: weights[index], cost: format.costs(row.costs) }))
					.sort((left, right) => right.weight - left.weight)
					.map(({ row, weight, cost }) => {
						const share = whole ? weight / whole : 0;
						const percent = share > 0 && share < 0.01 ? "<1%" : `${Math.round(share * 100)}%`;
						const item = element("li", "usage-share");
						const name = element("div", "usage-share-name");
						name.append(
							element("strong", "usage-model", row.model),
							element("span", "usage-service", `${row.service} · ${format.exact(row.calls)} 次调用`),
						);
						const bar = element("div", "usage-share-bar");
						const words =
							byCost && !cost
								? `${format.tokens(tokensOf(row))} tokens，没有单价`
								: `${format.tokens(tokensOf(row))} tokens，占${byCost ? "花费" : " tokens"} ${percent}`;
						bar.append(meter(share), element("span", "usage-service", words));
						item.append(name, bar, element("span", "usage-share-cost", cost || "—"));
						return item;
					}),
			);
			by("usage-models").replaceChildren(
				...stats.models.map((row) => {
					const line = element("tr");
					const name = element("th");
					name.scope = "row";
					name.append(element("span", "usage-model", row.model), element("span", "usage-service", row.service));
					const input = row.input + row.cacheRead + row.cacheWrite;
					line.append(
						name,
						...[row.calls, input, row.cacheRead, row.output].map((value) => element("td", "", format.exact(value))),
						element("td", "", format.costs(row.costs) || "—"),
					);
					return line;
				}),
			);
		}

		/** 占比条与明细表二选一。@param {boolean} table 是否看明细表 @returns {void} */
		function showTable(table) {
			by("usage-table-scroll").hidden = !table;
			by("usage-shares").hidden = table;
			by("usage-view").textContent = table ? "看占比" : "看明细表";
			by("usage-view").setAttribute("aria-pressed", String(table));
		}

		by("usage-note").textContent = `${
			format.unified() ? "" : "自动识别的单价是公开标价，不含折扣；"
		}没有单价的模型只统计 tokens。`;

		let shown = "";
		async function refresh() {
			const stamp = ++revision;
			try {
				const stats = await host.usageStats(range());
				if (stamp !== revision) return;
				feedback(status, "");
				// 切回窗口时数据多半没变：不重画，免得丢掉正在看的柱条与焦点。
				const key = JSON.stringify([range(), stats, new Date().toDateString()]);
				if (key === shown) return;
				shown = key;
				by("usage-since").textContent = stats.since
					? `从 ${day(stats.since)}起记录每次调用模型的 tokens 与费用。`
					: "每次调用模型的 tokens 与费用。";
				if (!stats.since) {
					showEmpty("还没有用量记录", "完成一次对话后会出现在这里。");
					return;
				}
				if (!stats.models.length) {
					showEmpty("这段时间没有用量记录", "换一个时间段看看。");
					return;
				}
				by("usage-empty").hidden = true;
				by("usage-content").hidden = false;
				totals(stats);
				chart(stats);
				models(stats);
			} catch (error) {
				if (stamp === revision) feedback(status, errorMessage(error), "error");
			}
		}

		by("usage-view").addEventListener("click", () => showTable(by("usage-table-scroll").hidden));
		pane.addEventListener("managemententer", () => void refresh());
		by("usage-range").addEventListener("change", () => void refresh());
		window.addEventListener("focus", () => {
			if (!pane.hidden) void refresh();
		});
	}

	window.createUsagePage = createUsagePage;
})();
