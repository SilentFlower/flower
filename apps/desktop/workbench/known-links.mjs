/**
 * 不需要 AI 判断就能放行的网址：用户亲口给的、搜索结果给的、已读网页里同站的链接，以及常用搜索引擎的结果页。
 * 打开网页的风险在于模型把数据拼进网址带出去；这些网址不是模型拼的（搜索词与不经审批的 web_search 相同），再问一次模型只是多等几秒。
 * 拒绝规则与企业裁决在调用方先行判断，这里只决定要不要请模型审核。
 */

const sessionLimit = 100;
const linkLimit = 1000;
const queryLimit = 200;
// 正文里的网址：到空白、中文标点、引号或括号为止；末尾的句读另外去掉。
const addressText = /https?:\/\/[^\s"'<>`，。；、！？（）【】《》「」]+/gi;
// 用户常只说域名（「打开 example.com 看看」）。只认这些常见后缀：.md、.py、.sh 等也是真实的顶级域，会把 README.md 当成网站。
const domainText =
	/(?<![\w@./:\\-])(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+(?:com|cn|net|org|gov|edu|io|ai|dev|app|co|cc|top|tech|info|hk|tw|jp|uk|de|eu)(?![\w-]|\.\w|[/:\\]\w)/gi;
const hrefText = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;

// 搜索引擎：网站 → 结果页路径与搜索词参数。只认这一个参数加上下面的翻页参数，其余参数交给审核。
const engines = new Map([
	["www.bing.com", ["/search", "q"]],
	["cn.bing.com", ["/search", "q"]],
	["www.baidu.com", ["/s", "wd"]],
	["www.google.com", ["/search", "q"]],
	["www.sogou.com", ["/web", "query"]],
	["www.so.com", ["/s", "q"]],
	["duckduckgo.com", ["/", "q"]],
]);
const paging = new Set(["first", "pn", "start", "page"]);

/** 可以打开的网址，带账号密码的不算。@param {string} text 网址 @param {URL} [base] 相对地址的基准 @returns {URL | undefined} 网址 */
function webUrl(text, base) {
	const url = URL.parse(text, base);
	return url && /^https?:$/.test(url.protocol) && !url.username && !url.password ? url : undefined;
}

/**
 * 本机与内网地址。搜索结果或网页里出现的这类链接不算已知，免得网页借模型去点本机、路由器上的操作。
 * @param {string} host 主机名（URL 已把各种写法的 IPv4 规整成点分十进制）
 * @returns {boolean} 是否本机或内网
 */
export function isPrivateHost(host) {
	const name = host.replace(/^\[|\]$/g, "").replace(/\.$/, "");
	if (name.includes(":")) return /^(?:::|f[cd]|fe[89ab])/.test(name);
	if (
		/^(?:0|10|127)\.|^169\.254\.|^192\.168\.|^172\.(?:1[6-9]|2\d|3[01])\.|^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(
			name,
		)
	)
		return /^\d+(?:\.\d+){3}$/.test(name);
	return !name.includes(".") || /\.(?:local|internal|lan|home|corp|localhost)$/.test(name);
}

/** 是否常用搜索引擎的首页或结果页。@param {URL} url 网址 @returns {boolean} 是否 */
function isSearchPage(url) {
	const engine = engines.get(url.host);
	if (!engine || url.protocol !== "https:" || url.hash) return false;
	if (url.pathname === "/" && !url.search) return true;
	const [path, term] = engine;
	const entries = [...url.searchParams];
	return (
		url.pathname === path &&
		entries.filter(([key]) => key === term).length === 1 &&
		entries.every(([key, value]) =>
			key === term ? value.length <= queryLimit : paging.has(key) && /^\d{1,6}$/.test(value),
		)
	);
}

/**
 * 按会话记住已知网址。只在内存中，重启后重新积累（没记住的照常交给审核）。
 * @returns {{said: (session: string, text: string) => void, found: (session: string, urls: string[]) => void,
 *   page: (session: string, address: string, html: string) => void, known: (session: string, address: string) => boolean}}
 *   said 记用户亲口写的文字，found 记搜索结果，page 记读过的网页里同站的链接，known 判断能否直接放行
 */
export function createKnownLinks() {
	const sessions = new Map();

	function entry(session) {
		const value = sessions.get(session) ?? { links: new Set(), hosts: new Set() };
		// 重新放到最后：超出上限时先忘掉最久没用的会话。
		sessions.delete(session);
		sessions.set(session, value);
		if (sessions.size > sessionLimit) sessions.delete(sessions.keys().next().value);
		return value;
	}
	function add(set, value) {
		set.add(value);
		if (set.size > linkLimit) set.delete(set.values().next().value);
	}
	/** 记下网址；页内锚点不发给网站，去掉锚点的也算同一个。@param {Set<string>} links 已知网址 @param {URL} url 网址 @returns {void} */
	function addLink(links, url) {
		add(links, url.href);
		if (url.hash) add(links, url.href.slice(0, -url.hash.length));
	}

	return {
		said(session, text) {
			if (typeof text !== "string" || !text) return;
			const { links, hosts } = entry(session);
			for (const [match] of text.matchAll(addressText)) {
				const url = webUrl(match.replace(/[.,;:!?)\]}]+$/, ""));
				if (!url) continue;
				addLink(links, url);
			}
			for (const [match] of text.replace(addressText, " ").matchAll(domainText)) add(hosts, match.toLowerCase());
		},
		found(session, urls) {
			const { links } = entry(session);
			for (const address of urls) {
				const url = typeof address === "string" ? webUrl(address) : undefined;
				if (url && !isPrivateHost(url.hostname)) addLink(links, url);
			}
		},
		page(session, address, html) {
			const base = webUrl(address);
			if (!base || typeof html !== "string") return;
			const { links } = entry(session);
			for (const [, double, single] of html.matchAll(hrefText)) {
				const url = webUrl((double ?? single).trim().replaceAll("&amp;", "&"), base);
				// 只认同站：网站链接到自己的页面不多给它任何能力，链到别处的仍交给审核。
				if (url?.origin === base.origin) addLink(links, url);
			}
		},
		known(session, address) {
			const url = webUrl(address);
			if (!url) return false;
			if (isSearchPage(url)) return true;
			const value = sessions.get(session);
			if (!value) return false;
			if (value.links.has(url.href)) return true;
			// 用户只说了域名：放行它的 https 首页（带不带 www 都算），别的页面不算用户点名。
			if (url.protocol !== "https:" || url.pathname !== "/" || url.search || url.hash) return false;
			return value.hosts.has(url.host) || value.hosts.has(url.host.replace(/^www\./, ""));
		},
	};
}
