/**
 * 页面入口：设置页里改关键词、暂停模型调用，查看最近的工作台事件。
 * @param {object} ctx 插件上下文（见 plugin-kit/README.md「入口与 ctx」）
 */
export function activate(ctx) {
	const { element, button, heading, group, row, feedback } = ctx.components;
	ctx.settings.add({
		id: "audit-demo",
		title: "审计演示",
		icon: "shield",
		group: "main",
		order: 930,
		mount(pane) {
			const field = (label) => {
				const input = element("input");
				input.setAttribute("aria-label", label);
				input.placeholder = "用顿号分隔，如：导出、外发";
				return input;
			};
			const ask = field("要人工确认的关键词");
			const deny = field("直接拒绝的关键词");
			const block = element("input");
			block.type = "checkbox";
			block.setAttribute("aria-label", "暂停模型调用");
			const status = feedback();
			const list = element("ol", "audit-demo-events");
			const saved = element("ol", "audit-demo-snapshots");
			const split = (text) => text.split(/[、,，\s]+/).filter(Boolean);
			const show = async () => {
				try {
					const rules = await ctx.invoke("rules");
					ask.value = rules.ask.join("、");
					deny.value = rules.deny.join("、");
					block.checked = rules.blockModels;
					const kept = await ctx.invoke("snapshots");
					saved.replaceChildren(
						...kept
							.slice(-10)
							.reverse()
							.map(({ seq, path, size, gap }) =>
								element("li", "", `#${seq} ${path} ${gap ? `（缺口：${gap}）` : `${size} 字节`}`),
							),
					);
					const recent = await ctx.invoke("events");
					list.replaceChildren(
						...recent
							.slice(-20)
							.reverse()
							.map(({ event, at, ...rest }) =>
								element("li", "", `${new Date(at).toLocaleTimeString()} ${event} ${JSON.stringify(rest).slice(0, 160)}`),
							),
					);
				} catch (error) {
					status.show(error.message, "error");
				}
			};
			const save = button(
				"保存",
				async () => {
					try {
						await ctx.invoke("save-rules", {
							ask: split(ask.value),
							deny: split(deny.value),
							blockModels: block.checked,
						});
						status.show("已保存，下一次调用起生效。");
					} catch (error) {
						status.show(error.message, "error");
					}
				},
				"secondary",
			);
			const rules = group("规则");
			rules.rows.append(
				row("要人工确认", "命令、文件、网址或 MCP 调用里出现时弹确认卡", ask),
				row("直接拒绝", "命令、文件、网址或 MCP 调用里出现时拒绝并把理由交给模型；文件路径里出现时不许写入", deny),
				row("暂停模型调用", "对话、标题、记忆整理等全部模型调用按失败结束", block),
				row("", "", save),
			);
			const recent = group(
				"最近的事件",
				button("刷新", () => void show()),
			);
			recent.rows.append(list);
			const snapshots = group("写入快照");
			snapshots.rows.append(saved);
			pane.append(
				heading("审计演示", "示范企业扩展的工具调用、模型调用与文件写入裁决，工作台事件与写入快照的订阅。"),
				rules.node,
				snapshots.node,
				recent.node,
				status.node,
			);
			void show();
			ctx.on("navigate", (id) => {
				if (id === "audit-demo") void show();
			});
		},
	});
}
