/**
 * 往输入框里插一段会变的文字（语音识别边说边改）：同一段反复替换，别处一有改动就停手。
 * 供 renderer.js 建立，插件经 ctx.actions.insertPrompt() 使用。
 */
/**
 * 建立插入入口。
 * @param {{prompt: HTMLTextAreaElement, session: () => string | undefined | null, changed: (text: string) => void}} options
 *   输入框、当前会话（现在不能往输入框里写时为 null）、写入之后的处理（存草稿、更新发送键）
 * @returns {{open: () => object, check: () => void, stop: () => void}} 建立一次插入、核对是否还能写、立即停手
 */
window.flowerPromptInsert = ({ prompt, session, changed }) => {
	// 离底部不到这么多像素（约一行）算停在底部。
	const followWithin = 24;
	let current;

	/** 停手并通知插件：已写入的文字留着，之后的写入不再生效。@param {object} item 一次插入 @returns {void} */
	function end(item) {
		if (current !== item) return;
		current = undefined;
		item.controller.abort();
	}

	/**
	 * 会话换了，或输入框不再是这次插入写成的样子（用户改字、恢复草稿、追加建议、已发送）时停手。
	 * 比对全文而不是监听 input：程序写入不触发 input，漏掉的话迟到的识别结果会盖掉别人刚写的内容。
	 * @returns {void}
	 */
	function check() {
		if (current && (session() !== current.session || prompt.value !== current.before + current.text + current.after))
			end(current);
	}

	/**
	 * 把这次插入的那一段换成新文字，光标跟到这一段末尾。
	 * @param {object} item 一次插入 @param {string} text 新文字 @returns {boolean} 是否已写入
	 */
	function write(item, text) {
		check();
		if (current !== item) return false;
		const value = item.before + text + item.after;
		if (value.length > prompt.maxLength) {
			end(item);
			return false;
		}
		if (value === prompt.value) return true;
		// 程序写入时输入框不会自己滚动，文字一长，新出的就藏在下面看不见：插在末尾时跟到最新一行，
		// 用户往上翻着看时不拉回来。
		const below = prompt.scrollHeight - prompt.scrollTop - prompt.clientHeight;
		const follow = !item.after && (!item.text || below < followWithin);
		// 先记下再写：changed 会走到 check，那时全文要对得上。
		item.text = text;
		prompt.value = value;
		const caret = item.before.length + text.length;
		prompt.setSelectionRange(caret, caret);
		changed(value);
		if (follow) prompt.scrollTop = prompt.scrollHeight;
		return current === item;
	}

	return Object.freeze({
		check,
		stop: () => current && end(current),
		/**
		 * 在光标处开始一次插入；同一时刻只有一个，上一次随即停手。现在不能写时给一个一开始就已停手的。
		 * @returns {{set: (text: string) => boolean, close: (options?: {keep?: boolean}) => void, signal: AbortSignal}}
		 *   替换这一段、结束（keep 为假时撤掉这一段）、停手时触发的信号
		 */
		open() {
			if (current) end(current);
			const at = prompt.selectionEnd ?? prompt.value.length;
			const item = {
				session: session(),
				before: prompt.value.slice(0, at),
				after: prompt.value.slice(at),
				text: "",
				controller: new AbortController(),
			};
			if (item.session === null) item.controller.abort();
			else current = item;
			return Object.freeze({
				// 输入框会把回车换行统一成 \n，先换好再写，否则写完比对不上会误停。
				set: (text) => write(item, String(text ?? "").replace(/\r\n?/g, "\n")),
				close({ keep = true } = {}) {
					if (!keep) write(item, "");
					end(item);
				},
				signal: item.controller.signal,
			});
		},
	});
};
