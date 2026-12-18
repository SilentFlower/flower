# Implement — 伙伴专属技能与参考资料

## 前置

- 父任务 `12-17-desktop-partner-capabilities` 的子任务二，无依赖；完成后 `automation`、`messaging` 两个子任务才能开工。
- 开工前读：`workbench-contracts.md`「技能：目录型技能、范围、同步与「/」菜单」「伙伴：目录、伙伴对话、模型与笔记」两节；`windows-verification.md` 的 `verify-partners` 段；本任务 `design.md`。

## 步骤

- [x] 1. `skills.mjs`：`places` 加 `partner`；读写 `partners/skills.json`（损坏备份、未知版本与不合规 `unavailable`）；`catalog` 带伙伴时专属技能排最前、`shadowedBy: "partner"`、记录不可用时当作没有；`available`/`resolve`/`tools` 加可选伙伴参数（不传时行为与输出逐字不变）；`partnerSkills`、`partnerSkillDetail`、`createPartnerSkill`、`importPartnerSkill`、`updatePartnerSkill`、`setPartnerSkillEnabled`、`removePartnerSkill`、`partnerSkillFolder`、`removePartner`。公共方法补 JSDoc。
- [x] 2. `testing/skills.test.mjs`：专属技能只在传了对应伙伴时出现；同名覆盖与停用后让回；令牌随启停变化；同伙伴重名、30 个上限、`ref` 不属于这位伙伴；编辑保留 YAML 头；导入跳过计数；删伙伴删文件夹；记录损坏备份、未知版本时伙伴页报原因而 `tools(workspace, partner)` 只少专属技能；`skills/index.json` 内容不变；不传伙伴时 `tools` 输出与改动前逐字相同。
- [x] 3. 文字提取：`attachment-reader.mjs` 的 `pdfEvidence`、`workbookEvidence`，`document-preview.mjs` 的 `previewDocx` 加可选上限参数，缺省不变；`workspace-panel.test.mjs` 等现有用例全部照常通过，另加放宽上限的用例（PDF 超过 24 页、工作簿超过 64 行、Word 超过 200 段）。
- [x] 4. `partner-knowledge.mjs`：记录读写、`extractText`（扩展名分派、50 MB、普通文件、扫描件判定、密码、超时、额度）、`list`/`add`/`refresh`/`text`/`remove`/`removePartner`、`knowledge` 工具（搜索合并片段与排序、PDF 页号、按位置读取、文字缓存）。新测试 `testing/partner-knowledge.test.mjs`：各类型提取、拒收原因与同批其他文件照常、同名与 20 份与 100 万字、重新读取（更新、原文件不在保留旧的）、删除与删伙伴、记录损坏与未知版本、工具的搜索与读取输出、没有资料不注册。
- [x] 5. worker：`authorize` 里 `skills.tools(workspace, partnerId)` 与 `knowledge.tools(partnerId)`（子代理与侧边追问不带）；提交与 `withSelectedSkill` 的 `resolve` 带伙伴。
- [x] 6. Main 与 preload：伙伴页技能与参考资料的 IPC（导入确认框、多选文件对话框）；`composer-skills`、首发与排队提交、重新回答前的复核带伙伴；`partnerView` 加 `skills`、`knowledge` 计数；删除伙伴时删两者并记日志。
- [x] 7. `testing/partners-desktop.test.mjs`（真实 Main、worker 与回环模型）：伙伴私聊的工具定义含专属技能与 `knowledge`、普通会话与另一位伙伴不含、子代理不含；「/」菜单取到专属技能；选用专属技能后停用再重新回答被拒；回环模型调 `knowledge` 搜到 PDF 后半部分的内容；群聊成员会话也有；删伙伴后两者的文件都没有；没有伙伴的会话工具定义与系统提示与改动前逐字相同。
- [x] 8. 伙伴页：`index.html` 两节骨架、`ui/partner-resources.js`（技能列表与行内表单、导入、启停、删除、打开文件夹；参考资料添加、进度与拒收列表、查看、重新读取、删除；`unavailable`）、`ui/partner-settings.js`（挂载、离开确认含技能表单、删除确认文案）、`ui/partner-settings.css`（深色与 660 窄窗）。
- [x] 9. Windows：`verify-partners-windows.mjs` 新增一段：在伙伴页新建并编辑一个专属技能、从夹具文件夹导入一个；添加夹具里的 PDF（30 页）、.docx、.xlsx、.md 与一份扫描件 PDF，核对列表、字数与拒收原因；查看与重新读取；伙伴私聊里「/」菜单有专属技能、普通会话没有；深色与 660 窄窗下两节不溢出。回跑 `verify-local-skills`、`verify-skills-plus`。
- [x] 10. 文档与规范：`workbench-contracts.md` 伙伴一节与技能一节（签名、契约、错误矩阵、示例、测试）；`windows-verification.md`；`ui/README.md`、`README.Windows.txt` 若有伙伴或技能说明则同步。

## 验证命令

```bash
node --test apps/desktop/testing/skills.test.mjs apps/desktop/testing/skills-host.test.mjs apps/desktop/testing/partner-knowledge.test.mjs
node --test apps/desktop/testing/workspace-panel.test.mjs apps/desktop/testing/workspace-files.test.mjs apps/desktop/testing/attachment-assets.test.mjs
node --test apps/desktop/testing/partners-desktop.test.mjs apps/desktop/testing/partners.test.mjs
npm test -w @flower-ai/flower-desktop
npm run build && npm run typecheck
npx biome check apps/desktop
git diff --check
```

Windows 候选包：`verify-partners`（含新增段）、`verify-local-skills`、`verify-skills-plus`。

## 回退点

- 步骤 1–2、3–4、5–7、8–9 可分段回退：没有界面时数据与对话逻辑独立可测；删掉 `partners/skills.json`、`partners/knowledge.json` 与两个文件夹即回到原状。
- 步骤 3 只加可选参数，回退不影响附件与预览。
