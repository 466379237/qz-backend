import { and, eq, isNull } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { watchlist } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import { isTradingDay } from '../utils/tradingDays.js';
import { toBeijingIso } from '../config/timezone.js';
import { stockPriceService } from '../modules/data-fetch/providers/stockPrice.provider.js';
import { stockSectorService } from '../modules/data-fetch/providers/stockSector.provider.js';
import { sectorHeatService } from '../modules/data-fetch/providers/sectorHeat.provider.js';
import { stockDailyBarService } from './stockDailyBar.service.js';
import { chipDistributionService } from './chipDistribution.service.js';
import { sysConfigService } from './sysConfig.service.js';
import {
  calcTurnoverMa20,
  calcTurnoverRate,
  judgeTrend,
  pickHotSectors,
  toFiniteNumber,
  type TrendMatchMode,
} from '../utils/watchlistTrendPolicy.js';

/** 趋势筛选阈值配置键（迁移 252 写入默认值） */
export const WATCHLIST_TREND_TURNOVER_RATIO_KEY = 'watchlist_trend_turnover_ratio';
export const WATCHLIST_TREND_HOT_SECTOR_TOP_N_KEY = 'watchlist_trend_hot_sector_top_n';
export const WATCHLIST_TREND_MATCH_MODE_KEY = 'watchlist_trend_match_mode';

/** 收盘后刷新时点（本地时间 15:00） */
const REFRESH_AFTER_HOUR = 15;
/** 单用户内并发上限：流通股本/板块为逐只外部请求，限制并发避免触发风控 */
const REFRESH_CONCURRENCY = 3;

/** 单用户刷新结果 */
export interface WatchlistParamRefreshResult {
  skipped: boolean;
  reason?: string;
  /** 关注股总数 */
  total: number;
  /** 实际写入成功的只数 */
  updated: number;
  /** 趋势命中只数 */
  trendCount: number;
  /** 参数所属交易日 */
  tradeDate: string | null;
}

/** 检查面板摘要所需元信息 */
export interface WatchlistParamMeta {
  tradeDate: string | null;
  refreshedAt: string | null;
  totalWatch: number;
}

/** 阈值配置 */
interface TrendConfig {
  ratio: number;
  topN: number;
  matchMode: TrendMatchMode;
}

/** 本地日期键 YYYY-MM-DD（与调度器口径一致，不用 toISOString 避免 UTC 跨日） */
function formatLocalDateKey(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** 保留指定小数位并转字符串（decimal 列统一传字符串） */
function toDecimalText(value: number | null | undefined, digits: number): string | null {
  const n = toFiniteNumber(value);
  return n == null ? null : n.toFixed(digits);
}

/** 截断并拼接逗号串；空数组返回 null */
function joinCapped(list: string[], maxLength: number): string | null {
  const text = list.map((s) => String(s || '').trim()).filter(Boolean).join(',');
  if (!text) return null;
  return text.length > maxLength ? text.slice(0, maxLength) : text;
}

/** 并发受限的 map：保证不因单只异常中断其余股票 */
async function mapLimit<T, R>(
  list: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(list.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, list.length)) }, async () => {
    while (cursor < list.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await fn(list[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * 关注股参数刷新服务
 *
 * 职责：
 *   1. 交易日收盘后（15:00）刷新全部用户 WATCHING 关注股的收盘参数；
 *   2. 用户 15:00 后登录且当天未刷新时补刷一次；
 *   3. 用「换手率相对自身 20 日均值放大 + 近期热门板块」判定趋势，写回 trend_flag，
 *      供关注股购入检查只对命中项调用大模型。
 * 幂等：按 params_refreshed_at 的日期判重，同一用户一天只刷新一次。
 */
export class WatchlistParamRefreshService {
  /** 用户级内存锁：防止定时任务与登录兜底同时刷同一用户 */
  private runningUsers = new Set<number>();

  /** 读取阈值配置；缺省/非法时回退默认值（1.5 倍、前 10、任一命中） */
  private async loadTrendConfig(): Promise<TrendConfig> {
    const read = async (key: string): Promise<string | null> => {
      try {
        const row = await sysConfigService.getByKey(key);
        return row?.configValue == null ? null : String(row.configValue);
      } catch (error: any) {
        logger.warn(`读取 ${key} 失败，使用默认值: ${error?.message || error}`);
        return null;
      }
    };
    const [ratioRaw, topNRaw, modeRaw] = await Promise.all([
      read(WATCHLIST_TREND_TURNOVER_RATIO_KEY),
      read(WATCHLIST_TREND_HOT_SECTOR_TOP_N_KEY),
      read(WATCHLIST_TREND_MATCH_MODE_KEY),
    ]);
    const ratio = toFiniteNumber(ratioRaw);
    const topN = toFiniteNumber(topNRaw);
    return {
      ratio: ratio != null && ratio > 0 ? ratio : 1.5,
      topN: topN != null && topN > 0 ? Math.floor(topN) : 10,
      matchMode: String(modeRaw || '').trim().toLowerCase() === 'all' ? 'all' : 'any',
    };
  }

  /**
   * 检查面板摘要元信息：最近一次刷新的数据日/时间 + 关注股总数。
   * 只读，不触发刷新。
   */
  async getParamMeta(userId: number): Promise<WatchlistParamMeta> {
    const rows = await this.selectWatchingRows(userId, {
      id: watchlist.id,
      paramsTradeDate: watchlist.paramsTradeDate,
      paramsRefreshedAt: watchlist.paramsRefreshedAt,
    });
    let tradeDate: string | null = null;
    let refreshedAt: Date | null = null;
    for (const row of rows as Array<{ paramsTradeDate?: string | null; paramsRefreshedAt?: Date | null }>) {
      if (row.paramsTradeDate && (!tradeDate || String(row.paramsTradeDate) > tradeDate)) {
        tradeDate = String(row.paramsTradeDate);
      }
      if (row.paramsRefreshedAt && (!refreshedAt || row.paramsRefreshedAt > refreshedAt)) {
        refreshedAt = row.paramsRefreshedAt;
      }
    }
    return {
      tradeDate,
      refreshedAt: toBeijingIso(refreshedAt),
      totalWatch: rows.length,
    };
  }

  /** 查询用户 WATCHING 且未删除的关注股 */
  private async selectWatchingRows<T extends Record<string, any>>(
    userId: number,
    columns?: T,
  ): Promise<Array<any>> {
    const db = getDb();
    const where = and(
      eq(watchlist.userId, userId),
      eq(watchlist.status, 'WATCHING'),
      isNull(watchlist.deletedAt),
    );
    if (columns) return await db.select(columns as any).from(watchlist).where(where);
    return await db.select().from(watchlist).where(where);
  }

  /**
   * 按需刷新：交易日 + 满足下列任一条件才执行
   *   - 当前已过 15:00 且当天未刷新；
   *   - 从未刷新过（首次使用，允许盘中先初始化一次，避免候选永远为空）。
   */
  async refreshIfStale(userId: number, now: Date = new Date()): Promise<WatchlistParamRefreshResult> {
    const empty: WatchlistParamRefreshResult = {
      skipped: true,
      total: 0,
      updated: 0,
      trendCount: 0,
      tradeDate: null,
    };
    const uid = Number(userId);
    if (!Number.isFinite(uid) || uid <= 0) return { ...empty, reason: '用户无效' };

    const todayKey = formatLocalDateKey(now);
    if (!isTradingDay(todayKey)) return { ...empty, reason: '非交易日' };

    const meta = await this.getParamMeta(uid);
    if (meta.totalWatch === 0) return { ...empty, reason: '无关注股' };

    const refreshedToday = Boolean(
      meta.refreshedAt && formatLocalDateKey(new Date(meta.refreshedAt)) === todayKey,
    );
    if (refreshedToday) {
      return { ...empty, total: meta.totalWatch, reason: '今日已刷新', tradeDate: meta.tradeDate };
    }

    const neverRefreshed = !meta.refreshedAt;
    const afterClose = now.getHours() >= REFRESH_AFTER_HOUR;
    if (!afterClose && !neverRefreshed) {
      return { ...empty, total: meta.totalWatch, reason: '未到收盘刷新时点', tradeDate: meta.tradeDate };
    }

    return this.refreshUser(uid, now);
  }

  /** 调度器入口：交易日 15:00 后逐个用户按需刷新（每个用户当天只刷一次） */
  async refreshAllUsersIfStale(now: Date = new Date()): Promise<{
    users: number;
    refreshed: number;
    updated: number;
    trendCount: number;
    skipped: number;
  }> {
    const summary = { users: 0, refreshed: 0, updated: 0, trendCount: 0, skipped: 0 };
    const todayKey = formatLocalDateKey(now);
    if (!isTradingDay(todayKey) || now.getHours() < REFRESH_AFTER_HOUR) return summary;

    const db = getDb();
    let rows: Array<{ userId: number }> = [];
    try {
      rows = await db
        .selectDistinct({ userId: watchlist.userId })
        .from(watchlist)
        .where(and(eq(watchlist.status, 'WATCHING'), isNull(watchlist.deletedAt)));
    } catch (error: any) {
      logger.warn(`关注股参数刷新：查询用户列表失败: ${error?.message || error}`);
      return summary;
    }

    for (const row of rows) {
      summary.users += 1;
      try {
        const result = await this.refreshIfStale(Number(row.userId), now);
        if (result.skipped) {
          summary.skipped += 1;
          continue;
        }
        summary.refreshed += 1;
        summary.updated += result.updated;
        summary.trendCount += result.trendCount;
      } catch (error: any) {
        summary.skipped += 1;
        logger.warn(`关注股参数刷新失败: userId=${row.userId}, ${error?.message || error}`);
      }
    }
    if (summary.refreshed > 0) {
      logger.info(
        `关注股参数刷新完成: users=${summary.users}, refreshed=${summary.refreshed}, `
          + `updated=${summary.updated}, trend=${summary.trendCount}, skipped=${summary.skipped}`,
      );
    }
    return summary;
  }

  /**
   * 刷新指定用户的全部关注股参数（不做时间判断，调用方负责前置条件）。
   * 单只失败只跳过该股并保留旧参数，不中断整批。
   */
  async refreshUser(userId: number, now: Date = new Date()): Promise<WatchlistParamRefreshResult> {
    const uid = Number(userId);
    const todayKey = formatLocalDateKey(now);
    const result: WatchlistParamRefreshResult = {
      skipped: false,
      total: 0,
      updated: 0,
      trendCount: 0,
      tradeDate: todayKey,
    };
    if (this.runningUsers.has(uid)) return { ...result, skipped: true, reason: '刷新进行中' };

    this.runningUsers.add(uid);
    try {
      const rows = await this.selectWatchingRows(uid) as Array<any>;
      result.total = rows.length;
      if (!rows.length) return { ...result, tradeDate: null };

      const config = await this.loadTrendConfig();
      const codes = rows.map((row) => String(row.stockCode));

      const [quoteMap, heatMap] = await Promise.all([
        stockPriceService.getBatchRealtimeQuoteSnapshots(codes).catch((error: any) => {
          logger.warn(`关注股参数刷新：批量行情失败，回落日K: ${error?.message || error}`);
          return {} as Record<string, { price: number; prevClose: number; volume: number }>;
        }),
        sectorHeatService.getHeatMap().catch((error: any) => {
          logger.warn(`关注股参数刷新：板块热度读取失败: ${error?.message || error}`);
          return new Map<string, { score: number }>();
        }),
      ]);

      const hotSectors = pickHotSectors(heatMap, config.topN);
      const hotNameSet = new Set(hotSectors.map((item) => item.name));
      const hotScoreMap = new Map(hotSectors.map((item) => [item.name, item.score]));

      const db = getDb();
      const refreshedAt = new Date();
      let tradeDate: string | null = null;

      await mapLimit(rows, REFRESH_CONCURRENCY, async (row) => {
        const code = String(row.stockCode || '').trim();
        if (!code) return;
        try {
          const quote = quoteMap[code];
          const [bars, floatShares, sectorNames] = await Promise.all([
            stockDailyBarService.getRecentBars(code, 21).catch(() => []),
            chipDistributionService.getFloatShares(code).catch(() => null),
            stockSectorService.fetchSectorNames(code).catch(() => [] as string[]),
          ]);
          const lastBar = bars.length ? bars[bars.length - 1] : null;
          const prevBar = bars.length > 1 ? bars[bars.length - 2] : null;

          let price = toFiniteNumber(quote?.price);
          const prevClose = toFiniteNumber(quote?.prevClose) ?? toFiniteNumber(prevBar?.close);
          let changePct: number | null = null;
          // 批量快照只带价格/昨收/成交量，没有日期与涨跌幅：
          // 数据日按当天交易日；涨跌幅用昨收计算，取不到昨收时退化为日K相邻两根。
          let dataDate: string | null = null;
          // 行情快照成交量单位为「股」；日K volume 单位为「手」，换算后再算换手率
          let todayVolumeShares = toFiniteNumber(quote?.volume);

          if (price != null && price > 0) {
            dataDate = todayKey;
            if (prevClose != null && prevClose > 0) {
              changePct = ((price - prevClose) / prevClose) * 100;
            }
          } else if (lastBar) {
            price = toFiniteNumber(lastBar.close);
            dataDate = String(lastBar.date || '') || null;
            if (prevClose != null && prevClose > 0 && price != null) {
              changePct = ((price - prevClose) / prevClose) * 100;
            }
            if (todayVolumeShares == null && toFiniteNumber(lastBar.volume) != null) {
              todayVolumeShares = Number(lastBar.volume) * 100;
            }
          }
          if (!dataDate) dataDate = todayKey;

          let turnoverRate = calcTurnoverRate(todayVolumeShares, floatShares);
          // 快照缺失成交量时，用日K最后一根补当日换手率
          if (turnoverRate == null && lastBar && floatShares) {
            turnoverRate = calcTurnoverRate(Number(lastBar.volume) * 100, floatShares);
          }
          const ma = calcTurnoverMa20(bars, floatShares, dataDate);

          const sectors = Array.isArray(sectorNames) ? sectorNames.filter(Boolean) : [];
          const hitHotSectors = sectors.filter((name) => hotNameSet.has(name));
          const judged = judgeTrend({
            turnoverRate,
            turnoverMa20: ma.ma20,
            ratio: config.ratio,
            sectorNames: sectors,
            hotSectors: hitHotSectors,
            matchMode: config.matchMode,
          });
          const hotScore = hitHotSectors.reduce((max, name) => {
            const score = hotScoreMap.get(name);
            return score != null && score > max ? score : max;
          }, 0);

          await db
            .update(watchlist)
            .set({
              paramsTradeDate: dataDate && /^\d{4}-\d{2}-\d{2}$/.test(dataDate) ? dataDate : null,
              lastPrice: toDecimalText(price, 3),
              lastChangePct: toDecimalText(changePct, 2),
              lastTurnoverRate: toDecimalText(turnoverRate, 2),
              turnoverMa20: toDecimalText(ma.ma20, 2),
              lastSectorNames: joinCapped(sectors, 512),
              lastHotSectors: joinCapped(hitHotSectors, 255),
              lastHotSectorScore: hotScore > 0 ? toDecimalText(hotScore, 2) : null,
              trendFlag: judged.isTrend,
              trendReasons: judged.reasons.length ? judged.reasons.join('；').slice(0, 255) : null,
              paramsRefreshedAt: refreshedAt,
            } as Record<string, unknown>)
            .where(and(eq(watchlist.id, Number(row.id)), eq(watchlist.userId, uid)));

          result.updated += 1;
          if (judged.isTrend) result.trendCount += 1;
          if (dataDate && (!tradeDate || dataDate > tradeDate)) tradeDate = dataDate;
        } catch (error: any) {
          logger.warn(`关注股参数刷新跳过 ${code}: ${error?.message || error}`);
        }
      });

      result.tradeDate = tradeDate;
      logger.info(
        `关注股参数刷新: userId=${uid}, total=${result.total}, updated=${result.updated}, `
          + `trend=${result.trendCount}, tradeDate=${tradeDate ?? '-'}`,
      );
      return result;
    } finally {
      this.runningUsers.delete(uid);
    }
  }
}

export const watchlistParamRefreshService = new WatchlistParamRefreshService();
