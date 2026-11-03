import { Context } from 'hono';
import { getCurrentUserId } from '../utils/auth.js';
import { monthlySectorService } from '../services/monthlySector.service.js';
import { sysConfigService } from '../services/sysConfig.service.js';
import { sectorHeatService } from '../modules/data-fetch/providers/sectorHeat.provider.js';
import { dataFetch } from '../modules/data-fetch/index.js';
import { boardMa38ScoreService, isMa38AutoRunTime } from '../modules/data-analysis/providers/business/boardMa38Score.provider.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * 投资板块控制器（用户级单一选择，不按月隔离）
 */
export const monthlySectorController = {
  /** 查询用户已选投资板块 */
  async getSelections(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const result = await monthlySectorService.getSelections(userId);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询投资板块失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** 保存投资板块（替换式） */
  async save(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json();
      const result = await monthlySectorService.save(userId, body);
      return c.json(success(result, '保存成功'));
    } catch (error: any) {
      logger.error('保存投资板块失败:', error.message);
      const msg = error?.message || '服务器内部错误';
      if (/至少|最多|不合法|不存在/.test(msg)) return c.json(fail(4001, msg));
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** 登录后板块38评分预热：开关（sys_configs.ma38_auto_query）开启时后台异步触发，不阻塞响应
   *  时间门禁：仅每日 15:00 后（收盘后）启动自动分析，15:00 前返回 started=false（由前端定时器到点再触发）
   *  读库优先（force=false）：已落库齐全则直接返回，不再重算；单飞由 provider 保证不重复计算 */
  async ma38Warmup(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const cfg = await sysConfigService.getByKey('ma38_auto_query');
      const enabled = !!cfg && cfg.enabled !== false && String(cfg.configValue) !== '0';
      if (!enabled) return c.json(success({ started: false, reason: 'disabled' }));
      // 收盘前不启动自动分析：分析日期键=最近交易日，当日已成功板块不会被重复分析
      if (!isMa38AutoRunTime()) return c.json(success({ started: false, reason: 'before_1500' }));
      // fire-and-forget：慢速预热（妙想批量/限频限制），失败仅告警不影响登录
      void boardMa38ScoreService
        .getAllIndicators(userId, undefined, false)
        .catch((e: any) => logger.warn('板块38评分预热失败:', e?.message || e));
      return c.json(success({ started: true }));
    } catch (error: any) {
      logger.error('板块38评分预热触发失败:', error.message);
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
      // 来源命中分布日志（勿抛）：妙想权威 / 东财兜底 / 无评分
      try {
        const mx = result.filter((r) => r.dataSource === 'mx').length;
        const ez = result.filter((r) => r.dataSource === 'eastmoney').length;
        logger.info(`[ma38] userId=${userId} 返回板块 ${result.length} 条（妙想 ${mx} / 东财 ${ez} / 无 ${result.length - mx - ez}）force=${force} readOnly=${readOnly}`);
      } catch { /* 日志仅辅助 */ }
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

  /** 板块成分股名单（K线弹窗点击「成分 N 只」时按需拉取）
   *  query: boardCode=BK1150&name=新型工业化；妙想 query 优先、选股兜底，进程缓存 */
  async ma38Members(c: Context) {
    try {
      const boardCode = String(c.req.query('boardCode') || '').trim().toUpperCase();
      const name = String(c.req.query('name') || '').trim();
      if (!name && !/^BK\d+$/.test(boardCode)) {
        return c.json(fail(1001, 'boardCode 或 name 不能为空'));
      }
      const result = await dataFetch.boardKline.getMxBoardMembers(name, boardCode);
      if (!result || !result.members.length) {
        return c.json(fail(2001, '成分股获取失败，请稍后重试'));
      }
      return c.json(success({
        boardCode: boardCode || null,
        name,
        total: result.total,
        source: result.source,
        members: result.members,
      }));
    } catch (error: any) {
      logger.error('查询板块成分股失败:', error.message);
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

  /** 某板块的评分落库记录（按交易日倒序，含每日热度分值），供「加分项明细」弹窗列表 */
  async ma38ScoreHistory(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const conceptId = parseInt(c.req.query('conceptId') || '');
      if (!Number.isInteger(conceptId)) return c.json(fail(4001, 'conceptId 无效'));
      const result = await boardMa38ScoreService.getScoreHistory(userId, conceptId);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询板块评分记录失败:', error.stack || error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** 删除某板块某交易日的38评分记录 + 该日热度分值记录（热度为全市场公共数据） */
  async ma38ScoreDelete(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body: any = await c.req.json();
      const conceptId = Number(body?.conceptId);
      const tradeDate = String(body?.tradeDate || '').trim();
      if (!Number.isInteger(conceptId) || conceptId <= 0) return c.json(fail(4001, 'conceptId 无效'));
      if (!/^\d{4}-\d{2}-\d{2}$/.test(tradeDate)) return c.json(fail(4001, 'tradeDate 无效'));
      const result = await boardMa38ScoreService.deleteScoreRecord(userId, conceptId, tradeDate);
      return c.json(success(result, '删除成功'));
    } catch (error: any) {
      logger.error('删除板块评分记录失败:', error.stack || error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};