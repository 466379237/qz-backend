import { eq } from 'drizzle-orm';
import jwt from 'jsonwebtoken';
import { getDb } from '../config/database.js';
import { users } from '../db/schema.js';
import { comparePassword, hashPassword } from '../utils/crypto.js';
import { buildPermissions } from '../utils/permissions.js';
import { CONFIG } from '../config/index.js';
import { toBeijingIso } from '../config/timezone.js';
import { logger } from '../utils/logger.js';
import { watchlistParamRefreshService } from './watchlistParamRefresh.service.js';

/**
 * 认证服务 — 登录验证 + JWT生成/验证 + 用户管理
 */
export class AuthService {

  /**
   * 用户登录
   * @param username 用户名
   * @param password 明文密码
   * @returns 登录结果（含JWT token）
   */
  async login(username: string, password: string) {
    const db = getDb();

    // 查询用户
    const userList = await db
      .select()
      .from(users)
      .where(eq(users.username, username))
      .limit(1);

    if (userList.length === 0) {
      throw new Error('用户名或密码错误');
    }

    const user = userList[0];

    // 验证密码
    const valid = await comparePassword(password, user.passwordHash);
    if (!valid) {
      throw new Error('用户名或密码错误');
    }

    // 更新最后登录时间
    await db
      .update(users)
      .set({ lastLoginAt: new Date() })
      .where(eq(users.id, user.id));

    // 15:00 后登录且当天尚未刷新关注股参数时补刷一次（fire-and-forget，失败不影响登录）
    void watchlistParamRefreshService.refreshIfStale(user.id).catch((error: any) => {
      logger.warn(`登录后关注股参数兜底刷新失败: userId=${user.id}, ${error?.message || error}`);
    });

    // 生成 JWT
    const token = this.generateJwt(user);

    return {
      token,
      user: {
        id: user.id,
        username: user.username,
        displayName: user.displayName,
        role: user.role,
        lastLoginAt: toBeijingIso(user.lastLoginAt),
        // 能力位随用户信息下发，前端据此控制隐藏页入口（如 analytics:view）
        permissions: buildPermissions(user),
      },
    };
  }

  /**
   * 获取用户信息
   */
  async getProfile(userId: number) {
    const db = getDb();
    const userList = await db
      .select()
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    if (userList.length === 0) return null;

    const user = userList[0];
    return {
      id: user.id,
      username: user.username,
      displayName: user.displayName,
      role: user.role,
      lastLoginAt: toBeijingIso(user.lastLoginAt),
      // 路由守卫每次刷新都会调 profile，权限位在这里同样要下发，
      // 否则「登录后有权限、刷新页面后菜单/页面消失」
      permissions: buildPermissions(user),
    };
  }

  /**
   * 当前用户修改自己的密码
   */
  async changePassword(userId: number, oldPassword: string, newPassword: string) {
    const db = getDb();
    const userList = await db
      .select()
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    if (userList.length === 0) {
      throw new Error('用户不存在');
    }

    const user = userList[0];
    const valid = await comparePassword(oldPassword, user.passwordHash);
    if (!valid) {
      throw new Error('原密码错误');
    }

    const passwordHash = await hashPassword(newPassword);
    await db
      .update(users)
      .set({ passwordHash, updatedAt: new Date() })
      .where(eq(users.id, userId));

    return true;
  }

  /**
   * 生成 JWT
   */
  private generateJwt(user: any) {
    const payload = {
      userId: user.id,
      username: user.username,
      role: user.role,
    };
    return jwt.sign(payload, CONFIG.jwtSecret, {
      // @types/jsonwebtoken 要求 expiresIn 为 ms 包的 StringValue 字面量类型（如 '7d'），普通 string 需收窄
      expiresIn: CONFIG.jwtExpiresIn as jwt.SignOptions['expiresIn'],
    });
  }
}

export const authService = new AuthService();
