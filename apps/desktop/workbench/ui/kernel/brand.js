/**
 * 产品名与短名，与 Main 的 brand.mjs 一致。系统层面（窗口标题、导出与分享图的抬头、版本信息）用产品名，
 * 界面里的称呼与回复署名用短名；首页字标是短名的图形写法（大写），读屏读短名。企业版的产品名由 preload 同步交来
 * （window.flower.policy.brand），短名不变。
 */
window.flowerBrand = Object.freeze({
	product: window.flower?.policy?.brand?.product ?? "Flower Desktop",
	name: "Flower",
});
