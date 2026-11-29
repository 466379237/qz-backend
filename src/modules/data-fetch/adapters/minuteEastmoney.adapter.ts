/**
 * 单源适配器 — 东财分钟K（eastmoney-5m）
 *
 * 与新浪分钟K互补：东财支持按日期区间查询（beg/end），但只保留最近约 30 个交易日；
 * 新浪只能取「最近 N 根」，但窗口更长（约 42 个交易日）。两者均免费、无需鉴权。
 *
 * 报文：data.klines = ["YYYY-MM-DD HH:mm,开,收,高,低,成交量(手),成交额", ...]
 * 单位为「手」，与技术指标口径一致，不需要像新浪那样 ÷100。
 */

import { getMarketPrefix } from '../utils.js';
import { DEFAULT_SOURCE_TIMEOUT_MS, toErrorMessage, withRetry } from './helpers.js';
import type { MinuteBar, SourceFetchResult, SourceRuntimeOptions } from './types.js';

const SOURCE_KEY = 'eastmoney-5m';

type EmKlineJson = { data?: { klines?: string[]; name?: string; code?: string } };

/** 市场号：沪市 1，深市/北交所 0（与东财 secid 规则一致） */
function secidOf(code: string): string {
  return `${getMarketPrefix(code) === 'sh' ? 1 : 0}.${code}`;
}

/** YYYY-MM-DD → YYYYMMDD */
function compactDate(date: string): string {
  return String(date ?? '').replace(/-/g, '').slice(0, 8);
}

export const minuteEastmoneyAdapter = {
  sourceKey: SOURCE_KEY,

  /**
   * 取指定交易日的 5 分钟K
   * @param code 6 位证券代码
   * @param date YYYY-MM-DD
   */
  async fetchDay(
    code: string,
    date: string,
    opts: SourceRuntimeOptions = {},
  ): Promise<SourceFetchResult<MinuteBar[]>> {
    const startedAt = Date.now();
    try {
      const timeoutMs = opts.timeoutMs ?? DEFAULT_SOURCE_TIMEOUT_MS;
      const day = compactDate(date);
      if (!/^\d{8}$/.test(day)) throw new Error(`无效交易日: ${date}`);
      const data = await withRetry(async () => {
        const url =
          `https://push2his.eastmoney.com/api/qt/stock/kline/get` +
          `?secid=${secidOf(code)}&fields1=f1,f2,f3&fields2=f51,f52,f53,f54,f55,f56,f57` +
          `&klt=5&fqt=0&beg=${day}&end=${day}`;
        const response = await fetch(url, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            Referer: 'https://quote.eastmoney.com/',
          },
          signal: AbortSignal.timeout(timeoutMs),
        });
        const json = (await response.json()) as EmKlineJson;
        const lines = Array.isArray(json?.data?.klines) ? json!.data!.klines! : [];
        return lines.map((line) => {
          const parts = String(line).split(',');
          return {
            // "2026-11-27 09:35" → "09:35"（区间结束时刻）
            time: String(parts[0] ?? '').slice(11, 16),
            open: Number(parts[1]),
            close: Number(parts[2]),
            high: Number(parts[3]),
            low: Number(parts[4]),
            volume: Number(parts[5]) || 0,
            amount: Number(parts[6]) || 0,
          };
        });
      }, opts.retry);
      return { ok: true, source: SOURCE_KEY, data, costMs: Date.now() - startedAt };
    } catch (error) {
      return { ok: false, source: SOURCE_KEY, error: toErrorMessage(error), costMs: Date.now() - startedAt };
    }
  },
};
