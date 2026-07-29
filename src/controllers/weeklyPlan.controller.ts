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
   * 查询周计划列表（支持按月/按周）
   */
  async getWeeklyPlans(c: Context) {
    try {
      const query = c.req.query();
      const result = await weeklyPlanService.getWeeklyPlans({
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

  /**
   * POST /api/weeklyPlans
   * 创建周计划（单日）
   * 注意：stockCode/stockName 改为非必填，允许「无具体股票」的计划
   */
  async createWeeklyPlan(c: Context) {
    try {
      const body = await c.req.json();
      const { action, planDate } = body;

      // 仅校验 action 和 planDate（股票字段允许为空，用于「整体仓位控制」等无具体股票的计划）
      if (!action) return c.json(fail(1001, 'action 不能为空'));
      if (!planDate) return c.json(fail(1001, 'planDate 不能为空'));

      // 字段空值兜底为空字符串
      const result = await weeklyPlanService.createWeeklyPlan({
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

  /**
   * POST /api/weeklyPlans/batch
   * 批量创建多天计划（按日期范围展开，跳过周末）
   * 单日计划（planEndDate 为空或与 planDate 相同）会回退到单条创建逻辑
   */
  async createBatchPlans(c: Context) {
    try {
      const body = await c.req.json();
      const { action, planDate } = body;

      if (!action) return c.json(fail(1001, 'action 不能为空'));
      if (!planDate) return c.json(fail(1001, 'planDate 不能为空'));

      // 多天计划：planEndDate 与 planDate 不同
      if (body.planEndDate && body.planEndDate !== planDate) {
        const result = await weeklyPlanService.createBatchPlans({
          ...body,
          stockCode: body.stockCode || '',
          stockName: body.stockName || '',
        });
        return c.json(success(result, `多天计划已创建，共 ${result.length} 条`));
      }

      // 单日计划：走普通创建
      const result = await weeklyPlanService.createWeeklyPlan({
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

  /**
   * PUT /api/weeklyPlans/:id
   * 编辑周计划（单条）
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
   * PUT /api/weeklyPlans/group/:groupId
   * 同步更新组计划（按新日期范围重新展开，软删除多余 + 更新共享 + 新建缺失）
   */
  async updateBatchPlans(c: Context) {
    try {
      const groupId = c.req.param('groupId');
      if (!groupId) return c.json(fail(1001, 'groupId 不能为空'));

      const body = await c.req.json();
      const result = await weeklyPlanService.updateBatchPlans(groupId, body);
      return c.json(success(result, `组计划已同步更新，共 ${result.length} 条`));
    } catch (error: any) {
      logger.error('同步更新组计划失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },

  /**
   * GET /api/weeklyPlans/group/:groupId
   * 查询组计划详情（用于编辑回显）
   */
  async getPlansByGroup(c: Context) {
    try {
      const groupId = c.req.param('groupId');
      if (!groupId) return c.json(fail(1001, 'groupId 不能为空'));

      const result = await weeklyPlanService.getPlansByGroup(groupId);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询组计划失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * DELETE /api/weeklyPlans/:id
   * 删除周计划（单条）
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
   * DELETE /api/weeklyPlans/batch
   * 批量删除计划（按 groupId 或 ids）
   * 请求体：{ groupId?: string; ids?: number[] }
   */
  async deleteBatchPlans(c: Context) {
    try {
      const body = await c.req.json();
      const { groupId, ids } = body;

      if (!groupId && !ids?.length) {
        return c.json(fail(1001, 'groupId 或 ids 至少需要一个'));
      }

      const result = await weeklyPlanService.deleteBatchPlans({ groupId, ids });
      return c.json(success(result, `已删除 ${result.count} 条计划`));
    } catch (error: any) {
      logger.error('批量删除周计划失败:', error.message);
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

  /**
   * POST /api/weeklyPlans/generate-reminders
   * 生成指定月的交割日提醒计划
   */
  async generateReminderPlans(c: Context) {
    try {
      const body = await c.req.json();
      const { year, month } = body;

      if (!year || !month) return c.json(fail(1001, 'year 和 month 不能为空'));

      const result = await weeklyPlanService.generateReminderPlans(year, month);
      return c.json(success(result, '提醒计划生成完成'));
    } catch (error: any) {
      logger.error('生成交割日提醒计划失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * POST /api/weeklyPlans/:id/review
   * 复盘计划
   */
  async reviewPlan(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      const body = await c.req.json();
      const { targetReached, completionRate, actualPrice, reviewNote } = body;

      if (targetReached === undefined) return c.json(fail(1001, 'targetReached 不能为空'));
      // 未达到目标时完成度必填
      if (targetReached === false && (completionRate == null || completionRate < 0 || completionRate > 100)) {
        return c.json(fail(1001, '未达到目标时请填写完成度（0-100）'));
      }

      const existing = await weeklyPlanService.getWeeklyPlanById(id);
      if (!existing) {
        return c.json(fail(1005, '周计划不存在'));
      }

      const result = await weeklyPlanService.reviewPlan(id, { targetReached, completionRate, actualPrice, reviewNote });
      return c.json(success(result, '复盘保存成功'));
    } catch (error: any) {
      logger.error('复盘计划失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};
