import { Context, Next } from 'hono';
import jwt from 'jsonwebtoken';
import { CONFIG } from '../config/index.js';
import { fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * JWT 认证中间件
 * 排除 /api/auth/login, /api/auth/refresh, /api/sms/report
 * 其余接口统一 JWT Bearer 校验
 *
 * 前端可选注入「X-Frontend-User-Id」请求头：表示前端 store 中当前登录用户的 id。
 * 当此 header 与 JWT 实际解析出的 userId 不一致时，输出 WARNING 日志，
 * 用于诊断「前端 UI 显示为用户 A，但请求实际带的是用户 B 的 token（账号切换/串号）」问题。
 * 该 header 绝不用于鉴权，后端一切以 JWT 为准。
 */
export async function authMiddleware(c: Context, next: Next) {
  const path = c.req.path;

  // 白名单：不需要认证的接口（同时匹配 /api/ 和 /api/v1/ 前缀）
  // /api/v1/track/* 是前端埋点：登录页也要打点、也要判断总开关，必须匿名放行
  const whitelist = ['/api/auth/login', '/api/auth/refresh', '/api/sms/report', '/api/health',
    '/api/v1/auth/login', '/api/v1/auth/refresh', '/api/v1/sms/report',
    '/api/v1/track/batch', '/api/v1/track/config'];
  if (whitelist.some(p => path.startsWith(p))) {
    return next();
  }

  // 从 Authorization header 提取 token
  const authHeader = c.req.header('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    c.status(401);
    return c.json(fail(1003, '未授权，请先登录'));
  }

  // 前端期望 userId（仅用于串号诊断，绝不用于鉴权）
  const frontHeader = c.req.header('X-Frontend-User-Id');
  const frontUserId = frontHeader && /^\d+$/.test(frontHeader) ? Number(frontHeader) : null;

  const token = authHeader.slice(7);
  try {
    const payload = jwt.verify(token, CONFIG.jwtSecret) as any;
    const jwtUserId: number | undefined = payload.userId;
    const jwtUsername: string | undefined = payload.username;

    // 前端期望 userId 与 JWT 实际 userId 不一致 → 输出 WARNING，便于事后排障
    if (frontUserId != null && jwtUserId != null && frontUserId !== jwtUserId) {
      logger.warn(
        `[AUTH_WARNING] Token 与前端期望用户不一致。path=${path}, ` +
        `jwtUserId=${jwtUserId}, jwtUsername=${jwtUsername ?? '(unknown)'}, ` +
        `frontUserId=${frontUserId}`
      );
    }

    // 将用户信息注入 context
    c.set('user', {
      id: jwtUserId,
      username: jwtUsername,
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
