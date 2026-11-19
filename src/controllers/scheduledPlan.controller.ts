import { Context } from 'hono';
import { getCurrentUserId } from '../utils/auth.js';
import { scheduledPlanService } from '../services/scheduledPlan.service.js';
import { scheduledPlanExecutor } from '../services/scheduledPlanExecutor.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * 定时计划控制器
 */
export const scheduledPlanController = {
  /**
   * GET /api/v1/scheduledPlans
   */
  async list(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const query = c.req.query();
      let enabled: boolean | undefined;
      if (query.enabled === 'true') enabled = true;
      if (query.enabled === 'false') enabled = false;
      const result = await scheduledPlanService.list(userId, {
        enabled,
        recurType: query.recurType,
        taskType: query.taskType,
        name: query.name,
      });
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询定时计划失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * POST /api/v1/scheduledPlans
   */
  async create(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json();
      if (!body.name) return c.json(fail(1001, 'name 不能为空'));
      if (!body.recurType) return c.json(fail(1001, 'recurType 不能为空'));

      const result = await scheduledPlanService.create(userId, body);
      return c.json(success(result, '创建成功'));
    } catch (error: any) {
      logger.error('创建定时计划失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },

  /**
   * PUT /api/v1/scheduledPlans/:id
   */
  async update(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'));
      const body = await c.req.json();
      const existing = await scheduledPlanService.getById(userId, id);
      if (!existing) return c.json(fail(1005, '定时计划不存在'));

      const result = await scheduledPlanService.update(userId, id, body);
      return c.json(success(result, '更新成功'));
    } catch (error: any) {
      logger.error('更新定时计划失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },

  /**
   * PATCH /api/v1/scheduledPlans/:id/enabled
   */
  async setEnabled(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'));
      const body = await c.req.json();
      if (typeof body.enabled !== 'boolean') {
        return c.json(fail(1001, 'enabled 须为 boolean'));
      }
      const existing = await scheduledPlanService.getById(userId, id);
      if (!existing) return c.json(fail(1005, '定时计划不存在'));

      const result = await scheduledPlanService.setEnabled(userId, id, body.enabled);
      return c.json(success(result, body.enabled ? '已启用' : '已停用'));
    } catch (error: any) {
      logger.error('启停定时计划失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },

  /**
   * DELETE /api/v1/scheduledPlans/:id
   */
  async remove(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'));
      const existing = await scheduledPlanService.getById(userId, id);
      if (!existing) return c.json(fail(1005, '定时计划不存在'));

      const result = await scheduledPlanService.softDelete(userId, id);
      return c.json(success(result, '删除成功'));
    } catch (error: any) {
      logger.error('删除定时计划失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },

  /**
   * DELETE /api/v1/scheduledPlans/by-config
   * 批量删除同配置规则（body: { name, recurType, recurValue }）
   */
  async removeBatch(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json();
      if (!body.name || !body.recurType) return c.json(fail(1001, 'name 和 recurType 不能为空'));
      const result = await scheduledPlanService.softDeleteBatch(userId, {
        name: String(body.name),
        recurType: String(body.recurType),
        recurValue: body.recurValue !== undefined ? String(body.recurValue) : undefined,
      });
      return c.json(success(result, `已删除 ${result.deleted} 条相同任务`));
    } catch (error: any) {
      logger.error('批量删除定时计划失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * GET /api/v1/scheduledPlans/ai-runs?date=YYYY-MM-DD
   * 查询某日 AI 盯盘分析结果（date 缺省今天）
   */
  async getAiRuns(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const date = c.req.query('date');
      const result = await scheduledPlanService.getAiRuns(userId, date);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询AI盯盘分析失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * POST /api/v1/scheduledPlans/:id/run
   * 手动立刻执行一次（不改今日定时状态 run_status）。
   * body: { force?: boolean } —— 对 AI_ANALYSIS 规则传 force=true 会软删当日既有结果后强制重跑（双击卡片标题触发）。
   */
  async run(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'));
      const existing = await scheduledPlanService.getById(userId, id);
      if (!existing) return c.json(fail(1005, '定时计划不存在'));

      const body = await c.req.json().catch(() => ({}));
      const force = body?.force === true;
      // 手动触发：允许收盘后/数据过时时仍按用户显式意图执行（定时路径仍受门禁约束）
      const result = await scheduledPlanExecutor.execute(userId, existing, 'TASK', undefined, { force, manual: true });
      await scheduledPlanExecutor.markLastRunDate(id);
      return c.json(success({ ruleId: id, ...result }, '执行完成'));
    } catch (error: any) {
      logger.error('手动执行定时计划失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },
};
