/**
 * 单源适配器 — 腾讯日K（tencent-ifzq / tencent-qq-proxy）
 *
 * 两个源协议完全同构（仅主机不同），因此共用同一份解析：
 *   web.ifzq.gtimg.cn        → tencent-ifzq（主源）
 *   proxy.finance.qq.com     → tencent-qq-proxy（备用）
 * 返回结构 data.{prefix}{code}.{qfqday|day}，每根 [日期,开盘,收盘,最高,最低,成交量(手)]。
 */

import { getMarketPrefix } from '../utils.js';
import {
  DEFAULT_SOURCE_TIMEOUT_MS,
  toErrorMessage,
  withRetry,
} from './helpers.js';
import type { KlineRowData, SourceFetchResult, SourceRuntimeOptions } from './types.js';

type TencentKlineJson = {
  data?: Record<string, { qfqday?: string[][]; day?: string[][] }>;
};

interface TencentKlineEndpoint {
  /** 与 data_sources.source_key 一致 */
  sourceKey: string;
  /** 完整 URL 前缀（不含 param） */
  urlBase: string;
}

async function fetchTencentKline(
  endpoint: TencentKlineEndpoint,
  code: string,
  limit: number,
  adjust: 'qfq' | 'none',
  opts: SourceRuntimeOptions,
): Promise<SourceFetchResult<KlineRowData[]>> {
  const startedAt = Date.now();
  try {
    const timeoutMs = opts.timeoutMs ?? DEFAULT_SOURCE_TIMEOUT_MS;
    const prefix = getMarketPrefix(code);
    const fq = adjust === 'none' ? '' : 'qfq';
    const data = await withRetry(async () => {
      const url = `${endpoint.urlBase}?param=${prefix}${code},day,,,${limit},${fq}`;
      const response = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
          Referer: 'https://gu.qq.com/',
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      // WAF 拦截时返回 HTML，这里会抛 JSON 解析错，由上层降级切源
      const json = (await response.json()) as TencentKlineJson;
      const node = json?.data?.[`${prefix}${code}`];
      const rows: string[][] = node?.qfqday || node?.day || [];
      return rows.map(([date, open, close, high, low, volume]) => ({
        date,
        open: Number(open),
        close: Number(close),
        high: Number(high),
        low: Number(low),
        volume: Number(volume),
        amount: 0,
      }));
    }, opts.retry);
    return { ok: true, source: endpoint.sourceKey, data, costMs: Date.now() - startedAt };
  } catch (error) {
    return { ok: false, source: endpoint.sourceKey, error: toErrorMessage(error), costMs: Date.now() - startedAt };
  }
}

/** 腾讯主源 web.ifzq.gtimg.cn */
export const klineTencentIfzqAdapter = {
  sourceKey: 'tencent-ifzq',
  fetchRows: (code: string, limit: number, adjust: 'qfq' | 'none', opts: SourceRuntimeOptions = {}) =>
    fetchTencentKline(
      { sourceKey: 'tencent-ifzq', urlBase: 'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get' },
      code,
      limit,
      adjust,
      opts,
    ),
};

/** 腾讯备用 proxy.finance.qq.com（同结构同单位） */
export const klineTencentProxyAdapter = {
  sourceKey: 'tencent-qq-proxy',
  fetchRows: (code: string, limit: number, adjust: 'qfq' | 'none', opts: SourceRuntimeOptions = {}) =>
    fetchTencentKline(
      { sourceKey: 'tencent-qq-proxy', urlBase: 'https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get' },
      code,
      limit,
      adjust,
      opts,
    ),
};
