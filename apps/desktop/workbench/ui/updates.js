/**
 * 应用更新：设置里的更新页、侧栏底部的提醒卡、顶栏进度徽标与更新日志弹窗。四处共用同一份更新状态。
 * 更新日志由 Main 按渠道合并好交来（见 changelog.mjs），这里只负责显示，内容一律当文字处理。
 */
window.flowerUpdates = (() => {
	const by = (id) => document.getElementById(id);
	const { element, feedback, softScroll } = window.flowerUI;
	const descriptions = {
		unavailable: `当前是旧版便携应用。请改用最新版 ${window.flowerBrand.product} 启动器，原有工作台资料会继续使用。`,
		idle: "应用会在后台检查并下载更新。",
		checking: "正在检查更新…",
		downloading: "正在后台下载更新。你可以继续使用工作台。",
		ready: "更新已就绪。你可以选择何时安装。",
		error: "更新失败，请重试。",
		installing: "正在安装更新…",
	};
	const trackNames = { stable: "稳定版", beta: "测试版" };
	// 手动安装的 Mac 包没有自动更新，只能从这里下载新版本。
	const downloadPage = "https://github.com/SilentFlower/flower/releases";
	const megabytes = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 });
	const clock = new Intl.DateTimeFormat("zh-CN", {
		month: "numeric",
		day: "numeric",
		hour: "2-digit",
		minute: "2-digit",
	});
	const noticeKey = "flower.desktop.update.notice";
	const dismissedKey = "flower.desktop.update.dismissed";
	/** 更新页里新版本先露出几条要点，更新记录先列几版。 */
	const highlightCount = 3;
	const historyCount = 5;

	const report = (error) =>
		error?.message?.replace(/^Error invoking remote method '[^']+': Error: /, "") ?? "操作未完成。";
	const showText = (node, value) => {
		if (node.textContent !== value) node.textContent = value;
	};
	/** 「2026-12-28」写成「2026 年 12 月 28 日」。@param {string} [date] 日期 @returns {string} 文字，没有日期时为空 */
	const dateText = (date) => (date ? date.replace(/^(\d+)-0?(\d+)-0?(\d+)$/, "$1 年 $2 月 $3 日") : "");
	const betaTag = () => element("span", "update-tag", "测试版");

	/**
	 * 分组的更新内容。
	 * @param {{title: string, items: {title?: string, text: string}[]}[]} groups 分组
	 * @returns {HTMLElement[]} 各分组
	 */
	function groupViews(groups) {
		return groups.map(({ title, items }) => {
			const section = element("section", "changelog-group");
			section.dataset.kind = { 新功能: "added", 改进: "changed", 修复: "fixed", 仅测试版: "beta" }[title] ?? "other";
			const list = element("ul", "changelog-items");
			list.append(
				...items.map((item) => {
					const row = element("li");
					if (item.title) row.append(element("strong", "", item.title));
					row.append(element("span", "", item.text));
					return row;
				}),
			);
			section.append(element("h3", "changelog-kind", title), list);
			return section;
		});
	}

	/** 前几条要点，跨分组取。@param {object[]} groups 分组 @returns {object[]} 只含前几条的分组 */
	function highlights(groups) {
		let left = highlightCount;
		return groups
			.map(({ title, items }) => {
				const kept = items.slice(0, left);
				left -= kept.length;
				return { title, items: kept };
			})
			.filter(({ items }) => items.length);
	}

	/** 一个版本的一句概括：各条短标题，没有短标题时取第一条。@param {object[]} groups 分组 @returns {string} 概括 */
	function summary(groups) {
		const items = groups.flatMap(({ items }) => items);
		const titles = [...new Set(items.map(({ title }) => title).filter(Boolean))];
		return titles.length ? titles.join("、") : (items[0]?.text ?? "没有写更新说明");
	}

	const stored = (key) => {
		try {
			return window.localStorage.getItem(key);
		} catch {
			return null;
		}
	};
	const store = (key, value) => {
		try {
			if (value === undefined) window.localStorage.removeItem(key);
			else window.localStorage.setItem(key, value);
		} catch {
			// 存不下时本次会话照常提醒，只是下次启动不记得。
		}
	};
	const notice = () => {
		try {
			return JSON.parse(stored(noticeKey) ?? "null");
		} catch {
			return null;
		}
	};

	/**
	 * 接上页面里的更新控件。
	 * @param {{ui: object, confirm: (title: string, detail: string, apply: string) => Promise<boolean>}} options 桥接接口与确认框
	 * @returns {(state: object) => void} 收到新的更新状态时调用
	 */
	function mount({ ui, confirm }) {
		const panel = by("desktop-update");
		const badge = by("desktop-update-ready");
		const badgeLabel = by("desktop-update-label");
		const miniProgress = by("desktop-update-mini-progress");
		const title = by("desktop-update-title");
		const status = by("desktop-update-feedback");
		const candidate = by("desktop-update-candidate");
		const transfer = by("desktop-update-transfer");
		const progress = by("desktop-update-progress");
		const scheduleNote = by("desktop-update-schedule-note");
		const check = by("desktop-update-check");
		const download = by("desktop-update-download");
		const schedule = by("desktop-update-schedule");
		const restart = by("desktop-update-restart");
		const back = by("desktop-update-return");
		const trackGroup = by("desktop-update-track");
		const trackInputs = [...trackGroup.querySelectorAll("input")];
		const historyGroup = by("desktop-update-history");
		const historyMore = by("desktop-update-history-more");
		const reminder = by("update-reminder");
		const reminderProgress = by("update-reminder-progress");
		const reminderNotes = by("update-reminder-notes");
		const reminderAction = by("update-reminder-action");
		const notesDialog = by("update-notes-dialog");
		const notesBody = by("update-notes-body");
		const notesVersions = by("update-notes-versions");
		const notesAction = by("update-notes-action");
		let state;
		let pending = false;
		let actionError = "";
		// 手动检查至少显示这么久「正在检查…」：多数检查一两百毫秒就回来，按钮一闪而过看不出查过没有。
		const checkShown = 600;
		let manualCheck = false;
		// 上一次查完的说明。重新检查期间原样留着，卡片的高度不变，下面的内容不会上下跳。
		let lastResult;
		/** 当前版本、新版本、渠道变了或收到线上日志才重取更新日志；取到之前页面不显示要点与记录。 */
		let logKey;
		let log;
		let historyOpen = false;
		let notesOpener;
		/** 日志弹窗正在看可更新到的新版本，而不是历史或刚更新完的内容。 */
		let notesPending = false;
		softScroll(notesBody);

		/** 更新页用的日志，状态没变时不重取。@returns {void} */
		function refreshLog() {
			const { currentVersion, version, track, log: revision } = state;
			const key = [currentVersion, version, track, revision].join("|");
			if (key === logKey) return;
			logKey = key;
			void ui.desktopChangelog().then(
				(view) => {
					if (logKey !== key) return;
					// 每次检查都会重取日志：内容没变就不重画，免得闪一下，也不丢焦点。
					if (JSON.stringify(view) === JSON.stringify(log)) return;
					log = view;
					renderLog();
				},
				() => {
					// 取不到时不显示要点与记录；点「查看更新内容」会说明原因并可重试。
					if (logKey === key) logKey = undefined;
				},
			);
		}

		/** 新版本要点、两个渠道的最新版本与更新记录。@returns {void} */
		function renderLog() {
			by("desktop-update-notes").replaceChildren(...groupViews(highlights(log?.pending?.groups ?? [])));
			const total = (log?.pending?.groups ?? []).reduce((count, { items }) => count + items.length, 0);
			showText(by("desktop-update-notes-open"), total > highlightCount ? `查看全部 ${total} 条更新内容` : "查看更新内容");
			for (const input of trackInputs) {
				const latest = log?.latest?.[input.value];
				showText(input.parentElement.querySelector(".update-track-latest"), latest ? `最新 ${latest}` : "");
			}
			const history = log?.history ?? [];
			historyGroup.hidden = !history.length;
			historyMore.hidden = historyOpen || history.length <= historyCount;
			by("desktop-update-history-list").replaceChildren(
				...history.slice(0, historyOpen ? undefined : historyCount).map(({ version, label, date, beta, groups }) => {
					const row = element("button", "update-history-row");
					row.type = "button";
					row.setAttribute("aria-haspopup", "dialog");
					const name = element("span", "update-history-version");
					name.append(element("strong", "", label), ...(beta ? [betaTag()] : []));
					row.append(
						name,
						element("span", "update-history-summary", summary(groups)),
						element("small", "update-history-date", dateText(date)),
					);
					row.addEventListener("click", () => openNotes({ version, label }, row));
					return row;
				}),
			);
		}

		/**
		 * 按更新阶段画提醒卡。关闭按「阶段:版本」记录，关掉下载提醒不影响之后的就绪提醒。
		 * @param {number} [percent] 下载百分比，未知时为空
		 * @param {boolean} preparing 字节已收齐、正在校验准备
		 * @returns {void}
		 */
		function renderReminder(percent, preparing) {
			const {
				phase,
				currentVersion,
				currentLabel,
				version,
				label,
				notes,
				scheduled,
				canRestart,
				installPolicy,
				error,
				returning,
			} = state ?? {};
			const found = Boolean(version);
			// 重启后更新服务不再保留这一版的说明，也不知道是从哪一版更新来的，就绪时先存下。
			if (phase === "ready" && found && !returning && notice()?.version !== version)
				store(noticeKey, JSON.stringify({ version, notes: notes ?? "", from: currentVersion }));
			const saved = notice();
			const mode =
				found && phase === "ready"
					? "ready"
					: found && phase === "downloading"
						? "downloading"
						: found && phase === "error"
							? "interrupted"
							: saved?.version && saved.version === currentVersion
								? "updated"
								: "";
			const show = Boolean(mode) && (mode === "updated" || stored(dismissedKey) !== `${mode}:${version}`);
			reminder.hidden = !show;
			if (!show) return;
			reminder.dataset.mode = mode;
			const nativeExit = installPolicy === "on-exit";
			const titles = {
				downloading: returning ? `正在下载稳定版 ${label}` : `发现新版本 ${label}`,
				interrupted: returning ? `稳定版 ${label} 下载中断` : `新版本 ${label} 下载中断`,
				ready: returning ? `稳定版 ${label} 已备好` : `新版本 ${label} 已就绪`,
				updated: `已更新到 ${currentLabel}`,
			};
			const details = {
				downloading: preparing
					? "下载完成，正在准备安装…"
					: percent === undefined
						? "正在后台下载，可以继续使用"
						: `正在后台下载 ${percent}%`,
				interrupted: actionError || error || "请检查网络后重试",
				// 上次安装失败时，更新服务带着失败原因重新进入就绪，先说明原因再提示重启。
				ready:
					actionError ||
					error ||
					(nativeExit
						? "退出应用后自动安装"
						: canRestart === false
							? `任务结束后即可重启${returning ? "装回" : "更新"}`
							: returning
								? "重启后装回稳定版"
								: scheduled
									? "已安排退出时更新，也可以现在重启"
									: "重启以应用更新"),
				updated: "新版本已经可以使用",
			};
			showText(by("update-reminder-title"), titles[mode]);
			// 装回的是以前的版本，没有新内容可看。
			reminderNotes.hidden = returning === true;
			const detail = by("update-reminder-detail");
			showText(detail, details[mode]);
			detail.dataset.tone = mode === "interrupted" || (mode === "ready" && (actionError || error)) ? "error" : "neutral";
			reminderProgress.hidden = mode !== "downloading";
			if (mode === "downloading") {
				if (percent === undefined || preparing) reminderProgress.removeAttribute("value");
				else reminderProgress.value = percent;
			}
			// 就绪时立即重启，中断时重试；下载中与已更新没有操作。
			reminderAction.hidden = !(mode === "interrupted" || (mode === "ready" && !nativeExit));
			showText(reminderAction, mode === "interrupted" ? "重试" : "立即重启");
			reminderAction.disabled = pending || (mode === "ready" && canRestart === false);
		}

		/** 日志弹窗里的「立即重启」：只在看可更新到的新版本、且已就绪时给。@returns {void} */
		function renderNotesAction() {
			const { phase, canRestart, installPolicy } = state ?? {};
			notesAction.hidden = !notesPending || phase !== "ready" || installPolicy === "on-exit";
			notesAction.disabled = pending || canRestart === false;
		}

		/**
		 * 打开更新日志。
		 * @param {{version?: string, label?: string, updated?: boolean}} what version 为历史里的一版，label 是它给人看的写法；updated 为刚更新完，看从上一版到现在的改动；都不给时看可更新到的新版本
		 * @param {HTMLElement} opener 关闭后焦点回到这里
		 * @returns {void}
		 */
		function openNotes(what, opener) {
			notesOpener = opener;
			notesPending = !what.version && !what.updated;
			renderNotesAction();
			const name = window.flowerBrand.name;
			showText(by("update-notes-title"), what.version ? `${name} ${what.label}` : "更新内容");
			by("update-notes-meta").replaceChildren();
			notesVersions.hidden = true;
			notesBody.replaceChildren(element("p", "changelog-empty", "正在读取更新日志…"));
			if (!notesDialog.open) notesDialog.showModal();
			const saved = what.updated ? notice() : undefined;
			void ui
				.desktopChangelog(saved && { since: saved.from ?? state.currentVersion, notes: saved.notes })
				.then((view) => showNotes(what, view))
				.catch((error) => {
					const retry = element("button", "button secondary", "重试");
					retry.type = "button";
					retry.addEventListener("click", () => openNotes(what, opener));
					const box = element("div", "changelog-empty");
					box.append(element("p", "", report(error)), retry);
					notesBody.replaceChildren(box);
				});
		}

		/** 画出取到的日志。@param {object} what 看哪一版，同 openNotes @param {object} view Main 合并好的日志 @returns {void} */
		function showNotes(what, view) {
			const name = window.flowerBrand.name;
			const meta = by("update-notes-meta");
			const single = (release) => {
				showText(by("update-notes-title"), `${name} ${release.label}`);
				meta.replaceChildren(...(release.beta ? [betaTag()] : []), dateText(release.date));
			};
			const body = (groups) => {
				notesBody.replaceChildren(
					...(groups.length ? groupViews(groups) : [element("p", "changelog-empty", "这个版本没有写更新说明。")]),
				);
				notesBody.scrollTop = 0;
			};
			const range = what.version ? undefined : what.updated ? view.updated : view.pending;
			const releases = range?.releases ?? [];
			if (releases.length < 2) {
				const release = releases[0] ??
					view.history.find(({ version }) => version === (what.version ?? state.currentVersion)) ?? {
						label: what.label ?? state.currentLabel,
						groups: [],
					};
				single(release);
				body(range?.groups ?? release.groups);
				return;
			}
			// 跳过几版时先看合并后的全部，也能只看其中一版。
			const choose = (button, show) => {
				for (const other of notesVersions.children) other.setAttribute("aria-pressed", String(other === button));
				show();
			};
			const choice = (label, show) => {
				const button = element("button", "changelog-version", label);
				button.type = "button";
				button.addEventListener("click", () => choose(button, show));
				return button;
			};
			const all = () => {
				showText(by("update-notes-title"), `${name} ${range.to}`);
				meta.replaceChildren(`从 ${range.from} 起，合并 ${releases.length} 个版本的更新`);
				body(range.groups);
			};
			notesVersions.replaceChildren(
				choice("全部", all),
				...releases.map((release) =>
					choice(release.label, () => {
						single(release);
						body(release.groups);
					}),
				),
			);
			notesVersions.hidden = false;
			choose(notesVersions.firstElementChild, all);
		}

		/** 没有要装的更新时，说清现在是哪一版、和所选渠道差在哪。@returns {string} 说明 */
		function standing() {
			const { track, ahead, beta, currentLabel, tracks } = state;
			if (ahead && track === "stable" && tracks)
				return `现在仍是${beta ? "测试版 " : " "}${currentLabel}，稳定版是 ${ahead}。稳定版追上后会自动更新，也可以现在就装回。`;
			if (ahead)
				return `这一版比${trackNames[track]}的 ${ahead} 新，先继续用；${trackNames[track]}出了更高的版本会自动换过去。`;
			return tracks ? `当前已是最新的${trackNames[track]}。` : "当前已是最新版本。";
		}

		/** 状态说明，按优先级取第一条。@param {boolean} preparing 字节已收齐 @returns {string} 说明 */
		function message(preparing) {
			const { phase, error, track, installPolicy, managed, returning, label } = state;
			// 换版没成又回到这一版：只写启动器留下的原因看不出现在是哪一版，后面接着说清楚。
			if (error && !actionError && phase === "current") return `上次换版没成功：${error}${standing()}`;
			if (actionError || error) return actionError || error;
			if (phase === "unavailable" && installPolicy === "on-exit")
				return "这个安装包不会自动更新。新版本请到下载页面获取，下载后替换原来的应用。";
			// 企业版没有配置更新地址：不检查更新，新版本由管理员发布。
			if (phase === "unavailable" && managed) return "新版本由管理员发布，这里不检查更新。";
			if (preparing) return "下载完成，正在准备安装…";
			if (phase === "unpublished") return track === "beta" ? "测试版还没有发布。" : "当前频道尚未发布更新。";
			if (phase === "current") return standing();
			if (returning && phase === "downloading") return `正在后台下载稳定版 ${label}。你可以继续使用工作台。`;
			if (returning && phase === "ready") return `稳定版 ${label} 已备好，重启后装回。不重启就继续用这一版。`;
			if (returning && phase === "installing") return "正在装回稳定版…";
			return descriptions[phase] ?? "正在读取更新状态…";
		}

		function render() {
			const {
				phase,
				currentLabel,
				version,
				channel,
				received,
				size,
				scheduled,
				canRestart,
				error,
				installPolicy,
				base,
				returning,
			} = state ?? {};
			const nativeExit = installPolicy === "on-exit";
			const manual = nativeExit && phase === "unavailable";
			const ready = phase === "ready";
			const downloading = phase === "downloading";
			const interrupted = phase === "error" && Boolean(version);
			const knownSize = Number.isFinite(received) && Number.isFinite(size) && size > 0;
			const percent = knownSize ? Math.floor((100 * Math.min(size, Math.max(0, received))) / size) : undefined;
			// 字节收齐后仍须校验和准备安装，只有 ready 才能向用户提供安装操作。
			const preparing = downloading && percent === 100;
			// 装回稳定版走同样的下载与重启流程，只是说法不同。
			const noun = returning ? "稳定版" : "更新";
			const label = ready
				? returning
					? "稳定版已备好"
					: "更新就绪"
				: interrupted
					? `${returning ? "装回" : "更新"}中断`
					: preparing
						? `正在准备${noun}`
						: `正在下载${noun}`;
			badge.hidden = !(ready || downloading || interrupted);
			badge.dataset.phase = phase ?? "";
			showText(badgeLabel, downloading && !preparing && knownSize ? `下载${noun} ${percent}%` : label);
			badge.title = `${version ? `${window.flowerBrand.name} ${state.label} · ` : ""}${label}，查看应用更新`;
			miniProgress.hidden = !downloading;
			if (downloading) {
				for (const bar of [miniProgress, progress]) {
					if (percent === undefined) bar.removeAttribute("value");
					else bar.value = percent;
				}
			}
			// 「应用更新」导航按钮由插件登记生成，可能尚未登记或已停用，每次按 ID 现取。
			by("settings-update")?.classList.toggle("has-desktop-update", ready || downloading || interrupted);
			// 侧栏的版本号也在这里写：取到线上日志才知道是不是测试版，那时只有更新状态会变。
			for (const id of ["desktop-version", "sidebar-user-version"]) showText(by(id), currentLabel ?? "");
			by("theme-open").setAttribute(
				"aria-label",
				currentLabel ? `本机工作台，版本 ${currentLabel}，应用设置` : "本机工作台，应用设置",
			);
			by("desktop-version-beta").hidden = !state?.beta;
			renderReminder(percent, preparing);
			renderNotesAction();
			if (panel.hidden) return;

			showText(
				by("desktop-update-version"),
				currentLabel
					? `${window.flowerBrand.product} ${currentLabel}${channel === "qa" && !manual ? "（验收包）" : ""}`
					: "",
			);
			by("desktop-update-beta").hidden = !state?.beta;
			// 企业版有自己的版本号，写明用的是哪个开源版本；第几次打包只有排查问题时才用得上，见诊断。
			showText(by("desktop-update-base"), base ? `基于 ${base.split("-")[0]}` : "");
			const checking = phase === "checking" || manualCheck;
			const kept =
				phase === "checking" && !actionError && lastResult && lastResult.track === state.track
					? lastResult.text
					: undefined;
			const said = state ? (kept ?? message(preparing)) : "正在读取更新状态…";
			feedback(status, said, actionError || error ? "error" : "neutral");
			if (state && phase !== "checking")
				lastResult = phase === "current" || phase === "unpublished" ? { track: state.track, text: said } : undefined;
			panel.toggleAttribute("data-checking", phase === "checking");
			showText(
				by("desktop-update-checked"),
				state?.checkedAt && phase !== "installing" ? `上次检查：${clock.format(state.checkedAt)}` : "",
			);
			candidate.hidden = !version || returning === true;
			showText(by("desktop-update-release"), version ? `新版本 ${state.label}` : "");
			showText(
				by("desktop-update-release-meta"),
				[dateText(log?.pending?.releases[0]?.date), size && `${megabytes.format(size / 1048576)} MB`]
					.filter(Boolean)
					.join(" · "),
			);
			transfer.hidden = !downloading;
			if (downloading)
				showText(
					by("desktop-update-transfer-label"),
					knownSize ? `${megabytes.format(received / 1048576)} / ${megabytes.format(size / 1048576)} MiB · ${percent}%` : "",
				);
			check.hidden = (ready && (nativeExit || !error)) || phase === "installing" || phase === "unavailable";
			download.hidden = !manual;
			check.disabled = pending || !phase || phase === "checking" || downloading;
			check.textContent = checking
				? "正在检查…"
				: (error && phase !== "current") || phase === "error"
					? "重试"
					: "检查更新";
			back.hidden = !(
				state?.tracks &&
				state.track === "stable" &&
				state.ahead &&
				(phase === "current" || phase === "checking")
			);
			back.disabled = pending || phase !== "current";
			back.textContent = `装回稳定版 ${state?.ahead ?? ""}`;
			restart.hidden = !ready;
			restart.textContent = returning ? "重启并装回" : "立即重启更新";
			schedule.hidden = !ready || nativeExit || returning === true;
			schedule.disabled = pending;
			restart.disabled = pending || canRestart === false;
			schedule.textContent = scheduled ? "取消退出时更新" : "退出时更新";
			const reminders = [
				nativeExit
					? "正常退出应用后将自动安装。"
					: scheduled &&
						(state.trayAvailable
							? `在系统托盘中右键选择「退出 ${window.flowerBrand.product}」后安装。`
							: "已安排在你退出应用时安装。"),
				canRestart === false && `工作台有任务正在处理，结束后${returning ? "才能重启装回" : "可立即重启更新"}。`,
			].filter(Boolean);
			scheduleNote.hidden = !ready || !reminders.length;
			showText(scheduleNote, reminders.join(" "));
			trackGroup.hidden = !state?.tracks || phase === "unavailable";
			for (const input of trackInputs) {
				input.checked = input.value === state?.track;
				input.disabled = pending || phase === "installing";
			}
			const active = document.activeElement;
			if ([check, schedule, restart, back].includes(active) && active.hidden) title.focus();
			if (state) refreshLog();
		}

		function sync(next) {
			if (!next?.phase) return;
			state = next;
			render();
		}

		async function run(action) {
			if (pending) return;
			pending = true;
			actionError = "";
			const previous = state;
			render();
			try {
				const result = await action();
				// 命令发出之后的主进程通知可能更新了进度或任务状态，优先采用通知。
				if (state === previous) sync(result);
			} catch (error) {
				actionError = report(error);
			} finally {
				pending = false;
				render();
			}
		}

		/** 装回稳定版会怎样。@param {string} version 稳定版的版本 @returns {string} 说明 */
		function returnEffects(version) {
			// 0.1.33 及更早的 Mac 版从系统钥匙串读密钥，读不了后来改存的本机密钥文件。
			const keys =
				window.flower?.platform === "darwin" && /^0\.1\.([0-2]?\d|3[0-3])(-|$)/.test(version)
					? "这台 Mac 装回后要重新登录，自己填的模型 Key 和 MCP 密钥也要重填。"
					: "";
			return `对话、设置和文件都保留，测试版才有的功能会消失。${keys}下载好以后，由你选什么时候重启。`;
		}

		/** 切换渠道，先说明会怎样，取消时选项退回原处。@param {"stable" | "beta"} track 渠道 @returns {Promise<void>} */
		async function changeTrack(track) {
			const { stable, behind } = log?.latest ?? {};
			// 用着更新的测试版时，只换更新来源、程序不变，会被当成没切成功：确认后直接开始装回。
			const returning = track === "stable" && behind === true;
			const accepted = returning
				? await confirm(`换回稳定版 ${stable}？`, returnEffects(stable), "换回稳定版")
				: track === "stable" ||
					(await confirm(
						"换到测试版？",
						"测试版更新更勤，能先用上新功能，也可能遇到问题。随时可以换回稳定版，对话、设置和文件都保留。",
						"换到测试版",
					));
			if (accepted) await run(() => ui.setUpdateTrack(track, returning));
			else render();
		}

		/** 重试上次没做成的：装回稳定版时接着装回，其余重新检查。@returns {Promise<object>} 状态 */
		const retry = () => (state?.returning ? ui.returnToStable() : ui.checkDesktopUpdate());

		/** 装回稳定版：先说明会怎样，确认后在后台下载，由用户再点重启。@returns {Promise<void>} */
		async function goBack() {
			const { ahead } = state;
			if (await confirm(`装回稳定版 ${ahead}？`, returnEffects(ahead), "装回稳定版")) await run(() => ui.returnToStable());
		}

		panel.addEventListener("managemententer", () => {
			actionError = "";
			historyOpen = false;
			render();
			if (log) renderLog();
			if (!state) void run(() => ui.desktopUpdateState());
		});
		badge.addEventListener("click", () => window.flowerManagement.show("update", badge));
		reminderAction.addEventListener(
			"click",
			() => void run(() => (reminder.dataset.mode === "interrupted" ? retry() : ui.restartDesktopUpdate())),
		);
		reminderNotes.addEventListener("click", () =>
			openNotes({ updated: reminder.dataset.mode === "updated" }, reminderNotes),
		);
		by("desktop-update-notes-open").addEventListener("click", (event) => openNotes({}, event.currentTarget));
		historyMore.addEventListener("click", () => {
			historyOpen = true;
			renderLog();
			by("desktop-update-history-list").children[historyCount]?.focus();
		});
		for (const input of trackInputs) input.addEventListener("change", () => void changeTrack(input.value));
		notesDialog.addEventListener("close", () => {
			if (notesOpener?.isConnected && notesOpener.checkVisibility()) notesOpener.focus({ preventScroll: true });
		});
		notesAction.addEventListener("click", () => {
			notesDialog.close();
			void run(() => ui.restartDesktopUpdate());
		});
		// 关闭只针对这一版的这一阶段，顶部徽标仍在；「已更新到」看过即清除。
		by("update-reminder-close").addEventListener("click", () => {
			if (reminder.dataset.mode === "updated") store(noticeKey);
			else store(dismissedKey, `${reminder.dataset.mode}:${state?.version}`);
			reminder.hidden = true;
			// 企业要求登录时设置行并进了员工行（#theme-open 隐藏），焦点落到员工行。
			(by("theme-open").hidden ? by("sidebar-user") : by("theme-open")).focus({ preventScroll: true });
		});
		check.addEventListener("click", async () => {
			manualCheck = true;
			await run(async () => {
				const [result] = await Promise.all([retry(), new Promise((resolve) => setTimeout(resolve, checkShown))]);
				return result;
			});
			manualCheck = false;
			render();
		});
		download.addEventListener("click", () => void run(() => ui.openReplyLink(downloadPage)));
		restart.addEventListener("click", () => void run(() => ui.restartDesktopUpdate()));
		back.addEventListener("click", () => void goBack());
		schedule.addEventListener("click", () => void run(() => ui.scheduleDesktopUpdate(!state?.scheduled)));
		return sync;
	}
	return { mount };
})();
