import { Context } from 'hono';
import { getCurrentUserId } from '../utils/auth.js';
import { memosService } from '../services/memos.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';
import type { MemoListQuery } from '../types/index.js';

/**
 * 备忘录控制器
 */
export const memosController = {
  /** GET /api/v1/memos */
  async getList(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const query: MemoListQuery = {
        page: parseInt(c.req.query('page') || '1', 10) || 1,
        pageSize: parseInt(c.req.query('pageSize') || '50', 10) || 50,
        keyword: c.req.query('keyword') || undefined,
      };
      const isDone = c.req.query('isDone');
      if (isDone !== undefined) {
        if (isDone !== '0' && isDone !== '1') {
          return c.json(fail(1001, 'isDone 参数无效（仅支持 0/1）'));
        }
        query.isDone = isDone === '1' ? 1 : 0;
      }
      const result = await memosService.getList(userId, query);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询备忘列表失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** POST /api/v1/memos */
  async create(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json();
      if (!body?.title && !body?.content) {
        return c.json(fail(1001, '备忘标题或内容不能为空'));
      }
      const result = await memosService.create(userId, {
        title: body.title,
        content: body.content,
        priority: body.priority,
        stockCode: body.stockCode,
        stockName: body.stockName,
      });
      return c.json(success(result, '备忘已保存'));
    } catch (error: any) {
      logger.error('创建备忘失败:', error.message);
      const msg = error?.message || '服务器内部错误';
      if (/不能为空|创建备忘失败/.test(msg)) return c.json(fail(1001, msg));
      return c.json(fail(5000, msg));
    }
  },

  /** PUT /api/v1/memos/:id */
  async update(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'), 10);
      if (!id) return c.json(fail(1001, 'id 参数无效'));
      const body = await c.req.json();
      const result = await memosService.update(userId, id, {
        title: body.title,
        content: body.content,
        priority: body.priority,
        stockCode: body.stockCode,
        stockName: body.stockName,
      });
      if (!result) return c.json(fail(4004, '备忘不存在'));
      return c.json(success(result, '备忘已更新'));
    } catch (error: any) {
      logger.error('更新备忘失败:', error.message);
      const msg = error?.message || '服务器内部错误';
      if (/不能为空|备忘不存在/.test(msg)) return c.json(fail(msg.includes('不存在') ? 4004 : 1001, msg));
      return c.json(fail(5000, msg));
    }
  },

  /** PATCH /api/v1/memos/:id/toggle - 翻转完成状态 */
  async toggleDone(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'), 10);
      if (!id) return c.json(fail(1001, 'id 参数无效'));
      const result = await memosService.toggleDone(userId, id);
      if (!result) return c.json(fail(4004, '备忘不存在'));
      return c.json(success(result, result.isDone ? '已标记完成' : '已恢复未完成'));
    } catch (error: any) {
      logger.error('翻转备忘状态失败:', error.message);
      if (error?.message?.includes('不存在')) return c.json(fail(4004, '备忘不存在'));
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** DELETE /api/v1/memos/:id */
  async remove(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'), 10);
      if (!id) return c.json(fail(1001, 'id 参数无效'));
      await memosService.remove(userId, id);
      return c.json(success({ id }, '备忘已删除'));
    } catch (error: any) {
      logger.error('删除备忘失败:', error.message);
      if (error?.message?.includes('不存在')) return c.json(fail(4004, '备忘不存在'));
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};