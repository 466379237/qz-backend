import { Context } from 'hono';
import { getCurrentUserId } from '../utils/auth.js';
import { strategyService } from '../services/strategy.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * 战法管理控制器 — CRUD + 启停 + 绩效统计 + 轮次归因
 */
export const strategyController = {
  /** GET /strategies（?enabled=true） */
  async list(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const enabledParam = c.req.query('enabled');
      const enabled = enabledParam === 'true' ? true : enabledParam === 'false' ? false : undefined;
      const list = await strategyService.list(userId, { enabled });
      return c.json(success(list));
    } catch (error: any) {
      logger.error('查询战法列表失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** POST /strategies */
  async create(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json();
      if (!body?.strategyName || !String(body.strategyName).trim()) {
        return c.json(fail(1001, 'strategyName 不能为空'));
      }
      const row = await strategyService.create(userId, {
        strategyName: body.strategyName,
        description: body.description,
        indicators: Array.isArray(body.indicators) ? body.indicators.map(String) : undefined,
        inputFields: Array.isArray(body.inputFields) ? body.inputFields : undefined,
        outputFields: Array.isArray(body.outputFields) ? body.outputFields : undefined,
        contractNote: body.contractNote,
        sort: body.sort,
      });
      return c.json(success(row, '创建成功'));
    } catch (error: any) {
      logger.error('创建战法失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },

  /** PUT /strategies/:id */
  async update(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'));
      const body = await c.req.json();
      const row = await strategyService.update(userId, id, {
        strategyName: body?.strategyName,
        description: body?.description,
        indicators: Array.isArray(body?.indicators) ? body.indicators.map(String) : undefined,
        inputFields: Array.isArray(body?.inputFields) ? body.inputFields : undefined,
        outputFields: Array.isArray(body?.outputFields) ? body.outputFields : undefined,
        contractNote: body?.contractNote,
        sort: body?.sort,
      });
      return c.json(success(row, '更新成功'));
    } catch (error: any) {
      logger.error('更新战法失败:', error.message);
      const msg = error.message || '';
      if (msg.includes('不存在')) return c.json(fail(1005, msg));
      return c.json(fail(5000, msg || '服务器内部错误'));
    }
  },

  /** DELETE /strategies/:id（软删，内置战法拒绝删除） */
  async remove(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'));
      const result = await strategyService.remove(userId, id);
      return c.json(success(result, '删除成功'));
    } catch (error: any) {
      logger.error('删除战法失败:', error.message);
      const msg = error.message || '';
      if (msg.includes('不可删除')) return c.json(fail(4003, msg));
      if (msg.includes('不存在')) return c.json(fail(1005, msg));
      return c.json(fail(5000, msg || '服务器内部错误'));
    }
  },

  /** PATCH /strategies/:id/status { enabled } */
  async toggleStatus(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'));
      const body = await c.req.json();
      if (typeof body?.enabled !== 'boolean') {
        return c.json(fail(1001, 'enabled 必须为布尔值'));
      }
      const row = await strategyService.toggleStatus(userId, id, body.enabled);
      return c.json(success(row, body.enabled ? '已启用' : '已停用'));
    } catch (error: any) {
      logger.error('切换战法状态失败:', error.message);
      const msg = error.message || '';
      if (msg.includes('不存在')) return c.json(fail(1005, msg));
      return c.json(fail(5000, msg || '服务器内部错误'));
    }
  },

  /** GET /strategies/performance（?strategyId= 可选） */
  async performance(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const strategyIdParam = c.req.query('strategyId');
      const strategyId = strategyIdParam ? parseInt(strategyIdParam) : undefined;
      const list = await strategyService.getPerformance(userId, Number.isFinite(strategyId as number) ? strategyId : undefined);
      return c.json(success(list));
    } catch (error: any) {
      logger.error('查询战法绩效失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** PUT /strategies/rounds/:roundId/strategy { strategyId: number|null } */
  async assignRoundStrategy(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const roundId = parseInt(c.req.param('roundId'));
      const body = await c.req.json();
      const strategyId = body?.strategyId == null ? null : parseInt(body.strategyId);
      const result = await strategyService.assignRoundStrategy(userId, roundId, strategyId);
      return c.json(success(result, '关联成功'));
    } catch (error: any) {
      logger.error('设置轮次归因战法失败:', error.message);
      const msg = error.message || '';
      if (msg.includes('不存在')) return c.json(fail(1005, msg));
      return c.json(fail(5000, msg || '服务器内部错误'));
    }
  },
};
