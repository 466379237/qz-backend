/**
 * 违纪记录控制器（P0：只提醒）
 */
import { Context } from 'hono';
import { getCurrentUserId } from '../utils/auth.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';
import { disciplineViolationService } from '../services/disciplineViolation.service.js';

export const disciplineController = {
  /** GET /api/v1/discipline/list?tradeDate=&status=&stockCode=&severity= */
  async list(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const query = c.req.query();
      const rows = await disciplineViolationService.list(userId, {
        tradeDate: query.tradeDate,
        status: query.status,
        stockCode: query.stockCode,
        severity: query.severity,
      });
      return c.json(success(rows));
    } catch (error: any) {
      logger.error('查询违纪列表失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** GET /api/v1/discipline/summary?days=30 */
  async summary(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const days = Number(c.req.query('days')) || 30;
      const result = await disciplineViolationService.summary(userId, days);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询违纪统计失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** PATCH /api/v1/discipline/:id/status */
  async updateStatus(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = Number(c.req.param('id'));
      const body = await c.req.json();
      const row = await disciplineViolationService.updateStatus(userId, id, body ?? {});
      return c.json(success(row, '已更新'));
    } catch (error: any) {
      logger.error('更新违纪状态失败:', error.message);
      return c.json(fail(1001, error.message || '更新失败'));
    }
  },
};
