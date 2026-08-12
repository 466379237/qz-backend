import { conceptBoardService } from './conceptBoard.service.js';
import { stockPoolService } from './stockPool.service.js';
import { hotspotFetchService } from './hotspotFetch.service.js';
import { logger } from '../utils/logger.js';
import type { HotspotPeriod } from './hotspotSnapshot.service.js';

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
  async syncPeriodRecommends(userId: number, period: HotspotPeriod): Promise<HotspotPoolSyncResult> {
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
}

export const hotspotPoolSyncService = new HotspotPoolSyncService();
