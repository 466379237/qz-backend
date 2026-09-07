import { Context } from 'hono';
import { getCurrentUserId } from '../utils/auth.js';
import { monthlySectorService } from '../services/monthlySector.service.js';
import { sectorHeatService } from '../services/sectorHeat.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * 本月投资板块控制器
 */
export const monthlySectorController = {
  /** 查询某年月的已选投资板块 */
  async getByMonth(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const year = parseInt(c.req.query('year') || '');
      const month = parseInt(c.req.query('month') || '');
      if (!year || !month) return c.json(fail(1001, 'year / month 参数无效'));

      const result = await monthlySectorService.getByMonth(userId, year, month);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询本月投资板块失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** 保存某年月的投资板块（替换式） */
  async save(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json();
      const result = await monthlySectorService.save(userId, body);
      return c.json(success(result, '保存成功'));
    } catch (error: any) {
      logger.error('保存本月投资板块失败:', error.message);
      const msg = error?.message || '服务器内部错误';
      if (/至少|最多|不合法|不存在/.test(msg)) return c.json(fail(4001, msg));
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** 概念板块热度列表（有效期窗口内积分，可为负） */
  async heat(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const [result, meta] = await Promise.all([
        monthlySectorService.getSectorHeat(userId),
        sectorHeatService.getHeatMeta(),
      ]);
      // data 仍为数组（前端向后兼容），lastScoredAt 平级返回：最近一次打分时间
      return c.json({ ...success(result), lastScoredAt: meta.lastScoredAt });
    } catch (error: any) {
      logger.error('查询板块热度失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};