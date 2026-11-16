/**
 * 单源适配器 — 新浪实时行情（sina-hq）
 *
 * 从 stockPrice.provider.ts 原样迁出「只打新浪」的请求与解析：
 *   - 报文 GBK，必须按 GBK 解码，否则名称乱码；
 *   - 单只 / 批量 / 批量快照三种形态共用同一套正则解析；
 *   - 失败一律返回 ok:false，不抛错（由调用方决定降级）。
 */

import { isLikelyGarbledName, getMarketPrefix } from '../utils.js';
import {
  DEFAULT_SOURCE_TIMEOUT_MS,
  formatVolumeText,
  toErrorMessage,
  withRetry,
} from './helpers.js';
import type { RealtimeQuoteSnapshot, SourceFetchResult, SourceRuntimeOptions } from './types.js';

const SOURCE_KEY = 'sina-hq';
const SINA_HEADERS = {
  Referer: 'https://finance.sina.com.cn',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
};

/** 新浪报文按 GBK 解码（Node full-icu 内置支持），解码失败回退 UTF-8 */
async function fetchSinaText(url: string, timeoutMs: number): Promise<string> {
  const response = await fetch(url, {
    headers: SINA_HEADERS,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const raw = await response.arrayBuffer();
  try {
    return new TextDecoder('gbk').decode(raw);
  } catch {
    return new TextDecoder('utf-8').decode(raw);
  }
}

/** 解析单只股票行情行（var hq_str_sz000333="名称,开盘,昨收,最新价,..."） */
function parseSingleQuoteLine(text: string, code: string): RealtimeQuoteSnapshot {
  const match = text.match(/="([^"]*)"/);
  if (!match?.[1]) {
    throw new Error(`无法解析股价数据: ${text.slice(0, 120)}`);
  }
  const parts = match[1].split(',');
  const price = parseFloat(parts[3]);
  const prevClose = parseFloat(parts[2]);
  const volume = parseFloat(parts[8]);
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error(`无效的价格: ${parts[3]}`);
  }
  const changePct = Number.isFinite(prevClose) && prevClose > 0
    ? Number((((price - prevClose) / prevClose) * 100).toFixed(2))
    : 0;
  const dataDate = String(parts[30] || '').trim();
  const dataTime = String(parts[31] || '').trim();
  const rawName = String(parts[0] || '').trim();
  const name = !isLikelyGarbledName(rawName) ? rawName : '';

  return {
    code,
    name,
    price,
    prevClose: Number.isFinite(prevClose) ? prevClose : 0,
    changePct,
    volume: Number.isFinite(volume) ? volume : 0,
    volumeText: formatVolumeText(volume),
    dataDate,
    dataTime,
  };
}

export const quoteSinaAdapter = {
  sourceKey: SOURCE_KEY,

  /** 单只实时行情 */
  async fetchOne(code: string, opts: SourceRuntimeOptions = {}): Promise<SourceFetchResult<RealtimeQuoteSnapshot>> {
    const startedAt = Date.now();
    try {
      const timeoutMs = opts.timeoutMs ?? DEFAULT_SOURCE_TIMEOUT_MS;
      const data = await withRetry(async () => {
        const market = getMarketPrefix(code);
        const text = await fetchSinaText(`https://hq.sinajs.cn/list=${market}${code}`, timeoutMs);
        return parseSingleQuoteLine(text, code);
      }, opts.retry);
      return { ok: true, source: SOURCE_KEY, data, costMs: Date.now() - startedAt };
    } catch (error) {
      return { ok: false, source: SOURCE_KEY, error: toErrorMessage(error), costMs: Date.now() - startedAt };
    }
  },

  /** 批量实时价格（code → price） */
  async fetchPrices(codes: string[], opts: SourceRuntimeOptions = {}): Promise<SourceFetchResult<Record<string, number>>> {
    const startedAt = Date.now();
    try {
      const timeoutMs = opts.timeoutMs ?? DEFAULT_SOURCE_TIMEOUT_MS;
      const data = await withRetry(async () => {
        const symbols = codes.map((code) => `${getMarketPrefix(code)}${code}`);
        const text = await fetchSinaText(`https://hq.sinajs.cn/list=${symbols.join(',')}`, timeoutMs);
        const prices: Record<string, number> = {};
        for (const line of text.split('\n')) {
          const match = line.match(/hq_str_(sh|sz|bj)(\d+)="([^"]+)"/);
          if (match && match[3]) {
            const parts = match[3].split(',');
            const price = parseFloat(parts[3]);
            if (!isNaN(price) && price > 0) prices[match[2]] = price;
          }
        }
        return prices;
      }, opts.retry);
      return { ok: true, source: SOURCE_KEY, data, costMs: Date.now() - startedAt };
    } catch (error) {
      return { ok: false, source: SOURCE_KEY, error: toErrorMessage(error), costMs: Date.now() - startedAt };
    }
  },

  /** 批量行情快照（价 / 昨收 / 成交量） */
  async fetchSnapshots(
    codes: string[],
    opts: SourceRuntimeOptions = {},
  ): Promise<SourceFetchResult<Record<string, { price: number; prevClose: number; volume: number }>>> {
    const startedAt = Date.now();
    try {
      const timeoutMs = opts.timeoutMs ?? DEFAULT_SOURCE_TIMEOUT_MS;
      const data = await withRetry(async () => {
        const symbols = codes.map((code) => `${getMarketPrefix(code)}${code}`);
        const text = await fetchSinaText(`https://hq.sinajs.cn/list=${symbols.join(',')}`, timeoutMs);
        const snapshots: Record<string, { price: number; prevClose: number; volume: number }> = {};
        for (const line of text.split('\n')) {
          const match = line.match(/hq_str_(sh|sz|bj)(\d+)="([^"]+)"/);
          if (match && match[3]) {
            const parts = match[3].split(',');
            const price = parseFloat(parts[3]);
            const prevClose = parseFloat(parts[2]);
            const volume = parseFloat(parts[8]);
            if (!isNaN(price) && price > 0) {
              snapshots[match[2]] = {
                price,
                prevClose: Number.isFinite(prevClose) ? prevClose : 0,
                volume: Number.isFinite(volume) ? volume : 0,
              };
            }
          }
        }
        return snapshots;
      }, opts.retry);
      return { ok: true, source: SOURCE_KEY, data, costMs: Date.now() - startedAt };
    } catch (error) {
      return { ok: false, source: SOURCE_KEY, error: toErrorMessage(error), costMs: Date.now() - startedAt };
    }
  },
};
