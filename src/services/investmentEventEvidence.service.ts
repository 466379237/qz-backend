import { logger } from '../utils/logger.js';
import { stockNewsService } from '../modules/data-fetch/providers/stockNews.provider.js';
import {
  extractHost,
  resolveNewsSourceLevel,
} from '../modules/data-fetch/providers/newsSourceLevel.js';
import type {
  EventEvidenceItem,
  EventEvidencePack,
  EventHistoryCandidate,
  EventSearchError,
} from '../modules/data-analysis/providers/business/investmentEventNormalize.js';

const MAX_FACT_EVIDENCE = 10;
const MAX_HISTORY_CASES = 5;
const MAX_EXCERPT = 300;

function toDateStr(value: unknown): string {
  if (!value) return '';
  if (value instanceof Date) {
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
  }
  return String(value).slice(0, 10);
}

function truncate(value: unknown, max = MAX_EXCERPT): string {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/**
 * 投资事件证据检索服务（只读，不写业务库）
 * - 在调用 LLM 前确定性检索事实证据与公开历史案例候选；
 * - 只发送事件标题/发生时间/详情相关关键词，不发送用户备注、持仓、成本；
 * - 任何检索失败都降级为 searchErrors，不抛异常、不阻断事件保存。
 */
export class InvestmentEventEvidenceService {
  async fetchEvidence(params: {
    event: { title: string; occurredAt: Date | string; content?: string | null };
    revision?: { title: string; content?: string | null; occurredAt: Date | string } | null;
  }): Promise<EventEvidencePack> {
    const title = String((params.revision?.title ?? params.event.title) || '').trim().slice(0, 80);
    const occurred = toDateStr(params.revision?.occurredAt ?? params.event.occurredAt);
    const fetchedAt = new Date().toISOString();
    const queries = [
      `${title} 官方 公告 证实 ${occurred}`.trim(),
      `${title} 最新进展 通报 辟谣 ${occurred}`.trim(),
      `${title} 历史 类似事件 案例 影响 回顾`.trim(),
    ];
    if (!title) {
      return {
        fetchedAt,
        factEvidence: [],
        historyCandidates: [],
        searchErrors: [],
        queries,
      };
    }

    const [fact1, fact2, history] = await Promise.all([
      stockNewsService.searchNewsByQuery({ query: queries[0], maxItems: 8 }).catch((e: any) => ({
        ok: false, items: [], error: 'MX_ERROR', costMs: 0, _msg: e?.message,
      })),
      stockNewsService.searchNewsByQuery({ query: queries[1], maxItems: 8 }).catch((e: any) => ({
        ok: false, items: [], error: 'MX_ERROR', costMs: 0, _msg: e?.message,
      })),
      stockNewsService.searchNewsByQuery({ query: queries[2], maxItems: 6 }).catch((e: any) => ({
        ok: false, items: [], error: 'MX_ERROR', costMs: 0, _msg: e?.message,
      })),
    ]);

    const searchErrors: EventSearchError[] = [];
    if (!fact1.ok) searchErrors.push({ queryType: 'FACT', code: fact1.error || 'MX_ERROR' });
    if (!fact2.ok) searchErrors.push({ queryType: 'FACT', code: fact2.error || 'MX_ERROR' });
    if (!history.ok) searchErrors.push({ queryType: 'HISTORY', code: history.error || 'MX_ERROR' });

    const factItems = [...(fact1.ok ? fact1.items : []), ...(fact2.ok ? fact2.items : [])];
    const seenFact = new Set<string>();
    const dedupFact = factItems.filter((it) => {
      const key = `${it.sourceUrl || ''}|${it.title}|${it.date || ''}`;
      if (seenFact.has(key)) return false;
      seenFact.add(key);
      return true;
    });
    // 先按来源级别（A > B > C），再按日期倒序
    const levelRank = { A: 0, B: 1, C: 2 } as const;
    dedupFact.sort((a, b) => {
      const la = levelRank[resolveNewsSourceLevel(a.sourceUrl)];
      const lb = levelRank[resolveNewsSourceLevel(b.sourceUrl)];
      if (la !== lb) return la - lb;
      return String(b.date || '').localeCompare(String(a.date || ''));
    });
    const factEvidence: EventEvidenceItem[] = dedupFact.slice(0, MAX_FACT_EVIDENCE).map((it, idx) => {
      const host = extractHost(it.sourceUrl);
      return {
        evidenceId: `E${idx + 1}`,
        sourceLevel: resolveNewsSourceLevel(it.sourceUrl),
        publisher: it.institution || host || '未知来源',
        title: it.title,
        url: it.sourceUrl || '',
        publishedAt: it.date || null,
        excerpt: truncate(it.content),
      };
    });

    const seenHistory = new Set<string>();
    const historyItems = (history.ok ? history.items : []).filter((it) => {
      const key = `${it.sourceUrl || ''}|${it.title}|${it.date || ''}`;
      if (seenHistory.has(key)) return false;
      seenHistory.add(key);
      return true;
    });
    historyItems.sort((a, b) => {
      const la = levelRank[resolveNewsSourceLevel(a.sourceUrl)];
      const lb = levelRank[resolveNewsSourceLevel(b.sourceUrl)];
      if (la !== lb) return la - lb;
      return String(a.date || '').localeCompare(String(b.date || ''));
    });
    const historyCandidates: EventHistoryCandidate[] = historyItems.slice(0, MAX_HISTORY_CASES).map((it, idx) => ({
      historyId: `H${idx + 1}`,
      title: it.title,
      eventDate: it.date || null,
      publishedAt: it.date || null,
      summary: truncate(it.content),
      sourceUrl: it.sourceUrl || null,
    }));

    logger.info(
      `[investment-event-evidence] queries=${queries.length} fact=${factEvidence.length} history=${historyCandidates.length} errors=${searchErrors.map((e) => e.code).join(',') || 'none'}`,
    );

    return { fetchedAt, factEvidence, historyCandidates, searchErrors, queries };
  }
}

export const investmentEventEvidenceService = new InvestmentEventEvidenceService();
