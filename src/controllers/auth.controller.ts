import { Context } from 'hono';
import { authService } from '../services/auth.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * 认证控制器
 */
export const authController = {
  /**
   * POST /api/auth/login
   * 用户登录
   */
  async login(c: Context) {
    try {
      const body = await c.req.json();
      const { username, password } = body;

      if (!username || !password) {
        return c.json(fail(1001, '用户名和密码不能为空'));
      }

      const result = await authService.login(username, password);
      return c.json(success(result));
    } catch (error: any) {
      if (error.message === '用户名或密码错误') {
        return c.json(fail(1101, '用户名或密码错误'));
      }
      logger.error('登录失败:', error.message);
      if (error.stack) logger.error(error.stack);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * POST /api/auth/logout
   * 用户登出
   */
  async logout(c: Context) {
    try {
      return c.json(success(null, '已登出'));
    } catch (error: any) {
      logger.error('登出失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * GET /api/auth/profile
   * 获取当前登录用户信息
   */
  async getProfile(c: Context) {
    try {
      const user = c.get('user');
      const profile = await authService.getProfile(user.id);
      if (!profile) {
        return c.json(fail(1005, '用户不存在'));
      }
      return c.json(success(profile));
    } catch (error: any) {
      logger.error('获取用户信息失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * PUT /api/auth/password
   * 当前用户修改自己的密码
   */
  async changePassword(c: Context) {
    try {
      const user = c.get('user');
      const body = await c.req.json();
      const { oldPassword, newPassword } = body;

      if (!oldPassword || !newPassword) {
        return c.json(fail(1001, '原密码和新密码不能为空'));
      }
      if (String(newPassword).length < 6) {
        return c.json(fail(1001, '新密码长度不能少于 6 位'));
      }

      await authService.changePassword(user.id, String(oldPassword), String(newPassword));
      return c.json(success(null, '密码修改成功'));
    } catch (error: any) {
      if (error.message === '原密码错误' || error.message === '用户不存在') {
        return c.json(fail(error.message === '用户不存在' ? 1005 : 1001, error.message));
      }
      logger.error('修改密码失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};
