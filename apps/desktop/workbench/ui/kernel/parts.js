/**
 * 零件替换的公共部分：插件给某个零件提供自己的实现（mount 一次、状态变化时 update），外层元素、ID、事件与状态属性
 * 由内核保留，零件在编排里的位置也不变。插件内容放进外层里的替换容器（.part-replacement），外层标 data-part-replaced，
 * 内置内容由样式隐藏（元素仍在，旧模块照常按 ID 写入）。同一零件后登记的生效；挂载或更新出错时这一层在该处作废，
 * 露出下一层或内置内容。输入框零件（ui/kernel/slots.js）与回复正文（ui/kernel/messages.js）共用。
 */
(() => {
	/**
	 * 校验插件给的 mount：须是同步函数。异步挂载会在容器已交出、内容还没好时让出，出错也无从回退。
	 * @param {unknown} mount 挂载函数 @param {string} label 零件说明（报错用） @returns {void}
	 */
	function check(mount, label) {
		if (typeof mount !== "function") throw new Error(`替换${label}要提供 mount`);
		if (mount.constructor?.name === "AsyncFunction")
			throw new Error(`替换${label}的 mount 须同步完成，不能是 async 函数`);
	}

	/**
	 * 两份状态是否相同。状态的值都是文字、数字或真假，逐项比较，不必每帧把整段正文序列化。
	 * @param {object | undefined} left 状态 @param {object} right 状态 @returns {boolean} 相同为 true
	 */
	function same(left, right) {
		if (!left) return false;
		const keys = Object.keys(right);
		return keys.length === Object.keys(left).length && keys.every((key) => Object.is(left[key], right[key]));
	}

	/**
	 * 一个零件位：按登记的各层挂载最上面一层可用的。
	 * @param {HTMLElement} host 外层元素
	 * @param {string} name 零件名（写在容器与外层的标记上）
	 * @param {(token: {alive: boolean}) => object} makeApi 每次挂载生成交给插件的接口；撤下时 token.alive 变为 false
	 * @param {{replaced?: (on: boolean) => void}} [hooks] 在内置内容与替换之间切换时调用：挂上第一层之前为 true，全部撤下之后为 false
	 * @returns {object} 零件位
	 */
	function slot(host, name, makeApi, hooks = {}) {
		// 当前挂载：{ layer, instance, holder, token }
		let current;
		let replaced = false;
		let layers = [];
		// 上次交给插件（或插件自己写入）的状态，去重的基准。
		let delivered;
		// 在这一处出错过的层不再试（逐项的零件如每段正文各自记）。
		const failed = new WeakSet();

		function teardown() {
			if (!current) return;
			const { layer, instance, holder, token } = current;
			current = undefined;
			token.alive = false;
			delivered = undefined;
			try {
				instance.dispose?.();
			} catch (error) {
				console.warn(`插件「${layer.plugin}」替换的零件「${name}」清理出错：`, error);
			}
			holder.remove();
		}

		function switchTo(on) {
			if (on === replaced) return;
			replaced = on;
			if (on) host.dataset.partReplaced = name;
			else delete host.dataset.partReplaced;
			hooks.replaced?.(on);
		}

		/**
		 * 把状态交给当前挂载的一层；与上次交过的相同时不调用。抛错时这一层在此处作废并换下一层。
		 * @param {object} state 状态 @returns {void}
		 */
		function deliver(state) {
			if (!current?.instance.update || same(delivered, state)) return;
			delivered = state;
			try {
				current.instance.update(state);
			} catch (error) {
				console.warn(`插件「${current.layer.plugin}」替换的零件「${name}」更新出错，改用下一层或内置实现：`, error);
				failed.add(current.layer);
				teardown();
				mountTop(state);
			}
		}

		/**
		 * 从最后登记的往前试，第一个挂载成功的生效；都不行时露出内置内容。
		 * @param {object} state 状态 @returns {Error | undefined} 最后登记的那一层挂载失败的原因
		 */
		function mountTop(state) {
			let failure;
			for (const layer of [...layers].reverse()) {
				if (failed.has(layer)) continue;
				// 先切到替换（如暂停内置正文的渲染）再挂容器，内置内容不会盖过插件的。
				switchTo(true);
				const holder = document.createElement("div");
				holder.className = "part-replacement";
				holder.dataset.partReplacement = name;
				holder.dataset.plugin = layer.plugin;
				host.append(holder);
				const token = { alive: true };
				try {
					const instance = layer.mount(holder, makeApi(token));
					if (typeof instance?.then === "function") {
						instance.then(undefined, () => {});
						throw new Error("mount 须同步完成，不能返回 Promise");
					}
					current = { layer, instance: instance ?? {}, holder, token };
					deliver(state);
					// 首次更新就出错时 deliver 已换到下一层。
					return failure;
				} catch (error) {
					token.alive = false;
					holder.remove();
					failed.add(layer);
					if (layer === layers.at(-1)) failure = error;
					console.warn(`插件「${layer.plugin}」替换的零件「${name}」未能挂载：`, error);
				}
			}
			switchTo(false);
			return failure;
		}

		return Object.freeze({
			/**
			 * 按登记套用：最上面可用的一层已挂着时不动，否则撤下当前的再挂。
			 * @param {object[]} next 登记的各层（按登记先后） @param {object} state 当前状态
			 * @returns {Error | undefined} 最后登记的那一层挂载失败的原因
			 */
			apply(next, state) {
				layers = next;
				const top = [...layers].reverse().find((layer) => !failed.has(layer));
				if (top && top === current?.layer) return;
				teardown();
				return mountTop(state);
			},
			/** 撤下当前这层、用新接口重新挂载（旧接口随之作废）。@param {object} state 当前状态 @returns {void} */
			remount(state) {
				if (!current) return;
				teardown();
				mountTop(state);
			},
			update: deliver,
			/**
			 * 记下插件自己写入后的状态作为去重基准：之后 Flower 改回与插件写入前相同的内容（如发送后清空）时仍会通知。
			 * @param {object} state 插件写入后的状态 @returns {void}
			 */
			note(state) {
				if (current) delivered = state;
			},
			/** @returns {boolean} 是否正由插件替换 */
			active: () => Boolean(current),
			/** @returns {HTMLElement | undefined} 当前的替换容器 */
			holder: () => current?.holder,
			/** @returns {object | undefined} 当前挂载的插件实例（mount 的返回值） */
			instance: () => current?.instance,
			/** 外层销毁：撤下插件内容，不再切回内置。@returns {void} */
			dispose: teardown,
		});
	}

	window.flowerParts = Object.freeze({ check, slot });
})();
