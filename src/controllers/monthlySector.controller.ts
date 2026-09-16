import { Context } from 'hono';
import { getCurrentUserId } from '../utils/auth.js';
import { monthlySectorService } from '../services/monthlySector.service.js';
import { sectorHeatService } from '../modules/data-fetch/providers/sectorHeat.provider.js';
import { boardMa38ScoreService } from '../modules/data-analysis/providers/business/boardMa38Score.provider.js';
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

  /** 全部概念板块38指标（个人复盘先板块后个股的板块评分总览）
   *  stockCodes：当前持仓代码（可空）；force=1|true 时强制重算（绕过读库优先），供前端「手动查询」按钮
   *  date：复盘日期（YYYY-MM-DD，可空）。提供时按该日期精确读库/计算/落库（K线截断到该日）
   *  readOnly=1|true：仅读已落库最近一次评分（首页板块评分卡片用），不触发任何计算/外部请求，无数据返回 [] */
  async ma38Indicators(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      // 当前持仓股代码（逗号分隔，可空）：后端据此判定 owned（板块是否被持仓股所属），供前端拆「当前持仓板块」
      const rawCodes = String(c.req.query('stockCodes') || '').trim();
      const stockCodes = rawCodes ? rawCodes.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
      const rawForce = String(c.req.query('force') || '').trim().toLowerCase();
      const force = rawForce === '1' || rawForce === 'true';
      // 只读标志（首页）：仅读已落库，跳过全量重算，避免首页加载触发资源风暴
      const rawReadOnly = String(c.req.query('readOnly') || '').trim().toLowerCase();
      const readOnly = rawReadOnly === '1' || rawReadOnly === 'true';
      // 复盘日期（可空）：非法格式直接报错，避免把脏日期透传给服务层
      const rawDate = String(c.req.query('date') || '').trim();
      if (rawDate && !/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) return c.json(fail(4001, 'date 无效'));
      const targetDate = rawDate || undefined;
      const result = await boardMa38ScoreService.getAllIndicators(userId, stockCodes, force, targetDate, readOnly);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询板块38指标失败:', error.stack || error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** 单/多板块手动重算（前端对「无法获取数据」板块点重试时调用）
   *  body: { conceptIds: number[], date?: string }；按该日期精确重算并落库 */
  async ma38Retry(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body: any = await c.req.json();
      const conceptIds = Array.isArray(body?.conceptIds)
        ? body.conceptIds.map(Number).filter((n: number) => Number.isInteger(n) && n > 0)
        : [];
      if (!conceptIds.length) return c.json(fail(4001, 'conceptIds 不能为空'));
      const rawDate = String(body?.date || '').trim();
      if (rawDate && !/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) return c.json(fail(4001, 'date 无效'));
      const targetDate = rawDate || undefined;
      const result = await boardMa38ScoreService.retryScores(userId, conceptIds, targetDate);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('板块38重试失败:', error.stack || error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** 查询某板块已落库的K线序列（点击板块名弹窗渲染K线+MA3/MA8）
   *  date：复盘日期（YYYY-MM-DD，可空）。提供时取 ≤ 该日期的最新一条（跳过K线为空的记录） */
  async ma38Kline(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const conceptId = parseInt(c.req.query('conceptId') || '');
      if (!Number.isInteger(conceptId)) return c.json(fail(4001, 'conceptId 无效'));
      const rawDate = String(c.req.query('date') || '').trim();
      if (rawDate && !/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) return c.json(fail(4001, 'date 无效'));
      const targetDate = rawDate || undefined;
      const result = await boardMa38ScoreService.getStoredKline(userId, conceptId, targetDate);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询板块38K线失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** 保存全部概念板块38评分（个人复盘完成后落库，幂等） */
  async ma38Scores(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body: any = await c.req.json();
      const tradeDate = String(body?.tradeDate || '').slice(0, 10);
      const items = Array.isArray(body?.items) ? body.items : [];
      if (!/^\d{4}-\d{2}-\d{2}$/.test(tradeDate)) return c.json(fail(4001, 'tradeDate 无效'));
      if (!items.length) return c.json(fail(4001, 'items 不能为空'));
      const written = await boardMa38ScoreService.saveScores(userId, tradeDate, items);
      return c.json(success({ written, tradeDate }));
    } catch (error: any) {
      logger.error('保存板块38评分失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};