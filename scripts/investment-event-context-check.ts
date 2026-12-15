/**
 * 事件分析 v2 与复盘事件上下文纯规则自检（无外部网络 / 无 LLM / 无 DB 写）
 * 用法：npx tsx scripts/investment-event-context-check.ts
 */
import {
  buildInvestmentEventPromptV2,
  normalizeInvestmentEventResultV2,
  type EventEvidencePack,
} from '../src/modules/data-analysis/providers/business/investmentEventNormalize.js';
import { resolveNewsSourceLevel } from '../src/modules/data-fetch/providers/newsSourceLevel.js';
import { normalizeSectorName } from '../src/services/investmentEventSector.service.js';
import { evaluateEventImpactPeriod } from '../src/services/investmentEventReview.service.js';

let passed = 0;
let failed = 0;
function check(name: string, condition: any, detail?: any) {
  if (condition) {
    passed += 1;
  } else {
    failed += 1;
    console.error(`FAIL: ${name}`, detail !== undefined ? JSON.stringify(detail) : '');
  }
}

const now = new Date('2026-12-15T10:00:00.000Z');
const evidencePack: EventEvidencePack = {
  fetchedAt: '2026-12-15T09:55:00.000Z',
  factEvidence: [
    { evidenceId: 'E1', sourceLevel: 'A', publisher: '交易所', title: '官方公告', url: 'https://www.sse.com.cn/a', publishedAt: '2026-12-14', excerpt: '确认发布' },
    { evidenceId: 'E2', sourceLevel: 'C', publisher: '自媒体', title: '网传消息', url: 'https://example.com/b', publishedAt: '2026-12-15', excerpt: '传闻' },
  ],
  historyCandidates: [
    { historyId: 'H1', title: '历史类似事件', eventDate: '2024-05-01', publishedAt: '2024-05-02', summary: '当年同类政策发布', sourceUrl: 'https://www.cs.com.cn/h' },
  ],
  searchErrors: [],
  queries: ['q1', 'q2', 'q3'],
};

const baseRaw = {
  summary: '测试事件摘要',
  verification: { status: 'VERIFIED', confidence: 0.8, conclusion: '已确认', evidence: [{ evidenceId: 'E1', stance: 'SUPPORT' }] },
  historicalCases: { status: 'FOUND', conclusion: '有案例', items: [{ historyId: 'H1', similarity: 0.7, difference: '规模不同' }] },
  impact: {
    direction: 'POSITIVE',
    strength: 'MEDIUM',
    startDate: '2026-12-14',
    endDate: '2026-12-20',
    longTerm: false,
    periodBasis: '依据发酵周期',
    transmission: '政策→行业订单',
    sectors: [{ rawName: '人工智能', sectorName: '人工智能', direction: 'POSITIVE', strength: 'MEDIUM', relevance: 'DIRECT', reason: '需求提升' }],
    stocks: [{ code: '600000', name: '示例股票', direction: 'POSITIVE', reason: '受益' }],
    risks: ['落地不及预期'],
  },
};

async function main() {
  // 1) 正常 v2 归一化
  const okRes = await normalizeInvestmentEventResultV2({
    raw: baseRaw,
    evidencePack,
    eventMeta: { eventId: 1, revisionId: 2, triggerType: 'AI' },
    now,
  });
  check('valid result ok', okRes.ok === true);
  if (okRes.ok) {
    check('verified status kept', okRes.analysis.verification.status === 'VERIFIED');
    check('evidence hydrated from pack (no model url)', okRes.analysis.verification.evidence[0].url === 'https://www.sse.com.cn/a');
    check('history hydrated from pack', okRes.analysis.historicalCases.items[0].title === '历史类似事件');
    check('server dates written', okRes.analysis.generatedAt === now.toISOString() && okRes.analysis.informationCutoffAt === evidencePack.fetchedAt);
    check('partial false', okRes.partial === false);
  }

  // 2) 证据不足 / 引用 C 级 / 伪造引用 → 强制 UNVERIFIABLE
  const fakeRaw = JSON.parse(JSON.stringify(baseRaw));
  fakeRaw.verification.evidence = [{ evidenceId: 'E2', stance: 'SUPPORT' }, { evidenceId: 'E99', stance: 'SUPPORT' }];
  fakeRaw.historicalCases.items = [{ historyId: 'H99', similarity: 0.9 }];
  const fakeRes = await normalizeInvestmentEventResultV2({
    raw: fakeRaw,
    evidencePack,
    eventMeta: { eventId: 1, revisionId: 2, triggerType: 'AI' },
    now,
  });
  check('fake evidence downgraded', fakeRes.ok === true && fakeRes.analysis.verification.status === 'UNVERIFIABLE', fakeRes);
  if (fakeRes.ok) {
    check('fake E99 dropped', fakeRes.analysis.verification.evidence.every((e) => e.evidenceId !== 'E99'));
    check('fake H99 dropped -> NONE_FOUND', fakeRes.analysis.historicalCases.items.length === 0 && fakeRes.analysis.historicalCases.status === 'NONE_FOUND');
  }

  // 3) 外部检索失败 → partial + UNVERIFIABLE + INSUFFICIENT_DATA
  const failedPack: EventEvidencePack = { ...evidencePack, factEvidence: [], historyCandidates: [], searchErrors: [{ queryType: 'FACT', code: 'MX_TIMEOUT' }] };
  const failedRes = await normalizeInvestmentEventResultV2({
    raw: baseRaw,
    evidencePack: failedPack,
    eventMeta: { eventId: 1, revisionId: 2, triggerType: 'AI' },
    now,
  });
  check('search error partial true', failedRes.ok === true && failedRes.partial === true);
  if (failedRes.ok) {
    check('search error forces UNVERIFIABLE', failedRes.analysis.verification.status === 'UNVERIFIABLE');
    check('search error history INSUFFICIENT_DATA', failedRes.analysis.historicalCases.status === 'INSUFFICIENT_DATA' && failedRes.analysis.historicalCases.items.length === 0);
  }

  // 4) 日期校验与 longTerm
  const badDateRaw = JSON.parse(JSON.stringify(baseRaw));
  badDateRaw.impact.startDate = '2026-13-40';
  const badDateRes = await normalizeInvestmentEventResultV2({
    raw: badDateRaw,
    evidencePack,
    eventMeta: { eventId: 1, revisionId: 2, triggerType: 'AI' },
    now,
  });
  check('invalid date rejected', badDateRes.ok === false && (badDateRes as any).errors.some((e: any) => e.path === 'impact.startDate'));

  const reverseRaw = JSON.parse(JSON.stringify(baseRaw));
  reverseRaw.impact.startDate = '2026-12-20';
  reverseRaw.impact.endDate = '2026-12-14';
  const reverseRes = await normalizeInvestmentEventResultV2({
    raw: reverseRaw,
    evidencePack,
    eventMeta: { eventId: 1, revisionId: 2, triggerType: 'AI' },
    now,
  });
  check('reversed date rejected', reverseRes.ok === false);

  const longRaw = JSON.parse(JSON.stringify(baseRaw));
  longRaw.impact.longTerm = true;
  longRaw.impact.endDate = '2026-12-20';
  const longRes = await normalizeInvestmentEventResultV2({
    raw: longRaw,
    evidencePack,
    eventMeta: { eventId: 1, revisionId: 2, triggerType: 'AI' },
    now,
  });
  check('longTerm clears endDate', longRes.ok === true && longRes.analysis.impact.longTerm === true && longRes.analysis.impact.endDate === null);

  // 5) 有效期硬规则
  check('period inclusive end day', evaluateEventImpactPeriod({ startDate: '2026-12-14', endDate: '2026-12-20', longTerm: false }, '2026-12-20').ok === true);
  check('period inclusive start day', evaluateEventImpactPeriod({ startDate: '2026-12-14', endDate: '2026-12-20', longTerm: false }, '2026-12-14').ok === true);
  check('period not started', evaluateEventImpactPeriod({ startDate: '2026-12-14', endDate: '2026-12-20', longTerm: false }, '2026-12-13').reasonCode === 'NOT_STARTED');
  check('period expired', evaluateEventImpactPeriod({ startDate: '2026-12-14', endDate: '2026-12-20', longTerm: false }, '2026-12-21').reasonCode === 'EXPIRED');
  check('period unknown', evaluateEventImpactPeriod({ startDate: '2026-12-14', endDate: null, longTerm: false }, '2026-12-15').reasonCode === 'UNKNOWN_PERIOD');
  check('period longTerm valid', evaluateEventImpactPeriod({ startDate: '2026-12-14', endDate: null, longTerm: true }, '2027-06-01').ok === true);

  // 6) 来源分级与板块归一化
  check('source level A', resolveNewsSourceLevel('https://www.sse.com.cn/xx') === 'A');
  check('source level B', resolveNewsSourceLevel('https://finance.eastmoney.com/news/1') === 'B');
  check('source level C unknown', resolveNewsSourceLevel('https://some-blog.example.com/a') === 'C');
  check('source level C empty', resolveNewsSourceLevel('') === 'C');
  check('sector name normalized', normalizeSectorName(' 人工智能－AI ') === normalizeSectorName('人工智能-AI'));

  // 7) 提示词包含证据编号与硬约束，且不携带备注字段
  const prompt = buildInvestmentEventPromptV2({
    event: { title: '测试事件', content: '事件详情', occurredAt: '2026-12-14T00:00:00.000Z', level: 'HIGH', status: 'FOLLOWING' },
    evidencePack,
  });
  check('prompt contains evidence id', prompt.includes('[E1]') && prompt.includes('[H1]'));
  check('prompt warns no fabrication', prompt.includes('未检索到证据不等于证伪') && prompt.includes('不得编造'));
  check('prompt excludes private note field', !prompt.includes('持仓成本') && !prompt.includes('账户'));

  console.log(`passed=${passed} failed=${failed}`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error('check script crashed:', error);
  process.exitCode = 1;
});
