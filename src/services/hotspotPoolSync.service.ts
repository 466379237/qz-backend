import { conceptBoardService } from '../modules/data-fetch/providers/conceptBoard.provider.js';
import { stockPoolService } from './stockPool.service.js';
import { hotspotFetchService } from '../modules/data-fetch/providers/hotspotFetch.provider.js';
import { logger } from '../utils/logger.js';
import type { HotspotPeriod } from '../modules/data-fetch/providers/hotspotSnapshot.provider.js';
import { SYSTEM_USER_ID } from '../modules/data-analysis/providers/business/boardMa38Score.provider.js';

export interface HotspotPoolSyncResult {
  conceptsCreated: number;
  conceptsUpdated: number;
  conceptStocksAdded: number;
  poolStocksCreated: number;
  poolEtfsCreated: number;
  poolSkipped: number;
  errors: string[];
}

/**
 * 热点风向推荐 → 股池概念板块 + 股票/ETF 股池自动落库
 */
export class HotspotPoolSyncService {
  /**
   * @param options.skipPool 为 true 时只同步概念板块，股池改由工作流写节点落库（M2 热点风向链路）
   *   拆开的理由：概念板块是全局基础数据（写 SYSTEM_USER_ID 之外的库），不在写节点契约内；
   *   股池则必须走写节点才能有影子提案与业务幂等。
   */
  async syncPeriodRecommends(
    userId: number,
    period: HotspotPeriod,
    options?: { skipPool?: boolean },
  ): Promise<HotspotPoolSyncResult> {
    const result: HotspotPoolSyncResult = {
      conceptsCreated: 0,
      conceptsUpdated: 0,
      conceptStocksAdded: 0,
      poolStocksCreated: 0,
      poolEtfsCreated: 0,
      poolSkipped: 0,
      errors: [],
    };

    const bundle = hotspotFetchService.readRecommendBundle();
    const sectors = hotspotFetchService.normalizePeriodRecommends(bundle?.[period]);
    if (!sectors.length) {
      result.errors.push('当前周期无推荐板块数据');
      return result;
    }

    const periodLabel = period === 'week' ? '本周' : period === 'month' ? '本月' : '今天';

    for (const sector of sectors) {
      const sectorName = String(sector.sectorName || '').trim();
      if (!sectorName) continue;

      try {
        const stockMembers = (sector.stocks || [])
          .filter((s) => s.code && s.name)
          .map((s) => ({
            stockCode: s.code,
            stockName: s.name,
            note: `热点风向${periodLabel}推荐${s.changePct == null ? '' : ` 涨跌幅${s.changePct}%`}`.trim(),
          }));

        const upsert = await conceptBoardService.upsertFromHotspot(userId, {
          name: sectorName,
          boardCode: sector.sectorCode,
          remark: `热点风向自动同步（${periodLabel}）${sector.sectorCode ? ` ${sector.sectorCode}` : ''}`,
          stocks: stockMembers,
        });
        if (upsert.created) result.conceptsCreated += 1;
        else result.conceptsUpdated += 1;
        result.conceptStocksAdded += upsert.stocksAdded;
      } catch (e: any) {
        const msg = `概念「${sectorName}」落库失败: ${e?.message || e}`;
        logger.warn(msg);
        result.errors.push(msg);
      }

      if (options?.skipPool) continue;
      for (const s of sector.stocks || []) {
        if (!s.code || !s.name) continue;
        try {
          const r = await stockPoolService.ensureFromHotspot(userId, {
            stockCode: s.code,
            stockName: s.name,
            securityType: 'STOCK',
            note: `热点·${sectorName}${sector.sectorCode ? `(${sector.sectorCode})` : ''}`,
          });
          if (r.created) result.poolStocksCreated += 1;
          else result.poolSkipped += 1;
        } catch (e: any) {
          const msg = `股池股票 ${s.code} 落库失败: ${e?.message || e}`;
          logger.warn(msg);
          result.errors.push(msg);
        }
      }

      for (const e of sector.etfs || []) {
        if (!e.code || !e.name) continue;
        try {
          const r = await stockPoolService.ensureFromHotspot(userId, {
            stockCode: e.code,
            stockName: e.name,
            securityType: 'ETF',
            note: `热点ETF·${sectorName}${sector.sectorCode ? `(${sector.sectorCode})` : ''}`,
          });
          if (r.created) result.poolEtfsCreated += 1;
          else result.poolSkipped += 1;
        } catch (err: any) {
          const msg = `股池ETF ${e.code} 落库失败: ${err?.message || err}`;
          logger.warn(msg);
          result.errors.push(msg);
        }
      }
    }

    logger.info(
      `[hotspotPoolSync] user=${userId} period=${period} ` +
        `concepts+${result.conceptsCreated}/~${result.conceptsUpdated} ` +
        `members+${result.conceptStocksAdded} ` +
        `poolStock+${result.poolStocksCreated} poolEtf+${result.poolEtfsCreated} skip=${result.poolSkipped}`,
    );
    return result;
  }

  /**
   * 热度榜板块补充：把今日涨幅前10 + 跌幅前10 板块（chart.json heatRefs）
   * upsert 进概念板块库，解决 month-sectors 板块不全问题。
   * 【全局基础数据】板块库为所有用户共享：统一写 SYSTEM_USER_ID=0 全局库（传入 userId 仅用于日志）。
   * 去重：upsertFromHotspot 按 BK 码优先、名称兜底，命中已有概念则更新不新建；
   * 仅建概念（不带成分股），避免为跌幅板块额外调用选股 API。
   */
  async syncHeatRanking(userId: number): Promise<{ conceptsCreated: number; conceptsUpdated: number; errors: string[] }> {
    // 板块库全局共享：写入固定 SYSTEM_USER_ID 全局库，任何用户触发的当日热点刷新都补充同一份
    userId = SYSTEM_USER_ID;
    const out = { conceptsCreated: 0, conceptsUpdated: 0, errors: [] as string[] };
    const heatRefs = hotspotFetchService.readChartBundle()?.today?.heatRefs || [];
    if (!heatRefs.length) {
      logger.warn('[hotspotPoolSync:heat] 今日榜 heatRefs 为空，跳过概念板块补充');
      return out;
    }
    for (const ref of heatRefs) {
      const name = String(ref.name || '').trim();
      if (!name) continue;
      try {
        const upsert = await conceptBoardService.upsertFromHotspot(userId, {
          name,
          boardCode: ref.code ?? null,
          remark: `热度榜自动补充${ref.code ? ` ${ref.code}` : ''}`,
          stocks: [],
        });
        if (upsert.created) out.conceptsCreated += 1;
        else out.conceptsUpdated += 1;
      } catch (e: any) {
        const msg = `热度板块「${name}」补充失败: ${e?.message || e}`;
        logger.warn(msg);
        out.errors.push(msg);
      }
    }
    logger.info(
      `[hotspotPoolSync:heat] user=${userId} 热度榜补充 concepts+${out.conceptsCreated}/~${out.conceptsUpdated} errors=${out.errors.length}`,
    );
    return out;
  }
}

export const hotspotPoolSyncService = new HotspotPoolSyncService();
