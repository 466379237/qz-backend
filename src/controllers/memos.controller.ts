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
      const priority = c.req.query('priority');
      if (priority !== undefined) {
        if (priority !== '1' && priority !== '2' && priority !== '3') {
          return c.json(fail(1001, 'priority 参数无效（仅支持 1/2/3）'));
        }
        query.priority = Number(priority) as 1 | 2 | 3;
      }
      const ruleType = c.req.query('ruleType');
      if (ruleType !== undefined) {
        const allowed = ['SEASONAL', 'EVENT', 'POLICY', 'CAPITAL', 'RISK', 'OTHER'];
        const value = ruleType.toUpperCase();
        if (!allowed.includes(value)) {
          return c.json(fail(1001, 'ruleType 参数无效'));
        }
        query.ruleType = value as MemoListQuery['ruleType'];
      }
      const action = c.req.query('action');
      if (action !== undefined) {
        const allowed = ['BUY', 'WATCH', 'SELL'];
        const value = action.toUpperCase();
        if (!allowed.includes(value)) {
          return c.json(fail(1001, 'action 参数无效（仅支持 BUY/WATCH/SELL）'));
        }
        query.action = value as MemoListQuery['action'];
      }
      const month = c.req.query('month');
      if (month !== undefined) {
        const value = parseInt(month, 10);
        if (!value || value < 1 || value > 12) {
          return c.json(fail(1001, 'month 参数无效（仅支持 1-12）'));
        }
        query.month = value;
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
        ruleType: body.ruleType,
        months: body.months,
        action: body.action,
        sectorName: body.sectorName,
        eventStartDate: body.eventStartDate,
        eventEndDate: body.eventEndDate,
        impactDirection: body.impactDirection,
        impactNote: body.impactNote,
        targets: Array.isArray(body.targets) ? body.targets : undefined,
      });
      return c.json(success(result, '备忘已保存'));
    } catch (error: any) {
      logger.error('创建备忘失败:', error.message);
      const msg = error?.message || '服务器内部错误';
      if (/不能为空|创建备忘失败|事件日期|事件结束日期/.test(msg)) return c.json(fail(1001, msg));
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
        ruleType: body.ruleType,
        months: body.months,
        action: body.action,
        sectorName: body.sectorName,
        eventStartDate: body.eventStartDate,
        eventEndDate: body.eventEndDate,
        impactDirection: body.impactDirection,
        impactNote: body.impactNote,
        targets: Array.isArray(body.targets) ? body.targets : undefined,
      });
      if (!result) return c.json(fail(4004, '备忘不存在'));
      return c.json(success(result, '备忘已更新'));
    } catch (error: any) {
      logger.error('更新备忘失败:', error.message);
      const msg = error?.message || '服务器内部错误';
      if (/不能为空|备忘不存在|事件日期|事件结束日期/.test(msg)) return c.json(fail(msg.includes('不存在') ? 4004 : 1001, msg));
      return c.json(fail(5000, msg));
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