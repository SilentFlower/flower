---
applies_to: [apps/desktop/workbench/app-events.mjs, apps/desktop/workbench/graphics.mjs, apps/desktop/workbench/run-log.mjs, apps/desktop/workbench/login-gate.mjs]
triggers: [白屏, 窗口空白, 打不开, 闪退, 卡死, 查日志, 运行日志, 排查]
---

# 应用自身的运行记录

应用本身出问题（打不开、空白、闪退、点了没反应、更新或登录不成）时，只凭员工发来的 `flower-desktop.log` 就要分得清是哪一种。日志格式与脱敏见 [网络代理、运行日志与诊断导出](./network-proxy-and-diagnostics.md)。

## 怎么记

- 在统一入口登记一次，不在各处零散加：所有窗口与网页走 `watchContents`（`web-contents-created`），所有页面调用走 Main 的 `noted`，意外报错走 `watchErrors`。新增窗口、页面调用自动记到。
- 不记网址路径、文件路径与文件名（`hideFiles`，只留扩展名）。用户看的或 AI 读的网页（`window: "web"`）不记是哪个网站，页面自己的报错也不记。
- 同一条一分钟内反复出现只写第一条，过后补一条带 `count` 的。
- 退出或崩溃前的最后一条用 `runLog.last`：同步写，连同还排着队的一起写完；平常的 `write` 这时来不及落盘。
- 正常退出时页面进程被结束、工作进程已关闭，都不记，免得盖住真正的问题。

## 看日志

| 想知道 | 看哪条 |
| --- | --- |
| 上次是不是闪退 | `app-start.previous`：`unclean` 为崩溃、被强行结束或断电；`from` 为从哪版更新来的 |
| 怎么退出的 | `app-exit.reason`：`quit`、`update`、`session-end`（注销或关机）、`graphics`（显卡卡住自动重开）、`relocated`（换了安装目录） |
| 用没用显卡 | `app-start.graphics`：`on`、`off-auto`、`off-user`、`off-switch`（启动参数）；`first-frame.graphics` 为 Chromium 实际用的 |
| 启动慢在哪 | `window-created`、`page-loaded`、`first-frame`（只有 Windows）、`workbench-ready` 的 `durationMs`，除 `page-loaded` 外都从进程启动算起 |
| 什么电脑 | `app-start.system`、`hardware`（内存、屏幕、显卡的厂商与型号编号） |
| 点了没反应、报错 | `call-failed`（`action` 为哪个操作，扩展的写成 `扩展/操作`）、`page-error`、`main-error`，`where` 为源码文件与行号 |
| 整个应用卡住 | `main-stalled` 为主进程卡过多久；一直没恢复的没有这一条，看下次的 `unclean` |
| 更新与换目录 | `update`、`update-failed`、`versions-pruned`、`profile-moved`、`relocated` |
| 登录 | `login`（静默、手动、退出）；企业登录扩展另记方式、用时与没完成的原因 |

## 窗口空白怎么查

- 只有 `app-start`、没有 `window-created` 或 `page-loaded`：主进程停在建窗口，多半是显卡进程在那之前就卡住了，只能手动加 `--disable-gpu`。
- `page-slow` 为 15 秒没有内容：`not-opened` 为没拿到网页；`opened` 且写着「还在等 某网站×数量」为网络不通；`opened` 又没在等任何网站，多半是画不出来。
- 弹窗没内容就被关掉时记 `page-closed`，写法相同。`page-request-failed` 为弹窗里哪个网站没连上。
- `page-unresponsive` 之后没有 `page-responsive`：一直没恢复。没有它不等于没卡：不点窗口就不会触发。
- `renderer-gone` 只说明页面进程没了；`process-gone` 是显卡、网络等子进程退出（`kind` 为类型，启动失败时 `code` 为 Windows 错误码），须在 `ready` 前登记，Flower 自己派生的进程不记。

## 显卡卡住时自动处理

只有 Windows，见 `workbench/graphics.mjs`。

- 画出 10 帧之前，页面每秒报一次状态，由主进程判断。看得见却 20 秒没有新的一帧（`no-frame`），或 20 秒一句不回（`no-answer`），才算卡住。加载慢、画得慢、最小化、锁屏都不算；画面出来以后再卡住也不管。
- 不能只靠页面自己判断：显卡主线程卡住时页面脚本整个停住，日志里只有 `page-unresponsive`，没有 `process-gone`。也不能拿 `unresponsive` 当依据，它分不清是慢还是卡住。
- 判定后记到 `graphics.json`，加 `--disable-gpu` 重新打开一次（`graphics-fallback`）。关了加速还是没画面就改回来，这个版本不再试（`graphics-blank`）。记不下来时不重开，免得反复重启。
- 退出前先结束显卡进程：它卡住时 `window.destroy()` 会让主进程一直等下去。另开线程，5 秒后还没退完就直接结束自己。
- 管不到的情形：显卡进程在建窗口之前就卡住时，主进程也停在那里，只能手动加 `--disable-gpu`。

## 测试

`testing/app-events.test.mjs` 核对各记录点与走主进程的一遍；登录弹窗的三种情形（正常、资源连不上、马上失败）用真实企业包在 Windows 上核对，弹窗跟随系统代理，模拟连不上时要加 `--no-proxy-server` 再用 `--host-rules`。
