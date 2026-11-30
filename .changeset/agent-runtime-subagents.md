---
"@flower-ai/agent-runtime": minor
---

模型可派出子代理：宿主在会话授权中声明 `subagents`（角色、可用方式、是否允许父对话快照、可指定的模型与上限）后，运行时提供 `subagent` 工具。子代理是同一运行时里的子会话，模型、工具和提示词由宿主在 `authorize` 中按 `scope.parent` 的角色授权；支持前台等待、请求内异步与后台三种方式，以及查看、等待、停止、插话、追加和续跑。宿主可用 `listSubagents`、`getSubagent`、`controlSubagent` 展示与控制，删除父会话前以不带目标的 stop 停止全部子代理。子会话事件经同一观察者送达并带 `parent` 字段，宿主需按会话区分。宿主执行器经 `context.tools` 取得工具，实现 `followUp` 后开放请求内异步。未声明 `subagents` 的宿主行为不变。
