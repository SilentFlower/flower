import assert from "node:assert/strict";
import test from "node:test";
import { reconcileTimes, requestSpan } from "../workbench/session-times.mjs";

test("请求时间区间：最早开始与最晚结束，排队请求没有时间，中断请求取开始时刻", () => {
	assert.deepEqual(requestSpan(undefined), {});
	assert.deepEqual(requestSpan({ requests: [] }), {});
	assert.deepEqual(requestSpan({ requests: [{ status: "queued" }] }), {});
	assert.deepEqual(
		requestSpan({
			requests: [
				{ startedAt: 2000, endedAt: 2500 },
				{ startedAt: 1000, endedAt: 1200 },
				// 重启补记的中断没有结束时刻。
				{ startedAt: 3000 },
				{ status: "queued" },
			],
		}),
		{ first: 1000, last: 3000 },
	);
	// 无效时间被忽略。
	assert.deepEqual(requestSpan({ requests: [{ startedAt: "1000", endedAt: Number.NaN }, { startedAt: 0 }] }), {});
});

test("回填会话时间：缺失时取请求时间，已有创建时间保留，修订会话不倒退，无时间不写", () => {
	const legacy = {};
	assert.equal(reconcileTimes(legacy, { first: 1000, last: 3000 }), true);
	assert.deepEqual(legacy, { createdAt: 1000, activeAt: 3000 });
	assert.equal(reconcileTimes(legacy, { first: 1000, last: 3000 }), false);

	// 应用在保存最近活动前退出：按记录文件补回较晚的时刻。
	const stale = { createdAt: 1000, activeAt: 2000 };
	assert.equal(reconcileTimes(stale, { first: 1000, last: 4000 }), true);
	assert.deepEqual(stale, { createdAt: 1000, activeAt: 4000 });

	// 分叉会话复制了原会话更早的请求时间，创建时间与最近活动都不倒退。
	const fork = { createdAt: 9000, activeAt: 9000 };
	assert.equal(reconcileTimes(fork, { first: 1000, last: 3000 }), false);
	assert.deepEqual(fork, { createdAt: 9000, activeAt: 9000 });

	// 只有创建时间时最近活动不早于它。
	const created = { createdAt: 5000 };
	assert.equal(reconcileTimes(created, {}), true);
	assert.deepEqual(created, { createdAt: 5000, activeAt: 5000 });

	const empty = {};
	assert.equal(reconcileTimes(empty, {}), false);
	assert.deepEqual(empty, {});
});
