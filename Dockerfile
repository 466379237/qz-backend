# ============================================================
# 股票短信智能分析系统 - 后端 Dockerfile
# 基于 Node.js 20 LTS
# ============================================================

FROM node:20-alpine AS builder

WORKDIR /app

# 安装依赖
COPY package.json tsconfig.json ./
RUN npm ci

# 编译 TypeScript
COPY src/ ./src/
COPY migrations/ ./migrations/
RUN npm run build

# ============================================================
# 生产镜像
FROM node:20-alpine AS production

WORKDIR /app

# 复制编译产物和依赖
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/migrations ./migrations
COPY package.json ./

# 环境变量
ENV NODE_ENV=production
ENV PORT=3000

EXPOSE 3000

# 启动服务
CMD ["node", "dist/server.js"]
