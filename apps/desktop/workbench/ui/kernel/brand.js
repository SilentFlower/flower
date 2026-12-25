/**
 * 产品名、短名与助手头像，与 Main 的 brand.mjs 一致。系统层面（窗口标题、导出与分享图的抬头、版本信息）用产品名，
 * 界面里的称呼与回复署名用短名；首页字标是短名的图形写法（大写），读屏读短名。企业版的产品名、短名（product.shortName）
 * 与头像（product.avatar）由 preload 同步交来（window.flower.policy.brand）；头像是字节，这里转成 blob 地址
 * （页面 CSP 的 img-src 放行 blob:，data 地址会被拦），没给时用内置吉祥物。
 */
window.flowerBrand = (() => {
	const brand = window.flower?.policy?.brand;
	const avatar = brand?.avatar
		? URL.createObjectURL(new Blob([brand.avatar.bytes], { type: brand.avatar.type }))
		: "./ui/flower-avatar.webp";
	return Object.freeze({
		product: brand?.product ?? "Flower Desktop",
		name: brand?.name ?? "Flower",
		avatar,
	});
})();
