/**
 * 页面入口：与用户插件同一套 ctx；随安装包提供的扩展另有 ctx.invoke，调到自己在主进程登记的方法。
 * @param {object} ctx 插件上下文（见 plugin-kit/README.md「入口与 ctx」）
 */
export function activate(ctx) {
	const { element, button, heading, group, row, feedback } = ctx.components;
	ctx.settings.add({
		id: "trusted-demo",
		title: "示例企业扩展",
		icon: "grip",
		group: "main",
		order: 910,
		mount(pane) {
			const calls = element("span", "trusted-demo-calls");
			const token = element("span", "trusted-demo-token");
			const input = element("input");
			input.type = "password";
			input.placeholder = "示例令牌";
			input.setAttribute("aria-label", "示例令牌");
			const status = feedback();
			const refresh = async () => {
				try {
					const state = await ctx.invoke("status");
					calls.textContent = `查询过 ${state.calls} 次订单。`;
					token.textContent = state.token ? "已保存（加密）" : "未保存";
				} catch (error) {
					status.show(error.message, "error");
				}
			};
			const save = button(
				"保存",
				async () => {
					try {
						await ctx.invoke("save-token", input.value);
						input.value = "";
						status.show("示例令牌已加密保存。");
						await refresh();
					} catch (error) {
						status.show(error.message, "error");
					}
				},
				"secondary",
			);
			const general = group("状态");
			general.rows.append(row("订单查询", calls), row("示例令牌", token), row("更新令牌", "", input, save));
			pane.append(
				heading("示例企业扩展", "演示主进程工具、系统提示、页面调用与密钥加密保存。"),
				general.node,
				status.node,
			);
			void refresh();
			// 页面只挂载一次；之后每次打开都重新读一次主进程状态（对话里查过订单，次数会变）。登记随插件停用撤下。
			ctx.on("navigate", (id) => {
				if (id === "trusted-demo") void refresh();
			});
		},
	});
}
