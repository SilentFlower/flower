# 执行计划

1. [ ] `native-search.mjs`：`nativeSearch` 改为未关闭即开启，删除 `officialSearch`；更新 `native-search.test.mjs`。
2. [ ] `main.mjs`：
   - 新增 `searchReady()`；
   - `config` 与 `state().webSearch`（`ready`、`reason`）按设计取值。
3. [ ] 服务商编辑器：`index.html` 两项选项，`renderer.js` 的 `syncServiceWebSearch` 与回填（`on` 显示为 `auto`）。
4. [ ] `ui/web-mode.js`、`index.html` 弹层说明；`ui/web-settings.js` 的 `modeNotes`、代搜说明。
5. [ ] `web-access-desktop.test.mjs` 按设计改写与新增；跑定向与全量测试、构建、类型检查、Biome、`git diff --check`。
6. [ ] `verify-web-access-windows.mjs` 更新；打包候选包，跑 `verify-web-access`、`verify-settings-pages`、`verify-ux-tier3`。
7. [ ] 规范更新。

验证命令：`npm test -w @flower-ai/flower-desktop`、`npm run build && npm run typecheck`、`npx biome check apps/desktop`、`git diff --check`；Windows 候选包 `package:windows … --version 0.1.14`。

回滚点：只改判定与说明文案，存储格式不变；回退 `nativeSearch` 一处即恢复按地址判断。
