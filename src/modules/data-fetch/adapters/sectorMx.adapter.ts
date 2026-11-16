/**
 * 单源适配器 — 妙想板块每日收盘价（mx-data）
 *
 * 妙想的批量/限频/缓存策略已经沉淀在 boardKlineProvider.getMxBoardDailyCloses 里，
 * 这里只做「单源包装」：把一次查询结果归一成 SourceFetchResult，
 * 不复制限频逻辑，也不反向依赖门面（防递归）。
 */

import { boardKlineProvider } from '../providers/boardKline.provider.js';
import { toErrorMessage, withRetry } from './helpers.js';
import type { SectorCloseSeries, SourceFetchResult, SourceRuntimeOptions } from './types.js';

const SOURCE_KEY = 'mx-data';

export const sectorMxAdapter = {
  sourceKey: SOURCE_KEY,

  /**
   * 按板块名称取近 N 日收盘序列
   * @param board 板块名 + 板块码（板块码仅作消歧锚点）
   */
  async fetchCloses(
    board: { name: string; boardCode?: string | null },
    opts: SourceRuntimeOptions = {},
  ): Promise<SourceFetchResult<SectorCloseSeries>> {
    const startedAt = Date.now();
    try {
      const data = await withRetry(async () => {
        const map = await boardKlineProvider.getMxBoardDailyCloses([
          { name: String(board.name ?? '').trim(), boardCode: board.boardCode ? String(board.boardCode) : null },
        ]);
        const hit = map.get(String(board.name ?? '').trim());
        if (!hit || !Array.isArray(hit.closes) || !hit.closes.length) {
          throw new Error(`妙想未返回板块收盘序列: ${board.name}`);
        }
        return { dates: hit.dates, closes: hit.closes } satisfies SectorCloseSeries;
      }, opts.retry);
      return { ok: true, source: SOURCE_KEY, data, costMs: Date.now() - startedAt };
    } catch (error) {
      return { ok: false, source: SOURCE_KEY, error: toErrorMessage(error), costMs: Date.now() - startedAt };
    }
  },
};
