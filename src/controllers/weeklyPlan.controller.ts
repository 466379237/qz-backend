import { Context } from 'hono';
import { weeklyPlanService } from '../services/weeklyPlan.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * 周计划控制器
 */
export const weeklyPlanController = {
  /**
   * GET /api/weeklyPlans
   * 查询周计划列表
   */
  async getWeeklyPlans(c: Context) {
    try {
      const query = c.req.query();
      const result = await weeklyPlanService.getWeeklyPlans({
        page: query.page ? parseInt(query.page) : 1,
        pageSize: query.pageSize ? parseInt(query.pageSize) : 20,
        weekYear: query.weekYear ? parseInt(query.weekYear) : undefined,
        weekNumber: query.weekNumber ? parseInt(query.weekNumber) : undefined,
        status: query.status,
        stockCode: query.stockCode,
      });
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询周计划失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * POST /api/weeklyPlans
   * 创建周计划
   */
  async createWeeklyPlan(c: Context) {
    try {
      const body = await c.req.json();
      const { stockCode, stockName, action, targetPrice, weekYear, weekNumber, note } = body;

      if (!stockCode) return c.json(fail(1001, 'stockCode 不能为空'));
      if (!stockName) return c.json(fail(1001, 'stockName 不能为空'));
      if (!action) return c.json(fail(1001, 'action 不能为空'));
      if (!weekYear) return c.json(fail(1001, 'weekYear 不能为空'));
      if (!weekNumber) return c.json(fail(1001, 'weekNumber 不能为空'));

      const result = await weeklyPlanService.createWeeklyPlan({
        stockCode,
        stockName,
        action,
        targetPrice,
        weekYear,
        weekNumber,
        note,
      });
      return c.json(success(result, '创建成功'));
    } catch (error: any) {
      logger.error('创建周计划失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * PUT /api/weeklyPlans/:id
   * 编辑周计划
   */
  async updateWeeklyPlan(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      const body = await c.req.json();

      const existing = await weeklyPlanService.getWeeklyPlanById(id);
      if (!existing) {
        return c.json(fail(1005, '周计划不存在'));
      }

      const result = await weeklyPlanService.updateWeeklyPlan(id, body);
      return c.json(success(result, '更新成功'));
    } catch (error: any) {
      logger.error('编辑周计划失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * DELETE /api/weeklyPlans/:id
   * 删除周计划
   */
  async deleteWeeklyPlan(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      const result = await weeklyPlanService.deleteWeeklyPlan(id);
      return c.json(success(result, '删除成功'));
    } catch (error: any) {
      logger.error('删除周计划失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * PATCH /api/weeklyPlans/:id/status
   * 更新周计划状态
   */
  async updatePlanStatus(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      const body = await c.req.json();
      const { status, executedTradeId } = body;

      if (!status) return c.json(fail(1001, 'status 不能为空'));

      const existing = await weeklyPlanService.getWeeklyPlanById(id);
      if (!existing) {
        return c.json(fail(1005, '周计划不存在'));
      }

      const result = await weeklyPlanService.updateStatus(id, { status, executedTradeId });
      return c.json(success(result, '状态已更新'));
    } catch (error: any) {
      logger.error('更新周计划状态失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};
