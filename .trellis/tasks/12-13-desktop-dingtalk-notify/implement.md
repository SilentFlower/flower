# 实施计划：自动化推送支持钉钉

## 改动顺序

1. `workbench/automation-notify.mjs`（见 design.md）：
   - 平台表、`channelType`、`addressHint`；
   - `noticeBody` 钉钉分支与 `dingtalkLimit`、落款；
   - `dingtalkAddress` 签名；
   - `deliver` 的地址、错误码取法与网络错误替换；
   - `platformErrors.dingtalk` 与 310000 分辨；
   - `target()` 的密钥保留条件与类型校验文案。
2. `testing/automation-notify.test.mjs`：沿用 `startHooks` 本机机器人，加 `/dingtalk` 路径，按算法独立校验 URL 上的 `timestamp`、`sign`。新增用例：
   - `channelType` 认 `oapi.dingtalk.com`；
   - 请求体：`title`、正文顺序、落款；超长时请求体 ≤ 20000 字节、截断提示在落款之前；测试消息带落款；
   - 加签：有密钥时地址带正确签名，没有密钥时地址不变；
   - 保存与编辑：钉钉保存密钥、留空沿用，列表打码取 `access_token` 末 4 位，磁盘无明文；
   - 错误码：固定码逐一核对；310000 的中文 errmsg（实测原文）与英文 `sign not match`、`keywords not in content`、`ip … not in whitelist`；未知码落到通用文案；
   - 网络错误：原因中不出现 `access_token` 与 `sign` 的值。
3. 设置表单：
   - `index.html`：钉钉单选、`notify-secret-label`、`notify-dingtalk-hint`、两处介绍文案；
   - `ui/notify-settings.js`：`types`、`hosts`、`samples`、`syncType`、文件头注释。
4. `main.mjs:1433` 注释。
5. 规格：`workbench-contracts.md` 自动化推送契约的 Signatures（`type` 加 `dingtalk`）、Contracts（钉钉请求体、加签、落款、20000 字节）和错误矩阵（钉钉各码、类型校验文案）。

## 本地验证

- `npm run test -w @flower-ai/flower-desktop`
- `npm run build`、`npm run typecheck`
- `npx biome check apps/desktop packages`

## Windows 验收

- 打候选包：`npm run package:windows -w @flower-ai/flower-desktop -- <Electron 45.3.2 zip> <SHASUMS256.txt> /mnt/d/FlowerSidebar-QA/dt-candidate-1 --version 0.1.13`。
- 新脚本 `testing/verify-dingtalk-notify-windows.mjs <EXE> <新证据目录> <Playwright> <机器人凭据 JSON>`：
  - 凭据文件为 `{ url, secret }`，脚本只从文件读，日志、截图、结论 JSON 中不出现地址与密钥。截图前确认地址框为密码态。
  - 模型用 `mock-model.mjs` 本机回环。
  - 阶段 1「添加渠道」：
    - 粘贴真实地址自动选中钉钉；
    - 密钥标签为「加签密钥（可选）」，关键词提示可见；
    - 填密钥后「发送测试」成功；
    - 保存后列表打码；
    - `notify-channels.json` 不含地址与密钥原文。
  - 阶段 2「改错密钥」：编辑时填错误密钥再「发送测试」，提示加签校验失败（真实 310000 中文 errmsg）；取消不保存。
  - 阶段 3「计划推送」：新建计划选钉钉渠道，「立即执行」，等执行记录 `push.ok === true`。
  - 真实群共收到 2 条：测试消息与「<计划名> · 已完成」。截图留在证据目录，消息显示请用户在群里确认一次。
- 回归：`verify-automation-plus-windows.mjs`（企业微信、飞书本机模拟），确认类型单选与文案改动不破坏原流程。
- 发送节奏：整次验收真实请求 3 次（含一次被拒），远低于每分钟 20 条。

## 回滚点

- 第 1 步与第 3 步相互独立：只回退表单即不能新建钉钉渠道，已有渠道仍能发送。
- 全部回退见 design.md「兼容与回滚」。
