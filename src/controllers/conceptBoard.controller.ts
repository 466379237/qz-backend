import { Context } from 'hono';
import { getCurrentUserId } from '../utils/auth.js';
import { conceptBoardService } from '../modules/data-fetch/providers/conceptBoard.provider.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * 概念板块控制器
 */
export const conceptBoardController = {
  async getList(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const query = c.req.query();
      const result = await conceptBoardService.getList(userId, {
        page: query.page ? parseInt(query.page) : 1,
        pageSize: query.pageSize ? parseInt(query.pageSize) : 10,
        name: query.name,
        remark: query.remark,
      });
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询概念板块失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async getById(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'));
      if (!id) return c.json(fail(1001, 'id 参数无效'));

      const result = await conceptBoardService.getById(userId, id);
      if (!result) return c.json(fail(1005, '概念板块不存在'));
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询概念板块详情失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async create(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json();
      if (!body.name?.trim()) return c.json(fail(1001, '概念名称不能为空'));

      const result = await conceptBoardService.create(userId, body);
      return c.json(success(result, '创建成功'));
    } catch (error: any) {
      logger.error('创建概念板块失败:', error.message);
      const msg = error?.message || '服务器内部错误';
      if (/已存在|不能为空/.test(msg)) return c.json(fail(4001, msg));
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async update(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'));
      if (!id) return c.json(fail(1001, 'id 参数无效'));

      const body = await c.req.json();
      const result = await conceptBoardService.update(userId, id, body);
      return c.json(success(result, '更新成功'));
    } catch (error: any) {
      logger.error('更新概念板块失败:', error.message);
      const msg = error?.message || '服务器内部错误';
      if (/不存在/.test(msg)) return c.json(fail(1005, msg));
      if (/已存在|不能为空/.test(msg)) return c.json(fail(4001, msg));
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async remove(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'));
      if (!id) return c.json(fail(1001, 'id 参数无效'));

      const result = await conceptBoardService.delete(userId, id);
      return c.json(success(result, '删除成功'));
    } catch (error: any) {
      logger.error('删除概念板块失败:', error.message);
      const msg = error?.message || '服务器内部错误';
      if (/不存在/.test(msg)) return c.json(fail(1005, msg));
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async getStocks(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'));
      if (!id) return c.json(fail(1001, 'id 参数无效'));

      const result = await conceptBoardService.getStocks(userId, id);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询概念成分股失败:', error.message);
      const msg = error?.message || '服务器内部错误';
      if (/不存在/.test(msg)) return c.json(fail(1005, msg));
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async addStock(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'));
      if (!id) return c.json(fail(1001, 'id 参数无效'));

      const body = await c.req.json();
      const result = await conceptBoardService.addStock(userId, id, body);
      return c.json(success(result, '添加成功'));
    } catch (error: any) {
      logger.error('添加概念成分股失败:', error.message);
      const msg = error?.message || '服务器内部错误';
      if (/不存在/.test(msg)) return c.json(fail(1005, msg));
      if (/已存在|不能为空/.test(msg)) return c.json(fail(4001, msg));
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async updateStock(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'));
      const memberId = parseInt(c.req.param('memberId'));
      if (!id || !memberId) return c.json(fail(1001, '参数无效'));

      const body = await c.req.json();
      const result = await conceptBoardService.updateStock(userId, id, memberId, body);
      return c.json(success(result, '更新成功'));
    } catch (error: any) {
      logger.error('更新概念成分股失败:', error.message);
      const msg = error?.message || '服务器内部错误';
      if (/不存在/.test(msg)) return c.json(fail(1005, msg));
      if (/已存在|不能为空/.test(msg)) return c.json(fail(4001, msg));
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async deleteStock(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'));
      const memberId = parseInt(c.req.param('memberId'));
      if (!id || !memberId) return c.json(fail(1001, '参数无效'));

      const result = await conceptBoardService.deleteStock(userId, id, memberId);
      return c.json(success(result, '删除成功'));
    } catch (error: any) {
      logger.error('删除概念成分股失败:', error.message);
      const msg = error?.message || '服务器内部错误';
      if (/不存在/.test(msg)) return c.json(fail(1005, msg));
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async replaceStocks(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'));
      if (!id) return c.json(fail(1001, 'id 参数无效'));

      const body = await c.req.json();
      const stocks = Array.isArray(body?.stocks) ? body.stocks : [];
      const result = await conceptBoardService.replaceStocks(userId, id, stocks);
      return c.json(success(result, '保存成功'));
    } catch (error: any) {
      logger.error('替换概念成分股失败:', error.message);
      const msg = error?.message || '服务器内部错误';
      if (/不存在/.test(msg)) return c.json(fail(1005, msg));
      if (/重复|不能为空/.test(msg)) return c.json(fail(4001, msg));
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};
