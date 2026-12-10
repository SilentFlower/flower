(() => {
	/**
	 * 设置中的「用量」：按时间段汇总的 tokens 与费用、每日柱状图和按模型明细（D3）。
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
			mark.append(icon("chart"));
			const box = element("div", "management-empty");
			box.append(mark, element("h3", "", title), element("p", "", text));
			empty.replaceChildren(box);
			empty.hidden = false;
			by("usage-content").hidden = true;
		}

		function totals(stats) {
			const list = by("usage-totals");
			const item = (name, value, hint) => {
				const box = element("div", "usage-total");
				box.append(element("dt", "", name), element("dd", "", value));
				if (hint) box.append(element("dd", "usage-total-hint", hint));
				return box;
			};
			list.replaceChildren(
				item("tokens", format.tokens(stats.tokens), stats.tokens >= 10_000 ? format.exact(stats.tokens) : ""),
				...stats.costs.map(({ currency, amount }) =>
					item(`费用（${currencyNames[currency] ?? currency}）`, format.money(amount, currency)),
				),
			);
			if (!stats.costs.length) list.append(item("费用", "—", "这段时间的模型都没有单价"));
		}

		function chart(stats) {
			const group = by("usage-chart-group");
			group.hidden = !stats.series;
			if (!stats.series) return;
			const monthly = stats.series[0]?.label.length === 7;
			by("usage-chart-title").textContent = monthly ? "每月 tokens" : "每日 tokens";
			const node = by("usage-chart");
			const peak = Math.max(...stats.series.map(({ tokens }) => tokens), 0);
			// 柱条较多时隔几根标一次日期，避免文字重叠。
			const step = Math.ceil(stats.series.length / 8);
			node.replaceChildren(
				...stats.series.map(({ label, tokens }, index) => {
					const bar = element("div", "usage-bar");
					bar.title = `${label} · ${format.exact(tokens)} tokens`;
					const fill = element("span", "usage-bar-fill");
					fill.style.setProperty("--value", String(peak ? tokens / peak : 0));
					const caption = element("span", "usage-bar-label", index % step === 0 ? label : "");
					bar.append(fill, caption);
					return bar;
				}),
			);
			const top = stats.series.find(({ tokens }) => tokens === peak);
			node.setAttribute(
				"aria-label",
				peak
					? `${monthly ? "每月" : "每日"} tokens 柱状图，共 ${stats.series.length} 根，最高为 ${top.label} 的 ${format.exact(peak)}`
					: "这段时间没有用量",
			);
		}

		function models(stats) {
			by("usage-models").replaceChildren(
				...stats.models.map((row) => {
					const line = element("tr");
					const name = element("th");
					name.scope = "row";
					name.append(element("span", "usage-model", row.model), element("span", "usage-service", row.service));
					const input = row.input + row.cacheRead + row.cacheWrite;
					line.append(
						name,
						...[row.calls, input, row.output, row.cacheRead].map((value) => element("td", "", format.exact(value))),
						element("td", "", format.costs(row.costs) || "—"),
					);
					return line;
				}),
			);
		}

		async function refresh() {
			const stamp = ++revision;
			try {
				const stats = await host.usageStats(range());
				if (stamp !== revision) return;
				feedback(status, "");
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

		pane.addEventListener("managemententer", () => void refresh());
		by("usage-range").addEventListener("change", () => void refresh());
		window.addEventListener("focus", () => {
			if (!pane.hidden) void refresh();
		});
	}

	window.createUsagePage = createUsagePage;
})();
