/**
 * node scripts/version.mjs <给人看的版本>：把标签与发布参数里的写法换成包里的版本，打印到标准输出。
 * 0.2.0-beta.2 → 0.2.0-2。流水线从标签取版本时用它，写法不对就报错：不带后缀的 0.2.0 分不清是第几个测试版。
 */
import { parseLabel } from "../workbench/desktop-version.mjs";

const [label, ...rest] = process.argv.slice(2);
const version = rest.length ? undefined : parseLabel(label);
if (!version) throw new Error(`版本要写成 0.2.0-beta.1（0.2.0 的第 1 个测试版），不能是 ${label ?? "空的"}`);
console.log(version);
