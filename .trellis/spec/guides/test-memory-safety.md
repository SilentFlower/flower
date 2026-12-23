---
kind: sop
triggers: [跑测试, 单测, 测试内存, 爆内存, 变异检查, node --test, vitest, WSL 卡顿]
---

# 测试内存护栏（WSL）

> 在 WSL 里跑任何测试（桌面端 node:test、各包 vitest、变异检查，以及让红队、子代理代跑）都按本页执行：一次只跑一个测试进程，限堆、短超时，**开跑前可用内存低于 4 GB 就停**。

## 为什么

- 2026-12-23 两次事故：桌面端 linkedom 测试断言失败时，Node 以极大深度、展开取值器的方式打印实际值，节点互相引用使整张文档图被反复展开，单个进程吃到 7.9 GB、10.4 GB，WSL 可用内存降到 182 MB。`timeout 300` 在超时前就已拖垮环境。
- 根因已修（见 `.trellis/spec/flower-desktop/frontend/pre-dev-checklist.md` 的 dom-assert 一条），但断言失败、变异检查、死循环、递归更新、DOM 节点持续增长都可能让内存突然放大，`timeout` 拦不住。本页是不管根因如何都要守的运行护栏。

## 规则

1. **开跑前看可用内存**：每个测试文件（或每次 vitest 运行）开跑前读 `/proc/meminfo` 的 `MemAvailable`，**低于 4 GB（4000 MB）立即停止，不再跑后续文件**，先查清是谁占了内存。
2. **同一时间只有一个测试进程**：不并行开多个测试命令。不要在 WSL 直接用会并行起子进程的入口：桌面端 `npm test`（即 `node --test testing/*.test.mjs`）、根目录 `npm test`（跑全部工作区）。
3. **限堆、短超时**：
   - 桌面端逐个文件同进程运行：`timeout 120 node --max-old-space-size=1024 testing/<文件>.test.mjs`。
   - vitest 包串行跑文件：`NODE_OPTIONS=--max-old-space-size=1024 timeout 180 npx vitest run --no-file-parallelism`（工作进程继承 `NODE_OPTIONS`）。
4. **记录峰值**：用 `/usr/bin/time -f "峰值 %MKB 用时 %es 退出 %x"` 包住。正常单个进程在 300 MB 以内（2026-12 桌面端全量 126 个文件最高 247 MB，agent-runtime 主进程 143 MB）；超过 1 GB 先查原因。
5. **出现异常先停**：某个文件失败、超时、被堆上限终止或峰值异常时，停止批量运行，单独排查这个文件（死循环、DOM 节点持续增长、递归更新、未释放的计时器与监听）；确认原因前不并行、不反复重跑。
6. **变异检查同样适用**：故意改坏代码让测试失败时最容易触发失败打印放大，照样逐个、限堆、先看内存。
7. **代跑也要带上**：让红队（`ftl red-team start --context`）、子代理或其他会话跑测试时，在上下文或提示里写明本页规则。

## 桌面端批量逐个运行

```bash
cd apps/desktop
for f in testing/*.test.mjs testing/preview/demo.test.mjs; do
  avail=$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo)
  [ "$avail" -lt 4000 ] && { echo "停止：可用内存只剩 ${avail}MB"; break; }
  /usr/bin/time -f "$f 峰值 %MKB 用时 %es 退出 %x" timeout 120 node --max-old-space-size=1024 "$f" > /dev/null \
    || { echo "停止：$f 未通过，单独排查"; break; }
done
```
