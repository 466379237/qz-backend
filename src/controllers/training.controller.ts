import { Context } from 'hono';
import { getCurrentUserId } from '../utils/auth.js';
import { success, fail, paginated } from '../utils/response.js';
import { logger } from '../utils/logger.js';
import { trainingService, TrainingBizError } from '../services/training.service.js';
import type {
  CreateTrainingOrderDto,
  CreateTrainingSessionDto,
  ManualTradeDto,
} from '../types/training.js';

const QUOTA_HINT = '行情数据服务今日调用额度已用尽，请稍后重试';

/** 把行情链路的技术错误收敛成人话；非行情错误保持原业务文案 */
function sanitizeTrainingMessage(message: string): string {
  const text = String(message || '');
  if (/QUOTA_DAILY_EXCEEDED/i.test(text)) return QUOTA_HINT;
  if (/工作流\s+\S+\s+执行失败|数据获取失败/.test(text)) return '行情数据暂时不可用，请稍后重试';
  return text;
}

/** 业务异常按 4001 返回；行情取数不可用单独用 4002，其余按 5000 */
function handleError(c: Context, error: any, scene: string) {
  if (error instanceof TrainingBizError) {
    const friendly = sanitizeTrainingMessage(error.message);
    return c.json(fail(friendly !== error.message ? 4002 : 4001, friendly));
  }
  logger.error(`${scene}失败:`, error?.message || error);
  return c.json(fail(5000, `${scene}失败，请稍后重试`));
}

/**
 * 股感训练控制器
 * 所有接口按 user_id + session uuid 隔离，未登录由全局 authMiddleware 拦截
 */
export const trainingController = {
  /** GET /api/v1/training/market?code=600519 */
  async getMarket(c: Context) {
    try {
      const code = c.req.query('code') || '';
      if (!code) return c.json(fail(4001, '证券代码不能为空'));
      const data = await trainingService.prepareMarket(code);
      return c.json(success(data));
    } catch (error: any) {
      return handleError(c, error, '获取训练行情');
    }
  },

  /** POST /api/v1/training/sessions */
  async createSession(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json<CreateTrainingSessionDto>();
      const data = await trainingService.createSession(userId, body);
      return c.json(success(data, '训练已开始'));
    } catch (error: any) {
      return handleError(c, error, '创建训练会话');
    }
  },

  /** GET /api/v1/training/sessions?page=1&pageSize=10 */
  async listSessions(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const page = Number(c.req.query('page')) || 1;
      const pageSize = Number(c.req.query('pageSize')) || 10;
      const result = await trainingService.listSessions(userId, page, pageSize);
      return c.json(paginated(result.list, result.total, result.page, result.pageSize));
    } catch (error: any) {
      return handleError(c, error, '获取训练列表');
    }
  },

  /** GET /api/v1/training/sessions/:uuid */
  async getSession(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const data = await trainingService.getSessionView(userId, c.req.param('uuid'));
      return c.json(success(data));
    } catch (error: any) {
      return handleError(c, error, '获取训练详情');
    }
  },

  /** GET /api/v1/training/sessions/:uuid/minutes?date=YYYY-MM-DD */
  async getMinutes(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const date = c.req.query('date') || '';
      const data = await trainingService.getMinutes(userId, c.req.param('uuid'), date);
      return c.json(success(data));
    } catch (error: any) {
      return handleError(c, error, '获取训练分时');
    }
  },

  /** POST /api/v1/training/sessions/:uuid/advance { days: 1|5 } */
  async advance(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json<{ days?: number }>().catch(() => ({ days: 1 }));
      const data = await trainingService.advance(userId, c.req.param('uuid'), Number(body?.days) || 1);
      return c.json(success(data));
    } catch (error: any) {
      return handleError(c, error, '推进交易日');
    }
  },

  /** POST /api/v1/training/sessions/:uuid/trades { side, qty } */
  async manualTrade(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json<ManualTradeDto>();
      const data = await trainingService.manualTrade(userId, c.req.param('uuid'), body);
      return c.json(success(data));
    } catch (error: any) {
      return handleError(c, error, '手动交易');
    }
  },

  /** POST /api/v1/training/sessions/:uuid/orders */
  async createOrder(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json<CreateTrainingOrderDto>();
      const data = await trainingService.createOrder(userId, c.req.param('uuid'), body);
      return c.json(success(data, '条件单已创建'));
    } catch (error: any) {
      return handleError(c, error, '创建条件单');
    }
  },

  /** DELETE /api/v1/training/sessions/:uuid/orders/:orderId */
  async cancelOrder(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const orderId = Number(c.req.param('orderId'));
      if (!Number.isFinite(orderId)) return c.json(fail(4001, '条件单 ID 非法'));
      const data = await trainingService.cancelOrder(userId, c.req.param('uuid'), orderId);
      return c.json(success(data, '已撤单'));
    } catch (error: any) {
      return handleError(c, error, '撤销条件单');
    }
  },

  /** POST /api/v1/training/sessions/:uuid/orders/:orderId/extend { days } */
  async extendOrder(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const orderId = Number(c.req.param('orderId'));
      if (!Number.isFinite(orderId)) return c.json(fail(4001, '条件单 ID 非法'));
      const body = await c.req.json<{ days?: number }>().catch(() => ({ days: 0 }));
      const data = await trainingService.extendOrder(
        userId,
        c.req.param('uuid'),
        orderId,
        Number(body?.days),
      );
      return c.json(success(data, '已延期'));
    } catch (error: any) {
      return handleError(c, error, '延期条件单');
    }
  },

  /** POST /api/v1/training/sessions/:uuid/orders/:orderId/resume-buy */
  async resumeBuy(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const orderId = Number(c.req.param('orderId'));
      if (!Number.isFinite(orderId)) return c.json(fail(4001, '条件单 ID 非法'));
      const data = await trainingService.resumeBuy(userId, c.req.param('uuid'), orderId);
      return c.json(success(data, '买入已恢复'));
    } catch (error: any) {
      return handleError(c, error, '恢复买入');
    }
  },

  /** DELETE /api/v1/training/sessions/:uuid */
  async abandonSession(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const data = await trainingService.abandonSession(userId, c.req.param('uuid'));
      return c.json(success(data, '已放弃训练'));
    } catch (error: any) {
      return handleError(c, error, '放弃训练');
    }
  },
};
