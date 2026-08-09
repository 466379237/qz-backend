import { Context } from 'hono';
import { userService } from '../services/user.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * 用户管理控制器（仅 SUPER_ADMIN）
 */
export const userController = {
  /** GET /api/v1/users */
  async getList(c: Context) {
    try {
      const query = c.req.query();
      const result = await userService.getList({
        page: query.page ? parseInt(query.page) : 1,
        pageSize: query.pageSize ? parseInt(query.pageSize) : 10,
        keyword: query.keyword,
      });
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询用户列表失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** POST /api/v1/users */
  async create(c: Context) {
    try {
      const body = await c.req.json();
      const { username, password, displayName, role } = body;

      if (!username || !password || !displayName) {
        return c.json(fail(1001, '用户名、密码和显示名不能为空'));
      }
      if (String(password).length < 6) {
        return c.json(fail(1001, '密码长度不能少于 6 位'));
      }

      const user = await userService.create({
        username: String(username).trim(),
        password: String(password),
        displayName: String(displayName).trim(),
        role: role || 'ADMIN',
      });
      return c.json(success(user, '创建成功'));
    } catch (error: any) {
      if (error.message === '用户名已存在' || error.message.includes('角色无效')) {
        return c.json(fail(1001, error.message));
      }
      logger.error('创建用户失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** PUT /api/v1/users/:id */
  async update(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      if (Number.isNaN(id)) {
        return c.json(fail(1001, '用户 ID 无效'));
      }
      const body = await c.req.json();
      const user = await userService.update(id, {
        displayName: body.displayName,
        role: body.role,
      });
      return c.json(success(user, '更新成功'));
    } catch (error: any) {
      if (
        error.message === '用户不存在' ||
        error.message.includes('角色无效') ||
        error.message.includes('最后一个超级管理员')
      ) {
        return c.json(fail(error.message === '用户不存在' ? 1005 : 1001, error.message));
      }
      logger.error('更新用户失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** PUT /api/v1/users/:id/password */
  async resetPassword(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      if (Number.isNaN(id)) {
        return c.json(fail(1001, '用户 ID 无效'));
      }
      const body = await c.req.json();
      if (!body.password || String(body.password).length < 6) {
        return c.json(fail(1001, '新密码不能为空且长度不少于 6 位'));
      }
      await userService.resetPassword(id, String(body.password));
      return c.json(success(null, '密码重置成功'));
    } catch (error: any) {
      if (error.message === '用户不存在') {
        return c.json(fail(1005, error.message));
      }
      logger.error('重置密码失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** DELETE /api/v1/users/:id */
  async delete(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      if (Number.isNaN(id)) {
        return c.json(fail(1001, '用户 ID 无效'));
      }
      const operator = c.get('user');
      await userService.delete(id, operator.id);
      return c.json(success(null, '删除成功'));
    } catch (error: any) {
      if (
        error.message === '用户不存在' ||
        error.message === '不能删除自己的账号' ||
        error.message.includes('最后一个超级管理员')
      ) {
        const code = error.message === '用户不存在' ? 1005 : 1001;
        return c.json(fail(code, error.message));
      }
      logger.error('删除用户失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};
