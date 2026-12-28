/** 诊断包的子进程入口（utilityProcess）：收一件活，做完回报。主进程用完就结束它。 */
import { packContents, preparePack, zipPack } from "./diagnostic-pack.mjs";

const actions = { contents: packContents, prepare: preparePack, zip: zipPack };
process.parentPort.on("message", ({ data: { id, method, args } }) => {
	Promise.resolve()
		.then(() => actions[method](args))
		.then(
			(result) => process.parentPort.postMessage({ id, result }),
			(error) => process.parentPort.postMessage({ id, error: error.message }),
		);
});
