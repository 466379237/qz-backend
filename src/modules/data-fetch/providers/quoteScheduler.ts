/**
 * 行情统一调度器（P1）
 *
 * 为什么存在：
 *   doTMonitorRunner（15s）、网格监控（60s）、首页/抽屉等订阅方会重复订阅同一代码，
 *   若各自直接请求新浪批量接口，既浪费行情配额又可能触发 WAF。
 *   调度器按方案 9.1/9.5 提供四件事：
 *     1. 同 tick（30ms 合并窗）内多个调用方的代码合并为一次批量请求；
 *     2. 同一代码 quoteTtlSec（默认 5s）内只发一次请求（单飞 + TTL 缓存）；
 *     3. 按优先级截断（RECORD > WATCH > POOL），P0 未完成做T 优先保障；
 *     4. 连续失败的代码进入 backoffSec（默认 60s）退避，避免重试风暴。
 *
 * 注意：
 *   - 只维护进程内快照缓存，绝不写 stock_pool / holding_snapshots；
 *   - 批量行情目前复用新浪 list 接口（仅 sh/sz，本机稳定），与网格监控同源；
 *   - 取价失败不抛给调用方，通过返回的失败计数与 undefined 表达，调用方据此跳过触发判定。
 */
import { stockPriceService } from './stockPrice.provider.js';
import {
  DOT_ALERT_DEFAULTS,
  DOT_WATCH_PRIORITY,
} from '../../../constants/doTParams.js';

/** 调用方订阅一条代码时给出的优先级（数值越小越优先） */
export interface QuoteSubscription {
  code: string;
  priority?: number;
}

/** 单代码行情快照 */
export interface ScheduledQuote {
  code: string;
  price: number;
  /** 昨收价（新浪批量快照；缺失为 0），供涨跌参考 */
  prevClose?: number;
  /** 成交量（股，新浪批量快照；缺失为 0），供 OBV 量能背离判定 */
  volume?: number;
  /** 行情时间戳（新浪接口不带时间，用取到响应的时刻） */
  fetchedAt: Date;
  /** 是否超过 staleSec 未更新；stale 行情不允许触发任何提醒 */
  stale: boolean;
  source: 'sina';
}

/** 一轮取价结果（含计数，供 runner 打日志） */
export interface QuoteScheduleResult {
  quotes: Map<string, ScheduledQuote>;
  /** 本轮新发起请求的代码数（去重后） */
  fetched: number;
  /** 本轮取价失败/缺失的代码数 */
  failed: number;
  /** 因连续失败处于退避中未请求的代码数 */
  backoff: number;
  /** 直接命中 TTL 缓存的代码数 */
  cached: number;
  /** 因超上限被截断、本轮未取价的代码数 */
  truncated: number;
}

interface CacheEntry {
  price: number;
  /** 昨收价 / 成交量（股），来自批量快照；旧缓存无字段时为 undefined */
  prevClose?: number;
  volume?: number;
  fetchedAt: number;
  /** 连续失败次数；取价成功后清零 */
  failCount: number;
  lastFailAt: number;
}

/** 同 tick 合并窗口（ms）：收集窗口内所有调用方后一次批量发出 */
const COALESCE_WINDOW_MS = 30;

class QuoteScheduler {
  private cache = new Map<string, CacheEntry>();
  /** 合并窗内待请求的代码 → 最小优先级 */
  private pending = new Map<string, number>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushWaiters: Array<() => void> = [];

  /**
   * 批量取行情。
   * @param maxCodes 本轮最多请求多少代码（不含 TTL 缓存命中），按优先级截断；默认 50
   */
  async getQuotes(
    subscriptions: QuoteSubscription[],
    maxCodes: number = DOT_ALERT_DEFAULTS.quoteBatchSize,
  ): Promise<QuoteScheduleResult> {
    const now = Date.now();
    const unique = new Map<string, number>();
    for (const item of subscriptions) {
      const code = String(item.code || '').trim();
      if (!/^\d{6}$/.test(code)) continue;
      const priority = item.priority ?? DOT_WATCH_PRIORITY.POOL;
      const prev = unique.get(code);
      unique.set(code, prev === undefined ? priority : Math.min(prev, priority));
    }

    const result: QuoteScheduleResult = {
      quotes: new Map(),
      fetched: 0,
      failed: 0,
      backoff: 0,
      cached: 0,
      truncated: 0,
    };

    const needFetch: string[] = [];
    for (const [code] of unique) {
      const cached = this.cache.get(code);
      if (cached && now - cached.fetchedAt <= DOT_ALERT_DEFAULTS.quoteTtlSec * 1000) {
        // TTL 内直接复用（单飞的关键：P0 可直接用 P1/P2 刚取到的值）
        result.quotes.set(code, this.toQuote(code, cached, now));
        result.cached += 1;
        continue;
      }
      if (
        cached &&
        cached.failCount >= DOT_ALERT_DEFAULTS.quoteFailThreshold &&
        now - cached.lastFailAt < DOT_ALERT_DEFAULTS.quoteBackoffSec * 1000
      ) {
        // 退避期内不请求；若有旧价仍返回但标 stale，由调用方决定是否使用
        result.quotes.set(code, this.toQuote(code, cached, now));
        result.backoff += 1;
        continue;
      }
      needFetch.push(code);
    }

    // 优先级截断：数值小的优先（RECORD=1 > WATCH=2 > POOL=3）
    needFetch.sort((a, b) => (unique.get(a)! - unique.get(b)!) || a.localeCompare(b));
    const toFetch = needFetch.slice(0, Math.max(1, maxCodes));
    result.truncated = needFetch.length - toFetch.length;

    if (toFetch.length > 0) {
      for (const code of toFetch) this.pending.set(code, unique.get(code)!);
      result.fetched = toFetch.length;
      await this.scheduleFlush();
    }

    // 合并批次完成后统一从缓存读取（失败代码缓存未更新，quotes 中不出现或为旧值）
    for (const code of unique.keys()) {
      if (result.quotes.has(code)) continue;
      const entry = this.cache.get(code);
      if (entry && entry.price > 0) {
        const quote = this.toQuote(code, entry, now);
        result.quotes.set(code, quote);
        if (quote.stale) result.failed += 1;
      } else {
        result.failed += 1;
      }
    }
    return result;
  }

  /** 合并窗口结束后发起一次批量请求；窗口内多次 getQuotes 只产生一次 HTTP */
  private scheduleFlush(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.flushWaiters.push(resolve);
      if (this.flushTimer) return;
      this.flushTimer = setTimeout(() => { void this.flush(); }, COALESCE_WINDOW_MS);
    });
  }

  private async flush(): Promise<void> {
    this.flushTimer = null;
    const codes = [...this.pending.keys()];
    this.pending.clear();
    const waiters = this.flushWaiters;
    this.flushWaiters = [];
    const done = () => { for (const resolve of waiters) resolve(); };

    if (codes.length === 0) {
      done();
      return;
    }
    const now = Date.now();
    try {
      const snapshots = await stockPriceService.getBatchRealtimeQuoteSnapshots(codes);
      for (const code of codes) {
        const snap = snapshots?.[code];
        const price = Number(snap?.price);
        if (Number.isFinite(price) && price > 0) {
          this.cache.set(code, {
            price,
            prevClose: snap?.prevClose,
            volume: snap?.volume,
            fetchedAt: Date.now(),
            failCount: 0,
            lastFailAt: 0,
          });
        } else {
          // 响应中缺失该代码：等同本轮失败，累计退避计数
          const prev = this.cache.get(code);
          this.cache.set(code, {
            price: prev?.price ?? 0,
            fetchedAt: prev?.fetchedAt ?? 0,
            failCount: (prev?.failCount ?? 0) + 1,
            lastFailAt: now,
          });
        }
      }
    } catch {
      // 整批失败（5xx/WAF/网络）：全部计入失败退避，不抛给调用方（避免用旧价误报由 stale 表达）
      for (const code of codes) {
        const prev = this.cache.get(code);
        this.cache.set(code, {
          price: prev?.price ?? 0,
          fetchedAt: prev?.fetchedAt ?? 0,
          failCount: (prev?.failCount ?? 0) + 1,
          lastFailAt: now,
        });
      }
    } finally {
      done();
    }
  }

  private toQuote(code: string, entry: CacheEntry, now: number): ScheduledQuote {
    const ageSec = entry.fetchedAt ? (now - entry.fetchedAt) / 1000 : Number.POSITIVE_INFINITY;
    return {
      code,
      price: entry.price,
      prevClose: entry.prevClose,
      volume: entry.volume,
      fetchedAt: new Date(entry.fetchedAt || now),
      stale: ageSec > DOT_ALERT_DEFAULTS.staleSec,
      source: 'sina',
    };
  }
}

/** 进程内单例：所有订阅方共享同一份 5s 行情缓存 */
export const quoteScheduler = new QuoteScheduler();
