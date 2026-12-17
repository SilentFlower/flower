# 验收记录：自动化推送支持钉钉

## 候选包

- `dt-candidate-1`：`npm run package:windows -w @flower-ai/flower-desktop -- <官方 Electron 45.3.2 zip> <SHASUMS256.txt> /mnt/d/FlowerSidebar-QA/dt-candidate-1 --version 0.1.13`。
  - ASAR SHA-256 `b7e42c83dc8584500e02aea866b0ed8839b36266985a56d80fcb31a4627610d4`，181,073,719 字节。
  - 版本号 0.1.13 仅用于本地验收，含已交付的「/」菜单修复。

## 本地

- `npm run test -w @flower-ai/flower-desktop`：353 项，351 通过、2 跳过、0 失败。
  - `automation-notify.test.mjs` 共 8 项，新增钉钉加签与保存、钉钉连不上不泄露两项。
  - 原有的渠道识别、校验、消息格式、错误翻译用例补入钉钉。
- `npm run build`、`npm run typecheck`：退出码 0。
- `npx biome check apps/desktop packages`：无问题。

## 测试机器人

- 用户提供的钉钉测试群机器人：已开加签，未设关键词。
- 凭据只存在仓库外的 `D:\FlowerSidebar-QA\dingtalk-robot.json`，不入库，不出现在任务文件中。
- 规划时用 Python 探测两次：
  - 错误密钥：钉钉拒收，返回 `310000`，errmsg 为中文「错误描述:机器人发送签名不匹配;…」，已写入单元测试替身。
  - 正确密钥、正文不含关键词：`errcode 0`，群里收到一条「钉钉推送连通测试：正文不含关键词（可忽略）」。

## Windows

### 新验收 `verify-dingtalk-notify-windows.mjs`（`dt1`，`dt-candidate-1`）

| 阶段 | 结果 |
| --- | --- |
| 1 添加渠道 | 粘贴钉钉地址自动选中钉钉；显示「加签密钥（可选）」与关键词提示；填密钥后发送测试成功（真实群第 1 条）；列表打码「oapi.dingtalk.com · ••••482c」、徽标「钉钉」；`notify-channels.json` 无明文 |
| 2 改错密钥 | 编辑时地址留空保留；填错误加签密钥再发送测试，钉钉拒收（310000），提示「加签校验失败…」；取消不保存 |
| 3 计划推送 | 计划选钉钉渠道，「立即执行」成功后推送成功（真实群第 2 条「钉钉验收计划 · 已完成」），执行记录 `push.ok` 为真 |
| 凭据检查 | 关闭应用后逐个读取证据目录（含本机资料目录）92 个文件，没有 `access_token` 与加签密钥原文 |

- 结论与截图在 `D:\FlowerSidebar-QA\dt1-dingtalk`：`钉钉推送验收.json`，以及 `01`～`04` 截图。截图前脚本断言地址与密钥框为密码态。
- 群里的实际显示（Markdown 排版、落款）待用户在测试群里确认。

### 回归 `verify-automation-plus-windows.mjs`（`dt2`）

- 7 个阶段全部通过：
  - 模板库；
  - 间隔与 Cron；
  - 推送渠道：企业微信、飞书识别、测试、打码、留空保留、签名错误；
  - 推送与自动归档；
  - 复制计划；
  - 删除在用渠道；
  - 深色 660 像素窄窗无横向溢出。
