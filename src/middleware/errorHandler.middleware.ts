import { Context } from 'hono';
import { logger } from '../utils/logger.js';

/**
 * 全局错误处理中间件
 * 捕获所有未处理的异常，统一返回格式
 */
export function errorHandler(err: Error, c: Context) {
  logger.error(`未处理异常: ${err.message}`, err.stack);

  c.status(500);
  return c.json({
    code: 5000,
    data: null,
    message: '服务器内部错误',
  });
}
