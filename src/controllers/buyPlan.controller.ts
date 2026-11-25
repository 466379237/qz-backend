/**
 * 买入计划 / 基线控制器
 */
import { Context } from 'hono';
import { getCurrentUserId } from '../utils/auth.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';
import { buyPlanService } from '../services/buyPlan.service.js';
import { buyPlanDetectService } from '../services/buyPlanDetect.service.js';
import { buyPlanBaselineService } from '../services/buyPlanBaseline.service.js';

export const buyPlanController = {
  /** POST /api/v1/buy-plans */
  async create(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json();
      const plan = await buyPlanService.create(userId, body);
      return c.json(success(plan, '买入计划已创建'));
    } catch (error: any) {
      logger.error('创建买入计划失败:', error.message);
      return c.json(fail(1001, error.message || '创建失败'));
    }
  },

  /** GET /api/v1/buy-plans?stockCode=&status= */
  async list(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const query = c.req.query();
      const rows = await buyPlanService.list(userId, {
        stockCode: query.stockCode,
        status: query.status,
      });
      return c.json(success(rows));
    } catch (error: any) {
      logger.error('查询买入计划失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** PATCH /api/v1/buy-plans/:id */
  async update(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = Number(c.req.param('id'));
      const body = await c.req.json();
      const plan = await buyPlanService.update(userId, id, body);
      return c.json(success(plan, '已更新'));
    } catch (error: any) {
      logger.error('更新买入计划失败:', error.message);
      return c.json(fail(1001, error.message || '更新失败'));
    }
  },

  /** POST /api/v1/buy-plans/detect */
  async detect(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json();
      const tradeDate = String(body?.tradeDate ?? '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(tradeDate)) {
        return c.json(fail(1001, '成交日期格式无效，应为 YYYY-MM-DD'));
      }
      const result = await buyPlanDetectService.detect(userId, tradeDate, body?.reviewId ?? null);
      return c.json(success(result, result.skipped ? `检测跳过：${result.reason ?? ''}` : '检测完成'));
    } catch (error: any) {
      logger.error('买入计划检测失败:', error.message);
      return c.json(fail(1001, error.message || '检测失败'));
    }
  },

  /** GET /api/v1/buy-plans/baseline?stockCode= */
  async getBaseline(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const stockCode = String(c.req.query('stockCode') ?? '').trim();
      if (!/^\d{6}$/.test(stockCode)) return c.json(fail(1001, '股票代码需为 6 位数字'));
      const baseline = await buyPlanBaselineService.getBaseline(userId, stockCode);
      return c.json(success(baseline));
    } catch (error: any) {
      logger.error('查询基数失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** POST /api/v1/buy-plans/baseline/reset */
  async resetBaseline(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json();
      const baseline = await buyPlanBaselineService.resetBaseline(userId, body ?? {});
      return c.json(success(baseline, '已设为新基数'));
    } catch (error: any) {
      logger.error('设置基数失败:', error.message);
      return c.json(fail(1001, error.message || '设置失败'));
    }
  },

  /** GET /api/v1/buy-plans/share-quantity?stockCode= */
  async getShareQuantity(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const stockCode = String(c.req.query('stockCode') ?? '').trim();
      if (!/^\d{6}$/.test(stockCode)) return c.json(fail(1001, '股票代码需为 6 位数字'));
      const data = await buyPlanBaselineService.listStockShareQuantity(userId, stockCode);
      return c.json(success(data));
    } catch (error: any) {
      logger.error('查询持股数量口径失败:', error.message);
      return c.json(fail(error?.code === 1001 ? 1001 : 5000, error.message || '服务器内部错误'));
    }
  },

  /** POST /api/v1/buy-plans/baseline/convert */
  async convertDoTToBaseline(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json();
      const data = await buyPlanBaselineService.convertDoTToBaseline(userId, body ?? {});
      return c.json(success(data, '已转为基数'));
    } catch (error: any) {
      const code = error?.code === 1001 || error?.code === 1005 || error?.code === 2001
        ? error.code
        : 2001;
      logger.error('做T转基数失败:', error.message);
      return c.json(fail(code, error.message || '转换失败'));
    }
  },
};
