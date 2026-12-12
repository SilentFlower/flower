/* 所有图标均以同一坐标系手绘，细线图标继承上下文色。 */
// biome-ignore lint/correctness/noUnusedVariables: 页面脚本之间共享的全局对象,由后加载的脚本使用
const icon = (() => {
	const paths = {
		grid:
			'<rect x="3" y="3" width="7" height="7" rx="1.7"/><rect x="14" y="3" width="7" height="7" rx="1.7"/><rect x="3" y="14" width="7" height="7" rx="1.7"/><rect x="14" y="14" width="7" height="7" rx="1.7"/>',
		history: '<path d="M3 5v5h5M3.4 9.8A9 9 0 1 1 4 16m8-9v5l3.5 2"/>',
		clock: '<circle cx="12" cy="12" r="9"/><path d="M12 6.8V12l3.5 2.2"/>',
		timer: '<circle cx="12" cy="14" r="7.7"/><path d="M12 2v4m-3-4h6m2.5 6.5 2-2M12 14l3-3"/>',
		arrow: '<path d="M4 12h16m-6.5-6.5L20 12l-6.5 6.5"/>',
		back: '<path d="M20 12H4m6.5-6.5L4 12l6.5 6.5"/>',
		down: '<path d="m6.5 9.5 5.5 5.4 5.5-5.4"/>',
		up: '<path d="m6.5 14.5 5.5-5.4 5.5 5.4"/>',
		next: '<path d="m9 6 6 6-6 6"/>',
		prev: '<path d="m15 6-6 6 6 6"/>',
		open: '<path d="M6 18 18 6M7.5 6H18v10.5"/>',
		search: '<circle cx="10.5" cy="10.5" r="7"/><path d="m16 16 5 5"/>',
		eye: '<path d="M2 12s3.7-7 10-7 10 7 10 7-3.7 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',
		lock: '<rect x="4.5" y="10" width="15" height="11" rx="2.5"/><path d="M8 10V7a4 4 0 1 1 8 0v3m-4 4v3"/>',
		filter: '<path d="M3 5h18l-7 8.5v5l-4 2v-7z"/>',
		sliders: '<path d="M3 7h4m4 0h10M3 17h10m4 0h4"/><circle cx="9" cy="7" r="2.3"/><circle cx="15" cy="17" r="2.3"/>',
		branch:
			'<circle cx="6" cy="5" r="2.4"/><circle cx="6" cy="19" r="2.4"/><circle cx="18" cy="7" r="2.4"/><path d="M6 7.4v9.2m0-1.7c0-4.8 12 .4 12-5.5"/>',
		merge:
			'<circle cx="5.5" cy="5" r="2.4"/><circle cx="5.5" cy="19" r="2.4"/><circle cx="18.5" cy="19" r="2.4"/><path d="M5.5 7.4v9.2m13 0V9.8A4.8 4.8 0 0 0 13.7 5H11m2.5-2.4L11 5l2.5 2.5"/>',
		cube: '<path d="m12 2 9 5v10l-9 5-9-5V7l9-5Zm0 20V12m9-5-9 5-9-5m4.5-2.5 9 5"/>',
		platform:
			'<path d="M2 7.5 12 2l10 5.5L12 13z" fill="currentColor" fill-opacity=".11"/><path d="m2.5 12 9.5 5.2 9.5-5.2m-19 4.7 9.5 5.1 9.5-5.1"/>',
		sprite:
			'<path d="M10.2 3.1c.6 6.1 2.2 8.1 7.8 9.4-5.6 1.3-7.2 3.4-7.8 9.4C9.3 16 8.1 13.8 2 12.5c6-1.4 7.4-3.1 8.2-9.4Z" fill="currentColor" fill-opacity=".14"/><path d="M18.7 1.8v6m-3-3h6"/>',
		docs:
			'<path d="M6 7H4.8A1.8 1.8 0 0 0 3 8.8v11.4A1.8 1.8 0 0 0 4.8 22H15"/><path d="M8 3.5A1.5 1.5 0 0 1 9.5 2h6l5 5v10a1.6 1.6 0 0 1-1.6 1.6H9.6A1.6 1.6 0 0 1 8 17z" fill="currentColor" fill-opacity=".09"/><path d="M15 2.5V8h5M11.5 11h5.8m-5.8 3.5h3"/>',
		repo: '<path d="M19.5 20.7H6.8A2.8 2.8 0 0 1 4 18V5.7A2.7 2.7 0 0 1 6.7 3H19v12H7a3 3 0 1 0 0 6m11-6v5M8 7h6"/>',
		flag: '<path d="M5 21V4c5-5 9 4 15 0v10c-6 4-9-5-15 0"/>',
		alert:
			'<path d="M10.3 4a2 2 0 0 1 3.4 0l8.1 14a2 2 0 0 1-1.7 3H3.9a2 2 0 0 1-1.7-3Z"/><path d="M12 9v4.8m0 3.2v.1"/>',
		stop: '<path d="M8 2.5h8L21.5 8v8L16 21.5H8L2.5 16V8z"/><path d="M12 7v6m0 3.5v.2"/>',
		block: '<circle cx="12" cy="12" r="9"/><path d="m6 6 12 12"/>',
		verify:
			'<path d="M12 2.4c3.6 2.3 5.6 2.7 8.2 3.4v5c0 5-3.3 8.2-8.2 11-4.9-2.8-8.2-6-8.2-11v-5c2.6-.7 4.6-1.1 8.2-3.4Z"/><path d="m8.6 11.5 2.4 2.4 4.7-5"/>',
		approve:
			'<circle cx="9.5" cy="7.5" r="3.8"/><path d="M2.5 20c0-4 2.4-6 7-6 1.2 0 2 .1 3 .4m1.2 2.4 2.7 2.7 5.2-6.2"/>',
		user: '<circle cx="12" cy="7.6" r="4"/><path d="M4 21c0-4.5 2.8-6.8 8-6.8s8 2.3 8 6.8"/>',
		check: '<path stroke-width="2.4" d="m5 12 4.6 4.6 9.7-10"/>',
		done: '<circle cx="12" cy="12" r="9"/><path d="m8 12.1 2.7 2.7 5.5-5.7"/>',
		fail: '<circle cx="12" cy="12" r="9"/><path d="m9 9 6 6m0-6-6 6"/>',
		close: '<path d="m6 6 12 12M6 18 18 6"/>',
		plus: '<path d="M12 4v16m-8-8h16"/>',
		play: '<circle cx="12" cy="12" r="9.5"/><path d="m10 8 6 4-6 4z" fill="currentColor"/>',
		load: '<path d="M20 12a8 8 0 1 1-8-8m4.2 1.1.1.1m2.7 3 .1.2" stroke-width="2.4"/>',
		queue: '<path d="M3 6h17M3 12h9M3 18h6"/><circle cx="17.5" cy="16.5" r="4.8"/><path d="M17.5 14v2.5l1.5 1"/>',
		bolt: '<path d="M14.2 2 4 13h7l-1.2 9L20 10.5h-7z"/>',
		pulse: '<path d="M2 12h5l3-8 4.7 16 2.8-8H22"/>',
		calendar: '<rect x="3" y="5" width="18" height="16" rx="2.5"/><path d="M7.5 2.5V7m9-4.5V7M3 10.5h18M7 15h2m4 0h3"/>',
		copy:
			'<rect x="8" y="8" width="13" height="13" rx="2.5"/><path d="M15 5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2"/>',
		info: '<circle cx="12" cy="12" r="9.5"/><path d="M12 11.5V17m0-10v.25"/>',
		terminal: '<rect x="2.5" y="4" width="19" height="16" rx="2.4"/><path d="m6.5 8.5 3.4 3.4-3.4 3.4m6.2.2H17"/>',
		file:
			'<path d="M5 4.5A2.5 2.5 0 0 1 7.5 2H14l5.5 5.5v12A2.5 2.5 0 0 1 17 22H7.5A2.5 2.5 0 0 1 5 19.5zM14 2.8V8h5M9 12h6m-6 4h4"/>',
		tool:
			'<path d="M21 6.3A6 6 0 0 1 13.5 14l-6.8 6.7a2.5 2.5 0 0 1-3.5-3.5l6.7-6.8A6 6 0 0 1 17.7 3l-4.2 4.2 3.3 3.3L21 6.3Z"/>',
		code: '<path d="m7 6-5 6 5 6m10-12 5 6-5 6m-4-15-2 18"/>',
		server:
			'<rect x="3" y="3" width="18" height="7" rx="2"/><rect x="3" y="14" width="18" height="7" rx="2"/><path d="M7 6.5h1M7 17.5h1M15 6.5h2m-2 11h2"/>',
		book: '<path d="M12 6c-3-2-6-2-10-1v14c4-1 7-1 10 1 3-2 6-2 10-1V5c-4-1-7-1-10 1Zm0 0v14"/>',
		robot: '<rect x="3" y="7" width="18" height="14" rx="4"/><path d="M12 3v4M9 3h3M8 12v3m8-3v3M1 12v4m22-4v4"/>',
		chat: '<path d="M6 18H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2h-7l-6 4v-4Zm1-9h10M7 13h6"/>',
		list: '<path d="M9 5h12M9 12h12M9 19h12M3 5h1m-1 7h1m-1 7h1"/>',
		timeline: '<circle cx="6" cy="5" r="2.3"/><circle cx="6" cy="19" r="2.3"/><path d="M6 7.5v9M12 5h8m-8 5h5m-5 9h8"/>',
		brain:
			'<path d="M12 6a3.5 3.5 0 0 0-7 0 4.2 4.2 0 0 0-2 6.8A4.1 4.1 0 0 0 6 19a3.4 3.4 0 0 0 6-1.7Zm0 0a3.5 3.5 0 0 1 7 0 4.2 4.2 0 0 1 2 6.8 4.1 4.1 0 0 1-3 6.2 3.4 3.4 0 0 1-6-1.7ZM8 8l1.5 2.5L8 13m9-4-2 3 2 2.5"/>',
		hash: '<path d="M5 8h16M3 16h16M10 3 7 21M17 3l-3 18"/>',
		arrowin: '<path d="M5 5v7a4 4 0 0 0 4 4h10m-5-5 5 5-5 5"/>',
		send: '<path d="M3 4 21 12 3 20l3-8-3-8Zm3 8h15"/>',
	};

	/**
	 * 生成无独立语义的行内图标，操作说明由外部按钮提供。
	 * @param {string} name 图标名
	 * @param {number} size 图标宽高
	 * @param {string} className 附加样式名
	 * @return {string} 行内图形
	 */
	return (name, size = 18, className = "") =>
		`<svg class="ic ${className}" aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${paths[name]}</svg>`;
})();
