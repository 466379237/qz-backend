import { Context } from 'hono';
import { stockEvalService } from '../modules/data-analysis/providers/business/stockEval.provider.js';
import { strategyIndicatorService } from '../modules/data-analysis/providers/strategyIndicator.provider.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';
import { getCurrentUserId } from '../utils/auth.js';

/**
 * 股票测评控制器
 */
export const stockEvalController = {
  /** POST /api/v1/investment/stocks/ai-query */
  async aiQuery(c: Context) {
    try {
      const body = await c.req.json().catch(() => ({}));
      const keyword = body?.keyword;
      if (!keyword || !String(keyword).trim()) {
        return c.json(fail(1001, 'keyword 不能为空'));
      }
      const data = await stockEvalService.query({ keyword: String(keyword).trim() }, getCurrentUserId(c));
      return c.json(success(data));
    } catch (error: any) {
      logger.error('股票测评 AI 查询失败:', error.message);
      const msg = error?.message || '服务器内部错误';
      if (msg === '请输入股票名称或代码') {
        return c.json(fail(1001, msg));
      }
      const code = /未配置|已停用|不存在|请在常用|请先/.test(msg) ? 4001 : 5000;
      return c.json(fail(code, msg));
    }
  },

  /** GET /api/v1/investment/stocks/strategy-direction?code=xxx 个股各战法方向明细 */
  async getStrategyDirection(c: Context) {
    try {
      const code = String(c.req.query('code') || '').trim();
      if (!code) return c.json(fail(1001, 'code 不能为空'));
      const userId = getCurrentUserId(c);
      const list = await strategyIndicatorService.getLatestDirectionsByCodes(userId, [code]);
      return c.json(success({ code, list }));
    } catch (error: any) {
      logger.error('查询战法方向失败:', error.message);
      return c.json(fail(5000, error?.message || '查询战法方向失败'));
    }
  },
};
