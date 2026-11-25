import { Context } from 'hono';
import { success, fail, paginated } from '../utils/response.js';
import { logger } from '../utils/logger.js';
import { aiMonitorService } from '../services/aiMonitor.service.js';

/**
 * AI 执行监控控制器（只读）
 * 供前端「执行监控」页使用：总览统计 / 工作流执行列表 / 智能体执行列表 / 技能使用统计
 */

const MAX_PAGE_SIZE = 100;

/** 解析分页参数（page 从 1 起，pageSize 上限 100） */
function parsePage(c: Context): { page: number; pageSize: number } {
  const page = parseInt(c.req.query('page') || '1', 10) || 1;
  const rawPageSize = parseInt(c.req.query('pageSize') || '20', 10) || 20;
  return { page: Math.max(1, page), pageSize: Math.min(Math.max(1, rawPageSize), MAX_PAGE_SIZE) };
}

/** 解析可选数字参数：缺失/非法时返回 undefined，而不是 0（0 会被当有效 id 使用） */
function parseOptionalNumber(c: Context, key: string): number | undefined {
  const raw = c.req.query(key);
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

export const aiMonitorController = {
  /** GET /api/v1/ai-monitor/overview —— 总览统计（次数/成功率/tokens/成本/平均耗时） */
  async getOverview(c: Context) {
    try {
      const overview = await aiMonitorService.getOverview({
        startTime: c.req.query('startTime') || undefined,
        endTime: c.req.query('endTime') || undefined,
      });
      return c.json(success(overview));
    } catch (error: any) {
      logger.error('查询 AI 执行总览失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** GET /api/v1/ai-monitor/workflow-runs —— 工作流执行列表（瘦投影 + 分页） */
  async listWorkflowRuns(c: Context) {
    try {
      const { page, pageSize } = parsePage(c);
      const { list, total } = await aiMonitorService.listWorkflowRuns({
        page,
        pageSize,
        workflowId: parseOptionalNumber(c, 'workflowId'),
        status: c.req.query('status') || undefined,
        keyword: c.req.query('keyword') || undefined,
        startTime: c.req.query('startTime') || undefined,
        endTime: c.req.query('endTime') || undefined,
      });
      return c.json(paginated(list, total, page, pageSize));
    } catch (error: any) {
      logger.error('查询 AI 工作流执行监控列表失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** GET /api/v1/ai-monitor/mode-runs —— 智能体执行列表（瘦投影 + 分页） */
  async listModeRuns(c: Context) {
    try {
      const { page, pageSize } = parsePage(c);
      const { list, total } = await aiMonitorService.listModeRuns({
        page,
        pageSize,
        modeId: parseOptionalNumber(c, 'modeId'),
        status: c.req.query('status') || undefined,
        keyword: c.req.query('keyword') || undefined,
        startTime: c.req.query('startTime') || undefined,
        endTime: c.req.query('endTime') || undefined,
      });
      return c.json(paginated(list, total, page, pageSize));
    } catch (error: any) {
      logger.error('查询 AI 智能体执行监控列表失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** GET /api/v1/ai-monitor/skill-usage —— 技能使用统计（间接推导，全量返回不分页） */
  async getSkillUsage(c: Context) {
    try {
      const list = await aiMonitorService.getSkillUsage({
        keyword: c.req.query('keyword') || undefined,
        startTime: c.req.query('startTime') || undefined,
        endTime: c.req.query('endTime') || undefined,
      });
      return c.json(success(list));
    } catch (error: any) {
      logger.error('查询 AI 技能使用统计失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** GET /api/v1/ai-monitor/alerts —— 系统告警列表（最近 N 条，按时间倒序） */
  async listAlerts(c: Context) {
    try {
      const list = await aiMonitorService.listAlerts({
        limit: parseOptionalNumber(c, 'limit'),
        alertType: c.req.query('alertType') || undefined,
      });
      return c.json(success(list));
    } catch (error: any) {
      logger.error('查询系统告警列表失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};
