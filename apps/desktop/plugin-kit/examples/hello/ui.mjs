import { greeting } from "./lib/greeting.mjs";

/**
 * 插件入口：只经 ctx 使用 Flower 的能力，登记的东西停用时由 Flower 自动撤下。须同步完成。
 * @param {object} ctx 插件上下文（见 plugin-kit/README.md「入口与 ctx」）
 * @returns {() => void} 收尾函数，停用时调用：清掉还没到点的提醒
 */
export function activate(ctx) {
	const { element, button, toggle, heading, group, row, feedback, toast } = ctx.components;

	// 输入框编排：按钮栏放到输入区上面。设置页里的开关决定用不用，关掉即注销、回到 Flower 的版式。
	let restoreComposer;
	const arrangeComposer = (on) => {
		restoreComposer?.();
		restoreComposer = undefined;
		if (!on) return;
		restoreComposer = ctx.composer.layout({
			render(parts) {
				const stack = element("div", "hello-composer");
				stack.append(parts.toolbar, parts.input);
				return stack;
			},
		});
	};
	arrangeComposer(ctx.storage.get("toolbar-on-top") === true);

	// 消息编排：回复画成一张卡片，署名、状态、用量与操作按钮放到卡片底部一行；空出来的消息头没放，Flower 把它隐藏。
	// 群聊成员的发言用自己的一套零件（头像、名字、交接标记、改过的文件），同样画成卡片。
	// 只在每轮首次显示与开关切换时调用，流式输出时 Flower 原地更新这些零件。
	let restoreMessages;
	const arrangeMessages = (on) => {
		restoreMessages?.();
		restoreMessages = undefined;
		if (!on) return;
		restoreMessages = ctx.messages.layout({
			surfaces: ["main", "group"],
			member(parts) {
				const card = element("div", "hello-card");
				const foot = element("div", "hello-card-foot");
				foot.append(parts.avatar, parts.name, parts.handoff, parts.status, parts.actions);
				card.append(parts.steps, parts.body, parts.files, parts.failure, foot);
				return card;
			},
			reply(parts) {
				const card = element("div", "hello-card");
				const foot = element("div", "hello-card-foot");
				foot.append(parts.author, parts.status, parts.usage, parts.actions);
				card.append(
					parts.steps,
					parts.content,
					...[parts.plan, parts.failure, parts.details, parts.deliverables, parts.changes].filter(Boolean),
					foot,
				);
				return card;
			},
		});
	};
	arrangeMessages(ctx.storage.get("card-replies") === true);

	// 零件替换：输入区换成自己的编辑器（带字数），发送键换成文字按钮；其余零件照旧。
	// Flower 的输入框仍是文字来源：编辑器的输入与光标经 api.sync 写回，按键经 api.key 交给 Flower
	// （回车发送、↑ 召回、「@」「/」补全列表），Flower 改了文字（召回、发送后清空、切会话）时调 update。
	const restoreEditor = [];
	const replaceComposer = (on) => {
		for (const dispose of restoreEditor.splice(0)) dispose();
		if (!on) return;
		restoreEditor.push(
			ctx.composer.replace({
				part: "input",
				mount(el, api) {
					const editor = element("textarea", "hello-editor");
					editor.rows = 2;
					editor.setAttribute("aria-label", "任务");
					const count = element("span", "hello-editor-count");
					const sync = () => {
						api.sync(editor.value, editor.selectionStart);
						count.textContent = `${editor.value.length} 字`;
					};
					editor.addEventListener("input", sync);
					// 只移光标（方向键、点击）也同步，补全列表按新光标重查。
					editor.addEventListener("keyup", sync);
					editor.addEventListener("pointerup", sync);
					editor.addEventListener("keydown", (event) => {
						if (api.key(event)) event.preventDefault();
					});
					el.append(editor, count);
					return {
						update({ text, caret, placeholder, disabled, maxLength }) {
							if (editor.value !== text) {
								editor.value = text;
								editor.setSelectionRange(caret, caret);
							}
							editor.placeholder = placeholder;
							editor.disabled = disabled;
							// 与 Flower 的输入框同一长度上限：超长的粘贴会自动变成附件。
							editor.maxLength = maxLength;
							count.textContent = `${text.length} 字`;
						},
						focus: () => editor.focus(),
					};
				},
			}),
			ctx.composer.replace({
				part: "send",
				mount(el) {
					// 发送键的按钮由 Flower 保留（点击、回车、禁用都照常），这里只换按钮里的内容，不能再放按钮。
					const label = element("span", "hello-send", "发送");
					el.append(label);
					return {
						update({ state }) {
							label.textContent = { stop: "停止", queue: "排队" }[state] ?? "发送";
						},
					};
				},
			}),
		);
	};
	replaceComposer(ctx.storage.get("own-editor") === true);

	// 正文替换：回复正文按纯文字显示（不渲染 Markdown）。每段正文挂载一次，流式输出时随原文调 update。
	let restoreBody;
	const replaceBody = (on) => {
		restoreBody?.();
		restoreBody = undefined;
		if (!on) return;
		restoreBody = ctx.messages.replace({
			part: "body",
			mount(el) {
				const text = element("p", "hello-plain");
				el.append(text);
				return {
					update(state) {
						text.textContent = state.text;
						text.classList.toggle("hello-plain-live", !state.done);
					},
				};
			},
		});
	};
	replaceBody(ctx.storage.get("plain-replies") === true);

	// 骨架：侧栏放到右边、右栏放到主区左边，顶上加一排自己的导航；标题栏里在标题前加一个标记。
	// 主区与右栏的列宽要写 var(--track-main)、var(--track-panel)：右栏开合、窄窗与扩窗时 Flower 按状态改它们。
	const restoreSkeleton = [];
	const arrangeSkeleton = (on) => {
		for (const dispose of restoreSkeleton.splice(0)) dispose();
		if (!on) return;
		restoreSkeleton.push(
			ctx.layout.arrange({
				areas: ["hello-nav hello-nav hello-nav", "panel main sidebar"],
				columns: "var(--track-panel) var(--track-main) var(--track-sidebar)",
				rows: "40px minmax(0, 1fr)",
				regions: {
					"hello-nav"(el) {
						const bar = element("nav", "hello-nav");
						bar.setAttribute("aria-label", "你好插件导航");
						bar.append(
							button("新会话", () => ctx.actions.newSession(), "quiet"),
							button("你好插件", () => ctx.actions.openSettings("hello"), "quiet"),
						);
						el.append(bar);
					},
				},
			}),
			ctx.layout.titlebar({
				render(parts) {
					const row = element("div", "hello-titlebar");
					row.append(element("span", "hello-titlebar-badge", "你好"), parts.title, parts.update, parts.actions);
					return row;
				},
			}),
		);
	};
	arrangeSkeleton(ctx.storage.get("own-skeleton") === true);

	// 设置页：标题区、分组与设置行用公共部件，和 Flower 自带的设置页长得一样；要随时改的提示传自己的元素。
	ctx.settings.add({
		id: "hello",
		title: "你好插件",
		icon: "sparkle",
		group: "main",
		order: 900,
		mount(pane) {
			const count = element("span", "hello-count");
			const status = feedback();
			const show = () => {
				count.textContent = `已经打过 ${ctx.storage.get("greeted") ?? 0} 次招呼。`;
			};
			const greet = button(
				"打个招呼",
				() => {
					ctx.storage.set("greeted", (ctx.storage.get("greeted") ?? 0) + 1);
					show();
					status.show(greeting());
				},
				"secondary",
			);
			const general = group("问候");
			general.rows.append(row("今天的问候", element("span", "hello-greeting", greeting())), row("招呼次数", count, greet));
			const onTop = toggle("输入框按钮放到上面", ctx.storage.get("toolbar-on-top") === true);
			onTop.addEventListener("change", () => {
				const on = onTop.getAttribute("aria-checked") === "true";
				ctx.storage.set("toolbar-on-top", on);
				arrangeComposer(on);
			});
			general.rows.append(row("输入框按钮放到上面", "演示输入框编排：按钮栏挪到输入区上方。", onTop));
			const cards = toggle("卡片式回复", ctx.storage.get("card-replies") === true);
			cards.addEventListener("change", () => {
				const on = cards.getAttribute("aria-checked") === "true";
				ctx.storage.set("card-replies", on);
				arrangeMessages(on);
			});
			general.rows.append(row("卡片式回复", "演示消息编排：回复画成卡片，署名、状态与操作按钮放到底部。", cards));
			const editor = toggle("自己的输入区与发送键", ctx.storage.get("own-editor") === true);
			editor.addEventListener("change", () => {
				const on = editor.getAttribute("aria-checked") === "true";
				ctx.storage.set("own-editor", on);
				replaceComposer(on);
			});
			general.rows.append(
				row("自己的输入区与发送键", "演示零件替换：输入区换成带字数的编辑器，发送键换成文字按钮。", editor),
			);
			const plain = toggle("纯文字回复", ctx.storage.get("plain-replies") === true);
			plain.addEventListener("change", () => {
				const on = plain.getAttribute("aria-checked") === "true";
				ctx.storage.set("plain-replies", on);
				replaceBody(on);
			});
			general.rows.append(row("纯文字回复", "演示正文替换：回复正文不渲染 Markdown，按原文显示。", plain));
			const skeleton = toggle("换一种骨架", ctx.storage.get("own-skeleton") === true);
			skeleton.addEventListener("change", () => {
				const on = skeleton.getAttribute("aria-checked") === "true";
				ctx.storage.set("own-skeleton", on);
				arrangeSkeleton(on);
			});
			general.rows.append(
				row("换一种骨架", "演示骨架编排：侧栏在右、右栏在左、顶上一排导航，标题栏加一个标记。", skeleton),
			);
			pane.append(
				heading(
					"你好插件",
					"示例：顶部公告条、设置页、骨架与标题栏编排、输入框与回复的编排、零件替换、输入框按钮、回复按钮、步骤卡片、右键菜单、快捷键（Ctrl+Shift+H）、托盘提醒与一款皮肤。",
				),
				general.node,
				status.node,
			);
			show();
			return {};
		},
	});

	// 顶部公告条：标题栏下方、横跨主区与右栏，Flower 的界面整体下移让出位置。点「知道了」注销这块区域，布局复原。
	if (!ctx.storage.get("notice-closed")) {
		const close = ctx.layout.addRegion({
			id: "hello-notice",
			edge: "top",
			size: 36,
			render(el) {
				const bar = element("div", "hello-notice");
				const dismiss = button("知道了", () => {
					ctx.storage.set("notice-closed", true);
					close();
				});
				bar.append(element("span", "", "你好插件的公告条：插件可以在窗口四边放自己的区域。"), dismiss);
				el.append(bar);
			},
		});
	}

	// 输入框：按钮把问候语接在输入框内容之后；「+」菜单里放同样的操作。
	const insert = () => ctx.actions.appendPrompt(greeting());
	ctx.composer.addButton({ id: "hello", title: "插入问候语", icon: "sparkle", onClick: insert });
	ctx.composer.addMenuItem({ id: "hello", label: "插入问候语", icon: "sparkle", onSelect: insert });

	// 回复按钮：不给 when 时回复结束后出现在操作条里；点击时拿到这条回复的原文。
	// 回复按钮在主会话、侧边追问与群聊都有（surfaces 缺省只在主会话）；群聊的回复带发言成员。
	ctx.messages.addAction({
		id: "hello-count",
		title: "统计字数",
		icon: "report",
		surfaces: ["main", "side", "group"],
		onClick: (reply) =>
			toast(`${reply.member ? `${reply.member.name}的` : "这条"}回复有 ${[...reply.text].length} 个字符。`),
	});

	// 代码块：回复里 ```hello-steps 的每一行画成一步，三处都画。还在输出时标「生成中」，回复完成后会再画一次最终结果。
	ctx.messages.addBlock({
		lang: "hello-steps",
		surfaces: ["main", "side", "group"],
		render(code, el, { done }) {
			const list = element("ol", "hello-steps");
			for (const line of code.split("\n").filter((text) => text.trim())) list.append(element("li", "", line.trim()));
			el.append(list);
			if (!done) el.append(element("p", "hello-steps-note", "生成中…"));
		},
	});

	// 右键菜单：选中的文字、一条消息、文件各加一条，Flower 在标题后标上插件名。
	ctx.menus.add({
		id: "hello-count-selection",
		title: "统计选中的字数",
		target: "selection",
		onClick: (target) => toast(`选中了 ${[...target.text].length} 个字符。`),
	});
	ctx.menus.add({
		id: "hello-append-message",
		title: "接到输入框",
		target: "message",
		when: (target) => Boolean(target.text.trim()),
		onClick: (target) => ctx.actions.appendPrompt(target.text),
	});
	ctx.menus.add({
		id: "hello-append-path",
		title: "把路径接到输入框",
		target: "file",
		onClick: (target) => ctx.actions.appendPrompt(target.path),
	});
	// 快捷键：只能是 Mod+Shift+字母，列在「快捷键」设置页的「插件」分组。
	ctx.shortcuts.add({ id: "hello-greet", key: "Mod+Shift+H", title: "插入问候语", onPress: insert });
	// 托盘与系统通知：10 秒后发一条通知（窗口在前台时 Flower 改成页面提示条），点击打开本插件的设置页。
	let remind;
	ctx.tray.add({
		id: "hello-remind",
		title: "10 秒后提醒我",
		onClick() {
			clearTimeout(remind);
			remind = setTimeout(() => {
				ctx.notify({ title: "提醒", body: greeting(), page: "hello" }).catch((error) => toast(error.message));
			}, 10_000);
		},
	});

	return () => clearTimeout(remind);
}
