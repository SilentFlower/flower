// 主工作台一侧：只记录本页 CSP 拦截，确认放宽只发生在独立页面里。
document.addEventListener("securitypolicyviolation", (e) => console.error(`HOST-CSP ${e.violatedDirective} ${e.blockedURI}`));
let ready = 0;
window.addEventListener("message", (event) => {
	if (event.data === "ready" && ++ready === 2) setTimeout(() => console.log("SHOT editor-and-diff"), 600);
});
window.shotDone = (name) => {
	const frames = [document.getElementById("viewer").contentWindow, document.getElementById("differ").contentWindow];
	const next = { "editor-and-diff": "find", find: "sticky", sticky: "last" }[name];
	if (!next) return;
	for (const frame of frames) frame.postMessage(next, "*");
	setTimeout(() => console.log(`SHOT ${next}`), 900);
};
