import { Context, Next } from 'hono';
import { fail } from './response.js';

/**
 * 功能权限（能力位）
 *
 * 为什么不复用 users.role：
 *   users.role 只有 SUPER_ADMIN / ADMIN 两档，粒度不足以表达「只给某两个人看某个页面」。
 *   用 role === 'SUPER_ADMIN' 会漏掉普通管理员；用 role 通配又会让以后新建的超管自动获得权限。
 *   所以这里走「用户名白名单」，白名单只存在 .env（ANALYTICS_ALLOWED_USERS），前后端共用一份。
 *
 * 前端不硬编码用户名：登录 / profile 时把权限位数组下发给前端，前端只看 permissions 里有没有。
 */

export const PERM = {
  /** 查看「使用分析」页与报表数据 */
  ANALYTICS_VIEW: 'analytics:view',
  /** 复制带调用详情的 AI 回答（聊天窗口「分享」） */
  CHAT_SHARE: 'chat:share',
} as const;

/** 解析白名单。同一份名单同时控制 analytics:view 与 chat:share；每次读 env，改配置重启即生效 */
function allowedUsers(): string[] {
  return (process.env.ANALYTICS_ALLOWED_USERS ?? 'ljc,admin')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean);
}

/** 计算当前用户的能力位（登录 / profile 时随用户信息一起下发） */
export function buildPermissions(user: { username?: string | null }): string[] {
  const perms: string[] = ['base'];
  const username = user.username?.toLowerCase();
  if (username && allowedUsers().includes(username)) {
    perms.push(PERM.ANALYTICS_VIEW, PERM.CHAT_SHARE);
  }
  return perms;
}

/**
 * 要求当前用户具备指定能力位（必须在 authMiddleware 之后使用）
 */
export function requirePermission(perm: string) {
  return async (c: Context, next: Next) => {
    const user = c.get('user') as { username?: string } | undefined;
    if (!user?.username || !buildPermissions(user).includes(perm)) {
      c.status(403);
      return c.json(fail(1004, '无权限访问该资源'));
    }
    return next();
  };
}

/** 使用分析专用（语义化别名，避免各处手写字符串） */
export const requireAnalytics = () => requirePermission(PERM.ANALYTICS_VIEW);
