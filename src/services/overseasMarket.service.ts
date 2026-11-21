import { logger } from '../utils/logger.js';
import { runWorkflow } from '../modules/ai-workflow/engine.js';
import { aiWorkflowRunService } from './aiWorkflowRun.service.js';
import {
  OVERSEAS_INDICES,
  OVERSEAS_MARKETS,
  OVERSEAS_MARKET_WORKFLOW_KEY,
  type OverseasMarketKey,
} from '../constants/overseasMarket.js';

/**
 * 外盘指数行情服务
 *
 * 数据链路：接口 → 本服务 → 工作流 market_overseas_index_v1（tool 节点按源降级取数）
 *   - 前端每 60s 轮询，本服务做 60s 内存缓存 + 单飞，保证每分钟最多跑一次工作流；
 *   - 工作流只做「新浪 → 东财 → 东财延迟镜像 → 失败」编排，不调用 LLM（maxLlmCalls=0）；
 *   - 取数失败不返回旧快照（不拿过期数据冒充当前），由前端保留上一次已展示结果。
 */

/** 缓存有效期：与前轮轮询间隔一致 */
const CACHE_TTL_MS = 60_000;

/** 工作流变量优先序：新浪首选 → 东财主源 → 东财延迟镜像 */
const VAR_ORDER: Array<{ varName: string; source: string }> = [
  { varName: 'overseasIndexSina', source: 'sina-global' },
  { varName: 'overseasIndexMain', source: 'eastmoney-push2' },
  { varName: 'overseasIndexDelay', source: 'eastmoney-push2delay' },
];

/** 单个外盘指数行情（接口输出） */
export interface OverseasMarketIndex {
  secid: string;
  code: string;
  name: string;
  point: number | null;
  change: number | null;
  changePct: number | null;
}

/** 按市场分组的外盘行情 */
export interface OverseasMarketGroup {
  market: OverseasMarketKey;
  marketName: string;
  /** IANA 时区（前端据此计算交易状态与当地时间） */
  timezone: string;
  /** 当地常规交易时段（左闭右开） */
  sessions: Array<{ start: string; end: string }>;
  /** 交易时段展示文案，如 09:00-11:30 / 12:30-15:30 */
  sessionText: string;
  indices: OverseasMarketIndex[];
}

/** 外盘行情快照（接口输出） */
export interface OverseasMarketSnapshot {
  groups: OverseasMarketGroup[];
  /** 数据时间（本地时区 YYYY-MM-DD HH:mm:ss） */
  fetchedAt: string;
  /** 实际命中的数据源 source_key */
  source: string | null;
}

interface CacheEntry {
  value: OverseasMarketSnapshot;
  expiresAt: number;
}

/** 本地时区时间文案（与项目其它快照口径一致） */
function nowText(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ` +
    `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
  );
}

/** 数字归一化：非有限值返回 null */
function toNum(raw: unknown): number | null {
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

class OverseasMarketService {
  private cache: CacheEntry | null = null;
  private inflight: Promise<OverseasMarketSnapshot> | null = null;

  /** 读取外盘行情：命中缓存直接返回，否则单飞跑一次工作流 */
  async getSnapshot(): Promise<OverseasMarketSnapshot> {
    const cached = this.cache;
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    if (this.inflight) return this.inflight;

    const task = (async () => {
      try {
        const snapshot = await this.fetchSnapshot();
        this.cache = { value: snapshot, expiresAt: Date.now() + CACHE_TTL_MS };
        return snapshot;
      } finally {
        this.inflight = null;
      }
    })();
    this.inflight = task;
    return task;
  }

  /** 调工作流取数并归一为市场分组 */
  private async fetchSnapshot(): Promise<OverseasMarketSnapshot> {
    const secids = OVERSEAS_INDICES.map((item) => item.secid);
    const input = {
      paramsBySource: {
        'sina-global': { source: 'sina-global', secids },
        'eastmoney-push2': { source: 'eastmoney-push2', secids },
        'eastmoney-push2delay': { source: 'eastmoney-push2delay', secids },
      },
    };

    const outcome = await runWorkflow({
      workflowKey: OVERSEAS_MARKET_WORKFLOW_KEY,
      userId: 0,
      triggerType: 'API',
      input,
      expectedLlmCalls: 0,
    });

    if (outcome.status !== 'SUCCESS' && outcome.status !== 'PARTIAL') {
      throw new Error(`外盘行情工作流执行失败: ${outcome.errorCodeName ?? outcome.status}`);
    }

    // 工具节点输出落在 run 变量：按优先序取第一个 ok=true 的源
    const vars = await aiWorkflowRunService.getRunVars(outcome.runId);
    const byName = new Map(vars.map((item) => [item.varName, item.value]));
    let hit: { varName: string; source: string; value: any } | null = null;
    for (const item of VAR_ORDER) {
      const value = byName.get(item.varName);
      if (value && value.ok === true) {
        hit = { ...item, value };
        break;
      }
    }
    if (!hit) {
      logger.warn(`[overseas-market] 所有数据源均失败（runId=${outcome.runId}）`);
      throw new Error('外盘行情全部数据源失败');
    }

    const quotes: any[] = Array.isArray(hit.value.quotes) ? hit.value.quotes : [];
    if (!quotes.length) throw new Error('外盘行情返回为空');

    const quoteBySecid = new Map<string, any>();
    for (const quote of quotes) {
      const secid = String(quote?.secid ?? '').trim();
      if (secid) quoteBySecid.set(secid, quote);
    }

    // 只输出上游真实返回的指数，缺失项不补齐、不伪造
    const groups: OverseasMarketGroup[] = OVERSEAS_MARKETS.map((market) => {
      const indices = OVERSEAS_INDICES
        .filter((def) => def.market === market.key)
        .map((def): OverseasMarketIndex | null => {
          const quote = quoteBySecid.get(def.secid);
          if (!quote) return null;
          return {
            secid: def.secid,
            code: String(quote.code ?? def.code),
            name: String(quote.name ?? '').trim() || def.name,
            point: toNum(quote.point),
            change: toNum(quote.change),
            changePct: toNum(quote.changePct),
          };
        })
        .filter((item): item is OverseasMarketIndex => item !== null);
      return {
        market: market.key,
        marketName: market.name,
        timezone: market.timezone,
        sessions: market.sessions,
        sessionText: market.sessions.map((item) => `${item.start}-${item.end}`).join(' / '),
        indices,
      };
    }).filter((group) => group.indices.length > 0);

    if (!groups.length) throw new Error('外盘行情无有效指数');

    return {
      groups,
      fetchedAt: String(hit.value.fetchedAt ?? '').trim() || nowText(),
      source: hit.source,
    };
  }
}

export const overseasMarketService = new OverseasMarketService();
