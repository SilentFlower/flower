import type { FailureCode } from "./types.js";

/** 宿主可识别的运行时异常。 */
export class RuntimeError extends Error {
	/**
	 * 创建可展示的异常。
	 * @param code 稳定的错误类别
	 * @param message 排除凭据与底层异常细节的说明
	 */
	constructor(
		readonly code: FailureCode,
		message: string,
	) {
		super(message);
		this.name = "RuntimeError";
	}
}
