/**
 * 产品名与短名，与渲染层 ui/kernel/brand.js 一致。系统层面（窗口标题、托盘、系统通知、诊断信息、导出文件的抬头）
 * 用产品名，界面里的称呼与回复署名用短名。可执行文件名、更新渠道、MCP 客户端名、运行时服务名与 Git 记录里的标识
 * 不随它变（它们是外部认的名字）。企业版启动时按策略换产品名（useProductName），短名不变；各处在用到时才读，
 * 所以只要在建窗、写日志之前换好。
 */
const current = { product: "Flower Desktop", name: "Flower" };
export const brand = current;

/**
 * 企业版换产品名，launchWorkbench 读到策略后调用一次。
 * @param {string} product 策略里的产品名 @returns {void}
 */
export function useProductName(product) {
	current.product = product;
}
