import { Context } from 'hono';

/**
 * 从 JWT 注入的 context 中获取当前登录用户 ID
 * @throws 未登录时抛出错误（调用方应先做鉴权）
 */
export function getCurrentUserId(c: Context): number {
  const user = c.get('user') as { id: number } | undefined;
  if (!user?.id) {
    throw new Error('未授权：缺少用户信息');
  }
  return user.id;
}

/**
 * 尝试获取当前用户 ID，未登录返回 null
 */
export function tryGetCurrentUserId(c: Context): number | null {
  const user = c.get('user') as { id: number } | undefined;
  return user?.id ?? null;
}
