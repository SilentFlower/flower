# 验证记录：用量与费用

## 候选包

- `uc-candidate-3`：`npm run package:windows -w @flower-ai/flower-desktop -- <官方 Electron 45.3.2 zip> <SHASUMS256.txt> /mnt/d/FlowerSidebar-QA/uc-candidate-3 --version 0.1.12`。
  - ASAR SHA-256 `02dd85b3b0122c46c37c59f60b52a2757f2de8287b33e5d8011cffcac43cf1e8`，180,713,985 字节，比改动前的 `vu-candidate-1`（`16f0095a…`，180,672,596 字节）多约 41 KB。
  - 版本号 0.1.12 仅用于本地验收。
- 之前的两个候选包：
  - `uc-candidate-1`：统计页标题下的「10 日 起记录」多了空格；
  - `uc-candidate-2`：速度在大数时没有千分位（`300000 tokens/秒`）。
  - 两处修好后，柱状图又加了柱条限宽，打成 `uc-candidate-3`。最终结果都在 `uc-candidate-3` 上取得。

- `uc-candidate-4`：Check-All 修复（CHK-001～003）后重打，ASAR SHA-256 `be4f06321ef7d52e37f27da2a2b84b856ec6449affc99523a55d5c6be355684c`，180,716,028 字节。修复相关脚本在它上面重跑（`uc4-*`，见文末「Check-All 修复后」）。

## Linux

- `npm test -w @flower-ai/flower-desktop`：283 项，281 通过，2 项 Windows 专用跳过（Check-All 修复后的最终结果）。
  - 新增 `testing/usage.test.mjs` 6 项：格式化、账本、gateway 采集，以及经真实 Main 的三条流程（其中一条覆盖侧边追问与分叉）；
  - `testing/model-library.test.mjs` 新增单价 1 项。
- 根目录 `npm run build && npm run typecheck`：通过。
- `npx biome check apps/desktop`：通过。
- `git diff --check`：通过。

## Windows（私有桌面，`uc-candidate-3`）

新验收脚本 `verify-usage-windows.mjs`：通过（`D:\FlowerSidebar-QA\uc3-usage`，结论在 `用量验收.json`）。

| 验收标准 | 结论 | 证据 |
| --- | --- | --- |
| 一轮含两次工具调用：标题行与浮层等于三次调用之和 | 没有单价的模型显示「3,600 tokens」。浮层列出：模型 local-test、输入 3,000（缓存命中 1,800）、输出 600（推理 120）、调用 3 次模型 | `01-标题行用量-浅色.png`、`02-标题行用量-深色.png` |
| 三种单价来源 | 识别不到时只显示 tokens；手动人民币 2/8 显示「3,600 tokens · ¥0.011」；deepseek-flash 按官方标价显示「3,600 tokens · $0.0011」。编辑页提示自动识别的标价与来源 | `03-模型单价-自动识别.png` |
| 单价校验 | 只填缓存命中时提示「请同时填写输入和输出单价」；填 -1 时提示「0 到 10000」 | 脚本阶段 2 |
| 失败轮次 | 第二次调用被拒绝（400）：标题行显示「1,200 tokens · $0.0004」，调用 2 次 | 脚本阶段 3 |
| 统计页 | 近 7 天合计 12,060 tokens，美元、人民币分列，7 根柱条，按模型 2 行；今天不画柱状图；近 30 天 30 根；全部有柱条；标题下写明起始日期 | `04-统计页-近7天-浅色.png`、`05-统计页-全部-深色.png` |
| 删除会话、重启 | 重启后标题行用量与统计页不变；删除会话后每轮用量文件删除，统计页不变 | 脚本阶段 5 |
| 升级前的回答 | 删掉每轮用量文件来模拟升级前：标题行「3,600 tokens」，浮层只有输入、输出两行，并注明「升级前的回答只记录了 tokens。」 | `06-升级前的回答.png` |
| 窄窗口 | 660 像素宽：标题行与统计页没有横向溢出 | `07-窄窗统计页.png`、`08-窄窗标题行.png` |

子代理计入父轮次、自动标题与手动压缩只计入统计页，由 Linux 的 `usage.test.mjs` 经真实 Main 验证。界面上这两类与普通轮次走同一条显示路径。

### 回归（`uc3-*`，补跑 `uc3r-*`）

| 脚本 | 结果 | 说明 |
| --- | --- | --- |
| `verify-usage-windows.mjs` | 通过 | |
| `verify-model-suite-windows.mjs` | 通过 | |
| `verify-model-presets-windows.mjs` | 补跑通过 | 首轮在 `:179` 失败：逐字比较模型摘要时只去掉了 `context`。已按约定同时去掉展示用的 `pricing` |
| `verify-model-catalog-restart-windows.mjs` | `:124` 失败，既有漂移 | 换 Key 后重新读取模型列表，档位为 `low` 而不是 `default`。改动前的 `vu-candidate-1` 上同样失败（`uc0base-model-catalog-restart`）。第 4 批起，未选档位落到最左档（`model-library.mjs` 的 `selection`），脚本断言没有更新 |
| `verify-settings-pages-windows.mjs` | 补跑通过 | 首轮在 `:200` 失败：设置栏目从 8 个变为 9 个（新增「用量」），已更新断言 |
| `verify-diagnostics-windows.mjs` | 通过 | |
| `verify-model-reliability-windows.mjs` | 补跑通过 | 首轮的批处理漏了 `--tls` 参数 |
| `verify-regenerate-shortcuts-windows.mjs` | 通过 | |
| `verify-ink-session-windows.mjs` | 通过 | |
| `verify-subagents-windows.mjs` | 通过 | |
| `verify-workbench-visual-windows.mjs` | 补跑通过 | 首轮 `:47`（自动化表单按 Esc 放弃后立即断言计划列表可见）失败一次；同一候选包重跑通过，`vu-candidate-1` 上也通过（`uc0base-visual`），属偶发时序 |
| `verify-windows.mjs` | 通过 | |

## 截图核对

- 标题行：用量跟在状态后面，前面有分隔点。浮层在文字下方，不遮挡操作按钮，浅深两种主题都清楚。窄窗口下浮层仍在视口内。
- 模型编辑页：单价组排在「上下文窗口」之后，币种和三项单价一行排开；占位文字显示识别到的标价。
- 统计页：合计卡、柱状图、按模型表格的边框与圆角走墨刻 token；深色主题可读。只有一天时柱条限宽，不再撑满整行。

## Check-All 修复后（`uc-candidate-4`）

- CHK-001：侧边追问的历史行合并已记账的用量，运行中按侧边追问会话推送，渲染层转给侧边追问视图。
- CHK-002：分叉、编辑重发、回退时，把保留轮次的每轮用量复制到新会话，统计不重复计入；分叉失败时随新会话删除。
- CHK-003：单价分组标题改用 `--text-l`。
- Linux：`usage.test.mjs` 新增「侧边追问的回答带上已记账的用量并收到推送；分叉出的会话沿用复制轮次的用量，统计不重复计入」；全量 283 项，281 通过，2 项跳过；根目录构建、类型检查与 Biome 通过。

| 脚本 | 结果 | 说明 |
| --- | --- | --- |
| `verify-usage-windows.mjs` | 通过 | `uc4-usage` |
| `verify-right-panel-windows.mjs` | 通过 | 覆盖右栏侧边追问，`uc4-panel` |
| `verify-ux-tier3-windows.mjs` | `:379` 失败，既有漂移 | 分叉与回退预览之前的步骤都通过；`:379`「非 Git 工作区撤销」等待「已撤销」超时，与 `12-09-desktop-settings-pages/verification.md` 记录的既有漂移相同 |
| `verify-model-suite-windows.mjs` | 通过 | 覆盖模型编辑页字号改动处，`uc4-model-suite` |
