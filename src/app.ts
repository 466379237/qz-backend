import './config/timezone.js';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { logger } from './utils/logger.js';
import { errorHandler } from './middleware/errorHandler.middleware.js';
import { rateLimiter } from './middleware/rateLimiter.middleware.js';
import { authMiddleware } from './middleware/auth.middleware.js';
import { registerRoutes } from './routes/index.js';
import { serializeBeijingJson } from './config/timezone.js';

/**
 * Hono 应用实例
 * 注册全局中间件和路由
 */
const app = new Hono();

// --- 全局中间件 ---

// 所有 c.json 响应统一把真正的 Date 输出为 +08:00；字符串正文不做正则替换。
app.use('*', async (c, next) => {
  const originalJson = c.json.bind(c);
  c.json = ((object: unknown, ...rest: unknown[]) => (
    originalJson(serializeBeijingJson(object), ...rest)
  )) as typeof c.json;
  await next();
});

// CORS 跨域配置
app.use('*', cors({
  origin: process.env.CORS_ORIGIN || 'http://localhost:6081',
  allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization'],
  maxAge: 86400,
}));

// 请求日志
app.use('*', async (c, next) => {
  const start = Date.now();
  await next();
  const ms = Date.now() - start;
  logger.info(`${c.req.method} ${c.req.path} ${c.res.status} ${ms}ms`);
});

// JWT 认证中间件（必须先于限流执行，限流才能按已登录用户分桶）
// 作用域与业务路由一致：仅 /api/v1/*，白名单在中间件内部处理
app.use('/api/v1/*', authMiddleware);

// 限流中间件
// 注意：必须注册在 authMiddleware 之后，否则拿不到用户身份，
// 所有请求会退化成按 IP（本地开发缺省 'local'）共用同一个计数桶
app.use('*', rateLimiter);

// 错误处理
app.onError(errorHandler);

// 注册所有业务路由
registerRoutes(app);

// 健康检查
app.get('/api/health', (c) => {
  return c.json({ code: 0, data: { status: 'ok', timestamp: new Date() }, message: 'success' });
});

export default app;
