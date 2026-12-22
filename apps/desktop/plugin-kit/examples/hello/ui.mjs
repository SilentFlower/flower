import { greeting } from "./lib/greeting.mjs";

/**
 * 插件入口：只经 ctx 使用 Flower 的能力，登记的东西停用时由 Flower 自动撤下。须同步完成。
 * @param {object} ctx 插件上下文（见 plugin-kit/README.md「入口与 ctx」）
 * @returns {() => void} 收尾函数，停用时调用（这里没有要收尾的，只为示范）
 */
export function activate(ctx) {
	const { element, button, toast } = ctx.components;

	// 设置页：自己的元素用以插件 id 开头的类名，配色只用公开变量（见 ui.css）。
	ctx.settings.add({
		id: "hello",
		title: "你好插件",
		icon: "sparkle",
		group: "main",
		order: 900,
		mount(pane) {
			const card = element("section", "hello-card");
			const count = element("p", "hello-count");
			const show = () => {
				count.textContent = `已经打过 ${ctx.storage.get("greeted") ?? 0} 次招呼。`;
			};
			card.append(
				element("h2", "hello-title", "你好插件"),
				element("p", "", greeting()),
				count,
				button("再打一次招呼", () => {
					ctx.storage.set("greeted", (ctx.storage.get("greeted") ?? 0) + 1);
					show();
					toast(greeting());
				}),
			);
			show();
			pane.append(card);
			return {};
		},
	});

	// 输入框：按钮把问候语接在输入框内容之后；「+」菜单里放同样的操作。
	const insert = () => ctx.actions.appendPrompt(greeting());
	ctx.composer.addButton({ id: "hello", title: "插入问候语", icon: "sparkle", onClick: insert });
	ctx.composer.addMenuItem({ id: "hello", label: "插入问候语", icon: "sparkle", onSelect: insert });

	return () => {};
}
