import { Context } from 'hono';
import { hotspotService } from '../services/hotspot.service.js';
import { hotspotFetchService } from '../services/hotspotFetch.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';
import { getCurrentUserId } from '../utils/auth.js';

/**
 * 热点风向控制器
 */
export const hotspotController = {
  /** GET /api/v1/investment/hotspots/snapshot */
  async snapshot(c: Context) {
    try {
      const chart = hotspotFetchService.readChartBundle();
      const recommend = hotspotFetchService.readRecommendBundle();
      const market = hotspotFetchService.readMarketBreadth();
      return c.json(success({
        chart: chart || null,
        recommend: recommend || null,
        market: market || null,
        chartFetchedAt: chart?.fetchedAt || null,
        recommendFetchedAt: recommend?.fetchedAt || null,
      }));
    } catch (error: any) {
      logger.error('读取热点快照失败:', error.message);
      return c.json(fail(5000, error?.message || '服务器内部错误'));
    }
  },

  /** POST /api/v1/investment/hotspots/weekly-analysis */
  async weeklyAnalysis(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json().catch(() => ({}));
      const data = await hotspotService.queryWeeklyAnalysis(userId, {
        question: body?.question,
      });
      return c.json(success(data));
    } catch (error: any) {
      logger.error('周分析 AI 查询失败:', error.message);
      const msg = error?.message || '服务器内部错误';
      // 业务配置类错误用 4001，便于前端展示
      const code = /未配置|已停用|不存在|请在常用|请先|MX_APIKEY|无可用快照|实时拉取/.test(msg)
        ? 4001
        : 5000;
      return c.json(fail(code, msg));
    }
  },

  /** POST /api/v1/investment/hotspots/ai-query */
  async aiQuery(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json().catch(() => ({}));
      const period = body?.period;
      if (period && !['today', 'week', 'month'].includes(period)) {
        return c.json(fail(1001, 'period 仅支持 today / week / month'));
      }
      const data = await hotspotService.query(userId, {
        period,
        question: body?.question,
      });
      return c.json(success(data));
    } catch (error: any) {
      logger.error('热点风向 AI 查询失败:', error.message);
      const msg = error?.message || '服务器内部错误';
      // 业务配置类错误用 4001，便于前端展示
      const code = /未配置|已停用|不存在|请在常用|请先|MX_APIKEY|无可用快照|实时拉取/.test(msg)
        ? 4001
        : 5000;
      return c.json(fail(code, msg));
    }
  },
};
