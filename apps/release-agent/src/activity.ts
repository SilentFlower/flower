/**
 * 运行状态的实时事件
 *
 * 汇总两类事件给运行状态网页:共享运行时的会话事件(工具开始 / 结果、终态)和 MR 面板结果行的变化。
 * 只在内存里保留最近一段,网页连上后先补发最近的,再推送新的;重启后历史从会话文件和 MR 面板看。
 * 推送前统一脱敏:模型的流式正文不推,工具结果按 `summarizeToolResult` 只给摘要。
 */

import type { RuntimeEvent } from "@flower-ai/agent-runtime";
import { maskSensitive } from "./ack.js";
import type { SessionMeta } from "./session-store.js";

/** 推给网页的一条事件 */
export type ActivityItem =
	| {
			kind: "runtime";
			at: number;
			session: SessionMeta;
			event: Exclude<RuntimeEvent, { type: "text_delta" }>;
	  }
	| { kind: "panel"; at: number; project: string; iid: number; title: string; status: string; result: string };

/** 自家 release_* 工具的结果是服务写的说明,原样展示;release_ack_get / release_secret_check 例外,涉及生产资源 */
const OWN_TOOL = /^release_(?!(?:ack_get|secret_check)$)/;
/** 外部查询结果(bash、读文件、ACK)只展示这么多字符 */
const QUERY_SUMMARY_CHARS = 500;
/** 自家工具结果的展示上限 */
const OWN_RESULT_CHARS = 2000;

/**
 * 工具结果的展示摘要
 *
 * 自家 release_* 工具结果原样(截断到 2000 字);bash、读文件、ACK 等外部查询可能含生产数据,
 * 打码后只留前 500 字。
 *
 * @param toolName 工具名
 * @param text 工具返回的文本段
 * @returns 可以展示的摘要
 */
export function summarizeToolResult(toolName: string, text: readonly string[]): string {
	const joined = text.join("\n");
	if (OWN_TOOL.test(toolName)) return truncate(joined, OWN_RESULT_CHARS);
	return truncate(String(maskSensitive(joined)), QUERY_SUMMARY_CHARS);
}

/**
 * 工具调用的展示目标(交给运行时的 describeTool)
 *
 * bash 给打码后的命令,release_ack_get 给命名空间 / 资源 / 名字,读写文件给路径;其余不给。
 *
 * @param toolName 工具名
 * @param args 模型给出的参数
 * @returns 展示目标;运行时最多保留 120 字
 */
export function describeToolCall(toolName: string, args: unknown): string | undefined {
	const value = typeof args === "object" && args !== null ? (args as Record<string, unknown>) : {};
	const text = (key: string) => (typeof value[key] === "string" ? (value[key] as string) : undefined);
	switch (toolName) {
		case "bash": {
			const command = text("command");
			return command ? String(maskSensitive(command.replace(/\s+/g, " ").trim())) : undefined;
		}
		case "read":
		case "write":
		case "edit":
		case "release_read_spec":
		case "release_update_spec":
		case "release_archive_spec":
			return text("path");
		case "release_find_spec": {
			const query = text("query");
			const jobs = Array.isArray(value.jobs) ? value.jobs.filter((item): item is string => typeof item === "string") : [];
			const parts = [query, jobs.length > 0 ? jobs.join("、") : undefined, text("stage")].filter(Boolean);
			return parts.length > 0 ? parts.join(" · ") : undefined;
		}
		case "release_lint_specs":
			return text("path") ?? "全仓体检";
		case "release_ack_get":
			return [text("namespace"), text("resource"), text("name")].filter(Boolean).join("/") || undefined;
		case "release_secret_check": {
			const left = formatSecretRef(value.left);
			const right = formatSecretRef(value.right);
			if (left && right) return `${left} vs ${right}`;
			return left || right || undefined;
		}
		case "release_defer":
		case "release_defer_until":
		case "release_wait_until":
		case "release_block":
		case "release_fail":
		case "release_clear_block":
		case "release_recheck":
		case "release_resume":
		case "release_retry_deploy":
		case "release_resolve_failed":
			return text("reason");
		case "release_wait_mr":
		case "release_set_deps": {
			const deps = Array.isArray(value.deps)
				? value.deps
						.map((item) => {
							if (typeof item !== "object" || item === null) return "";
							const rec = item as Record<string, unknown>;
							const project = typeof rec.project === "string" ? rec.project.split("/").pop() || rec.project : "";
							const iid = typeof rec.iid === "number" ? rec.iid : undefined;
							return project && iid ? `${project}!${iid}` : "";
						})
						.filter(Boolean)
				: [];
			const reason = text("reason");
			if (deps.length > 0) return reason ? `${deps.join("、")} · ${reason}` : deps.join("、");
			return reason || (toolName === "release_set_deps" ? "清空前置依赖" : undefined);
		}
		case "release_reorder_jobs": {
			const jobs = Array.isArray(value.jobs) ? value.jobs.filter((item): item is string => typeof item === "string") : [];
			return jobs.length > 0 ? jobs.join(" → ") : text("reason");
		}
		case "release_reply": {
			const message = text("message");
			return message ? String(maskSensitive(message.replace(/\s+/g, " ").trim())) : undefined;
		}
		case "subagent": {
			const action = text("action") ?? "run";
			if (action !== "run") return [action, text("childId") ?? text("taskId")].filter(Boolean).join(" ");
			if (Array.isArray(value.tasks) && value.tasks.length > 0) {
				const roles = value.tasks
					.map((item) =>
						typeof item === "object" && item !== null && typeof (item as Record<string, unknown>).agent === "string"
							? ((item as Record<string, unknown>).agent as string)
							: "",
					)
					.filter(Boolean);
				return roles.length > 0
					? `派出 ${value.tasks.length} 个子代理(${roles.join("、")})`
					: `派出 ${value.tasks.length} 个子代理`;
			}
			return [text("agent"), text("title")].filter(Boolean).join(": ") || undefined;
		}
		default:
			return undefined;
	}
}

/**
 * 事件汇总:最近若干条的环形缓冲 + 订阅
 */
export class ActivityHub {
	private readonly items: ActivityItem[] = [];
	private readonly listeners = new Set<(item: ActivityItem) => void>();

	/**
	 * @param capacity 内存里保留的条数
	 */
	constructor(private readonly capacity = 500) {}

	/**
	 * 发布一条会话事件:丢掉流式正文,工具结果换成摘要
	 *
	 * @param session 会话信息
	 * @param event 运行时事件
	 */
	publishRuntime(session: SessionMeta, event: RuntimeEvent): void {
		if (event.type === "text_delta") return;
		const safe =
			event.type === "tool_result" ? { ...event, text: [summarizeToolResult(event.toolName, event.text)] } : event;
		this.publish({ kind: "runtime", at: event.at, session, event: safe });
	}

	/**
	 * 发布一条面板结果行变化
	 *
	 * @param change MR 与新的状态、结果行
	 */
	publishPanel(change: { project: string; iid: number; title: string; status: string; result: string }): void {
		this.publish({ kind: "panel", at: Date.now(), ...change });
	}

	/**
	 * 最近的事件,按时间先后
	 *
	 * @returns 事件副本
	 */
	recent(): ActivityItem[] {
		return [...this.items];
	}

	/**
	 * 订阅新事件
	 *
	 * @param listener 收到一条事件时调用;抛错只影响它自己
	 * @returns 取消订阅
	 */
	subscribe(listener: (item: ActivityItem) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private publish(item: ActivityItem): void {
		this.items.push(item);
		if (this.items.length > this.capacity) this.items.splice(0, this.items.length - this.capacity);
		for (const listener of this.listeners) {
			try {
				listener(item);
			} catch {
				// 单个网页连接断开或出错不影响其它订阅者
			}
		}
	}
}

/**
 * 将 release_secret_check 的单侧引用格式化为可读且不含明文的目标摘要
 *
 * @param raw 工具入参中的单侧 Secret 引用对象
 * @returns 形如 `namespace/name:key[.path]` 的展示文本
 */
export function formatSecretRef(raw: unknown): string | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const rec = raw as Record<string, unknown>;
	const namespace = typeof rec.namespace === "string" ? rec.namespace.trim() : "";
	const name = typeof rec.name === "string" ? rec.name.trim() : "";
	const key = typeof rec.key === "string" ? rec.key.trim() : "";
	const base = [namespace, name].filter(Boolean).join("/");
	if (!base && !key) return undefined;
	const jsonPath = Array.isArray(rec.jsonPath)
		? rec.jsonPath.filter((seg): seg is string => typeof seg === "string" && seg.length > 0)
		: [];
	const suffix = jsonPath.length > 0 ? `${key}.${jsonPath.join(".")}` : key;
	return suffix ? `${base}:${suffix}` : base;
}

function truncate(text: string, limit: number): string {
	return text.length > limit ? `${text.slice(0, limit)}…` : text;
}
