---
kind: sop
triggers: [跑测试, 单测, 测试内存, 爆内存, 变异检查, node --test, vitest, WSL 卡顿]
---

# 测试内存护栏（WSL）

> 在 WSL 里跑任何测试（桌面端 node:test、各包 vitest、变异检查，以及让红队、子代理代跑）都按本页执行：桌面端全量用 `node testing/run-all.mjs`（同时 5 个，自带内存保险），其余一次只跑一个测试进程，限堆、短超时，**开跑前可用内存低于 4 GB 就停**。

## 为什么

- 2026-12-23 两次事故：桌面端 linkedom 测试断言失败时，Node 以极大深度、展开取值器的方式打印实际值，节点互相引用使整张文档图被反复展开，单个进程吃到 7.9 GB、10.4 GB，WSL 可用内存降到 182 MB。`timeout 300` 在超时前就已拖垮环境。
- 根因已修（见 `.trellis/spec/flower-desktop/frontend/pre-dev-checklist.md` 的 dom-assert 一条），但断言失败、变异检查、死循环、递归更新、DOM 节点持续增长都可能让内存突然放大，`timeout` 拦不住。本页是不管根因如何都要守的运行护栏。

## 规则

1. **开跑前看可用内存**：每个测试文件（或每次 vitest 运行）开跑前读 `/proc/meminfo` 的 `MemAvailable`，**低于 4 GB（4000 MB）立即停止，不再跑后续文件**，先查清是谁占了内存。
2. **同一时间只有一个测试命令**：不并行开多个。桌面端全量（`npm test` 就是它）由 `run-all.mjs` 自己同时跑 5 个文件；不要用没有保险、按核数并行的 `node --test testing/*.test.mjs`，也不要在根目录跑 `npm test`（各工作区的 vitest 不限堆）。
3. **限堆、短超时**：
   - 桌面端单个文件：`timeout 120 node --max-old-space-size=1024 testing/<文件>.test.mjs`。
   - vitest 包串行跑文件：`NODE_OPTIONS=--max-old-space-size=1024 timeout 180 npx vitest run --no-file-parallelism`（工作进程继承 `NODE_OPTIONS`）。
4. **记录峰值**：用 `/usr/bin/time -f "峰值 %MKB 用时 %es 退出 %x"` 包住。正常单个进程在 300 MB 以内（2026-12-31 桌面端全量 178 个文件最高 277 MB，agent-runtime 主进程 143 MB）；超过 1 GB 先查原因。
5. **出现异常先停**：某个文件失败、超时、被堆上限终止或峰值异常时，停止批量运行，单独排查这个文件（死循环、DOM 节点持续增长、递归更新、未释放的计时器与监听）；确认原因前不并行、不反复重跑。
6. **变异检查同样适用**：故意改坏代码让测试失败时最容易触发失败打印放大，照样逐个、限堆、先看内存。
7. **代跑也要带上**：让红队（`ftl red-team start --context`）、子代理或其他会话跑测试时，在上下文或提示里写明本页规则。

## 桌面端全量

```bash
cd apps/desktop && node testing/run-all.mjs            # 可加 --jobs <1～8> 或只写几个文件
```

- 每个文件一个进程：限堆 1 GB、限总内存 1.5 GB（堆外的 Buffer 也算）、限时 120 秒，超了只杀那一个。可用内存低于 4 GB 不再开新的，按没跑完报失败。
- 没过的文件最后单独重跑一遍：还不过才算失败。「单独重跑通过」的也会列出来，多半是机器忙时计时不准；同一个文件反复出现就要改它。
- 耗时（16 核 WSL，2026-12-31）：逐个跑约 17 分钟，同时 3 个 6 分 15 秒，同时 5 个 3 分 54 秒，三种的用例数与结果相同。
