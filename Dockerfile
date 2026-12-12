# syntax=docker/dockerfile:1

# ------------------------------------------------------------------
# 阶段一：构建层（Node 22 + pnpm 全量安装 + monorepo 构建）
# ------------------------------------------------------------------
FROM node:22-bookworm-slim AS builder

ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable && corepack prepare pnpm@12.18.0 --activate

WORKDIR /app

# 先只拷贝清单文件，最大化利用 Docker 层缓存
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/core/package.json packages/core/
COPY packages/server/package.json packages/server/
COPY apps/cli/package.json apps/cli/
COPY apps/web/package.json apps/web/

# 锁文件不完整或与清单不同步时，pnpm 会拒绝 headless 安装；
# 这里允许 pnpm 在镜像内自行补全依赖树，保证镜像可独立构建。
# esbuild / protobufjs 需要执行安装脚本生成平台二进制，必须显式放行。
RUN pnpm install --no-frozen-lockfile --allow-build=esbuild --allow-build=protobufjs

COPY . .
RUN pnpm run build

# ------------------------------------------------------------------
# 阶段二：运行层（精简：只带构建产物 + 生产依赖）
# ------------------------------------------------------------------
FROM node:22-bookworm-slim AS runner

ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable && corepack prepare pnpm@12.18.0 --activate

WORKDIR /app

# 生产依赖（根 node_modules 与各 workspace 的 node_modules 都要带上，
# 因为 pnpm 用相对符号链接把 @nexus/* 指向同仓库的兄弟包）
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/protocol/node_modules ./packages/protocol/node_modules
COPY --from=builder /app/packages/core/node_modules ./packages/core/node_modules
COPY --from=builder /app/packages/server/node_modules ./packages/server/node_modules
COPY --from=builder /app/apps/cli/node_modules ./apps/cli/node_modules
COPY --from=builder /app/apps/web/node_modules ./apps/web/node_modules

# 构建产物
COPY --from=builder /app/packages/protocol/dist ./packages/protocol/dist
COPY --from=builder /app/packages/core/dist ./packages/core/dist
COPY --from=builder /app/packages/server/dist ./packages/server/dist
COPY --from=builder /app/apps/cli/dist ./apps/cli/dist
COPY --from=builder /app/apps/web/dist ./apps/web/dist

# 清单与配置（运行时需要读版本号与包元信息）
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/packages/protocol/package.json ./packages/protocol/package.json
COPY --from=builder /app/packages/core/package.json ./packages/core/package.json
COPY --from=builder /app/packages/server/package.json ./packages/server/package.json
COPY --from=builder /app/apps/cli/package.json ./apps/cli/package.json

# 运行期数据目录（持久化卷挂载点）
RUN mkdir -p /data && chown -R node:node /data /app

# ------------------------------------------------------------------
# 非 root 用户运行（安全红线：容器内绝不以 root 身份执行）
# ------------------------------------------------------------------
USER node

ENV NEXUS_HOME=/data
ENV HOST=0.0.0.0
ENV PORT=4318

EXPOSE 4318

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4318)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "apps/cli/dist/daemon-entry.js"]
