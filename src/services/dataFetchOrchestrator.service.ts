import { logger } from '../utils/logger.js';
import { runWorkflow } from '../modules/ai-workflow/engine.js';
import { resolveMarketDataRollout, type MarketDataType } from '../modules/ai-workflow/rollout.service.js';
import { aiWorkflowRunService } from './aiWorkflowRun.service.js';
import { stockDailyBarService } from './stockDailyBar.service.js';
import { systemAlertService } from './systemAlert.service.js';
import { resolveSource } from '../modules/data-fetch/sources.js';
import { classifySecurity } from '../modules/data-fetch/utils.js';
import { assessQuoteFreshness, buildMarketFreshness } from '../modules/data-fetch/marketSession.js';
import type {
  CloseQuote,
  DataSourceLevel,
  FetchResult,
  KlineBar,
  KlineQuery,
  MarketFreshness,
  QuoteData,
  QuoteQuery,
} from '../modules/data-fetch/types.js';
import type { SectorBarData } from '../modules/data-fetch/adapters/types.js';

/**
 * 行情数据获取编排门面
 *
 * 分层职责：
 *   - 数据源管理页：源的增删启停、超时、重试（data_sources 表）；
 *   - 工作流（market_*_v1）：只决定「先调哪个源、失败后调哪个源」；
 *   - 本文件：映射工作流 key → 组装 tool 参数 → 跑工作流 → 按优先序取第一个 ok 的结果 → 映射 FetchResult。
 *
 * 关键约束：
 *   1) 全量走工作流，不再有域/类型开关（见 resolveMarketDataRollout）；
 *   2) 工作流内部源全失败时**不回落 legacy**——同一批源刚失败过，重试只会放大上游请求；
 *   3) adapter / tool 禁止 import 本文件（防递归）。
 */

/** 结果缓存 TTL（毫秒） */
const TTL_QUOTE_MS = 5_000;
const TTL_KLINE_MS = 60_000;
const TTL_SECTOR_MS = 60_000;

/** 各类型的工作流变量优先序（变量名 → source_key） */
const QUOTE_VARS: Array<{ varName: string; sourceKey: string }> = [
  { varName: 'quoteSina', sourceKey: 'sina-hq' },
  { varName: 'quoteEast', sourceKey: 'eastmoney-push2' },
];
// 日K优先序：本地缓存 → 腾讯主源 → 腾讯备用 → 新浪兜底
const KLINE_VARS: Array<{ varName: string; sourceKey: string }> = [
  { varName: 'klineCache', sourceKey: 'db-cache' },
  { varName: 'klineIfzq', sourceKey: 'tencent-ifzq' },
  { varName: 'klineProxy', sourceKey: 'tencent-qq-proxy' },
  { varName: 'klineSina', sourceKey: 'sina-kline' },
];
const SECTOR_VARS: Array<{ varName: string; sourceKey: string }> = [
  { varName: 'sectorMx', sourceKey: 'mx-data' },
  { varName: 'sectorEast', sourceKey: 'eastmoney-push2' },
  { varName: 'sectorDelay', sourceKey: 'eastmoney-push2delay' },
];

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry<unknown>>();
/** 单飞：同 key 并发只跑一次（key 为 workflowKey + 业务参数，粒度足够细） */
const inflight = new Map<string, Promise<unknown>>();

function readCache<T>(key: string): T | null {
  const hit = cache.get(key);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) {
    cache.delete(key);
    return null;
  }
  return hit.value as T;
}

function writeCache<T>(key: string, value: T, ttlMs: number): void {
  cache.set(key, { value, expiresAt: Date.now() + ttlMs });
}

/** 单飞包装：同 key 的并发请求共享同一个 Promise */
async function withSingleFlight<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const running = inflight.get(key);
  if (running) return running as Promise<T>;
  const task = (async () => {
    try {
      return await fn();
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, task);
  return task;
}

function ok<T>(data: T, source: string | null, market?: Partial<MarketFreshness>): FetchResult<T> {
  const level = (source ? resolveSource(source)?.level : null) as DataSourceLevel | null;
  return {
    success: true,
    data,
    source,
    sourceLevel: level ?? 'L2',
    fetchedAt: new Date().toISOString(),
    market: { ...buildMarketFreshness(), ...market },
  };
}

function fail<T = never>(message: string, errorCodeName?: string | null): FetchResult<T> {
  return {
    success: false,
    data: null,
    source: null,
    sourceLevel: null,
    fetchedAt: new Date().toISOString(),
    message,
    errorCodeName: errorCodeName ?? null,
    market: buildMarketFreshness(),
  };
}

/** 工作流整体失败时抛出，携带细分错误码供上层兜底/告警使用 */
class MarketWorkflowError extends Error {
  constructor(
    message: string,
    readonly workflowKey: string,
    readonly runId: number,
    readonly errorCodeName: string | null,
  ) {
    super(message);
    this.name = 'MarketWorkflowError';
  }
}

/** 行情取数失败的人话文案：技术细节只进日志，不进用户提示 */
function describeFetchFailure(errorCodeName: string | null): string {
  if (errorCodeName === 'QUOTA_DAILY_EXCEEDED') {
    return '行情数据服务今日调用额度已用尽，请稍后重试';
  }
  return '行情数据暂时不可用，请稍后重试';
}

/** 组装 tool 节点参数（每个源一份，节点用 paramsFrom 直接引用） */
function buildParamsBySource(entries: Record<string, Record<string, any>>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [sourceKey, params] of Object.entries(entries)) {
    out[sourceKey] = { ...params, source: sourceKey };
  }
  return out;
}

/**
 * 跑一次数据获取工作流，返回按优先序第一个 ok:true 的源结果
 * @returns null 表示工作流执行成功但所有源都失败；抛错表示工作流自身失败
 */
async function runMarketWorkflow(
  type: MarketDataType,
  workflowKey: string,
  input: Record<string, any>,
  varOrder: Array<{ varName: string; sourceKey: string }>,
): Promise<{ sourceKey: string; output: any } | null> {
  const outcome = await runWorkflow({
    workflowKey,
    userId: 0,
    triggerType: 'API',
    input,
    expectedLlmCalls: 0,
  });

  if (outcome.status !== 'SUCCESS') {
    throw new MarketWorkflowError(
      `工作流 ${workflowKey} 执行失败: ${outcome.errorCodeName ?? outcome.status}`,
      workflowKey,
      outcome.runId,
      outcome.errorCodeName ?? null,
    );
  }

  const vars = await aiWorkflowRunService.getRunVars(outcome.runId);
  const byName = new Map(vars.map((item) => [item.varName, item.value]));
  for (const item of varOrder) {
    const value = byName.get(item.varName);
    if (value && value.ok === true) return { sourceKey: item.sourceKey, output: value };
  }
  // 工作流「成功」但所有源都失败：与工作流自身失败同口径走兜底/人话文案
  logger.warn(`[market-data] ${type} 工作流 ${workflowKey} 所有源均失败（runId=${outcome.runId}）`);
  throw new MarketWorkflowError(
    `工作流 ${workflowKey} 所有数据源均失败`,
    workflowKey,
    outcome.runId,
    'ALL_SOURCES_FAILED',
  );
}

/**
 * 工作流执行 + 缓存（无开关、无 legacy 回落）
 * 工作流自身失败直接返回失败；源全失败同样返回失败（run 内已 fail）。
 *
 * 失败时：
 *   1) 配额类错误先落告警（不影响主流程）；
 *   2) 有本地缓存兜底（仅 KLINE）则返回兜底数据，并在 market.staleReason 标注原因；
 *   3) 否则返回人话文案，技术错误只写日志。
 */
async function execute<T>(
  type: MarketDataType,
  cacheKey: string,
  ttlMs: number,
  run: (workflowKey: string) => Promise<FetchResult<T>>,
  options?: { fallback?: () => Promise<FetchResult<T> | null> },
): Promise<FetchResult<T>> {
  const cached = readCache<FetchResult<T>>(cacheKey);
  if (cached) return cached;

  const { workflowKey } = resolveMarketDataRollout(type);
  try {
    const result = await withSingleFlight(cacheKey, () => run(workflowKey));
    if (result.success) writeCache(cacheKey, result, ttlMs);
    return result;
  } catch (error: any) {
    logger.warn(`[market-data] ${type} 工作流失败（${workflowKey}）: ${error?.message || error}`);
    const errorCodeName = error instanceof MarketWorkflowError ? error.errorCodeName : null;
    if (error instanceof MarketWorkflowError && errorCodeName === 'QUOTA_DAILY_EXCEEDED') {
      // 告警失败不影响取数兜底，因此不 await、不向上抛
      void systemAlertService.raiseQuotaExceeded({
        workflowKey: error.workflowKey,
        runId: error.runId,
        detail: error.message,
      });
    }
    const fallback = await options?.fallback?.().catch(() => null);
    if (fallback) {
      // 配额触顶与其他故障的兜底文案区分开，供前端按原因展示（正常缓存命中无 staleReason）
      if (errorCodeName === 'QUOTA_DAILY_EXCEEDED') {
        return { ...fallback, market: { ...fallback.market, staleReason: '行情服务今日额度已用尽，已回退本地缓存' } };
      }
      return fallback;
    }
    return fail<T>(describeFetchFailure(errorCodeName), errorCodeName);
  }
}

/** 读本地日K缓存原始行（仅在缓存开关开启时）；无数据返回 null */
async function readCachedKlineRows(code: string, limit: number): Promise<Array<Record<string, any>> | null> {
  if (!(await stockDailyBarService.isCacheEnabled())) return null;
  const rows = await stockDailyBarService.getRecentBars(code, limit);
  return rows.length ? (rows as unknown as Array<Record<string, any>>) : null;
}

/** 读本地日K缓存并映射为统一 KlineBar */
async function readCachedKlineBars(code: string, limit: number): Promise<KlineBar[] | null> {
  const rows = await readCachedKlineRows(code, limit);
  if (!rows) return null;
  return rows.map((r) => ({
    date: String(r.date),
    open: Number(r.open),
    close: Number(r.close),
    high: Number(r.high),
    low: Number(r.low),
    volume: Number(r.volume) || 0,
    amount: Number(r.amount) || 0,
  }));
}

export const dataFetchOrchestrator = {
  /** 单只实时行情 */
  async getQuote(query: QuoteQuery): Promise<FetchResult<QuoteData>> {
    const code = String(query?.code ?? '').trim();
    if (!/^\d{6}$/.test(code)) return fail(`无效证券代码: ${code}`);

    return execute<QuoteData>(
      'QUOTE',
      `QUOTE:${code}`,
      TTL_QUOTE_MS,
      async (workflowKey) => {
        const input = { paramsBySource: buildParamsBySource({ 'sina-hq': { codes: [code] }, 'eastmoney-push2': { codes: [code] } }) };
        const hit = await runMarketWorkflow('QUOTE', workflowKey, input, QUOTE_VARS);
        if (!hit) return fail(`实时行情全部数据源失败: ${code}`);
        const quote = Array.isArray(hit.output.quotes) ? hit.output.quotes[0] : null;
        if (!quote || !Number.isFinite(quote.price) || quote.price <= 0) {
          return fail(`实时行情无效: ${code}`);
        }
        const data: QuoteData = {
          code: quote.code,
          name: quote.name ?? '',
          type: classifySecurity(code, query?.type),
          price: quote.price,
          prevClose: quote.prevClose ?? 0,
          changePct: quote.changePct ?? 0,
          volume: quote.volume ?? 0,
          volumeText: quote.volumeText ?? '',
          dataDate: quote.dataDate ?? '',
          dataTime: quote.dataTime ?? '',
        };
        // 统一取数层回传「是否盘中 / 行情是否新鲜」，供评估类链路判断是否需要继续分析
        const freshness = assessQuoteFreshness({ dataDate: data.dataDate, dataTime: data.dataTime });
        return ok(data, hit.sourceKey, {
          fresh: freshness.fresh,
          ...(freshness.reason ? { staleReason: freshness.reason } : {}),
        });
      },
    );
  },

  /** 批量实时价格（code → price） */
  async getQuoteBatch(codes: string[]): Promise<FetchResult<Record<string, number>>> {
    const list = (codes || []).map((c) => String(c ?? '').trim()).filter((c) => /^\d{6}$/.test(c));
    if (!list.length) return fail('证券代码列表为空');
    const cacheKey = `QUOTE_BATCH:${[...list].sort().join(',')}`;

    return execute<Record<string, number>>(
      'QUOTE',
      cacheKey,
      TTL_QUOTE_MS,
      async (workflowKey) => {
        const input = {
          paramsBySource: buildParamsBySource({
            'sina-hq': { codes: list },
            'eastmoney-push2': { codes: list },
          }),
        };
        const hit = await runMarketWorkflow('QUOTE', workflowKey, input, QUOTE_VARS);
        if (!hit) return fail(`批量行情全部数据源失败（${list.length} 只）`);
        const prices = hit.output.prices;
        if (!prices || typeof prices !== 'object' || !Object.keys(prices).length) {
          return fail(`批量行情结果为空（${list.length} 只）`);
        }
        return ok(prices as Record<string, number>, hit.sourceKey);
      },
    );
  },

  /** 日K线 */
  async getDailyKline(query: KlineQuery): Promise<FetchResult<KlineBar[]>> {
    const code = String(query?.code ?? '').trim();
    if (!/^\d{6}$/.test(code)) return fail(`无效证券代码: ${code}`);
    const limit = Number(query?.limit) || 120;
    const cacheKey = `KLINE:${code}:${limit}`;

    return execute<KlineBar[]>(
      'KLINE',
      cacheKey,
      TTL_KLINE_MS,
      async (workflowKey) => {
        const input = {
          paramsBySource: buildParamsBySource({
            // 本地缓存首节点（盘后/非交易日才可能命中，判定在 data.kline.cache 内）
            'db-cache': { code, limit },
            'tencent-ifzq': { code, limit },
            'tencent-qq-proxy': { code, limit },
            'sina-kline': { code, limit },
          }),
        };
        const hit = await runMarketWorkflow('KLINE', workflowKey, input, KLINE_VARS);
        const rows: Array<Record<string, any>> = Array.isArray(hit?.output?.rows) ? hit!.output.rows : [];
        if (!rows.length) {
          // 源返回 ok 但内容为空：与全部失败同口径，先尝试本地缓存
          const cachedBars = await readCachedKlineBars(code, limit);
          if (cachedBars?.length) {
            return ok(cachedBars, 'db-cache', { staleReason: '行情工作流不可用，已回退本地缓存' });
          }
          return fail<KlineBar[]>('行情数据暂时不可用，请稍后重试', 'ALL_SOURCES_FAILED');
        }
        const bars: KlineBar[] = rows.map((r) => ({
          date: r.date,
          open: Number(r.open),
          close: Number(r.close),
          high: Number(r.high),
          low: Number(r.low),
          volume: Number(r.volume),
          amount: Number(r.amount) || 0,
        }));
        return ok(bars, hit.sourceKey);
      },
      {
        // 行情工作流整体失败时回退本地日K缓存（如日级 LLM 配额误拦），并在信封里标注 staleReason
        fallback: async () => {
          const bars = await readCachedKlineBars(code, limit);
          if (!bars?.length) return null;
          return ok(bars, 'db-cache', {
            staleReason: '行情工作流不可用，已回退本地缓存',
          });
        },
      },
    );
  },

  /** 权威收盘价（复用 K 线工作流拉 320 根后按交易日裁剪） */
  async getClosePrice(code: string, tradeDate: string): Promise<FetchResult<CloseQuote>> {
    const c = String(code ?? '').trim();
    const t = String(tradeDate ?? '').trim();
    if (!/^\d{6}$/.test(c) || !/^\d{4}-\d{2}-\d{2}$/.test(t)) return fail('无效代码或日期');
    const cacheKey = `CLOSE:${c}:${t}`;
    // 与工作流节点同口径：拉 320 根覆盖 14 天容差窗口与涨跌幅计算
    const limit = 320;

    return execute<CloseQuote>(
      'KLINE',
      cacheKey,
      TTL_KLINE_MS,
      async (workflowKey) => {
        const input = {
          paramsBySource: buildParamsBySource({
            'db-cache': { code: c, limit },
            'tencent-ifzq': { code: c, limit },
            'tencent-qq-proxy': { code: c, limit },
            'sina-kline': { code: c, limit },
          }),
        };
        const hit = await runMarketWorkflow('KLINE', workflowKey, input, KLINE_VARS);
        const rows: Array<Record<string, any>> = Array.isArray(hit?.output?.rows) ? hit!.output.rows : [];
        if (!rows.length) {
          const cachedRowsEmpty = await readCachedKlineRows(c, limit);
          const pickedEmpty = cachedRowsEmpty ? pickCloseQuote(cachedRowsEmpty, t) : null;
          if (pickedEmpty) {
            return ok(pickedEmpty, 'db-cache', { staleReason: '行情工作流不可用，已回退本地缓存' });
          }
          return fail<CloseQuote>('行情数据暂时不可用，请稍后重试', 'ALL_SOURCES_FAILED');
        }
        const picked = pickCloseQuote(rows, t);
        return picked ? ok(picked, hit.sourceKey) : fail(`目标日无有效行情: ${c} @ ${t}`);
      },
      {
        // 与日K一致：工作流整体失败时回退本地缓存，保证复盘/快照类链路可用
        fallback: async () => {
          const cachedRows = await readCachedKlineRows(c, limit);
          if (!cachedRows) return null;
          const picked = pickCloseQuote(cachedRows, t);
          if (!picked) return null;
          return ok(picked, 'db-cache', {
            staleReason: '行情工作流不可用，已回退本地缓存',
          });
        },
      },
    );
  },

  /**
   * 板块日K（东财口径）
   * 妙想源按板块名匹配，这里只有 boardCode，故妙想节点会返回 ok:false 自动跳过，
   * 由东财 push2 / 延迟镜像兜底。
   */
  async getBoardKline(boardCode: string): Promise<FetchResult<SectorBarData[]>> {
    const code = String(boardCode ?? '').trim().toUpperCase();
    if (!/^BK\d+$/.test(code)) return fail(`无效板块代码: ${boardCode}`);
    const cacheKey = `SECTOR:${code}`;

    return execute<SectorBarData[]>(
      'SECTOR',
      cacheKey,
      TTL_SECTOR_MS,
      async (workflowKey) => {
        const input = {
          paramsBySource: buildParamsBySource({
            'mx-data': { boardCode: code },
            'eastmoney-push2': { boardCode: code },
            'eastmoney-push2delay': { boardCode: code },
          }),
        };
        const hit = await runMarketWorkflow('SECTOR', workflowKey, input, SECTOR_VARS);
        const bars = hit?.output?.bars;
        if (!hit || !Array.isArray(bars) || !bars.length) return fail(`板块日K全部数据源失败: ${code}`);
        return ok(bars as SectorBarData[], hit.sourceKey);
      },
    );
  },
};

/** 从 K 线行里取目标交易日的收盘价（与 stockKlineService.getClosePrice 同口径） */
function pickCloseQuote(rows: Array<Record<string, any>>, tradeDate: string): CloseQuote | null {
  let idx = -1;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (String(rows[i].date) <= tradeDate) {
      idx = i;
      break;
    }
  }
  if (idx < 0) return null;

  const bar = rows[idx];
  const targetMs = Date.parse(`${tradeDate}T00:00:00`);
  const barMs = Date.parse(`${String(bar.date)}T00:00:00`);
  if (Number.isFinite(targetMs) && Number.isFinite(barMs) && targetMs - barMs > 14 * 24 * 3600 * 1000) {
    return null;
  }
  const close = Number(bar.close);
  const prevClose = idx > 0 ? Number(rows[idx - 1].close) : null;
  const changePct = prevClose && prevClose > 0
    ? Number((((close - prevClose) / prevClose) * 100).toFixed(2))
    : null;
  return {
    tradeDate: String(bar.date),
    close,
    changePct,
    volume: Number(bar.volume) || 0,
  };
}
