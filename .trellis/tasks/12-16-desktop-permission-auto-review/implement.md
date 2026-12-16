# Implement — 去掉「请求批准」档，「自动编辑」加 AI 自动审核

## 步骤

- [x] 1. `permissions.mjs`：三档、默认值表、`migrateWriteMode`；`permissions.test.mjs` 改三档并测迁移。
- [x] 2. 读盘迁移与校验：`main.mjs`（`writeModes`、`storedWriteMode`、`set-write-mode`）、`partners.mjs`、`automation.mjs`、`first-session.mjs`；对应单测补「旧值 `ask` 读为 `auto`、保存 `ask` 被拒」。
- [x] 3. 界面去掉「请求批准」：`index.html` 档位菜单与两处下拉，`ui/workbench-automation.js` 模板与说明，`renderer.js`、`ui/partner-settings.js` 中按档位写的说明。
- [x] 4. `auto-review.mjs`：`reviewContext`、`parseReview`；新增 `testing/auto-review.test.mjs`（上下文含命令、工作区与用户消息、分隔块声明；JSON、围栏 JSON、乱码、非布尔、超长理由）。
- [x] 5. 审核设置：`workbench.json` 的 `autoReview` 读写、`state().autoReview`、`set-auto-review`（preload + handle），设置 › 权限规则「AI 自动审核」组（开关、审核用模型、缺失提示）。
- [x] 6. Main 审核流程：`permissionDecision` 返回 `{decision, reason}`，`authorizeTool` 审核分支、会话缓存、`reviewTool` 选模型与超时、`tool-review` 帧、日志、`prompt.review`。
- [x] 7. 界面显示：审批卡 `.approval-review`、工具步骤 `.tool-reviewed`、档位说明随开关切换。
- [x] 8. 集成测试 `testing/auto-review-desktop.test.mjs`（真实 Main + mock 模型）：放行直接运行并发 `tool-review`；不放行、乱码、超时出卡并带 `review`；关闭审核出卡且不请求；工作区外、.git、网站、只读命令不请求审核模型；同命令第二次不再请求；另选审核用模型时请求发给该模型；子代理与群成员按父会话审核；旧资料 `ask` 迁为 `auto`。
- [x] 9. 既有测试改档位：用到 `ask` 的单测和集成测试改为「自动编辑 + 关闭审核」或用工作区外写入触发审批卡，全量通过。
- [x] 10. 文档：`README.Windows.txt`、`workbench/ui/README.md` 改为三档与自动审核说明。
- [x] 11. Windows：
  - 新增 `verify-auto-review-windows.mjs`：mock 模型放行与不放行两条命令、审批卡理由、工具步骤标记、设置页开关与模型、旧资料迁移。
  - 用到 `ask` 的既有 Windows 验收脚本改档位，抽取受影响的回归跑一遍。
- [x] 12. 规范：`workbench-contracts.md` 的工具权限四档裁决改为三档并加审核契约，`windows-verification.md` 补新脚本。

## 验证命令

```bash
node --test apps/desktop/testing/permissions.test.mjs apps/desktop/testing/auto-review.test.mjs
node --test apps/desktop/testing/auto-review-desktop.test.mjs
npm test -w @flower-ai/flower-desktop
npm run build && npm run typecheck
npx biome check apps/desktop
git diff --check
```

## 回退点

- 步骤 1–3（档位与迁移）与步骤 4–8（审核）可分开回退。审核分支只在 `authorizeTool` 一处接入，去掉即回到「自动编辑下命令先问」。
