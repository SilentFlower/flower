const ui = window.flower;
const { agentUI, flowerUI } = window;
const by = (id) => document.getElementById(id);
const toast = window.flowerToast.mount(by("toasts"));
const activeStatuses = new Set(["queued", "running", "cancelling"]);
let state;
let session;
let model;
let eventRevision = 0;
let contextRevision = 0;
let streamFrame = 0;
// 合并到下一帧的流式更新动过的请求：正文分片、推理预览与命令输出只改自己那一轮，这一帧只更新这些轮次。
let streamTouched = new Set();
// 上次全量重绘时的伙伴署名与伙伴名单，变化时补一次全量重绘。
let renderedPartners = "";
// 有请求在等待自动重试时每秒刷新倒计时，没有时停止。
let retryTicker;
const drafts = new Map();
const storedDrafts = window.flowerDrafts;
// 重启带回的首页与新会话文字：首页与本次新开的新会话都显示它，直到用户在其中一处编辑或发出，之后只归那一处。
let homeDraft = storedDrafts.get("home");
const timelines = new Map();
// 正在重试的请求。
const retrying = new Set();
// 本次运行里各段思考用了多久（按请求与段序号，最多记 500 个请求），只用于显示「思考 N 秒」：
// 历史不存时长，终态重读历史时并回去；后台会话的时间线被清掉后回来也还在；重启后没有。
const thoughtTimes = new Map();
// 各会话的子代理摘要与各子代理最近一个工具步骤，子会话事件到达时节流刷新。
const subagentRows = new Map();
const subagentSteps = new Map();
const subagentLoads = new Map();
const firstSending = new Set();
let recentSession;
const visits = [];
let visitIndex = -1;
let moving = false;
// 在首页或未发送的草稿里经工作区标签（或「+」菜单）换工作区时置位，下一次切到新草稿时把输入框文字带过去。
let carryPrompt = false;
const picker = by("model-picker");
const modePicker = by("write-mode-picker");
const modeOptions = [...modePicker.querySelectorAll("[data-write-mode]")];
const writePanel = by("write-approval");
const showQuestion = window.flowerQuestion(by("ask-user"), {
	answer: (id, selection) => ui.answerQuestion(id, selection),
	cancel: ({ session, requestId, runId }) => void action(() => ui.cancel(session, requestId, runId))(),
	restoreFocus: () => by("prompt").focus({ preventScroll: true }),
});
const workbench = by("workbench");
// 窗口标题与首页字标读品牌模块：字标是短名的大写图形，读屏读短名。
document.title = window.flowerBrand.product;
by("home-wordmark").textContent = window.flowerBrand.name.toUpperCase();
by("home-wordmark").setAttribute("aria-label", window.flowerBrand.name);
// 静态文案里称呼助手的地方与内置吉祥物（首页、设置行、推理强度滑块）跟品牌走：企业版按策略换名字与头像。
for (const node of document.querySelectorAll("[data-brand-name]")) node.textContent = window.flowerBrand.name;
for (const node of document.querySelectorAll("[data-brand-avatar]")) node.src = window.flowerBrand.avatar;
// 更新提醒与更新页的标识是应用图标；企业版的图标是 .ico、页面显示不了，配了助手头像时改用头像。
if (window.flower?.policy?.brand?.avatar)
	for (const node of document.querySelectorAll("[data-brand-mark]")) node.src = window.flowerBrand.avatar;
const management = window.flowerManagement;
const sidebarPreference = "flower.desktop.sidebar.collapsed";
const sidebarViewPreference = "flower.desktop.sidebar.view";
const sidebarSortPreference = "flower.desktop.sidebar.sort";
// 工作区分组中折叠的工作区 ID（JSON 数组），重启后保持。
const sidebarFoldPreference = "flower.desktop.sidebar.folded";
let groupedByWorkspace = false;
// 会话排序方式：最近活动或创建时间，两种视图共用。
let sessionSort = "activity";
const sortNames = { activity: "最近活动", created: "创建时间" };
// 侧栏当前列出的工作区或会话数，决定「全部折叠」是否显示。
let listedCount = 0;
const searchRegion = by("session-search-region");
const searchField = searchRegion.querySelector(".session-search");
const searchInput = by("session-search");
const searchClear = by("session-search-clear");
const filterButton = by("session-filter-open");
const filterRow = by("session-filters");
const workspaceFilter = by("session-workspace-filter");
// 空字符串表示“全部”，与「全部」「所有工作区」对应
const sessionFilter = { status: "", workspace: "" };
// 筛选行是否由聚焦或筛选按钮展开；有关键字或筛选时无论如何都显示。
let filtersOpen = false;
const statusFilters = {
	busy: (item) => item.busy,
	waiting: (item) => item.awaitingWrite,
	answering: (item) => item.awaitingAnswer,
	archived: (item) => item.archived,
};
const back = by("sidebar-back");
const forward = by("sidebar-forward");
let approval;
let pickerRequest = 0;
let pickerRevision;
let choosingModel = false;
let effortSaving = false;
let nextEffort;
let editingService;
let editingRevision;
let settingsEditor;
let settingsDiscovery = 0;
let settingsSaving = false;
let editorFocus;
let returnToTaskAfterSetup = false;
let capabilityRequest = 0;
let recommendedLevels = [];
let manualLevelsInitialized = false;
// 「添加模型」时从读到的列表里多选的模型；选了多个时走批量添加。
const pickedModels = new Set();
// 进入模型编辑表单时的字段快照，用于离开确认。
let editorSnapshot = "";
const effortNames = {
	off: "关闭思考",
	minimal: "极低",
	low: "低",
	medium: "中",
	high: "高",
	xhigh: "很高",
	max: "最高",
};
const reduceEffortMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
let lastEffortPosition = 0;
/** 读取本机保存的折叠工作区。@returns {string[]} 工作区 ID */
function storedFolds() {
	try {
		const value = JSON.parse(window.localStorage.getItem(sidebarFoldPreference) ?? "[]");
		return Array.isArray(value) ? value.filter((id) => typeof id === "string") : [];
	} catch {
		return [];
	}
}
const updateSessions = agentUI.sessionList(
	by("sessions"),
	(id) => action(() => goToConversation(() => (id === session ? undefined : ui.selectSession(id))))(),
	openSidebarMenu,
	openHit,
	{
		create: (workspaceId) => action(() => goToConversation(() => ui.manageSidebar("workspace", workspaceId, "create")))(),
		folded: storedFolds(),
		onFold: (ids) => {
			// 状态尚未就绪时保留全部记录，避免启动瞬间把还没列出的工作区当成已移除。
			const live = state?.ready ? new Set(state.workspaces.map(({ workspaceId }) => workspaceId)) : undefined;
			try {
				window.localStorage.setItem(sidebarFoldPreference, JSON.stringify(live ? ids.filter((id) => live.has(id)) : ids));
			} catch {
				// 仅保留当前窗口的折叠状态。
			}
		},
	},
);
// 正文搜索：两个字起由 Main 查找会话正文，结果按查询序号丢弃过期响应。
let bodyHits = new Map();
let bodyQuery = "";
let bodyTicket = 0;
let bodyTimer;
// 点击命中片段后待跳转的轮次，会话历史渲染后执行。
let pendingReveal;
const sidebarOptions = by("sidebar-options");
const sidebarDialog = by("sidebar-dialog");
let sidebarEdit;

function openSidebarMenu(type, key, trigger) {
	const space = type === "workspace";
	const item = space
		? state.workspaces.find((entry) => entry.workspaceId === key)
		: state.sessions.find((entry) => entry.id === key);
	if (!item) return;
	const label = space ? item.workspace : item.title;
	// 移除工作区会一并删除其中已归档的会话，成员数与 Main 的核对口径都包含它们。
	const members = state.sessions.filter((entry) => entry.workspaceId === key);
	const archived = members.filter((entry) => entry.archived).length;
	// 工作区里的群聊随工作区一起删除。
	const groupCount = space ? (state.groups ?? []).filter((entry) => entry.workspaceId === key).length : 0;
	const noun = space ? "工作区" : "会话";
	const options = [
		...(space ? [["create", "plus", "新建会话"]] : []),
		["pin", "pin", item.pinned ? "取消置顶" : "置顶"],
		...(space && item.direct ? [] : [["rename", "pencil", "重命名"]]),
		...(space && !item.direct ? [["add-folder", "folder", "添加目录…"]] : []),
		...(space
			? []
			: [
					["ai-rename", "sparkle", "用 AI 重命名"],
					["mute", "mute", item.muted ? "取消免打扰" : "免打扰"],
					["archive", "archive", item.archived ? "取消归档" : "归档"],
					...(item.direct
						? [
								["move", "forward", "移到工作区…"],
								["open-folder", "folder", "打开文件夹"],
							]
						: []),
					...(diagnostics.available() ? [["diagnostics", "report", "导出诊断包…"]] : []),
				]),
		// 「对话」一组固定存在，不能移除。
		...(space && item.direct ? [] : [["delete", "trash", space ? "移除工作区" : "删除会话"]]),
	];
	sidebarOptions.replaceChildren(
		...options.map(([operation, glyph, title]) => {
			const control = flowerUI.button(
				"",
				() => {
					sidebarOptions.hidePopover();
					trigger.focus();
					if (operation === "create") return action(() => goToConversation(() => ui.manageSidebar(type, key, operation)))();
					if (operation === "add-folder") return action(() => ui.addWorkspaceFolder({ workspaceId: key }))();
					if (operation === "pin") return action(() => ui.manageSidebar(type, key, operation, !item.pinned))();
					if (operation === "mute") return action(() => ui.manageSidebar(type, key, operation, !item.muted))();
					if (operation === "archive")
						return action(async () => {
							await ui.manageSidebar(type, key, operation, !item.archived);
							// 归档后可直接撤销；之后也能在列表底部的「已归档」中找回。
							if (!item.archived)
								toast(`已归档「${label}」。`, {
									action: { label: "撤销", run: action(() => ui.manageSidebar(type, key, operation, false)) },
								});
						})();
					if (operation === "ai-rename") return renameWithAI(key);
					if (operation === "diagnostics") return diagnostics.open(key);
					if (operation === "open-folder") return action(() => ui.openDirectSessionFolder(key))();
					if (operation === "move") return openWorkspaceMenu(false, trigger, { id: key, asked: true });
					sidebarEdit = { type, key, operation, members: members.length, trigger };
					const rename = operation === "rename";
					by("sidebar-dialog-title").textContent = rename ? `重命名${noun}` : title;
					by("sidebar-detail").textContent = rename
						? ""
						: space
							? `从 ${window.flowerBrand.product} 移除「${label}」及其 ${members.length} 条会话${archived ? `（含 ${archived} 条已归档）` : ""}${groupCount ? `、${groupCount} 个群聊` : ""}。磁盘上的工作区文件会保留。`
							: `将删除「${label}」的聊天记录和附件副本，删除后无法恢复。`;
					by("sidebar-files").hidden = true;
					if (operation === "delete" && (item.direct || item.moved)) void describeFiles(sidebarEdit);
					const field = by("sidebar-name");
					field.hidden = field.disabled = !rename;
					field.value = label;
					by("sidebar-apply").textContent = rename ? "保存" : title;
					if (rename) delete by("sidebar-apply").dataset.tone;
					else by("sidebar-apply").dataset.tone = "danger";
					sidebarDialog.showModal();
					if (rename) {
						field.focus();
						field.select();
					} else by("sidebar-cancel").focus();
				},
				"sidebar-menu-item",
			);
			control.setAttribute("role", "menuitem");
			control.dataset.operation = operation;
			if (operation === "delete") control.dataset.tone = "danger";
			control.append(flowerUI.icon(glyph), document.createTextNode(title));
			return control;
		}),
	);
	// 插件条目（ctx.menus 的 session 目标）排在内置条目之后，前面加分隔线；标题后已标插件名。
	const extras = space ? [] : window.flowerEntries.items([{ kind: "session", sessionId: key }]);
	if (extras.length)
		sidebarOptions.append(
			flowerUI.element("hr", "workspace-menu-separator"),
			...extras.map(({ key: entry, label }) => {
				const control = flowerUI.button(
					"",
					() => {
						sidebarOptions.hidePopover();
						trigger.focus();
						window.flowerEntries.run(entry);
					},
					"sidebar-menu-item",
				);
				control.setAttribute("role", "menuitem");
				control.dataset.pluginItem = "";
				control.append(flowerUI.icon("sparkle"), document.createTextNode(label));
				return control;
			}),
		);
	showMenu(sidebarOptions, trigger);
}
/** 在触发按钮旁打开菜单，空间不足时翻到上方，并聚焦第一项。@param {HTMLElement} menu 菜单 @param {HTMLElement} trigger 触发按钮 @returns {void} */
function showMenu(menu, trigger) {
	menu.showPopover();
	const rect = trigger.getBoundingClientRect();
	menu.style.left = `${Math.max(6, Math.min(innerWidth - menu.offsetWidth - 6, rect.right - menu.offsetWidth))}px`;
	menu.style.top = `${rect.bottom + menu.offsetHeight < innerHeight - 6 ? rect.bottom + 3 : Math.max(6, rect.top - menu.offsetHeight - 3)}px`;
	menu.querySelector("button:not(:disabled)")?.focus();
}
function menuNavigation(event) {
	const buttons = [...event.currentTarget.querySelectorAll("button:not([hidden], :disabled)")];
	if (!buttons.length) return;
	const index = buttons.indexOf(document.activeElement);
	const next = {
		ArrowDown: (index + 1) % buttons.length,
		ArrowUp: (index + buttons.length - 1) % buttons.length,
		Home: 0,
		End: buttons.length - 1,
	}[event.key];
	if (next !== undefined) {
		event.preventDefault();
		buttons[next].focus();
	}
}
sidebarOptions.addEventListener("keydown", menuNavigation);
// 企业版登录后在侧栏底部显示当前用户，菜单里退出登录（退出后回到登录界面，进行中的运行照常收尾）。
// 企业要求登录时员工行与设置行合成一行（员工标记、姓名与版本号）：设置行隐藏，「设置」挪进员工菜单。
const sidebarUser = by("sidebar-user");
window.flowerGate.subscribe((user) => {
	sidebarUser.hidden = !user;
	by("sidebar-user-name").textContent = user?.name ?? "";
	by("sidebar-user-mark").textContent = user ? [...user.name.trim()][0] : "";
	sidebarUser.title = user ? `当前用户：${user.name}` : "";
	const merged = Boolean(window.flower.policy?.login && user);
	if (merged) sidebarUser.parentElement.dataset.account = "merged";
	else delete sidebarUser.parentElement.dataset.account;
	by("theme-open").hidden = merged;
});
sidebarUser.addEventListener("click", () => {
	const item = (title, run) => {
		const control = flowerUI.button(
			title,
			() => {
				sidebarOptions.hidePopover();
				run();
			},
			"sidebar-menu-item",
		);
		control.setAttribute("role", "menuitem");
		return control;
	};
	const signOut = item(
		"退出登录",
		() =>
			void window.flowerGate.signOut().catch((error) => toast(modelError(error, "退出登录未完成"), { tone: "error" })),
	);
	// 「设置」与点设置行同一路径（快捷键也点它），设置行隐藏时焦点回到员工行（见 settingsOpener）。
	const settings = by("theme-open").hidden ? [item("设置", () => by("theme-open").click())] : [];
	sidebarOptions.replaceChildren(...settings, signOut);
	showMenu(sidebarOptions, sidebarUser);
});
const queueOptions = by("queue-options");
queueOptions.addEventListener("keydown", menuNavigation);
/** 排队消息的更多操作。@param {string} item 排队消息 ID @param {HTMLElement} trigger 触发按钮 @param {number} index 位置 @param {number} count 总数 @returns {void} */
function openQueueMenu(item, trigger, index, count) {
	const entries = [
		["up", "上移", index > 0, () => updateQueue.move(item, -1)],
		["down", "下移", index < count - 1, () => updateQueue.move(item, 1)],
		["now", "停止并发送", Boolean(state?.queue?.steerable), () => action(() => ui.sendQueueItemNow(session, item))()],
		["side", "侧边追问", true, () => void sideChat.fromQueue(item, trigger)],
	];
	queueOptions.replaceChildren(
		...entries.map(([operation, title, enabled, run]) => {
			const control = flowerUI.button(
				title,
				() => {
					queueOptions.hidePopover();
					trigger.focus();
					run();
				},
				"sidebar-menu-item",
			);
			control.setAttribute("role", "menuitem");
			control.dataset.operation = operation;
			control.disabled = !enabled;
			return control;
		}),
	);
	showMenu(queueOptions, trigger);
}
const updateQueue = agentUI.queueBar(by("queue"), {
	resume: () => action(() => ui.resumeQueue(session))(),
	steer: (item) => action(() => ui.steerQueueItem(session, item))(),
	sendNow: (item) => action(() => ui.sendQueueItemNow(session, item))(),
	remove: (item) => action(() => ui.removeQueueItem(session, item))(),
	// 显示在回复末尾的插话也还在队列里，顺序里要带上，否则对不上当前队列。
	reorder: (ids) =>
		action(() => {
			const rest = state?.queue?.items.map(({ id }) => id).filter((id) => !ids.includes(id)) ?? [];
			return ui.reorderQueue(session, [...rest, ...ids]);
		})(),
	/** 开始编辑时返回是否成功暂缓；不传 ID 表示结束编辑。 */
	async hold(item) {
		try {
			await ui.holdQueueItem(session, item);
			return true;
		} catch (error) {
			if (item) toast(modelError(error, "这条排队消息已发送或已删除。"), { tone: "error" });
			return false;
		}
	},
	async edit(item, input, keep) {
		try {
			await ui.editQueueItem(session, item, input, keep);
			return true;
		} catch (error) {
			toast(modelError(error, "无法保存修改。"), { tone: "error" });
			return false;
		}
	},
	menu: openQueueMenu,
});
/** 会话有进行中或已暂停的目标。@param {object} [view] 界面状态 @returns {boolean} 是否 */
function liveGoal(view) {
	return ["active", "paused"].includes(view?.goal?.goal?.status);
}
/** 目标锁住计划与目标开关时的说明。@param {object} [view] 界面状态 @returns {string} 说明，没锁住时为空 */
function goalLock(view) {
	return liveGoal(view) ? "目标进行中：先在目标条上结束当前目标" : "";
}
const jobBar = window.createJobBar(by("jobs"), {
	stop: (id) => action(() => ui.stopShellJob(session, id))(),
	open: (id) => workspacePanel.showTasks(id),
});
// 输入框「联网」：全局联网方式，与设置 › 联网同一个值。
const updateWebMode = window.flowerWebMode.mount(ui);
const updateGoal = window.flowerGoals.bar(by("goal-bar"), {
	control: (operation, value) => ui.controlGoal(session, operation, value),
	draft: (limit) => ui.setGoalMode(session, true, limit),
	confirm: confirmAction,
	markdown: (target) => window.flowerMarkdown.view(target, (url) => action(() => ui.openReplyLink(url))()),
});
/**
 * 删除直接对话时写明它做出的文件在哪里：缺省留着，只有它自己在用这个文件夹时可以勾选一起移到回收站。
 * @param {object} edit 打开弹窗时的操作 @returns {Promise<void>}
 */
async function describeFiles(edit) {
	const found = await ui.directSessionFolder(edit.key).catch(() => undefined);
	if (sidebarEdit !== edit || !sidebarDialog.open || !found?.exists) return;
	by("sidebar-files").hidden = false;
	by("sidebar-files-path").textContent = `它做出的文件会留在 ${found.path}`;
	by("sidebar-files-trash").checked = false;
	by("sidebar-files-trash").parentElement.hidden = !found.recyclable;
}
by("sidebar-cancel").onclick = () => sidebarDialog.close();
sidebarDialog.addEventListener("close", () => {
	const trigger = sidebarEdit?.trigger;
	if (trigger?.isConnected) trigger.focus();
	else by("new-session").focus();
});
by("sidebar-dialog-form").addEventListener("submit", (event) => {
	event.preventDefault();
	const { type, key, operation, members } = sidebarEdit;
	const trash = type === "session" && !by("sidebar-files").hidden && by("sidebar-files-trash").checked;
	const value = operation === "rename" ? by("sidebar-name").value.trim() : trash ? { trash } : members;
	if (operation === "rename" && !value) return by("sidebar-name").focus();
	sidebarDialog.close();
	void action(() => ui.manageSidebar(type, key, operation, value))();
});

const workspacePanel = window.createWorkspacePanel(ui, {
	showMenu,
	menuNavigation,
	confirm: confirmAction,
	choose: chooseAction,
	toast,
	pickWorkspace: (trigger) => openWorkspaceMenu(false, trigger, movable()),
});
workbench.addEventListener("managementchange", ({ detail }) => {
	workspacePanel.setSuspended(Boolean(detail));
	rememberVisit();
	renderSessions();
	// 回到会话时重绘一次：管理页盖住期间步骤计时已注销，重绘时接着走。
	if (!detail) renderRequests();
});
const draftSkills = new Map();
// 输入框里点名的子代理，按会话保存；发出后清除。
const draftAgents = new Map();
function renderDraftSkill() {
	const skill = draftSkills.get(session);
	by("composer-skill").hidden = !skill;
	by("composer-skill-name").textContent = skill ? `技能 · ${skill.name}` : "";
	let agent = draftAgents.get(session);
	// 计划消息只能点名只读角色：打开计划开关时移除可写角色的标签，免得发送时才被拒。
	if (agent?.write && state?.planMode) {
		draftAgents.delete(session);
		toast(`计划模式下只能点名只读的子代理，已移除「@${agent.label}」。`);
		agent = undefined;
	}
	by("composer-agent").hidden = !agent;
	by("composer-agent-name").textContent = agent ? `子代理 · @${agent.label}` : "";
}
/** 打开某个会话，与点击系统通知回到会话同一路径。@param {string} id 会话 @returns {void} */
function openConversation(id) {
	void action(() => goToConversation(() => (id === session ? undefined : ui.selectSession(id))))();
}
const automationSettings = window.createAutomationSettings(ui, {
	showTasks: workspacePanel.showTasks,
	// 打开自动归档的运行会话。
	openSession: openConversation,
	confirm: confirmAction,
	showMenu,
	menuNavigation,
	selectSkill: chooseSkill,
	selectAgent: chooseAgent,
	// 「让 AI 帮我写」：在当前工作区新开会话并选用内置的「创建技能」；没有会话时先选工作区。
	writeSkill: action(async () => {
		let id;
		if (!session) {
			id = await ui.chooseWorkspace();
			if (!id) return;
			await goToConversation(() => undefined);
		} else {
			const blank = state?.draft?.id === session && !by("prompt").value && !state.draft.attachments?.length;
			await goToConversation(async () => {
				id = blank ? session : await ui.newSession(session);
			});
		}
		if (!id) return;
		draftSkills.set(id, { id: "skill-creator", name: "创建技能" });
		renderDraftSkill();
		toast("已选用「创建技能」，在输入框描述你想要的技能。");
	}),
	pickWorkspace: (trigger) => openWorkspaceMenu(false, trigger),
});
const toolSettings = window.createToolSettings(ui, { confirm: confirmAction, menus: { showMenu, menuNavigation } });
const diagnostics = window.createDiagnostics(ui, { notify: toast });
window.createDirectSettings(ui);
window.createUsagePage(ui);
window.createNotifySettings(ui, { confirm: confirmAction, showMenu, menuNavigation });
window.createWebSettings(ui, { confirm: confirmAction });
const memorySettings = window.createMemorySettings(ui, { confirm: confirmAction });
const partnerSettings = window.createPartnerSettings(ui, {
	confirm: confirmAction,
	showMenu,
	menuNavigation,
	services: () => state?.modelServices ?? [],
	// 侧栏点伙伴打开和它最近的那条，「新对话」另开一条。
	// 经 goToConversation 先确认右栏与管理页未保存的编辑，确认后才让 Main 选中会话或草稿。
	openChat: (id, fresh) =>
		action(() =>
			goToConversation(async () => {
				await ui.openPartnerChat(id, { fresh });
			}),
		)(),
	run: (perform) => action(perform)(),
	groups: {
		open: (id) => action(() => goToConversation(() => ui.selectGroup(id)))(),
		create: (trigger, partner) => groupSettings.create(trigger, partner),
		edit: (id, trigger) => groupSettings.edit(id, trigger),
		clear: (group) => action(() => groupSettings.clear(group))(),
		remove: (group) => action(() => groupSettings.remove(group))(),
	},
	openPlan: (target, trigger) => automationSettings.openPlan(target, trigger),
});
by("composer-skill-remove").onclick = () => {
	draftSkills.delete(session);
	renderDraftSkill();
	by("prompt").focus();
};
by("composer-agent-remove").onclick = () => {
	draftAgents.delete(session);
	renderDraftSkill();
	by("prompt").focus();
};
const showDraftFiles = window.flowerAttachments.view(
	by("attachment"),
	(key) => action(() => ui.removeAttachment(session, key))(),
	undefined,
	workspacePanel.previewAttachment,
	(ref) => action(() => restorePasted(session, ref))(),
);

/**
 * 把粘贴成附件的长文字放回输入框，放得下才移除附件。
 * @param {string} id 会话 ID
 * @param {{id: string, name: string}} ref 附件
 * @returns {Promise<void>}
 */
async function restorePasted(id, ref) {
	const prompt = by("prompt");
	const { text = "", truncated } = await ui.previewAttachment(id, null, ref.id);
	if (session !== id) return;
	const full = `这段文字放回去会超过输入框的 ${prompt.maxLength} 字上限，请作为附件发送。`;
	if (truncated) throw new Error(full);
	if (appendPrompt(text, full)) await ui.removeAttachment(id, ref.id);
}

/** 当前会话还没发出的附件。@returns {object[]} 附件引用 */
function draftFiles() {
	// 首个状态推来之前也会调用，那时没有会话。
	if (!state || !session) return [];
	const owner = state.draft?.id === session ? state.draft : state.sessions.find(({ id }) => id === session);
	return owner?.attachments ?? [];
}

window.flowerAttachments.bind(by("composer"), ui, () => session || ui.chooseWorkspace(), action);
// 回复中的工作区图片按会话缓存，流式更新重建节点时同步填回，避免反复读取和闪烁。
const replyImages = new Map();
function hydrateReplyImages(root) {
	const owner = session;
	for (const image of root.querySelectorAll("img[data-workspace-image]:not([src])")) {
		const path = image.dataset.workspaceImage;
		const key = JSON.stringify([owner, path]);
		let entry = replyImages.get(key);
		if (!entry) {
			entry = { owner, url: "", blob: undefined };
			entry.ready = ui
				.previewWorkspaceFile(owner, path)
				.then((result) => {
					if (result?.kind !== "image") return;
					entry.blob = new Blob([result.bytes], { type: result.mime });
					entry.url = URL.createObjectURL(entry.blob);
				})
				.catch(() => {});
			replyImages.set(key, entry);
		}
		const show = () => {
			if (!image.isConnected || image.src) return;
			if (entry.url) image.src = entry.url;
			else image.replaceWith(document.createTextNode(image.dataset.markdownRaw ?? path));
		};
		if (entry.url) show();
		else void entry.ready.then(show);
	}
}
// 回复中的路径按会话缓存宿主的核对结果。工具执行后可能新建文件，届时丢弃「不存在」「多个同名」与仍在核对中的结论。
const replyPaths = new Map();
const replyPathKey = (owner, path) => JSON.stringify([owner, path]);
function checkReplyPath(path) {
	return replyPaths.get(replyPathKey(session, path))?.result ?? { state: "pending", path };
}
function checkReplyPaths(root, refresh) {
	const owner = session;
	const waiting = new Set();
	const asking = [];
	for (const node of root.querySelectorAll("[data-path-pending]")) {
		const path = node.dataset.pathPending;
		let entry = replyPaths.get(replyPathKey(owner, path));
		if (!entry) {
			entry = { owner };
			replyPaths.set(replyPathKey(owner, path), entry);
			asking.push([path, entry]);
		}
		if (!entry.result) waiting.add(entry);
	}
	// 宿主每次最多核对 64 项，同一次渲染的路径合并请求。
	for (let start = 0; start < asking.length; start += 64) {
		const batch = asking.slice(start, start + 64);
		const ready = ui
			.resolveReplyPaths(
				owner,
				batch.map(([path]) => path),
			)
			.then(
				(results) => {
					for (const [index, [path, entry]] of batch.entries()) {
						const found = results[index] ?? {};
						entry.result = found.path
							? { state: "file", path: found.path }
							: found.candidates
								? { state: "choices", path, candidates: found.candidates }
								: { state: "missing" };
					}
				},
				() => {
					// 切换会话等原因读取失败时不留结论，下次渲染重新核对，也不触发重渲染以免反复请求。
					for (const [path, entry] of batch) {
						if (replyPaths.get(replyPathKey(owner, path)) === entry) replyPaths.delete(replyPathKey(owner, path));
					}
				},
			);
		for (const [, entry] of batch) entry.ready = ready;
	}
	if (!waiting.size) return;
	void Promise.all([...waiting].map((entry) => entry.ready)).then(() => {
		if (root.isConnected && owner === session && [...waiting].every((entry) => entry.result)) refresh();
	});
}
function forgetMissingPaths(owner) {
	for (const [key, entry] of replyPaths) {
		// 在途核对反映的是工具执行前的文件状态，一并移出缓存；迟到结果只落到旧条目上，重渲染时重新核对。
		if (entry.owner === owner && entry.result?.state !== "file") replyPaths.delete(key);
	}
}
function releaseReplyImages(owner) {
	for (const [key, entry] of replyImages) {
		if (entry.owner !== owner) continue;
		if (entry.url) URL.revokeObjectURL(entry.url);
		replyImages.delete(key);
	}
}

/**
 * 输入框草稿在本机存储里的身份：首页为 `home`，正式会话与尚未发送的新会话为 `session:<id>`。
 * @param {string} id 会话 ID，首页为空字符串
 * @returns {string} 存储身份
 */
function draftKey(id) {
	return id ? `session:${id}` : "home";
}

/** 是否为首页或尚未发送的新会话。@param {string} id 会话 ID @returns {boolean} 是否 */
const freshSession = (id) => !id || Boolean(state?.draftIds?.includes(id));

/**
 * 用户在首页或某个新会话里编辑、发出后，重启带回的文字只归那一处：别处新开的新会话不再显示，首页里没动过的那份也去掉。
 * @param {string} id 会话 ID
 * @returns {void}
 */
function claimHome(id) {
	if (!homeDraft) return;
	for (const [other, text] of drafts)
		if (other !== id && text === homeDraft && freshSession(other)) drafts.delete(other);
	if (id) storedDrafts.clear("home");
	homeDraft = "";
}

/**
 * 把某会话输入框的文字记进本机草稿，跨重启保留。新会话的条目标为新会话，下次启动时并入首页。
 * @param {string} id 会话 ID
 * @param {string} text 文字
 * @param {boolean} [later] 是否等输入停顿再写
 * @returns {void}
 */
function keepDraft(id, text, later = false) {
	if (freshSession(id)) claimHome(id);
	const fresh = Boolean(id) && freshSession(id);
	if (later) storedDrafts.schedule(draftKey(id), text, fresh);
	else storedDrafts.save(draftKey(id), text, fresh);
}

/**
 * 把未能发出的原话放回某会话的输入框草稿；该会话当前打开时直接填入并聚焦。
 * @param {string} id 会话 ID
 * @param {string} input 原话
 * @returns {void}
 */
function restoreDraft(id, input) {
	drafts.set(id, input);
	keepDraft(id, input);
	if (session !== id) return;
	const prompt = by("prompt");
	prompt.value = input;
	syncSend();
	prompt.focus();
}

const conversationActions = window.flowerConversationActions.mount({
	ui,
	getSession: () => session,
	showMenu,
	menuNavigation,
	notify: toast,
	restoreDraft,
	diagnostics,
});

const thread = agentUI.thread(
	by("timeline"),
	by("thread-scroll"),
	{
		paths: {
			// 移到工作区之前的回复，路径按原来的文件夹认；那个文件夹已经不在这条对话里时不做成链接，免得打开工作区里的同名文件。
			resolve(text, earlier) {
				const owner = state?.sessions.find((entry) => entry.id === session);
				if (!earlier || !owner?.moved) return flowerMarkdown.workspacePath(owner?.path, text);
				const { path, prefix } = owner.moved;
				const inner = prefix && flowerMarkdown.workspacePath(path, text);
				return inner && `${prefix}${inner}`;
			},
			check: checkReplyPath,
			open: (path, trigger) => workspacePanel.preview(path, trigger, checkReplyPath(path).candidates),
			menu(path, trigger) {
				// 多个同名文件没有单一的本机路径，右键同样列出候选。
				const { candidates } = checkReplyPath(path);
				if (candidates) return workspacePanel.preview(path, trigger, candidates);
				action(async () => {
					// 插件条目（ctx.menus 的 file 目标）：回复里核对过的路径都是文件。
					const owner = session;
					const extras = window.flowerEntries.items([
						{ kind: "file", sessionId: owner, path: checkReplyPath(path).path ?? path, directory: false },
					]);
					const choice = await ui.showPathMenu(owner, path, true, false, extras);
					if (choice === "preview") workspacePanel.preview(path, trigger);
					else if (choice?.startsWith("plugin:")) window.flowerEntries.run(choice.slice("plugin:".length));
				})();
			},
			hydrate(root, refresh) {
				hydrateReplyImages(root);
				checkReplyPaths(root, refresh);
			},
			openImage(image) {
				const entry = replyImages.get(JSON.stringify([session, image.dataset.workspaceImage]));
				if (entry?.blob) void window.flowerImages.open(image.alt, async () => entry.blob, image);
			},
		},
		cancel: (id, runId) => action(() => ui.cancel(session, id, runId))(),
		open: (id, path) => action(() => ui.openArtifact(session, id, path))(),
		artifactInfo: (path) => ui.artifactInfo(session, path).catch(() => undefined),
		previewAttachment: workspacePanel.previewAttachment,
		preview: (path, trigger) => workspacePanel.preview(path, trigger),
		// 伙伴对话的回复以伙伴署名；伙伴已删除的对话回到「Flower」。
		author: () =>
			(state?.draft?.id === session ? state.draft : state?.sessions.find(({ id }) => id === session))?.partner,
		revise: conversationActions.openRevision,
		// 主会话的回复开启插件扩展（ctx.messages）：插件的回复按钮与按语言渲染的代码块；群聊与侧边追问不开启。
		extensions: { session: () => session },
		compact: { run: () => compactCurrentContext(), view: compactView },
		diagnose: { run: () => diagnostics.open(session), available: diagnostics.available },
		plans: {
			approve: async (requestId, toolCallId) => {
				const selected = session;
				showAccepted(selected, await ui.approvePlan(selected, requestId, toolCallId));
				return true;
			},
			approveGoal: async (requestId, toolCallId) => {
				const selected = session;
				showAccepted(selected, await ui.approvePlan(selected, requestId, toolCallId, { goal: true }));
				return true;
			},
			goalBlocked: () => (liveGoal(state) ? "会话已有目标，请先结束当前目标" : ""),
			revise: async (text) => {
				const selected = session;
				showAccepted(selected, await ui.submit(selected, text, false, undefined, { plan: true }));
				return true;
			},
			copy: (text) =>
				action(async () => {
					await ui.copyText(text);
					toast("已复制计划。");
				})(),
			mode: () => ({
				label:
					modeOptions.find((button) => button.dataset.writeMode === state?.writeMode)?.querySelector(".mode-label")
						.textContent ?? "",
				read: state?.writeMode === "read",
			}),
			changeMode: () => pressShortcut(by("write-mode-open")),
		},
		subagents: {
			rows: () => subagentRows.get(session) ?? [],
			// 主代理给子代理选的推理档位，名称与模型选择里的档位一致。
			effortName: (level) => effortNames[level],
			progress: (childId) => {
				const step = subagentSteps.get(childId);
				if (!step) return undefined;
				// 工具进行中显示动作；工具之间模型在思考时显示最新一句推理。
				if (step.toolName && !step.endedAt) return agentUI.stepProgress(step);
				if (step.reasoning) return `思考：${step.reasoning}`;
				return step.toolName ? agentUI.stepProgress(step) : "正在处理…";
			},
			startedAt: (childId) => subagentSteps.get(childId)?.startedAt,
			open: (childId, trigger) => workspacePanel.showSubagent(session, childId, trigger),
			control: async (control) => {
				const owner = session;
				const result = await ui.controlSubagent(owner, control);
				scheduleSubagents(owner);
				return result;
			},
		},
		delegations: {
			partners: () => state?.partners ?? [],
			open: (toolCallId, name, trigger) => workspacePanel.showDelegation(session, toolCallId, name, trigger),
			stop: (toolCallId) => ui.stopDelegation(session, toolCallId),
		},
		turnChanges: {
			inspect: (id) => ui.turnChanges(session, id),
			undo: async (id, paths) => {
				const selected = session;
				const result = await ui.undoTurnChanges(selected, id, paths);
				if (result?.undone) {
					forgetMissingPaths(selected);
					toast(`已撤销 ${result.undone} 个文件。`);
				}
				return result;
			},
			recovery: (id, location, operation) => ui.turnRecovery(session, id, location, operation),
			preview: (path, trigger) => workspacePanel.preview(path, trigger),
		},
		openLink: (url) => action(() => ui.openReplyLink(url))(),
		/** 还没送达的插话改为停止这一轮并马上发送。@param {string} item 排队消息 ID @returns {void} */
		steerNow: (item) => action(() => ui.sendQueueItemNow(session, item))(),
		// 「本次用到的记忆」里读过的以前会话。
		openSession: openConversation,
		sessionExists: (id) => Boolean(state?.sessions.some((entry) => entry.id === id)),
		copy: (id) =>
			action(async () => {
				// 只复制最后的答复，中间的进展不带；全文在导出里。
				await ui.copyReply(session, id);
				toast("已复制回复原文。");
			})(),
		copyInput: (id) =>
			action(async () => {
				const input = timelines.get(session)?.requests.get(id)?.input;
				if (!input) return;
				await ui.copyText(input);
				toast("已复制提问原文。");
			})(),
		regenerate: {
			view: regenerateView,
			run: (id) =>
				action(async () => {
					const selected = session;
					const result = await ui.regenerateTurn(selected, id);
					// 用户在文件改动弹窗中取消。
					if (!result) return;
					replaceTurn(selected, result);
					if (result.undone) forgetMissingPaths(selected);
					if (!result.draft && (result.undone || result.unresolved))
						toast(
							result.unresolved
								? `已撤销 ${result.undone} 个文件，${result.unresolved} 个文件未能撤销，已保留。`
								: `已撤销 ${result.undone} 个文件，正在重新回答。`,
						);
					if (session === selected) renderRequests(true);
				})(),
		},
		retry: (id) =>
			action(async () => {
				// 连点两下只算一次：否则同一件事会做两遍，或者第二下报「只能重试未完成的请求」。
				if (retrying.has(id)) return;
				retrying.add(id);
				try {
					const selected = session;
					const result = await ui.retryRequest(selected, id);
					if (result.record?.queued) return;
					replaceTurn(selected, result);
					if (session === selected) renderRequests(true);
				} finally {
					retrying.delete(id);
				}
			})(),
		edit: (id) =>
			action(async () => {
				const selected = session;
				const prompt = by("prompt");
				const draft = state?.sessions.find((entry) => entry.id === selected)?.attachments?.length;
				// 编辑会替换输入框与草稿附件，先确认不会丢掉用户尚未发送的内容。
				if (
					(prompt.value.trim() || draft) &&
					!(await confirmAction("用原请求替换当前草稿？", "输入框中未发送的文字和附件将被替换。", "替换"))
				)
					return;
				const { input } = await ui.restoreRequestDraft(selected, id);
				if (session !== selected) return;
				prompt.value = input;
				keepDraft(selected, input);
				syncSend();
				prompt.focus();
				prompt.setSelectionRange(input.length, input.length);
			})(),
	},
	by("back-to-bottom"),
	by("thread-navigator"),
);

/**
 * 打开确认框，按需显示第二个操作按钮。
 * @param {string} title 标题
 * @param {string} detail 说明
 * @param {string} apply 主按钮文字
 * @param {{danger?: boolean, alternate?: string}} [options] 危险色主按钮；第二个按钮的文字
 * @returns {Promise<"apply" | "alternate" | "cancel">} 用户的选择，按 Esc 关闭为取消
 */
function openConfirm(title, detail, apply, { danger = false, alternate } = {}) {
	const dialog = by("confirm-dialog");
	by("confirm-title").textContent = title;
	by("confirm-detail").textContent = detail;
	by("confirm-apply").textContent = apply;
	if (danger) by("confirm-apply").dataset.tone = "danger";
	else delete by("confirm-apply").dataset.tone;
	by("confirm-alternate").textContent = alternate ?? "";
	by("confirm-alternate").hidden = !alternate;
	const trigger = document.activeElement;
	dialog.returnValue = "";
	dialog.showModal();
	return new Promise((resolve) => {
		dialog.addEventListener(
			"close",
			() => {
				trigger?.focus?.();
				resolve(["apply", "alternate"].includes(dialog.returnValue) ? dialog.returnValue : "cancel");
			},
			{ once: true },
		);
	});
}

/**
 * 打开通用确认框。
 * @param {string} title 标题
 * @param {string} detail 说明
 * @param {string} apply 确认按钮文字
 * @param {boolean} danger 不可撤回的删除、卸载用危险色确认按钮
 * @returns {Promise<boolean>} 用户是否确认
 */
function confirmAction(title, detail, apply, danger = false) {
	return openConfirm(title, detail, apply, { danger }).then((choice) => choice === "apply");
}

/**
 * 打开三选确认框，如「保存 / 不保存 / 取消」。
 * @param {string} title 标题
 * @param {string} detail 说明
 * @param {{apply: string, alternate: string}} labels 主按钮与第二个按钮的文字
 * @returns {Promise<"apply" | "alternate" | "cancel">} 用户的选择
 */
function chooseAction(title, detail, { apply, alternate }) {
	return openConfirm(title, detail, apply, { alternate });
}
management.useConfirm(confirmAction);
const syncUpdate = window.flowerUpdates.mount({ ui, confirm: confirmAction });
const sideChat = window.createSideChat(ui, {
	panel: workspacePanel,
	menus: { showMenu, menuNavigation },
	toast,
	confirm: confirmAction,
	apply: applyEvent,
	errorText: modelError,
	openSession: openConversation,
	sessionExists: (id) => Boolean(state?.sessions.some((entry) => entry.id === id)),
});
const groupSettings = window.createGroupSettings(ui, {
	confirm: confirmAction,
	open: (id) => ui.selectGroup(id),
	createPartner: (trigger) => partnerSettings.create(trigger),
});
const groupPane = window.createGroupChat(ui, {
	apply: applyEvent,
	toast,
	errorText: modelError,
	settings: (id, trigger) => groupSettings.edit(id, trigger),
});
/** 把回复中的选中文字以引用块插入输入框。@param {string} text 选中文字 @returns {void} */
function quoteIntoPrompt(text) {
	const prompt = by("prompt");
	const result = agentUI.quoteInsertion(
		prompt.value,
		prompt.selectionStart,
		prompt.selectionEnd,
		text,
		prompt.maxLength,
	);
	if (!result) return toast("引用后超过 16000 字，未插入。", { tone: "error" });
	prompt.value = result.value;
	prompt.focus();
	prompt.setSelectionRange(result.caret, result.caret);
	prompt.dispatchEvent(new Event("input", { bubbles: true }));
}
const replySelection = agentUI.selectionActions(by("thread-scroll"), by("selection-actions"), {
	quote: quoteIntoPrompt,
	side: (text) => void sideChat.open(text),
});
// 回复选区上的右键改用专门菜单（含插件的 selection 条目）；路径、交付文件等已自行处理的右键与选区外的位置仍按原样。
let menuSelection;
by("timeline").addEventListener("contextmenu", (event) => {
	if (event.defaultPrevented) return;
	const picked = replySelection.current();
	if (!picked?.range.intersectsNode(event.target)) return;
	event.preventDefault();
	menuSelection = picked.text;
	// 插件条目（ctx.menus 的 selection 目标）：选区在一条回复里时带上它的出处。
	const origin = window.flowerMessages.at(picked.range.commonAncestorContainer);
	void ui.showReplyMenu(
		window.flowerEntries.items([
			{
				kind: "selection",
				text: picked.text,
				...(origin && { surface: origin.surface, sessionId: origin.sessionId, turnId: origin.turnId }),
			},
		]),
	);
});
for (const node of document.querySelectorAll("[data-flower]")) node.append(flowerUI.mark(node.dataset.flower));
agentUI.bindComposer(
	by("prompt"),
	by("send"),
	() => {
		const inputs = [];
		for (const { input } of timelines.get(session)?.requests.values() ?? []) {
			// 连续重复的提问只保留一次，翻找时不原地停留。
			if (input && input !== inputs.at(-1)) inputs.push(input);
		}
		return inputs;
	},
	() => action(() => sendPrompt(true))(),
);

/** 用 AI 给会话起名，侧栏菜单与「/rename」共用。@param {string} id 会话 ID @returns {Promise<void>} */
function renameWithAI(id) {
	return action(async () => {
		toast("正在用 AI 起名…");
		toast(`已重命名为「${await ui.renameSessionWithAI(id)}」。`);
	})();
}

/** 为当前会话选定本轮技能，输入框上方显示技能标签。@param {{id: string, name: string}} skill 技能 @returns {void} */
function chooseSkill(skill) {
	if (!session) return;
	draftSkills.set(session, skill);
	renderDraftSkill();
}

/**
 * 点名子代理：这条消息指定由它来做，输入框上方显示角色标签，一条消息只点一个。
 * @param {{name: string, label: string, write: boolean}} agent 角色
 * @returns {void}
 */
function chooseAgent(agent) {
	if (!session) return;
	draftAgents.set(session, { name: agent.name, label: agent.label, write: agent.write });
	renderDraftSkill();
}

// 「/」菜单的内置命令：都是界面上已有的操作，当前不能用时停用并写明原因。
const afterFirstMessage = () => (!session || state?.draft?.id === session ? "发送第一条消息后可用" : "");
const slashCommands = [
	{
		name: "new",
		label: "新会话",
		run: () => pressShortcut(by("new-session")),
		blocked: () => (by("new-session").disabled ? "工作台尚未就绪" : ""),
	},
	{
		name: "compact",
		label: "压缩上下文",
		run: () => compactCurrentContext(),
		blocked: () => afterFirstMessage() || (compactView().disabled ? compactView().title : ""),
	},
	{
		name: "model",
		label: "选择模型",
		run: () => pressShortcut(by("model-picker-open")),
		// 固定了模型的伙伴对话写明原因，与模型按钮的提示相同。
		blocked: () =>
			state?.partnerModel
				? `这位伙伴固定用「${state.partnerModel.label}」，可在伙伴页修改`
				: by("model-picker-open").disabled
					? "工作台尚未就绪"
					: "",
	},
	{
		name: "permission",
		label: "切换权限",
		run: () => pressShortcut(by("write-mode-open")),
		blocked: () => (by("write-mode-open").disabled ? "工作台尚未就绪" : ""),
	},
	{
		name: "plan",
		label: "计划模式",
		run: () => pressShortcut(by("plan-mode")),
		blocked: () => (by("plan-mode").disabled ? goalLock(state) || "选择工作区后可用" : ""),
	},
	{
		name: "goal",
		label: "目标模式",
		run: () => pressShortcut(by("goal-mode")),
		blocked: () => (by("goal-mode").disabled ? goalLock(state) || "选择工作区后可用" : ""),
	},
	{ name: "side", label: "侧边追问", run: () => void sideChat.open(), blocked: afterFirstMessage },
	{ name: "rename", label: "用 AI 重命名", run: () => renameWithAI(session), blocked: afterFirstMessage },
];
// 「/」菜单：命令立即列出，技能按工作区缓存、打开时后台重读，读完刷新仍开着的菜单。
const slashMenu = agentUI.slashSource({
	commands: slashCommands,
	workspace: () => currentOwner()?.workspaceId,
	loadSkills: () => ui.composerSkills(session),
	onSkills: () => composerPicker.update(),
	pick({ command, skill }) {
		if (skill) chooseSkill({ id: skill.id, name: skill.name });
		else command.run();
	},
});
// 「@」：可点名的子代理在前（按工作区缓存、打开时后台重读），工作区文件在后；计划模式只能点只读角色。
const mentionMenu = agentUI.mentionSource({
	search: (query) => (session ? ui.workspaceFiles(session, query) : Promise.resolve(undefined)),
	pick: (path) => action(() => ui.referenceFile(session, path))(),
	label: (path) => flowerUI.rootLabel(path, currentRoots()),
	agents: {
		workspace: () => currentOwner()?.workspaceId,
		load: () => ui.composerAgents(session),
		onLoad: () => composerPicker.update(),
		allowed: (agent) => !state?.planMode || !agent.write,
		pick: chooseAgent,
	},
});
const composerPicker = agentUI.completionPicker(by("prompt"), by("mention-list"), [mentionMenu, slashMenu]);
// 技能与子代理的增删、启停、导入与同步都在管理页完成：进出管理页时丢掉缓存，免得「/」「@」还列出刚停用或删除的条目。
workbench.addEventListener("managementchange", () => {
	slashMenu.clear();
	mentionMenu.clear();
});

function action(fn) {
	return async () => {
		flowerUI.feedback(by("feedback"), "");
		try {
			await fn();
		} catch (error) {
			toast(modelError(error, "操作未完成"), { tone: "error" });
		}
	};
}

function timelineFor(id) {
	// removed：本窗口里经「重新回答」移除的轮次，历史读取合并时跳过。
	if (!timelines.has(id))
		timelines.set(id, { requests: new Map(), active: new Set(), removed: new Set(), submitting: 0 });
	return timelines.get(id);
}

function pruneTimelines() {
	for (const [id, timeline] of timelines) {
		if (id !== session && id !== recentSession && !timeline.active.size && !timeline.submitting) timelines.delete(id);
	}
}

function invalidateHistory(timeline) {
	timeline.stale = true;
	timeline.reading = undefined;
}

/**
 * 会话的历史在页面之外变了（扩展补记、派活）：正打开的马上重读，其他的下次打开时重读。
 * @param {string} id 会话 @returns {void}
 */
function historyChanged(id) {
	const timeline = timelines.get(id);
	if (timeline) invalidateHistory(timeline);
	if (id === session) void reloadHistory(id);
}

/**
 * 正在插话、还没送达的消息，以及它们要显示在哪一轮的末尾。那一轮还没读出来（刚切到这个会话）时没有地方挂，照旧列在排队栏。
 * @returns {{requestId?: string, items: object[]}} 所在的一轮与消息
 */
function steeringItems() {
	const items = state?.queue?.items.filter(({ steering }) => steering) ?? [];
	const run =
		items.length &&
		[...(timelines.get(session)?.requests.values() ?? [])].findLast(({ status }) =>
			["running", "cancelling"].includes(status),
		);
	return run ? { requestId: run.requestId, items } : { items: [] };
}

/**
 * 排队消息的先后与插话状态：直接插话先入队、再改成正在插话，条数不变，只比条数会漏掉这一次重绘，气泡就画不出来。
 * @param {object | undefined} next 状态快照
 * @returns {string} 用来比较的键
 */
const queueKey = (next) =>
	(next?.queue?.items ?? []).map(({ id, steering, sending }) => `${id}:${steering}:${sending}`).join();

/** 刷新排队栏：已经显示在回复末尾的插话不再列一遍。@returns {void} */
function showQueue() {
	const shown = new Set(steeringItems().items.map(({ id }) => id));
	const queue = state?.queue;
	updateQueue(queue && shown.size ? { ...queue, items: queue.items.filter(({ id }) => !shown.has(id)) } : queue);
}

/**
 * 重绘当前会话的消息与相关状态。
 * @param {boolean} [follow] 是否强制贴底
 * @param {Set<string>} [touched] 只更新这些请求（流式合并帧），缺省时全部更新
 * @returns {void}
 */
function renderRequests(follow = false, touched) {
	// 全量重绘覆盖待合并的流式更新。
	if (streamFrame) {
		cancelAnimationFrame(streamFrame);
		streamFrame = 0;
	}
	streamTouched = new Set();
	const timeline = timelines.get(session);
	const home = Boolean(!session || state?.draft?.id === session || (timeline?.loaded && !timeline.requests.size));
	// 进入或离开空白页（如新会话发出首个请求）时同步上下文圆环。
	const homeChanged = workbench.dataset.home !== String(home);
	// 流式输出时每帧都会走到这里：值没变时不写（hidden 与 data-* 出现在 :has() 的参数里，写入相同的值也会让整页重算样式）。
	if (homeChanged) workbench.dataset.home = String(home);
	by("empty").toggleAttribute("hidden", !home);
	by("title").toggleAttribute("hidden", !session && !state?.group);
	by("home-suggestions").toggleAttribute("hidden", !home);
	by("thread-scroll").toggleAttribute("hidden", home);
	by("history-status").toggleAttribute(
		"hidden",
		Boolean(home || timeline?.loaded || timeline?.failed || timeline?.requests.size),
	);
	const rows = timeline?.requests.values() ?? [];
	const pendingQuestion = state?.question?.requestId;
	const steering = steeringItems();
	thread.update(
		pendingQuestion || steering.items.length
			? Array.from(rows, (row) => {
					const awaitingAnswer = row.requestId === pendingQuestion;
					const waitingSteers = row.requestId === steering.requestId ? steering.items : undefined;
					return awaitingAnswer || waitingSteers
						? { ...row, ...(awaitingAnswer && { awaitingAnswer }), ...(waitingSteers && { waitingSteers }) }
						: row;
				})
			: rows,
		follow,
		touched,
	);
	// 流式输出只动正文；挂得上插话的那一轮出现或消失时，排队栏要跟着少列或多列几条。
	if (!touched) showQueue();
	conversationActions.sync(
		session,
		!home &&
			[...(timeline?.requests.values() ?? [])].some(
				({ status, input, text }) => !activeStatuses.has(status) && (input || text),
			),
	);
	revealPending();
	syncCompact();
	// 运行开始、结束与等待回答会改变发送键的停止状态。
	syncSend();
	if (homeChanged) void refreshContextUsage(true);
}

/**
 * 「压缩上下文」的可用性：最近一次压缩之后仍有已完成的轮次才可用，运行中停用，压缩中可取消。
 * 上下文详情卡与「上下文已满」提示共用。
 * @returns {{compacting: boolean, disabled: boolean, title: string}} 是否压缩中、是否停用与说明
 */
/**
 * 把重新回答或重试的结果并入时间线：移除的旧一轮不再显示，新的一轮补在末尾；没能发出时原问题放回输入框并说明原因。
 * @param {string} selected 会话 ID
 * @param {{removed?: string, record?: object, draft?: string, restored?: boolean, reason?: string}} result Main 的答复
 * @returns {void}
 */
function replaceTurn(selected, { removed, record, draft, restored, reason }) {
	const timeline = timelines.get(selected);
	if (timeline && removed) {
		// 历史读取可能早于移除，合并时不能把旧的一轮带回来。
		timeline.removed.add(removed);
		timeline.requests.delete(removed);
	}
	if (timeline && record) {
		const current = timeline.requests.get(record.requestId);
		// 事件可能先于返回值建好占位记录，原话与附件以返回值为准，运行进度以事件为准。
		timeline.requests.set(record.requestId, {
			...record,
			...current,
			input: record.input,
			attachments: record.attachments,
			steps: current?.steps ?? [],
		});
	}
	if (!draft) return;
	// 输入框里尚未发送的文字接在原问题之后，不被覆盖。
	const pending = session === selected ? by("prompt").value : (drafts.get(selected) ?? "");
	restoreDraft(selected, pending.trim() ? `${draft}\n\n${pending}` : draft);
	toast(
		`没能重新发出：${reason} ${
			restored ? "原问题与附件已放回输入框。" : "原问题已放回输入框；原附件超过上限或未能保存，需要重新添加。"
		}`,
		{ tone: "error" },
	);
}

/**
 * 「重新回答」的可用性：会话运行中、子代理未结束、正在压缩或本机队列还有消息时禁用并说明原因。
 * @returns {{disabled: boolean, title: string}} 按钮状态与提示
 */
function regenerateView() {
	const reason = state?.compacting
		? "正在压缩上下文，结束后可重新回答"
		: state?.writeModeBusy
			? "请先等待当前任务与子代理结束"
			: state?.queue?.items.length
				? "请先发送或移除排队的消息"
				: "";
	return { disabled: Boolean(reason), title: reason || "重新回答" };
}

function compactView() {
	const compacting = Boolean(state?.compacting);
	const records = [...(timelines.get(session)?.requests.values() ?? [])];
	const marker = records.findIndex(({ compactedBefore, compactedAfter }) => compactedBefore || compactedAfter);
	const fresh = marker < 0 ? records : records.slice(records[marker].compactedAfter ? marker + 1 : marker);
	const available = fresh.some(({ status }) => status === "succeeded");
	const busy = !compacting && state?.sessions.find(({ id }) => id === session)?.busy;
	return {
		compacting,
		disabled: !compacting && Boolean(busy || !available),
		title: compacting
			? "取消压缩，保留原上下文"
			: busy
				? "当前任务结束后可压缩"
				: available
					? "把迄今的对话归纳为摘要，后续以摘要续接"
					: "没有尚未压缩的对话",
	};
}

/** 同步详情卡的「压缩」。@returns {void} */
function syncCompact() {
	const button = by("context-compact");
	const { compacting, disabled, title } = compactView();
	const text = compacting ? "取消压缩" : "压缩";
	// 每次重绘都会走到这里，值没变时不写。
	if (button.textContent !== text) button.textContent = text;
	button.toggleAttribute("data-compacting", compacting);
	button.disabled = disabled;
	if (button.title !== title) button.title = title;
	showContextHint(compacting);
}

function matchingSessions(query, hits) {
	const { status, workspace: workspaceId } = sessionFilter;
	return (state?.sessions ?? []).filter(
		(item) =>
			(!workspaceId || item.workspaceId === workspaceId) &&
			(!status || statusFilters[status](item)) &&
			// 已归档会话只在「已归档」筛选或搜索时列出，搜索结果上标明已归档。
			(!item.archived || status === "archived" || Boolean(query)) &&
			(!query ||
				hits?.has(item.id) ||
				[
					item.title,
					item.workspace,
					item.path,
					item.awaitingWrite ? "待批准" : "",
					item.awaitingAnswer ? "待回答" : "",
				].some((value) => value?.toLocaleLowerCase().includes(query))),
	);
}

/** 输入停顿 200 毫秒后查找会话正文，单字只按名称匹配。@returns {void} */
function searchBodies() {
	const query = searchInput.value.trim();
	clearTimeout(bodyTimer);
	const ticket = ++bodyTicket;
	if ([...query].length < 2) {
		if (bodyHits.size) {
			bodyHits = new Map();
			renderSessions();
		}
		return;
	}
	bodyTimer = setTimeout(async () => {
		try {
			const results = await ui.searchSessions(query);
			if (ticket !== bodyTicket) return;
			bodyHits = new Map(results.map(({ id, snippets }) => [id, snippets]));
			bodyQuery = query;
			renderSessions();
		} catch {
			// 正文搜索失败时保留名称匹配结果。
		}
	}, 200);
}

/** 打开正文命中的那一轮：切换会话后等历史渲染再跳转。@param {string} id 会话 ID @param {string} requestId 请求 ID @returns {void} */
function openHit(id, requestId) {
	pendingReveal = { session: id, requestId, query: bodyQuery };
	void action(async () => {
		await goToConversation(() => (id === session ? undefined : ui.selectSession(id)));
		revealPending();
	})();
}

function revealPending() {
	if (!pendingReveal || pendingReveal.session !== session) return;
	if (thread.reveal(pendingReveal.requestId, pendingReveal.query)) pendingReveal = undefined;
}

/** 同步筛选行：状态标签的选中态、工作区标签文字，以及筛选行与清除按钮的显隐。@returns {void} */
function renderSessionFilter() {
	for (const chip of filterRow.querySelectorAll("[data-status]"))
		chip.setAttribute("aria-pressed", String(chip.dataset.status === sessionFilter.status));
	const space = state?.workspaces.find(({ workspaceId }) => workspaceId === sessionFilter.workspace);
	by("session-workspace-filter-label").textContent = space ? flowerUI.workspaceName(space) : "所有工作区";
	workspaceFilter.title = space ? space.path : "按工作区筛选";
	workspaceFilter.toggleAttribute("data-active", Boolean(space));
	const active = Boolean(searchInput.value.trim() || sessionFilter.status || sessionFilter.workspace);
	filterRow.hidden = !filtersOpen && !active;
	// 筛选行展开时搜索显示为输入框；平时与侧栏其他行同形。
	searchField.toggleAttribute("data-active", !filterRow.hidden);
	filterButton.setAttribute("aria-expanded", String(!filterRow.hidden));
	searchClear.hidden = !active;
}

function renderSessions() {
	// 筛选中的工作区被移除后回到“所有工作区”，避免列表停在一个不存在的条件上
	if (sessionFilter.workspace && !state?.workspaces.some(({ workspaceId }) => workspaceId === sessionFilter.workspace))
		sessionFilter.workspace = "";
	const query = searchInput.value.trim().toLocaleLowerCase();
	const filtered = Boolean(sessionFilter.status || sessionFilter.workspace);
	const pinnedFirst = (a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
	// 只采用与当前输入一致的正文结果，避免显示上一次查询的片段。
	const hits = query && bodyQuery.toLocaleLowerCase() === query ? bodyHits : undefined;
	const items = agentUI
		.arrangeSessions(matchingSessions(query, hits), sessionSort, Date.now())
		.map(({ item, section, at }) => ({ ...item, section, at }));
	const matches = new Set(items.map((item) => item.workspaceId));
	const spaces = (state?.workspaces ?? [])
		.filter(
			(space) =>
				(!sessionFilter.workspace || space.workspaceId === sessionFilter.workspace) &&
				// 还没有直接对话时不多出一个空的「对话」组。
				(!space.direct || matches.has(space.workspaceId)) &&
				// 按状态筛选时只保留有匹配会话的工作区；否则工作区名或路径命中关键字也算匹配
				(matches.has(space.workspaceId) ||
					(!sessionFilter.status &&
						(!query || [space.workspace, space.path].some((value) => value.toLocaleLowerCase().includes(query))))),
		)
		.sort(pinnedFirst);
	const count = groupedByWorkspace ? spaces.length : items.length;
	// 会话列表用 query 判断是否处于搜索态并自动展开分组，筛选条件变化同样视为一次新搜索
	const searchKey = query || filtered ? [query, sessionFilter.status, sessionFilter.workspace].join("\n") : "";
	updateSessions(items, {
		active: management.current() ? undefined : session,
		grouped: groupedByWorkspace,
		spaces,
		query: searchKey,
		snippets: hits,
		sections: !groupedByWorkspace,
	});
	listedCount = count;
	syncSessionTools();
	by("session-search-empty").hidden = !searchKey || Boolean(count);
	// 单字只按名称匹配，提示再多输入一个字即可搜对话内容。
	by("session-search-hint").hidden = [...query].length !== 1;
	const archived = (state?.sessions ?? []).filter((item) => item.archived).length;
	const archiveView = sessionFilter.status === "archived";
	const empty = by("session-list-empty");
	empty.hidden = !state?.ready || Boolean(searchKey) || Boolean(count);
	empty.textContent = groupedByWorkspace ? "暂无工作区" : archived ? "暂无会话，已归档的会话在下方。" : "暂无会话";
	// 已归档的会话不在常规列表里，从列表底部的入口进入；进入后顶部可返回。
	by("archived-head").hidden = !archiveView;
	by("archived-entry").hidden = !state?.ready || !archived || archiveView || Boolean(query);
	by("archived-entry-text").textContent = `已归档（${archived}）`;
	filterButton.toggleAttribute("data-active", filtered);
	filterButton.setAttribute("aria-label", filtered ? "筛选，已启用" : "筛选");
	renderSessionFilter();
	// 显示序号期间列表重排（后台会话结束改了最近活动顺序等）：按新顺序重标，与 Ctrl+数字取到的行一致。
	if (by("sessions").hasAttribute("data-shortcut-hints")) paintSessionHints();
}

function setSidebarView(grouped) {
	groupedByWorkspace = grouped;
	by("view-sessions").setAttribute("aria-pressed", String(!grouped));
	by("view-workspaces").setAttribute("aria-pressed", String(grouped));
	renderSessions();
}

const sidebarScroll = by("sidebar-scroll");
for (const node of [
	sidebarScroll,
	by("thread-scroll"),
	by("conversation-body"),
	by("prompt"),
	by("group-prompt"),
	by("side-chat-prompt"),
])
	flowerUI.softScroll(node);

function collapseSidebar(collapsed) {
	workbench.dataset.sidebar = collapsed ? "collapsed" : "expanded";
	const toggle = by("sidebar-toggle");
	toggle.title = collapsed ? "展开侧栏" : "折叠侧栏";
	toggle.setAttribute("aria-label", toggle.title);
	toggle.setAttribute("aria-expanded", String(!collapsed));
	try {
		window.localStorage.setItem(sidebarPreference, String(collapsed));
	} catch {
		// 本机偏好不可写时仍允许折叠当前窗口。
	}
}

/** 同步侧栏标题行的折叠与定位按钮。@returns {void} */
function syncSessionTools() {
	const collapse = by("sessions-collapse");
	collapse.hidden = !groupedByWorkspace || !listedCount;
	const expanded = updateSessions.anyExpanded();
	collapse.title = expanded ? "全部折叠" : "全部展开";
	collapse.setAttribute("aria-label", collapse.title);
	collapse.querySelector("use").setAttribute("href", expanded ? "#icon-collapse-all" : "#icon-expand-all");
	by("sessions-locate").disabled = !session;
}
by("sessions-collapse").addEventListener("click", () => {
	updateSessions.collapseAll(updateSessions.anyExpanded());
	syncSessionTools();
});
// 单独展开或折叠某个分组后，同步「全部折叠 / 全部展开」。
by("sessions").addEventListener("click", syncSessionTools);
by("sessions-locate").addEventListener("click", () => {
	if (!session) return;
	if (workbench.dataset.sidebar === "collapsed") collapseSidebar(false);
	// 搜索或筛选可能把当前会话隐藏，恢复完整列表后再定位。
	if (!updateSessions.reveal(session) && (searchInput.value || sessionFilter.status || sessionFilter.workspace)) {
		clearSearch();
		updateSessions.reveal(session);
	}
	syncSessionTools();
});

/** 聚焦常驻的搜索框并全选；侧栏折叠时先展开。@returns {void} */
function focusSearch() {
	if (workbench.dataset.sidebar === "collapsed") collapseSidebar(false);
	searchInput.focus();
	searchInput.select();
}

/** 清空关键字、正文结果与筛选，恢复完整列表；焦点不移动。@returns {void} */
function clearSearch() {
	searchInput.value = "";
	searchBodies();
	sessionFilter.status = "";
	sessionFilter.workspace = "";
	renderSessions();
}

/** 展开或收起筛选行；有关键字或筛选时始终显示。@param {boolean} open 是否展开 @returns {void} */
function openFilters(open) {
	if (filtersOpen === open) return;
	filtersOpen = open;
	renderSessionFilter();
}

/** 切换会话排序方式并同步排序按钮。@param {"activity" | "created"} sort 排序方式 @returns {void} */
/**
 * 工作区里是否有会话（含子代理与侧边追问）在排队或运行。与 Main 的 workspaceBusy 一致，用于停用 Git 页的拉取与切换分支。
 * @param {object} next state 推送
 * @param {string} [space] 工作区 ID
 * @returns {boolean} 是否有未结束的任务
 */
/**
 * 当前会话所在工作区的附加目录 [{ id, label, path }]，没有选中会话或工作区未登记时为空。
 * @param {object} [next] 状态，缺省为最近一次推送
 * @returns {{id: string, label: string, path: string}[]} 附加目录
 */
function currentRoots(next = state) {
	const owner = currentOwner(next);
	// 直接对话的附加目录记在自己身上，不与别的对话共用；移到工作区的另带着原来的文件夹，清单里两样都有。
	if (owner?.folders) return owner.folders;
	return next?.workspaces?.find(({ workspaceId }) => workspaceId === owner?.workspaceId)?.folders ?? [];
}

/**
 * 当前选中的草稿或会话记录。
 * @param {object} [next] 状态，缺省为最近一次推送
 * @returns {object | undefined} 带 workspaceId 的草稿或会话，没有选中时为空
 */
function currentOwner(next = state) {
	return next?.draft ?? next?.sessions?.find(({ id }) => id === session);
}

function workspaceBusy(next, owner) {
	if (!owner) return false;
	const running = ({ busy, indicator }) => busy || indicator === "running" || indicator === "approval";
	// 直接对话的编号都一样，只看用同一个文件夹的；群不会与它们共用文件夹。
	const same = (item) => item?.workspaceId === owner.workspaceId && (!owner.direct || item.path === owner.path);
	return (
		next.sessions.some((item) => same(item) && running(item)) ||
		next.sideChats.some(({ parent, busy }) => busy && same(next.sessions.find(({ id }) => id === parent))) ||
		(next.groups ?? []).some((item) => same(item) && item.busy)
	);
}

function setSessionSort(sort) {
	sessionSort = sort;
	const sortButton = by("sessions-sort");
	sortButton.title = `排序：${sortNames[sort]}`;
	sortButton.setAttribute("aria-label", sortButton.title);
	renderSessions();
}
by("sessions-sort").addEventListener("click", (event) => {
	const trigger = event.currentTarget;
	sidebarOptions.replaceChildren(
		...Object.entries(sortNames).map(([value, name]) => {
			const control = flowerUI.button(
				"",
				() => {
					sidebarOptions.hidePopover();
					trigger.focus();
					setSessionSort(value);
					try {
						window.localStorage.setItem(sidebarSortPreference, value);
					} catch {
						// 仅保留当前窗口的排序方式。
					}
				},
				"sidebar-menu-item",
			);
			control.setAttribute("role", "menuitemradio");
			control.setAttribute("aria-checked", String(value === sessionSort));
			control.append(flowerUI.icon("check"), document.createTextNode(`按${name}`));
			return control;
		}),
	);
	showMenu(sidebarOptions, trigger);
});
/** 每到本机零点后重绘一次，应用跨天开着时「今天」「昨天」分组随之更新。@returns {void} */
function scheduleDayChange() {
	const next = new Date();
	next.setHours(24, 0, 1, 0);
	setTimeout(() => {
		renderSessions();
		scheduleDayChange();
	}, next.getTime() - Date.now());
}
scheduleDayChange();

try {
	collapseSidebar(window.localStorage.getItem(sidebarPreference) === "true");
	setSessionSort(window.localStorage.getItem(sidebarSortPreference) === "created" ? "created" : "activity");
	setSidebarView(window.localStorage.getItem(sidebarViewPreference) === "workspace");
} catch {
	// 使用初始视图，本机偏好不可用时仍允许切换。
}
for (const [id, grouped] of [
	["view-sessions", false],
	["view-workspaces", true],
])
	by(id).addEventListener("click", () => {
		if (groupedByWorkspace === grouped) return;
		setSidebarView(grouped);
		try {
			window.localStorage.setItem(sidebarViewPreference, grouped ? "workspace" : "session");
		} catch {
			// 仅保留当前窗口的视图选择。
		}
	});
by("sidebar-toggle").addEventListener("click", () => collapseSidebar(workbench.dataset.sidebar !== "collapsed"));

function syncNavigation() {
	back.disabled = Boolean(moving) || visitIndex <= 0;
	forward.disabled = Boolean(moving) || visitIndex >= visits.length - 1;
}

function rememberVisit() {
	if (!state?.ready || moving) return;
	const current = { session, page: management.current() };
	const previous = visits[visitIndex];
	if (previous?.page === current.page && previous?.session === current.session) return;
	// 在技能或扩展页内选工作区时，更新本页的归属。只有实际换页才加入导航记录。
	if (current.page && previous?.page === current.page) visits[visitIndex] = current;
	else {
		visits.splice(visitIndex + 1, visits.length, current);
		visitIndex = visits.length - 1;
	}
	syncNavigation();
}

/** 打开指定会话。管理页在选择成功后退出，只记录最终目的地。@param {Function} select 选择或创建会话 @returns {Promise<void>} 切换完成 */
async function goToConversation(select) {
	if (moving) return;
	// 右栏有未保存的编辑时先确认；没有时不等待，切换仍与原来一样同步开始。
	if (workspacePanel.dirty() && !(await workspacePanel.release())) return;
	if (!management.current()) return select();
	// 确认放弃与打开会话作为一次切换：打开失败留在原页时，下次离开重新确认。
	await management.release(async () => {
		moving = true;
		syncNavigation();
		try {
			await select();
			await management.leave(false);
			if (!by("prompt").closest("[inert]")) by("prompt").focus({ preventScroll: true });
		} finally {
			moving = false;
			rememberVisit();
			syncNavigation();
		}
	});
}

/** 从访问历史里去掉一项（指向的页面已停用），当前位置随之前移。@param {object} target 历史项 @returns {void} */
function dropVisit(target) {
	const index = visits.indexOf(target);
	visits.splice(index, 1);
	if (index < visitIndex) visitIndex--;
}

for (const [button, step] of [
	[back, -1],
	[forward, 1],
]) {
	button.addEventListener(
		"click",
		action(async () => {
			const target = visits[visitIndex + step];
			if (moving || !target) return;
			if (target.session !== session && workspacePanel.dirty() && !(await workspacePanel.release())) return;
			const restoreFocus = document.activeElement === button;
			const go = async () => {
				moving = true;
				syncNavigation();
				try {
					// 页面已随插件停用：先于切换会话判断，从访问历史里去掉并留在原处（会话也不动）。
					if (target.page && !management.has(target.page)) return dropVisit(target);
					if (target.session !== session) await ui.selectSession(target.session);
					// 确认期间页面被停用：同样去掉这一项。
					if (target.page && !(await management.show(target.page, button))) return dropVisit(target);
					if (!target.page) await management.leave(false);
					visitIndex = visits.indexOf(target);
				} finally {
					moving = false;
					syncNavigation();
					if (restoreFocus) {
						const alternate = step < 0 ? forward : back;
						(!button.disabled ? button : !alternate.disabled ? alternate : by("sidebar-toggle")).focus();
					}
				}
			};
			// 换页时先确认放弃未保存的修改，与选会话作为一次切换：失败留在原页时下次离开重新确认。
			if (target.page === management.current()) await go();
			else await management.release(go);
		}),
	);
}

/**
 * 进入或离开已归档视图（即状态筛选为「已归档」），焦点停在对侧的入口上。
 * @param {boolean} open 是否进入
 * @returns {void}
 */
function showArchived(open) {
	sessionFilter.status = open ? "archived" : "";
	renderSessionFilter();
	renderSessions();
	(open ? by("archived-back") : by("archived-entry").hidden ? by("new-session") : by("archived-entry")).focus({
		preventScroll: !open,
	});
}
by("archived-entry").addEventListener("click", () => showArchived(true));
by("archived-back").addEventListener("click", () => showArchived(false));

filterRow.addEventListener("click", (event) => {
	const chip = event.target.closest("[data-status]");
	if (!chip) return;
	// 再点一次已选中的状态回到「全部」。
	const value = chip.dataset.status;
	sessionFilter.status = sessionFilter.status === value ? "" : value;
	renderSessions();
});
workspaceFilter.addEventListener("click", () => {
	const options = [{ workspaceId: "", workspace: "所有工作区", path: "" }, ...(state?.workspaces ?? [])];
	sidebarOptions.replaceChildren(
		...options.map((space) => {
			const { workspaceId, path } = space;
			const control = flowerUI.button(
				"",
				() => {
					sidebarOptions.hidePopover();
					workspaceFilter.focus();
					sessionFilter.workspace = workspaceId;
					renderSessions();
				},
				"sidebar-menu-item",
			);
			control.setAttribute("role", "menuitemradio");
			control.setAttribute("aria-checked", String(workspaceId === sessionFilter.workspace));
			if (path) control.title = path;
			control.append(flowerUI.icon("check"), document.createTextNode(flowerUI.workspaceName(space)));
			return control;
		}),
	);
	showMenu(sidebarOptions, workspaceFilter);
});
filterButton.addEventListener("click", () => openFilters(filterRow.hidden));
searchClear.addEventListener("click", () => {
	clearSearch();
	searchInput.focus();
});
searchInput.addEventListener("focus", () => {
	searchInput.placeholder = "搜索标题或内容…";
	openFilters(true);
});
searchInput.addEventListener("blur", () => {
	searchInput.placeholder = "搜索";
});
// 平时整行都是搜索入口，点图标或空白处同样进入输入。
searchField.addEventListener("click", (event) => {
	if (!event.target.closest("button")) searchInput.focus();
});
// 搜索框常驻：离开搜索区只收起没有条件的筛选行，已有的关键字和筛选保留到 Esc 或清除按钮。
// 筛选行在列表上方，按下指针时收起会让列表上移，抬起时（Windows 的右键菜单同样在抬起时）落到另一行；
// 所以侧栏内的点击先保留筛选行，点到侧栏以外或用键盘离开时再收起。
const insideSearch = (node) => Boolean(node) && (searchRegion.contains(node) || sidebarOptions.contains(node));
let pointerHeld = false;
document.addEventListener(
	"pointerdown",
	({ target }) => {
		pointerHeld = true;
		if (filtersOpen && !insideSearch(target) && !target.closest?.(".sidebar")) openFilters(false);
	},
	true,
);
// 侧栏内的左键点击在落点确定后再收起，不会让这次点击落到别的行。
document.addEventListener("click", ({ target }) => {
	if (filtersOpen && !insideSearch(target) && target.closest?.(".sidebar")) openFilters(false);
});
for (const type of ["pointerup", "pointercancel"])
	document.addEventListener(
		type,
		() => {
			pointerHeld = false;
		},
		true,
	);
searchRegion.addEventListener("focusout", ({ relatedTarget }) => {
	if (!pointerHeld && relatedTarget && !insideSearch(relatedTarget)) openFilters(false);
});
searchRegion.addEventListener("keydown", (event) => {
	if (event.isComposing || event.key !== "Escape") return;
	event.preventDefault();
	if (searchInput.value.trim() || sessionFilter.status || sessionFilter.workspace) clearSearch();
	else openFilters(false);
});
searchInput.addEventListener("input", () => {
	renderSessions();
	searchBodies();
});
searchInput.addEventListener("keydown", (event) => {
	if (event.isComposing || event.key !== "Enter") return;
	event.preventDefault();
	const first = [...by("sessions").querySelectorAll(".session-row")].find((button) => !button.closest("[hidden]"));
	first?.click();
});
// 全局快捷键：macOS 用 Cmd，其余平台用 Ctrl。焦点在右栏终端或内置浏览器时按键到不了这里，交给它们自己处理。
const mac = ui.platform === "darwin";
const shortcuts = window.flowerShortcuts;
/** 写出帮助对话框与「快捷键」设置栏目的清单。@returns {void} */
const renderShortcutLists = () => {
	for (const list of ["shortcut-dialog-list", "shortcut-settings-list"]) shortcuts.render(by(list), mac);
};
renderShortcutLists();
// 插件快捷键登记或撤下后重画（「插件」分组）。
addEventListener("flower-shortcuts", renderShortcutLists);
by("session-search-key").textContent = shortcuts.keys("search", mac).keys.join(" ");
by("new-session-key").textContent = shortcuts.keys("new", mac).keys.join(" ");
by("steer-hint").textContent = `回车：直接插话　·　${mac ? "⌘" : "Ctrl"} + 回车：排到下一轮`;
for (const [id, name] of [
	["new-session", "new"],
	["sidebar-toggle", "sidebar"],
	["workspace-panel-toggle", "panel"],
	["session-search", "search"],
	["theme-open", "settings"],
])
	by(id).setAttribute("aria-keyshortcuts", shortcuts.keys(name, mac).aria);

/**
 * 以快捷键点击按钮。按钮禁用或位于被右栏抽屉、放大面板遮住的区域（inert）时不执行。
 * @param {HTMLButtonElement} button 目标按钮
 * @returns {boolean} 是否已执行
 */
function pressShortcut(button) {
	if (button.disabled || button.closest("[inert]")) return false;
	button.click();
	return true;
}

const shortcutActions = {
	new: () => pressShortcut(by("new-session")),
	sidebar: () => pressShortcut(by("sidebar-toggle")),
	// 右栏开关在会话区内，抽屉或放大时会话区被遮住，关闭改走右栏自己的关闭按钮；管理页等让开关不可见时不打开。
	panel: () =>
		by("workspace-panel").hidden
			? by("workspace-panel-toggle").checkVisibility() && pressShortcut(by("workspace-panel-toggle"))
			: pressShortcut(by("workspace-panel-close")),
	search: () => {
		if (sidebarScroll.closest("[inert]")) return false;
		// 设置栏目时侧栏换成了设置栏目，搜索框不可见：先回到工作台（有未保存修改时确认），取消则不聚焦。
		if (workbench.dataset.managementKind === "settings")
			void management.leave(false).then((left) => left && focusSearch());
		else focusSearch();
		return true;
	},
	settings: () => pressShortcut(by("theme-open")),
	help: () => {
		by("shortcut-dialog").showModal();
		return true;
	},
};
/**
 * 侧栏里看得见的会话行，按显示顺序（分组、折叠与筛选之后的结果；侧栏收起时没有）。
 * @returns {HTMLButtonElement[]} 会话行
 */
const visibleSessionRows = () =>
	[...by("sessions").querySelectorAll('[data-part="session-row"]')].filter((row) => row.checkVisibility());

/**
 * 执行快捷键：Ctrl+1～9 点侧栏第 N 个看得见的会话行（与点击同一路径，行被遮住或不存在时不执行），
 * 插件快捷键（plugin-<字母>）交给登记的插件，其余按动作表。
 * @param {string} name 动作
 * @returns {boolean} 是否已执行
 */
function runShortcut(name) {
	if (name.startsWith("plugin-")) return shortcuts.press(name);
	const digit = /^switch-session-([1-9])$/.exec(name)?.[1];
	if (!digit) return shortcutActions[name]();
	const row = visibleSessionRows()[Number(digit) - 1];
	return Boolean(row) && pressShortcut(row);
}
document.addEventListener("keydown", (event) => {
	const name = shortcuts.match(event, mac);
	if (!name || document.querySelector("dialog[open]")) return;
	if (runShortcut(name)) event.preventDefault();
});
// 输入法吞掉按下时凭抬起补发。按下在捕获阶段记录，子元素阻止冒泡也记得到。
const shortcutKeys = shortcuts.tracker(mac);
window.addEventListener("keydown", (event) => shortcutKeys.down(event), true);
window.addEventListener("blur", () => shortcutKeys.reset());
document.addEventListener("keyup", (event) => {
	const name = shortcutKeys.up(event);
	if (!name || document.querySelector("dialog[open]")) return;
	runShortcut(name);
});
// 按住修饰键片刻（500ms）在前 9 个看得见的会话行上标出序号；松开、按下别的键、窗口失焦即收起。
// 按住时的重复按下不重新计时；组字中、对话框打开或侧栏被遮住（inert）时不显示。
let sessionHintTimer = 0;
/** 收起会话序号。@returns {void} */
function hideSessionHints() {
	clearTimeout(sessionHintTimer);
	sessionHintTimer = 0;
	const list = by("sessions");
	if (!list.hasAttribute("data-shortcut-hints")) return;
	list.removeAttribute("data-shortcut-hints");
	for (const row of list.querySelectorAll("[data-shortcut-index]")) delete row.dataset.shortcutIndex;
}
/** 按当前看得见的顺序给前 9 行标序号（Ctrl+数字取行用同一顺序）。@returns {void} */
function paintSessionHints() {
	const list = by("sessions");
	for (const row of list.querySelectorAll("[data-shortcut-index]")) delete row.dataset.shortcutIndex;
	const rows = visibleSessionRows().slice(0, 9);
	rows.forEach((row, index) => {
		row.dataset.shortcutIndex = String(index + 1);
	});
	list.toggleAttribute("data-shortcut-hints", rows.length > 0);
}
window.addEventListener(
	"keydown",
	(event) => {
		if (!shortcuts.modifierOnly(event, mac)) {
			hideSessionHints();
			return;
		}
		if (event.repeat || sessionHintTimer || by("sessions").hasAttribute("data-shortcut-hints")) return;
		if (event.isComposing || event.altKey || event.shiftKey) return;
		sessionHintTimer = setTimeout(() => {
			sessionHintTimer = 0;
			if (document.querySelector("dialog[open]") || by("sessions").closest("[inert]")) return;
			paintSessionHints();
		}, 500);
	},
	true,
);
window.addEventListener("keyup", (event) => {
	if (shortcuts.modifierOnly(event, mac)) hideSessionHints();
});
window.addEventListener("blur", hideSessionHints);
// 按住 Ctrl 时用鼠标操作（如折叠分组）即收起，免得序号停在旧的行上。
document.addEventListener("pointerdown", hideSessionHints, true);
/** 插件往输入框插入会变的文字（ctx.actions.insertPrompt）：写入后与用户打字一样存草稿、更新发送键。 */
const promptInsert = window.flowerPromptInsert({
	prompt: by("prompt"),
	// 群聊盖着输入框，各群的会话标识又都是空的；首条消息等受理时输入框随后会被清空。这两种时候都不能写。
	session: () => (state?.group || firstSending.has(session) ? null : session),
	changed(text) {
		if (session !== undefined) keepDraft(session, text, true);
		syncSend();
	},
});

/**
 * 把一段文字接在输入框已有内容之后（另起一行），光标移到末尾；首页建议与插件共用。
 * @param {string} text 要加入的文字
 * @returns {boolean} 是否已加入；超过输入框长度上限时不加入并提示
 */
function appendPrompt(text, full = "草稿已达长度上限，无法加入建议。") {
	const prompt = by("prompt");
	const value = String(text ?? "");
	if (!value) return false;
	const separator = prompt.value && !prompt.value.endsWith("\n") ? "\n" : "";
	const next = `${prompt.value}${separator}${value}`;
	const fits = next.length <= prompt.maxLength;
	if (fits) {
		prompt.value = next;
		prompt.setSelectionRange(next.length, next.length);
		keepDraft(session, next, true);
		syncSend();
		flowerUI.feedback(by("feedback"), "");
	} else flowerUI.feedback(by("feedback"), full, "error");
	prompt.focus();
	return fits;
}

/**
 * 把首页两个可替换视图位的数据交给视图模块（内容相同不重画）：建议区要知道有没有可用模型，标识区要知道伙伴与自定义标题。
 * @returns {void}
 */
function refreshHomeViews() {
	// 伙伴与内置标识区（partner-settings 的 paintHome）取法相同：草稿或当前会话的伙伴，按伙伴列表补全简介等资料。
	const own = (state?.draft ?? state?.sessions.find(({ id }) => id === session))?.partner;
	const partner = own ? (state.partners?.find((item) => item.id === own.id) ?? own) : null;
	const title = by("empty-title");
	window.flowerViews.refresh("home", {
		connected: !state || Boolean(state.model && !state.modelSettings?.keyUnavailable),
		// 企业策略只允许公司提供的模型服务时为假：没有模型时不引导员工去添加服务商。
		allowCustom: window.flower.policy?.models?.allowCustom !== false,
	});
	window.flowerViews.refresh("empty", { partner, title: title.hidden ? "" : title.textContent });
}
window.addEventListener("flower-theme", refreshHomeViews);
// 插件替换或撤下会话行内容时重画侧栏列表（消息头署名由消息视图自己订阅）。
window.flowerViews.watch("session-row", () => renderSessions());

async function reloadHistory(id) {
	if (!id || !state?.ready || state.draftIds?.includes(id)) return;
	const timeline = timelineFor(id);
	if (timeline.reading || (timeline.loaded && !timeline.stale)) return;
	const stamp = Symbol();
	timeline.reading = stamp;
	const beforeHistory = eventRevision;
	try {
		const rows = await ui.history(id);
		// 这次读取可能已经失效，或该会话已被逐出后以新条目重新打开。
		if (timelines.get(id) !== timeline || timeline.reading !== stamp) return;
		// 已持久化的顺序为准。读取期间收到的事件可继续补充同一条消息。
		const merged = new Map();
		for (const row of rows) {
			if (timeline.removed.has(row.requestId)) continue;
			const current = timeline.requests.get(row.requestId);
			const newer =
				current &&
				(current.eventRevision > beforeHistory || (activeStatuses.has(row.status) && activeStatuses.has(current.status)));
			merged.set(
				row.requestId,
				withThoughtTimes(
					newer
						? {
								...row,
								...current,
								input: row.input,
								file: row.file,
								attachments: row.attachments,
								artifacts: row.artifacts,
								compactedBefore: row.compactedBefore,
								compactedAfter: row.compactedAfter,
								compactedBy: row.compactedBy,
							}
						: row,
				),
			);
		}
		for (const [requestId, current] of timeline.requests) {
			if (!merged.has(requestId)) merged.set(requestId, current);
		}
		timeline.requests = merged;
		timeline.active = new Set();
		for (const record of merged.values()) {
			if (activeStatuses.has(record.status)) timeline.active.add(record.requestId);
		}
		timeline.loaded = true;
		timeline.stale = false;
		timeline.failed = false;
		if (id === session) renderRequests();
		if (rows.some((row) => row.subagentResults || row.steps?.some(({ toolName }) => toolName === "subagent")))
			scheduleSubagents(id);
	} catch {
		if (timelines.get(id) !== timeline || timeline.reading !== stamp) return;
		timeline.failed = true;
		if (id === session) {
			renderRequests();
			toast("暂时无法读取此会话历史。", { tone: "error" });
		}
	} finally {
		if (timeline.reading === stamp) timeline.reading = undefined;
	}
}

/** 紧凑显示 token 数，如 87.5K、1M。@param {number} value token 数 @returns {string} 紧凑文本 */
function compactTokens(value) {
	if (value < 1000) return String(value);
	const [size, unit] = value < 1_000_000 ? [1000, "K"] : [1_000_000, "M"];
	return `${Number((value / size).toFixed(1))}${unit}`;
}

// 插件把上下文用量挪到输入框左侧时（ui/kernel/slots.js 的输入框编排），详情卡改向右展开，免得被会话区左缘裁掉。
const contextMeter = by("context-meter");
const placeContextDetail = () => {
	const left = contextMeter.closest(".conversation")?.getBoundingClientRect().left ?? 0;
	const width = by("context-detail").offsetWidth;
	contextMeter.toggleAttribute("data-flip", contextMeter.getBoundingClientRect().right - width < left + 8);
};
contextMeter.addEventListener("pointerenter", placeContextDetail);
contextMeter.addEventListener("focusin", placeContextDetail);

/**
 * 详情卡右上角的一句状态与底部说明：按离自动压缩的触发线还有多远来说，关闭自动压缩时提醒手动压缩。
 * @param {number} ratio 已用占窗口的比例
 * @param {number | undefined} line 自动压缩触发线占窗口的比例，关闭自动压缩时没有
 * @returns {{state: string, tone: "good" | "warn" | "danger", hint: string}} 状态、语气与说明
 */
function contextAdvice(ratio, line) {
	if (line !== undefined && ratio >= line)
		return { state: "即将自动压缩", tone: "warn", hint: "下次发送时先把前面的对话归纳成摘要，再继续" };
	if (line !== undefined && ratio >= line - 0.1)
		return { state: "快到自动压缩了", tone: "warn", hint: "再聊几轮会自动压缩，想换话题可以现在压缩" };
	if (line !== undefined)
		return { state: ratio < 0.4 ? "很宽裕" : "还宽裕", tone: "good", hint: "现在不用压缩，快满时会自动处理" };
	if (ratio >= 0.9) return { state: "快满了", tone: "danger", hint: "自动压缩已关闭，请现在压缩一次再继续" };
	if (ratio >= 0.7) return { state: "用了大半", tone: "warn", hint: "自动压缩已关闭，可以先压缩一次" };
	return { state: ratio < 0.4 ? "很宽裕" : "还宽裕", tone: "good", hint: "自动压缩已关闭，快满时请手动压缩" };
}

let contextHint = "";
/** 详情卡底部的说明，压缩进行中改写成进度。@param {boolean} compacting 是否正在压缩 @returns {void} */
function showContextHint(compacting) {
	const text = compacting ? "正在把前面的对话归纳成摘要…" : contextHint;
	if (by("context-hint").textContent !== text) by("context-hint").textContent = text;
}

/** 刷新输入框里的上下文圆环与详情卡。@param {object} [usage] 占用估算，没有时只显示上限 @returns {void} */
function showContextUsage(usage) {
	const meter = by("context-meter");
	const configured = state?.modelSettings?.context;
	// 空白新会话只有系统提示与工具声明的占用，发出首个请求后再显示。
	meter.hidden = !session || !model || !configured || workbench.dataset.home === "true";
	if (meter.hidden) return;
	const number = (value) => value.toLocaleString("zh-CN");
	const limit = usage?.limit ?? configured.limit;
	const ratio = usage ? Math.min(1, usage.tokens / limit) : 0;
	const percent = ratio * 100;
	const shortPercent = !usage ? "" : percent > 0 && percent < 1 ? "<1%" : `${Math.round(percent)}%`;
	// 70% 起提醒，90% 时转红。自动压缩按模型设置中的阈值（缺省 80%）触发，不超过输入预算；颜色阈值不随设置变化。
	meter.dataset.level = ratio >= 0.9 ? "danger" : ratio >= 0.7 ? "warn" : "normal";
	by("context-ring-value").style.strokeDasharray = `${percent} 100`;
	by("context-bar-value").style.width = `${percent}%`;
	by("context-percent").textContent = shortPercent;
	by("context-amount").textContent = compactTokens(usage ? usage.tokens : limit);
	by("context-limit").textContent = usage
		? `/ ${compactTokens(limit)} tokens · ${percent > 0 && percent < 1 ? "不到 1%" : `约 ${Number(percent.toFixed(1))}%`}`
		: "tokens 可用";
	// 触发线用运行时算出的实际值：大输出模型的输入预算会比设置的比例更早触发。
	const line = usage?.compactAt === undefined ? undefined : usage.compactAt / limit;
	const advice = usage ? contextAdvice(ratio, line) : { state: "", tone: "good", hint: "发出下一条消息后更新占用" };
	by("context-state").textContent = advice.state;
	by("context-state").dataset.tone = advice.tone;
	contextHint = advice.hint;
	showContextHint(Boolean(state?.compacting));
	const mark = line === undefined ? 0 : Math.round(line * 100);
	by("context-detail").style.setProperty("--context-line", `${mark}%`);
	by("context-bar").toggleAttribute("data-line", mark > 0);
	by("context-line").textContent = `${mark}% 自动压缩`;
	by("context-line").hidden = !mark;
	// 窗口来源对使用者没有意义，只在未识别型号使用兜底窗口时提示上限可能不准。
	const fallback = configured.source === "fallback";
	by("context-source").textContent = fallback ? "没认出这个模型，上限按保守值估算。" : "";
	by("context-source").hidden = !fallback;
	// 本会话实际附加的口径：个人全局指令、工作区 FLOWER.md 与记忆（个人资料与偏好）。
	const applied = usage?.instructions;
	const memory = usage?.memory;
	const items = [
		applied?.personal && { id: "instructions", name: "全局指令", detail: "" },
		applied?.workspace && {
			id: "workspace",
			name: "FLOWER.md",
			detail: applied.workspace.truncated ? "只读取前 8000 字" : "工作区约定",
		},
		memory && {
			id: "memory",
			name: "记忆",
			detail: [memory.profile ? "个人资料" : "", memory.preferences ? `${memory.preferences} 条偏好` : ""]
				.filter(Boolean)
				.join("、"),
		},
	].filter(Boolean);
	by("context-instructions").replaceChildren(
		...items.map(({ name, detail }) => {
			const item = flowerUI.element("li");
			item.append(flowerUI.icon("check"), flowerUI.element("strong", "", name));
			if (detail) item.append(flowerUI.element("span", "", detail));
			return item;
		}),
	);
	by("context-instructions").hidden = !items.length;
	// 插件可替换详情卡的内容（views.js 的 context），底部的说明与压缩按钮始终由这里提供。
	window.flowerViews.refresh("context", {
		tokens: usage?.tokens ?? null,
		limit,
		percent,
		level: meter.dataset.level,
		state: advice.state,
		tone: advice.tone,
		hint: advice.hint,
		compactPercent: mark || null,
		fallback,
		items,
	});
	by("context-usage").setAttribute(
		"aria-label",
		usage
			? `上下文已用约 ${shortPercent}，${number(usage.tokens)} / ${number(limit)} tokens`
			: `上下文上限 ${number(limit)} tokens`,
	);
}

async function refreshContextUsage(reset = false) {
	const stamp = ++contextRevision;
	if (reset) showContextUsage();
	if (!session || state?.draft || !model || !state?.modelSettings?.context) return;
	try {
		const usage = await ui.contextUsage(session);
		if (stamp === contextRevision) showContextUsage(usage);
	} catch {
		if (stamp === contextRevision) showContextUsage();
	}
}

let contextTimer;
let contextBehind = false;
/** 运行中随每一步更新占用。工具一步接一步时最多每秒算一次：估算要过一遍整段对话。@returns {void} */
function refreshContextSoon() {
	// 正在算的那次可能没赶上这一步，算完再补一次。
	contextBehind = Boolean(contextTimer);
	contextTimer ??= setTimeout(async () => {
		contextBehind = false;
		await refreshContextUsage();
		contextTimer = undefined;
		if (contextBehind) refreshContextSoon();
	}, 1000);
}

function update(next) {
	const old = session;
	const previous = state;
	const wasReady = state?.ready;
	state = next;
	syncUpdate(next.desktopUpdate);
	model = next.model;
	// 选中群时会话区按没有选中会话处理，群聊面板盖在会话区上。
	session = next.group ? "" : next.selected;
	// 伙伴改名、换头像或删除后，历史轮次的署名与伙伴往来卡片随之重画。
	const partnersKey = JSON.stringify([
		(next.draft?.id === session ? next.draft : next.sessions.find(({ id }) => id === session))?.partner ?? null,
		next.partners?.map(({ id, name, avatar }) => [id, name, avatar]) ?? null,
	]);
	const partnersChanged = partnersKey !== renderedPartners;
	renderedPartners = partnersKey;
	const transientIds = next.draftIds ?? [];
	// 新会话转为正式会话：它的草稿不再在下次启动时并入首页。
	for (const id of previous?.draftIds ?? [])
		if (next.sessions.some((entry) => entry.id === id)) storedDrafts.adopt(draftKey(id));
	const accepted = previous?.draft?.id === session && !next.draft && next.sessions.some(({ id }) => id === session);
	window.flowerImages.setSession(session);
	const runtimeExited = previous && next.runtimeRevision !== previous.runtimeRevision;
	let relocated = false;
	if (runtimeExited) {
		// 工作进程退出时没有终态事件。保留的会话由恢复后的持久化记录核对状态。
		for (const timeline of timelines.values()) {
			if (!timeline.active.size && !timeline.reading) continue;
			timeline.active.clear();
			invalidateHistory(timeline);
		}
	}
	if (
		previous &&
		(next.sessions.length < previous.sessions.length || transientIds.length < (previous.draftIds?.length ?? 0))
	) {
		const live = new Set(["", ...transientIds, ...next.sessions.map((entry) => entry.id)]);
		for (let i = visits.length - 1; i >= 0; i--)
			if (!live.has(visits[i].session)) {
				visits.splice(i, 1);
				if (i <= visitIndex) visitIndex--;
			}
		for (const id of drafts.keys()) if (!live.has(id)) drafts.delete(id);
		// 删除的会话与丢弃的新会话：草稿一并清掉，不在下次启动时并入首页。
		for (const id of [...previous.sessions.map((entry) => entry.id), ...(previous.draftIds ?? [])])
			if (!live.has(id)) storedDrafts.clear(draftKey(id));
		for (const id of draftSkills.keys()) if (!live.has(id)) draftSkills.delete(id);
		for (const id of timelines.keys()) if (!live.has(id)) timelines.delete(id);
	}
	// 刚移到工作区的对话：历史里的路径、图片都要按新位置重新认，已经画出来的整条重画。
	for (const { id } of next.sessions.filter(({ moved }) => moved)) {
		const before = previous?.sessions.find((entry) => entry.id === id);
		if (!before || before.moved) continue;
		timelines.delete(id);
		for (const [key, { owner }] of replyPaths) if (owner === id) replyPaths.delete(key);
		releaseReplyImages(id);
		if (id !== session || old !== session) continue;
		thread.reset(id, id);
		relocated = true;
	}
	if (next.ready) rememberVisit();
	// 首次就绪时读一次 WSL 发行版，工作区菜单第一次打开就有 WSL 项。
	if (!wasReady && next.ready) void refreshWslDistros();
	for (const id of ["workspace", "composer-add", "new-session", "model-picker-open", "write-mode-open"])
		by(id).disabled = !next.ready;
	// 固定了模型的伙伴对话不能在输入框换模型，要去伙伴页改。
	if (next.partnerModel) by("model-picker-open").disabled = true;
	// 计划与目标开关按会话保存，没有选中会话或草稿时停用；目标进行中或已暂停时两个开关都停用。
	const lock = goalLock(next);
	for (const [id, pressed, title] of [
		["plan-mode", next.planMode, "计划模式：先只读调研并给出计划，批准后再动手"],
		["goal-mode", next.goal?.draft, "目标模式：给一个目标，Agent 一轮接一轮做到完成"],
	]) {
		by(id).disabled = !next.ready || !next.selected || Boolean(lock);
		by(id).setAttribute("aria-pressed", String(Boolean(pressed)));
		by(id).title = lock || title;
	}
	updateGoal(next.goal);
	updateWebMode(next);
	syncWriteControls(next);
	showQuestion(next.question);
	const modelName = next.partnerModel?.modelId ?? next.modelSettings?.modelId;
	by("model").textContent = modelName || "选择模型";
	const effort =
		!next.partnerModel && next.modelSettings?.available.length ? effortNames[next.modelSettings.effort] : "";
	const modelLabel = next.partnerModel
		? `这位伙伴固定用「${next.partnerModel.label}」，可在伙伴页修改`
		: modelName
			? `选择模型：${modelName}${effort ? `，推理强度：${effort}` : ""}`
			: "选择模型";
	// 关闭思考时按钮只显示模型名，档位文字只在开启思考时出现。
	const effortText = next.modelSettings?.effort === "off" ? "" : effort;
	by("model-picker-open").title = modelLabel;
	by("model-picker-open").setAttribute("aria-label", modelLabel);
	const icon = by("composer-model-icon");
	// 伙伴固定的模型可能在别的服务商，只有当前服务的模型用它的服务图标。
	const modelService = next.partnerModel ? undefined : next.modelSettings;
	icon.replaceChildren(modelIcon(modelName, modelService));
	icon.hidden = !modelName;
	by("composer-effort").textContent = effortText;
	by("composer-effort").hidden = !effortText;
	by("effort-model-name").textContent = modelName ?? "";
	by("effort-model-icon").replaceChildren(modelIcon(modelName, modelService));
	if (!effortSaving) syncEffort();
	syncPickerControls();
	by("gateway-notice").hidden = !next.gatewayError;
	by("gateway-notice").textContent = next.gatewayError ?? "";
	renderSessions();
	const selected = next.draft ?? next.sessions.find(({ id }) => id === session);
	workspacePanel.setSession(selected, next.ready);
	workspacePanel.setRoots(currentRoots(next));
	workspacePanel.setWorkspaceBusy(workspaceBusy(next, selected));
	workspacePanel.refreshTasks();
	automationSettings.sync(next);
	toolSettings.sync(next);
	renderDraftSkill();
	by("title").textContent = selected?.title ?? window.flowerBrand.name;
	by("title").title = selected ? `${selected.title} · ${selected.path}` : by("title").textContent;
	// 伙伴对话在标题前标出伙伴的头像和名字。
	const titlePartner = by("title-partner");
	if (titlePartner.dataset.key !== JSON.stringify(selected?.partner ?? null)) {
		titlePartner.dataset.key = JSON.stringify(selected?.partner ?? null);
		titlePartner.replaceChildren(
			...(selected?.partner
				? [window.flowerPartnerAvatar.node(selected.partner), document.createTextNode(selected.partner.name)]
				: []),
		);
	}
	titlePartner.hidden = !selected?.partner;
	partnerSettings.sync(next, selected);
	groupSettings.sync(next);
	groupPane.sync(next);
	// 群聊的标题栏：群名、工作区与成员头像，旁边是「群设置」。
	const titleGroup = by("title-group");
	const groupKey = JSON.stringify(next.group?.members.map(({ id, avatar }) => [id, avatar]) ?? null);
	if (titleGroup.dataset.key !== groupKey) {
		titleGroup.dataset.key = groupKey;
		by("title-group-members").replaceChildren(
			...(next.group ? [window.flowerPartnerAvatar.stack(next.group.members, "partner-stack-title")] : []),
		);
	}
	titleGroup.hidden = !next.group;
	// 伙伴对话的输入框提示写出伙伴名字；其余用外观设置里的提示语。
	const themePrompt = window.flowerTheme?.saved?.prompt;
	if (selected?.partner) by("prompt").placeholder = `给 ${selected.partner.name} 发消息…`;
	else if (themePrompt) by("prompt").placeholder = themePrompt;
	// 顶栏在标题前标出所属工作区，标题本身的文字保持只有会话名。
	const titleWorkspace = by("title-workspace");
	titleWorkspace.textContent = next.group?.workspace ?? selected?.workspace ?? "";
	titleWorkspace.title = next.group?.path ?? selected?.path ?? "";
	titleWorkspace.hidden = !titleWorkspace.textContent;
	if (next.group) {
		by("title").textContent = next.group.name;
		by("title").title = `${next.group.name} · ${next.group.path}`;
		by("title").hidden = false;
	}
	syncWorkspaceChip(next);
	showDraftFiles(selected?.attachments, session);
	showInterrupted(next.interrupted ?? []);
	showQueue();
	jobBar.update(next.jobs ?? []);
	sideChat.setState(next.draft ? "" : session, next.sideChats, next.runtimeRevision);
	by("composer-workspace").querySelector("span").textContent = movable()
		? "移到工作区…"
		: selected && !selected.direct
			? "切换工作区…"
			: "选择工作区…";
	by("composer-add-folder").querySelector("span").textContent = selected?.direct
		? "添加文件夹到这条对话…"
		: "添加目录到工作区…";
	if (old !== session) {
		const prompt = by("prompt");
		if (old === "" || transientIds.includes(old) || next.sessions.some((item) => item.id === old))
			drafts.set(old, prompt.value);
		storedDrafts.flush();
		if (old) recentSession = old;
		const created =
			session && wasReady && !previous.draftIds?.includes(session) && !previous.sessions.some(({ id }) => id === session);
		// 首页草稿只随刚选定的新工作区转移；未发送的草稿经工作区标签换工作区时同样带走文字。打开已有会话时读取该会话的草稿。
		if ((old === "" || carryPrompt) && created) {
			drafts.set(session, prompt.value);
			drafts.delete(old);
			keepDraft(session, prompt.value);
			storedDrafts.clear(draftKey(old));
		}
		carryPrompt = false;
		thread.reset(old, session);
		// 离开期间后台子代理可能已结束，回到会话时刷新卡片。
		if (subagentRows.has(session)) scheduleSubagents(session);
		releaseReplyImages(old);
		prompt.value = drafts.get(session) ?? (freshSession(session) ? homeDraft : storedDrafts.get(draftKey(session)));
		// 输入框换了主人：替换输入区的插件重新挂载，拿到这个会话的文字，旧编辑器迟到的写入不再落进来。
		window.flowerComposer.rebind();
		renderRequests();
		if (!moving && !management.current()) prompt.focus();
	}
	// 压缩开始或结束时重绘，回复里「上下文已满」旁的压缩按钮与详情卡的按钮同步可用性与说明；
	// 运行、子代理与排队状态变化时同样重绘，「重新回答」按钮随之启用或禁用。
	if (
		accepted ||
		(old === session &&
			(partnersChanged ||
				next.question?.id !== previous?.question?.id ||
				next.compacting !== previous?.compacting ||
				next.writeModeBusy !== previous?.writeModeBusy ||
				next.writeMode !== previous?.writeMode ||
				queueKey(next) !== queueKey(previous)))
	)
		renderRequests();
	syncSend();
	syncCompact();
	refreshHomeViews();
	if (
		accepted ||
		old !== session ||
		runtimeExited ||
		next.modelRevision !== previous?.modelRevision ||
		(!wasReady && next.ready)
	) {
		void refreshContextUsage(true);
	}
	// 目标自动续出的一轮由 Main 提交，界面没有原话；轮数变化时重读历史，续轮分隔随即出现。
	const goalRound = old === session && (next.goal?.goal?.rounds ?? 0) > (previous?.goal?.goal?.rounds ?? 0);
	if (accepted || old !== session || runtimeExited || (!wasReady && next.ready) || goalRound || relocated) {
		pruneTimelines();
		void reloadHistory(session);
	}
	if (old !== session) window.flowerPlugins.emit("session", session);
	window.flowerPlugins.sync(next);
}

/** 侧栏顶部的中断横幅：列出上次被中断的会话，可全部继续或忽略。@param {{id: string, title: string}[]} items 中断的会话 @returns {void} */
function showInterrupted(items) {
	const banner = by("interrupted-banner");
	banner.hidden = !items.length;
	by("interrupted-title").textContent = `${items.length} 个任务上次被中断`;
	const key = JSON.stringify(items);
	if (banner.dataset.key === key) return;
	banner.dataset.key = key;
	by("interrupted-list").replaceChildren(
		...items.map(({ id, title }) => {
			const item = flowerUI.element("li");
			const open = flowerUI.button(title, () => action(() => ui.selectSession(id))(), "quiet interrupted-session");
			open.title = title;
			item.append(open);
			return item;
		}),
	);
}
by("interrupted-resume").addEventListener(
	"click",
	action(async () => {
		const ids = state?.interrupted?.map(({ id }) => id) ?? [];
		if (!ids.length) return;
		await ui.resumeInterrupted(ids);
		toast(`已继续 ${ids.length} 个任务。`);
	}),
);
by("interrupted-dismiss").addEventListener(
	"click",
	action(() => ui.dismissInterrupted()),
);

function syncWriteControls(next) {
	const mode = modeOptions.find((button) => button.dataset.writeMode === next.writeMode);
	if (mode) {
		const label = mode.querySelector(".mode-label").textContent;
		const chip = by("write-mode-open");
		chip.querySelector("use").setAttribute("href", mode.querySelector(".mode-glyph use").getAttribute("href"));
		chip.dataset.mode = next.writeMode;
		by("write-mode-name").textContent = label;
		chip.title = `权限：${label}`;
		chip.setAttribute("aria-label", chip.title);
	}
	// 自动编辑的说明随「AI 自动审核」开关变化。
	by("write-mode-auto-note").textContent =
		next.autoReview?.enabled === false
			? "工作区内的文件改动自动允许，命令先问你"
			: "工作区内的文件改动自动允许，命令与打开网站先由 AI 审核，拿不准再问你";
	const waiting = next.approval ? (next.approvalCount ?? 1) : 0;
	by("write-mode-scope").textContent = next.selected
		? `任务运行中也能切换，从下一个操作起生效。${waiting ? `等你批准的 ${waiting} 个请求会按新权限重新判断。` : ""}`
		: "选择工作区后，此权限将用于新会话。";
	for (const button of modeOptions) button.setAttribute("aria-pressed", String(button === mode));

	const pending = next.approval;
	const more = pending ? Math.max(0, (next.approvalCount ?? 1) - 1) : 0;
	by("write-approval-queue").hidden = !more;
	by("write-approval-queue").textContent = more ? `还有 ${more} 项待批准` : "";
	// 群聊成员的审批按它自己的档说明，不用输入框上的档位。
	const pendingMode = pending?.member
		? modeOptions.find((button) => button.dataset.writeMode === pending.member.writeMode)
		: mode;
	if (pending) by("write-approval-mode").textContent = approvalModeText(pending, pendingMode);
	if (pending?.id === approval?.id) return;
	approval = pending;
	writePanel.hidden = !pending;
	if (pending) renderApproval(pending);
	flowerUI.feedback(by("write-approval-error"), "");
	by("write-approval-live").textContent = pending
		? `当前会话有待批准的操作：${(pending.serverLabel ? `调用${toolKind(pending)}` : approvalTitles[pending.category]) ?? ""}`
		: "";
}

/** 带 serverLabel 的 MCP 类审批是扩展或插件的工具，卡片按来源称呼。@param {object} pending 待批操作 @returns {string} 称呼 */
const toolKind = (pending) => (pending.serverLabel?.startsWith("插件") ? "插件工具" : "扩展工具");

const approvalTitles = {
	read: "读取工作区外的文件",
	write: "生成文件",
	command: "运行命令",
	mcp: "调用 MCP 工具",
	web: "读取网页",
	browser: "在网页上操作",
	computer: "操作电脑上的软件",
	app: "调整应用",
};
const operationTitles = { edit: "编辑文件", create: "新建文件", overwrite: "覆盖文件" };
const approvalGlyphs = {
	read: "#icon-eye",
	write: "#icon-pencil",
	command: "#icon-terminal",
	mcp: "#icon-tool",
	web: "#icon-globe",
	browser: "#icon-globe",
	computer: "#icon-tool",
	app: "#icon-settings",
};
const approvalNouns = {
	read: "读取工作区外的文件",
	write: "文件改动",
	command: "命令",
	mcp: "MCP 工具调用",
	web: "读取新网站",
	browser: "在网页上点击和输入",
	computer: "操作电脑上的软件",
};
const scopeButtons = { once: "允许一次", session: "本会话允许", always: "始终允许" };
// 网站类审批记住的是整个网站，按钮上写明，免得误以为只允许这一个网页。
const webScopeButtons = { once: "允许这一次", session: "本会话内允许这个网站", always: "始终允许这个网站" };
const browserScopeButtons = { once: "允许这一次", session: "本会话内允许操作这个网站", always: "始终允许操作这个网站" };
// 审批卡上选中的命令前缀词数，只对按前缀记住的简单命令有效。
let approvalPrefix;

/**
 * 操作电脑按画面位置点击时，审批卡上那一处的截图：画布里的按钮读不到名字，只能看图认。拖动标出起点与终点。
 * @param {{image: string, points: {x: number, y: number}[]}} picture 局部截图（JPEG 的 base64）与位置在图里的比例
 * @returns {HTMLElement} 截图与标记
 */
function spotPicture({ image, points }) {
	const node = flowerUI.element("figure", "approval-spot");
	const view = flowerUI.element("img");
	view.alt = points.length > 1 ? "要拖动的位置" : "要点击的位置";
	const url = URL.createObjectURL(
		new Blob([Uint8Array.from(atob(image), (letter) => letter.charCodeAt(0))], { type: "image/jpeg" }),
	);
	view.onload = view.onerror = () => URL.revokeObjectURL(url);
	view.src = url;
	const marks = points.map(({ x, y }, index) => {
		const mark = flowerUI.element("span", "approval-spot-mark", points.length > 1 ? ["起", "止"][index] : "");
		mark.style.left = `${x * 100}%`;
		mark.style.top = `${y * 100}%`;
		return mark;
	});
	node.append(view, ...marks);
	return node;
}

/**
 * 审批卡副标题：说明是哪个权限档要求确认。
 * @param {object} pending 待批操作
 * @param {HTMLElement} [mode] 当前档位的菜单项
 * @returns {string} 副标题
 */
function approvalModeText(pending, mode) {
	// 改 Git 内部文件在自动编辑下也要确认，写明原因，免得以为档位没生效。
	if (pending.git) return "改 Git 内部文件（.git 目录）需要你确认：Git 配置与钩子能让之后的 git 命令执行别的程序";
	// 发给别人、删除、付款、安装：不管哪一档都问，不是档位的缘故。
	if (pending.risk) return `${pending.risk}：不管哪种权限，每次都先问你`;
	const name = mode?.querySelector(".mode-label").textContent;
	const noun = (pending.serverLabel ? `${toolKind(pending)}调用` : approvalNouns[pending.category]) ?? "这次操作";
	return name ? `当前权限「${name}」下，${noun}需要你确认` : `${noun}需要你确认`;
}

/**
 * 写出所选范围会记住什么，与 Main 的 rememberedRule 一一对应。
 * @param {object} pending 待批操作
 * @param {string} scope once、session 或 always
 * @returns {string} 规则说明
 */
function approvalRuleText(pending, scope) {
	if (scope === "once") return "只允许这一次，下次同样询问。";
	// 群里的「本会话内」记在群上，全群伙伴共用。
	const session = pending.group ? "本群内" : "本会话内";
	const where = scope === "session" ? session : "此工作区内";
	const tail =
		scope === "session"
			? pending.group
				? "这个群的伙伴都适用，清空群聊记录后失效。"
				: "关闭会话后失效。"
			: "保存到「设置 → 权限规则」，可随时删除。";
	const subject = {
		prefix: `以「${pending.prefixes?.[(approvalPrefix ?? pending.prefix) - 1] ?? ""}」开头的命令`,
		command: "这条命令一字不差时",
		path: `${pending.category === "read" ? "读取" : "写入"}这个位置时`,
		// 「始终」已限定在此工作区，主语不再重复「工作区内」。
		workspace: scope === "session" ? "工作区内的文件改动" : "文件改动",
		tool: `调用「${pending.serverLabel ?? pending.server ?? ""} · ${pending.mcpTool ?? ""}」时`,
		host: `${pending.category === "browser" ? "在网站上点击和输入" : "读取网站"}「${pending.host ?? ""}」时`,
		app: `读取和操作「${pending.app ?? ""}」时`,
	}[pending.remember];
	return `${where}，${subject}自动允许；${tail}`;
}

/** 按所选范围刷新前缀芯片、规则说明与主按钮文字。@returns {void} */
function syncApprovalScope() {
	if (!approval) return;
	const scope = by("approval-scope").querySelector("input:checked")?.value ?? "once";
	const prefixes = by("approval-prefixes");
	prefixes.hidden = !(scope !== "once" && approval.remember === "prefix" && approval.prefixes?.length);
	for (const chip of prefixes.querySelectorAll("button"))
		chip.setAttribute("aria-pressed", String(Number(chip.dataset.prefix) === approvalPrefix));
	by("write-approval-rule-text").textContent = approvalRuleText(approval, scope);
	by("write-allow").textContent =
		approval.group && scope === "session"
			? "本群允许"
			: approval.category === "computer" && approval.forced
				? "允许这一步"
				: approval.category === "app"
					? "确认"
					: ({ web: webScopeButtons, browser: browserScopeButtons }[approval.category] ?? scopeButtons)[scope];
}

/**
 * 按类别填写审批卡：写入列出文件，命令显示全文与可记住的前缀，MCP 显示服务、工具和参数摘要。
 * @param {object} pending Main 下发的待批操作
 */
function renderApproval(pending) {
	// 子代理的操作按父会话权限审批，标明来源；取消改为停止该子代理。
	const role = pending.subagent && flowerSubagents.roleName(pending.subagent.role);
	// 扩展工具按 MCP 工具裁决（category 为 mcp），只有它带 serverLabel，标题与说明改称「扩展工具」。
	const action =
		(pending.script && "在网页里运行脚本") ??
		(pending.category === "app" ? pending.action : undefined) ??
		operationTitles[pending.operation] ??
		(pending.serverLabel ? `调用${toolKind(pending)}` : approvalTitles[pending.category]) ??
		"继续";
	// 群聊成员的审批写明是哪位伙伴。
	const who = pending.member ? `「${pending.member.name}」` : "";
	by("write-approval-title").textContent = role ? `允许${who}${role}子代理${action}？` : `允许${who}${action}？`;
	by("write-approval-glyph").setAttribute("href", approvalGlyphs[pending.category] ?? "#icon-shield");
	by("write-cancel-task").textContent = role ? "停止子代理" : "取消任务";
	// 工作区外的位置用警示底色标出，审批卡只在文件类请求上显示涉及位置，不从命令里猜路径。
	const place = (file) => {
		if (!pending.outside) return file;
		const chip = flowerUI.element("span", "approval-outside", pending.git ? "Git 内部文件" : "工作区外");
		const cell = flowerUI.element("span", "approval-place");
		cell.append(chip, flowerUI.element("span", "", file));
		return cell;
	};
	// 调整应用自己不落在哪个工作区；定时任务的工作区由明细写出。
	const rows = pending.category === "app" ? [] : [["工作区", pending.workspace ?? ""]];
	if (pending.category === "write" && pending.operation) {
		rows.push(["文件", place(pending.file ?? "")]);
		rows.push(["改动", `+${pending.added ?? 0} −${pending.removed ?? 0} 行`]);
		if (pending.preview) rows.push(["预览", flowerUI.element("pre", "approval-diff", pending.preview)]);
	} else if (pending.category === "write") {
		rows.push(["输入文件", pending.input || "当前对话"]);
		const files = flowerUI.element("ul");
		files.append(...(pending.files ?? []).map((file) => flowerUI.element("li", "", file)));
		rows.push(["将新建", files]);
	} else if (pending.category === "read") {
		rows.push(["位置", place(pending.file ?? "")]);
	} else if (pending.category === "command") {
		rows.push(["命令", flowerUI.element("pre", "approval-command", pending.command ?? "")]);
		if (pending.background) rows.push(["方式", "后台运行，之后可在右栏「后台任务」停止"]);
	} else if (pending.category === "mcp") {
		// 扩展工具的 server 是记住规则用的 ext:<扩展 id>，卡片显示扩展名称。
		rows.push(["工具", `${pending.serverLabel ?? pending.server ?? ""} · ${pending.mcpTool ?? ""}`]);
		if (pending.args) rows.push(["参数", flowerUI.element("code", "approval-command", pending.args)]);
	} else if (pending.category === "web" || pending.category === "browser") {
		rows.push(["网站", pending.host ?? ""]);
		if (pending.script) {
			const { code, files } = pending.script;
			if (files.length) {
				const list = flowerUI.element("ul");
				list.append(
					...files.map(({ name, size }) =>
						flowerUI.element("li", "", `${name}（${Math.max(1, Math.round(size / 1024))} KB）`),
					),
				);
				rows.push(["载入文件", list]);
			}
			if (code) rows.push(["脚本", flowerUI.element("pre", "approval-command", code)]);
		} else if (pending.category === "browser") rows.push(["操作", pending.action ?? ""]);
		const address = flowerUI.element("code", "approval-command", pending.url ?? "");
		address.title = pending.url ?? "";
		rows.push(["网址", address]);
	} else if (pending.category === "app") {
		// 任务原文、全局指令可能有很多行，照原样显示。
		for (const [label, value] of pending.card?.rows ?? [])
			rows.push([
				label,
				value.includes("\n") || value.length > 60 ? flowerUI.element("pre", "approval-command", value) : value,
			]);
	} else if (pending.category === "computer") {
		const { title, control, text, picture } = pending.card ?? {};
		rows.push(["软件", pending.app ?? ""]);
		if (title) rows.push(["窗口", title]);
		if (control) rows.push(["控件", control]);
		if (picture) rows.push(["位置", spotPicture(picture)]);
		if (text) rows.push(["内容", flowerUI.element("pre", "approval-command", text)]);
	}
	// 自动编辑下 AI 审核没有放行，或审核本身失败时，写明原因再交给你决定。
	if (pending.review)
		rows.push([
			"AI 审核",
			flowerUI.element(
				"span",
				"approval-review",
				pending.review.failed
					? `审核失败（${pending.review.failed}），需要你决定。`
					: `没有放行：${pending.review.reason || "没有给出理由"}`,
			),
		]);
	// 企业策略要求人工确认：写明理由；只能本次允许或拒绝，不给「本会话内」「始终」。
	// 操作电脑里发送、删除、付款这几类本身就要每次确认，写在副标题里，与企业的理由分开。
	if (pending.forced && pending.forced !== pending.risk)
		rows.push(["企业策略", flowerUI.element("span", "approval-review", pending.forced)]);
	// 记不成规则的操作（没有 remember）同样只给「仅这一次」。
	by("approval-scope").hidden = Boolean(pending.forced) || !pending.remember;
	by("write-details").replaceChildren(
		...rows.flatMap(([label, value]) => {
			const cell = flowerUI.element("dd");
			cell.append(value);
			return [flowerUI.element("dt", "", label), cell];
		}),
	);
	for (const input of by("approval-scope").querySelectorAll("input")) input.checked = input.value === "once";
	// 群里批准一次全群生效：「本会话内」改为「本群内」。
	const session = by("approval-scope").querySelector('input[value="session"]').closest("label");
	session.querySelector("b").textContent = pending.group ? "本群内" : "本会话内";
	session.querySelector("small").textContent = pending.group ? "这个群的伙伴都不再询问" : "关闭会话前不再询问";
	approvalPrefix = pending.prefix;
	const label = by("approval-prefixes-label");
	by("approval-prefixes").replaceChildren(
		label,
		...(pending.prefixes ?? []).map((text, index) => {
			const chip = flowerUI.button(
				text,
				() => {
					approvalPrefix = index + 1;
					syncApprovalScope();
				},
				"approval-prefix",
			);
			chip.dataset.prefix = String(index + 1);
			return chip;
		}),
	);
	// 权限只是审批关口：命令获批后能做什么不受 Flower 限制，命令造成的改动也不能从变更卡撤销；
	// 网址本身就会发给对方网站，网页里的指令也可能诱导模型把资料拼进网址；读网页与 Agent 打开网页都带着右栏浏览器的登录。
	const limits = {
		command: `命令获批后能做什么不受 ${window.flowerBrand.name} 限制，它造成的文件改动不能撤销。`,
		web: "会带上右栏浏览器里的登录状态，网址也会发给这个网站。只允许你信任的网站，留意网址里是否带有你的资料。",
	};
	const note = pending.script
		? "脚本以你在这个网站的登录身份运行，能看到和提交你在这个网站上能做的任何事。看不懂或没让它这么做时请拒绝。"
		: limits[pending.category];
	const limit = by("write-approval-limit");
	limit.hidden = !note;
	limit.textContent = note ?? "";
	syncApprovalScope();
}

by("approval-scope").addEventListener("change", syncApprovalScope);

/**
 * 切换本会话权限。运行中也可切换；Main 随后按新档位重新裁决等待中的审批。
 * @param {string} mode 新档位
 * @returns {Promise<void>} 切换完成
 */
async function chooseWriteMode(mode) {
	const busy = state?.writeModeBusy;
	await ui.setWriteMode(session, mode);
	by("write-mode-confirm").hidden = true;
	modePicker.hidePopover();
	by("write-mode-open").focus();
	const label = modeOptions
		.find((button) => button.dataset.writeMode === mode)
		?.querySelector(".mode-label").textContent;
	if (busy && label) toast(`已切换到「${label}」，从下一个操作起生效。`);
}

for (const button of modeOptions)
	button.addEventListener(
		"click",
		action(async () => {
			// 完全访问会放行所有操作，先在菜单内确认一次。
			if (button.dataset.writeMode === "full" && state?.writeMode !== "full") {
				by("write-mode-confirm").hidden = false;
				by("write-mode-confirm-full").focus();
				return;
			}
			await chooseWriteMode(button.dataset.writeMode);
		}),
	);
by("write-mode-confirm-full").addEventListener(
	"click",
	action(() => chooseWriteMode("full")),
);
by("write-mode-confirm-cancel").addEventListener("click", () => {
	by("write-mode-confirm").hidden = true;
	modeOptions.find((button) => button.dataset.writeMode === "full")?.focus();
});
modePicker.addEventListener("toggle", (event) => {
	if (event.newState === "closed") by("write-mode-confirm").hidden = true;
});

async function respondToApproval(action) {
	const pending = approval;
	if (!pending) return;
	try {
		await action(pending);
	} catch {
		if (approval?.id === pending.id)
			flowerUI.feedback(by("write-approval-error"), "处理未完成，请重试或拒绝本次操作。", "error");
	}
}

const denyWrite = () => void respondToApproval(({ id }) => ui.decideApproval(id, "deny"));
by("write-deny").addEventListener("click", denyWrite);
by("write-allow").addEventListener(
	"click",
	() =>
		void respondToApproval(({ id, remember }) => {
			const choice = by("approval-scope").querySelector("input:checked")?.value ?? "once";
			const prefix = remember === "prefix" && choice !== "once" ? approvalPrefix : undefined;
			return ui.decideApproval(id, choice, prefix);
		}),
);
by("write-cancel-task").addEventListener(
	"click",
	() =>
		void respondToApproval(({ session, requestId, runId, subagent }) =>
			subagent
				? ui.controlSubagent(session, { action: "stop", childId: subagent.childId })
				: ui.cancel(session, requestId, runId),
		),
);
/**
 * 当前会话里可以停止的运行：与回复上的「取消任务」同一条件（排队或运行中、不在等用户回答）；上下文压缩不算。
 * @returns {object | undefined} 请求记录
 */
function cancellableRun() {
	const question = state?.question?.requestId;
	return [...(timelines.get(session)?.requests.values() ?? [])].findLast(
		({ requestId, status }) => (status === "queued" || status === "running") && requestId !== question,
	);
}
/**
 * 现在发送会不会直接插进正在进行的回复：与 Main 的判断一致，选了技能、点名子代理、计划与设为目标的消息要单独成一轮。
 * @returns {boolean} 会时为 true
 */
function steersNow() {
	return Boolean(
		state?.queue?.steerable &&
			!draftSkills.get(session) &&
			!draftAgents.get(session) &&
			!state.planMode &&
			!state.goal?.draft,
	);
}
function syncSend() {
	// 输入框的每条改动都会走到这里：插件正在插入的文字若已不是它写成的样子，马上让它停手。
	promptInsert.check();
	const send = by("send");
	const text = by("prompt").value;
	const selected = state?.sessions.find(({ id }) => id === session);
	const files = draftFiles().length;
	const steer = steersNow();
	const mode = agentUI.sendState({
		text,
		files,
		running: Boolean(session && cancellableRun()),
		busy: Boolean(selected?.busy || state?.queue?.items.length),
		steer,
	});
	// 有字、又能直接插话时写明两种发法；浮在输入框下方的留白里，出现与消失都不挪动输入框。
	by("steer-hint").toggleAttribute("hidden", !steer || mode !== "send");
	const label =
		mode === "stop"
			? "停止任务"
			: !session
				? "提交任务（先选择工作区）"
				: model
					? mode === "queue"
						? "加入队列（当前任务结束后发送）"
						: steer && mode === "send"
							? `直接插话（${mac ? "⌘" : "Ctrl"} + 回车排到下一轮）`
							: "提交任务"
					: state?.modelSettings && !state.modelSettings.keyUnavailable
						? "提交任务（先选择模型）"
						: "提交任务（先配置模型）";
	agentUI.paintSend(send, mode, label);
	send.disabled =
		mode !== "stop" && (!state?.ready || firstSending.has(session) || effortSaving || (!text.trim() && !files));
}

/**
 * 按运行事件更新请求记录的状态、正文、插话与工具步骤。主会话与侧边追问共用。
 * @param {object} record 请求记录
 * @param {object} event 运行时事件
 * @returns {void}
 */
function applyEvent(record, event) {
	record.eventRevision = ++eventRevision;
	if (event.runId) record.runId = event.runId;
	switch (event.type) {
		case "queued":
			record.status = "queued";
			record.position = event.position;
			break;
		case "started":
			record.status = "running";
			record.startedAt = event.at;
			break;
		case "cancelling":
			record.status = "cancelling";
			delete record.retry;
			break;
		case "text_delta":
			record.text += event.delta;
			// 运行状态据此区分「正在回复」与「等模型回复」。
			record.textAt = Date.now();
			delete record.retry;
			settleThought(record);
			break;
		case "steered":
			// 还没收起的思考是插话之前的。
			settleThought(record);
			// 送达位置以此刻已收到的正文长度为准，终态后由历史记录校正。
			record.steers = [
				...(record.steers ?? []),
				{
					steerId: event.steerId,
					input: event.input ?? "",
					attachments: event.attachments ?? [],
					at: event.at,
					textOffset: record.text.length,
				},
			];
			break;
		case "tool_started":
			delete record.retry;
			settleThought(record);
			record.steps.push({
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				target: event.target,
				label: event.label,
				// 与插话一样以此刻已收到的正文为准，终态后由历史记录校正。
				textOffset: record.text.length,
				startedAt: event.at,
			});
			break;
		case "tool_result": {
			const step = record.steps.find(({ toolCallId, endedAt }) => toolCallId === event.toolCallId && !endedAt);
			if (step) Object.assign(step, { endedAt: event.at, isError: event.isError, output: undefined });
			// 命令结果第一行是「退出码 … · 用时 …」，与历史中的 note 一致。
			if (step && event.toolName === "run_command" && typeof event.text?.[0] === "string")
				step.note = event.text[0].split("\n", 1)[0].slice(0, 80);
			break;
		}
		case "terminal":
			record.status = event.status;
			record.failure = event.failure?.message;
			record.contextFull = Boolean(event.contextFull);
			record.endedAt = event.at;
			delete record.retry;
			break;
	}
}

/**
 * 一段推理结束（开始写正文或调用工具）：底部的「思考中」收起，这段原文留在步骤时间线里。
 * 终态后由历史中的完整原文替换。
 * @param {object} record 运行中的请求记录
 * @returns {void}
 */
function settleThought(record) {
	const text = record.thinking?.trim();
	if (text) {
		const ms = record.thinkingSince ? Date.now() - record.thinkingSince : undefined;
		const steers = record.steers?.length;
		record.thoughts = [
			...(record.thoughts ?? []),
			{ after: record.steps.length, text, ...(steers && { steers }), ...(ms && { ms }) },
		];
		thoughtTimes.delete(record.requestId);
		thoughtTimes.set(
			record.requestId,
			record.thoughts.map(({ after, ms: spent }) => ({ after, ms: spent })),
		);
		if (thoughtTimes.size > 500) thoughtTimes.delete(thoughtTimes.keys().next().value);
	}
	record.reasoning = "";
	record.thinking = "";
	delete record.thinkingSince;
}

/**
 * 历史里的思考没有时长：按段序号把本次运行记下的时长并回去，段的位置对不上时不并。
 * @param {object} record 历史中的请求记录
 * @returns {object} 带时长的记录
 */
function withThoughtTimes(record) {
	const times = thoughtTimes.get(record.requestId);
	if (!times || !record.thoughts?.length) return record;
	return {
		...record,
		thoughts: record.thoughts.map((item, index) =>
			!item.ms && times[index]?.ms && times[index].after === item.after ? { ...item, ms: times[index].ms } : item,
		),
	};
}

/**
 * 读取会话的子代理摘要后重绘卡片。读取中再有变化时，结束后再读一次。
 * @param {string} id 父会话 ID
 * @returns {void}
 */
function scheduleSubagents(id) {
	if (!id) return;
	const load = subagentLoads.get(id) ?? {};
	subagentLoads.set(id, load);
	if (load.timer || load.running) {
		load.dirty = true;
		return;
	}
	load.timer = setTimeout(async () => {
		load.timer = undefined;
		load.running = true;
		load.dirty = false;
		try {
			subagentRows.set(id, await ui.subagents(id));
			if (id === session) renderRequests();
		} catch {
			// 保留上次的摘要，下次事件或打开会话时再读。
		} finally {
			load.running = false;
			if (load.dirty) scheduleSubagents(id);
			else subagentLoads.delete(id);
		}
	}, 150);
}

/**
 * 子会话事件只更新父会话的子代理卡片与右栏记录，不进入会话时间线。
 * @param {object} event 带 parent 的运行事件
 * @returns {void}
 */
function receiveSubagent(event) {
	const { sessionId: child, type } = event;
	const parent = event.parent.sessionId;
	// 记下本轮开始时刻，卡片据此计时；续跑的子代理从新一轮开始算。
	if (type === "started") subagentSteps.set(child, { startedAt: event.at });
	if (type === "tool_started")
		subagentSteps.set(child, {
			startedAt: subagentSteps.get(child)?.startedAt,
			toolName: event.toolName,
			target: event.target,
			label: event.label,
		});
	if (type === "tool_result") {
		const step = subagentSteps.get(child);
		if (step?.toolName) step.endedAt = event.at;
	}
	if (type === "terminal") subagentSteps.delete(child);
	// 开始写结果后收起上一句推理；只在确有推理时重绘，避免流式文字逐片重绘卡片。
	const settled = type === "text_delta" && subagentSteps.get(child)?.reasoning;
	if (settled) subagentSteps.get(child).reasoning = "";
	workspacePanel.receiveSubagent(event, applyEvent);
	if (parent !== session) return;
	// 中途汇报记在父会话的子代理记录里，汇报完成时重新读取列表，卡片才显示新汇报。
	if (type === "tool_result" && event.toolName === "report_to_parent") scheduleSubagents(parent);
	if (type === "tool_started" || type === "tool_result" || settled) renderRequests();
	else if (type !== "text_delta") scheduleSubagents(parent);
}

function receive(event) {
	if (!event?.sessionId || sideChat.receive(event) || groupPane.receive(event)) return;
	if (event.parent) return receiveSubagent(event);
	// 往来记录的事件只更新右栏「伙伴往来」；发起方的往来卡片随发起这一轮自己的工具步骤更新。
	if (event.delegate) return workspacePanel.receiveDelegate(event, applyEvent);
	const { sessionId, requestId, type } = event;
	if (type === "terminal" && !timelines.has(sessionId)) return;
	const timeline = timelineFor(sessionId);
	const { requests } = timeline;
	// 不是这个页面提交的一轮（排队的发出去了、扩展派的活）：事件里没有原话，读一次历史补上。
	const unseen = type === "queued" && !requests.has(requestId) && !timeline.submitting && !timeline.reading;
	if (type !== "terminal") timeline.active.add(requestId);
	const record = requests.get(event.requestId) ?? {
		input: "",
		requestId: event.requestId,
		text: "",
		status: "queued",
		steps: [],
	};
	requests.set(event.requestId, record);
	applyEvent(record, event);
	if (type === "tool_result") {
		forgetMissingPaths(sessionId);
		if (sessionId === session) refreshContextSoon();
	}
	if (type === "terminal") {
		forgetMissingPaths(sessionId);
		timeline.active.delete(requestId);
		// 后台终态已经落盘。下次打开时读取，避免在后台为整段历史再分配内存。
		invalidateHistory(timeline);
		pruneTimelines();
		if (sessionId === session) void reloadHistory(sessionId);
		if (sessionId === session) void refreshContextUsage();
	}
	if (unseen) historyChanged(sessionId);
	if (sessionId === session) {
		// 同一绘制帧内的分片共用一次排版，完整原文仍逐片追加。
		if (type === "text_delta") renderSoon(requestId);
		else renderRequests();
	}
}

/**
 * 流式更新合并到下一帧，只交给动过的轮次：长会话里每个分片都更新全部轮次会随轮数变慢。
 * 其余变化（状态推送、工具、终态等）走全量重绘，并取消待合并的这一帧。
 * @param {string} requestId 动过的请求
 * @returns {void}
 */
function renderSoon(requestId) {
	streamTouched.add(requestId);
	if (!streamFrame) streamFrame = requestAnimationFrame(() => renderRequests(false, streamTouched));
}

/** 记录运行中请求的最新一句推理。只放在内存时间线，不随历史保存或复制。@param {{sessionId: string, requestId: string, text: string, parent?: object}} message 推理预览 @returns {void} */
/**
 * 运行中命令的最后几行输出，显示在该命令步骤下方；结果返回后清除。
 * @param {{sessionId: string, toolCallId: string, tail: string}} message 实时输出
 * @returns {void}
 */
/**
 * 收到 AI 审核放行的通知：记进 agentUI 的审核表，当前会话的工具步骤随即标「AI 已审核」；群聊面板在下一次渲染时按编号查表。
 * @param {{sessionId: string, toolCallId: string, reason: string}} message 审核通知
 * @returns {void}
 */
function receiveToolReview(message) {
	agentUI.markReviewed(message.toolCallId, message.reason);
	if (message.sessionId === session) renderRequests();
}

function receiveToolOutput(message) {
	for (const record of timelines.get(message.sessionId)?.requests.values() ?? []) {
		const step = record.steps?.find(({ toolCallId, endedAt }) => toolCallId === message.toolCallId && !endedAt);
		if (!step) continue;
		step.output = message.tail;
		if (message.sessionId === session) renderSoon(record.requestId);
		return;
	}
}

function receiveReasoning(message) {
	if (message.parent) return receiveSubagentReasoning(message);
	if (message.delegate)
		return workspacePanel.receiveDelegate({ ...message, type: "reasoning" }, (record) => {
			if (record.status !== "running") return;
			record.reasoning = message.text;
			record.thinking = message.detail;
		});
	const { sessionId, requestId, text, detail } = message;
	const record = timelines.get(sessionId)?.requests.get(requestId);
	if (!record || record.status !== "running") return;
	// 这一段思考从收到第一句推理时算起，到开始写正文或调用工具为止。
	record.thinkingSince ??= Date.now();
	record.reasoning = text;
	record.thinking = detail;
	delete record.retry;
	if (sessionId === session) renderSoon(requestId);
}

/**
 * 自动重试的等待状态：写入运行中的请求记录，回复状态处每秒刷新倒计时；正文、推理、工具、取消或终态到达时清除。
 * 子代理的重试只写运行日志，这里不显示。
 * @param {{sessionId: string, requestId: string, attempt: number, delayMs: number, reason: string, parent?: object}} message 重试通知
 * @returns {void}
 */
function receiveRetry(message) {
	if (message.parent) return;
	const record = timelines.get(message.sessionId)?.requests.get(message.requestId);
	if (!record || record.status !== "running") return;
	record.retry = { attempt: message.attempt, reason: message.reason, until: Date.now() + message.delayMs };
	if (message.sessionId === session) renderRequests();
	retryTicker ??= setInterval(() => {
		const waiting = (id) =>
			[...(timelines.get(id)?.requests.values() ?? [])].some((item) => item.status === "running" && item.retry);
		if (![...timelines.keys()].some(waiting)) {
			clearInterval(retryTicker);
			retryTicker = undefined;
		} else if (waiting(session)) renderRequests();
	}, 1000);
}

/**
 * 一次模型调用结束后的本轮累计用量：写入请求记录并重绘当前会话的标题行。
 * @param {{sessionId: string, requestId: string, usage: object}} message Main 推送的用量
 * @returns {void}
 */
function receiveUsage(message) {
	if (sideChat.usage(message)) return;
	const record = timelines.get(message.sessionId)?.requests.get(message.requestId);
	if (!record) return;
	record.usage = message.usage;
	if (message.sessionId === session) renderRequests();
}

/**
 * 子代理的最新一句推理：工具之间模型在思考时显示在卡片进度与右栏记录里，避免看起来停住。
 * @param {{sessionId: string, requestId: string, text: string, parent: {sessionId: string}}} message 推理预览
 * @returns {void}
 */
function receiveSubagentReasoning(message) {
	// 推理只在子代理运行中送达；打开应用时已在运行的子代理没有收到开始事件，这里补上条目。
	subagentSteps.set(message.sessionId, { ...subagentSteps.get(message.sessionId), reasoning: message.text });
	workspacePanel.receiveSubagent({ ...message, type: "reasoning" }, (record) => {
		if (record.status !== "running") return;
		record.reasoning = message.text;
		record.thinking = message.detail;
	});
	if (message.parent.sessionId === session) renderRequests();
}

/**
 * 模型图标：托管服务给了服务图标（插件协议地址）时用它，同时用于该服务的模型；否则按模型 ID 取内置图标。
 * @param {string} [id] 模型 ID @param {object} [service] 模型所属服务的摘要 @returns {HTMLImageElement} 图标
 */
function modelIcon(id = "", service) {
	const icon = flowerUI.element("img", "model-mark");
	if (service?.icon) icon.src = service.icon;
	else {
		const { family, file } = window.flowerModelIcons.match(id);
		icon.dataset.family = family;
		icon.src = `./ui/models/${file}`;
	}
	icon.alt = "";
	icon.draggable = false;
	return icon;
}

function effortOptions() {
	return state?.modelSettings?.available ?? [];
}

/** 「恢复默认档位」回到的滑杆位置：托管模型是扩展声明的默认档，其余为最左档。@returns {string} 滑杆值 */
function defaultEffortValue() {
	return String(Math.max(0, effortOptions().indexOf(state?.modelSettings?.defaultEffort)));
}

function paintEffort(hop = false) {
	const range = by("effort-range");
	const options = effortOptions();
	const value = effortNames[options[Number(range.value)]] ?? "";
	const position = Number(range.value) / Math.max(1, Number(range.max));
	range.setAttribute("aria-valuetext", value);
	by("effort-track").style.setProperty("--effort", String(position));
	by("effort-track").toggleAttribute("data-petals", position > 0 && options[Number(range.value)] !== "off");
	if (hop && position !== lastEffortPosition && !reduceEffortMotion.matches) {
		const avatar = by("effort-avatar");
		const direction = Math.sign(position - lastEffortPosition);
		for (const animation of avatar.getAnimations()) animation.cancel();
		avatar.animate(
			[
				{ transform: "translateY(0) rotate(0deg)", offset: 0 },
				{ transform: `translateY(-8px) rotate(${direction * 10}deg)`, offset: 0.38 },
				{ transform: `translateY(1px) rotate(${direction * -3}deg)`, offset: 0.75 },
				{ transform: "translateY(0) rotate(0deg)", offset: 1 },
			],
			{ duration: 240, easing: "ease-out" },
		);
	}
	lastEffortPosition = position;
	by("effort-label").textContent = value;
	by("effort-reset").disabled = range.disabled || range.value === defaultEffortValue();
}

function syncEffort() {
	const range = by("effort-range");
	const options = effortOptions();
	const max = String(Math.max(0, options.length - 1));
	if (range.max !== max) {
		range.max = max;
		by("effort-stops").replaceChildren(...options.map(() => flowerUI.element("span")));
	}
	range.value = String(Math.max(0, options.indexOf(state?.modelSettings?.effort)));
	paintEffort();
}

function showPickerPage(showEffort, focus = false) {
	const available = effortOptions().length > 1;
	const effort = available && showEffort;
	picker.dataset.page = effort ? "effort" : "models";
	by("effort-panel").hidden = !effort;
	by("model-list-panel").hidden = effort;
	by("model-back-effort").hidden = !available;
	const title = by("model-picker-title");
	title.textContent = effort ? "推理强度" : "选择模型";
	title.classList.toggle("sr-only", effort);
	if (focus) by(effort ? "effort-range" : available ? "model-back-effort" : "settings").focus();
}

async function saveEffort(effort) {
	if (!effort || state?.modelBusy || choosingModel) return;
	nextEffort = effort;
	if (effortSaving) return;
	effortSaving = true;
	syncSend();
	syncPickerControls();
	try {
		let revision = state.modelRevision;
		while (nextEffort) {
			const selected = nextEffort;
			nextEffort = undefined;
			revision = await ui.setModelEffort(selected, revision);
		}
	} catch (error) {
		nextEffort = undefined;
		flowerUI.feedback(by("model-choice-feedback"), modelError(error, "无法保存推理强度。"), "error");
	} finally {
		effortSaving = false;
		syncSend();
		syncPickerControls();
		syncEffort();
	}
}

by("effort-range").addEventListener("input", () => paintEffort(true));
by("effort-range").addEventListener("change", (event) => void saveEffort(effortOptions()[Number(event.target.value)]));
by("effort-reset").addEventListener("click", () => {
	by("effort-range").value = defaultEffortValue();
	paintEffort(true);
	void saveEffort(effortOptions()[Number(by("effort-range").value)]);
	by("effort-range").focus();
});
by("effort-models").addEventListener("click", () => showPickerPage(false, true));
by("model-back-effort").addEventListener("click", () => showPickerPage(true, true));

function syncPickerControls() {
	const busy = Boolean(state?.modelBusy || choosingModel || effortSaving);
	const disabled = busy || state?.modelSettings?.keyUnavailable;
	by("model-busy").hidden = !state?.modelBusy;
	for (const item of by("model-options").querySelectorAll("button")) {
		item.disabled = disabled || item.getAttribute("aria-current") === "true";
	}
	by("model-manual").disabled = disabled;
	by("model-manual-save").disabled = disabled;
	by("settings").disabled = busy;
	by("picker-service").disabled = busy;
	if (busy) pickerService.close();
	by("effort-range").disabled = Boolean(state?.modelBusy || choosingModel || state?.modelSettings?.keyUnavailable);
	by("effort-reset").disabled = by("effort-range").disabled || by("effort-range").value === defaultEffortValue();
	for (const id of ["save-settings", "settings-add-service"]) by(id).disabled = busy || settingsSaving;
	// 只剩一个时停用的删除项由菜单在打开时决定，这里只按运行状态停用行内按钮。
	for (const button of by("model-providers").querySelectorAll("button")) button.disabled = busy || settingsSaving;
	for (const control of by("model-editor").querySelectorAll(
		'[name="model-policy"], .model-level, #context-window, #max-tokens, #price-currency, #price-input, #price-output, #price-cache',
	)) {
		control.disabled = busy || settingsSaving;
	}
}

function showModelChoices(ids, current) {
	const rows = [...new Set(current ? [current, ...ids] : ids)].map((id) => {
		const row = flowerUI.element("li");
		const button = flowerUI.button(id, () => void chooseModel(id), "model-option");
		button.prepend(modelIcon(id, state?.modelSettings));
		button.title = id;
		button.setAttribute("aria-label", id);
		if (id === current) button.setAttribute("aria-current", "true");
		row.append(button);
		return row;
	});
	by("model-options").replaceChildren(...rows);
	syncPickerControls();
}

function serviceOptions(control, id) {
	// 还没拿到 Key 的托管服务（未登录）不能设为当前，不列出。
	const options = (state?.modelServices ?? [])
		.filter((service) => !service.managed || service.hasKey || service.id === id)
		.map(({ id, name, baseUrl }) => ({
			value: id,
			label: name,
			title: baseUrl,
		}));
	control.render(options, id ?? "");
	by("picker-service-select").hidden = options.length < 2;
}

async function discoverModels() {
	const request = ++pickerRequest;
	pickerRevision = state?.modelRevision;
	const configured = state?.modelSettings;
	const status = by("model-discovery");
	// 托管服务只能选扩展列出的模型，不提供手动输入。
	by("model-manual-form").hidden = !configured || Boolean(configured.managed);
	by("model-manual").value = "";
	flowerUI.feedback(by("model-choice-feedback"), "");
	const saved = configured?.models.map(({ id }) => id) ?? [];
	serviceOptions(pickerService, configured?.id);
	showModelChoices(saved, configured?.modelId);
	flowerUI.feedback(status, configured ? "正在读取服务模型…" : "请先配置模型服务。");
	if (!configured) return;
	try {
		const ids = await ui.listModels(configured.id, pickerRevision);
		if (request !== pickerRequest || !picker.matches(":popover-open")) return;
		showModelChoices([...saved, ...ids], configured.modelId);
		flowerUI.feedback(status, ids.length ? "" : "服务没有返回模型，可手动输入。");
	} catch (error) {
		if (request !== pickerRequest || !picker.matches(":popover-open")) return;
		const message = error?.message?.replace(/^Error invoking remote method '[^']+': Error: /, "") ?? "暂时无法读取模型。";
		flowerUI.feedback(status, message, "error");
	}
}

async function chooseModel(id) {
	if (choosingModel || effortSaving || state?.modelBusy) return;
	choosingModel = true;
	syncPickerControls();
	try {
		await ui.chooseModel(id, pickerRevision);
		picker.hidePopover();
		by("prompt").focus({ preventScroll: true });
	} catch (error) {
		const message = error?.message?.replace(/^Error invoking remote method '[^']+': Error: /, "") ?? "模型切换未完成。";
		flowerUI.feedback(by("model-choice-feedback"), message, "error");
	} finally {
		choosingModel = false;
		syncPickerControls();
	}
}

picker.addEventListener("beforetoggle", (event) => {
	if (event.newState === "open") showPickerPage(true);
});
picker.addEventListener("toggle", (event) => {
	if (event.newState === "open") void discoverModels();
	else pickerRequest++;
});
const pickerService = window.flowerSelect(by("picker-service-select"), "picker-service", "模型服务", async (id) => {
	if (choosingModel || effortSaving || state?.modelBusy) return;
	choosingModel = true;
	syncPickerControls();
	try {
		await ui.chooseModelService(id, pickerRevision);
		showPickerPage(false);
		void discoverModels();
	} catch (error) {
		serviceOptions(pickerService, state?.modelSettings?.id);
		flowerUI.feedback(by("model-choice-feedback"), modelError(error, "无法切换模型服务。"), "error");
	} finally {
		choosingModel = false;
		syncPickerControls();
	}
});
by("model-manual-form").addEventListener("submit", (event) => {
	event.preventDefault();
	void chooseModel(by("model-manual").value);
});

function modelError(error, fallback) {
	return error?.message?.replace(/^Error invoking remote method '[^']+': Error: /, "") ?? fallback;
}

const modelPolicies = [...by("model-capability").querySelectorAll("input")];
const modelLevels = new Map();
for (const [level, description] of Object.entries(effortNames)) {
	const chip = flowerUI.button(
		description,
		() => {
			chip.setAttribute("aria-pressed", String(chip.getAttribute("aria-pressed") !== "true"));
		},
		"model-level",
	);
	chip.prepend(flowerUI.icon("check"));
	chip.setAttribute("aria-pressed", "false");
	modelLevels.set(level, chip);
	by("model-levels").append(chip);
}

function editingSavedAddress() {
	return editingService?.baseUrl === by("base-url").value.trim().replace(/\/+$/, "");
}

function selectedModelPolicy() {
	return modelPolicies.find(({ checked }) => checked).value;
}

function setManualLevels(levels) {
	for (const [level, chip] of modelLevels) chip.setAttribute("aria-pressed", String(levels.includes(level)));
}

function renderModelPolicy() {
	const policy = selectedModelPolicy();
	by("model-recommendation").hidden = policy !== "auto";
	by("model-levels").hidden = policy !== "standard";
	by("model-default-effort").hidden = policy !== "none";
}

async function showRecommendation() {
	const request = ++capabilityRequest;
	const id = by("model-id").value.trim();
	const source = by("model-recommendation-source");
	const levels = by("model-recommendation-levels");
	source.textContent = "";
	source.hidden = true;
	levels.textContent = "";
	if (!id) {
		levels.textContent = "输入或选取模型后识别。";
		return;
	}
	const sources = { builtin: "pi 本地目录", service: "服务模型列表" };
	try {
		const preset = await ui.modelEffortPreset(
			editingSavedAddress() ? editingService.id : "",
			id,
			by("service-api").value,
		);
		if (request !== capabilityRequest) return;
		recommendedLevels = preset.levels;
		source.textContent = sources[preset.source] ?? "";
		source.hidden = !source.textContent;
		levels.textContent = preset.levels.length
			? preset.levels.map((level) => effortNames[level]).join(" · ")
			: "采用服务默认档位。";
	} catch {
		if (request !== capabilityRequest) return;
		levels.textContent = "暂时无法读取推荐。";
	}
}

const priceCurrency = window.flowerSelect.mirror(by("price-currency"), "币种");
const priceFields = ["price-input", "price-output", "price-cache"];
const serviceApi = window.flowerSelect.mirror(by("service-api"), "接口类型");
const serviceWebSearch = window.flowerSelect.mirror(by("service-web-search"), "联网搜索");
// 各接口的 Base URL 写法不同：Anthropic 填根地址（SDK 自拼 /v1/messages），Gemini 带 /v1beta，OpenAI 系带 /v1。
const apiPlaceholders = {
	"openai-completions": "http://127.0.0.1:11434/v1",
	"openai-responses": "https://api.openai.com/v1",
	"anthropic-messages": "https://api.anthropic.com",
	"google-generative-ai": "https://generativelanguage.googleapis.com/v1beta",
};
const apiShortNames = {
	"openai-responses": "Responses",
	"anthropic-messages": "Anthropic",
	"google-generative-ai": "Gemini",
};
// 打开表单时的接口，以及用户本次是否亲手改过它；改过后不再按地址自动切换。
let apiInitial = "openai-completions";
let apiTouched = false;

/** 显示选定的接口，并换上对应的地址示例。@param {string} value 接口 @returns {void} */
function showServiceApi(value) {
	by("service-api").value = value;
	by("base-url").placeholder = apiPlaceholders[value];
	serviceApi();
}

/**
 * 联网搜索的说明与「检测」：检测用已保存的地址与接口，改过后先保存。
 * @returns {void}
 */
function syncServiceWebSearch() {
	const mode = by("service-web-search").value;
	const saved = editingService && editingSavedAddress() && by("service-api").value === editingService.api;
	by("service-web-search-note").textContent =
		mode === "off"
			? "对话请求不带这个服务商的搜索工具。需要联网时，在输入框「联网」切到搜索服务。"
			: "联网方式为「模型自带搜索」时，对话请求带上这个服务商的搜索工具，由服务商去搜。服务商不支持时会拒绝或忽略，可用「检测」确认是否真的搜了。";
	by("service-web-search-test").disabled = !saved;
	by("service-web-search-test").title = saved ? "" : "保存服务后可检测";
}

/** 读取模型列表前须先保存的原因：新服务、地址或接口与已保存的不同。@returns {string} 可直接读取时为空 */
function discoveryNote() {
	if (!editingService) return "保存服务后可读取模型列表。";
	if (!editingSavedAddress()) return "保存新地址后可读取模型列表。";
	return by("service-api").value === editingService.api ? "" : "保存接口类型后可读取模型列表。";
}

/**
 * 回填手动单价，并在占位文字与说明中给出自动识别的标价。
 * @param {object|undefined} record 已保存的模型条目（带 price 与展示用的 pricing），新模型为空
 * @returns {void}
 */
function showPrice(record) {
	const price = record?.price;
	by("price-currency").value = price?.currency ?? "USD";
	priceCurrency();
	by("price-input").value = price?.input ?? "";
	by("price-output").value = price?.output ?? "";
	by("price-cache").value = price?.cacheRead ?? "";
	const pricing = record?.pricing;
	const recognized = pricing?.source === "catalog" ? pricing : undefined;
	by("price-input").placeholder = recognized ? String(recognized.input) : "";
	by("price-output").placeholder = recognized ? String(recognized.output) : "";
	by("price-cache").placeholder = recognized ? String(recognized.cacheRead) : "";
	const { money } = window.flowerUsage;
	by("price-hint").textContent = !record
		? "三项都留空时，保存后按服务地址和模型名自动识别标价。"
		: price
			? "缓存命中留空时按输入单价计算。三项都清空后改用自动识别的标价。"
			: recognized
				? `自动识别：输入 ${money(recognized.input, "USD")}、输出 ${money(recognized.output, "USD")}、缓存命中 ${money(recognized.cacheRead, "USD")}（${recognized.provider} 公开标价，不含折扣）。手动填写后以手动为准。`
				: "未识别到标价，留空时只统计 tokens。";
}

function showCapability() {
	const editedRecord =
		editingSavedAddress() && editingService.models.find(({ id }) => id === by("model-id").value.trim());
	manualLevelsInitialized = Boolean(editedRecord?.levels);
	by("context-window").value = editedRecord?.contextWindow ?? "";
	by("max-tokens").value = editedRecord?.maxTokens ?? "";
	const output = editedRecord?.output;
	by("max-tokens").placeholder =
		output && output.source !== "custom" ? `留空自动识别（${output.limit}）` : "留空自动识别";
	by("max-tokens-hint").textContent = "单次回复（含思考）最多输出的 tokens。服务提示超出上限时在这里调小。";
	showPrice(editedRecord || undefined);
	for (const policy of modelPolicies) policy.checked = policy.value === (editedRecord?.mode ?? "auto");
	recommendedLevels = [];
	setManualLevels(editedRecord?.levels ?? []);
	renderModelPolicy();
	void showRecommendation();
}

/** 「添加模型」是否允许多选：只在给已保存服务添加新模型时。@returns {boolean} 是否多选 */
function batchPicking() {
	return settingsEditor === "model" && !editorFocus?.model;
}

/** 按多选结果切换单个与批量两种表单：单个时显示上下文与推理档位，多个时隐藏并提示。@returns {void} */
function syncPickedModels() {
	const batch = pickedModels.size > 1;
	by("model-batch-note").hidden = !batch;
	by("context-window-field").hidden = batch;
	by("max-tokens-field").hidden = batch;
	by("max-tokens-hint").hidden = batch;
	by("model-price-field").hidden = batch;
	by("model-effort-settings").hidden = batch;
	by("model-id").required = settingsEditor === "model" && !editorFocus?.model && !batch;
	by("save-settings").textContent = batch ? `添加 ${pickedModels.size} 个模型` : "保存";
	for (const chip of by("settings-models").querySelectorAll("[data-model]"))
		if (!chip.disabled) chip.setAttribute("aria-pressed", String(pickedModels.has(chip.dataset.model)));
}

/**
 * 列出服务读到的模型。添加模型时可多选，已添加的标「已添加」并停用；其他表单点选即填入模型名。
 * @param {string[]} ids 模型名
 * @returns {void}
 */
function renderSettingsModels(ids) {
	const saved = new Set(batchPicking() ? (editingService?.models.map(({ id }) => id) ?? []) : []);
	pickedModels.clear();
	by("settings-models").replaceChildren(
		...[...new Set(ids)].map((id) => {
			const item = flowerUI.element("li");
			const button = flowerUI.button(
				id,
				() => {
					if (!batchPicking()) {
						by("model-id").value = id;
						showCapability();
						by("model-id").focus();
						return;
					}
					if (pickedModels.has(id)) pickedModels.delete(id);
					else pickedModels.add(id);
					// 只选一个时与手动输入相同，可设上下文与推理档位。
					by("model-id").value = pickedModels.size === 1 ? [...pickedModels][0] : "";
					if (pickedModels.size <= 1) showCapability();
					syncPickedModels();
				},
				"model-option",
			);
			button.prepend(modelIcon(id));
			button.dataset.model = id;
			button.title = id;
			if (saved.has(id)) {
				button.disabled = true;
				button.append(flowerUI.element("small", "model-option-added", "已添加"));
				button.setAttribute("aria-label", `${id}，已添加`);
			} else {
				button.setAttribute("aria-label", id);
				if (batchPicking()) button.setAttribute("aria-pressed", "false");
			}
			item.append(button);
			return item;
		}),
	);
	syncPickedModels();
}

function syncSettingsDiscovery() {
	by("settings-discover").disabled =
		Boolean(discoveryNote()) || Boolean(by("api-key").value || by("clear-key").checked || editingService.keyUnavailable);
}

function fillModelSettings(saved, modelId = saved?.modelId ?? "") {
	editingService = saved;
	settingsDiscovery++;
	by("service-name").value = saved?.name ?? "";
	by("base-url").value = saved?.baseUrl ?? "";
	apiInitial = saved?.api ?? "openai-completions";
	apiTouched = false;
	showServiceApi(apiInitial);
	// 旧版的「开启」（on）与缺省同义，显示为「开启」。
	by("service-web-search").value = saved?.webSearch === "off" ? "off" : "auto";
	serviceWebSearch();
	flowerUI.feedback(by("service-web-search-status"), "");
	syncServiceWebSearch();
	by("model-id").value = modelId;
	by("api-key").value = "";
	by("clear-key").checked = false;
	by("clear-key-row").hidden = !(saved?.hasKey || saved?.keyUnavailable);
	const hint = saved?.keyUnavailable
		? "请重新输入或清除已保存的 Key。"
		: saved?.hasKey
			? "地址相同时留空保留已保存的 Key。"
			: "无 Key 的服务可留空。";
	by("key-hint").textContent = hint;
	flowerUI.feedback(by("settings-feedback"), "");
	flowerUI.feedback(by("settings-discovery"), saved ? "" : "保存服务后可读取模型列表。");
	renderSettingsModels([]);
	showCapability();
	syncSettingsDiscovery();
}

/** 模型编辑表单当前的字段值，用于判断是否有未保存的修改。@returns {string} 字段快照 */
function editorFields() {
	return JSON.stringify([
		by("service-name").value,
		by("service-api").value,
		by("service-web-search").value,
		by("base-url").value,
		by("api-key").value,
		by("clear-key").checked,
		by("model-id").value,
		by("context-window").value,
		by("max-tokens").value,
		by("price-currency").value,
		...priceFields.map((field) => by(field).value),
		selectedModelPolicy(),
		[...modelLevels].map(([, chip]) => chip.getAttribute("aria-pressed")),
		[...pickedModels],
	]);
}

// 自动压缩的默认值，与 Main 的缺省一致。
const compactionDefaults = { auto: true, threshold: 80 };

/** 按当前设置填充「自动压缩」表单，关闭时停用阈值输入。@param {{auto: boolean, threshold: number}} [compaction] 自动压缩设置 @returns {void} */
function fillCompaction(compaction = compactionDefaults) {
	compactionAuto.setAttribute("aria-checked", String(compaction.auto));
	by("compaction-threshold").value = String(compaction.threshold);
	by("compaction-threshold").disabled = !compaction.auto;
	by("compaction-threshold-value").textContent = `${compaction.threshold}%`;
	flowerUI.feedback(by("compaction-status"), "");
	markCompaction();
}

/** 服务商行下方第二行：地址、模型数与 Key 状态。@param {object} service 服务摘要 @returns {string} 说明 */
function providerMeta(service) {
	const address = URL.parse(service.baseUrl);
	const host = address ? `${address.host}${address.pathname.replace(/\/$/, "")}` : service.baseUrl;
	// 托管服务的 Key 由扩展在登录后给出，员工看到的是能不能用，不是 Key 的保存状态；扩展给了说明时用它取代「由谁提供 · 地址」。
	if (service.managed) {
		const source = service.description ?? `由 ${service.managed} 提供 · ${host}`;
		return `${source} · ${service.models.length} 个模型 · ${service.hasKey ? "可用" : "登录后可用"}`;
	}
	const key = service.keyUnavailable ? "Key 无法解密" : service.hasKey ? "Key 已保存" : "无 Key";
	// 缺省的 Chat Completions 不写，其他接口在开头标明。
	const api = apiShortNames[service.api];
	return `${api ? `${api} · ` : ""}${host} · ${service.models.length} 个模型 · ${key}`;
}

/** 模型行第二行：上下文窗口与推理档位。@param {object} model 模型摘要 @returns {string} 说明 */
function modelMeta(model) {
	const context =
		model.context?.source === "fallback" ? "上下文未识别" : `上下文 ${compactTokens(model.context?.limit ?? 0)}`;
	const output = `输出 ${compactTokens(model.output?.limit ?? 4096)}`;
	const effort =
		model.mode === "none"
			? "服务默认"
			: model.mode === "standard"
				? `手动 · ${(model.levels ?? []).map((level) => effortNames[level]).join("、")}`
				: "推荐";
	return `${context} · ${output} · 推理 ${effort}`;
}

/**
 * 打开服务商或模型的「⋯」菜单，删除放在末尾并用危险色。
 * @param {HTMLElement} menu 菜单
 * @param {HTMLElement} trigger 触发按钮
 * @param {[string, boolean | string, () => void, boolean?][]} entries 名称、可用（字符串为停用原因）、动作、是否危险
 * @returns {void}
 */
function openRowMenu(menu, trigger, entries) {
	menu.replaceChildren(
		...entries.map(([title, enabled, run, danger]) => {
			const item = flowerUI.button(
				title,
				() => {
					menu.hidePopover();
					trigger.focus();
					run();
				},
				danger ? "quiet danger" : "quiet",
			);
			item.setAttribute("role", "menuitem");
			item.disabled = enabled !== true;
			if (typeof enabled === "string") item.title = enabled;
			return item;
		}),
	);
	showMenu(menu, trigger);
}

/** 删除服务商或模型前确认，确认后经 changeOverview 执行。@returns {Promise<void>} 完成 */
async function confirmRemoval(title, detail, change, focusModel) {
	if (!(await confirmAction(title, detail, "删除", true))) return;
	await changeOverview(change, focusModel);
}

/** 服务商行：名称、地址等说明，当前标签或「设为当前」，以及「⋯」。@returns {HTMLElement} 行 */
function providerRow(service, snapshot) {
	const current = service.id === snapshot.modelSettings?.id;
	const row = flowerUI.element("div", "provider-row");
	row.dataset.service = service.id;
	const mark = flowerUI.element("span", "provider-mark");
	mark.append(modelIcon(service.modelId, service));
	const copy = flowerUI.element("div", "provider-copy");
	copy.append(flowerUI.element("strong", "", service.name), flowerUI.element("span", "", providerMeta(service)));
	const end = flowerUI.element("div", "provider-end");
	if (current) end.append(flowerUI.element("span", "management-badge provider-current", "当前"));
	// 还没拿到 Key 的托管服务（未登录）不能设为当前，说明里已写「登录后可用」。
	else if (!service.managed || service.hasKey) {
		const choose = flowerUI.button(
			"设为当前",
			() => void changeOverview(() => ui.chooseModelService(service.id, snapshot.modelRevision)),
			"quiet row-reveal",
		);
		choose.dataset.chooseService = service.id;
		end.append(choose);
	}
	const more = flowerUI.button("", () => openProviderMenu(service, snapshot, more), "quiet icon-button row-more");
	more.setAttribute("aria-label", `服务商操作：${service.name}`);
	more.setAttribute("aria-haspopup", "menu");
	more.append(flowerUI.icon("more"));
	// 托管服务不能编辑或删除，「设为当前」已在行内，没有别的操作。
	if (!service.managed) end.append(more);
	row.append(mark, copy, end);
	return row;
}

function openProviderMenu(service, snapshot, trigger) {
	const current = service.id === snapshot.modelSettings?.id;
	const last = snapshot.modelServices.length < 2 && "至少保留一个模型服务。";
	openRowMenu(by("model-provider-menu"), trigger, [
		["编辑", true, () => showSettingsEditor("service", service)],
		...(current
			? []
			: [["设为当前", true, () => void changeOverview(() => ui.chooseModelService(service.id, snapshot.modelRevision))]]),
		[
			"删除服务商",
			last || true,
			() =>
				void confirmRemoval(`删除「${service.name}」？`, "会同时删除它的模型和已保存的 Key。", () =>
					ui.deleteService(service.id, snapshot.modelRevision),
				),
			true,
		],
	]);
}

/** 当前服务商下展开的模型列表与「添加模型」。@returns {HTMLElement} 模型区 */
function modelBlock(service, snapshot) {
	const block = flowerUI.element("div", "provider-models");
	const head = flowerUI.element("div", "provider-models-head");
	const add = flowerUI.button("添加模型", () => showSettingsEditor("model", service), "quiet");
	add.id = "settings-add-model";
	add.prepend(flowerUI.icon("plus"));
	// 托管服务的模型由扩展列出，不能增减或编辑，只能点选。
	add.hidden = Boolean(service.managed);
	head.append(flowerUI.element("span", "", "模型"), add);
	const list = flowerUI.element("ul");
	list.id = "settings-model-cards";
	list.setAttribute("aria-label", "已保存模型");
	list.replaceChildren(
		...service.models.map((model, index) => {
			const current = model.id === service.modelId;
			const item = flowerUI.element("li", "model-row");
			item.dataset.model = model.id;
			if (current) item.setAttribute("aria-current", "true");
			const main = flowerUI.button(
				"",
				() => {
					if (!current) void changeOverview(() => ui.chooseModel(model.id, snapshot.modelRevision), model.id);
				},
				"model-row-main",
			);
			main.dataset.model = model.id;
			main.setAttribute("aria-pressed", String(current));
			// 名称就是模型名，上下文与推理档位作为说明读出。
			main.setAttribute("aria-label", model.id);
			const meta = flowerUI.element("span", "model-row-meta", modelMeta(model));
			meta.id = `model-row-meta-${index}`;
			main.setAttribute("aria-describedby", meta.id);
			main.append(modelIcon(model.id, service), flowerUI.element("span", "model-row-name", model.id), meta);
			item.append(main);
			if (current) item.append(flowerUI.element("span", "management-badge provider-current", "当前"));
			if (service.managed) return item;
			const more = flowerUI.button("", () => openModelMenu(service, model, snapshot, more), "quiet icon-button row-more");
			more.dataset.editModel = model.id;
			more.setAttribute("aria-label", `模型操作：${model.id}`);
			more.setAttribute("aria-haspopup", "menu");
			more.append(flowerUI.icon("more"));
			item.append(more);
			return item;
		}),
	);
	block.append(head, list);
	if (!service.models.length) block.append(flowerUI.element("p", "model-help", "暂无模型。添加模型后即可发起任务。"));
	return block;
}

function openModelMenu(service, model, snapshot, trigger) {
	const current = model.id === service.modelId;
	openRowMenu(by("model-row-menu"), trigger, [
		["编辑", true, () => showSettingsEditor("model", service, model.id)],
		...(current
			? []
			: [["设为当前", true, () => void changeOverview(() => ui.chooseModel(model.id, snapshot.modelRevision), model.id)]]),
		[
			"删除模型",
			service.models.length < 2 ? "至少保留一个模型。" : true,
			() =>
				void confirmRemoval(
					`删除「${model.id}」？`,
					current ? "删除后改用这个服务商的下一个模型。" : "之后可以重新添加。",
					() => ui.deleteModel(service.id, model.id, snapshot.modelRevision),
				),
			true,
		],
	]);
}

/** 模型页的标题、说明、主操作与面包屑：总览时为「模型与服务商」，子页时写当前位置。@param {string[]} trail 子页各级，空为总览 @returns {void} */
function setModelHeading(trail) {
	const overview = !trail.length;
	by("model-intro").hidden = !overview;
	by("model-actions").hidden = !overview;
	management.crumbs(
		by("model-crumbs"),
		overview ? [] : [{ text: "模型与服务商", go: () => returnToModelOverview() }, ...trail.map((text) => ({ text }))],
	);
}

function renderModelOverview(snapshot = state) {
	fillCompaction(snapshot?.compaction);
	by("model-title").textContent = "模型与服务商";
	setModelHeading([]);
	delete by("model-dialog").dataset.editor;
	by("model-overview").hidden = false;
	by("model-form").hidden = true;
	by("api-key").value = "";
	by("model-id").readOnly = false;
	settingsDiscovery++;
	capabilityRequest++;
	pickedModels.clear();
	flowerUI.feedback(by("settings-overview-feedback"), "");
	by("model-providers").replaceChildren(
		...(snapshot?.modelServices ?? []).flatMap((service) => {
			const row = providerRow(service, snapshot);
			// 只展开当前服务商的模型；其他服务商「设为当前」后展开。
			return service.id === snapshot.modelSettings?.id ? [row, modelBlock(service, snapshot)] : [row];
		}),
	);
	syncPickerControls();
}

async function changeOverview(change, focusModel) {
	if (settingsSaving || state?.modelBusy || effortSaving || choosingModel) return;
	settingsSaving = true;
	syncPickerControls();
	try {
		await change();
		renderModelOverview(await ui.state());
	} catch (error) {
		renderModelOverview();
		flowerUI.feedback(by("settings-overview-feedback"), modelError(error, "无法更新模型设置。"), "error");
	} finally {
		settingsSaving = false;
		syncPickerControls();
		if (management.current() === "models" && !by("model-overview").hidden) {
			const rows = by("model-providers");
			const row = [...rows.querySelectorAll(".model-row-main")].find((button) => button.dataset.model === focusModel);
			(row ?? rows.querySelector(".provider-row .row-more") ?? by("settings-add-service")).focus();
		}
	}
}

function showSettingsEditor(kind, saved, id) {
	editorFocus = { service: saved?.id, model: id };
	settingsEditor = kind;
	editingRevision = state?.modelRevision;
	const names = { setup: "添加服务商", service: `编辑「${saved?.name}」`, model: id ?? "添加模型" };
	by("model-title").textContent = names[kind];
	if (id) by("model-title").prepend(modelIcon(id));
	// 首次配置（还没有服务）没有可返回的总览，不显示面包屑。
	setModelHeading(kind === "setup" && !state?.modelSettings ? [] : [names[kind]]);
	by("model-intro").hidden = true;
	by("model-actions").hidden = true;
	by("model-dialog").dataset.editor = kind;
	by("model-overview").hidden = true;
	by("model-form").hidden = false;
	by("service-editor").hidden = kind === "model";
	by("model-editor").hidden = kind === "service";
	by("base-url").required = kind !== "model";
	by("model-id").required = kind === "model" && !id;
	by("model-id").readOnly = kind === "model" && Boolean(id);
	by("model-entry").hidden = Boolean(id);
	fillModelSettings(saved, kind === "model" ? (id ?? "") : saved?.modelId);
	renderServicePresets(kind);
	syncPickerControls();
	editorSnapshot = editorFields();
	by(id ? "model-title" : kind === "model" ? "model-id" : "service-name").focus();
}

/**
 * 添加服务商时列出启用中的插件提供的预填项（编辑已有服务时不显示）。
 * @param {string} kind 编辑器类型 @returns {void}
 */
function renderServicePresets(kind) {
	const presets = kind === "setup" && allowCustomModels ? window.flowerExternal.models() : [];
	by("service-presets").hidden = !presets.length;
	by("service-preset-list").replaceChildren(
		...presets.map((preset) => {
			const button = flowerUI.button(preset.name, () => applyServicePreset(preset), "secondary");
			button.title = `由插件「${preset.plugin}」提供`;
			button.dataset.preset = preset.name;
			return button;
		}),
	);
}

/**
 * 按预填项填好名称、接口类型、地址与第一个模型，其余模型列成可点选的候选；Key 仍由用户填写。
 * @param {{name: string, api: string, baseUrl: string, models: string[]}} preset 预填项 @returns {void}
 */
function applyServicePreset(preset) {
	by("service-name").value = preset.name;
	// 接口类型按预填项定，之后改地址不再自动猜测。
	apiTouched = true;
	showServiceApi(preset.api);
	by("base-url").value = preset.baseUrl;
	by("model-id").value = preset.models[0];
	settingsDiscovery++;
	renderSettingsModels(preset.models);
	flowerUI.feedback(by("settings-discovery"), preset.models.length > 1 ? "这些模型会一并添加，点选的设为默认。" : "");
	showCapability();
	syncServiceWebSearch();
	syncSettingsDiscovery();
	by("api-key").focus();
}

function returnToModelOverview(snapshot = state) {
	renderModelOverview(snapshot);
	const rows = by("model-providers");
	const target = editorFocus?.model
		? [...rows.querySelectorAll("[data-edit-model]")].find((button) => button.dataset.editModel === editorFocus.model)
		: rows.querySelector(`[data-service="${CSS.escape(editorFocus?.service ?? "")}"] .row-more`);
	(target ?? by("model-title")).focus({ preventScroll: true });
}

function openModelSettings(trigger, resumeTask = false) {
	if (!state?.ready || management.current() === "models") return;
	returnToTaskAfterSetup = resumeTask;
	management.show("models", trigger);
}

const compactionAuto = flowerUI.toggle("自动压缩", true);
compactionAuto.id = "compaction-auto";
compactionAuto.setAttribute("aria-labelledby", "compaction-auto-label");
by("compaction-auto-slot").append(compactionAuto);
/**
 * 开关与阈值不同于默认时各自标「已自定义」，分别恢复（保留另一项的当前值）。
 * @returns {void}
 */
function markCompaction() {
	const threshold = by("compaction-threshold");
	flowerUI.customized(
		by("compaction-auto-label"),
		compactionAuto.getAttribute("aria-checked") !== String(compactionDefaults.auto),
		() => {
			compactionAuto.setAttribute("aria-checked", String(compactionDefaults.auto));
			void saveCompaction();
		},
	);
	flowerUI.customized(threshold.labels[0], Number(threshold.value) !== compactionDefaults.threshold, () => {
		threshold.value = String(compactionDefaults.threshold);
		by("compaction-threshold-value").textContent = `${compactionDefaults.threshold}%`;
		void saveCompaction();
	});
}

/** 自动压缩即改即存（S5）：开关与阈值滑杆改动后立即保存。@returns {Promise<void>} 保存完成 */
async function saveCompaction() {
	const auto = compactionAuto.getAttribute("aria-checked") === "true";
	by("compaction-threshold").disabled = !auto;
	try {
		await ui.saveCompaction(auto, Number(by("compaction-threshold").value));
		flowerUI.feedback(by("compaction-status"), "已保存，从下一轮起生效。");
		markCompaction();
		// 上下文详情卡标着触发位置，随设置一起变。
		void refreshContextUsage();
	} catch (error) {
		// 保存失败时 Main 保留原值：控件与「已自定义」按最新状态回到实际生效的值，再显示原因。
		fillCompaction(state?.compaction);
		flowerUI.feedback(by("compaction-status"), modelError(error, "无法保存自动压缩设置。"), "error");
	}
}
compactionAuto.addEventListener("change", () => void saveCompaction());
by("compaction-threshold").addEventListener("input", () => {
	by("compaction-threshold-value").textContent = `${by("compaction-threshold").value}%`;
});
by("compaction-threshold").addEventListener("change", () => void saveCompaction());

// 企业策略只允许托管模型服务时不能添加服务商：隐藏入口与插件预填项，首次进入模型页也不弹新建表单（新建会被主进程拒绝）。
const allowCustomModels = window.flower.policy?.models?.allowCustom !== false;
by("settings-add-service").hidden = !allowCustomModels;
const modelPage = by("model-dialog");
modelPage.addEventListener("managemententer", () => {
	if (state?.modelSettings || !allowCustomModels) renderModelOverview();
	else showSettingsEditor("setup");
});
modelPage.addEventListener("managementleave", () => {
	returnToTaskAfterSetup = false;
	settingsDiscovery++;
	capabilityRequest++;
	by("api-key").value = "";
});

const instructionsPage = by("instructions-dialog");
function syncInstructionsCount() {
	const length = [...by("instructions-text").value].length;
	by("instructions-count").textContent = `${length} / 4000 字`;
}
function resetInstructions() {
	by("instructions-text").value = state?.instructions ?? "";
	syncInstructionsCount();
	flowerUI.feedback(by("instructions-feedback"), "");
}
// 进入页面时的指令原文，用于离开确认。
let instructionsSnapshot = "";
/**
 * 按 worker 读取 FLOWER.md 的规则，写明当前会话工作区的情况：没有、为空、超过 8000 字只读开头、已读取（I1）。
 * @returns {Promise<void>} 读取完成
 */
async function showWorkspaceInstructions() {
	const owner = session;
	const current =
		state?.sessions.find(({ id }) => id === owner) ?? (state?.draft?.id === owner ? state.draft : undefined);
	const region = by("instructions-workspace");
	region.hidden = !current;
	by("instructions-workspace-open").hidden = true;
	if (!current) return;
	const name = `当前工作区「${current.workspace}」`;
	let text;
	let readable = false;
	try {
		const preview = await ui.previewWorkspaceFile(owner, "FLOWER.md");
		const chars = [...(preview?.text ?? "")];
		readable = true;
		if (!chars.slice(0, 8000).join("").trim()) text = `${name}的 FLOWER.md 是空的，不会读取。`;
		else if (chars.length > 8000 || preview.truncated === true)
			text = `${name}：FLOWER.md 超过 8000 字，只读取开头部分。`;
		else text = `${name}：已读取 FLOWER.md，排在全局指令之后。`;
	} catch {
		text = `${name}没有 FLOWER.md。`;
	}
	if (owner !== session || management.current() !== "instructions") return;
	by("instructions-workspace-text").textContent = text;
	by("instructions-workspace-open").hidden = !readable;
}
instructionsPage.addEventListener("managemententer", () => {
	resetInstructions();
	instructionsSnapshot = by("instructions-text").value;
	void showWorkspaceInstructions();
});
management.guard("instructions", () => by("instructions-text").value !== instructionsSnapshot);
by("instructions-text").addEventListener("input", syncInstructionsCount);
by("instructions-cancel").addEventListener("click", () => {
	resetInstructions();
	instructionsSnapshot = by("instructions-text").value;
});
by("instructions-workspace-open").addEventListener("click", async (event) => {
	const trigger = event.currentTarget;
	if (!(await management.leave(false))) return;
	workspacePanel.preview("FLOWER.md", trigger);
});
by("instructions-form").addEventListener("submit", async (event) => {
	event.preventDefault();
	const save = event.currentTarget.querySelector('[type="submit"]');
	if (save.disabled) return;
	save.disabled = true;
	try {
		await ui.saveInstructions(by("instructions-text").value);
		instructionsSnapshot = by("instructions-text").value;
		flowerUI.feedback(by("instructions-feedback"), "已保存，下一轮起生效。");
		void refreshContextUsage();
	} catch (error) {
		flowerUI.feedback(by("instructions-feedback"), modelError(error, "无法保存全局指令。"), "error");
	} finally {
		save.disabled = false;
	}
});
by("settings").addEventListener("click", () => openModelSettings(by("model-picker-open")));
/** 设置页关闭后焦点回到哪里：设置行并进员工行（#theme-open 隐藏）时回到员工行。@returns {HTMLElement} 入口 */
const settingsOpener = () => (by("theme-open").hidden ? sidebarUser : by("theme-open"));
by("theme-open").addEventListener("click", () => openModelSettings(settingsOpener()));
by("settings-add-service").addEventListener("click", () => showSettingsEditor("setup"));
by("model-id").addEventListener("input", () => {
	// 手动输入模型名时放弃多选，按单个模型添加。
	if (pickedModels.size) {
		pickedModels.clear();
		syncPickedModels();
	}
	showCapability();
});
by("model-capability").addEventListener("change", () => {
	if (selectedModelPolicy() === "standard" && !manualLevelsInitialized) {
		manualLevelsInitialized = true;
		setManualLevels(recommendedLevels);
	}
	renderModelPolicy();
});
by("base-url").addEventListener("input", () => {
	if (!apiTouched) {
		const { guessModelApi } = window.flowerModelApis;
		const guess = guessModelApi(by("base-url").value);
		// 地址换到另一类可识别的服务时才切换；已有服务只改路径或端口不改接口，换回原地址恢复原接口。
		showServiceApi(guess && guess !== guessModelApi(editingService?.baseUrl) ? guess : apiInitial);
	}
	settingsDiscovery++;
	renderSettingsModels([]);
	flowerUI.feedback(by("settings-discovery"), discoveryNote());
	showCapability();
	syncServiceWebSearch();
});
by("service-web-search").addEventListener("change", syncServiceWebSearch);
by("service-web-search-test").addEventListener("click", async (event) => {
	const button = event.currentTarget;
	if (!editingService || button.disabled) return;
	const status = by("service-web-search-status");
	button.disabled = true;
	flowerUI.feedback(status, "正在检测，会用当前模型发一条请求…");
	try {
		const { result, ms } = await ui.testNativeSearch(editingService.id);
		const seconds = (ms / 1000).toFixed(1);
		flowerUI.feedback(
			status,
			{
				confirmed: `已确认可以联网搜索（用时 ${seconds} 秒）。`,
				unconfirmed: `服务商接受了请求，但无法确认是否真的搜索了（经网关转成 Chat 格式时常见），可以发一条需要最新信息的问题试试。`,
				rejected: "服务商不支持自带联网搜索，建议选「关闭」。",
			}[result],
			result === "confirmed" ? "neutral" : "error",
		);
	} catch (error) {
		flowerUI.feedback(status, modelError(error, "检测请求失败。"), "error");
	} finally {
		syncServiceWebSearch();
	}
});
by("service-api").addEventListener("change", () => {
	apiTouched = true;
	showServiceApi(by("service-api").value);
	syncServiceWebSearch();
	settingsDiscovery++;
	renderSettingsModels([]);
	syncSettingsDiscovery();
	flowerUI.feedback(by("settings-discovery"), discoveryNote());
	void showRecommendation();
});
for (const id of ["base-url", "api-key", "clear-key"]) by(id).addEventListener("input", syncSettingsDiscovery);
by("settings-discover").addEventListener("click", async () => {
	const service = editingService;
	const revision = ++settingsDiscovery;
	if (by("settings-discover").disabled || !service) return;
	flowerUI.feedback(by("settings-discovery"), "正在读取服务模型…");
	try {
		const ids = await ui.listModels(service.id, editingRevision);
		if (revision !== settingsDiscovery) return;
		// 添加模型时只列服务返回的模型（已添加的停用）；其他表单连同已保存的一起列出，点选即填入。
		renderSettingsModels(batchPicking() ? ids : [...service.models.map(({ id }) => id), ...ids]);
		void showRecommendation();
		flowerUI.feedback(by("settings-discovery"), ids.length ? "" : "服务没有返回模型，可手动输入。");
	} catch (error) {
		if (revision !== settingsDiscovery) return;
		flowerUI.feedback(by("settings-discovery"), modelError(error, "暂时无法读取模型。"), "error");
	}
});
function cancelModelEditor() {
	if (settingsSaving) return;
	editorSnapshot = editorFields();
	if (!state?.modelSettings) void management.leave();
	else returnToModelOverview();
}
by("close-settings").addEventListener("click", cancelModelEditor);
management.guard("models", () => !by("model-form").hidden && !settingsSaving && editorFields() !== editorSnapshot);
modelPage.addEventListener("keydown", (event) => {
	if (event.key !== "Escape" || event.isComposing || by("model-form").hidden || document.querySelector(":popover-open"))
		return;
	event.preventDefault();
	// Esc 与面包屑一样：有未保存的修改先确认；首次配置时直接离开设置。
	if (!state?.modelSettings) void management.leave();
	else void management.back(() => returnToModelOverview());
});
by("model-form").addEventListener("submit", async (event) => {
	event.preventDefault();
	const save = by("save-settings");
	if (save.disabled) return;
	settingsSaving = true;
	syncPickerControls();
	try {
		if (pickedModels.size > 1) {
			// 批量添加不改变当前模型，能力按推荐、上下文自动识别。
			await ui.addModels(editingService.id, [...pickedModels], editingRevision);
			editorFocus = { service: editingService.id, model: [...pickedModels][0] };
			settingsSaving = false;
			if (management.current() === "models") returnToModelOverview(await ui.state());
			return;
		}
		await ui.saveModel({
			serviceId: editingService?.id ?? "",
			revision: editingRevision,
			name: by("service-name").value.trim() || undefined,
			api: by("service-api").value,
			webSearch: by("service-web-search").value,
			baseUrl: by("base-url").value,
			modelId: by("model-id").value,
			// 添加服务商时的候选模型只来自插件的预填项（还没保存的服务读不了模型列表），其余的一并添加。
			...(settingsEditor === "setup" && {
				extraModels: [...by("settings-models").querySelectorAll("[data-model]")]
					.map((button) => button.dataset.model)
					.filter((model) => model !== by("model-id").value.trim()),
			}),
			keepSelectedModel: settingsEditor === "model" && Boolean(editorFocus?.model),
			apiKey: by("api-key").value,
			clearKey: by("clear-key").checked,
			capability:
				settingsEditor === "service"
					? undefined
					: {
							mode: selectedModelPolicy(),
							contextWindow: by("context-window").value,
							maxTokens: by("max-tokens").value,
							price: {
								currency: by("price-currency").value,
								input: by("price-input").value,
								output: by("price-output").value,
								cacheRead: by("price-cache").value,
							},
							levels: [...modelLevels]
								.filter(([, chip]) => chip.getAttribute("aria-pressed") === "true")
								.map(([level]) => level),
						},
		});
		if (management.current() !== "models") return;
		editorSnapshot = editorFields();
		if (settingsEditor === "setup" && returnToTaskAfterSetup) {
			management.leave(false);
			by("prompt").focus({ preventScroll: true });
		} else {
			settingsSaving = false;
			returnToModelOverview(await ui.state());
		}
	} catch (error) {
		const message = error?.message?.replace(/^Error invoking remote method '[^']+': Error: /, "") ?? "无法保存模型设置。";
		flowerUI.feedback(by("settings-feedback"), message, "error");
	} finally {
		settingsSaving = false;
		syncPickerControls();
	}
});
const composerToolbar = document.querySelector("#composer .composer-toolbar");
const composerStart = composerToolbar.querySelector(".composer-start");
const composerEnd = composerToolbar.querySelector(".composer-end");
let composerToolbarFrame = 0;
/**
 * 按实际内容算出主输入框工具栏的两个宽度，写在工具栏上（见 style.css）：
 * --composer-end-min 是右侧最少要占的宽度，右侧各项的当前宽度与间距相加，模型名只按 3 个字左右计（全名更短时按全名），放不下时右侧整组换到下一行；
 * --composer-start-rest 是左侧除工作区标签外各项与间距，再加左右两组之间的间距，工作区标签按剩下的宽度限宽、先省略，不会把右侧挤到下一行。
 * 两个值只取决于内容，与各自分到多宽无关，所以不会来回切换。
 * @returns {void}
 */
function fitComposerToolbar() {
	composerToolbarFrame = 0;
	const width = (node) => node.getBoundingClientRect().width;
	const gap = (node) => Number.parseFloat(getComputedStyle(node).columnGap) || 0;
	const span = (group) => {
		const items = [...group.children].filter((child) => child.offsetParent);
		return items.reduce((sum, child) => sum + width(child), gap(group) * Math.max(0, items.length - 1));
	};
	const name = by("model");
	const chip = by("workspace");
	const keep = Math.min(name.scrollWidth, 3 * Number.parseFloat(getComputedStyle(name).fontSize));
	// 插件把模型或工作区按钮挪出这两组时（ui/kernel/slots.js 的输入框编排）不再计入。
	const shrink = composerEnd.contains(name) ? width(name) - keep : 0;
	const rest =
		span(composerStart) - (chip.offsetParent && composerStart.contains(chip) ? width(chip) : 0) + gap(composerToolbar);
	composerToolbar.style.setProperty("--composer-end-min", `${Math.ceil(span(composerEnd) - shrink)}px`);
	composerToolbar.style.setProperty("--composer-start-rest", `${Math.ceil(rest)}px`);
}
// 左右两侧、模型名的尺寸变了（换模型、上下文百分比、档位、权限档、逐级收起、被挤窄）就重算；放到下一帧，免得在尺寸回调里改布局触发 ResizeObserver 循环提示。
const composerToolbarObserver = new ResizeObserver(() => {
	if (!composerToolbarFrame) composerToolbarFrame = requestAnimationFrame(fitComposerToolbar);
});
for (const node of [composerStart, ...composerEnd.children, by("model")]) composerToolbarObserver.observe(node);
// 插件重排输入框后，按按钮现在所在的组重新登记观察并重算一次。
by("composer").addEventListener("flower-composer-layout", () => {
	for (const node of [composerStart, ...composerEnd.children, by("model")]) composerToolbarObserver.observe(node);
	if (!composerToolbarFrame) composerToolbarFrame = requestAnimationFrame(fitComposerToolbar);
});
const workspaceChip = by("workspace");
const workspaceMenu = by("workspace-menu");
workspaceMenu.addEventListener("keydown", menuNavigation);
/** 首页工作区标签：只在首页（不带工作区的首页或未发送的草稿）显示，草稿时显示其工作区名。@param {object} next 状态 @returns {void} */
function syncWorkspaceChip(next) {
	const draft = next.draft;
	workspaceChip.hidden = Boolean(session) && !draft;
	workspaceChip.toggleAttribute("data-empty", !draft);
	const name = draft ? flowerUI.workspaceName(draft) : "选择工作区";
	by("workspace-label").textContent = name;
	workspaceChip.querySelector("use").setAttribute("href", draft?.direct ? "#icon-side-chat" : "#icon-folder");
	workspaceChip.title = !draft
		? "选择这次会话使用的文件夹"
		: draft.direct
			? "不用选文件夹就能聊。要处理某个文件夹里的文件，点这里选它"
			: draft.path;
	workspaceChip.setAttribute("aria-label", draft ? `工作区：${name}，点击切换` : name);
}
/**
 * 换到所选工作区的新草稿，未指定时打开文件夹对话框；输入框文字随之带过去，需要时接着发送。
 * @param {string | undefined} workspaceId 已有工作区 ID
 * @param {boolean} sendAfter 选定后是否发送输入框里的消息
 * @param {string} [wsl] 打开对话框时从这个 WSL 发行版的主目录开始
 * @returns {Promise<void>} 切换完成
 */
async function switchWorkspace(workspaceId, sendAfter, wsl) {
	if (!workspaceId || workspaceId !== state?.draft?.workspaceId) {
		// 只有首页与未发送的草稿带走文字；从已有会话（「+」菜单）换工作区时，原会话的草稿留在原处。
		carryPrompt = !session || state?.draft?.id === session;
		try {
			// 伙伴草稿换工作区时仍是这位伙伴。
			const carry = state?.draft?.id === session && Boolean(state.draft.partner);
			const id = await (workspaceId
				? ui.manageSidebar("workspace", workspaceId, "create", carry ? "carry" : undefined)
				: ui.chooseWorkspace({ ...(wsl !== undefined && { wsl }), ...(carry && { carry: true }) }));
			// 取消对话框时留在原处，文字不动。
			if (!id) return;
			// 状态推送可能晚于调用返回，先补一次同步，保证接着发送时已在新草稿里。
			if (session !== id) {
				const next = await ui.state();
				if (next.selected !== id) return;
				update(next);
			}
		} finally {
			carryPrompt = false;
		}
	}
	if (sendAfter) by("send").click();
}
// 本机已安装的 WSL 发行版：状态首次就绪时读一次，之后每次打开工作区菜单在后台重读（Main 初始化完成前无法读取，不在加载时读）。
let wslDistros = [];
/** 重读 WSL 发行版。@returns {Promise<boolean>} 列表是否有变化，读取失败视为没有变化 */
const refreshWslDistros = () =>
	ui.wslDistros().then(
		(list) => {
			const changed = list.join("\n") !== wslDistros.join("\n");
			wslDistros = list;
			return changed;
		},
		() => false,
	);
/**
 * 工作区菜单项：直接对话在最前，置顶的其次，最后是「选择其他文件夹…」，装了 WSL 时再加「选择 WSL 文件夹…」。首页工作区标签与技能页共用。
 * @param {object[]} listed 要列出的工作区
 * @param {string | undefined} current 当前工作区 ID，打勾
 * @param {(workspaceId: string | undefined, wsl?: string) => void} pick 选择回调，「选择其他文件夹…」传 undefined，WSL 项另传发行版
 * @returns {HTMLElement[]} 菜单项
 */
function workspaceMenuItems(listed, current, pick) {
	// 直接对话总在第一项，置顶的其次。
	const rank = (space) => (space.direct ? 2 : space.pinned ? 1 : 0);
	const spaces = [...listed].sort((a, b) => rank(b) - rank(a));
	const folder = (label, wsl) => {
		const control = flowerUI.button("", () => pick(undefined, wsl), "workspace-menu-item");
		control.setAttribute("role", "menuitem");
		control.append(flowerUI.icon("plus"), flowerUI.element("span", "workspace-menu-name", label));
		return control;
	};
	// 只有一个发行版时不写名称；多个时每个发行版一项。
	const wsl = wslDistros.map((distro) =>
		folder(wslDistros.length > 1 ? `选择 WSL 文件夹（${distro}）…` : "选择 WSL 文件夹…", distro),
	);
	return [
		...spaces.map((space) => {
			const { workspaceId, path, pinned, direct } = space;
			const control = flowerUI.button("", () => pick(workspaceId), "workspace-menu-item");
			control.setAttribute("role", "menuitemradio");
			control.setAttribute("aria-checked", String(workspaceId === current));
			control.title = direct ? "不选文件夹，做出的文件放在这条对话自己的文件夹里" : path;
			// 路径过长时省略开头，保留能区分同名目录的末尾；bdi 让盘符与分隔符按原顺序显示。
			const location = flowerUI.element("span", "workspace-menu-path");
			location.append(flowerUI.element("bdi", "", direct ? "不选文件夹" : path));
			control.append(
				flowerUI.icon(direct ? "side-chat" : pinned ? "pin" : "folder"),
				flowerUI.element("span", "workspace-menu-name", flowerUI.workspaceName(space)),
				location,
			);
			if (workspaceId === current) control.append(flowerUI.icon("check"));
			return control;
		}),
		...(spaces.length ? [flowerUI.element("hr", "workspace-menu-separator")] : []),
		folder("选择其他文件夹…"),
		...wsl,
	];
}
/** 当前是已经发过消息的直接对话时，在里面选工作区是把它移过去。@returns {{id: string} | undefined} 要移的对话，其它情况为空 */
function movable() {
	const owner = state?.draft ? undefined : state?.sessions.find(({ id }) => id === session);
	return owner?.direct ? { id: owner.id } : undefined;
}
/**
 * 把一条直接对话移到工作区。先说明会变什么；从对话里点「选择工作区」的人可能只是想在那里另开一条，所以给出这个选择。
 * @param {{id: string, asked?: boolean}} moving 要移的对话；asked 为用户点的就是「移到工作区」，不再问要不要另开
 * @param {string | undefined} workspaceId 已有工作区，未指定时打开文件夹对话框
 * @param {string} [wsl] 打开对话框时从这个 WSL 发行版的主目录开始
 * @returns {Promise<void>} 完成
 */
async function moveConversation({ id, asked }, workspaceId, wsl) {
	// 改到一半的内容只记着相对路径，移过去后会存到工作区的同名文件里。
	if (workspacePanel.hasDraft(id))
		throw new Error("这条对话里有改到一半、还没保存的文件。先打开它的右栏保存或放弃，再移动。");
	const space = state.workspaces.find((entry) => entry.workspaceId === workspaceId);
	const place = space ? `「${space.workspace}」` : "别的文件夹";
	const choice = await openConfirm(
		`把这条对话移到${place}？`,
		`${space ? "" : "接下来选一个文件夹。"}下一条消息起就在${space ? place : "那里"}做事，用它的说明、技能和权限规则。之前做出的文件留在原处，AI 仍能读写。移过去后不能再移回来。`,
		"移过去",
		asked ? {} : { alternate: "在那里新开对话" },
	);
	if (choice === "cancel") return;
	if (choice === "alternate") return switchWorkspace(workspaceId, false, wsl);
	// 右栏正在编辑的是原文件夹里的文件：先存好或放弃，不然移过去后会存到工作区的同名文件里。
	if (id === session && !(await workspacePanel.release())) return;
	const name = await ui.moveSession(id, workspaceId ? { workspaceId } : { ...(wsl !== undefined && { wsl }) });
	if (name) toast(`已移到「${name}」，接着聊就行。`);
}
/**
 * 打开工作区菜单。选定后与首页标签相同：在该工作区新建草稿并选中；给了 moving 时改为把那条对话移过去。
 * 从 Git、技能与扩展打开时要的是真实的文件夹，不列「直接对话」；这时一个工作区都没有又没装 WSL，就直接打开文件夹对话框。
 * @param {boolean} sendAfter 选定后是否接着发送
 * @param {HTMLElement} trigger 菜单锚点，缺省为首页工作区标签
 * @param {{id: string, asked?: boolean}} [moving] 要移到所选工作区的直接对话
 * @returns {void}
 */
function openWorkspaceMenu(sendAfter, trigger = workspaceChip, moving) {
	const pick = (workspaceId, wsl) => {
		if (workspaceMenu.matches(":popover-open")) workspaceMenu.hidePopover();
		trigger.focus({ preventScroll: true });
		void action(() =>
			moving ? moveConversation(moving, workspaceId, wsl) : switchWorkspace(workspaceId, sendAfter, wsl),
		)();
	};
	const listed = (state?.workspaces ?? []).filter(({ direct }) => trigger === workspaceChip || !direct);
	if (!listed.length && !wslDistros.length) return pick(undefined);
	const owner = state.draft ?? state.sessions.find(({ id }) => id === session);
	const notes = [
		sendAfter && "选好工作区后接着发送这条消息",
		moving && "移到哪个工作区",
		trigger === workspaceChip && state?.draft?.attachments?.length && "附件不会带到新工作区",
	].filter(Boolean);
	const fill = () =>
		workspaceMenu.replaceChildren(
			...notes.map((text) => flowerUI.element("p", "workspace-menu-note", text)),
			...workspaceMenuItems(
				listed,
				moving ? undefined : trigger === workspaceChip ? state.draft?.workspaceId : owner?.workspaceId,
				pick,
			),
		);
	fill();
	// 插件编排输入框时可能没放工作区按钮（ui/kernel/slots.js），菜单改为贴着输入框打开。
	const anchor = trigger.getClientRects().length ? trigger : by("composer");
	showMenu(workspaceMenu, anchor);
	// 第一次打开时发行版还没读到，读完菜单仍开着就补上 WSL 项。
	void refreshWslDistros().then((changed) => {
		if (changed && workspaceMenu.matches(":popover-open")) fill();
	});
	// 与标签左对齐，菜单不伸进侧栏。
	const left = anchor.getBoundingClientRect().left;
	workspaceMenu.style.left = `${Math.max(6, Math.min(innerWidth - workspaceMenu.offsetWidth - 6, left))}px`;
}
workspaceChip.addEventListener("click", () => {
	if (workspaceMenu.matches(":popover-open")) workspaceMenu.hidePopover();
	else openWorkspaceMenu(false);
});
const addMenu = by("composer-add-menu");
const addTrigger = by("composer-add");
addMenu.addEventListener("keydown", menuNavigation);
addTrigger.addEventListener("keydown", (event) => {
	if (event.key === "ArrowDown") {
		event.preventDefault();
		addMenu.showPopover({ source: addTrigger });
	}
});
addMenu.addEventListener("click", (event) => {
	const item = event.target.closest("button");
	// 插件条目自己处理选中（ui/kernel/slots.js）。
	if (!item || item.dataset.plugin) return;
	addMenu.hidePopover();
	addTrigger.focus({ preventScroll: true });
	void action(async () => {
		if (item.id === "composer-local-extensions") return automationSettings.openExtensions(addTrigger);
		if (item.id === "composer-workspace") {
			const moving = movable();
			return moving ? openWorkspaceMenu(false, addTrigger, moving) : switchWorkspace(undefined, false);
		}
		if (item.id === "composer-add-folder") {
			const added = await ui.addWorkspaceFolder({ session });
			if (added) toast("已添加，下一条消息起 AI 就能读写它。");
			return;
		}
		const id = session || (await ui.chooseWorkspace());
		if (!id) return;
		if (item.id === "file") return ui.chooseFile(id);
		if (item.id === "paste-clipboard-image") return ui.pasteClipboardImage(id);
		if (session !== id) {
			const next = await ui.state();
			if (next.selected !== id) return;
			update(next);
		}
		workspacePanel.browseFiles(id, addTrigger);
	})();
});
let creatingSession = false;
by("new-session").addEventListener(
	"click",
	action(async () => {
		// 空白草稿不另开新草稿；伙伴草稿除外，「新建会话」要得到普通草稿。
		const blank = state?.draft && !state.draft.partner && !by("prompt").value && !state.draft.attachments?.length;
		if (creatingSession) return;
		creatingSession = true;
		// 选中群时会话区按没有选中会话处理：「新建会话」离开群聊回到首页的新对话。
		const leaving = Boolean(state?.group);
		try {
			await goToConversation(() =>
				leaving ? ui.selectSession("") : session && !blank ? ui.newSession(session) : undefined,
			);
			// 离开群聊时首页在状态推送后才显示，下一帧再聚焦输入框。
			if (leaving) requestAnimationFrame(() => by("prompt").focus());
			else if (!session || blank) by("prompt").focus();
		} finally {
			creatingSession = false;
		}
	}),
);

/** 压缩当前会话的上下文，压缩中再次触发则取消。详情卡按钮与「上下文已满」提示共用。 */
const compactCurrentContext = action(async () => {
	const target = session;
	if (state?.compacting) return ui.cancelCompaction(target);
	const changed = await ui.compactContext(target);
	toast(changed ? "已压缩上下文，后续以摘要续接。" : "没有尚未压缩的对话。");
	const timeline = timelines.get(target);
	if (timeline) invalidateHistory(timeline);
	if (target !== session) return;
	void reloadHistory(target);
	void refreshContextUsage();
});
by("context-compact").addEventListener("click", compactCurrentContext);
by("plan-mode").addEventListener(
	"click",
	action(() => ui.setPlanMode(session, !state?.planMode)),
);
by("goal-mode").addEventListener(
	"click",
	action(() => ui.setGoalMode(session, !state?.goal?.draft)),
);
by("prompt").addEventListener("input", () => {
	syncSend();
	// 首个状态推送前还不知道是哪个会话，不记。
	if (session !== undefined) keepDraft(session, by("prompt").value, true);
});

/**
 * 把 Main 接受的请求放进时间线：排队的消息由队列栏显示，直接提交的立即出现在会话区。
 * @param {string} selected 发出消息的会话
 * @param {object} record 运行时请求记录，或 {queued: 排队消息 ID}
 * @returns {void}
 */
function showAccepted(selected, record) {
	if (record.queued) return;
	const { requests } = timelineFor(selected);
	const current = requests.get(record.requestId);
	requests.set(record.requestId, {
		...record,
		...current,
		input: record.input,
		file: record.file,
		attachments: record.attachments,
		steps: current?.steps ?? [],
	});
	if (session === selected) renderRequests(true);
}
/**
 * 发送输入框里的文字（发送键与插件的 submit 共用）。没有工作区或模型时转去选择或设置，不算受理。
 * 运行中发送默认直接插进正在进行的回复，能不能插由 Main 判断。
 * @param {boolean} [later] 排到下一轮，不插话
 * @returns {Promise<boolean>} 已提交或已排队为 true；没发出（空输入、转去配置、发送失败）为 false
 */
async function sendPrompt(later = false) {
	const selected = session;
	const prompt = by("prompt");
	const text = prompt.value;
	if ((!text.trim() && !draftFiles().length) || firstSending.has(selected)) return false;
	// 还没有工作区：先在工作区标签处选，选定后接着发送这条消息。
	if (!selected) {
		openWorkspaceMenu(true);
		return false;
	}
	if (!model) {
		if (state?.modelSettings && !state.modelSettings.keyUnavailable)
			picker.showPopover({ source: by("model-picker-open") });
		else openModelSettings(by("send"), true);
		return false;
	}
	// 首条消息受理前还留在输入框里，迟到的识别结果不能再往里写，否则发完会剩下半句草稿。
	promptInsert.stop();
	// 受理前这段文字仍记在本会话名下，没受理就退出也不丢。
	keepDraft(selected, text);
	const first = state?.draft?.id === selected;
	if (first) firstSending.add(selected);
	else prompt.value = "";
	prompt.focus({ preventScroll: true });
	syncSend();
	const timeline = timelineFor(selected);
	timeline.submitting++;
	const skill = draftSkills.get(selected);
	const agent = draftAgents.get(selected);
	try {
		const options = { ...(agent && { agent: agent.name }), ...(later && { later: true }) };
		const record = await ui.submit(selected, text, first, skill?.id, Object.keys(options).length ? options : undefined);
		if (draftSkills.get(selected) === skill) draftSkills.delete(selected);
		if (draftAgents.get(selected) === agent) draftAgents.delete(selected);
		if (selected === session) renderDraftSkill();
		if (first) {
			if (session === selected && prompt.value === text) prompt.value = "";
			else if (session !== selected && drafts.get(selected) === text) drafts.delete(selected);
		}
		// 本机草稿与这个会话输入框里现在的文字一致：已清空就删除，发送期间又打的字（哪怕与刚发的相同）留着。
		const left = session === selected ? prompt.value : (drafts.get(selected) ?? "");
		if (left.trim()) keepDraft(selected, left);
		else storedDrafts.clear(draftKey(selected));
		showAccepted(selected, record);
		return true;
	} catch (error) {
		if (session === selected && !prompt.value) {
			prompt.value = text;
			keepDraft(selected, text);
		}
		if (session === selected) {
			syncSend();
			throw error;
		}
		if (!drafts.get(selected)) {
			drafts.set(selected, text);
			keepDraft(selected, text);
		}
		return false;
	} finally {
		firstSending.delete(selected);
		timeline.submitting--;
		pruneTimelines();
		if (selected === session) syncSend();
	}
}
by("send").addEventListener(
	"click",
	action(async () => {
		if (by("send").dataset.state !== "stop") {
			await sendPrompt();
			return;
		}
		const run = cancellableRun();
		if (run) await ui.cancel(session, run.requestId, run.runId);
	}),
);
renderRequests();
syncSend();
// 内核动作建好后、首个状态推送前激活插件；插件只经 ctx 使用这些能力（目标未登记时 openSettings/openPage 返回 false）。
window.flowerPlugins.activate({
	state: () => state,
	host: ui,
	actions: Object.freeze({
		openSession: (id) => action(() => goToConversation(() => (id === session ? undefined : ui.selectSession(id))))(),
		newSession: () => by("new-session").click(),
		openSettings: (id) => management.show(id),
		openPage: (id) => management.show(id),
		openPanel: (id, context) => workspacePanel.open(id, context),
		/**
		 * 在当前会话提交一段文字，与用户发送相同（运行中直接插话，不能插话时排队）。输入框里有用户没发的内容、没有工作区或模型、
		 * 首条消息正在发出时不提交，也不替用户转去选择或设置。
		 * @param {string} text 要提交的文字 @returns {Promise<boolean>} 已提交、已插话或已排队为 true
		 */
		async submit(text) {
			const prompt = by("prompt");
			// 用户已有没发的文字或附件时不提交（附件会随这条消息一起发出）。
			if (prompt.value.trim() || draftFiles().length || !String(text ?? "").trim()) return false;
			// 与发送键的可用条件一致：工作台就绪、推理强度不在保存中。
			if (!session || !model || !state?.ready || effortSaving || firstSending.has(session)) return false;
			prompt.value = String(text);
			prompt.dispatchEvent(new Event("input", { bubbles: true }));
			try {
				return await sendPrompt();
			} catch (error) {
				toast(modelError(error, "操作未完成"), { tone: "error" });
				return false;
			}
		},
		cancelRun: (sessionId, requestId, runId) => void action(() => ui.cancel(sessionId, requestId, runId))(),
		appendPrompt: (text) => appendPrompt(text),
		insertPrompt: () => promptInsert.open(),
	}),
	components: Object.freeze({
		element: flowerUI.element,
		button: flowerUI.button,
		icon: flowerUI.icon,
		toggle: flowerUI.toggle,
		heading: flowerUI.heading,
		group: flowerUI.group,
		row: flowerUI.row,
		/**
		 * 操作结果的状态行（读屏会读出），没有内容时不占位。
		 * @returns {{node: HTMLElement, show: (text: string, tone?: "error") => void}} 状态行与更新方法，tone 为 "error" 时显示为错误
		 */
		feedback() {
			const node = flowerUI.element("p", "feedback");
			node.setAttribute("role", "status");
			return {
				node,
				show: (text, tone) => flowerUI.feedback(node, String(text ?? ""), tone === "error" ? "error" : "neutral"),
			};
		},
		confirm: confirmAction,
		choose: chooseAction,
		toast,
	}),
});
// 外部插件异步加载（入口模块经插件协议读取），加载完再核对皮肤快照；不阻塞工作台。
void window.flowerExternal.start({ toast });
const unsubscribe = ui.subscribe((message) => {
	window.flowerPlugins.emit("push", message);
	if (message.kind === "state") update(message.state);
	else if (message.kind === "desktop-update") syncUpdate(message.update);
	else if (message.kind === "open-update") management.show("update");
	else if (message.kind === "update-ready" && management.current() !== "update") {
		const ready = message.returning
			? `稳定版 ${message.version} 已备好，重启后装回。`
			: `${window.flowerBrand.name} ${message.version} 已下载，可以安装了。`;
		toast(ready, {
			action: { label: "查看更新", run: () => management.show("update") },
		});
	} else if (message.kind === "graphics-off") {
		toast("这台电脑的显卡画不出窗口，已改用 CPU 绘制，功能不受影响。", {
			action: { label: "查看设置", run: () => management.show("diagnostics") },
		});
	} else if (message.kind === "native-panel") workspacePanel.receiveNative(message);
	else if (message.kind === "automation-changed") {
		workspacePanel.refreshTasks();
		automationSettings.refresh();
	} else if (message.kind === "theme-mode") {
		window.flowerTheme.save({ ...window.flowerTheme.saved, mode: message.mode });
	} else if (message.kind === "app-plugin") {
		// 对话里确认过的启停，与插件页的开关走同一路径；结果由主进程看自己的记录有没有变。
		void window.flowerPlugins.setEnabled(message.id, message.enabled);
	} else if (message.kind === "memory-changed") {
		memorySettings.changed();
		void refreshContextUsage();
	} else if (message.kind === "partners-changed") {
		partnerSettings.changed();
		// 计划行写执行者的名字与头像：伙伴改名、删除后重画（紧随的状态推送先到，重画时已是新的伙伴列表）。
		automationSettings.refresh();
	} else if (message.kind === "event") receive(message.event);
	else if (message.kind === "reasoning") receiveReasoning(message);
	else if (message.kind === "model-retry") receiveRetry(message);
	else if (message.kind === "usage") receiveUsage(message);
	else if (message.kind === "tool-output") receiveToolOutput(message);
	else if (message.kind === "history-changed") historyChanged(message.session);
	else if (message.kind === "job-output") message.session === session && jobBar.output(message.id, message.tail);
	else if (message.kind === "tool-review") receiveToolReview(message);
	else if (message.kind === "reply-menu" && menuSelection) {
		const text = menuSelection;
		menuSelection = undefined;
		if (message.choice === "quote") quoteIntoPrompt(text);
		else if (message.choice === "side") void sideChat.open(text);
		else if (message.choice?.startsWith("plugin:")) window.flowerEntries.run(message.choice.slice("plugin:".length));
	} else if (message.kind === "notice") {
		const title = message.session !== session && state?.sessions.find(({ id }) => id === message.session)?.title;
		toast(title ? `${title}：${message.text}` : message.text, { tone: message.tone });
	}
	// 点击系统通知后回到对应会话，与侧栏点击走同一路径。
	else if (message.kind === "focus-session") {
		// 群聊的提醒点开回到这个群。
		if (state?.groups?.some(({ id }) => id === message.id)) {
			if (management.current() || state.group?.id !== message.id)
				void action(() =>
					goToConversation(() => (state.group?.id === message.id ? undefined : ui.selectGroup(message.id))),
				)();
		} else if (management.current() || message.id !== session)
			void action(() => goToConversation(() => (message.id === session ? undefined : ui.selectSession(message.id))))();
	}
});
window.addEventListener("unload", unsubscribe, { once: true });
