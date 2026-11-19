/**
 * 单源适配器 — 东财全球指数实时行情（eastmoney-push2 / eastmoney-push2delay）
 *
 * 两个源同构（ulist.np/get），仅主机不同：push2 主域常被 WAF 拦截，push2delay 为延迟镜像。
 * 因此用工厂生成两个 adapter，各自只打自己那台主机，不做内部降级（降级顺序交给工作流）。
 *
 * 字段口径：f2=最新点位、f3=涨跌幅、f4=涨跌额、f12=指数代码、f14=指数名称。
 * 非有限值统一置 null，不编造行情数字。
 */

import {
  DEFAULT_SOURCE_TIMEOUT_MS,
  toErrorMessage,
  withRetry,
} from './helpers.js';
import type { SourceFetchResult, SourceRuntimeOptions } from './types.js';

const EASTMONEY_UT = 'fa5fd1943c7b386f172d6893dbfba10b';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

/** 归一后的外盘指数行情（单源口径） */
export interface OverseasIndexQuoteRaw {
  /** 入参 secid，如 100.KS11 */
  secid: string;
  /** 东财指数代码，如 KS11 */
  code: string;
  /** 指数名称（上游 f14） */
  name: string;
  /** 最新点位；上游缺失时为 null */
  point: number | null;
  /** 涨跌额；上游缺失时为 null */
  change: number | null;
  /** 涨跌幅 %；上游缺失时为 null */
  changePct: number | null;
}

interface EastmoneyOverseasEndpoint {
  sourceKey: string;
  host: string;
}

/** 数字归一化：非有限值返回 null（0 是有效涨跌幅，保留） */
function toNum(raw: unknown): number | null {
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

async function fetchEastmoneyOverseasQuotes(
  endpoint: EastmoneyOverseasEndpoint,
  secids: string[],
  opts: SourceRuntimeOptions,
): Promise<SourceFetchResult<OverseasIndexQuoteRaw[]>> {
  const startedAt = Date.now();
  try {
    const list = secids.map((item) => String(item ?? '').trim()).filter(Boolean);
    if (!list.length) throw new Error('secids 不能为空');

    const timeoutMs = opts.timeoutMs ?? DEFAULT_SOURCE_TIMEOUT_MS;
    const data = await withRetry(async () => {
      // secids 只允许数字/字母/点（handler 已校验），逗号保持原样，编码后东财会拒绝请求
      const url =
        `${endpoint.host}/api/qt/ulist.np/get?ut=${EASTMONEY_UT}&fltt=2&invt=2` +
        `&fields=f2,f3,f4,f12,f14&secids=${list.join(',')}`;
      const res = await fetch(url, {
        headers: { Referer: 'https://quote.eastmoney.com/', 'User-Agent': UA },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as any;
      const diff: any[] = Array.isArray(json?.data?.diff) ? json.data.diff : [];
      if (!diff.length) throw new Error('外盘指数行情为空');

      // 上游只回 code，用入参 secid 反查，保证返回能直接映射回市场分组
      const secidByCode = new Map<string, string>();
      for (const secid of list) {
        const code = secid.split('.')[1];
        if (code) secidByCode.set(code, secid);
      }

      const quotes: OverseasIndexQuoteRaw[] = [];
      for (const item of diff) {
        const code = String(item?.f12 ?? '').trim();
        if (!code) continue;
        const point = toNum(item?.f2);
        quotes.push({
          secid: secidByCode.get(code) ?? `100.${code}`,
          code,
          name: String(item?.f14 ?? '').trim(),
          point,
          change: toNum(item?.f4),
          changePct: toNum(item?.f3),
        });
      }
      if (!quotes.some((quote) => quote.point != null && quote.point > 0)) {
        throw new Error('外盘指数无有效点位');
      }
      return quotes;
    }, opts.retry);

    return { ok: true, source: endpoint.sourceKey, data, costMs: Date.now() - startedAt };
  } catch (error) {
    return { ok: false, source: endpoint.sourceKey, error: toErrorMessage(error), costMs: Date.now() - startedAt };
  }
}

/** 东财主域 */
export const overseasIndexEastmoneyAdapter = {
  sourceKey: 'eastmoney-push2',
  fetchQuotes: (secids: string[], opts: SourceRuntimeOptions = {}) =>
    fetchEastmoneyOverseasQuotes({ sourceKey: 'eastmoney-push2', host: 'https://push2.eastmoney.com' }, secids, opts),
};

/** 东财延迟镜像 */
export const overseasIndexEastmoneyDelayAdapter = {
  sourceKey: 'eastmoney-push2delay',
  fetchQuotes: (secids: string[], opts: SourceRuntimeOptions = {}) =>
    fetchEastmoneyOverseasQuotes(
      { sourceKey: 'eastmoney-push2delay', host: 'https://push2delay.eastmoney.com' },
      secids,
      opts,
    ),
};
