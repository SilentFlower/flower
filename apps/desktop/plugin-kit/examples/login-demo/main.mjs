// 演示令牌的有效期（分钟）可在设置页里选：调短后很快就会到刷新与到期，配合「刷新失败」演示回到登录界面。
const lifetimes = [2, 6, 30];
const minute = 60_000;

/**
 * 给用户名签一个演示身份。真实扩展在这里换取企业账号服务的令牌。
 * @param {string} name 用户名 @param {number} lifetime 有效期（分钟） @returns {object} 身份
 */
function identityOf(name, lifetime) {
	return {
		user: { id: `demo:${name}`, name },
		token: `demo-${Date.now()}`,
		expiresAt: Date.now() + lifetime * minute,
	};
}

/**
 * 主进程入口：企业策略 login.extension 指定本扩展时才有 api.login。
 * @param {object} api 扩展接口（见 plugin-kit/README.md「受信扩展」与「登录扩展」）
 * @returns {Promise<void>} 激活完成
 */
export async function activate(api) {
	const settings = async () => ({
		lifetime: (await api.storage.get("lifetime")) ?? 30,
		failRefresh: (await api.storage.get("failRefresh")) === true,
	});
	api.login.provide({
		// 启动时的静默登录：上次登录的账号还在就直接登录，否则显示登录界面。
		async signIn({ silent }) {
			const name = silent ? await api.secrets.get("account") : undefined;
			return name ? identityOf(name, (await settings()).lifetime) : undefined;
		},
		async refresh(identity) {
			const { lifetime, failRefresh } = await settings();
			if (failRefresh) throw new Error("演示：令牌刷新失败");
			return identityOf(identity.user.name, lifetime);
		},
		// 退出登录：删掉保存的账号，下次启动不再静默登录。
		async signOut() {
			await api.secrets.delete("account");
		},
	});
	// 登录界面的提交：登录前就要能调，所以带 gate。只有带 gate 的方法在登录前可用，别的方法等登录后才放行。
	api.ipc.handle(
		"sign-in",
		async (name) => {
			const text = typeof name === "string" ? name.trim() : "";
			if (!text || text.length > 40) throw new Error("请输入 1～40 字的用户名");
			// 系统不支持加密保存时照样登录，只是下次启动要重新输入。
			await api.secrets.set("account", text).catch((error) => api.log({ message: `账号没能保存：${error.message}` }));
			return api.login.complete(identityOf(text, (await settings()).lifetime));
		},
		{ gate: true },
	);
	api.ipc.handle("settings", settings);
	api.ipc.handle("save-settings", async ({ lifetime, failRefresh } = {}) => {
		if (!lifetimes.includes(lifetime)) throw new Error("有效期只能选 2、6 或 30 分钟");
		await api.storage.set("lifetime", lifetime);
		await api.storage.set("failRefresh", failRefresh === true);
		return settings();
	});
}
