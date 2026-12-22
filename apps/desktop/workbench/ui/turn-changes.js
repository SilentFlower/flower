window.flowerTurnChanges = (() => {
	const { button, element, feedback, icon } = window.flowerUI;
	const ongoing = new Set(["queued", "running", "cancelling"]);
	const descriptions = {
		ready: "新建 · 可撤销",
		changed: "已变化 · 已保留",
		missing: "原位置已无此文件",
		undone: "已撤销",
		legacy: "旧记录 · 无撤销依据",
		irreversible: "已修改 · 超过 10 MB，不可撤销",
		locked: "被其他程序占用 · 稍后重试",
	};
	// 编辑工具改动的已有文件：撤销时写回修改前的内容。
	const editDescriptions = { ready: "已修改 · 可撤销", undone: "已恢复原内容" };

	/** 展示请求的实际文件变更，并将预览和撤销交给 Main 校验。
	 * @param {object} actions 检查、撤销、打开或复制恢复位置与工作区预览操作
	 * @returns {{node: HTMLDetailsElement, update(record: object): void}} 按消息更新的折叠卡
	 */
	function card({ inspect, undo, recovery: openRecovery, preview }) {
		const node = element("details", "turn-changes");
		node.hidden = true;
		const header = element("summary", "turn-changes-summary");
		const count = element("span", "turn-changes-count");
		header.append(icon("document"), element("span", "turn-changes-title", "本轮文件变更"), count);
		const content = element("div", "turn-changes-content");
		const list = element("ul", "turn-changes-files");
		const note = element("p", "turn-changes-note");
		note.setAttribute("role", "status");
		const scope = element("p", "turn-changes-scope", "命令造成的改动不在此列。");
		let record;
		let version;
		let generation = 0;
		let waiting = false;
		let ready = false;
		let authorized = false;
		// 最近一次核对到的文件，撤销确认据此写明删除与还原的数量。
		let current = [];
		/**
		 * 撤销本轮全部可撤销文件，或卡片上选中的一个文件。
		 * @param {string[]} [paths] 只撤销这些文件
		 * @returns {Promise<void>}
		 */
		async function revert(paths) {
			if (!record || waiting || !ready) return;
			const stamp = ++generation;
			waiting = true;
			sync();
			try {
				const result = await undo(record.requestId, paths);
				if (stamp !== generation || !result) return;
				show(result.files);
				feedback(note, result.undone ? `已撤销 ${result.undone} 个文件。` : "没有可撤销的文件。");
			} catch (error) {
				if (stamp === generation) fail(error);
			} finally {
				if (stamp === generation) {
					waiting = false;
					sync();
					if (undoButton.hidden || undoButton.disabled) header.focus({ preventScroll: true });
				}
			}
		}
		const undoButton = button("撤销本轮文件…", () => ask(), "secondary");
		undoButton.prepend(icon("reset"));
		const controls = element("div", "turn-changes-controls");
		controls.append(undoButton, note);
		// 卡片内确认：写明会删除几个新建的文件、还原几个修改过的文件。
		const confirm = element("div", "turn-changes-confirm");
		confirm.hidden = true;
		const question = element("p", "turn-changes-question");
		let pending;
		const cancel = button(
			"取消",
			() => {
				confirm.hidden = true;
				pending = undefined;
				undoButton.focus({ preventScroll: true });
			},
			"secondary",
		);
		const proceed = button(
			"撤销变更",
			() => {
				confirm.hidden = true;
				void revert(pending);
			},
			"primary danger",
		);
		const confirmActions = element("div", "turn-changes-confirm-actions");
		confirmActions.append(cancel, proceed);
		confirm.append(question, confirmActions);
		// 撤销结果：恢复副本所在目录，可打开或复制路径。
		const bar = element("div", "turn-changes-recovery-bar");
		bar.hidden = true;
		const barText = element("p", "turn-changes-recovery-text");
		let barLocation;
		const recoveryAction = (operation, done) => async () => {
			try {
				await openRecovery(record.requestId, barLocation, operation);
				if (done) feedback(note, done);
			} catch (error) {
				fail(error);
			}
		};
		const openButton = button("打开恢复位置", recoveryAction("open"), "secondary");
		openButton.prepend(icon("folder"));
		const copyButton = button("复制路径", recoveryAction("copy", "已复制恢复位置。"), "secondary");
		copyButton.prepend(icon("copy"));
		const barActions = element("div", "turn-changes-recovery-actions");
		barActions.append(openButton, copyButton);
		bar.append(barText, barActions);
		content.append(list, controls, confirm, bar, scope);
		node.append(header, content);

		/**
		 * 展开撤销确认。
		 * @param {string[]} [paths] 只撤销这些文件，缺省为本轮全部可撤销文件
		 * @returns {void}
		 */
		function ask(paths) {
			if (!record || waiting || !ready) return;
			const targets = current.filter(({ path, status }) => status === "ready" && (!paths || paths.includes(path)));
			const edited = targets.filter(({ kind }) => kind === "edit").length;
			const created = targets.length - edited;
			const parts = [created && `删除 ${created} 个新建的文件`, edited && `还原 ${edited} 个修改过的文件`].filter(Boolean);
			question.textContent = `撤销${paths ? "这个文件" : "本轮的文件变更"}？将${parts.join("，")}；之后又被修改的文件会保留，撤销前的内容会存入恢复位置。`;
			pending = paths;
			confirm.hidden = false;
			proceed.focus({ preventScroll: true });
		}

		function sync() {
			undoButton.hidden = !ready || !authorized;
			undoButton.disabled = waiting || ongoing.has(record?.status);
			proceed.disabled = undoButton.disabled;
			if (undoButton.hidden) confirm.hidden = true;
			for (const single of list.querySelectorAll(".turn-changes-undo")) {
				single.hidden = undoButton.hidden;
				single.disabled = undoButton.disabled;
			}
		}
		function fail(error) {
			const message = error?.message?.replace(/^Error invoking remote method '[^']+': Error: /, "");
			feedback(note, message || "暂时无法处理这轮文件变更。", "error");
		}
		function show(files) {
			current = files;
			count.textContent = files.length ? `${files.length} 个文件` : "";
			ready = files.some(({ status }) => status === "ready");
			// 目录名以时间开头，取最新一次撤销的恢复目录。
			const locations = files.map(({ recovery }) => recovery).filter(Boolean);
			barLocation = locations.sort().at(-1);
			bar.hidden = !barLocation || typeof openRecovery !== "function";
			barText.textContent = barLocation ? `撤销前的内容保存在 ${barLocation}` : "";
			list.replaceChildren(
				...files.map(({ path, label: shown, open: target, status, recoveryPath, recovery, kind, outside }) => {
					const row = element("li", "turn-changes-file");
					row.dataset.status = status;
					const label = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
					// 工作区外的文件不能在右栏预览；附加目录里的文件按 Main 给出的工作区路径打开，显示「目录名/相对路径」。
					const open = typeof preview === "function" && !outside && (status === "ready" || status === "legacy");
					const name = open
						? button(label, () => preview(target ?? path, name), "quiet turn-changes-name")
						: element("span", "turn-changes-name", label);
					name.title = shown ?? path;
					const described = (kind === "edit" && editDescriptions[status]) || descriptions[status];
					const state = element("span", "turn-changes-state", outside ? `工作区外 · ${described}` : described);
					row.append(name, state);
					if (status === "ready" && kind) {
						const single = button("撤销", () => ask([path]), "quiet turn-changes-undo");
						single.setAttribute("aria-label", `撤销 ${shown ?? path}`);
						row.append(single);
					}
					if (recoveryPath) {
						// 新记录显示恢复目录内的相对位置；旧记录与分析产物组的恢复目录仍在工作区内，显示完整路径。
						const inner = recovery && recoveryPath.startsWith(recovery) ? recoveryPath.slice(recovery.length + 1) : "";
						const backup = element(
							"span",
							"turn-changes-recovery",
							inner ? `恢复副本：${inner}` : `恢复位置：${recoveryPath}`,
						);
						backup.title = recoveryPath;
						row.append(backup);
					}
					return row;
				}),
			);
			sync();
		}
		async function load() {
			if (!record || node.hidden || waiting) return;
			const stamp = ++generation;
			waiting = true;
			sync();
			feedback(note, "正在核对工作区…");
			try {
				const { files, canUndo } = await inspect(record.requestId);
				if (stamp !== generation) return;
				authorized = canUndo;
				show(files);
				feedback(note, files.length ? "" : "此轮没有已登记的文件变更。");
			} catch (error) {
				if (stamp === generation) fail(error);
			} finally {
				if (stamp === generation) {
					waiting = false;
					sync();
				}
			}
		}
		node.addEventListener("toggle", () => {
			if (node.open) void load();
		});
		return {
			node,
			/** 只在记录变更时刷新打开的预览。@param {object} next 最新请求记录 @returns {void} */
			update(next) {
				record = next;
				const paths = next.artifacts ?? [];
				// 每次更新这一轮都会走到这里，显隐没变时不写。
				node.toggleAttribute("hidden", !next.hasTurnChanges && !paths.length);
				const key = JSON.stringify([next.requestId, next.status, next.hasTurnChanges, paths]);
				if (key === version) return;
				version = key;
				if (!node.open) count.textContent = paths.length ? `${paths.length} 个文件` : "";
				sync();
				if (node.open) void load();
			},
		};
	}

	return { card };
})();
