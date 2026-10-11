import { eq, and, isNull, isNotNull, lte, gt, max, desc, count, inArray, sql } from 'drizzle-orm';
import { generateUuid } from '../../../../utils/uuid.js';
import { getDb } from '../../../../config/database.js';
import { conceptBoards, conceptBoardStocks, sectorMa38Score, stockPool } from '../../../../db/schema.js';
import { calcMa3Ma8 } from '../../../../utils/techIndicators.js';
import { isTradingDay, prevTradingDay } from '../../../../utils/tradingDays.js';
import { stockSectorService } from '../../../data-fetch/providers/stockSector.provider.js';
import { logger } from '../../../../utils/logger.js';
// 板块K线（妙想每日收盘价）/成分股的对外拉取已下沉到 data-fetch 门面（评分计算 computeIndicators 仍留在本服务）
import { boardKlineProvider, type MxBoardClose } from '../../../data-fetch/providers/boardKline.provider.js';
// 板块热度（按日分值）用于「加分项明细」弹窗列表与按日删除
import { sectorHeatService } from '../../../data-fetch/providers/sectorHeat.provider.js';

/**
 * 板块38战法评分服务
 * 数据源优先级：妙想「板块近N日每日收盘价」（按板块名称匹配，真实收盘）→ 东财板块指数日K（真实OHLC，兜底）；
 * 两源均未命中的板块落 no_data 占位（前端归入「可手动重试」区）。
 * 全量/重试重算改走「后台增量累积」：全局单飞、2板块/批、批间 10s、逐板落库、断点续跑；
 * 同步接口只读库快速返回，不阻塞前端正常请求（force 亦仅触发后台重算并返回当前快照）。
 *
 * 【自动分析时机】自动路径（登录预热 / 板块页自动查询）**仅每日 15:00 后（收盘后）启动**，
 * 日期键取「最近交易日」；同一（日历日 + 数据日期）的非 force 自动重算最多跑一轮——一轮完成后
 * 即使仍有 no_data 板块也不再自动重跑（消除轮询/反复进页/重启引发的重复分析风暴），
 * 重新分析只能走手动（手动查询 force / 重试失败板块 / 带日期复盘）；
 * 15:00 前自动路径只读已落库快照，不触发任何分析。收盘后首轮自动分析会清空板块K线进程缓存以取当日最新收盘。
 *
 * 【全局基础数据】板块列表（concept_boards）与38评分（sector_ma38_score）为所有用户共享的公共数据，
 * 统一落 SYSTEM_USER_ID=0 的全局库：任何用户触发计算/重试/落库写同一份，读同一份；
 * 各方法保留 userId 参数以兼容既有调用链，但入口一律归一化为 SYSTEM_USER_ID（真实调用者不再影响数据隔离）。
 * 用户级数据仅保留「已选投资板块」（monthly_sector_selections）。
 */
/** 全局基础数据所属用户ID（concept_boards / sector_ma38_score 全部挂 0，所有用户通用） */
export const SYSTEM_USER_ID = 0;
/** 首批并发拉取板块K线的并发数（兼顾提速与妙想接口限频，避免过高被拦截） */
const CONCURRENCY = 5;
/** 后台增量重算：一次只评 N 个板块 */
const RECALC_BATCH_SIZE = 2;
/** 后台增量重算：每批间隔时长（毫秒），严格限频避免大批量触发外部接口限流（收盘后自动分析提速：30s → 10s） */
const RECALC_BATCH_INTERVAL_MS = 10_000;
/** 板块38自动分析起始小时（本地时间）：15 点（收盘）前不启动任何自动分析，仅手动/复盘路径可用 */
export const MA38_AUTO_START_HOUR = 15;
/** 38评分有效期（天）：最新评分早于该窗口即视为过期（读库返回 null 触发重算，热度回填同步按此过滤） */
const MA38_VALID_DAYS = 9;

/** 是否已到每日自动分析时间（本地 15:00 及以后） */
export function isMa38AutoRunTime(now: Date = new Date()): boolean {
  return now.getHours() >= MA38_AUTO_START_HOUR;
}

/** 本地日期串（YYYY-MM-DD），供自动重算日期键与「当日一轮完成」标记使用 */
function localDateStr(now: Date = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

/** 自动分析的目标日期键：交易日=当天；非交易日=最近一个交易日（周末/节假日不产生新的分析轮次） */
export function resolveMa38AutoTargetDate(now: Date = new Date()): string {
  const today = localDateStr(now);
  return isTradingDay(today) ? today : prevTradingDay(today);
}

/**
 * 补充挂库时排除的板块类型关键词（命运：风格/指数/地域/交易类，非行业题材）
 * 命中任一即跳过该板块，避免把 AH股/HS300/深股通/融资融券/新疆板块 等噪音板落库
 * 边界可后续按实际新增板块名增删本清单
 */
const EXCLUDED_SECTOR_KEYWORDS = [
  'HS', '沪深300', '中证', '上证', '深证', '深成', '创业板', '科创板做市',
  'AH股', '标普', '标准普尔', 'MSCI', '融资融券', '深股通', '沪股通', '转融',
  '两融', '北向', '南向', 'ETF', '重仓', 'QFII', '机构', '指数', '成分',
  '风格', '先进制造', '新疆', '西藏', '青海', '宁夏', '甘肃', '内蒙古', '雄安',
  '京津冀', '长三角', '粤港澳', '海南自贸', '西部大开发',
];

/** 38战法各评分项权重（前后端以本常量保持一致） */
export const MA38_SCORE_WEIGHTS = {
  goldenCross: 2, // 金叉 +2 / 死叉 -2
  trend: 2, // 多头 +2 / 空头 -2
  trendScope: 1, // 趋势扩大 +1 / 缩小 -1
  newHighLow: 1, // 创新高 +1 / 新低 -1
  highLow: 1, // 突破高点 +1 / 破位低点 -1
} as const;

/** K线单根（与 stockKline.service 返回对齐） */
type KlineBar = { date: string; open: number; close: number; high: number; low: number; volume: number; amount: number };

/** 板块38评分落库单条（saveScores 入参）；dataSource 可选：不传时保留库表既有来源 */
export type SaveScoreItem = {
  conceptId: number;
  conceptName: string;
  conceptCode?: string | null;
  totalScore: number;
  goldenCross?: number | null;
  trend?: number | null;
  trendScope?: number | null;
  newHighLow?: number | null;
  highLow?: number | null;
  closePrice?: number | null;
  ma3?: number | null;
  ma8?: number | null;
  diffPct?: number | null;
  klineJson?: string | null;
  dataSource?: 'mx' | 'eastmoney' | 'no_data' | null;
};

/** 板块38评分落库记录（含该交易日热度分值），供「加分项明细」弹窗列表 */
export type SectorScoreHistoryItem = {
  /** 交易日 YYYY-MM-DD */
  tradeDate: string;
  /** 38总分 */
  totalScore: number | null;
  goldenCross: number | null;
  trend: number | null;
  trendScope: number | null;
  newHighLow: number | null;
  highLow: number | null;
  closePrice: number | null;
  ma3: number | null;
  ma8: number | null;
  diffPct: number | null;
  dataStatus: string;
  dataSource: string | null;
  /** 该交易日板块热度分（归一化：单日涨跌幅每5%记1分、±7封顶），无记录为 null */
  heat: number | null;
};

/** 板块38指标 + 各评分项 + 总分 */
export type Ma38Indicators = {
  /** 最新收盘价 */
  close: number | null;
  /** 当日 MA3 */
  ma3: number | null;
  /** 当日 MA8 */
  ma8: number | null;
  /** (ma3-ma8)/ma8*100 */
  diffPct: number | null;
  /** 前一交易日 MA3 / MA8 / diffPct */
  prevMa3: number | null;
  prevMa8: number | null;
  prevDiffPct: number | null;
  /** 近20日收盘高/低点（含当日） */
  high20: number | null;
  low20: number | null;
  /** 上一交易日的近20日高/低点（不含当日），用于突破/破位判定 */
  prevHigh20: number | null;
  prevLow20: number | null;
  /** 指标对应交易日 */
  tradeDate: string | null;
  /** 是否数据完整（MA3/MA8 有效）可判分 */
  ok: boolean;
  /** 各评分项与总分；数据不足时为 null */
  scores: {
    goldenCross: number;
    trend: number;
    trendScope: number;
    newHighLow: number;
    highLow: number;
    total: number;
  } | null;
};

/** 板块38指标返回单条（getAllIndicators / getStoredIndicators / computingPromise 共用形状） */
type Ma38SectorResult = {
  conceptId: number;
  name: string;
  boardCode: string | null;
  stockCount: number;
  indicators: Ma38Indicators | null;
  owned: boolean;
  /** 数据状态：'ok'=评分成功；'no_data'=取不到K线(或K线不足)无法评分，前端归入「可手动重试」区 */
  dataStatus: 'ok' | 'no_data';
  /** 板块K线数据来源：'mx' 妙想 / 'eastmoney' 东财板块日K / 无评分时 null */
  dataSource: 'mx' | 'eastmoney' | null;
};

/** 当日内存缓存（避免一次复盘内反复拉K线） */
let indicatorCache: { key: string; data: Array<{
  conceptId: number;
  name: string;
  boardCode: string | null;
  stockCount: number;
  indicators: Ma38Indicators | null;
}> } | null = null;

/** 全量重算单飞标记（核心加固）：
 * key = `u${userId}|${targetDate||''}`，用于「创建复盘后台批次」与「页面 load 读库未命中兜底」之间去重，
 * 避免同一 userId+复盘日期出现多份满负荷全量并发拉K线（进程崩溃/反复刷新的资源风暴来源）。
 */
let computingKey: string | null = null;
let computingPromise: Promise<Ma38SectorResult[]> | null = null;

/** 后台增量重算：全局单飞互斥（任一在途即合并后续触发）。因外部数据源全局共享，
 *  此互斥比原 per-user computingKey 更严格，杜绝多用户/多次触发同时涌入数据源导致限流/资源风暴 */
let bgRunning = false;

/** 当日是否已为「收盘后自动分析」清空过板块K线缓存（每天最多一次，避免重复触发反复全量拉取） */
let klineCacheRefreshedDay = '';

/** 自动重算「当日一轮已完成」标记：键 = `日历日|数据日期`。
 *  作用：同一数据日期每个日历日最多自动重跑一轮，一轮完成后（含 no_data 占位）即停，
 *  消除轮询/反复进页/进程重启引发的重复分析风暴；剩余失败板块只能手动补齐。
 *  进程级、跨日自动失效（重启丢失可接受：最多多跑一轮）。 */
const autoPassDoneKeys = new Set<string>();
function autoPassKey(dataDate?: string): string {
  return `${localDateStr()}|${String(dataDate ?? '')}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** 板块名去后缀（板块/概念），与妙想返回的键名对齐 */
function cleanSectorName(name: unknown): string {
  return String(name ?? '')
    .replace(/\(板块\)/g, '')
    .replace(/\(概念\)/g, '')
    .replace(/板块$/g, '')
    .replace(/概念$/g, '')
    .trim();
}

export class BoardMa38ScoreService {
  /** 东财板块真实成分股数（clist fs=b:BKxxxx pz=1 取 total）→ 委托 data-fetch boardKline */
  async fetchBoardMemberCount(boardCode: string): Promise<number | null> {
    return boardKlineProvider.getMemberCount(boardCode);
  }

  /**
   * 补齐板块全市场真实成分数（concept_boards.stock_count），并返回 id -> 真实成分数的映射。
   * 仅处理带 board_code 且 stock_count 缺失(空/0)的板块，分批并发拉取并回填落库；
   * 无码或拉取失败的板块不计入映射，由调用方回退到私有成分数。best-effort：失败仅告警。
   */
  private async backfillStockCounts(
    boards: Array<{ id: number; boardCode: string | null; stockCount: number | null }>,
  ): Promise<Map<number, number>> {
    const db = getDb();
    const out = new Map<number, number>();
    for (const b of boards) {
      const n = Number(b.stockCount);
      if (Number.isFinite(n) && n > 0) out.set(Number(b.id), n);
    }
    const missing = boards.filter((b) => b.boardCode && !(Number(b.stockCount) > 0));
    if (missing.length) {
      for (const batch of chunks(missing, CONCURRENCY)) {
        await Promise.all(
          batch.map(async (b) => {
            const total = await this.fetchBoardMemberCount(b.boardCode!);
            if (total == null) return;
            out.set(Number(b.id), total);
            try {
              await db
                .update(conceptBoards)
                .set({ stockCount: total, updatedAt: new Date() })
                .where(eq(conceptBoards.id, b.id));
            } catch (error: any) {
              logger.warn(`[ma38] 回填板块 ${b.id} 成分数失败: ${error?.message || error}`);
            }
          }),
        );
      }
    }
    return out;
  }

  /** 妙想板块每日收盘价序列 → K 线条（真实收盘，open/high/low=close）→ 委托 data-fetch boardKline */
  private closesToKlines(series: MxBoardClose): KlineBar[] {
    const bars = boardKlineProvider.closesToKlines(series);
    return bars as KlineBar[];
  }

  /** 计算板块38指标 + 各评分项 */
  computeIndicators(klines: KlineBar[]): Ma38Indicators {
    const empty: Ma38Indicators = {
      close: null, ma3: null, ma8: null, diffPct: null,
      prevMa3: null, prevMa8: null, prevDiffPct: null,
      high20: null, low20: null, prevHigh20: null, prevLow20: null,
      tradeDate: null, ok: false, scores: null,
    };
    const list = Array.isArray(klines) ? klines : [];
    if (list.length < 8) return empty;

    const closes = list.map((k) => Number(k.close));
    const last = closes.length - 1;
    const { ma3, ma8 } = calcMa3Ma8(list);
    const curMa3 = Number(ma3[last]);
    const curMa8 = Number(ma8[last]);
    const prevMa3 = last - 1 >= 0 ? Number(ma3[last - 1]) : Number.NaN;
    const prevMa8 = last - 1 >= 0 ? Number(ma8[last - 1]) : Number.NaN;

    const isNum = (v: number) => Number.isFinite(v);
    const ok = isNum(curMa3) && isNum(curMa8);

    const diff = (a: number, b: number) => (isNum(a) && isNum(b) && b > 0 ? ((a - b) / b) * 100 : Number.NaN);
    const curDiff = diff(curMa3, curMa8);
    const prevDiff = last - 1 >= 0 ? diff(prevMa3, prevMa8) : Number.NaN;

    // 近20日高/低（含当日）与上一交易日20日窗口（不含当日）
    const win = closes.slice(-20);
    const prevWin = last > 0 ? closes.slice(-21, -1) : [];
    const high20 = win.length ? Math.max(...win) : Number.NaN;
    const low20 = win.length ? Math.min(...win) : Number.NaN;
    const prevHigh20 = prevWin.length ? Math.max(...prevWin) : Number.NaN;
    const prevLow20 = prevWin.length ? Math.min(...prevWin) : Number.NaN;
    const curClose = Number(closes[last]);

    let scores = null;
    if (ok) {
      const w = MA38_SCORE_WEIGHTS;
      // 金叉/死叉
      let goldenCross = 0;
      if (isNum(prevMa3) && isNum(prevMa8)) {
        if (prevMa3 <= prevMa8 && curMa3 > curMa8) goldenCross = w.goldenCross;
        else if (prevMa3 >= prevMa8 && curMa3 < curMa8) goldenCross = -w.goldenCross;
      }
      // 趋势
      const trend = curMa3 > curMa8 ? w.trend : curMa3 < curMa8 ? -w.trend : 0;
      // 趋势扩大/缩小
      let trendScope = 0;
      if (isNum(curDiff) && isNum(prevDiff) && prevDiff !== 0) {
        if (Math.abs(curDiff) > Math.abs(prevDiff)) trendScope = w.trendScope;
        else if (Math.abs(curDiff) < Math.abs(prevDiff)) trendScope = -w.trendScope;
      }
      // 创新高/新低
      let newHighLow = 0;
      if (isNum(high20) && curClose >= high20) newHighLow = w.newHighLow;
      else if (isNum(low20) && curClose <= low20) newHighLow = -w.newHighLow;
      // 突破高点/破位低点（相对上一交易日20日窗口）
      let highLow = 0;
      if (isNum(prevHigh20) && curClose > prevHigh20) highLow = w.highLow;
      else if (isNum(prevLow20) && curClose < prevLow20) highLow = -w.highLow;

      scores = { goldenCross, trend, trendScope, newHighLow, highLow, total: goldenCross + trend + trendScope + newHighLow + highLow };
    }

    return {
      close: curClose,
      ma3: isNum(curMa3) ? curMa3 : null,
      ma8: isNum(curMa8) ? curMa8 : null,
      diffPct: isNum(curDiff) ? curDiff : null,
      prevMa3: isNum(prevMa3) ? prevMa3 : null,
      prevMa8: isNum(prevMa8) ? prevMa8 : null,
      prevDiffPct: isNum(prevDiff) ? prevDiff : null,
      high20: isNum(high20) ? high20 : null,
      low20: isNum(low20) ? low20 : null,
      prevHigh20: isNum(prevHigh20) ? prevHigh20 : null,
      prevLow20: isNum(prevLow20) ? prevLow20 : null,
      tradeDate: list[last].date || null,
      ok,
      scores,
    };
  }

  /**
   * 读取该用户最近一次已落库的全部板块38评分（读库优先路径）
   * 从 sector_ma38_score 取该用户 MAX(trade_date) 的记录，重建与计算路径一致的返回结构；
   * 无任何记录时返回 null。owned 统一为 false（已合并全量展示，不再区分持仓/其他）。
   */
  private async getStoredIndicators(
    userId: number,
    realCount: Map<number, number> = new Map(),
    targetDate?: string,
  ): Promise<
    Array<{
      conceptId: number;
      name: string;
      boardCode: string | null;
      stockCount: number;
      indicators: Ma38Indicators | null;
      owned: boolean;
      dataStatus: 'ok' | 'no_data';
      dataSource: 'mx' | 'eastmoney' | null;
    }> | null
  > {
    const db = getDb();
    let maxDate: string | null | undefined;
    if (targetDate) {
      // 复盘日期口径：精确读该日快照
      maxDate = targetDate;
    } else {
      const [maxRow] = await db
        .select({ maxDate: max(sectorMa38Score.tradeDate) })
        .from(sectorMa38Score)
        .where(eq(sectorMa38Score.userId, userId));
      maxDate = maxRow?.maxDate;
    }
    if (!maxDate) return null;
    // 9天有效期：非复盘日期口径时，最新评分超过9天视为过期（返回null触发重算）
    if (!targetDate) {
      const cutoff = new Date();
      cutoff.setDate(cutoff.getDate() - MA38_VALID_DAYS);
      const cutoffStr = cutoff.toISOString().slice(0, 10);
      if (maxDate < cutoffStr) return null;
    }
    const rows = await db
      .select()
      .from(sectorMa38Score)
      .where(and(eq(sectorMa38Score.userId, userId), eq(sectorMa38Score.tradeDate, maxDate)));
    if (!rows.length) return null;

    // 成分股数量（concept_board_stocks 按 conceptId 聚合）
    const conceptIds = rows.map((r) => Number(r.conceptId));
    const countRows = conceptIds.length
      ? await db
          .select({ conceptId: conceptBoardStocks.conceptId, n: count() })
          .from(conceptBoardStocks)
          .where(
            and(eq(conceptBoardStocks.userId, userId), inArray(conceptBoardStocks.conceptId, conceptIds)),
          )
          .groupBy(conceptBoardStocks.conceptId)
      : [];
    const countMap = new Map<number, number>();
    for (const r of countRows) countMap.set(Number(r.conceptId), Number(r.n));

    // decimal 列转 number；null/非法置 null
    const num = (v: unknown): number | null => {
      if (v == null) return null;
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };

    return rows.map((r) => {
      const close = num(r.closePrice);
      const ma3 = num(r.ma3);
      const ma8 = num(r.ma8);
      const totalScore = num(r.totalScore);
      const s = (v: unknown): number => num(v) ?? 0;
      // no_data 占位行：总分0不可作为有效评分，读库时一律返回 indicators=null，前端归「可手动重试」
      const dataStatus = String(r.dataStatus ?? 'ok') === 'no_data' ? 'no_data' : 'ok';
      const dataSource = dataStatus === 'ok' ? (String(r.dataSource ?? '') === 'eastmoney' ? 'eastmoney' : 'mx') : null;
      return {
        conceptId: Number(r.conceptId),
        name: String(r.conceptName ?? ''),
        boardCode: r.conceptCode ? String(r.conceptCode).toUpperCase() : null,
        stockCount: realCount.get(Number(r.conceptId)) ?? countMap.get(Number(r.conceptId)) ?? 0,
        indicators:
          dataStatus === 'no_data'
            ? null
            : {
                close,
                ma3,
                ma8,
                diffPct: num(r.diffPct),
                prevMa3: null,
                prevMa8: null,
                prevDiffPct: null,
                high20: null,
                low20: null,
                prevHigh20: null,
                prevLow20: null,
                tradeDate: r.tradeDate ?? null,
                ok: totalScore != null,
                scores: {
                  goldenCross: s(r.goldenCross),
                  trend: s(r.trend),
                  trendScope: s(r.trendScope),
                  newHighLow: s(r.newHighLow),
                  highLow: s(r.highLow),
                  total: totalScore ?? 0,
                },
              },
        owned: false,
        dataStatus,
        dataSource,
      };
    });
  }

  /** 全部概念板块38指标（读库优先 → 全量并发计算）
   *  stockCodes：当前持仓股代码列表；带值先 backfill 补充持仓真实板块
   *  force：为 true 时强制重算（跳过读库优先，从数据源重新并发拉取并落库），供前端「手动查询」按钮使用
   *  targetDate：复盘日期（YYYY-MM-DD）。提供时按该日期精确读库/计算/落库：
   *    K线截断到 ≤ 该日期，落库 trade_date = 该日期，保证非交易日复盘也能按日期精确命中
   *  自动路径（targetDate 与 force 均为空，含登录预热与板块页自动查询）：**仅每日 15:00 后（收盘后）才参与分析**，
   *    且日期键固定取「最近交易日」——同一（日历日 + 数据日期）最多自动跑一轮：一轮完成后
   *    即使仍有 no_data 板块也不再自动重跑，重新分析只能走手动（force / retry / 带日期复盘）。
   *    15:00 前仅返回已落库快照，不触发任何分析。
   * 读库优先：非 force 且该（复盘/自动）日期已落库评分覆盖全部板块（stored >= concepts 数）即直接返回，不再重算；
   * 未齐全则触发后台增量拉K线计算并落库，返回全量（含无评分，前端排后展示）。 */
  async getAllIndicators(
    userId: number,
    stockCodes?: string[],
    force = false,
    targetDate?: string,
    readOnly = false,
  ): Promise<Array<Ma38SectorResult>> {
    // 全局基础数据：无论哪个用户触发，读写统一走 SYSTEM_USER_ID 全局库（所有用户通用一份）
    userId = SYSTEM_USER_ID;
    const db = getDb();
    // 只读路径（首页板块评分卡片用）：跳过 backfill 与全量计算，仅返回已落库最近一次评分，
    // 无数据返回 []。绝不触发东财/腾讯/妙想外部请求与并发重算，避免首页加载引发资源风暴崩溃。
    if (readOnly) {
      return (await this.getStoredIndicators(userId, new Map(), targetDate)) ?? [];
    }
    // 自动路径（无复盘日期、非强制重算）：仅在 15:00 后（收盘后）参与自动分析；
    // 日期键取「最近交易日」，使「昨日已齐全」不再跳过当日分析
    const isAutoPath = !targetDate && !force;
    const autoRunDate = isAutoPath && isMa38AutoRunTime() ? resolveMa38AutoTargetDate() : undefined;
    const keyDate = targetDate ?? autoRunDate;
    // 带当前持仓代码：先补充持仓股真实板块，保证板块齐全
    if (stockCodes?.length) {
      await this.backfillHeldSectors(userId, stockCodes);
    }
    const concepts = await db
      .select({
        id: conceptBoards.id,
        name: conceptBoards.name,
        boardCode: conceptBoards.boardCode,
        stockCount: conceptBoards.stockCount,
      })
      .from(conceptBoards)
      .where(and(eq(conceptBoards.userId, userId), isNull(conceptBoards.deletedAt)));

    // 补齐板块全市场真实成分数（含存量缺失），并得到 id -> 真实成分数映射；best-effort
    const realCount = await this.backfillStockCounts(concepts);

    // 读库优先（未强制重算）：该（复盘/自动）日期已落库评分且覆盖全部板块 → 直接返回，不重算
    // 「覆盖」只统计 dataStatus='ok' 的板块数：no_data 占位行不算数，
    // 否则占位行也能凑满条数（如 361 个 no_data + 1 个 ok），后台增量重算永远不触发、no_data 永远补不全
    if (concepts.length && !force) {
      const stored = await this.getStoredIndicators(userId, realCount, keyDate);
      const okCount = stored ? stored.filter((s) => s.dataStatus === 'ok').length : 0;
      if (stored && okCount >= concepts.length) return stored;
    }

    // 自动路径未到收盘时间（15:00 前）：只读已落库快照，不启动任何自动分析
    // （「手动查询」force=true 与复盘日期 targetDate 两条显式路径不受此限制）
    if (isAutoPath && !autoRunDate) {
      return this.mergeStoredWithConcepts(concepts, realCount, userId, targetDate);
    }

    // 未齐全或强制重算：触发后台增量重算（fire-and-forget，不阻塞本请求），
    // 并返回当前快照（合并已落库评分 + 未评分板块骨架），保证前端读库快速返回、不影响正常页面请求。
    // 护栏：同一（日历日 + 数据日期）的非 force 自动重算最多跑一轮——一轮完成后不再因剩余
    // no_data 板块被反复重触发（手动 force / retry 不受限），消除重复分析风暴；
    // refreshKline：收盘后首轮自动分析前清空板块K线缓存，确保逐板取到当日最新收盘序列。
    if (!readOnly) {
      const passKey = autoPassKey(keyDate);
      if (!force && autoPassDoneKeys.has(passKey)) {
        logger.info(`[ma38] 数据日期 ${keyDate} 今日已完成一轮后台分析，跳过重复触发（剩余未评分板块请手动重试）`);
      } else {
        void this
          .scheduleFullRecompute(userId, { targetDate: keyDate, force, refreshKline: !!autoRunDate })
          .catch((e: any) => logger.warn(`[ma38] 后台增量重算触发失败: ${e?.message || e}`));
      }
    }
    return this.mergeStoredWithConcepts(concepts, realCount, userId, targetDate);
  }

  /** 将已落库评分(stored) 与全部概念板块(concepts) 合并为统一返回列表：
   *  有评分的用 stored，缺失的板块以骨架展示（indicators=null、dataStatus='no_data'），
   *  保证前端能看到全部板块（含未评分、排末尾）。 */
  private async mergeStoredWithConcepts(
    concepts: Array<{ id: any; name: string; boardCode: string | null; stockCount: unknown }>,
    realCount: Map<number, number>,
    userId: number,
    targetDate?: string,
  ): Promise<Array<Ma38SectorResult>> {
    const stored = (await this.getStoredIndicators(userId, realCount, targetDate)) ?? [];
    const byId = new Map<number, Ma38SectorResult>();
    for (const s of stored) byId.set(s.conceptId, s);
    return concepts.map((c) => {
      const id = Number(c.id);
      // 成员数优先取实时接口结果，缺失时回退库表 stock_count
      const n = realCount.get(id) ?? (Number(c.stockCount) || 0);
      const s = byId.get(id);
      return {
        conceptId: id,
        name: c.name,
        boardCode: c.boardCode ?? null,
        stockCount: Number.isFinite(Number(n)) ? Number(n) : 0,
        indicators: s?.indicators ?? null,
        owned: false,
        dataStatus: s?.dataStatus ?? 'no_data',
        dataSource: s?.dataStatus === 'ok' ? (s.dataSource ?? null) : null,
      };
    });
  }

  /** 逐板块解析K线（数据源优先级：妙想每日收盘价 → 东财板块指数日K），按 targetDate 截断后计算指标。
   *  @returns source：实际命中的来源；两源皆未命中 source=null（no_data） */
  private async resolveBoardKline(
    concept: { id: any; name: string; boardCode: string | null },
    targetDate?: string,
  ): Promise<{
    concept: { id: any; name: string; boardCode: string | null };
    indicators: Ma38Indicators | null;
    klines: KlineBar[] | null;
    source: 'mx' | 'eastmoney' | null;
  }> {
    logger.info(`[ma38] 正在分析板块: id=${concept.id} 名称=${concept.name} 码=${concept.boardCode ?? '无'}${targetDate ? ` 复盘日=${targetDate}` : ''}`);
    let klines: KlineBar[] | null = null;
    let source: 'mx' | 'eastmoney' | null = null;
    // ① 妙想每日收盘价（权威口径，开高低=收、无成交额）
    const closeSeries = concept.name
      ? await boardKlineProvider.getMxBoardCloseByName(concept.name, concept.boardCode)
      : null;
    if (closeSeries) {
      klines = this.closesToKlines(closeSeries);
      source = 'mx';
    }
    // ② 东财板块指数日K（真实 OHLC，兜底）
    if (!klines && concept.boardCode) {
      const ez = await boardKlineProvider.getEastmoneyBoardKline(concept.boardCode);
      if (ez && ez.length) {
        klines = ez as KlineBar[];
        source = 'eastmoney';
      }
    }
    // 复盘日期口径：只保留 ≤ 复盘日期的K线
    if (klines && targetDate) klines = klines.filter((k) => String(k.date) <= targetDate);
    const indicators = klines ? this.computeIndicators(klines) : null;
    // 打印分析结果：有评分的汇总总分/评分项，无评分的提示数据源未命中
    if (indicators?.scores) {
      const s = indicators.scores;
      logger.info(
        `[ma38] 分析完成: 板块=${concept.name}(${concept.boardCode ?? '无'}) 来源=${source ?? '?'} 收盘=${indicators.close} MA3=${indicators.ma3} MA8=${indicators.ma8} 交易日=${indicators.tradeDate} ` +
          `评分[金叉=${s.goldenCross} 趋势=${s.trend} 趋势扩大缩小=${s.trendScope} 创新高/低=${s.newHighLow} 高低点=${s.highLow}] 总分=${s.total}`,
      );
    } else if (indicators?.ok && indicators.scores == null) {
      logger.info(`[ma38] 分析完成: 板块=${concept.name}(${concept.boardCode ?? '无'}) 来源=${source ?? '?'} 指标可用但评分项全为0（可能当日无金叉/趋势等信号）`);
    } else {
      logger.info(`[ma38] 分析完成: 板块=${concept.name}(${concept.boardCode ?? '无'}) K线不足或数据源未命中 来源=${source ?? 'null'} → no_data`);
    }
    return { concept, indicators, klines, source };
  }

  /** 触发后台增量重算（全局单飞）。逐板块解析 → 立即落库（含 data_source），2板块/批、批间 10s；
   *  断点续跑：非 force 时仅处理该 (userId, targetDate) 下尚未「ok」的板块（增量补完即可，
   *  即「分析成功后不再分析第二次」的落点，重新分析只能走手动 force / retry）；
   *  一轮正常完成后登记「当日一轮已完成」标记（盘中启动、面向当日数据的一轮不登记，避免阻断收盘后首轮刷新）；
   *  force=true 则重算全部（供「手动查询」强制刷新）；进程重启丢失在途任务可接受（DB 已有进度）。
   *  @param conceptIds 可选：仅重算指定板块（供「重试失败板块」用）；传入时视为强制重算这些板块
   *  @param refreshKline 可选：收盘后首轮自动分析时清空板块K线进程缓存（每天最多一次），保证取到当日最新收盘序列 */
  async scheduleFullRecompute(
    userId: number,
    opts: { targetDate?: string; conceptIds?: number[]; force?: boolean; refreshKline?: boolean } = {},
  ): Promise<void> {
    // 全局基础数据：后台重算统一写 SYSTEM_USER_ID 全局库（所有用户共享重算成果）
    userId = SYSTEM_USER_ID;
    if (bgRunning) {
      logger.info('[ma38] 后台增量重算已在途，本次触发合并（不重复起跑）');
      return;
    }
    bgRunning = true;
    /** 本轮起始时刻：用于判定「盘中（15:00 前）启动、面向当日数据」的回报轮（不登记当日完成标记） */
    const startedAt = new Date();
    try {
      const db = getDb();
      const conceptIds = (opts.conceptIds || [])
        .map((v: any) => Number(v))
        .filter((n: any) => Number.isInteger(n) && n > 0);
      const where: any[] = [eq(conceptBoards.userId, userId), isNull(conceptBoards.deletedAt)];
      if (conceptIds.length) where.push(inArray(conceptBoards.id, conceptIds));
      const concepts = await db
        .select({
          id: conceptBoards.id,
          name: conceptBoards.name,
          boardCode: conceptBoards.boardCode,
          stockCount: conceptBoards.stockCount,
        })
        .from(conceptBoards)
        .where(and(...where));
      if (!concepts.length) return;
      await this.backfillStockCounts(concepts);

      // 断点续跑：非 force 且无指定板块时跳过已 ok 板块；force / 指定板块一律全重算
      let pending = concepts;
      if (!conceptIds.length && !opts.force) {
        const stored = await this.getStoredIndicators(userId, new Map(), opts.targetDate);
        const okIds = new Set<number>((stored || []).filter((s) => s.dataStatus === 'ok').map((s) => s.conceptId));
        pending = concepts.filter((c) => !okIds.has(Number(c.id)));
      }

      // 收盘后首轮自动分析：清空板块K线进程缓存，保证逐板拉到当日最新收盘序列
      // （既有缓存不设过期，跨日/跨时段复用会把收盘前序列当成当日收盘；每天最多清一次）
      if (opts.refreshKline && pending.length) {
        const day = resolveMa38AutoTargetDate();
        if (klineCacheRefreshedDay !== day) {
          boardKlineProvider.invalidateCache();
          klineCacheRefreshedDay = day;
          logger.info('[ma38] 已清空板块K线进程缓存（收盘后自动分析，取当日最新数据）');
        }
      }

      logger.info(
        `[ma38] 后台增量重算 user=${userId} 待处理 ${pending.length}/${concepts.length} 板块，2板/批、批间10s`,
      );
      for (let i = 0; i < pending.length; i += RECALC_BATCH_SIZE) {
        const batch = pending.slice(i, i + RECALC_BATCH_SIZE);
        const batchRes = await Promise.all(batch.map((c) => this.resolveBoardKline(c, opts.targetDate)));
        const okItems: SaveScoreItem[] = [];
        const noDataItems: Array<{ conceptId: number; conceptName: string; conceptCode?: string | null }> = [];
        for (const { concept, indicators, klines, source } of batchRes) {
          if (indicators?.scores) {
            okItems.push({
              conceptId: concept.id,
              conceptName: concept.name,
              conceptCode: concept.boardCode ?? null,
              totalScore: indicators.scores.total,
              goldenCross: indicators.scores.goldenCross,
              trend: indicators.scores.trend,
              trendScope: indicators.scores.trendScope,
              newHighLow: indicators.scores.newHighLow,
              highLow: indicators.scores.highLow,
              closePrice: indicators.close,
              ma3: indicators.ma3,
              ma8: indicators.ma8,
              diffPct: indicators.diffPct,
              klineJson: klines ? JSON.stringify(klines) : null,
              dataSource: source ?? 'no_data',
            });
          } else {
            noDataItems.push({
              conceptId: concept.id,
              conceptName: concept.name,
              conceptCode: concept.boardCode ?? null,
            });
          }
        }
        const tradeDate = batchRes.find((r) => r.indicators?.tradeDate)?.indicators?.tradeDate;
        const saveDay = opts.targetDate ?? tradeDate;
        if (saveDay) {
          if (okItems.length) {
            try { await this.saveScores(userId, saveDay, okItems); } catch (error: any) {
              logger.warn(`[ma38] 后台增量落库失败: ${error?.message || error}`);
            }
          }
          if (noDataItems.length) {
            try { await this.saveNoData(userId, saveDay, noDataItems); } catch (error: any) {
              logger.warn(`[ma38] 后台增量no_data落库失败: ${error?.message || error}`);
            }
          }
        }
        // 批间隔（最后一组不需要等待）
        if (i + RECALC_BATCH_SIZE < pending.length) await sleep(RECALC_BATCH_INTERVAL_MS);
      }
      // 登记「当日一轮已完成」：非 force、非指定板块的一轮跑完即登记（无论剩余多少 no_data），
      // 当日不再自动重跑该数据日期；手动 force / retry 不受限。
      // 例外：盘中（15:00 前）启动、面向当日数据的一轮不登记，避免阻断收盘后首轮自动刷新（清缓存取当日收盘）。
      const dataDate = String(opts.targetDate ?? resolveMa38AutoTargetDate(startedAt)).slice(0, 10);
      if (!conceptIds.length && !opts.force && (dataDate !== localDateStr(startedAt) || isMa38AutoRunTime(startedAt))) {
        autoPassDoneKeys.add(autoPassKey(dataDate));
      }
      logger.info('[ma38] 后台增量重算完成');
    } catch (error: any) {
      logger.warn(`[ma38] 后台增量重算失败: ${error?.message || error}`);
    } finally {
      bgRunning = false;
    }
  }

  /**
   * 补充落库（best-effort）：把当前持仓股的真实「行业/题材」板块写入 concept_boards，
   * 并同步写入该股成分股 concept_board_stocks（使 owned 的代码交集也能命中）。
   * 仅处理带 BK code、且非风格/指数/地域负向命中、且库中不存在的板块；失败仅告警不抛出。
   */
  private async backfillHeldSectors(userId: number, stockCodes: string[]): Promise<void> {
    const codes = (stockCodes || []).filter((c) => c && /^\d{6}$/.test(String(c).trim()));
    if (!codes.length) return;
    const db = getDb();
    try {
      // 现有板块映射（按 board_code / 名称去空）
      const existing = await db
        .select({ id: conceptBoards.id, name: conceptBoards.name, boardCode: conceptBoards.boardCode })
        .from(conceptBoards)
        .where(and(eq(conceptBoards.userId, userId), isNull(conceptBoards.deletedAt)));
      const byCode = new Map<string, number>();
      const byName = new Map<string, number>();
      for (const b of existing) {
        if (b.boardCode) byCode.set(String(b.boardCode).trim().toUpperCase(), Number(b.id));
        byName.set(String(b.name).trim(), Number(b.id));
      }

      // 持仓股名称（stock_pool），缺失回退代码
      const sd = getDb();
      const nameRows = await sd
        .select({ stockCode: stockPool.stockCode, stockName: stockPool.stockName })
        .from(stockPool)
        .where(and(eq(stockPool.userId, userId), inArray(stockPool.stockCode, codes)));
      const nameMap = new Map<string, string>();
      for (const r of nameRows) nameMap.set(String(r.stockCode), String(r.stockName).trim());
      const stockNameFor = (code: string) => nameMap.get(code) || code;

      for (const code of codes) {
        let sectors: Array<{ code: string | null; name: string }> = [];
        try {
          sectors = await stockSectorService.fetchSectors(code);
        } catch (e: any) {
          logger.warn(`[ma38] 补充挂库拉取 ${code} 板块失败: ${e?.message || e}`);
          continue;
        }
        for (const sec of sectors) {
          const sectorCode = sec.code ? String(sec.code).trim().toUpperCase() : '';
          const sectorName = String(sec.name).trim();
          if (!sectorCode || !sectorName) continue;
          // 命中负向（风格/指数/地域）或库中已存在（按 code/名称）则跳过
          if (EXCLUDED_SECTOR_KEYWORDS.some((k) => sectorName.includes(k))) continue;
          if (byCode.has(sectorCode) || byName.has(sectorName)) continue;
          // 建板块 + 写成分股
          const [inserted] = await db.insert(conceptBoards).values({
            uuid: generateUuid(),
            userId,
            name: sectorName,
            boardCode: sectorCode,
          });
          const newId = Number(inserted.insertId);
          await db.insert(conceptBoardStocks).values({
            uuid: generateUuid(),
            conceptId: newId,
            userId,
            stockCode: code,
            stockName: stockNameFor(code),
          });
          byCode.set(sectorCode, newId);
          byName.set(sectorName, newId);
        }
      }
    } catch (error: any) {
      logger.warn(`[ma38] 持仓股真实板块补充挂库失败(不阻断): ${error?.message || error}`);
    }
  }

  /** 按 tradeDate 幂等 upsert 各板块评分（落 SYSTEM_USER_ID 全局库，所有用户共享） */
  async saveScores(userId: number, tradeDate: string, items: SaveScoreItem[]): Promise<number> {
    userId = SYSTEM_USER_ID;
    if (!items.length) return 0;
    const day = String(tradeDate || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('tradeDate 无效');
    const db = getDb();
    let written = 0;
    for (const item of items) {
      const conceptId = Number(item.conceptId);
      const totalScore = Number(item.totalScore);
      if (!Number.isInteger(conceptId) || !Number.isFinite(totalScore)) continue;
      const numOrNull = (v: number | null | undefined) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v).toFixed(4));
      await db
        .insert(sectorMa38Score)
        .values({
          uuid: generateUuid(),
          userId,
          conceptId,
          conceptName: String(item.conceptName || '').slice(0, 64),
          conceptCode: item.conceptCode?.toUpperCase() || null,
          tradeDate: day,
          totalScore: totalScore.toFixed(4),
          goldenCross: numOrNull(item.goldenCross),
          trend: numOrNull(item.trend),
          trendScope: numOrNull(item.trendScope),
          newHighLow: numOrNull(item.newHighLow),
          highLow: numOrNull(item.highLow),
          closePrice: numOrNull(item.closePrice),
          ma3: numOrNull(item.ma3),
          ma8: numOrNull(item.ma8),
          diffPct: numOrNull(item.diffPct),
          klineJson: item.klineJson ?? null,
          dataStatus: 'ok',
          dataSource: item.dataSource != null ? String(item.dataSource) : 'no_data',
        } as any)
        .onDuplicateKeyUpdate({
          set: {
            conceptName: String(item.conceptName || '').slice(0, 64),
            conceptCode: item.conceptCode?.toUpperCase() || null,
            totalScore: totalScore.toFixed(4),
            goldenCross: numOrNull(item.goldenCross),
            trend: numOrNull(item.trend),
            trendScope: numOrNull(item.trendScope),
            newHighLow: numOrNull(item.newHighLow),
            highLow: numOrNull(item.highLow),
            closePrice: numOrNull(item.closePrice),
            ma3: numOrNull(item.ma3),
            ma8: numOrNull(item.ma8),
            diffPct: numOrNull(item.diffPct),
            // 仅当调用方显式携带K线时才更新该列：前端复盘落库不带 klineJson，
            // 若固定写 null 会把全量计算路径已落库的K线覆盖为空
            ...(item.klineJson != null ? { klineJson: item.klineJson } : {}),
            // 仅当调用方显式携带来源时才更新：避免复盘等不带来源的写入覆盖已落库来源标注
            ...(item.dataSource != null ? { dataSource: String(item.dataSource) } : {}),
            // 重试命中后由 no_data 恢复为 ok，避免陈旧状态
            dataStatus: 'ok',
            updatedAt: new Date(),
          } as any,
        });
      written += 1;
    }
    logger.info(`[ma38] userId=${userId} tradeDate=${day} 板块评分落库 ${written} 条`);
    return written;
  }

  /** no_data 占位落库：三源均取不到K线的板块也写一条（总分0、data_status='no_data'），
   *  使读库优先可覆盖全板块，避免因少数板块取不到数据而每次进入都全量重算。upsert 幂等。
   *  该板块当天由「无数据 → 有数据」时，会走 saveScores 把 data_status 覆盖回 'ok'。 */
  private async saveNoData(
    userId: number,
    tradeDate: string,
    items: Array<{ conceptId: number; conceptName: string; conceptCode?: string | null }>,
  ): Promise<number> {
    if (!items.length) return 0;
    const day = String(tradeDate || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return 0;
    const db = getDb();
    let written = 0;
    for (const item of items) {
      const conceptId = Number(item.conceptId);
      if (!Number.isInteger(conceptId)) continue;
      await db
        .insert(sectorMa38Score)
        .values({
          uuid: generateUuid(),
          userId,
          conceptId,
          conceptName: String(item.conceptName || '').slice(0, 64),
          conceptCode: item.conceptCode?.toUpperCase() || null,
          tradeDate: day,
          totalScore: '0.0000',
          goldenCross: null,
          trend: null,
          trendScope: null,
          newHighLow: null,
          highLow: null,
          closePrice: null,
          ma3: null,
          ma8: null,
          diffPct: null,
          klineJson: null,
          dataStatus: 'no_data',
          dataSource: 'no_data',
        } as any)
        .onDuplicateKeyUpdate({
          set: {
            conceptName: String(item.conceptName || '').slice(0, 64),
            conceptCode: item.conceptCode?.toUpperCase() || null,
            totalScore: '0.0000',
            goldenCross: null,
            trend: null,
            trendScope: null,
            newHighLow: null,
            highLow: null,
            closePrice: null,
            ma3: null,
            ma8: null,
            diffPct: null,
            klineJson: null,
            dataStatus: 'no_data',
            dataSource: 'no_data',
            updatedAt: new Date(),
          } as any,
        });
      written += 1;
    }
    logger.info(`[ma38] userId=${userId} tradeDate=${day} 板块no_data占位落库 ${written} 条`);
    return written;
  }

  /** 失效该用户的板块指标内存缓存（删除复盘恢复评分时调用；未指定或非该用户缓存则清空） */
  invalidateCache(userId?: number) {
    if (userId == null || indicatorCache?.key === `u${userId}`) {
      indicatorCache = null;
    }
  }

  /** 单/多板块手动重算（前端对「无法获取数据」板块点重试时调用）。
   *  仅对传入 conceptIds 走与全量计算相同的数据源链（妙想→东财兜底），未命中维持 no_data，
   *  按 targetDate 截断后 computeIndicators；成功 upsert 为 ok，仍失败则维持/写回 no_data。
   *  重试入队后台增量 worker（2板/批、批间10s、全局单飞），接口立即返回这些板块的当前快照供前端就地更新。 */
  async retryScores(
    userId: number,
    conceptIdList: number[],
    targetDate?: string,
  ): Promise<Array<Ma38SectorResult>> {
    // 全局基础数据：重试读写统一走 SYSTEM_USER_ID 全局库
    userId = SYSTEM_USER_ID;
    const db = getDb();
    const rawIds = (conceptIdList || [])
      .map((v) => Number(v))
      .filter((n) => Number.isInteger(n) && n > 0);
    if (!rawIds.length) return [];

    // fire-and-forget：重试入后台增量重算（可指定仅重算这些板块），不阻塞前端
    void this.scheduleFullRecompute(userId, { targetDate, conceptIds: rawIds }).catch((e: any) =>
      logger.warn(`[ma38] 重试后台入队失败: ${e?.message || e}`),
    );

    // 返回这些板块的当前快照（读库；未命中则骨架 no_data）
    const concepts = await db
      .select({
        id: conceptBoards.id,
        name: conceptBoards.name,
        boardCode: conceptBoards.boardCode,
        stockCount: conceptBoards.stockCount,
      })
      .from(conceptBoards)
      .where(
        and(
          eq(conceptBoards.userId, userId),
          isNull(conceptBoards.deletedAt),
          inArray(conceptBoards.id, rawIds),
        ),
      );
    const stored = (await this.getStoredIndicators(userId, new Map(), targetDate)) ?? [];
    const byId = new Map<number, Ma38SectorResult>();
    for (const s of stored) byId.set(s.conceptId, s);
    return concepts.map((c) => {
      const id = Number(c.id);
      const s = byId.get(id);
      return {
        conceptId: id,
        name: c.name,
        boardCode: c.boardCode ?? null,
        stockCount: Number(c.stockCount) || 0,
        indicators: s?.indicators ?? null,
        owned: false,
        dataStatus: s?.dataStatus ?? 'no_data',
        dataSource: s?.dataStatus === 'ok' ? (s.dataSource ?? null) : null,
      };
    });
  }

  /** 获取各概念板块最近一条评分（供板块列表综合排序 LEFT JOIN，取当日最新；读 SYSTEM_USER_ID 全局库） */
  async getLatestByConceptIds(userId: number): Promise<Map<number,{
    totalScore: number;
    goldenCross: number | null;
    trend: number | null;
    trendScope: number | null;
    newHighLow: number | null;
    highLow: number | null;
    tradeDate: string | null;
    dataSource: 'mx' | 'eastmoney' | 'no_data' | null;
  }>> {
    // 全局基础数据：读 SYSTEM_USER_ID 全局库（所有用户共享同一份评分）
    userId = SYSTEM_USER_ID;
    const db = getDb();
    // 9天有效期：仅取9天内的评分，过期评分不参与热度列表回填
    const cutoff = sql`DATE_SUB(CURDATE(), INTERVAL ${sql.raw(String(MA38_VALID_DAYS))} DAY)`;
    // 每个板块取 trade_date 最大的记录（当日数据最新）
    const sub = db
      .select({
        conceptId: sectorMa38Score.conceptId,
        maxDate: max(sectorMa38Score.tradeDate).as('maxDate'),
      })
      .from(sectorMa38Score)
      .where(and(eq(sectorMa38Score.userId, userId), gt(sectorMa38Score.tradeDate, cutoff)))
      .groupBy(sectorMa38Score.conceptId)
      .as('latest');

    const rows = await db
      .select()
      .from(sectorMa38Score)
      .innerJoin(
        sub,
        and(
          eq(sectorMa38Score.conceptId, sub.conceptId),
          eq(sectorMa38Score.tradeDate, sub.maxDate),
          eq(sectorMa38Score.userId, userId),
        ),
      );
    const map = new Map<number, any>();
    for (const r of rows) {
      map.set(r.sector_ma38_score.conceptId, {
        totalScore: Number(r.sector_ma38_score.totalScore),
        goldenCross: r.sector_ma38_score.goldenCross == null ? null : Number(r.sector_ma38_score.goldenCross),
        trend: r.sector_ma38_score.trend == null ? null : Number(r.sector_ma38_score.trend),
        trendScope: r.sector_ma38_score.trendScope == null ? null : Number(r.sector_ma38_score.trendScope),
        newHighLow: r.sector_ma38_score.newHighLow == null ? null : Number(r.sector_ma38_score.newHighLow),
        highLow: r.sector_ma38_score.highLow == null ? null : Number(r.sector_ma38_score.highLow),
        tradeDate: r.sector_ma38_score.tradeDate ?? null,
        dataSource: (r.sector_ma38_score.dataSource as 'mx' | 'eastmoney' | 'no_data' | null) ?? null,
      });
    }
    return map;
  }

  /** 读取某板块已落库的K线序列（点击板块名弹窗渲染K线+MA3/MA8）
   *  targetDate：复盘日期（YYYY-MM-DD），提供时取 ≤ 该日期的最新一条；
   *  恒跳过 kline_json 为空的记录（被前端落库覆盖写空的历史数据），保证能取到图 */
  async getStoredKline(userId: number, conceptId: number, targetDate?: string): Promise<{
    conceptId: number;
    conceptName: string;
    boardCode: string | null;
    tradeDate: string | null;
    klines: KlineBar[] | null;
  } | null> {
    // 全局基础数据：读 SYSTEM_USER_ID 全局库
    userId = SYSTEM_USER_ID;
    const db = getDb();
    const conds = [
      eq(sectorMa38Score.userId, userId),
      eq(sectorMa38Score.conceptId, conceptId),
      // 跳过被覆盖写空的记录，避免命中 kline_json 为 NULL 的那条导致弹窗空态
      isNotNull(sectorMa38Score.klineJson),
    ];
    // 复盘日期口径：只取 ≤ 该日期的记录
    if (targetDate) conds.push(lte(sectorMa38Score.tradeDate, targetDate));
    const rows = await db
      .select()
      .from(sectorMa38Score)
      .where(and(...conds))
      .orderBy(desc(sectorMa38Score.tradeDate))
      .limit(1);
    if (!rows.length) return null;
    const r = rows[0];
    const raw = r.klineJson as unknown;
    const klines: KlineBar[] | null = raw == null ? null : (typeof raw === 'string' ? JSON.parse(raw) : (raw as KlineBar[]));
    return {
      conceptId,
      conceptName: r.conceptName,
      boardCode: r.conceptCode ?? null,
      tradeDate: r.tradeDate ?? null,
      klines,
    };
  }

  /** 某板块的评分落库记录（按交易日倒序，附该日热度分值），供「加分项明细」弹窗列表（读全局库） */
  async getScoreHistory(userId: number, conceptId: number): Promise<SectorScoreHistoryItem[]> {
    // 全局基础数据：读 SYSTEM_USER_ID 全局库
    userId = SYSTEM_USER_ID;
    const db = getDb();
    // 显式列投影：不取 kline_json 大字段（列表展示用不到，避免宽行拖慢查询）
    const rows = await db
      .select({
        tradeDate: sectorMa38Score.tradeDate,
        totalScore: sectorMa38Score.totalScore,
        goldenCross: sectorMa38Score.goldenCross,
        trend: sectorMa38Score.trend,
        trendScope: sectorMa38Score.trendScope,
        newHighLow: sectorMa38Score.newHighLow,
        highLow: sectorMa38Score.highLow,
        closePrice: sectorMa38Score.closePrice,
        ma3: sectorMa38Score.ma3,
        ma8: sectorMa38Score.ma8,
        diffPct: sectorMa38Score.diffPct,
        dataStatus: sectorMa38Score.dataStatus,
        dataSource: sectorMa38Score.dataSource,
        conceptName: sectorMa38Score.conceptName,
        conceptCode: sectorMa38Score.conceptCode,
      })
      .from(sectorMa38Score)
      .where(and(eq(sectorMa38Score.userId, userId), eq(sectorMa38Score.conceptId, conceptId)))
      .orderBy(desc(sectorMa38Score.tradeDate));
    if (!rows.length) return [];
    const name = String(rows[0].conceptName || '');
    const code = rows[0].conceptCode ? String(rows[0].conceptCode) : null;
    // 热度按日匹配（BK 码优先/名称回退），窗口取记录的最早~最晚交易日
    const dates = rows.map((r) => String(r.tradeDate));
    const heatMap = await sectorHeatService.getDailyScores(name, code, dates[dates.length - 1], dates[0]);
    const num = (v: unknown): number | null => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
    return rows.map((r) => ({
      tradeDate: String(r.tradeDate),
      totalScore: num(r.totalScore),
      goldenCross: num(r.goldenCross),
      trend: num(r.trend),
      trendScope: num(r.trendScope),
      newHighLow: num(r.newHighLow),
      highLow: num(r.highLow),
      closePrice: num(r.closePrice),
      ma3: num(r.ma3),
      ma8: num(r.ma8),
      diffPct: num(r.diffPct),
      dataStatus: String(r.dataStatus || 'ok'),
      dataSource: r.dataSource == null ? null : String(r.dataSource),
      heat: heatMap.get(String(r.tradeDate)) ?? null,
    }));
  }

  /** 删除某板块某交易日的38评分记录 + 该日热度分值记录
   *  注意：热度分值属全市场公共数据，删除会使所有热度聚合口径同步减少该日贡献 */
  async deleteScoreRecord(
    userId: number,
    conceptId: number,
    tradeDate: string,
  ): Promise<{ scoreDeleted: number; heatDeleted: number }> {
    // 全局基础数据：删的是 SYSTEM_USER_ID 全局库记录（热度本就是全市场公共数据）
    userId = SYSTEM_USER_ID;
    const db = getDb();
    // 板块名/代码取值优先级：评分记录 → 概念板块表（用于定位同名/同码的热度记录）
    let name = '';
    let code: string | null = null;
    const recRows = await db
      .select({ conceptName: sectorMa38Score.conceptName, conceptCode: sectorMa38Score.conceptCode })
      .from(sectorMa38Score)
      .where(and(eq(sectorMa38Score.userId, userId), eq(sectorMa38Score.conceptId, conceptId)))
      .limit(1);
    if (recRows.length) {
      name = String(recRows[0].conceptName || '');
      code = recRows[0].conceptCode ? String(recRows[0].conceptCode) : null;
    } else {
      const boardRows = await db
        .select({ name: conceptBoards.name, boardCode: conceptBoards.boardCode })
        .from(conceptBoards)
        .where(eq(conceptBoards.id, conceptId))
        .limit(1);
      if (boardRows.length) {
        name = String(boardRows[0].name || '');
        code = boardRows[0].boardCode ? String(boardRows[0].boardCode) : null;
      }
    }
    const scoreResult: any = await db
      .delete(sectorMa38Score)
      .where(
        and(
          eq(sectorMa38Score.userId, userId),
          eq(sectorMa38Score.conceptId, conceptId),
          eq(sectorMa38Score.tradeDate, tradeDate),
        ),
      );
    const scoreDeleted = Number(scoreResult?.affectedRows ?? scoreResult?.[0]?.affectedRows ?? 0);
    const heatDeleted = name ? await sectorHeatService.deleteDailyScore(tradeDate, name, code) : 0;
    logger.info(
      `[ma38] userId=${userId} 删除板块记录 conceptId=${conceptId} ${tradeDate}：评分 ${scoreDeleted} 条 / 热度 ${heatDeleted} 条`,
    );
    return { scoreDeleted, heatDeleted };
  }
}

export const boardMa38ScoreService = new BoardMa38ScoreService();