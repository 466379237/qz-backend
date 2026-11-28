import { Context, Next } from 'hono';
import { fail } from '../utils/response.js';

/**
 * 基于内存的简单限流中间件
 */

interface RateLimitEntry {
  count: number;
  resetAt: number;
}

const store = new Map<string, RateLimitEntry>();

// 定期清理过期条目
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of store.entries()) {
    if (entry.resetAt <= now) {
      store.delete(key);
    }
  }
}, 60000);

/**
 * 限流中间件
 * - 短信上报 POST /api/sms/report: 10次/分钟/deviceId
 * - 其他接口: 60次/分钟/IP
 */
export async function rateLimiter(c: Context, next: Next) {
  const path = c.req.path;
  const method = c.req.method;

  // 只对 API 接口限流
  if (!path.startsWith('/api/')) {
    return next();
  }

  // 确定限流 key 和限制
  let key: string;
  let limit: number;

  if (path.startsWith('/api/sms/report') && method === 'POST') {
    // 短信上报：基于 deviceId（从请求体获取）
    try {
      const body = await c.req.json();
      key = `sms:${body.deviceId || 'unknown'}`;
    } catch {
      key = `sms:${c.req.header('x-forwarded-for') || 'unknown'}`;
    }
    limit = 10;
  } else {
    // 其他接口：基于用户 ID（优先）或 IP
    // 注意：authMiddleware 注入的键是 user:{id,username,role}，不是 userId
    const user = c.get('user');
    const userId = user?.id;
    const ip = c.req.header('x-forwarded-for') || c.req.header('x-real-ip') || 'local';
    key = userId ? `user:${userId}` : `api:${ip}`;
    limit = 300;
  }

  const now = Date.now();
  const entry = store.get(key);

  if (!entry || entry.resetAt <= now) {
    // 新窗口
    store.set(key, { count: 1, resetAt: now + 60000 });
    return next();
  }

  if (entry.count >= limit) {
    c.status(429);
    return c.json(fail(3001, '请求频率超限，请稍后再试'));
  }

  entry.count++;
  return next();
}
