# syntax=docker/dockerfile:1.6
# flower-release-agent 镜像
#
# 同一个镜像跑两个容器:
# - 主容器:`flower-release-agent serve`,持有写凭据;
# - 沙箱容器:`flower-release-agent sandbox`,只持有只读凭据,执行 agent 的命令。
# 公司私有仓库在此基础上扩展沙箱镜像(加入 aliyun-ops 等),不进开源仓库。
# 从仓库根目录构建:docker build -f apps/release-agent/Dockerfile .

FROM node:22-alpine AS builder

WORKDIR /build

COPY package.json package-lock.json* ./
COPY tsconfig.base.json ./
COPY packages/agent-runtime/package.json    packages/agent-runtime/
COPY packages/flower-providers/package.json packages/flower-providers/
COPY apps/release-agent/package.json        apps/release-agent/

RUN npm install --no-audit --no-fund

COPY packages/agent-runtime    packages/agent-runtime
COPY packages/flower-providers packages/flower-providers
COPY apps/release-agent        apps/release-agent

RUN npx tsc --build --force apps/release-agent/tsconfig.json && \
    chmod +x apps/release-agent/dist/cli.js && \
    rm -rf apps/release-agent/dist/__tests__ && \
    find apps packages -path '*/dist/*.d.ts' -delete && \
    find apps packages -path '*/dist/*.d.ts.map' -delete && \
    find apps packages -path '*/dist/*.js.map' -delete

# 保留 npm 的依赖布局(pi 的嵌套依赖与动态加载模块)
RUN npm prune --omit=dev --no-audit --no-fund

# 裁剪后确认 pi、共享运行时与 schema 构造器仍可从工作区入口解析,避免出现缺依赖的镜像
RUN (cd apps/release-agent && node -e "Promise.all([import('@earendil-works/pi-coding-agent'),import('@earendil-works/pi-agent-core'),import('@earendil-works/pi-ai/api/openai-responses'),import('typebox'),import('@flower-ai/agent-runtime'),import('@flower-ai/flower-providers')])")

# ---------- 运行时镜像 ----------
FROM node:22-alpine

# bash:沙箱用它执行命令;git:主容器同步 spec、沙箱分析业务仓;python3 / curl:agent 的只读查询
RUN apk add --no-cache bash git python3 curl

WORKDIR /app

COPY --from=builder /build/node_modules                              ./node_modules
COPY --from=builder /build/package.json                              ./
COPY --from=builder /build/packages/agent-runtime/package.json       ./packages/agent-runtime/package.json
COPY --from=builder /build/packages/agent-runtime/dist               ./packages/agent-runtime/dist
COPY --from=builder /build/packages/flower-providers/package.json    ./packages/flower-providers/package.json
COPY --from=builder /build/packages/flower-providers/dist            ./packages/flower-providers/dist
COPY --from=builder /build/apps/release-agent/package.json           ./apps/release-agent/package.json
COPY --from=builder /build/apps/release-agent/dist                   ./apps/release-agent/dist
# 运行状态网页的页面、脚本、样式与字体,status-page 按 dist 的上一级目录读取
COPY --from=builder /build/apps/release-agent/ui                     ./apps/release-agent/ui

RUN printf '#!/bin/sh\nexec node /app/apps/release-agent/dist/cli.js "$@"\n' > /usr/local/bin/flower-release-agent && \
    chmod +x /usr/local/bin/flower-release-agent

USER node

EXPOSE 3000

ENTRYPOINT ["flower-release-agent"]
CMD ["serve"]
