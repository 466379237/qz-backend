/**
 * 单源适配器 — 新浪日K（sina-kline）
 *
 * quotes.sina.cn 返回 [{day, open, high, low, close, volume}]，
 * volume 单位为「股」，需 ÷100 归一为「手」才能与腾讯源同口径。
 */

import { getMarketPrefix } from '../utils.js';
import {
  DEFAULT_SOURCE_TIMEOUT_MS,
  toErrorMessage,
  withRetry,
} from './helpers.js';
import type { KlineRowData, SourceFetchResult, SourceRuntimeOptions } from './types.js';

const SOURCE_KEY = 'sina-kline';

type SinaKlineItem = { day?: string; open?: unknown; high?: unknown; low?: unknown; close?: unknown; volume?: unknown };

export const klineSinaAdapter = {
  sourceKey: SOURCE_KEY,

  async fetchRows(
    code: string,
    limit: number,
    _adjust: 'qfq' | 'none',
    opts: SourceRuntimeOptions = {},
  ): Promise<SourceFetchResult<KlineRowData[]>> {
    const startedAt = Date.now();
    try {
      const timeoutMs = opts.timeoutMs ?? DEFAULT_SOURCE_TIMEOUT_MS;
      const prefix = getMarketPrefix(code);
      const data = await withRetry(async () => {
        const url =
          `https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData` +
          `?symbol=${prefix}${code}&scale=240&ma=no&datalen=${limit}`;
        const response = await fetch(url, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            Referer: 'https://finance.sina.com.cn/',
          },
          signal: AbortSignal.timeout(timeoutMs),
        });
        const json = await response.json();
        const arr = Array.isArray(json) ? (json as SinaKlineItem[]) : [];
        return arr.map((it) => ({
          date: String(it?.day ?? ''),
          open: Number(it?.open),
          close: Number(it?.close),
          high: Number(it?.high),
          low: Number(it?.low),
          // 新浪 volume 单位为股 → ÷100 归一为手
          volume: (Number(it?.volume) || 0) / 100,
          amount: 0,
        }));
      }, opts.retry);
      return { ok: true, source: SOURCE_KEY, data, costMs: Date.now() - startedAt };
    } catch (error) {
      return { ok: false, source: SOURCE_KEY, error: toErrorMessage(error), costMs: Date.now() - startedAt };
    }
  },
};
