// 内置插件：首页建议。经 ctx.views.replace 提供首页建议区：从 20 条里随机取 4 条，点击追加到输入框；
// 悬停或聚焦时出现「换一批」「不再显示」（即停用本插件，可在「插件」页重新打开）；没有可用模型时上方显示连接卡片。
window.flowerPlugins.define({
	id: "home",
	name: "首页建议",
	order: 15,
	apply(ctx) {
		const { element, button, icon, toast } = ctx.components;
		const pool = [
			["folder", "浏览工作区", "说明主要目录和文件的用途", "请浏览工作区，简要说明主要目录和文件的用途。"],
			[
				"checklist",
				"提炼待办",
				"从文档里找出待办、负责人和截止日期",
				"请从工作区的相关文档中提炼待办，并标出已知的负责人和截止日期。",
			],
			[
				"table",
				"汇总数据",
				"按类别汇总工作簿，给出总量和发现",
				"请检查工作簿，按合适的类别汇总数据，并说明总量和主要发现。",
			],
			["report", "生成分析报告", "产出一份报告和一个汇总工作簿", "请分析工作区中的工作簿，生成一份分析报告和汇总工作簿。"],
			[
				"document",
				"总结文档",
				"读完一份文档，列出要点和结论",
				"请阅读工作区里最相关的文档，列出要点、结论和需要跟进的问题。",
			],
			["chart", "找出趋势", "看数据随时间怎么变化", "请找出工作簿中按时间变化的数据，说明主要趋势和异常的时间点。"],
			["search", "查找信息", "在工作区里找出处并标明文件", "请在工作区里查找与我要做的事相关的资料，列出出处和关键内容。"],
			[
				"check",
				"核对数据",
				"比对两份数据，列出不一致的地方",
				"请比对工作区中两份相关的数据，列出不一致的条目和可能的原因。",
			],
			["pencil", "起草邮件", "根据资料写一封说明进展的邮件", "请根据工作区里的资料，起草一封向相关人员说明进展的邮件。"],
			["list", "整理会议纪要", "把记录整理成结论与待办", "请把工作区中的会议记录整理成纪要：结论、待办、负责人和时间。"],
			["code", "解释代码", "说明这个项目的结构和入口", "请浏览工作区里的代码，说明项目结构、主要模块和程序入口。"],
			["terminal", "检查环境", "确认需要的工具都已安装", "请检查运行这个项目需要的工具和版本，告诉我缺什么、怎么装。"],
			["tree", "整理文件", "给出更清楚的目录安排", "请看看工作区的文件安排，提出更清楚的目录结构，先不要移动文件。"],
			[
				"target",
				"制定计划",
				"把目标拆成可执行的步骤",
				"请根据工作区里的资料，把我要完成的目标拆成步骤，并估计每步的工作量。",
			],
			["quote", "提炼观点", "找出资料里的核心观点和依据", "请从工作区的资料中提炼核心观点，并为每个观点给出依据。"],
			[
				"columns",
				"对比方案",
				"列表比较几个方案的优缺点",
				"请对比工作区里提到的几个方案，用表格列出各自的优缺点和适用情况。",
			],
			[
				"question-choice",
				"列出疑问",
				"看完资料，指出说不清楚的地方",
				"请通读工作区的资料，指出前后矛盾或说不清楚的地方。",
			],
			["clock", "梳理时间线", "按时间排出关键事件", "请从工作区的资料中按时间顺序梳理关键事件，做成一张时间线。"],
			["globe", "查资料", "联网补充背景信息", "请联网查找与工作区主题相关的最新背景资料，并注明来源。"],
			["shield", "检查风险", "找出资料里的风险和遗漏", "请检查工作区的资料，找出可能的风险、遗漏和需要确认的假设。"],
		].map(([glyph, title, detail, prompt]) => ({ glyph, title, detail, prompt }));
		const count = 4;

		/** 随机取一批，尽量避开刚显示过的。@param {object[]} [shown] 正在显示的建议 @returns {object[]} 一批建议 */
		function pick(shown = []) {
			const rest = pool.filter((item) => !shown.includes(item));
			const source = rest.length >= count ? rest : pool;
			return [...source]
				.map((item) => [Math.random(), item])
				.sort(([left], [right]) => left - right)
				.slice(0, count)
				.map(([, item]) => item);
		}

		let picks = pick();
		ctx.views.replace({
			view: "home",
			render({ connected, allowCustom }) {
				const root = element("div", "home-view");
				const list = element("div", "home-suggestion-list");
				const show = () =>
					list.replaceChildren(
						...picks.map((item) => {
							const card = button("", () => ctx.actions.appendPrompt(item.prompt), "home-suggestion");
							card.dataset.part = "home-suggestion";
							const glyph = element("span", "suggestion-icon");
							glyph.append(icon(item.glyph));
							card.append(glyph, element("strong", "", item.title), element("span", "suggestion-detail", item.detail));
							return card;
						}),
					);
				show();
				const tools = element("div", "home-tools");
				tools.append(
					button(
						"换一批",
						() => {
							picks = pick(picks);
							show();
						},
						"quiet",
					),
					button(
						"不再显示",
						async () => {
							if (!(await ctx.plugins.setEnabled("home", false))) return;
							toast("已隐藏首页建议，可在「设置 › 插件」重新打开。", {
								action: { label: "撤销", run: () => void ctx.plugins.setEnabled("home", true) },
							});
						},
						"quiet",
					),
				);
				if (!connected) {
					const card = element("div", "home-connect");
					const copy = element("div", "home-connect-copy");
					// 企业策略只允许公司提供的模型服务时（视图数据 allowCustom 为假），员工不能添加服务商：只说明登录后可用。
					const managedOnly = allowCustom === false;
					copy.append(
						element("strong", "", managedOnly ? "模型服务暂不可用" : "连接模型服务"),
						element(
							"span",
							"",
							managedOnly
								? "公司提供的模型服务登录后即可使用；已登录时请稍后再试。"
								: "填好服务商地址与 API Key，就能开始干活。",
						),
					);
					card.append(
						copy,
						button(managedOnly ? "查看模型服务" : "连接模型服务", () => ctx.actions.openSettings("models"), "primary"),
					);
					root.append(card);
				}
				root.append(list, tools);
				return root;
			},
		});
	},
});
