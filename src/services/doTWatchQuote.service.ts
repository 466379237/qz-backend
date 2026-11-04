/**
 * 做T监听行情服务（涨跌对比 + 动态取价频率 + MACD/量能背离）
 *
 * 为什么独立成服务：
 *   原 doTMonitorService 只判断「现价 ≤ 目标买入价」，缺少实时涨跌状态与背离识别；
 *   本服务把「手动监听名单」与「当日未完成做T记录」合并为统一监听候选，
 *   在网格交易调度器（gridTradingMonitorRunner）内按每股动态频率取价，
 *   产出涨跌方向、分钟K、MACD/OBV 背离信号，并向列表提供只读快照。
 *
 * 单一数据流：提醒只在本服务 run() 内产生，复用 intraday_t_alerts 降噪口径
 *   （去重键 + 冷却 + 每日上限 + 静音 + 同 tick 同用户仅最高级一条弹窗）。
 */
import { and, asc, eq, gt, gte, inArray, isNull, lte } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { intradayTRecords, doTWatchStocks, intradayTAlerts } from '../db/schema.js';
import { generateUuid } from '../utils/uuid.js';
import { logger } from '../utils/logger.js';
import { dateKeyToDayEnd, dateKeyToDayStart, isDuplicateKeyError, num } from '../utils/doTCommon.js';
import { confirmSample, resetSample } from '../utils/doTConfirm.js';
import { loadDoTConfig } from './doTConfig.service.js';
import type { DoTConfig } from './doTConfig.service.js';
import { quoteScheduler } from '../modules/data-fetch/providers/quoteScheduler.js';
import type { ScheduledQuote } from '../modules/data-fetch/providers/quoteScheduler.js';
import { calcMacd, calcObv } from '../utils/techIndicators.js';
import {
  DOT_ALERT_CONDITION,
  DOT_ALERT_DEFAULTS,
  DOT_ALERT_LEVEL,
  DOT_ALERT_LEVEL_WEIGHT,
  DOT_STATUS,
  DOT_WATCH_PRIORITY,
  DOT_WATCH_STATUS,
  DO_T_WATCH_QUOTE_DEFAULTS,
} from '../constants/doTParams.js';
import type { DoTAlertCondition, DoTAlertLevel } from '../constants/doTParams.js';

/** tick 点（一次有效取价） */
interface TickPoint {
  price: number;
  volume: number;
  at: number;
}

/** 分钟K（由 tick 聚合） */
interface MinuteBar {
  startAt: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

/** 每股运行态（进程内存，重启重建） */
interface WatchQuoteState {
  prevPrice: number | null;
  prevFetchAt: number;
  intervalSec: number;
  /** 当前分钟内累计 tick */
  ticks: TickPoint[];
  /** 已聚合的分钟K（升序，最多保留 minuteBarKeep 根） */
  bars: MinuteBar[];
  currentBarStart: number;
  lastDivergenceAt: number;
  divergence: 'top' | 'bottom' | null;
  direction: 'up' | 'down' | 'flat';
  changePct: number;
  lastPrice: number | null;
}

/** 列表快照（只读，供 doTEntryService 合并） */
export interface WatchQuoteSnapshot {
  stockCode: string;
  currentPrice: number | null;
  priceDirection: 'up' | 'down' | 'flat' | null;
  changePct: number | null;
  fetchIntervalSec: number | null;
  divergence: 'top' | 'bottom' | null;
}

interface RecordCandidate {
  id: number;
  userId: number;
  stockCode: string;
  stockName: string;
}

interface WatchCandidate {
  id: number;
  userId: number;
  stockCode: string;
  stockName: string;
  targetPrice: number | null;
}

interface PendingAlert {
  userId: number;
  recordId: number | null;
  watchId: number | null;
  stockCode: string;
  stockName: string;
  condition: DoTAlertCondition;
  level: DoTAlertLevel;
  price: number | null;
  targetPrice: number | null;
  message: string;
  dedupeKey: string;
  muted: boolean;
  mutedUntil: Date | null;
  deliverable: boolean;
}

interface TodayAlertRow {
  id: number;
  userId: number;
  recordId: number | null;
  watchId: number | null;
  condition: string;
  dedupeKey: string;
  triggeredAt: Date;
  mutedUntil: Date | null;
  /** null 表示已写入但尚未弹窗（跨服务同 tick 去重用） */
  deliveredAt: Date | null;
}

interface EmitRuleContext {
  config: DoTConfig['alert'];
  todayAlerts: TodayAlertRow[];
  now: Date;
}

export interface DoTWatchQuoteTickResult {
  monitored: number;
  recordCount: number;
  watchCount: number;
  evaluated: number;
  inserted: number;
  suppressed: number;
  staleSkip: number;
}

class DoTWatchQuoteService {
  /** stockCode → 运行态 */
  private states = new Map<string, WatchQuoteState>();

  /** 列表只读快照：按代码返回实时状态（无状态返回 null 字段） */
  getWatchQuoteSnapshot(codes: string[]): Map<string, WatchQuoteSnapshot> {
    const map = new Map<string, WatchQuoteSnapshot>();
    for (const code of codes) {
      const s = this.states.get(code);
      map.set(code, {
        stockCode: code,
        currentPrice: s?.lastPrice ?? null,
        priceDirection: s?.direction ?? null,
        changePct: s ? Number(s.changePct.toFixed(3)) : null,
        fetchIntervalSec: s?.intervalSec ?? null,
        divergence: s?.divergence ?? null,
      });
    }
    return map;
  }

  private ensureState(code: string): WatchQuoteState {
    let s = this.states.get(code);
    if (!s) {
      s = {
        prevPrice: null,
        prevFetchAt: 0,
        intervalSec: DO_T_WATCH_QUOTE_DEFAULTS.defaultIntervalSec,
        ticks: [],
        bars: [],
        currentBarStart: 0,
        lastDivergenceAt: 0,
        divergence: null,
        direction: 'flat',
        changePct: 0,
        lastPrice: null,
      };
      this.states.set(code, s);
    }
    return s;
  }

  /** 执行一轮监听（由 gridTradingMonitorRunner 在交易时段内定时调用） */
  async run(now: Date = new Date()): Promise<DoTWatchQuoteTickResult> {
    const { alert: alertConfig } = await loadDoTConfig();
    const todayKey = formatDateKey(now);

    const [records, watches] = await Promise.all([
      this.loadOpenRecords(todayKey),
      this.loadActiveWatches(now),
    ]);

    // 候选代码去重（同 code 可能同时有做T记录与监听，取价只取一次）
    const codes = [...new Set([
      ...records.map((r) => r.stockCode),
      ...watches.map((w) => w.stockCode),
    ])];

    const nowMs = now.getTime();
    // 仅对「距上次取价 ≥ 该股 intervalSec」的代码本轮取价（动态频率核心）
    const dueCodes = codes.filter((code) => {
      const s = this.ensureState(code);
      return nowMs - s.prevFetchAt >= s.intervalSec * 1000;
    });

    const quoteMap = new Map<string, ScheduledQuote>();
    if (dueCodes.length > 0) {
      const recordCodeSet = new Set(records.map((r) => r.stockCode));
      const subscriptions = dueCodes.map((code) => ({
        code,
        priority: recordCodeSet.has(code) ? DOT_WATCH_PRIORITY.RECORD : DOT_WATCH_PRIORITY.WATCH,
      }));
      const quoteResult = await quoteScheduler.getQuotes(subscriptions);
      for (const [code, quote] of quoteResult.quotes) quoteMap.set(code, quote);
    }

    // 预读今日提醒（降噪内存判定）
    const userIds = [...new Set([
      ...records.map((r) => r.userId),
      ...watches.map((w) => w.userId),
    ])];
    const todayAlerts = userIds.length > 0 ? await this.loadTodayAlerts(userIds, todayKey) : [];
    const ruleCtx: EmitRuleContext = { config: alertConfig, todayAlerts, now };

    const pending: PendingAlert[] = [];
    let suppressed = 0;
    let staleSkip = 0;
    let evaluated = 0;

    // 1) 更新行情运行态 + 背离判定（对本轮取到有效价的代码）
    const divergenceByCode = new Map<string, 'top' | 'bottom' | null>();
    for (const code of dueCodes) {
      const quote = quoteMap.get(code);
      if (!quote || quote.stale || quote.price <= 0) {
        if (quote?.stale) staleSkip += 1;
        continue;
      }
      const s = this.ensureState(code);
      s.prevFetchAt = nowMs;
      this.updateQuoteState(s, quote, nowMs);
      evaluated += 1;
      divergenceByCode.set(code, this.detectDivergence(s));
    }

    // 2) 背离提醒（P0 做T记录 与 P1 监听 均参与）
    for (const record of records) {
      const divergence = divergenceByCode.get(record.stockCode);
      if (!divergence) continue;
      const s = this.states.get(record.stockCode);
      const quote = quoteMap.get(record.stockCode);
      if (!s || !quote) continue;
      if (!this.divergenceCooldownPassed(s, nowMs)) continue;
      const alert = this.buildAlert(ruleCtx, {
        userId: record.userId,
        recordId: record.id,
        watchId: null,
        stockCode: record.stockCode,
        stockName: record.stockName,
        condition: divergence === 'top' ? DOT_ALERT_CONDITION.DIVERGENCE_TOP : DOT_ALERT_CONDITION.DIVERGENCE_BOTTOM,
        level: divergence === 'top' ? DOT_ALERT_LEVEL.WARNING : DOT_ALERT_LEVEL.INFO,
        price: quote.price,
        targetPrice: null,
        message: this.divergenceMessage(record.stockName, record.stockCode, divergence, quote.price),
      });
      if (alert) {
        pending.push(alert);
        s.lastDivergenceAt = nowMs;
      } else suppressed += 1;
    }

    for (const watch of watches) {
      const quote = quoteMap.get(watch.stockCode);
      if (!quote || quote.stale || quote.price <= 0) continue;
      const s = this.states.get(watch.stockCode);

      // 2a) 背离提醒
      const divergence = divergenceByCode.get(watch.stockCode);
      if (divergence && s && this.divergenceCooldownPassed(s, nowMs)) {
        const alert = this.buildAlert(ruleCtx, {
          userId: watch.userId,
          recordId: null,
          watchId: watch.id,
          stockCode: watch.stockCode,
          stockName: watch.stockName,
          condition: divergence === 'top' ? DOT_ALERT_CONDITION.DIVERGENCE_TOP : DOT_ALERT_CONDITION.DIVERGENCE_BOTTOM,
          level: divergence === 'top' ? DOT_ALERT_LEVEL.WARNING : DOT_ALERT_LEVEL.INFO,
          price: quote.price,
          targetPrice: null,
          message: this.divergenceMessage(watch.stockName, watch.stockCode, divergence, quote.price),
        });
        if (alert) {
          pending.push(alert);
          s.lastDivergenceAt = nowMs;
        } else suppressed += 1;
      }

      // 2b) 目标价提醒（仅填了目标买入价的监听；连续 2 个样本确认，防止阈值附近抖动误报）
      const breakKey = `watch:${watch.id}:${DOT_ALERT_CONDITION.KEY_PRICE_BREAK}`;
      if (watch.targetPrice && watch.targetPrice > 0 && quote.price <= watch.targetPrice) {
        if (confirmSample(breakKey, nowMs)) {
          const alert = this.buildAlert(ruleCtx, {
            userId: watch.userId,
            recordId: null,
            watchId: watch.id,
            stockCode: watch.stockCode,
            stockName: watch.stockName,
            condition: DOT_ALERT_CONDITION.KEY_PRICE_BREAK,
            level: DOT_ALERT_LEVEL.INFO,
            price: quote.price,
            targetPrice: watch.targetPrice,
            message: `${watch.stockName}（${watch.stockCode}）现价 ${quote.price.toFixed(3)}，已到目标买入价 ${watch.targetPrice.toFixed(3)}，可按计划关注做T机会`,
          });
          if (alert) pending.push(alert);
          else suppressed += 1;
        }
      } else {
        resetSample(breakKey);
      }
    }

    // 同 tick 同用户仅最高级一条弹窗（含跨服务同 tick 去重）
    this.markDeliverable(pending, ruleCtx);
    const { inserted, dupSkipped } = await this.persistAlerts(pending, now);
    suppressed += dupSkipped;

    const stats: DoTWatchQuoteTickResult = {
      monitored: codes.length,
      recordCount: records.length,
      watchCount: watches.length,
      evaluated,
      inserted,
      suppressed,
      staleSkip,
    };
    if (stats.monitored > 0) {
      logger.info(
        `[doTWatchQuote] 监听完成: monitored=${stats.monitored}(记录=${stats.recordCount},监听=${stats.watchCount}) `
        + `本轮取价=${evaluated}, 写入=${inserted}, 降噪=${suppressed}, stale=${staleSkip}`,
      );
    }
    return stats;
  }

  /** 更新单股行情运行态：涨跌方向、动态频率、tick→分钟K */
  private updateQuoteState(s: WatchQuoteState, quote: ScheduledQuote, nowMs: number): void {
    const price = quote.price;
    // 涨跌对比（与上一次取价）
    if (s.prevPrice !== null && s.prevPrice > 0) {
      const diff = price - s.prevPrice;
      s.direction = diff > 0 ? 'up' : diff < 0 ? 'down' : 'flat';
      s.changePct = (diff / s.prevPrice) * 100;
      this.adjustInterval(s, Math.abs(s.changePct));
    } else {
      s.direction = 'flat';
      s.changePct = 0;
    }
    s.prevPrice = price;
    s.lastPrice = price;

    // tick 聚合分钟K（按自然分钟）
    const barStart = Math.floor(nowMs / 60000) * 60000;
    const volume = Number(quote.volume) || 0;
    if (s.currentBarStart !== barStart) {
      // 分钟切换：封存上一根
      if (s.currentBarStart > 0 && s.ticks.length > 0) {
        const bar = this.aggregateBar(s.currentBarStart, s.ticks);
        s.bars.push(bar);
        if (s.bars.length > DO_T_WATCH_QUOTE_DEFAULTS.minuteBarKeep) {
          s.bars.splice(0, s.bars.length - DO_T_WATCH_QUOTE_DEFAULTS.minuteBarKeep);
        }
      }
      s.currentBarStart = barStart;
      s.ticks = [];
    }
    s.ticks.push({ price, volume, at: nowMs });
  }

  /** 动态取价频率：差距变大→加速（缩短），变小→缓和（拉长） */
  private adjustInterval(s: WatchQuoteState, absChangePct: number): void {
    const D = DO_T_WATCH_QUOTE_DEFAULTS;
    if (absChangePct >= D.acceleratePct) {
      s.intervalSec = Math.max(D.minIntervalSec, Math.round(s.intervalSec * D.accelerateFactor));
    } else if (absChangePct >= D.calmPct) {
      s.intervalSec = D.activeIntervalSec;
    } else {
      s.intervalSec = Math.min(D.maxIntervalSec, Math.round(s.intervalSec * D.calmFactor));
    }
  }

  private aggregateBar(startAt: number, ticks: TickPoint[]): MinuteBar {
    let open = ticks[0].price;
    let close = ticks[ticks.length - 1].price;
    let high = open;
    let low = open;
    // 成交量用该分钟最后一个 tick 的累计量（新浪量为当日累计，非增量）
    let volume = ticks[ticks.length - 1].volume;
    for (const t of ticks) {
      if (t.price > high) high = t.price;
      if (t.price < low) low = t.price;
    }
    return { startAt, open, high, low, close, volume };
  }

  /**
   * MACD / 量能背离判定
   *   顶背离：价格创近 N 根新高且处于上涨段，但 DIF 或 OBV 未同步新高
   *   底背离：价格创近 N 根新低且处于下跌段，但 DIF 或 OBV 未同步新低
   * 数据不足时返回 null；分钟K < macdMinBars 时跳过 MACD 仅看 OBV。
   */
  private detectDivergence(s: WatchQuoteState): 'top' | 'bottom' | null {
    const D = DO_T_WATCH_QUOTE_DEFAULTS;
    // 用「已封存分钟K + 当前进行中的一根」判定，保证最新价格参与比较
    const bars = [...s.bars];
    if (s.ticks.length > 0) bars.push(this.aggregateBar(s.currentBarStart, s.ticks));
    if (bars.length < D.divergenceLookback + 1) return null;

    const klines = bars.map((b) => ({
      open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume,
    }));
    const lastIdx = klines.length - 1;
    const last = klines[lastIdx];
    const prev = klines[lastIdx - 1];
    const windowStart = Math.max(0, lastIdx - D.divergenceLookback + 1);
    const window = klines.slice(windowStart, lastIdx + 1);

    const isRising = last.close > prev.close;
    const isFalling = last.close < prev.close;
    const priceNewHigh = last.close >= Math.max(...window.map((k) => k.close));
    const priceNewLow = last.close <= Math.min(...window.map((k) => k.close));

    // MACD（数据足够才判定）
    let macdTopDiv = false;
    let macdBottomDiv = false;
    if (klines.length >= D.macdMinBars) {
      const { dif } = calcMacd(klines);
      const difWindow = dif.slice(windowStart, lastIdx + 1);
      const lastDif = dif[lastIdx];
      const validDif = difWindow.filter((v): v is number => v !== null && v !== undefined);
      if (lastDif !== null && lastDif !== undefined && validDif.length > 0) {
        const prevDifMax = Math.max(...validDif.slice(0, -1));
        const prevDifMin = Math.min(...validDif.slice(0, -1));
        macdTopDiv = lastDif < prevDifMax;
        macdBottomDiv = lastDif > prevDifMin;
      }
    }

    // OBV 量能（无需长预热）
    const { obv } = calcObv(klines);
    const obvWindow = obv.slice(windowStart, lastIdx + 1);
    const lastObv = obv[lastIdx];
    const validObv = obvWindow.filter((v): v is number => v !== null && v !== undefined);
    let obvTopDiv = false;
    let obvBottomDiv = false;
    if (lastObv !== null && lastObv !== undefined && validObv.length > 1) {
      const prevObvMax = Math.max(...validObv.slice(0, -1));
      const prevObvMin = Math.min(...validObv.slice(0, -1));
      obvTopDiv = lastObv < prevObvMax;
      obvBottomDiv = lastObv > prevObvMin;
    }

    if (isRising && priceNewHigh && (macdTopDiv || obvTopDiv)) {
      s.divergence = 'top';
      return 'top';
    }
    if (isFalling && priceNewLow && (macdBottomDiv || obvBottomDiv)) {
      s.divergence = 'bottom';
      return 'bottom';
    }
    s.divergence = null;
    return null;
  }

  private divergenceCooldownPassed(s: WatchQuoteState, nowMs: number): boolean {
    return nowMs - s.lastDivergenceAt >= DO_T_WATCH_QUOTE_DEFAULTS.divergenceCooldownMin * 60 * 1000;
  }

  private divergenceMessage(name: string, code: string, divergence: 'top' | 'bottom', price: number): string {
    return divergence === 'top'
      ? `${name}（${code}）上涨中出现 MACD/量能顶背离，现价 ${price.toFixed(3)}，可能是价格变动节点，注意回落风险`
      : `${name}（${code}）下跌中出现 MACD/量能底背离，现价 ${price.toFixed(3)}，可能是价格变动节点，关注止跌机会`;
  }

  /** 构造候选提醒（去重/冷却/上限/静音门闩）；返回 null 表示被降噪 */
  private buildAlert(
    ctx: EmitRuleContext,
    spec: {
      userId: number;
      recordId: number | null;
      watchId: number | null;
      stockCode: string;
      stockName: string;
      condition: DoTAlertCondition;
      level: DoTAlertLevel;
      price: number | null;
      targetPrice: number | null;
      message: string;
    },
  ): PendingAlert | null {
    const ownerKey = spec.recordId ? String(spec.recordId) : `w${spec.watchId}`;
    const dedupeKey = buildDedupeKey({
      stockCode: spec.stockCode,
      ownerKey,
      condition: spec.condition,
      price: spec.price,
      refPrice: spec.targetPrice,
      now: ctx.now,
    });
    const decision = this.shouldEmit(ctx, {
      userId: spec.userId,
      recordId: spec.recordId,
      watchId: spec.watchId,
      condition: spec.condition,
      dedupeKey,
    });
    if (decision.action === 'skip') return null;
    return {
      ...spec,
      dedupeKey,
      muted: decision.action === 'muted',
      mutedUntil: decision.action === 'muted' ? decision.mutedUntil : null,
      deliverable: false,
    };
  }

  private shouldEmit(
    ctx: EmitRuleContext,
    key: {
      userId: number;
      recordId: number | null;
      watchId: number | null;
      condition: DoTAlertCondition;
      dedupeKey: string;
    },
  ): { action: 'emit' } | { action: 'muted'; mutedUntil: Date } | { action: 'skip' } {
    if (ctx.todayAlerts.some((a) => a.userId === key.userId && a.dedupeKey === key.dedupeKey)) {
      return { action: 'skip' };
    }
    const sameCondition = ctx.todayAlerts
      .filter((a) => a.userId === key.userId
        && a.condition === key.condition
        && (key.recordId ? a.recordId === key.recordId : a.watchId === key.watchId))
      .sort((a, b) => b.triggeredAt.getTime() - a.triggeredAt.getTime());

    if (sameCondition.length > 0) {
      const latest = sameCondition[0];
      // 背离用独立更长冷却，其余条件用全局冷却
      const cooldownMin = key.condition === DOT_ALERT_CONDITION.DIVERGENCE_TOP
        || key.condition === DOT_ALERT_CONDITION.DIVERGENCE_BOTTOM
        ? DO_T_WATCH_QUOTE_DEFAULTS.divergenceCooldownMin
        : ctx.config.cooldownMin;
      if (ctx.now.getTime() - latest.triggeredAt.getTime() < cooldownMin * 60 * 1000) {
        return { action: 'skip' };
      }
      if (sameCondition.length >= ctx.config.maxPerCondition) return { action: 'skip' };
      if (latest.mutedUntil && latest.mutedUntil.getTime() > ctx.now.getTime()) {
        return { action: 'muted', mutedUntil: latest.mutedUntil };
      }
    }
    return { action: 'emit' };
  }

  private markDeliverable(pending: PendingAlert[], ctx: EmitRuleContext): void {
    // 跨服务同 tick 去重：本 tick 内（60s 窗口）已有另一服务写入的待弹窗行时不再弹窗
    const pendingDeliveryUsers = new Set(
      ctx.todayAlerts
        .filter((a) => a.deliveredAt === null && ctx.now.getTime() - a.triggeredAt.getTime() < 60_000)
        .map((a) => a.userId),
    );
    const bestByUser = new Map<number, number>();
    pending.forEach((item, index) => {
      if (item.muted) return;
      const bestIdx = bestByUser.get(item.userId);
      if (bestIdx === undefined
        || DOT_ALERT_LEVEL_WEIGHT[item.level] > DOT_ALERT_LEVEL_WEIGHT[pending[bestIdx].level]) {
        bestByUser.set(item.userId, index);
      }
    });
    pending.forEach((item, index) => {
      item.deliverable = !item.muted
        && !pendingDeliveryUsers.has(item.userId)
        && bestByUser.get(item.userId) === index;
    });
  }

  private async persistAlerts(
    pending: PendingAlert[],
    now: Date,
  ): Promise<{ inserted: number; dupSkipped: number }> {
    let inserted = 0;
    let dupSkipped = 0;
    for (const item of pending) {
      const count = await this.countTodaySameCondition(item, formatDateKey(now));
      try {
        await getDb().insert(intradayTAlerts).values({
          uuid: generateUuid(),
          userId: item.userId,
          recordId: item.recordId,
          watchId: item.watchId,
          stockCode: item.stockCode,
          direction: null,
          condition: item.condition,
          level: item.level,
          price: item.price === null ? null : item.price.toFixed(3),
          targetPrice: item.targetPrice === null ? null : item.targetPrice.toFixed(3),
          message: item.message,
          dedupeKey: item.dedupeKey,
          alertCount: count + 1,
          triggeredAt: now,
          mutedUntil: item.mutedUntil,
          deliveredAt: item.deliverable ? null : now,
        });
        inserted += 1;
      } catch (err) {
        if (isDuplicateKeyError(err)) dupSkipped += 1;
        else logger.error('[doTWatchQuote] 提醒写入失败:', err);
      }
    }
    return { inserted, dupSkipped };
  }

  private async countTodaySameCondition(item: PendingAlert, todayKey: string): Promise<number> {
    const conditions: ReturnType<typeof eq>[] = [
      eq(intradayTAlerts.userId, item.userId),
      eq(intradayTAlerts.condition, item.condition),
      gte(intradayTAlerts.triggeredAt, dateKeyToDayStart(todayKey)),
      lte(intradayTAlerts.triggeredAt, dateKeyToDayEnd(todayKey)),
    ];
    if (item.recordId) conditions.push(eq(intradayTAlerts.recordId, item.recordId));
    if (item.watchId) conditions.push(eq(intradayTAlerts.watchId, item.watchId));
    const rows = await getDb()
      .select({ id: intradayTAlerts.id })
      .from(intradayTAlerts)
      .where(and(...conditions));
    return rows.length;
  }

  /** 当日未完成做T（全用户，系统级任务） */
  private async loadOpenRecords(todayKey: string): Promise<RecordCandidate[]> {
    const rows = await getDb()
      .select({
        id: intradayTRecords.id,
        userId: intradayTRecords.userId,
        stockCode: intradayTRecords.stockCode,
        stockName: intradayTRecords.stockName,
      })
      .from(intradayTRecords)
      .where(and(
        gte(intradayTRecords.tradeDate, dateKeyToDayStart(todayKey)),
        lte(intradayTRecords.tradeDate, dateKeyToDayEnd(todayKey)),
        inArray(intradayTRecords.status, [DOT_STATUS.OPEN, DOT_STATUS.PARTIAL]),
        isNull(intradayTRecords.deletedAt),
      ));
    return rows;
  }

  /** 窗口内 ACTIVE 监听（含未填目标价的，目标价判定单独过滤） */
  private async loadActiveWatches(now: Date): Promise<WatchCandidate[]> {
    const startGraceAt = new Date(now.getTime() + 1_000);
    const rows = await getDb()
      .select({
        id: doTWatchStocks.id,
        userId: doTWatchStocks.userId,
        stockCode: doTWatchStocks.stockCode,
        stockName: doTWatchStocks.stockName,
        targetPrice: doTWatchStocks.targetPrice,
      })
      .from(doTWatchStocks)
      .where(and(
        eq(doTWatchStocks.monitorStatus, DOT_WATCH_STATUS.ACTIVE),
        isNull(doTWatchStocks.deletedAt),
        lte(doTWatchStocks.monitorStartAt, startGraceAt),
        gt(doTWatchStocks.monitorEndAt, now),
      ));
    return rows.map((r) => ({
      ...r,
      targetPrice: r.targetPrice === null || r.targetPrice === undefined ? null : num(r.targetPrice),
    }));
  }

  private async loadTodayAlerts(userIds: number[], todayKey: string): Promise<TodayAlertRow[]> {
    const rows = await getDb()
      .select({
        id: intradayTAlerts.id,
        userId: intradayTAlerts.userId,
        recordId: intradayTAlerts.recordId,
        watchId: intradayTAlerts.watchId,
        condition: intradayTAlerts.condition,
        dedupeKey: intradayTAlerts.dedupeKey,
        triggeredAt: intradayTAlerts.triggeredAt,
        mutedUntil: intradayTAlerts.mutedUntil,
        deliveredAt: intradayTAlerts.deliveredAt,
      })
      .from(intradayTAlerts)
      .where(and(
        inArray(intradayTAlerts.userId, userIds),
        gte(intradayTAlerts.triggeredAt, dateKeyToDayStart(todayKey)),
        lte(intradayTAlerts.triggeredAt, dateKeyToDayEnd(todayKey)),
      ))
      .orderBy(asc(intradayTAlerts.id));
    return rows.map((r) => ({
      ...r,
      triggeredAt: r.triggeredAt instanceof Date ? r.triggeredAt : new Date(String(r.triggeredAt)),
      mutedUntil: r.mutedUntil
        ? (r.mutedUntil instanceof Date ? r.mutedUntil : new Date(String(r.mutedUntil)))
        : null,
      deliveredAt: r.deliveredAt
        ? (r.deliveredAt instanceof Date ? r.deliveredAt : new Date(String(r.deliveredAt)))
        : null,
    }));
  }
}

function formatDateKey(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function buildDedupeKey(ctx: {
  stockCode: string;
  ownerKey: string;
  condition: DoTAlertCondition;
  price: number | null;
  refPrice: number | null;
  now: Date;
}): string {
  const priceBucket = ctx.price !== null && ctx.refPrice && ctx.refPrice > 0
    ? String(Math.floor(ctx.price / (ctx.refPrice * DOT_ALERT_DEFAULTS.priceBucketPct)))
    : '0';
  const slot = Math.floor(
    (ctx.now.getHours() * 60 + ctx.now.getMinutes()) / DOT_ALERT_DEFAULTS.timeBucketMin,
  );
  const timeBucket = `${formatDateKey(ctx.now)}#${slot}`;
  return [ctx.stockCode, ctx.ownerKey, ctx.condition, priceBucket, timeBucket].join('|');
}

export const doTWatchQuoteService = new DoTWatchQuoteService();
