/**
 * 单源适配器 — 东财板块指数日K（eastmoney-push2 / eastmoney-push2delay）
 *
 * 两个源同构，仅主机不同（push2 常被 WAF 拦截，push2delay 为延迟镜像），
 * 因此用工厂生成两个 adapter，各自只打自己那台主机，不做内部降级
 * （降级顺序交给工作流编排）。
 */

import {
  DEFAULT_SOURCE_TIMEOUT_MS,
  toErrorMessage,
  withRetry,
} from './helpers.js';
import type { SectorBarData, SourceFetchResult, SourceRuntimeOptions } from './types.js';

const EASTMONEY_UT = 'bd1d9ddb04089700cf9c27f6f7426281';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

interface EastmoneySectorEndpoint {
  sourceKey: string;
  host: string;
}

async function fetchEastmoneySectorBars(
  endpoint: EastmoneySectorEndpoint,
  boardCode: string,
  opts: SourceRuntimeOptions,
): Promise<SourceFetchResult<SectorBarData[]>> {
  const startedAt = Date.now();
  try {
    const code = String(boardCode || '').trim().toUpperCase();
    if (!/^BK\d+$/.test(code)) throw new Error(`无效板块代码: ${boardCode}`);
    const timeoutMs = opts.timeoutMs ?? DEFAULT_SOURCE_TIMEOUT_MS;
    const data = await withRetry(async () => {
      const urlPath =
        `api/qt/stock/kline/get?secid=90.${code}&fields1=f1,f2,f3,f4,f5,f6` +
        `&fields2=f51,f52,f53,f54,f55,f56,f57,f58&klt=101&fqt=1&beg=0&end=20500101&lmt=60` +
        `&ut=${EASTMONEY_UT}`;
      const res = await fetch(`${endpoint.host}/${urlPath}`, {
        headers: { Referer: 'https://quote.eastmoney.com/', 'User-Agent': UA },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as any;
      const rows: string[] = Array.isArray(json?.data?.klines) ? json.data.klines : [];
      const bars: SectorBarData[] = [];
      for (const line of rows) {
        const p = String(line).split(',');
        const date = String(p[0] || '').trim();
        const open = Number.parseFloat(p[1]);
        const close = Number.parseFloat(p[2]);
        const high = Number.parseFloat(p[3]);
        const low = Number.parseFloat(p[4]);
        const volume = Number.parseFloat(p[5]);
        const amount = Number.parseFloat(p[6]);
        if (!date || !Number.isFinite(open) || !Number.isFinite(close)) continue;
        bars.push({ date, open, close, high, low, volume, amount });
      }
      if (!bars.length) throw new Error('板块日K为空');
      return bars;
    }, opts.retry);
    return { ok: true, source: endpoint.sourceKey, data, costMs: Date.now() - startedAt };
  } catch (error) {
    return { ok: false, source: endpoint.sourceKey, error: toErrorMessage(error), costMs: Date.now() - startedAt };
  }
}

/** 东财主域 */
export const sectorEastmoneyAdapter = {
  sourceKey: 'eastmoney-push2',
  fetchBars: (boardCode: string, opts: SourceRuntimeOptions = {}) =>
    fetchEastmoneySectorBars({ sourceKey: 'eastmoney-push2', host: 'https://push2.eastmoney.com' }, boardCode, opts),
};

/** 东财延迟镜像 */
export const sectorEastmoneyDelayAdapter = {
  sourceKey: 'eastmoney-push2delay',
  fetchBars: (boardCode: string, opts: SourceRuntimeOptions = {}) =>
    fetchEastmoneySectorBars(
      { sourceKey: 'eastmoney-push2delay', host: 'https://push2delay.eastmoney.com' },
      boardCode,
      opts,
    ),
};
