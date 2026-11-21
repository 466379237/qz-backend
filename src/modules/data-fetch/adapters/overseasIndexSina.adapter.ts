/**
 * 单源适配器 — 新浪全球指数（sina-global）
 *
 * 为什么新增：东财 push2 / push2delay 的 ulist.np/get 对服务端请求高频直接断连
 * （fetch failed / UND_ERR_SOCKET，实测 10 次仅 1 次成功），两个东财源共用同一 WAF，
 * 「主源 → 延迟镜像」的降级链实际失效。新浪全球指数接口实测稳定，作为外盘首选源。
 *
 * 报文：GBK；一次请求返回多个指数，按 var hq_str_<code>="..." 分行。
 * 字段口径（各市场不一致，按前缀分别解析）：
 *   gb_*        名称, 最新点位, 涨跌幅%, 行情时间, 涨跌额
 *   rt_hk*      代码, 名称, 开, 昨收, 高, 低, 最新, 涨跌额, 涨跌幅%
 *   int_xx/b_xx 名称, 最新点位, 涨跌额, 涨跌幅%
 *
 * 失败一律返回 ok:false（不抛错），由工作流 branch 决定是否降级到东财。
 */

import { OVERSEAS_INDICES } from '../../../constants/overseasMarket.js';
import { DEFAULT_SOURCE_TIMEOUT_MS, toErrorMessage, withRetry } from './helpers.js';
import type { SourceFetchResult, SourceRuntimeOptions } from './types.js';
import type { OverseasIndexQuoteRaw } from './overseasIndexEastmoney.adapter.js';

const SOURCE_KEY = 'sina-global';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

/** secid → 指数定义（取新浪代码与默认名） */
const DEF_BY_SECID = new Map(OVERSEAS_INDICES.map((item) => [item.secid, item]));

/** 数字归一化：非有限值返回 null（0 是有效涨跌幅，保留） */
function toNum(raw: unknown): number | null {
  const n = Number(String(raw ?? '').trim());
  return Number.isFinite(n) ? n : null;
}

interface ParsedSinaQuote {
  name: string;
  point: number | null;
  change: number | null;
  changePct: number | null;
}

/** 按新浪代码前缀解析单行报文（字段位置各不相同） */
function parseQuoteLine(sinaCode: string, payload: string): ParsedSinaQuote | null {
  const parts = payload.split(',');
  if (sinaCode.startsWith('gb_')) {
    if (parts.length < 5) return null;
    return {
      name: String(parts[0] ?? '').trim(),
      point: toNum(parts[1]),
      change: toNum(parts[4]),
      changePct: toNum(parts[2]),
    };
  }
  if (sinaCode.startsWith('rt_hk')) {
    if (parts.length < 9) return null;
    return {
      name: String(parts[1] ?? '').trim(),
      point: toNum(parts[6]),
      change: toNum(parts[7]),
      changePct: toNum(parts[8]),
    };
  }
  // int_* / b_*：名称, 最新点位, 涨跌额, 涨跌幅%
  if (parts.length < 4) return null;
  return {
    name: String(parts[0] ?? '').trim(),
    point: toNum(parts[1]),
    change: toNum(parts[2]),
    changePct: toNum(parts[3]),
  };
}

async function fetchSinaGlobalQuotes(
  secids: string[],
  opts: SourceRuntimeOptions,
): Promise<SourceFetchResult<OverseasIndexQuoteRaw[]>> {
  const startedAt = Date.now();
  try {
    const targets = secids
      .map((secid) => DEF_BY_SECID.get(String(secid ?? '').trim()))
      .filter((item): item is NonNullable<typeof item> => Boolean(item));
    if (!targets.length) throw new Error('secids 不在外盘指数目录内');

    const timeoutMs = opts.timeoutMs ?? DEFAULT_SOURCE_TIMEOUT_MS;
    const data = await withRetry(async () => {
      const url = `https://hq.sinajs.cn/list=${targets.map((item) => item.sinaCode).join(',')}`;
      const res = await fetch(url, {
        headers: { Referer: 'https://finance.sina.com.cn', 'User-Agent': UA },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const raw = await res.arrayBuffer();
      // 新浪报文为 GBK，解码失败回退 UTF-8（与 sina-hq 适配器同口径）
      let text: string;
      try {
        text = new TextDecoder('gbk').decode(raw);
      } catch {
        text = new TextDecoder('utf-8').decode(raw);
      }

      const payloadByCode = new Map<string, string>();
      for (const match of text.matchAll(/var hq_str_([A-Za-z0-9_]+)="([^"]*)"/g)) {
        payloadByCode.set(match[1], match[2]);
      }

      const quotes: OverseasIndexQuoteRaw[] = [];
      for (const def of targets) {
        const payload = payloadByCode.get(def.sinaCode);
        if (!payload) continue;
        const parsed = parseQuoteLine(def.sinaCode, payload);
        if (!parsed || parsed.point == null) continue;
        quotes.push({
          secid: def.secid,
          code: def.code,
          name: parsed.name || def.name,
          point: parsed.point,
          change: parsed.change,
          changePct: parsed.changePct,
        });
      }
      if (!quotes.some((quote) => quote.point != null && quote.point > 0)) {
        throw new Error('新浪全球指数行情为空');
      }
      return quotes;
    }, opts.retry);

    return { ok: true, source: SOURCE_KEY, data, costMs: Date.now() - startedAt };
  } catch (error) {
    return { ok: false, source: SOURCE_KEY, error: toErrorMessage(error), costMs: Date.now() - startedAt };
  }
}

/** 新浪全球指数（外盘首选源） */
export const overseasIndexSinaAdapter = {
  sourceKey: SOURCE_KEY,
  fetchQuotes: (secids: string[], opts: SourceRuntimeOptions = {}) => fetchSinaGlobalQuotes(secids, opts),
};
