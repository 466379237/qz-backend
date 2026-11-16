/**
 * 单源适配器 — 东财 push2 实时行情（eastmoney-push2）
 *
 * 从 stockPrice.provider.ts 的东财兜底迁出：字段 f43/f60/f170/f47/f86/f58，
 * 成交量「手」→「股」×100，时间戳秒/毫秒统一。
 */

import { getMarketPrefix } from '../utils.js';
import {
  DEFAULT_SOURCE_TIMEOUT_MS,
  formatVolumeText,
  toErrorMessage,
  withRetry,
} from './helpers.js';
import type { RealtimeQuoteSnapshot, SourceFetchResult, SourceRuntimeOptions } from './types.js';

const SOURCE_KEY = 'eastmoney-push2';

export const quoteEastmoneyAdapter = {
  sourceKey: SOURCE_KEY,

  /** 单只实时行情（secid 市场：沪市 sh=1，深/北=0） */
  async fetchOne(code: string, opts: SourceRuntimeOptions = {}): Promise<SourceFetchResult<RealtimeQuoteSnapshot>> {
    const startedAt = Date.now();
    try {
      const timeoutMs = opts.timeoutMs ?? DEFAULT_SOURCE_TIMEOUT_MS;
      const data = await withRetry(async () => {
        const secidMarket = getMarketPrefix(code) === 'sh' ? 1 : 0;
        const url =
          `https://push2.eastmoney.com/api/qt/stock/get` +
          `?ut=fa5fd1943c7b386f172d6893dbfba10b&invt=2&fltt=2&secure=1` +
          `&fields=f43,f47,f57,f58,f60,f86,f170&secid=${secidMarket}.${code}`;
        const resp = await fetch(url, {
          headers: { Referer: 'https://quote.eastmoney.com/' },
          signal: AbortSignal.timeout(timeoutMs),
        });
        const json = (await resp.json()) as any;
        const d = json?.data || {};
        const price = Number(d.f43);
        if (!Number.isFinite(price) || price <= 0) {
          throw new Error(`东财无效价格: ${d.f43}`);
        }
        const prevClose = Number(d.f60) || 0;
        const rawPct = Number(d.f170);
        const changePct = Number.isFinite(rawPct)
          ? Number(rawPct)
          : prevClose > 0
            ? Number((((price - prevClose) / prevClose) * 100).toFixed(2))
            : 0;
        const volumeHands = Number(d.f47);
        const volume = Number.isFinite(volumeHands) && volumeHands > 0 ? Math.round(volumeHands * 100) : 0;

        // f86 可能返回毫秒(13位)或秒(10位)时间戳，统一转毫秒；异常回退当前时间
        const ts = Number(d.f86);
        let tsMs = 0;
        if (Number.isFinite(ts) && ts > 0) tsMs = ts < 1e12 ? ts * 1000 : ts;
        const time = new Date(tsMs || Date.now());
        const pad = (n: number) => String(n).padStart(2, '0');
        const dataDate = `${time.getFullYear()}-${pad(time.getMonth() + 1)}-${pad(time.getDate())}`;
        const dataTime = `${pad(time.getHours())}:${pad(time.getMinutes())}:${pad(time.getSeconds())}`;

        return {
          code,
          name: String(d.f58 || '').trim(),
          price,
          prevClose,
          changePct,
          volume,
          volumeText: formatVolumeText(volume),
          dataDate,
          dataTime,
        } satisfies RealtimeQuoteSnapshot;
      }, opts.retry);
      return { ok: true, source: SOURCE_KEY, data, costMs: Date.now() - startedAt };
    } catch (error) {
      return { ok: false, source: SOURCE_KEY, error: toErrorMessage(error), costMs: Date.now() - startedAt };
    }
  },
};
