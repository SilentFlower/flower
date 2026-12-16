/**
 * 「本次用到的记忆」：模型在回复末尾写 `<memory-used>w2 g1</memory-used>`，工作进程把模型事件推给运行时之前去掉它，
 * 运行时、Main 与界面拿到的都是去掉标记后的正文。纯函数，不依赖工作进程状态。
 */

const openTag = "<memory-used>";
const closeTag = "</memory-used>";
// 标记只认偏好与笔记编号；超过这个长度就不是标记，扣住的文字全部放出。
const holdLimit = 120;
const usedLimit = 10;
const bodyPattern = /^[gwp\d\s,，、]*$/;
const markerPattern = /^\s*<memory-used>\s*([gwp]\d+(?:[\s,，、]+[gwp]\d+)*)\s*(?:<\/memory-used>)?\s*$/;
const idPattern = /^[gwp][1-9]\d{0,5}$/;

/** 开标签之后的部分是否还可能是标记：编号与分隔符，接闭标签的前缀，或完整闭标签后只剩空白。 */
function markerPrefix(tail) {
	const rest = tail.slice(tail.indexOf(openTag) + openTag.length);
	const at = rest.indexOf("<");
	if (at < 0) return bodyPattern.test(rest);
	const after = rest.slice(at);
	return (
		bodyPattern.test(rest.slice(0, at)) &&
		(closeTag.startsWith(after) || (after.startsWith(closeTag) && !after.slice(closeTag.length).trim()))
	);
}

/** 尾部空白的起点：标记前的换行也算标记的一部分，先扣住。 */
const spaceStart = (text, end = text.length) => end - (/\s*$/.exec(text.slice(0, end))?.[0].length ?? 0);

/**
 * 把扣住的尾巴与新片段拼起来，分成可以放出的与仍要扣住的。
 * 只看最后一个开标签：更早的开标签后面必然跟着「<」等非编号字符，不可能是位于末尾的标记。
 * @param {string} text 扣住的尾巴加新片段
 * @returns {{emit: string, hold: string}} 放出与扣住的部分
 */
function split(text) {
	const tag = text.lastIndexOf(openTag);
	if (tag >= 0) {
		const start = spaceStart(text, tag);
		if (markerPrefix(text.slice(start)) && [...text.slice(start)].length <= holdLimit)
			return { emit: text.slice(0, start), hold: text.slice(start) };
	}
	const lt = text.lastIndexOf("<");
	if (lt >= 0 && lt > tag && openTag.startsWith(text.slice(lt))) {
		const start = spaceStart(text, lt);
		return { emit: text.slice(0, start), hold: text.slice(start) };
	}
	const start = spaceStart(text);
	return { emit: text.slice(0, start), hold: text.slice(start) };
}

/**
 * 解析标记里的编号，去重。
 * @param {string} text 完整的标记
 * @returns {string[] | undefined} 编号；不是合格的标记时为空
 */
function markerIds(text) {
	const match = markerPattern.exec(text);
	if (!match) return undefined;
	return [...new Set(match[1].split(/[\s,，、]+/).filter((id) => idPattern.test(id)))];
}

/**
 * 去掉内容末尾的标记，供结束事件里与片段对不上的文字兜底。
 * @param {string} text 文本块内容
 * @returns {{text: string, ids?: string[]}} 去掉标记后的文字与编号
 */
function stripTrailer(text) {
	const tag = text.lastIndexOf(openTag);
	if (tag < 0) return { text };
	const start = spaceStart(text, tag);
	const ids = markerIds(text.slice(start));
	return ids && [...text.slice(start)].length <= holdLimit ? { text: text.slice(0, start), ids } : { text };
}

/**
 * 创建一路模型流的标记过滤器。流式时按内容块扣住可能是标记开头的尾巴（连同前面的空白），确定不是标记再放出；
 * 结束（text_end、done、error）时，扣住的是完整、合格、位于末尾的标记就丢弃并记下编号，否则补发一条 text_delta 放出，
 * 保证各片段拼起来等于最终正文。事件里的 partial、text_end.content 与最终消息的文本块都改写为去掉标记后的文字。
 * @returns {{push: (event: object) => object[], used: () => string[]}} push 返回要推给运行时的事件；used 为模型标注的编号
 */
export function createTrailerFilter() {
	// 内容块下标 → { emitted: 已放出的文字, held: 扣住的尾巴, final?: 结束后的文字 }。
	const blocks = new Map();
	const used = new Set();

	const block = (index) => {
		if (!blocks.has(index)) blocks.set(index, { emitted: "", held: "" });
		return blocks.get(index);
	};

	/** 结束一个文本块：决定扣住的尾巴丢弃还是放出，返回要补发的片段。 */
	function settle(index, content) {
		const state = block(index);
		if (state.final !== undefined) return "";
		const ids = state.held ? markerIds(state.held) : undefined;
		const flushed = ids ? "" : state.held;
		const streamed = state.emitted + state.held;
		if (content === undefined || content === streamed) state.final = state.emitted + flushed;
		else {
			// 结束事件给出的文字与片段对不上（个别服务商），按内容本身去掉末尾的标记。
			const stripped = stripTrailer(content);
			state.final = stripped.text;
			for (const id of stripped.ids ?? []) used.add(id);
		}
		for (const id of ids ?? []) used.add(id);
		state.emitted += flushed;
		state.held = "";
		return flushed;
	}

	/** 把事件里的部分消息改写为去掉标记后的文字，与已推出的片段一致。 */
	function rewrite(message) {
		if (!Array.isArray(message?.content)) return;
		for (const [index, state] of blocks) {
			const part = message.content[index];
			if (part?.type === "text") part.text = state.final ?? state.emitted;
		}
	}

	/** 消息结束：未收尾的文本块补发片段，最终消息的文本块逐个改写。 */
	function close(message, template) {
		const extra = [];
		const content = Array.isArray(message?.content) ? message.content : [];
		content.forEach((part, index) => {
			if (part?.type !== "text") return;
			const flushed = settle(index, typeof part.text === "string" ? part.text : undefined);
			if (flushed) extra.push({ type: "text_delta", contentIndex: index, delta: flushed, partial: template });
		});
		// 文本块已不在最终消息里（如取消时内容为空）时，扣住的尾巴照样放出，运行时拼出的正文不缺字。
		for (const [index, state] of blocks) {
			if (state.final !== undefined || content[index]?.type === "text") continue;
			const flushed = settle(index, undefined);
			if (flushed) extra.push({ type: "text_delta", contentIndex: index, delta: flushed, partial: template });
		}
		rewrite(message);
		return extra;
	}

	return {
		push(event) {
			if (event.type === "text_delta") {
				const state = block(event.contentIndex);
				const { emit, hold } = split(state.held + event.delta);
				state.held = hold;
				state.emitted += emit;
				rewrite(event.partial);
				return emit ? [{ ...event, delta: emit }] : [];
			}
			if (event.type === "text_end") {
				const flushed = settle(event.contentIndex, event.content);
				rewrite(event.partial);
				const end = { ...event, content: block(event.contentIndex).final };
				return flushed
					? [{ type: "text_delta", contentIndex: event.contentIndex, delta: flushed, partial: event.partial }, end]
					: [end];
			}
			if (event.type === "done") return [...close(event.message, event.message), event];
			if (event.type === "error") return [...close(event.error, event.error), event];
			rewrite(event.partial);
			return [event];
		},
		used: () => [...used],
	};
}

/**
 * 把模型标注的编号换成当时的条目内容：g 取全局、w 取本工作区、p 取这位伙伴的笔记；对不上的丢弃，最多 10 条。
 * @param {{enabled: boolean, global?: object[], workspaces?: object, partners?: object}} view 工作进程的记忆视图
 * @param {string[]} ids 编号
 * @param {string} workspaceId 会话工作区
 * @param {string} [partnerId] 伙伴对话所属的伙伴
 * @returns {{entry: string, text: string, auto?: true}[]} 条目
 */
export function usedEntries(view, ids, workspaceId, partnerId) {
	if (!view.enabled) return [];
	const lists = {
		g: view.global ?? [],
		w: view.workspaces?.[workspaceId] ?? [],
		p: (partnerId && view.partners?.[partnerId]) || [],
	};
	return ids
		.flatMap((id) => {
			const item = lists[id[0]]?.find(({ entry }) => entry === id);
			return item ? [{ entry: item.entry, text: item.text, ...(item.auto && { auto: true }) }] : [];
		})
		.slice(0, usedLimit);
}
