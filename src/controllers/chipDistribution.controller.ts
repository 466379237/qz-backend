import { Context } from 'hono';
import { chipDistributionService } from '../services/chipDistribution.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * 筹码分布控制器 — 提供筹码峰图数据与阶段判断
 */
export const chipDistributionController = {
  /**
   * GET /api/v1/holdings/chip-distribution/:stockCode
   * 获取单只股票的筹码分布（估算）与阶段判断；数据缺失时 data 返回 null（前端空态降级）
   */
  async getChipOverview(c: Context) {
    try {
      const stockCode = c.req.param('stockCode');
      if (!stockCode || !/^\d{6}$/.test(stockCode)) {
        return c.json(fail(4001, '股票代码格式无效'));
      }
      const days = Number(c.req.query('days')) || undefined;
      const overview = await chipDistributionService.getChipOverview(stockCode, { days });
      return c.json(success(overview));
    } catch (error: any) {
      logger.error('获取筹码分布失败:', error.message);
      return c.json(fail(5000, error.message || '获取筹码分布失败'));
    }
  },

  /**
   * GET /api/v1/holdings/chip-distribution/history/:stockCode?limit=N
   * 获取某股票的历史筹码快照列表（按 snapshot_date 倒序，含股东户数与完整分布）
   */
  async getChipHistory(c: Context) {
    try {
      const stockCode = c.req.param('stockCode');
      if (!stockCode || !/^\d{6}$/.test(stockCode)) {
        return c.json(fail(4001, '股票代码格式无效'));
      }
      const limit = Number(c.req.query('limit')) || 20;
      const list = await chipDistributionService.getChipHistory(stockCode, limit);
      return c.json(success({ code: stockCode, list }));
    } catch (error: any) {
      logger.error('获取筹码历史快照失败:', error.message);
      return c.json(fail(5000, error.message || '获取筹码历史快照失败'));
    }
  },
};
