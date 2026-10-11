import { Context } from 'hono';
import { getCurrentUserId } from '../utils/auth.js';
import { weeklyReviewService } from '../services/weeklyReview.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * 周复盘控制器
 * 数据来源为持仓快照（周内盈亏/走势），决策与投资方向落库 weekly_reviews
 */
export const weeklyReviewController = {
  /** GET /api/v1/weekly-reviews/week-data?startDate=YYYY-MM-DD&endDate=YYYY-MM-DD */
  async getWeekData(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const startDate = c.req.query('startDate');
      const endDate = c.req.query('endDate');
      if (!startDate || !endDate) {
        return c.json(fail(1001, 'startDate 与 endDate 不能为空'));
      }
      const result = await weeklyReviewService.getWeekData(userId, startDate, endDate);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询周持仓数据失败:', error.message);
      const msg = error?.message || '服务器内部错误';
      if (/格式无效|不能为空/.test(msg)) return c.json(fail(1001, msg));
      return c.json(fail(5000, msg));
    }
  },

  /** GET /api/v1/weekly-reviews/list?page&pageSize */
  async getList(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const page = parseInt(c.req.query('page') || '1', 10) || 1;
      const pageSize = parseInt(c.req.query('pageSize') || '10', 10) || 10;
      const result = await weeklyReviewService.getList(userId, page, pageSize);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询周复盘列表失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** GET /api/v1/weekly-reviews?weekStart=YYYY-MM-DD - 按周回显（无记录返回 null） */
  async getByWeek(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const weekStart = c.req.query('weekStart');
      if (!weekStart) return c.json(fail(1001, 'weekStart 不能为空'));
      const result = await weeklyReviewService.getByWeek(userId, weekStart);
      return c.json(success({ review: result }));
    } catch (error: any) {
      logger.error('查询周复盘详情失败:', error.message);
      const msg = error?.message || '服务器内部错误';
      if (/格式无效|不能为空/.test(msg)) return c.json(fail(1001, msg));
      return c.json(fail(5000, msg));
    }
  },

  /** POST /api/v1/weekly-reviews - 保存周复盘（按周 upsert） */
  async save(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json();
      if (!body?.weekStartDate || !body?.weekEndDate) {
        return c.json(fail(1001, '周起始日/结束日不能为空'));
      }
      const result = await weeklyReviewService.save(userId, {
        weekStartDate: body.weekStartDate,
        weekEndDate: body.weekEndDate,
        investmentDirection: body.investmentDirection,
        notes: body.notes,
        stocks: body.stocks,
      });
      return c.json(success(result, '周复盘已保存'));
    } catch (error: any) {
      logger.error('保存周复盘失败:', error.message);
      const msg = error?.message || '服务器内部错误';
      if (/不能为空|无效|格式/.test(msg)) return c.json(fail(1001, msg));
      return c.json(fail(5000, msg));
    }
  },

  /** DELETE /api/v1/weekly-reviews/:id */
  async remove(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'), 10);
      if (!id) return c.json(fail(1001, 'id 参数无效'));
      await weeklyReviewService.remove(userId, id);
      return c.json(success({ id }, '周复盘已删除'));
    } catch (error: any) {
      logger.error('删除周复盘失败:', error.message);
      if (error?.message?.includes('不存在')) return c.json(fail(4004, '周复盘不存在'));
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};