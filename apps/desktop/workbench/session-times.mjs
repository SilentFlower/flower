/**
 * 会话记录中请求的时间区间：最早开始时刻与最晚的结束（或开始）时刻。
 * 排队未开始的请求没有时间；重启补记的中断只有开始时刻。
 * @param {{requests?: {startedAt?: number, endedAt?: number}[]} | undefined} snapshot 会话记录
 * @returns {{first?: number, last?: number}} 无可用时间时两项都缺失
 */
export function requestSpan(snapshot) {
	const span = {};
	for (const { startedAt, endedAt } of Array.isArray(snapshot?.requests) ? snapshot.requests : []) {
		if (moment(startedAt) && (span.first === undefined || startedAt < span.first)) span.first = startedAt;
		const end = moment(endedAt) ? endedAt : moment(startedAt) ? startedAt : undefined;
		if (end && (span.last === undefined || end > span.last)) span.last = end;
	}
	return span;
}

/**
 * 按记录文件回填与校正会话时间：缺少创建时间时取最早请求时刻，最近活动取已有值与最晚请求时刻中较晚者。
 * 分叉、编辑重发产生的会话复制了原会话的请求时间，但创建时间更晚，取较晚者后不会倒退。
 * @param {{createdAt?: number, activeAt?: number}} owner 会话条目，原地修改
 * @param {{first?: number, last?: number}} span 请求时间区间
 * @returns {boolean} 是否有改动
 */
export function reconcileTimes(owner, span) {
	let changed = false;
	if (!moment(owner.createdAt) && moment(span.first)) {
		owner.createdAt = span.first;
		changed = true;
	}
	const active = Math.max(...[owner.activeAt, span.last, owner.createdAt].filter(moment), 0);
	if (active && active !== owner.activeAt) {
		owner.activeAt = active;
		changed = true;
	}
	return changed;
}

/** 有效时刻：有限正数毫秒。@param {unknown} value 待检查的值 @returns {boolean} 是否有效 */
function moment(value) {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}
