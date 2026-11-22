import { aiToolService, stripRouteFields, type AllowedAiTool, type ReadOnlyGateResult } from '../../../services/aiTool.service.js';
import { stockPoolService } from '../../../services/stockPool.service.js';
import { holdingService } from '../../../services/holding.service.js';
import { calendarEventService } from '../../../services/calendarEvent.service.js';
import { hotspotService } from '../../../services/hotspot.service.js';
import { doTQuoteService } from '../../../services/doTQuote.service.js';
import { quoteProvider } from '../../data-fetch/providers/quote.provider.js';
import { holderProvider } from '../../data-fetch/providers/holder.provider.js';
import { marginProvider } from '../../data-fetch/providers/margin.provider.js';
import { stockKlineService } from '../../data-fetch/providers/stockKline.provider.js';
import { sectorHeatService } from '../../data-fetch/providers/sectorHeat.provider.js';
import { stockLookupService } from '../../data-fetch/providers/stockLookup.provider.js';
import { strategyIndicatorService } from '../../data-analysis/providers/strategyIndicator.provider.js';
import { reviewService } from '../../data-analysis/providers/business/review.provider.js';
import { marketBreadthService } from '../../data-fetch/providers/marketBreadth.provider.js';
import { ragService } from '../../../services/rag.service.js';
import { getDb } from '../../../config/database.js';
import { aiWorkflowStepRuns } from '../../../db/schema.js';
import { generateUuid } from '../../../utils/uuid.js';
import { logger } from '../../../utils/logger.js';
import { validateToolParams } from '../toolSchema.js';
import { dataSourceService } from '../../../services/dataSource.service.js';
import { stockDailyBarService } from '../../../services/stockDailyBar.service.js';
import { quoteSinaAdapter } from '../../data-fetch/adapters/quoteSina.adapter.js';
import { quoteEastmoneyAdapter } from '../../data-fetch/adapters/quoteEastmoney.adapter.js';
import { klineTencentIfzqAdapter, klineTencentProxyAdapter } from '../../data-fetch/adapters/klineTencent.adapter.js';
import { klineSinaAdapter } from '../../data-fetch/adapters/klineSina.adapter.js';
import { sectorMxAdapter } from '../../data-fetch/adapters/sectorMx.adapter.js';
import { sectorEastmoneyAdapter, sectorEastmoneyDelayAdapter } from '../../data-fetch/adapters/sectorEastmoney.adapter.js';
import {
  overseasIndexEastmoneyAdapter,
  overseasIndexEastmoneyDelayAdapter,
} from '../../data-fetch/adapters/overseasIndexEastmoney.adapter.js';
import { overseasIndexSinaAdapter } from '../../data-fetch/adapters/overseasIndexSina.adapter.js';

/**
 * 只读工具执行入口（拆解 T07/T08/T09）
 *
 * 硬约束：
 *   1) 模型只提交 toolKey + 参数对象，真实执行由本文件按 key 反查既有 service；
 *   2) 白名单校验发生在任何 service 调用之前——不在 ai_enabled 集合内直接 2001，
 *      底层 service 调用次数必须为 0；
 *   3) 写工具门禁在启动时自检，库中出现 WRITE/read_only<>1 行时拒绝注册；
 *   4) 所有调用（含拒绝/参数错误）都落 ai_workflow_step_runs（node_type='tool'），
 *      input_json/output_json 落库前截断，避免大对象撑爆 MEDIUMTEXT。
 */

/** 带项目错误码的工具异常 */
export class ToolCallError extends Error {
  code: number;
  errorCode: string;

  constructor(code: number, errorCode: string, message: string) {
    super(message);
    this.name = 'ToolCallError';
    this.code = code;
    this.errorCode = errorCode;
  }
}

type ToolHandler = (
  params: Record<string, any>,
  ctx: { userId: number; runId: number },
) => Promise<any>;

/** 12 条只读工具 → 既有 service/provider 的真实方法（不新增数据源、不直连 HTTP） */
export const TOOL_HANDLERS: Record<string, ToolHandler> = {
  /** 行情快照：代码直查；名称先走 stockLookup 解析成 6 位代码 */
  'quote.get': async (params) => {
    const keyword = String(params.keyword ?? '').trim();
    let code = keyword;
    if (!/^\d{6}$/.test(code)) {
      const candidates = await stockLookupService.resolve(keyword, 5);
      if (!candidates.length) {
        throw new ToolCallError(1005, 'QUOTE_NOT_FOUND', `未找到股票: ${keyword}`);
      }
      code = candidates[0].code;
    }
    const result = await quoteProvider.get({ code });
    if (!result.success || !result.data) {
      throw new ToolCallError(2001, 'QUOTE_UNAVAILABLE', result.message || `行情不可用: ${keyword}`);
    }
    return result.data;
  },

  /** 股池列表：keyword 为纯数字走代码模糊，否则走名称模糊 */
  'stockpool.list': async (params, ctx) => {
    const query: Record<string, any> = {
      page: Number(params.page ?? 1),
      pageSize: Math.min(Number(params.pageSize ?? 20), 200),
    };
    if (params.securityType) query.securityType = String(params.securityType);
    if (params.keyword) {
      const keyword = String(params.keyword).trim();
      if (/^\d{6}$/.test(keyword)) query.stockCode = keyword;
      else query.stockName = keyword;
    }
    return stockPoolService.getList(ctx.userId, query);
  },

  /** 持仓列表：基于交易记录实时计算，按 stockCode 过滤后分页 */
  'holding.list': async (params, ctx) => {
    const holdings = await holdingService.calculateHoldings(ctx.userId);
    const stockCode = params.stockCode ? String(params.stockCode).trim() : '';
    const list = stockCode ? holdings.filter((item) => item.stockCode === stockCode) : holdings;
    return { list, total: list.length };
  },

  /** 板块热度：全市场公共数据，按归一化热度分降序 */
  'sector.heat': async () => {
    const heatMap = await sectorHeatService.getHeatMap();
    const items = [...heatMap.entries()]
      .map(([sectorName, entry]) => ({
        sectorName,
        sectorCode: entry.code,
        score: entry.score,
        lastTradeDate: entry.lastTradeDate,
      }))
      .sort((a, b) => b.score - a.score);
    return { items, total: items.length };
  },

  /** 股东户数趋势 */
  'holder.trend': async (params) => {
    const code = String(params.stockCode ?? '').trim();
    const result = await holderProvider.getHolderTrend(code);
    if (!result.success || !result.data) {
      throw new ToolCallError(2001, 'HOLDER_TREND_UNAVAILABLE', result.message || `股东户数趋势不可用: ${code}`);
    }
    return result.data;
  },

  /** 融资融券 */
  'margin.info': async (params) => {
    const code = String(params.stockCode ?? '').trim();
    const stockName = params.stockName ? String(params.stockName).trim() : null;
    const result = await marginProvider.getMarginInfo(code, stockName);
    if (!result.success || !result.data) {
      throw new ToolCallError(2001, 'MARGIN_INFO_UNAVAILABLE', result.message || `融资融券不可用: ${code}`);
    }
    return result.data;
  },

  /** 战法方向：按用户 + 代码批量取最新方向明细 */
  'strategy.directions': async (params, ctx) => {
    const codes = (Array.isArray(params.stockCodes) ? params.stockCodes : [])
      .map((code: unknown) => String(code ?? '').trim())
      .filter((code: string) => /^\d{6}$/.test(code))
      .slice(0, 20);
    const items = await strategyIndicatorService.getLatestDirectionsByCodes(ctx.userId, codes);
    return { items, total: items.length };
  },

  /** 最新周度热点（该工具 P0 登记但不开放，保留可执行路径供后续批次放开） */
  'hotspot.latestWeekly': async (_params, ctx) => {
    const row = await hotspotService.getLatestWeeklyAnalysisRun(ctx.userId);
    if (!row) return { available: false };
    return {
      available: true,
      planDate: row.planDate,
      source: row.source,
      status: row.status,
      generatedAt: row.generatedAt,
      report: row.report,
    };
  },

  /**
   * 复盘记录（P0 登记但不开放）
   * 既有 reviewService.getReviewList 不支持日期过滤，这里对返回页再做区间裁剪，
   * 并显式回传 filteredTotal，避免把「裁剪后的条数」误当全量总数。
   */
  'review.records': async (params, ctx) => {
    const page = Math.max(1, Number(params.page ?? 1));
    const pageSize = Math.min(200, Math.max(1, Number(params.pageSize ?? 10)));
    const result = await reviewService.getReviewList(ctx.userId, { page, pageSize });
    const startDate = params.startDate ? String(params.startDate).slice(0, 10) : '';
    const endDate = params.endDate ? String(params.endDate).slice(0, 10) : '';
    let list = result.list as any[];
    if (startDate || endDate) {
      list = list.filter((item: any) => {
        const day = String(item.reviewTime ?? item.createdAt ?? '').slice(0, 10);
        return (!startDate || day >= startDate) && (!endDate || day <= endDate);
      });
    }
    return { list, total: result.total, filteredTotal: list.length, page, pageSize };
  },

  /** 日K线：走既有 stockKlineService 多源轮换 */
  'kline.daily': async (params) => {
    const code = String(params.stockCode ?? '').trim();
    const limit = Math.min(250, Math.max(1, Number(params.limit ?? 60)));
    const result = await stockKlineService.getDailyKline(code, limit);
    return { stockCode: code, rows: result.rows, sourceName: result.sourceName };
  },

  /**
   * 单源行情获取（工作流专用）
   *
   * 与 quote.get 的关键差异：源失败/停用一律返回 {ok:false}，不抛错，
   * 否则 branch(ok == false) 那条降级边永远走不到。
   * 源级超时/重试从 data_sources 读取，节点不覆盖。
   */
  'data.quote.fetch': async (params) => {
    const sourceKey = String(params.source ?? '').trim();
    const codes = (Array.isArray(params.codes) ? params.codes : [])
      .map((code: unknown) => String(code ?? '').trim())
      .filter((code: string) => /^\d{6}$/.test(code));
    if (!codes.length) {
      throw new ToolCallError(1001, 'INVALID_PARAMS', 'codes 至少需要一个 6 位证券代码');
    }
    if (codes.length > 50) {
      throw new ToolCallError(1001, 'INVALID_PARAMS', 'codes 最多 50 个');
    }
    const usable = await dataSourceService.assertUsable(sourceKey);
    if (!usable.ok) return { ok: false, source: sourceKey, error: usable.reason };
    const opts = { timeoutMs: usable.row?.timeoutMs, retry: usable.row?.retryCount };

    if (sourceKey === 'sina-hq') {
      if (codes.length === 1) {
        const res = await quoteSinaAdapter.fetchOne(codes[0], opts);
        return res.ok
          ? { ok: true, source: sourceKey, quotes: [res.data], prices: { [res.data!.code]: res.data!.price } }
          : { ok: false, source: sourceKey, error: res.error };
      }
      const res = await quoteSinaAdapter.fetchSnapshots(codes, opts);
      if (!res.ok) return { ok: false, source: sourceKey, error: res.error };
      const prices = Object.fromEntries(Object.entries(res.data ?? {}).map(([code, snap]) => [code, snap.price]));
      return { ok: true, source: sourceKey, prices, quotes: [] };
    }

    if (sourceKey === 'eastmoney-push2') {
      // 东财无批量接口：逐只请求，任一失败按整体失败处理，交给工作流降级
      const quotes = [];
      for (const code of codes) {
        const res = await quoteEastmoneyAdapter.fetchOne(code, opts);
        if (!res.ok || !res.data) return { ok: false, source: sourceKey, error: res.error };
        quotes.push(res.data);
      }
      const prices = Object.fromEntries(quotes.map((q) => [q.code, q.price]));
      return { ok: true, source: sourceKey, quotes, prices };
    }

    return { ok: false, source: sourceKey, error: 'SOURCE_UNSUPPORTED' };
  },

  /**
   * 本地日K缓存读取（工作流首节点；未命中返回 ok:false 交给外部源）
   *
   * 命中口径统一收在 stockDailyBarService.readCache：
   * 开关 → 盘后/非交易日 → 条数足够 → 最新交易日不落后。
   */
  'data.kline.cache': async (params) => {
    const code = String(params.code ?? '').trim();
    if (!/^\d{6}$/.test(code)) {
      throw new ToolCallError(1001, 'INVALID_PARAMS', 'code 必须是 6 位证券代码');
    }
    const limit = Math.min(500, Math.max(1, Number(params.limit ?? 120) || 120));
    const result = await stockDailyBarService.readCache({ code, limit });
    if (result.hit) {
      return { ok: true, source: 'db-cache', code, complete: true, rows: result.rows || [] };
    }
    return { ok: false, source: 'db-cache', code, reason: result.reason };
  },

  /** 单源日K获取（工作流专用；失败返回 ok:false 交给 branch 降级） */
  'data.kline.fetch': async (params) => {
    const code = String(params.code ?? '').trim();
    if (!/^\d{6}$/.test(code)) {
      throw new ToolCallError(1001, 'INVALID_PARAMS', 'code 必须是 6 位证券代码');
    }
    const limit = Math.min(500, Math.max(1, Number(params.limit ?? 120) || 120));
    const sourceKey = String(params.source ?? '').trim();
    const usable = await dataSourceService.assertUsable(sourceKey);
    if (!usable.ok) return { ok: false, source: sourceKey, error: usable.reason };
    const opts = { timeoutMs: usable.row?.timeoutMs, retry: usable.row?.retryCount };

    const adapters: Record<string, { fetchRows: (c: string, l: number, a: 'qfq' | 'none', o: any) => Promise<any> }> = {
      'tencent-ifzq': klineTencentIfzqAdapter,
      'tencent-qq-proxy': klineTencentProxyAdapter,
      'sina-kline': klineSinaAdapter,
    };
    const adapter = adapters[sourceKey];
    if (!adapter) return { ok: false, source: sourceKey, error: 'SOURCE_UNSUPPORTED' };

    const res = await adapter.fetchRows(code, limit, 'qfq', opts);
    if (!res.ok) return { ok: false, source: sourceKey, error: res.error };

    const rows = res.data ?? [];
    // 取数即缓存：best-effort 回写，失败只告警，绝不影响本次取数结果
    if (rows.length) {
      void stockDailyBarService.upsertBars(code, rows, sourceKey).catch((e: any) => {
        logger.warn(`日K缓存回写失败 ${code}@${sourceKey}: ${e?.message || e}`);
      });
    }
    return { ok: true, source: sourceKey, rows };
  },

  /** 单源板块数据获取（工作流专用；妙想返回收盘序列，东财返回 OHLC 日K） */
  'data.sector.fetch': async (params) => {
    const sourceKey = String(params.source ?? '').trim();
    const boardCode = String(params.boardCode ?? '').trim().toUpperCase();
    const boardName = String(params.boardName ?? '').trim();
    const usable = await dataSourceService.assertUsable(sourceKey);
    if (!usable.ok) return { ok: false, source: sourceKey, error: usable.reason };
    const opts = { timeoutMs: usable.row?.timeoutMs, retry: usable.row?.retryCount };

    if (sourceKey === 'mx-data') {
      // 妙想按板块名匹配；缺名称时返回 ok:false（不抛错），交给工作流继续降级
      if (!boardName) return { ok: false, source: sourceKey, error: 'INVALID_PARAMS: boardName required' };
      const res = await sectorMxAdapter.fetchCloses({ name: boardName, boardCode: boardCode || null }, opts);
      return res.ok
        ? { ok: true, source: sourceKey, closes: res.data }
        : { ok: false, source: sourceKey, error: res.error };
    }

    if (sourceKey === 'eastmoney-push2' || sourceKey === 'eastmoney-push2delay') {
      // 东财按板块代码取 OHLC；缺代码时返回 ok:false，交给工作流继续降级
      if (!/^BK\d+$/.test(boardCode)) return { ok: false, source: sourceKey, error: 'INVALID_PARAMS: boardCode required' };
      const adapter = sourceKey === 'eastmoney-push2' ? sectorEastmoneyAdapter : sectorEastmoneyDelayAdapter;
      const res = await adapter.fetchBars(boardCode, opts);
      return res.ok
        ? { ok: true, source: sourceKey, bars: res.data ?? [] }
        : { ok: false, source: sourceKey, error: res.error };
    }

    return { ok: false, source: sourceKey, error: 'SOURCE_UNSUPPORTED' };
  },

  /**
   * 单源外盘指数获取（工作流专用）
   *
   * 与 data.quote.fetch 同口径：源不可用/请求失败一律返回 {ok:false}，不抛错，
   * 否则工作流 branch 的降级边永远走不到（新浪 → 东财 → 东财延迟镜像）。
   */
  'data.overseasIndex.fetch': async (params) => {
    const sourceKey = String(params.source ?? '').trim();
    const secids = (Array.isArray(params.secids) ? params.secids : [])
      .map((secid: unknown) => String(secid ?? '').trim())
      .filter((secid: string) => /^[0-9]+\.[A-Za-z0-9]+$/.test(secid));
    if (!secids.length) {
      throw new ToolCallError(1001, 'INVALID_PARAMS', 'secids 至少需要一个外盘指数代码（如 100.KS11）');
    }
    if (secids.length > 10) {
      throw new ToolCallError(1001, 'INVALID_PARAMS', 'secids 最多 10 个');
    }

    const usable = await dataSourceService.assertUsable(sourceKey);
    if (!usable.ok) return { ok: false, source: sourceKey, error: usable.reason };
    const opts = { timeoutMs: usable.row?.timeoutMs, retry: usable.row?.retryCount };

    const adapters: Record<string, { fetchQuotes: (list: string[], o: any) => Promise<any> }> = {
      'sina-global': overseasIndexSinaAdapter,
      'eastmoney-push2': overseasIndexEastmoneyAdapter,
      'eastmoney-push2delay': overseasIndexEastmoneyDelayAdapter,
    };
    const adapter = adapters[sourceKey];
    if (!adapter) return { ok: false, source: sourceKey, error: 'SOURCE_UNSUPPORTED' };

    const res = await adapter.fetchQuotes(secids, opts);
    if (!res.ok) return { ok: false, source: sourceKey, error: res.error };

    // 本地时区时间戳：与项目其它快照展示口径一致，避免前端再转时区
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const fetchedAt =
      `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ` +
      `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    return { ok: true, source: sourceKey, quotes: res.data ?? [], fetchedAt };
  },

  /**
   * 日历事件（P0 登记但不开放）
   * 既有服务按月查询，这里按 startDate/endDate 推导月份区间（最多 12 个月）后合并裁剪。
   */
  'calendar.events': async (params, ctx) => {
    const startDate = params.startDate ? String(params.startDate).slice(0, 10) : '';
    const endDate = params.endDate ? String(params.endDate).slice(0, 10) : '';
    const months: Array<{ year: number; month: number }> = [];
    if (startDate && endDate) {
      const start = new Date(`${startDate}T00:00:00`);
      const end = new Date(`${endDate}T00:00:00`);
      if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) {
        throw new ToolCallError(1001, 'INVALID_PARAMS', '日期区间不合法');
      }
      const cursor = new Date(start.getFullYear(), start.getMonth(), 1);
      while (cursor <= end && months.length < 12) {
        months.push({ year: cursor.getFullYear(), month: cursor.getMonth() + 1 });
        cursor.setMonth(cursor.getMonth() + 1);
      }
    } else {
      const now = new Date();
      months.push({ year: now.getFullYear(), month: now.getMonth() + 1 });
    }
    const merged: any[] = [];
    for (const { year, month } of months) {
      const rows = await calendarEventService.getCalendarEvents(ctx.userId, year, month);
      merged.push(...(rows as any[]));
    }
    const list = merged
      .map((row) => ({ ...row, date: String(row.date ?? '').slice(0, 10) }))
      .filter((row) => (!startDate || row.date >= startDate) && (!endDate || row.date <= endDate))
      .sort((a, b) => String(a.date).localeCompare(String(b.date)));
    return { list, total: list.length };
  },

  /** 大盘广度：全市场涨跌家数，聊天未指定标的时的公共语境 */
  'market.breadth': async () => {
    const snapshot = marketBreadthService.read();
    if (!snapshot) {
      throw new ToolCallError(2001, 'MARKET_BREADTH_UNAVAILABLE', '暂无大盘广度数据');
    }
    return snapshot;
  },

  /** 做T行情（P0 登记但不开放）：复用列表行情服务，非交易时段零请求 */
  'dot.quotes': async (params) => {
    const codes = (Array.isArray(params.stockCodes) ? params.stockCodes : [])
      .map((code: unknown) => String(code ?? '').trim())
      .filter((code: string) => /^\d{6}$/.test(code));
    if (!codes.length) {
      throw new ToolCallError(1001, 'INVALID_PARAMS', 'stockCodes 至少需要一个 6 位证券代码');
    }
    const quoteMap = await doTQuoteService.getListQuotes(codes);
    return {
      items: [...quoteMap.entries()].map(([stockCode, quote]) => ({ stockCode, ...quote })),
    };
  },

  /** 个人知识检索：从当前用户的 RAG 知识库召回相关片段（不做对话生成） */
  'knowledge.search': async (params, ctx) => {
    const query = String(params.query ?? '').trim();
    if (!query) {
      throw new ToolCallError(1001, 'INVALID_PARAMS', 'query 不能为空');
    }
    return ragService.searchForTool(ctx.userId, {
      query,
      topK: Math.min(Number(params.topK ?? 5) || 5, 20),
      minScore: params.minScore != null ? Number(params.minScore) : 0.25,
    });
  },
};

/** 启动自检状态：未通过门禁时全部工具拒绝执行 */
let registryReady = false;
let lastGateResult: ReadOnlyGateResult | null = null;

/**
 * 启动自检 + 注册就绪标记
 * - 库中出现 risk_level<>'READ' 或 read_only<>1 的行 → 拒绝注册并告警；
 * - 已开放工具缺少本地 handler → 同样视为注册不完整，拒绝执行。
 */
export async function initToolHandlerRegistry(): Promise<ReadOnlyGateResult> {
  try {
    const gate = await aiToolService.inspectReadOnlyGate();
    lastGateResult = gate;
    if (!gate.ok) {
      registryReady = false;
      const detail = gate.offending
        .map((item) => `${item.toolKey}(risk=${item.riskLevel},read_only=${item.readOnly})`)
        .join(', ');
      logger.error(`[ai-tool-gate] 检测到非只读工具 ${gate.offending.length} 条，已拒绝注册全部只读工具: ${detail}`);
      return gate;
    }

    const allowed = await aiToolService.getAllowedTools();
    const missing = allowed.filter((tool) => !TOOL_HANDLERS[tool.toolKey]).map((tool) => tool.toolKey);
    if (missing.length) {
      registryReady = false;
      logger.error(`[ai-tool-gate] 已开放工具缺少本地 handler，已拒绝注册: ${missing.join(', ')}`);
      return { ...gate, ok: false };
    }

    registryReady = true;
    logger.info(`[ai-tool-gate] 只读工具注册通过：登记 ${gate.total} 条，开放 ${allowed.length} 条`);
    return gate;
  } catch (error: any) {
    registryReady = false;
    lastGateResult = { ok: false, total: 0, offending: [] };
    logger.error(`[ai-tool-gate] 启动自检失败，已拒绝注册全部只读工具: ${error?.message || error}`);
    return lastGateResult;
  }
}

/** 供测试/引擎查询注册状态 */
export function getToolRegistryStatus() {
  return { ready: registryReady, gate: lastGateResult, handlerKeys: Object.keys(TOOL_HANDLERS) };
}

const MAX_SUMMARY_LENGTH = 500;
const MAX_JSON_LENGTH = 5000;

/** 落库前截断：input_json 可能是模型给的超大对象，必须限量 */
function truncateText(text: string, maxLength: number): string {
  if (!text) return '';
  if (text.length <= maxLength) return text;
  const marker = '...[TRUNCATED]';
  return text.slice(0, Math.max(0, maxLength - marker.length)) + marker;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(stripRouteFields(value)) ?? '';
  } catch {
    return '[UNSERIALIZABLE]';
  }
}

interface ToolTraceInput {
  runId: number;
  nodeKey: string;
  toolKey: string;
  seq: number;
  status: 'SUCCESS' | 'FAILED';
  params: Record<string, any>;
  result?: unknown;
  error?: ToolCallError;
  startedAt: Date;
  durationMs: number;
}

/**
 * 审计落库：P0 不建 ai_tool_calls，工具调用统一写 ai_workflow_step_runs（node_type='tool'）
 * 审计失败不得掩盖业务结果，只记录告警。
 */
async function writeToolTrace(trace: ToolTraceInput): Promise<void> {
  try {
    const db = getDb();
    const inputJson = safeJson(trace.params);
    const outputJson = trace.result === undefined ? '' : safeJson(trace.result);
    await db.insert(aiWorkflowStepRuns).values({
      uuid: generateUuid(),
      runId: trace.runId,
      nodeKey: trace.nodeKey.slice(0, 64),
      nodeType: 'tool',
      handlerKey: trace.toolKey.slice(0, 64),
      seq: trace.seq,
      status: trace.status,
      attemptNo: 1,
      inputSummary: truncateText(`${trace.toolKey} ${inputJson}`, MAX_SUMMARY_LENGTH),
      outputSummary: trace.status === 'SUCCESS'
        ? truncateText(outputJson, MAX_SUMMARY_LENGTH)
        : truncateText(`[${trace.error?.code ?? 5000}] ${trace.error?.errorCode ?? 'ERROR'}`, MAX_SUMMARY_LENGTH),
      inputJson: truncateText(inputJson, MAX_JSON_LENGTH),
      outputJson: trace.status === 'SUCCESS' ? truncateText(outputJson, MAX_JSON_LENGTH) : null,
      errorMessage: trace.error
        ? truncateText(`[${trace.error.code}] ${trace.error.errorCode}: ${trace.error.message}`, 2000)
        : null,
      durationMs: trace.durationMs,
      startedAt: trace.startedAt,
      finishedAt: new Date(trace.startedAt.getTime() + trace.durationMs),
    } as any);
  } catch (error: any) {
    logger.warn(`[ai-tool-audit] 工具调用审计落库失败（不阻断业务）: ${error?.message || error}`);
  }
}

function normalizeToolError(error: any): ToolCallError {
  if (error instanceof ToolCallError) return error;
  return new ToolCallError(5000, 'TOOL_EXECUTION_ERROR', error?.message || '工具执行失败');
}

export interface ExecuteToolInput {
  /** 模型唯一可见标识 */
  toolKey: string;
  params?: Record<string, any>;
  userId: number;
  /** 所属工作流执行 id：工作流引擎调用时必填（审计落 step_runs）；chat 工具路由直调时不传、走 audit:false */
  runId?: number;
  nodeKey?: string;
  seq?: number;
  /**
   * 是否由本入口自写审计行（默认 true，B2 直调口径）
   * 工作流引擎会为每个节点统一写一条 step trace，此时传 false 避免同一节点出现两行。
   */
  audit?: boolean;
}

/**
 * 工具执行入口
 * 顺序：注册就绪 → 白名单 → handler → 入参校验 → 调 service → 审计。
 * 任何前置校验失败都不会触碰底层 service（调用次数保持 0）。
 */
export async function executeTool(input: ExecuteToolInput): Promise<any> {
  const startedAt = new Date();
  const startMs = Date.now();
  const toolKey = String(input.toolKey ?? '').trim();
  const params = (input.params && typeof input.params === 'object' && !Array.isArray(input.params))
    ? input.params
    : {};
  const nodeKey = input.nodeKey || `tool:${toolKey}`;
  const seq = Math.max(1, Number(input.seq) || 1);

  let allowedTool: AllowedAiTool | undefined;
  try {
    if (!registryReady) {
      throw new ToolCallError(2001, 'TOOL_REGISTRY_NOT_READY', '只读工具注册未通过启动自检，已拒绝全部调用');
    }

    const allowed = await aiToolService.getAllowedTools();
    allowedTool = allowed.find((tool) => tool.toolKey === toolKey);
    // 白名单闸口：未开放/白名单外的工具在此终止，不进入 handler
    if (!allowedTool) {
      throw new ToolCallError(2001, 'TOOL_NOT_ALLOWED', `工具未开放或不在白名单内: ${toolKey}`);
    }
    if (allowedTool.riskLevel !== 'READ') {
      throw new ToolCallError(2001, 'TOOL_NOT_ALLOWED', `仅允许只读工具，拒绝 ${toolKey}`);
    }

    const handler = TOOL_HANDLERS[toolKey];
    if (!handler) {
      throw new ToolCallError(2001, 'TOOL_HANDLER_NOT_REGISTERED', `工具 handler 未注册: ${toolKey}`);
    }

    const validation = validateToolParams(allowedTool.inputSchema, params);
    if (!validation.ok) {
      throw new ToolCallError(1001, 'INVALID_PARAMS', validation.message || '参数校验失败');
    }

    const data = await handler(params, { userId: input.userId, runId: input.runId ?? 0 });
    const cleanResult = stripRouteFields(data);
    if (input.audit !== false) {
      await writeToolTrace({
        runId: input.runId ?? 0,
        nodeKey,
        toolKey,
        seq,
        status: 'SUCCESS',
        params,
        result: cleanResult,
        startedAt,
        durationMs: Date.now() - startMs,
      });
    }
    return cleanResult;
  } catch (error: any) {
    const toolError = normalizeToolError(error);
    if (input.audit !== false) {
      await writeToolTrace({
        runId: input.runId ?? 0,
        nodeKey,
        toolKey,
        seq,
        status: 'FAILED',
        params,
        error: toolError,
        startedAt,
        durationMs: Date.now() - startMs,
      });
    }
    throw toolError;
  }
}
