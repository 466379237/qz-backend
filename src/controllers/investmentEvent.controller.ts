import { Context } from 'hono';
import { getCurrentUserId } from '../utils/auth.js';
import { investmentEventService } from '../services/investmentEvent.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';
import type { InvestmentEventListQuery } from '../types/index.js';

const EVENT_STATUSES = ['FOLLOWING', 'URGENT', 'IGNORED', 'DEFERRED'];
const EVENT_LEVELS = ['HIGH', 'MEDIUM', 'LOW'];
const AI_EVAL_STATUSES = ['PENDING', 'AI_RUNNING', 'AI_DONE', 'AI_PARTIAL', 'AI_ERROR'];
const FACT_STATUSES = ['VERIFIED', 'PARTIALLY_VERIFIED', 'REFUTED', 'DISPUTED', 'UNVERIFIABLE', 'NOT_CHECKED'];
const IMPACT_DIRECTIONS = ['POSITIVE', 'NEGATIVE', 'NEUTRAL', 'MIXED', 'UNKNOWN'];

/**
 * 投资关注事件控制器
 */
export const investmentEventController = {
  /** GET /api/v1/investment/events */
  async getList(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const query: InvestmentEventListQuery = {
        page: parseInt(c.req.query('page') || '1', 10) || 1,
        pageSize: parseInt(c.req.query('pageSize') || '20', 10) || 20,
        keyword: c.req.query('keyword') || undefined,
        status: c.req.query('status') as InvestmentEventListQuery['status'],
        level: c.req.query('level') as InvestmentEventListQuery['level'],
        aiEvalStatus: c.req.query('aiEvalStatus') as InvestmentEventListQuery['aiEvalStatus'],
        factStatus: c.req.query('factStatus') as InvestmentEventListQuery['factStatus'],
        impactDirection: c.req.query('impactDirection') as InvestmentEventListQuery['impactDirection'],
        sector: c.req.query('sector') || undefined,
        effectiveDate: c.req.query('effectiveDate') || undefined,
      };
      if (query.status && !EVENT_STATUSES.includes(query.status)) {
        return c.json(fail(1001, 'status 参数无效'));
      }
      if (query.level && !EVENT_LEVELS.includes(query.level)) {
        return c.json(fail(1001, 'level 参数无效'));
      }
      if (query.aiEvalStatus && !AI_EVAL_STATUSES.includes(query.aiEvalStatus)) {
        return c.json(fail(1001, 'aiEvalStatus 参数无效'));
      }
      if (query.factStatus && !FACT_STATUSES.includes(query.factStatus)) {
        return c.json(fail(1001, 'factStatus 参数无效'));
      }
      if (query.impactDirection && !IMPACT_DIRECTIONS.includes(query.impactDirection)) {
        return c.json(fail(1001, 'impactDirection 参数无效'));
      }
      if (query.effectiveDate && !/^\d{4}-\d{2}-\d{2}$/.test(query.effectiveDate)) {
        return c.json(fail(1001, 'effectiveDate 参数无效（需 YYYY-MM-DD）'));
      }
      const result = await investmentEventService.getList(userId, query);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询关注事件列表失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** POST /api/v1/investment/events/batch */
  async batchCreate(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json();
      const items = body?.items;
      if (!Array.isArray(items) || items.length === 0) {
        return c.json(fail(1001, 'items 不能为空'));
      }
      const result = await investmentEventService.batchCreate(items, userId);
      const msg = result.failCount > 0
        ? `导入完成：成功 ${result.successCount} 条，失败 ${result.failCount} 条`
        : `导入成功：共 ${result.successCount} 条，AI 评估已自动启动`;
      return c.json(success(result, msg));
    } catch (error: any) {
      logger.error('批量导入关注事件失败:', error.message);
      const msg = error?.message || '服务器内部错误';
      if (/不能为空|最多导入/.test(msg)) return c.json(fail(1001, msg));
      return c.json(fail(5000, msg));
    }
  },

  /** GET /api/v1/investment/events/by-stock/:stockCode */
  async getByStock(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const stockCode = c.req.param('stockCode');
      if (!stockCode || !/^\d{6}$/.test(stockCode)) {
        return c.json(fail(1001, 'stockCode 参数无效（需6位股票代码）'));
      }
      const list = await investmentEventService.getEventsByStock(userId, stockCode);
      return c.json(success(list));
    } catch (error: any) {
      logger.error('按股票查询关联事件失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** GET /api/v1/investment/events/:id */
  async getById(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'), 10);
      if (!id) return c.json(fail(1001, 'id 参数无效'));
      const row = await investmentEventService.getById(userId, id);
      if (!row) return c.json(fail(4004, '关注事件不存在'));
      return c.json(success(row));
    } catch (error: any) {
      logger.error('查询关注事件详情失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** POST /api/v1/investment/events */
  async create(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json();
      if (!body.title || !body.occurredAt) {
        return c.json(fail(1001, 'title 和 occurredAt 不能为空'));
      }
      const result = await investmentEventService.create(body, userId);
      return c.json(success(result, '创建关注事件成功'));
    } catch (error: any) {
      logger.error('创建关注事件失败:', error.message);
      const msg = error?.message || '服务器内部错误';
      if (/不能为空|无效/.test(msg)) return c.json(fail(1001, msg));
      return c.json(fail(5000, msg));
    }
  },

  /** PUT /api/v1/investment/events/:id */
  async update(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'), 10);
      if (!id) return c.json(fail(1001, 'id 参数无效'));
      const body = await c.req.json();
      const result = await investmentEventService.update(userId, id, body);
      return c.json(success(result, '更新关注事件成功'));
    } catch (error: any) {
      logger.error('更新关注事件失败:', error.message);
      const msg = error?.message || '服务器内部错误';
      if (/不存在|不能为空/.test(msg)) return c.json(fail(4004, msg));
      return c.json(fail(5000, msg));
    }
  },

  /** DELETE /api/v1/investment/events/:id */
  async remove(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'), 10);
      if (!id) return c.json(fail(1001, 'id 参数无效'));
      await investmentEventService.remove(userId, id);
      return c.json(success(null, '删除关注事件成功'));
    } catch (error: any) {
      logger.error('删除关注事件失败:', error.message);
      const msg = error?.message || '服务器内部错误';
      if (/不存在/.test(msg)) return c.json(fail(4004, msg));
      return c.json(fail(5000, msg));
    }
  },

  /** GET /api/v1/investment/events/:id/analyses */
  async getAnalyses(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'), 10);
      if (!id) return c.json(fail(1001, 'id 参数无效'));
      const list = await investmentEventService.getAnalyses(userId, id);
      if (!list) return c.json(fail(4004, '关注事件不存在'));
      return c.json(success(list));
    } catch (error: any) {
      logger.error('查询事件分析版本失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** GET /api/v1/investment/events/:id/analyses/:versionId */
  async getAnalysisVersion(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'), 10);
      const versionId = parseInt(c.req.param('versionId'), 10);
      if (!id || !versionId) return c.json(fail(1001, 'id/versionId 参数无效'));
      const version = await investmentEventService.getAnalysisVersion(userId, id, versionId);
      if (!version) return c.json(fail(4004, '分析版本不存在'));
      return c.json(success(version));
    } catch (error: any) {
      logger.error('查询事件分析版本详情失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** PUT /api/v1/investment/events/:id/impact-assessment */
  async applyImpactAssessment(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'), 10);
      if (!id) return c.json(fail(1001, 'id 参数无效'));
      const body = await c.req.json();
      const result = await investmentEventService.applyImpactCorrection(userId, id, body || {});
      return c.json(success(result, '影响评估已修正'));
    } catch (error: any) {
      const msg = error?.message || '服务器内部错误';
      logger.warn('人工修正影响评估失败:', msg);
      if (/日期|参数|格式|最多/.test(msg)) return c.json(fail(1001, msg));
      if (/不存在/.test(msg)) return c.json(fail(4004, msg));
      if (/尚无分析版本|无法人工修正/.test(msg)) return c.json(fail(2001, msg));
      return c.json(fail(5000, msg));
    }
  },

  /** POST /api/v1/investment/events/:id/ai-eval */
  async aiEval(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'), 10);
      if (!id) return c.json(fail(1001, 'id 参数无效'));
      let preserveManualPeriod = true;
      try {
        const body = await c.req.json();
        if (body && body.preserveManualPeriod !== undefined) {
          preserveManualPeriod = body.preserveManualPeriod !== false;
        }
      } catch { /* 空 body 使用默认值 */ }
      const result = await investmentEventService.triggerAiEval(id, userId, { preserveManualPeriod });
      return c.json(success(result, 'AI 评估已启动'));
    } catch (error: any) {
      logger.error('关注事件 AI 评估失败:', error.message);
      const msg = error?.message || '服务器内部错误';
      const code = /未配置|已停用|不存在|请在常用|请先|正在运行/.test(msg) ? 4001 : 5000;
      return c.json(fail(code, msg));
    }
  },
};
