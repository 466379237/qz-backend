import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { logger } from './utils/logger.js';
import { errorHandler } from './middleware/errorHandler.middleware.js';
import { rateLimiter } from './middleware/rateLimiter.middleware.js';
import { registerRoutes } from './routes/index.js';

/**
 * Hono 应用实例
 * 注册全局中间件和路由
 */
const app = new Hono();

// --- 全局中间件 ---

// CORS 跨域配置
app.use('*', cors({
  origin: process.env.CORS_ORIGIN || 'http://localhost:5173',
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

// 限流中间件
app.use('*', rateLimiter);

// 错误处理
app.onError(errorHandler);

// 注册所有业务路由
registerRoutes(app);

// 健康检查
app.get('/api/health', (c) => {
  return c.json({ code: 0, data: { status: 'ok', timestamp: new Date().toISOString() }, message: 'success' });
});

export default app;
