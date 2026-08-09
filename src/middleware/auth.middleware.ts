import { Context, Next } from 'hono';
import jwt from 'jsonwebtoken';
import { CONFIG } from '../config/index.js';
import { fail } from '../utils/response.js';

/**
 * JWT 认证中间件
 * 排除 /api/auth/login, /api/auth/refresh, /api/sms/report
 * 其余接口统一 JWT Bearer 校验
 */
export async function authMiddleware(c: Context, next: Next) {
  const path = c.req.path;

  // 白名单：不需要认证的接口（同时匹配 /api/ 和 /api/v1/ 前缀）
  const whitelist = ['/api/auth/login', '/api/auth/refresh', '/api/sms/report', '/api/health',
    '/api/v1/auth/login', '/api/v1/auth/refresh', '/api/v1/sms/report'];
  if (whitelist.some(p => path.startsWith(p))) {
    return next();
  }

  // 从 Authorization header 提取 token
  const authHeader = c.req.header('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    c.status(401);
    return c.json(fail(1003, '未授权，请先登录'));
  }

  const token = authHeader.slice(7);
  try {
    const payload = jwt.verify(token, CONFIG.jwtSecret) as any;
    // 将用户信息注入 context
    c.set('user', {
      id: payload.userId,
      username: payload.username,
      role: payload.role,
    });
    return next();
  } catch (error: any) {
    c.status(401);
    if (error.name === 'TokenExpiredError') {
      return c.json(fail(1003, 'Token 已过期，请重新登录'));
    }
    return c.json(fail(1003, 'Token 无效'));
  }
}

/**
 * 要求当前用户具备指定角色之一（在 authMiddleware 之后使用）
 */
export function requireRoles(...roles: string[]) {
  return async (c: Context, next: Next) => {
    const user = c.get('user');
    if (!user || !roles.includes(user.role)) {
      c.status(403);
      return c.json(fail(1004, '无权限访问该资源'));
    }
    return next();
  };
}

/**
 * SUPER_ADMIN 角色中间件
 * 在 authMiddleware 之后使用；仅最高权限可管理账号
 */
export async function superAdminMiddleware(c: Context, next: Next) {
  const user = c.get('user');
  if (!user || user.role !== 'SUPER_ADMIN') {
    c.status(403);
    return c.json(fail(1004, '无权限，仅超级管理员可操作'));
  }
  return next();
}
