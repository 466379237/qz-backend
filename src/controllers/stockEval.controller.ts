import { Context } from 'hono';
import { stockEvalService } from '../services/stockEval.service.js';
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
};
