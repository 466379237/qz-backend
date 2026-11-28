import { Context } from 'hono';
import { hotspotService } from '../services/hotspot.service.js';
import { hotspotFetchService } from '../modules/data-fetch/providers/hotspotFetch.provider.js';
import { marketBreadthService } from '../modules/data-fetch/providers/marketBreadth.provider.js';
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
      const market = marketBreadthService.read();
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

  /**
   * GET /api/v1/investment/market/breadth
   * 大盘广度公共接口：读取已落盘快照（指数/涨跌家数/涨停跌停），无快照 data=null
   */
  async marketBreadth(c: Context) {
    try {
      const market = marketBreadthService.read();
      return c.json(success({ market: market || null }));
    } catch (error: any) {
      logger.error('读取大盘广度快照失败:', error.message);
      return c.json(fail(5000, error?.message || '服务器内部错误'));
    }
  },

  /**
   * POST /api/v1/investment/market/breadth/refresh
   * 大盘广度公共接口：强制实时刷新（多主机/多接口新鲜链 + 完整性校验 + 最多 10 次重试）。
   * 降级原则：不用旧快照充当兜底；refresh 恒落盘最新一次结果（字段可能为 null），读取即最新。
   */
  async marketBreadthRefresh(c: Context) {
    const noSnapshot = (err: string) => c.json(fail(5001, `大盘广度拉取失败且无可用快照：${err}`));
    try {
      await marketBreadthService.refresh();
      const market = marketBreadthService.read();
      if (!market) return noSnapshot('刷新后快照读取为空');
      return c.json(success({ market, stale: false }));
    } catch (error: any) {
      const msg = error?.message || '服务器内部错误';
      logger.warn(`大盘广度刷新失败: ${msg}`);
      // 不返回旧快照冒充当前；只读最新一次落盘结果（refresh 恒写盘，可能字段为 null）
      const latest = marketBreadthService.read();
      if (latest) return c.json(success({ market: latest, stale: false }));
      return noSnapshot(msg);
    }
  },

  /** POST /api/v1/investment/hotspots/weekly-analysis —— 统一周期复盘（period=week|month） */
  async weeklyAnalysis(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json().catch(() => ({}));
      const rawPeriod = body?.period;
      if (rawPeriod != null && rawPeriod !== 'week' && rawPeriod !== 'month') {
        return c.json(fail(1001, 'period 仅支持 week|month'));
      }
      const period = rawPeriod === 'month' ? 'month' : 'week';
      const data = await hotspotService.queryPeriodReview(userId, {
        period,
        question: body?.question,
      });
      // 手动生成结果同步落库（source=MANUAL，同日同周期覆盖），供首页卡片 latest 接口读取
      try {
        await hotspotService.savePeriodReviewRun(userId, data, { source: 'MANUAL', period });
      } catch (e: any) {
        logger.warn(`周期复盘手动结果落库失败: ${e?.message || e}`);
      }
      return c.json(success(data));
    } catch (error: any) {
      logger.error('周期复盘 AI 查询失败:', error.message);
      const msg = error?.message || '服务器内部错误';
      // 业务配置类错误用 4001，便于前端展示
      const code = /未配置|已停用|不存在|请在常用|请先|MX_APIKEY|无可用快照|实时拉取/.test(msg)
        ? 4001
        : 5000;
      return c.json(fail(code, msg));
    }
  },

  /** GET /api/v1/investment/hotspots/weekly-analysis/latest?period=week|month —— 最近一次复盘报告 */
  async weeklyAnalysisLatest(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const periodParam = c.req.query('period');
      if (periodParam && periodParam !== 'week' && periodParam !== 'month') {
        return c.json(fail(1001, 'period 仅支持 week|month'));
      }
      const period = periodParam === 'month' ? 'month' : 'week';
      const run = await hotspotService.getLatestPeriodReviewRun(userId, period);
      return c.json(success({ run }));
    } catch (error: any) {
      logger.error('读取周期复盘最近结果失败:', error.message);
      return c.json(fail(5000, error?.message || '服务器内部错误'));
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
