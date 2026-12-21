## 2026-12-21 — flower-observer Roadmap（待启动任务归集）

原未启动的 2 个 flower-observer 规划占位任务已从 .trellis/tasks/ 清理并归档至本 Roadmap（原始创建日期 2026-06-10）：

1. **[P2] observer company 测试线打包部署（集成 devop-infra-harness）**（原 `06-10-observer-deploy-company-test`）
   - 镜像构建推送 Harbor（192.168.27.236）
   - 容器编排（db volume / TZ / `OBSERVER_*` 环境变量）
   - 评审 CI 接流（`FLOWER_TELEMETRY_URL` + `FLOWER_TELEMETRY_TOKEN` 与 `OBSERVER_INGEST_TOKEN` 配对）
   - `SIEM_INGEST_URL` 指向 `/v1/audit`（可选）
   - `OBSERVER_GITLAB_BASE_URL` 配置真实内网 GitLab
   - `devop-infra-harness` 接入方式在正式立项规划阶段调研确认

2. **[P3] flower-observer 二期 backlog（范围待定）**（原 `06-10-observer-phase2-backlog`，一期 `06-10-flower-observer` 排除项，待评审筛选、不必全做）
   - GitLab webhook + artifact 自动补拉（seq 缺口修复通道，httpSink 任务 ADR 留的降级路径）
   - SSE 实时推流（现为详情页 30s 轮询）
   - 全文搜索 / min-max 时长过滤 / 列表侧栏预览
   - 完整 Gantt 瀑布（span 无 `parent_id`，需评估）
   - 转发真实公司 SIEM（observer 加 forward）
   - 多租户权限与登录体系

