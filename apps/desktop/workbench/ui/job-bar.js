(() => {
	/**
	 * 输入框上方的后台命令行：AI 放到后台的命令正在跑什么、跑了多久、最新一行输出，可停止，点开看右栏「后台任务」。
	 * @param {HTMLElement} root 所在区域
	 * @param {{stop: (id: string) => void, open: (id: string) => void}} actions 停止与查看
	 * @returns {{update: (jobs: object[]) => void, output: (id: string, tail: string) => void}} 按 Main 的状态更新；命令有新输出
	 */
	function createJobBar(root, actions) {
		const { button, element } = window.flowerUI;
		const { duration, watchClock } = window.agentUI;
		const rows = new Map();
		const last = (tail) => tail.trim().split("\n").at(-1)?.trim() ?? "";

		function create(job) {
			const node = element("div", "job-row");
			node.dataset.job = job.id;
			const spinner = element("span", "session-indicator step-spinner");
			spinner.dataset.indicator = "running";
			spinner.setAttribute("aria-hidden", "true");
			const open = button("", () => actions.open(job.id), "quiet job-open");
			const name = element("span", "job-name", job.input);
			const time = element("span", "job-time");
			const output = element("span", "job-output");
			open.append(element("span", "job-label", "后台"), name, time, output);
			open.title = `${job.input}\n点开在右栏查看`;
			const stop = button("停止", () => actions.stop(job.id), "quiet job-stop");
			stop.setAttribute("aria-label", `停止后台命令：${job.input}`);
			node.append(spinner, open, stop);
			const clock = {
				node: time,
				show() {
					const text = duration(Date.now() - job.at);
					if (time.textContent !== text) time.textContent = text;
				},
			};
			return { node, output, clock };
		}

		return {
			update(jobs) {
				for (const [id, row] of rows)
					if (!jobs.some((job) => job.id === id)) {
						watchClock(row.clock, false);
						row.node.remove();
						rows.delete(id);
					}
				for (const job of jobs) {
					if (!rows.has(job.id)) {
						const row = create(job);
						rows.set(job.id, row);
						root.append(row.node);
						row.output.textContent = job.result;
					}
					// 会话切走时计时会停，每次状态更新都重新登记。
					rows.get(job.id).clock.show();
				}
				root.hidden = !jobs.length;
				for (const { clock } of rows.values()) watchClock(clock, true);
			},
			output(id, tail) {
				const row = rows.get(id);
				const line = last(tail);
				if (row && line && row.output.textContent !== line) row.output.textContent = line;
			},
		};
	}

	window.createJobBar = createJobBar;
})();
