import { Context } from 'hono';
import { getCurrentUserId } from '../utils/auth.js';
import { weeklyPlanService } from '../services/weeklyPlan.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * 周计划控制器
 */
export const weeklyPlanController = {
  async getWeeklyPlans(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const query = c.req.query();
      const result = await weeklyPlanService.getWeeklyPlans(userId, {
        page: query.page ? parseInt(query.page) : 1,
        pageSize: query.pageSize ? parseInt(query.pageSize) : 100,
        weekYear: query.weekYear ? parseInt(query.weekYear) : undefined,
        weekNumber: query.weekNumber ? parseInt(query.weekNumber) : undefined,
        planYear: query.planYear ? parseInt(query.planYear) : undefined,
        planMonth: query.planMonth ? parseInt(query.planMonth) : undefined,
        planDate: query.planDate,
        status: query.status,
        stockCode: query.stockCode,
      });
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询周计划失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async createWeeklyPlan(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json();
      const { action, planDate } = body;

      if (!action) return c.json(fail(1001, 'action 不能为空'));
      if (!planDate) return c.json(fail(1001, 'planDate 不能为空'));

      const result = await weeklyPlanService.createWeeklyPlan(userId, {
        ...body,
        stockCode: body.stockCode || '',
        stockName: body.stockName || '',
      });
      return c.json(success(result, '创建成功'));
    } catch (error: any) {
      logger.error('创建周计划失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async createBatchPlans(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json();
      const { action, planDate } = body;

      if (!action) return c.json(fail(1001, 'action 不能为空'));
      if (!planDate) return c.json(fail(1001, 'planDate 不能为空'));

      if (body.planEndDate && body.planEndDate !== planDate) {
        const result = await weeklyPlanService.createBatchPlans(userId, {
          ...body,
          stockCode: body.stockCode || '',
          stockName: body.stockName || '',
        });
        return c.json(success(result, `多天计划已创建，共 ${result.length} 条`));
      }

      const result = await weeklyPlanService.createWeeklyPlan(userId, {
        ...body,
        stockCode: body.stockCode || '',
        stockName: body.stockName || '',
      });
      return c.json(success([result], '创建成功'));
    } catch (error: any) {
      logger.error('批量创建周计划失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },

  async updateWeeklyPlan(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'));
      const body = await c.req.json();

      const existing = await weeklyPlanService.getWeeklyPlanById(userId, id);
      if (!existing) {
        return c.json(fail(1005, '周计划不存在'));
      }

      const result = await weeklyPlanService.updateWeeklyPlan(userId, id, body);
      return c.json(success(result, '更新成功'));
    } catch (error: any) {
      logger.error('编辑周计划失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async updateBatchPlans(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const groupId = c.req.param('groupId');
      if (!groupId) return c.json(fail(1001, 'groupId 不能为空'));

      const body = await c.req.json();
      const result = await weeklyPlanService.updateBatchPlans(userId, groupId, body);
      return c.json(success(result, `组计划已同步更新，共 ${result.length} 条`));
    } catch (error: any) {
      logger.error('同步更新组计划失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },

  async getPlansByGroup(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const groupId = c.req.param('groupId');
      if (!groupId) return c.json(fail(1001, 'groupId 不能为空'));

      const result = await weeklyPlanService.getPlansByGroup(userId, groupId);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询组计划失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async deleteWeeklyPlan(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'));
      const result = await weeklyPlanService.deleteWeeklyPlan(userId, id);
      return c.json(success(result, '删除成功'));
    } catch (error: any) {
      logger.error('删除周计划失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async deleteBatchPlans(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json();
      const { groupId, ids } = body;

      if (!groupId && !ids?.length) {
        return c.json(fail(1001, 'groupId 或 ids 至少需要一个'));
      }

      const result = await weeklyPlanService.deleteBatchPlans(userId, { groupId, ids });
      return c.json(success(result, `已删除 ${result.count} 条计划`));
    } catch (error: any) {
      logger.error('批量删除周计划失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async updatePlanStatus(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'));
      const body = await c.req.json();
      const { status, executedTradeId } = body;

      if (!status) return c.json(fail(1001, 'status 不能为空'));

      const existing = await weeklyPlanService.getWeeklyPlanById(userId, id);
      if (!existing) {
        return c.json(fail(1005, '周计划不存在'));
      }

      const result = await weeklyPlanService.updateStatus(userId, id, { status, executedTradeId });
      return c.json(success(result, '状态已更新'));
    } catch (error: any) {
      logger.error('更新周计划状态失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async generateReminderPlans(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json();
      const { year, month } = body;

      if (!year || !month) return c.json(fail(1001, 'year 和 month 不能为空'));

      const result = await weeklyPlanService.generateReminderPlans(userId, year, month);
      return c.json(success(result, '提醒计划生成完成'));
    } catch (error: any) {
      logger.error('生成交割日提醒计划失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * 日历总览：本月完整计划 + 本月交割日 + 交割日前2天控制仓位计划
   */
  async getCalendarOverview(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const year = parseInt(c.req.query('year') || '', 10);
      const month = parseInt(c.req.query('month') || '', 10);
      const status = c.req.query('status') || undefined;
      if (!year || !month) return c.json(fail(1001, 'year 和 month 不能为空'));

      const result = await weeklyPlanService.getCalendarOverview(userId, year, month, status);
      return c.json(success(result, '日历总览数据加载成功'));
    } catch (error: any) {
      logger.error('获取日历总览数据失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async reviewPlan(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'));
      const body = await c.req.json();
      const { targetReached, completionRate, actualPrice, reviewNote } = body;
      const path = c.req.path;

      // ⭐ 审计日志：每次复盘保存之前，记录请求字段摘要（便于事后排障：body 是否缺字段、userId 是否串号）
      logger.info(
        `[REVIEW_PLAN_AUDIT] path=${path}, userId=${userId}, planId=${id}, body=${JSON.stringify({
          targetReached: targetReached ?? null,
          completionRate: completionRate ?? null,
          actualPrice: actualPrice ?? null,
          noteLen: typeof reviewNote === 'string' ? reviewNote.length : 0,
        })}`
      );

      if (targetReached === undefined) return c.json(fail(1001, 'targetReached 不能为空'));
      if (targetReached === false && (completionRate == null || completionRate < 0 || completionRate > 100)) {
        return c.json(fail(1001, '未达到目标时请填写完成度（0-100）'));
      }

      const existing = await weeklyPlanService.getWeeklyPlanById(userId, id);
      if (!existing) {
        return c.json(fail(1005, '周计划不存在'));
      }

      const result = await weeklyPlanService.reviewPlan(userId, id, { targetReached, completionRate, actualPrice, reviewNote });
      return c.json(success(result, '复盘保存成功'));
    } catch (error: any) {
      // ⭐ 打印栈：默认 error.message 可能丢失上下文（如 affectedRows=0 的具体信息）
      logger.error(
        `复盘计划失败: planId=${c.req.param?.()?.id ?? 'unknown'}, userId=${(() => { try { return getCurrentUserId(c); } catch { return 'N/A'; } })()}, err=${error.message}`
      );
      if (error?.stack) logger.debug(error.stack);
      return c.json(fail(5000, error?.message || '服务器内部错误'));
    }
  },
};
