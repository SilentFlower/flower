(() => {
	/**
	 * 右栏文件页的全文搜索：目录列表处的搜索栏与结果列表。结果在 Main 中按模型 search_files 的规则搜索，
	 * 这里只负责输入、显示与打开；文本一律经 textContent 写入。
	 * @param {object} host preload 接口
	 * @param {object} options 面板提供的依赖
	 * @param {HTMLFormElement} options.form 搜索栏
	 * @param {HTMLElement} options.content 结果写入的容器
	 * @param {(text?: string, error?: boolean) => void} options.status 状态行
	 * @param {() => object | undefined} options.session 当前会话
	 * @param {(path: string) => string} options.label 显示路径：附加目录里的结果显示为「目录名/相对路径」
	 * @param {(path: string, line?: number) => void} options.open 打开文件并定位到行
	 * @param {() => void} options.leave 退出搜索后重绘文件树
	 * @returns {{active(): boolean, redraw(): void, reset(): void, focus(): void}} 搜索状态
	 */
	function createFileSearch(host, { form, content, status, session, label, open, leave }) {
		const { element, button, icon } = window.flowerUI;
		const input = form.querySelector("#panel-search-input");
		const glob = form.querySelector("#panel-search-glob");
		const toggles = {
			caseSensitive: form.querySelector("#panel-search-case"),
			regex: form.querySelector("#panel-search-regex"),
		};
		let result;
		let query;
		let stamp = 0;

		for (const control of Object.values(toggles))
			control.addEventListener("click", () => {
				control.setAttribute("aria-pressed", String(control.getAttribute("aria-pressed") !== "true"));
				if (query) void run();
			});

		/** 写一段带高亮的片段：Main 给出的范围已按片段截断。 */
		function snippet(text, ranges) {
			const line = element("span", "panel-search-text");
			let cursor = 0;
			for (const [start, end] of ranges) {
				if (start < cursor) continue;
				line.append(text.slice(cursor, start), element("mark", "", text.slice(start, end)));
				cursor = end;
			}
			line.append(text.slice(cursor));
			return line;
		}

		function row(path, line, children, description) {
			const control = button("", () => open(path, line), "panel-file-row panel-search-hit");
			control.dataset.path = path;
			if (line) control.dataset.line = String(line);
			control.append(...children);
			control.setAttribute("aria-label", description);
			control.title = line ? `${label(path)}:${line}` : label(path);
			const item = element("li");
			item.append(control);
			return item;
		}

		function redraw() {
			if (!result) return;
			const list = element("ul", "panel-file-list panel-search-results");
			list.setAttribute("aria-label", "搜索结果");
			if (result.names.length) {
				list.append(element("li", "panel-search-group", "文件名"));
				for (const path of result.names) {
					const shown = label(path);
					const name = shown.slice(shown.lastIndexOf("/") + 1);
					list.append(
						row(
							path,
							undefined,
							[
								icon("document"),
								element("span", "", name),
								element("small", "panel-choice-parent", shown.slice(0, -name.length - 1)),
							],
							`打开文件：${shown}`,
						),
					);
				}
			}
			for (const file of result.files) {
				const shown = label(file.path);
				const heading = element("li", "panel-search-group", shown);
				heading.title = shown;
				list.append(heading);
				for (const match of file.matches)
					list.append(
						row(
							file.path,
							match.line,
							[element("span", "panel-search-line", String(match.line)), snippet(match.text, match.ranges)],
							`${shown} 第 ${match.line} 行：${match.text}`,
						),
					);
			}
			content.replaceChildren(list);
			const files = new Set([...result.names, ...result.files.map(({ path }) => path)]).size;
			const notes = [
				result.matches ? `共 ${result.matches} 处匹配，位于 ${result.files.length} 个文件。` : files ? "" : "没有匹配。",
				result.timedOut ? "搜索超时，结果不完整，请缩小范围或简化正则。" : "",
				!result.timedOut && result.truncated ? "结果不完整：已达 500 处匹配或扫描上限，请缩小范围。" : "",
			].filter(Boolean);
			status(notes.join(""));
		}

		async function run() {
			const owner = session();
			query = input.value;
			if (!owner || !query.trim()) return reset(true);
			const current = ++stamp;
			// 清空结果区：进度、结果与错误说明都紧接在搜索栏下，不落在长列表之后。
			content.replaceChildren();
			status("正在搜索…");
			input.removeAttribute("aria-invalid");
			try {
				const found = await host.searchWorkspace(owner.id, {
					query,
					regex: toggles.regex.getAttribute("aria-pressed") === "true",
					caseSensitive: toggles.caseSensitive.getAttribute("aria-pressed") === "true",
					glob: glob.value,
				});
				if (current !== stamp || session()?.id !== owner.id) return;
				result = found;
				redraw();
			} catch (error) {
				if (current !== stamp) return;
				// 新的搜索或切换会话会中止旧搜索，旧结果的取消不提示。
				const text = error?.message?.replace(/^Error invoking remote method '[^']+': Error: /, "") || "搜索失败。";
				if (/操作已取消|abort/i.test(text)) return;
				if (/正则表达式无效/.test(text)) input.setAttribute("aria-invalid", "true");
				status(text, true);
			}
		}

		/**
		 * 退出搜索。
		 * @param {boolean} [redrawTree] 是否交回面板重绘文件树
		 * @returns {void}
		 */
		function reset(redrawTree = false) {
			stamp++;
			const was = Boolean(result || query);
			result = undefined;
			query = undefined;
			input.removeAttribute("aria-invalid");
			if (redrawTree && was) leave();
		}

		// 表单有两个输入框且没有提交按钮，按回车不会触发隐式提交，回车在两个输入框上各自处理。
		form.addEventListener("submit", (event) => event.preventDefault());
		for (const field of [input, glob])
			field.addEventListener("keydown", (event) => {
				if (event.key === "Enter" && !event.isComposing) {
					event.preventDefault();
					return void run();
				}
				if (event.key !== "Escape" || (!input.value && !result)) return;
				event.preventDefault();
				event.stopPropagation();
				input.value = "";
				reset(true);
			});
		// 清空搜索框（含输入框自带的清除按钮）即回到文件树。
		input.addEventListener("input", () => {
			if (!input.value) reset(true);
		});

		return {
			active: () => Boolean(result || query),
			redraw,
			/** 换会话时清空结果与输入，不重绘。 */
			reset() {
				input.value = "";
				glob.value = "";
				reset(false);
			},
			focus: () => input.focus(),
		};
	}

	window.createFileSearch = createFileSearch;
})();
