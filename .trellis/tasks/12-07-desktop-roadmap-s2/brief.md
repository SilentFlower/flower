# Brief — Desktop 路线图第二节：可靠性与体验小项（父任务收尾）

## Goal

- 四个子任务都已完成并推送，核对跨子任务验收，逐项标注路线图第二节的交付情况，然后关闭父任务。

## Scope

- 在父任务 `prd.md` 中新增「交付对照」：第二节每一项对应的子任务与提交，以及已交付、调整或暂缓的说明。
- 核对两条跨子任务验收，引用四个子任务 `verification.md` 中的证据后勾选。
- 提交父任务目录（`prd.md`、`brief.md`、`task.json`、`check.jsonl`、`implement.jsonl` 与 3 份调研），写入完成态并关闭父任务。

## Non-Goals

- 不改任何产品代码、测试或规范。
- 不做 Mermaid 渲染，也不加限制 Mermaid 输出的系统提示词（D2）。
- 不修复各子任务验收中记录的既有回归脚本问题：`verify-windows.mjs:522`、`verify-panel-layout-windows.mjs:196`、`verify-management-windows.mjs`、`verify-write-permission-windows.mjs`。

## Context & Decisions

- 子任务与提交：可靠性与诊断 `ee60cbdf`、代码渲染 `2a1a41d9`、重新回答与快捷键 `729241c9`、侧栏会话管理 `22dca4cd`；四个子任务都已是 completed，Close 已完成。
- **【关键决定】Mermaid 维持暂缓：Mermaid 代码块继续按普通代码高亮显示，用户要图时看到的仍是 Mermaid 代码（D1、D2）。**
- 各子任务的取舍在交付对照中注明为「调整」，例如：
  - 重新回答只针对最后一轮；
  - 不做会话内查找；
  - 侧栏不做拖拽排序；
  - 可靠性新增网络代理选项；
  - 侧栏新增免打扰。

## Risks

- 跨子任务验收中的「Windows 主流程回归」各子任务都有既有脚本失败。它们在改动前的候选包上同样失败，已逐一记录基线，不影响本批交付结论；这些脚本仍需以后单独修复。

## Acceptance

- 父任务 `prd.md` 的「交付对照」覆盖第二节全部项目，每项写明子任务提交，或写明调整、暂缓的理由；两条跨子任务验收已勾选，并附证据位置。
- 父任务状态为 completed，Close 已完成，父任务目录已提交并推送，工作区不再有未提交的父任务文件。

## Next Step

- 启动父任务，写入交付对照并勾选跨子任务验收。
