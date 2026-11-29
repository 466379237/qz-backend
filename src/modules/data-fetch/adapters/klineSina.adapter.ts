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
import type { KlineRowData, MinuteBar, SourceFetchResult, SourceRuntimeOptions } from './types.js';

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

/** 新浪分钟K原始行（day 形如 "2026-11-27 09:35:00"） */
type SinaMinuteItem = { day?: string; open?: unknown; high?: unknown; low?: unknown; close?: unknown; volume?: unknown; amount?: unknown };

/**
 * 单源适配器 — 新浪分钟K（sina-5m）
 *
 * 与日K同一接口，仅 scale 不同（240=日 / 5=5分钟）。
 * 为什么复用本文件：协议、GBK 以外的解析、volume 股→手 归一与日K完全一致，
 * 单独建文件只会复制同一段解析；sourceKey 单独用 'sina-5m' 便于工作流/审计区分粒度。
 *
 * 注意：新浪分钟K只返回「最近 datalen 根」，不按日期区间查询，因此由调用方
 * 传入足够的 datalen，并在返回结果里按 date 过滤。
 */
export const minuteSinaAdapter = {
  sourceKey: 'sina-5m',

  async fetchDay(
    code: string,
    date: string,
    datalen: number,
    opts: SourceRuntimeOptions = {},
  ): Promise<SourceFetchResult<MinuteBar[]>> {
    const startedAt = Date.now();
    try {
      const timeoutMs = opts.timeoutMs ?? DEFAULT_SOURCE_TIMEOUT_MS;
      const safeLen = Math.min(1970, Math.max(48, Math.floor(datalen) || 48));
      const prefix = getMarketPrefix(code);
      const data = await withRetry(async () => {
        const url =
          `https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData` +
          `?symbol=${prefix}${code}&scale=5&ma=no&datalen=${safeLen}`;
        const response = await fetch(url, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            Referer: 'https://finance.sina.com.cn/',
          },
          signal: AbortSignal.timeout(timeoutMs),
        });
        const json = await response.json();
        const arr = Array.isArray(json) ? (json as SinaMinuteItem[]) : [];
        const target = String(date).slice(0, 10);
        return arr
          .filter((it) => String(it?.day ?? '').slice(0, 10) === target)
          .map((it) => ({
            // "2026-11-27 09:35:00" → "09:35"（区间结束时刻）
            time: String(it?.day ?? '').slice(11, 16),
            open: Number(it?.open),
            high: Number(it?.high),
            low: Number(it?.low),
            close: Number(it?.close),
            volume: (Number(it?.volume) || 0) / 100,
            amount: Number(it?.amount) || 0,
          }));
      }, opts.retry);
      return { ok: true, source: 'sina-5m', data, costMs: Date.now() - startedAt };
    } catch (error) {
      return { ok: false, source: 'sina-5m', error: toErrorMessage(error), costMs: Date.now() - startedAt };
    }
  },
};
