/**
 * 输入框草稿的本机存储：按身份保存尚未发送的文字，跨重启保留。
 * 身份：首页 `home`；正式会话与尚未发送的新会话 `session:<id>`（新会话的条目带 `fresh`，转为正式会话时去掉）；群聊 `group:<id>`。
 * 新会话的临时 ID 重启后不再存在：启动时把上次留下的新会话条目与首页合成一条 `home`（取最近写的）。
 * 输入时防抖写入，切换与关窗时立即写入。附件由 Main 按自己的生命周期保存，技能与点名子代理不进草稿。
 */
(() => {
	const storageKey = "flower.desktop.drafts.v1";
	const delay = 400;
	const maxLength = 20000;
	const maxEntries = 200;
	const timers = new Map();
	const pending = new Map();
	const entries = read();

	/**
	 * 读取已存草稿，格式不对的条目丢弃；上次留下的新会话条目并入首页（取最近写的一条）。
	 * @returns {Record<string, {text: string, at: number, fresh?: true}>} 草稿
	 */
	function read() {
		const result = {};
		try {
			const saved = JSON.parse(window.localStorage.getItem(storageKey) ?? "{}");
			for (const [id, entry] of Object.entries(saved ?? {}))
				if (typeof entry?.text === "string" && entry.text.trim() && Number.isFinite(entry.at))
					result[id] = { text: entry.text.slice(0, maxLength), at: entry.at, ...(entry.fresh === true && { fresh: true }) };
		} catch {
			// 记录损坏时按没有草稿处理，下次写入覆盖。
		}
		const left = Object.keys(result).filter((id) => result[id].fresh);
		if (!left.length) return result;
		for (const id of left) {
			const { text, at } = result[id];
			if (!result.home || at >= result.home.at) result.home = { text, at };
			delete result[id];
		}
		try {
			window.localStorage.setItem(storageKey, JSON.stringify(result));
		} catch {
			// 写不进时下次写入再覆盖，合并结果已在内存里。
		}
		return result;
	}

	/** 删掉最旧的一条，正在写的那条除外。@param {string} keep 正在写的身份 @returns {boolean} 是否删掉了 */
	function dropOldest(keep) {
		const ids = Object.keys(entries)
			.filter((id) => id !== keep)
			.sort((left, right) => entries[left].at - entries[right].at);
		if (!ids.length) return false;
		delete entries[ids[0]];
		return true;
	}

	/** 写进本机存储；超出配额时删掉最旧的一条重试一次，仍失败只留在本次运行的内存里。@param {string} keep 正在写的身份 @returns {void} */
	function commit(keep) {
		try {
			window.localStorage.setItem(storageKey, JSON.stringify(entries));
		} catch (error) {
			try {
				if (!dropOldest(keep)) throw error;
				window.localStorage.setItem(storageKey, JSON.stringify(entries));
			} catch (retry) {
				console.warn("草稿未能写入本机存储，只在本次运行内保留：", retry);
			}
		}
	}

	/**
	 * 写入一条草稿，空白文字即删除；超过条数上限时删最旧的。
	 * @param {string} id 身份
	 * @param {string} text 文字
	 * @param {boolean} fresh 是否为尚未发送的新会话
	 * @returns {void}
	 */
	function put(id, text, fresh) {
		const value = String(text ?? "").slice(0, maxLength);
		if (!value.trim()) {
			if (!(id in entries)) return;
			delete entries[id];
		} else {
			if (entries[id]?.text === value && Boolean(entries[id].fresh) === fresh) return;
			entries[id] = { text: value, at: Date.now(), ...(fresh && { fresh: true }) };
			while (Object.keys(entries).length > maxEntries) dropOldest(id);
		}
		commit(id);
	}

	/** 取消待写任务。@param {string} id 身份 @returns {void} */
	function cancel(id) {
		clearTimeout(timers.get(id));
		timers.delete(id);
		pending.delete(id);
	}

	/** 最新的文字（含尚未写入的修改）。@param {string} id 身份 @returns {string} 文字，没有时为空字符串 */
	const latest = (id) => (pending.has(id) ? pending.get(id).text : (entries[id]?.text ?? ""));

	/** 立即写入尚未写入的修改；不给身份时写入全部。@param {string} [id] 身份 @returns {void} */
	function flush(id) {
		for (const key of id === undefined ? [...pending.keys()] : pending.has(id) ? [id] : []) {
			const { text, fresh } = pending.get(key);
			cancel(key);
			put(key, text, fresh);
		}
	}

	window.flowerDrafts = {
		get: latest,
		/**
		 * 输入停顿 400ms 后写入，同一身份的待写任务合并。
		 * @param {string} id 身份
		 * @param {string} text 输入框里的文字
		 * @param {boolean} [fresh] 是否为尚未发送的新会话
		 * @returns {void}
		 */
		schedule(id, text, fresh = false) {
			clearTimeout(timers.get(id));
			pending.set(id, { text, fresh });
			timers.set(
				id,
				setTimeout(() => flush(id), delay),
			);
		},
		/**
		 * 立即写入，取代该身份的待写任务。
		 * @param {string} id 身份
		 * @param {string} text 文字，空白即删除
		 * @param {boolean} [fresh] 是否为尚未发送的新会话
		 * @returns {void}
		 */
		save(id, text, fresh = false) {
			cancel(id);
			put(id, text, fresh);
		},
		flush,
		/**
		 * 新会话转为正式会话：它的草稿不再在启动时并入首页。
		 * @param {string} id 身份
		 * @returns {void}
		 */
		adopt(id) {
			if (pending.has(id)) pending.get(id).fresh = false;
			if (!entries[id]?.fresh) return;
			delete entries[id].fresh;
			commit(id);
		},
		/**
		 * 删除草稿并取消待写任务。
		 * @param {string} id 身份
		 * @returns {void}
		 */
		clear(id) {
			cancel(id);
			put(id, "", false);
		},
	};
	// 关窗、刷新前写入全部待写的修改。
	window.addEventListener("pagehide", () => flush());
})();
