/**
 * 插件页面代码登记的工具（ctx.tools.register）在主进程的一侧：页面把每个插件的工具描述整份交来，主进程按 MCP 工具的形状
 * 交给 worker；调用经审批后发给页面执行、等页面交回结果。超时、运行取消、插件停用与页面崩溃都会如实结束调用。
 * 设计见任务 12-23-desktop-plugin-capability 的 design.md 第 3.6 节。
 */
import { randomUUID } from "node:crypto";
import { normalizeMcpInputSchema } from "@earendil-works/pi-mcp";
import { toolResult } from "./extension-host.mjs";

const toolNamePattern = /^[a-z][a-z0-9_]{0,47}$/;
// 模型侧函数名上限 64 个字符：plugin__<id>__<name> 超出时登记即报错，而不是到请求时才被服务商拒绝。
const toolNameLimit = 64;
const toolLimit = 50;
const descriptionLimit = 4000;
const schemaLimit = 32 * 1024;
const defaultTimeout = 60;

/**
 * 校验页面交来的一个工具描述。
 * @param {string} id 插件 id @param {unknown} item 描述
 * @returns {{name: string, toolName: string, description: string, inputSchema: object, readOnly: boolean, timeout: number, instance: number}} 工具
 */
function descriptorOf(id, item) {
	const { name, description, inputSchema, readOnly, timeout = defaultTimeout, instance } = item ?? {};
	if (typeof name !== "string" || !toolNamePattern.test(name))
		throw new Error("工具名只能用小写字母、数字与下划线，以字母开头，最长 48 个字符");
	const toolName = `plugin__${id.replaceAll("-", "_")}__${name}`;
	if (toolName.length > toolNameLimit)
		throw new Error(`工具全名 ${toolName} 超过 ${toolNameLimit} 个字符，请缩短工具名`);
	if (typeof description !== "string" || !description.trim() || description.length > descriptionLimit)
		throw new Error(`工具「${name}」要有说明 description（最多 ${descriptionLimit} 字）`);
	const schema =
		inputSchema && typeof inputSchema === "object" && !Array.isArray(inputSchema) ? inputSchema : { type: "object" };
	if (JSON.stringify(schema).length > schemaLimit) throw new Error(`工具「${name}」的 inputSchema 太大`);
	if (!Number.isInteger(timeout) || timeout < 1 || timeout > 600)
		throw new Error(`工具「${name}」的 timeout 要是 1～600 秒`);
	if (!Number.isSafeInteger(instance)) throw new Error(`工具「${name}」缺少登记标识`);
	return {
		name,
		toolName,
		description: description.trim(),
		inputSchema: normalizeMcpInputSchema(schema),
		readOnly: readOnly === true,
		timeout,
		instance,
	};
}

/**
 * 创建页面工具的主进程侧。
 * @param {object} options 选项
 * @param {(message: object) => void} options.send 发给页面（flower:update）
 * @returns {object} 页面工具
 */
export function createPageTools({ send }) {
	// 插件 id → { name: 插件名, tools: Map(工具名 → 描述) }
	const registered = new Map();
	// 调用编号 → { id, name, finish(error) }
	const pending = new Map();

	/** 结束一批进行中的调用（插件停用、工具撤下、页面崩溃）。@param {(call: object) => boolean} match 要结束的 @param {string} message 原因 */
	function fail(match, message) {
		for (const call of [...pending.values()]) if (match(call)) call.finish(new Error(message));
	}

	return Object.freeze({
		/**
		 * 页面交来一个插件的全部工具描述（每次登记或撤下都整份交来）；撤下的工具进行中的调用如实失败。
		 * @param {{id: string, name: string}} plugin 生效中的插件 @param {unknown} descriptors 工具描述
		 * @returns {void}
		 */
		update(plugin, descriptors) {
			if (!Array.isArray(descriptors) || descriptors.length > toolLimit)
				throw new Error(`每个插件最多登记 ${toolLimit} 个工具`);
			const tools = new Map();
			for (const item of descriptors) {
				const tool = descriptorOf(plugin.id, item);
				if (tools.has(tool.name)) throw new Error(`工具「${tool.name}」已登记`);
				tools.set(tool.name, tool);
			}
			if (tools.size) registered.set(plugin.id, { name: plugin.name, tools });
			else registered.delete(plugin.id);
			fail(
				(call) => call.id === plugin.id && tools.get(call.name)?.instance !== call.instance,
				"插件工具已撤下，请重试。",
			);
		},

		/**
		 * 交给 worker 的工具描述，形状同 MCP 工具（键 u:<插件 id>）。
		 * @param {Set<string>} live 生效中的插件 id @returns {object[]} 工具描述
		 */
		tools(live) {
			return [...registered].flatMap(([id, { name, tools }]) =>
				live.has(id)
					? [...tools.values()].map((tool) => ({
							key: `u:${id}`,
							server: name,
							tool: tool.name,
							toolName: tool.toolName,
							// 每次登记都是新的标识：审批期间插件升级或重载（重新登记）就不执行新代码，让模型重试。
							revision: `page:${tool.instance}`,
							description: tool.description,
							inputSchema: tool.inputSchema,
							readOnly: tool.readOnly,
						}))
					: [],
			);
		},

		/** 插件名（审批卡用），没有登记工具时为空。@param {string} key 连接键 @returns {string | undefined} 插件名 */
		label: (key) => registered.get(key.slice(2))?.name,

		/** 工具当前的版本标识。@param {string} key 连接键 @param {string} name 工具名 @returns {string | undefined} 标识 */
		revision(key, name) {
			const tool = registered.get(key.slice(2))?.tools.get(name);
			return tool && `page:${tool.instance}`;
		},

		/**
		 * 发给页面执行并等结果（审批已在调用方完成）。超时与运行取消时通知页面中止。
		 * @param {string} key 连接键 @param {string} name 工具名 @param {object} input 参数
		 * @param {{signal?: AbortSignal, session: string}} context 取消信号与发起会话
		 * @returns {Promise<{content: object[], isError: boolean}>} 模型内容
		 */
		call(key, name, input, { signal, session }) {
			const id = key.slice(2);
			const tool = registered.get(id)?.tools.get(name);
			if (!tool) return Promise.reject(new Error("插件工具已不可用。"));
			const callId = randomUUID();
			return new Promise((resolve, reject) => {
				let timer;
				const finish = (error, value) => {
					if (!pending.delete(callId)) return;
					clearTimeout(timer);
					signal?.removeEventListener("abort", abort);
					if (error) {
						send({ kind: "plugin-tool-cancel", callId });
						reject(error);
					} else resolve(value);
				};
				const abort = () => finish(signal.reason ?? new Error("已取消"));
				pending.set(callId, { id, name, instance: tool.instance, finish });
				if (signal?.aborted) return abort();
				signal?.addEventListener("abort", abort, { once: true });
				timer = setTimeout(
					() => finish(new Error(`插件工具「${name}」超过 ${tool.timeout} 秒没有结果`)),
					tool.timeout * 1000,
				);
				send({ kind: "plugin-tool-call", callId, id, name, instance: tool.instance, input, session });
			});
		},

		/**
		 * 页面交回结果；调用已结束（超时、取消）时丢弃。
		 * @param {string} callId 调用编号 @param {unknown} result 页面整理过的结果 @returns {Promise<void>}
		 */
		async result(callId, result) {
			const call = pending.get(callId);
			if (!call) return;
			const value = await toolResult(result);
			call.finish(undefined, value);
		},

		/**
		 * 插件停用、卸载或不再发布：结束它们进行中的调用。登记留着（交给模型时按生效过滤），页面撤下插件时会整份交来空列表。
		 * @param {Set<string>} keep 仍生效的插件 id @returns {void}
		 */
		drop(keep) {
			fail((call) => !keep.has(call.id), "插件已停用，工具调用已取消。");
		},

		/** 页面崩溃或窗口关闭：页面里的工具都不在了。@returns {void} */
		reset() {
			registered.clear();
			fail(() => true, "页面已重新加载，插件工具调用已取消。");
		},
	});
}
