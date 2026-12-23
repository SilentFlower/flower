/**
 * 页面入口：提供登录界面（ctx.views.replace 的 login 视图，只有企业策略指定的登录扩展能登记）与演示设置页。
 * @param {object} ctx 插件上下文（见 plugin-kit/README.md「入口与 ctx」）
 */
export function activate(ctx) {
	const { element, button, heading, group, row, feedback } = ctx.components;
	ctx.views.replace({
		view: "login",
		render({ product }) {
			const form = element("form", "login-demo-form");
			const input = element("input");
			input.placeholder = "用户名";
			input.maxLength = 40;
			input.autocomplete = "off";
			input.setAttribute("aria-label", "用户名");
			const submit = button("登录", () => {}, "primary");
			submit.type = "submit";
			const status = feedback();
			form.addEventListener("submit", async (event) => {
				event.preventDefault();
				submit.disabled = true;
				try {
					await ctx.invoke("sign-in", input.value);
				} catch (error) {
					status.show(error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, ""), "error");
				} finally {
					submit.disabled = false;
				}
			});
			form.append(
				element("p", "login-demo-hint", `演示登录：输入任意用户名进入 ${product}。`),
				input,
				submit,
				status.node,
			);
			return form;
		},
	});

	ctx.settings.add({
		id: "login-demo",
		title: "演示登录",
		icon: "shield",
		group: "main",
		order: 920,
		mount(pane) {
			const user = element("span");
			const lifetime = element("select");
			lifetime.setAttribute("aria-label", "令牌有效期");
			for (const minutes of [2, 6, 30]) {
				const option = element("option", "", `${minutes} 分钟`);
				option.value = String(minutes);
				lifetime.append(option);
			}
			const failing = element("input");
			failing.type = "checkbox";
			failing.setAttribute("aria-label", "模拟刷新失败");
			const status = feedback();
			const showUser = () => {
				user.textContent = ctx.identity()?.user.name ?? "未登录";
			};
			const load = async () => {
				try {
					const state = await ctx.invoke("settings");
					lifetime.value = String(state.lifetime);
					failing.checked = state.failRefresh;
				} catch (error) {
					status.show(error.message, "error");
				}
			};
			const save = async () => {
				try {
					await ctx.invoke("save-settings", { lifetime: Number(lifetime.value), failRefresh: failing.checked });
					status.show("已保存，下次登录或刷新时生效。");
				} catch (error) {
					status.show(error.message, "error");
				}
			};
			lifetime.addEventListener("change", save);
			failing.addEventListener("change", save);
			const general = group("演示");
			general.rows.append(
				row("当前用户", "", user),
				row("令牌有效期", "到期前 5 分钟刷新（至少隔 1 分钟）", lifetime),
				row("模拟刷新失败", "刷新失败 1 分钟后重试一次，到期后回到登录界面", failing),
			);
			pane.append(heading("演示登录", "示范企业版登录关卡：静默登录、令牌刷新、退出登录。"), general.node, status.node);
			showUser();
			void load();
			ctx.on("identity", showUser);
			ctx.on("navigate", (id) => {
				if (id === "login-demo") void load();
			});
		},
	});
}
