# ============================================================
# 股票短信智能分析系统 - 后端 Dockerfile
# 基于 Node.js 20 LTS，使用 tsx 运行时直接运行 TypeScript
# ============================================================

FROM node:20-alpine

WORKDIR /app

# 安装依赖
COPY package.json package-lock.json ./
RUN npm ci

# 复制源代码
COPY src/ ./src/
COPY migrations/ ./migrations/
COPY tsconfig.json ./

# 环境变量
ENV NODE_ENV=production
ENV PORT=3000
ENV TZ=Asia/Shanghai

EXPOSE 3000

# 使用 tsx 直接运行 TypeScript（跳过 tsc 编译）
CMD ["npx", "tsx", "src/server.ts"]
