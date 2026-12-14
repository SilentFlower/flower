# 设计：自动化推送支持钉钉

## 边界

- 改动集中在 `workbench/automation-notify.mjs`（Main，组装、签名、发送、报错翻译）和设置表单（`index.html`、`ui/notify-settings.js`）。
- IPC、`notify-channels.json` 结构、自动化账本、推送时机都不变：
  - 新类型只是 `type: "dingtalk"`；
  - `sealed` 里照旧放 `{ url, secret? }`。

## automation-notify.mjs

- 平台表：`platforms` 加 `dingtalk: "钉钉"`。
- 识别：
  - `channelType` 认 `oapi.dingtalk.com`；
  - `addressHint` 钉钉取 `access_token` 参数末 4 位。
- 请求体 `noticeBody("dingtalk", notice, …)`：

```js
{ msgtype: "markdown", markdown: { title: "<计划名> · <状态>", text } }
// text：
// #### <计划名> · <状态>
//
// > 工作区：<工作区>
//
// > 开始：<12 月 14 日 09:00>
//
// <回复正文>
//
// ——来自 Flower 自动化
```

  - 钉钉 Markdown 对单个换行的处理不稳定，段落之间一律空一行。真实群验收时看实际显示，只调整空行与引用写法，不改字段。
  - 截断沿用 `fitText`：尺寸函数为整个请求体序列化后的 UTF-8 字节数，上限 `dingtalkLimit = 20000`；落款在截断提示之后，始终保留。
  - 不加状态颜色：钉钉官方文档没有列出 `<font color>`，状态文字已在标题里。
- 签名：

```js
/** 钉钉加签：以密钥为 HMAC-SHA256 的密钥，对「毫秒时间戳\n密钥」签名后 base64。 */
function dingtalkAddress(url, secret, now) // → 新 URL，searchParams 设置 timestamp 与 sign
```

  - 用 `URL.searchParams.set` 拼参数，由它负责 URL 编码（`+`、`/`、`=`），不手写 `encodeURIComponent`。
  - `deliver` 里钉钉且有密钥时改用签名后的地址发送；网络错误原文按实际请求地址替换为主机名，避免带出 `access_token` 与 `sign`。
- 响应：钉钉与企业微信同为 `{ errcode, errmsg }`；`code` 和 `message` 的取法改为「飞书另取，其余取 `errcode` / `errmsg`」。
- 报错：
  - `platformErrors.dingtalk` 放固定码：

| 码 | 文案 |
| --- | --- |
| 300001、300005 | 「Webhook 地址无效，或机器人已被删除、重置；外部群不支持自定义机器人。」 |
| 400102 | 「机器人已停用，请群管理员在钉钉里启用。」 |
| 400106 | 「机器人不存在，请确认它还在群里。」 |
| 410100、130101 | 「发送太频繁：钉钉每个机器人每分钟最多 20 条，超出后限流 10 分钟。」 |
| 460101 | 「消息太长，钉钉拒收。」 |
| 430101 | 「消息含钉钉认为不安全的链接。」 |

  - 310000 按 errmsg 分辨（中英文都认，大小写不敏感）：

| errmsg 含 | 文案 |
| --- | --- |
| 「签名」或 `sign` | 「加签校验失败，请检查加签密钥；密钥无误时检查本机时间是否准确。」 |
| 「关键词」或 `keyword` | 「消息不含机器人的关键词：请在钉钉机器人的安全设置里把关键词设为 Flower。」 |
| 「白名单」或 `whitelist` | 「本机 IP 不在机器人的 IP 白名单内。」 |
| 都不含 | 落到通用文案「钉钉返回错误 310000：…」 |

- 保存：
  - `target()` 的签名密钥保留条件从「飞书」改为「不是企业微信」，钉钉与飞书一样保存、编辑留空时沿用。
  - 类型校验文案改为「请选择企业微信、飞书或钉钉。」。

## 设置表单

- `index.html`：
  - 类型单选加 `<label><input type="radio" name="notify-type" value="dingtalk"><span>钉钉</span></label>`；
  - 密钥字段的文字包进 `<span id="notify-secret-label">`；
  - 在密钥字段后加 `<p class="notify-keep" id="notify-dingtalk-hint" hidden>`，沿用 `notify-keep` 的样式；
  - 介绍文案 `:649`、`:849` 加钉钉。
- `ui/notify-settings.js`：
  - `types`、`hosts`、`samples` 加钉钉；
  - `syncType` 在飞书、钉钉时显示密钥字段，标签分别为「签名密钥（可选）」「加签密钥（可选）」，钉钉时显示关键词提示；
  - 文件头注释同步。

## 取舍

- 落款只加在钉钉：企业微信、飞书的消息格式与已上线的一致，不为它们改变用户已经看惯的消息。
- 不提供关键词字段：固定落款让关键词机器人只需把关键词设为 Flower，表单少一项，群里改关键词也不用回来改 Flower（D1）。
- 不新增重试或限流：与现有渠道一致；每分钟 20 条对自动化计划（最短间隔 5 分钟）足够。

## 兼容与回滚

- 已保存的企业微信、飞书渠道不受影响：存储结构不变。
- 0.1.13 保存的钉钉渠道，退回 0.1.12 时旧版不认识这个类型：
  - 列表仍会列出，徽标显示 `dingtalk`；
  - 旧版会按飞书卡片组装并按飞书取 `code`，发送失败，原因记在执行记录上；
  - 编辑保存会被拒（「请选择企业微信或飞书。」）；
  - 不会删数据，升回 0.1.13 即恢复。
- 回滚只需还原 `automation-notify.mjs`、`index.html`、`ui/notify-settings.js` 与 `main.mjs` 注释。
