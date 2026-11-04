/**
 * 做T 优先提醒监控服务（P1，方案 9.3 + 10.3.1）
 *
 * 单一数据流原则（历史经验：边沿触发必须由单一入口驱动）：
 *   提醒状态只来源于「本服务每轮轮询」这一个入口，聊天/表单/结算均不写 alerts，
 *   避免多入口覆盖状态导致漏触发/重复触发。
 *
 * 触发条件（仅 P0 未完成做T；P1 监听名单的目标价/涨跌/背离已迁至 doTWatchQuoteService）：
 *   P0 未完成做T（当日 OPEN/PARTIAL 记录，优先级 RECORD=1）
 *     - SELL_FIRST 反T：现价 ≤ 回买区上沿 → ENTER_ZONE(warning)；
 *                       现价 < 回买区下沿 → BELOW_SUGGEST(info)
 *     - BUY_FIRST 正T：现价 ≥ 回卖区下沿 → ENTER_ZONE(warning)；
 *                       现价 > 回卖区上沿 → ABOVE_SUGGEST(info)
 *     - 14:45（do_t_late_time）后仍未完成 → LATE_DECISION(danger)
 *
 * 建议区取值：优先 suggest_close_low/high（未来适合度引擎写入）；
 *   P0 记录该两列为空时，回退为 [目标收益价, 不亏价]（反T）/[不亏价, 目标收益价]（正T），
 *   保证适合度引擎落地前调度器也能产出有意义的提醒。
 *
 * 去重/降噪（方案 9.3）：
 *   dedupe_key = stockCode|recordId|condition|priceBucket(0.5%)|date#timeBucket(10min)
 *   + 同条件冷却（do_t_alert_cooldown_min，跨价格桶也不重复）
 *   + 同条件每日上限（do_t_alert_max_per_condition）
 *   + 用户静音（最近一条 muted_until 未到期：只入库、delivered_at=触发时刻，宿主不弹窗）
 *   + 同 tick 同用户多条件命中：仅级别最高一条 delivered_at=NULL 待弹窗，其余入库不弹窗
 */
import { and, asc, eq, gte, inArray, isNull, lte } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import {
  intradayTRecords,
  intradayTAlerts,
} from '../db/schema.js';
import { generateUuid } from '../utils/uuid.js';
import { logger } from '../utils/logger.js';
import {
  dateKeyToDayEnd,
  dateKeyToDayStart,
  isDuplicateKeyError,
  num,
} from '../utils/doTCommon.js';
import { loadDoTConfig } from './doTConfig.service.js';
import type { DoTConfig } from './doTConfig.service.js';
import { confirmSample, resetSample } from '../utils/doTConfirm.js';
import { quoteScheduler } from '../modules/data-fetch/providers/quoteScheduler.js';
import type { ScheduledQuote } from '../modules/data-fetch/providers/quoteScheduler.js';
import {
  DOT_ALERT_CONDITION,
  DOT_ALERT_DEFAULTS,
  DOT_ALERT_LEVEL,
  DOT_ALERT_LEVEL_WEIGHT,
  DOT_DIRECTION,
  DOT_STATUS,
  DOT_WATCH_PRIORITY,
} from '../constants/doTParams.js';
import type { DoTAlertCondition, DoTAlertLevel } from '../constants/doTParams.js';

/** 一轮监控的统计（供 runner 打日志，便于从日志判断监控是否活着） */
export interface DoTMonitorTickResult {
  /** 参与监控的标的数（未完成记录 + 有目标价的监听，同代码去重） */
  monitored: number;
  recordCount: number;
  watchCount: number;
  /** 本轮拿到的非 stale 行情数 */
  quotes: number;
  /** 实际写入账本的提醒数 */
  inserted: number;
  /** 去重键/冷却/上限/唯一键竞态跳过数 */
  suppressed: number;
  /** 行情 stale 或缺失导致无法判价的标的数 */
  staleSkip: number;
  /** 取价层计数（新取/缓存/失败/退避） */
  fetched: number;
  cached: number;
  failed: number;
  backoff: number;
}

interface RecordCandidate {
  id: number;
  userId: number;
  stockCode: string;
  stockName: string;
  direction: string;
  breakeven: number;
  targetClose: number;
  suggestLow: number | null;
  suggestHigh: number | null;
}

interface PendingAlert {
  userId: number;
  recordId: number | null;
  watchId: number | null;
  stockCode: string;
  stockName: string;
  direction: string | null;
  condition: DoTAlertCondition;
  level: DoTAlertLevel;
  price: number | null;
  targetPrice: number | null;
  message: string;
  dedupeKey: string;
  /** 静音行：入库但不弹窗 */
  muted: boolean;
  /** 静音截止（沿用上一条同条件提醒的静音期，保证新插入行也继续静音） */
  mutedUntil: Date | null;
  /** 本 tick 是否允许弹窗（每用户仅最高级一条为 true，persist 前由 run 统一标记） */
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

/** 降噪判定上下文（一次 run 内不可变） */
interface EmitRuleContext {
  config: DoTConfig['alert'];
  todayAlerts: TodayAlertRow[];
  now: Date;
}

class DoTMonitorService {
  /** 执行一轮监控（由 doTMonitorRunner 在交易时段内定时调用） */
  async run(now: Date = new Date()): Promise<DoTMonitorTickResult> {
    const { alert: alertConfig, watch: watchConfig } = await loadDoTConfig();
    const todayKey = formatDateKey(now);

    const records = await this.loadOpenRecords(todayKey);

    const subscriptions = records.map((r) => ({
      code: r.stockCode,
      priority: DOT_WATCH_PRIORITY.RECORD,
    }));

    const quoteMap = new Map<string, ScheduledQuote>();
    const quoteStats = { fetched: 0, cached: 0, failed: 0, backoff: 0 };
    if (subscriptions.length > 0) {
      const quoteResult = await quoteScheduler.getQuotes(subscriptions);
      for (const [code, quote] of quoteResult.quotes) quoteMap.set(code, quote);
      quoteStats.fetched = quoteResult.fetched;
      quoteStats.cached = quoteResult.cached;
      quoteStats.failed = quoteResult.failed;
      quoteStats.backoff = quoteResult.backoff;
    }

    // 预读今日已有提醒：去重/冷却/上限/静音全部走内存判定（用户量小，一次查询即可）
    const userIds = [...new Set(records.map((r) => r.userId))];
    const todayAlerts = userIds.length > 0 ? await this.loadTodayAlerts(userIds, todayKey) : [];
    const ruleCtx: EmitRuleContext = { config: alertConfig, todayAlerts, now };

    const lateMinutes = hhmmToMinutes(alertConfig.lateTime);
    const nowMinutes = now.getHours() * 60 + now.getMinutes();
    const isLateSession = lateMinutes !== null && nowMinutes >= lateMinutes;

    const pending: PendingAlert[] = [];
    let suppressed = 0;
    let staleSkip = 0;
    let freshQuotes = 0;

    for (const record of records) {
      const quote = quoteMap.get(record.stockCode);
      const priceUsable = Boolean(quote && !quote.stale && quote.price > 0);
      if (priceUsable) freshQuotes += 1;
      else if (quote?.stale || (quote && quote.price <= 0)) staleSkip += 1;

      // 价格类条件：行情缺失或 stale（>90s 未更新）一律不触发（不用旧快照误报）
      if (priceUsable && quote) {
        const zone = this.resolveZone(record);
        if (zone) {
          const result = record.direction === DOT_DIRECTION.SELL_FIRST
            ? this.evaluateSellFirst(record, quote, zone, ruleCtx)
            : this.evaluateBuyFirst(record, quote, zone, ruleCtx);
          pending.push(...result.pending);
          suppressed += result.suppressed;
        }
      }

      // 尾盘强提示：时间驱动，不依赖行情；按 10 分钟时间桶去重
      if (isLateSession) {
        const closeLeg = record.direction === DOT_DIRECTION.SELL_FIRST ? '回买' : '回卖';
        const directionText = record.direction === DOT_DIRECTION.SELL_FIRST ? '反T' : '正T';
        const result = this.buildRecordAlert(ruleCtx, {
          record,
          condition: DOT_ALERT_CONDITION.LATE_DECISION,
          level: DOT_ALERT_LEVEL.DANGER,
          price: null,
          targetPrice: null,
          fixedPriceBucket: 't',
          message: `${record.stockName}（${record.stockCode}）做T未完成（${directionText}），${watchConfig.closeTime} 前需决定${closeLeg}或放弃`,
        });
        if (result) pending.push(result);
        else suppressed += 1;
      }
    }

    // 同 tick 同用户：仅级别最高的一条待弹窗（danger > warning > info），其余入库不弹窗
    this.markDeliverable(pending, ruleCtx);

    const { inserted, dupSkipped } = await this.persistAlerts(pending, now);
    suppressed += dupSkipped;

    const stats: DoTMonitorTickResult = {
      monitored: new Set(records.map((r) => r.stockCode)).size,
      recordCount: records.length,
      watchCount: 0,
      quotes: freshQuotes,
      inserted,
      suppressed,
      staleSkip,
      fetched: quoteStats.fetched,
      cached: quoteStats.cached,
      failed: quoteStats.failed,
      backoff: quoteStats.backoff,
    };

    if (stats.monitored > 0 || stats.inserted > 0) {
      logger.info(
        `[doT] 监控完成: monitored=${stats.monitored}(记录=${stats.recordCount}) `
        + `取价=${stats.quotes}(新取=${stats.fetched},缓存=${stats.cached},失败=${stats.failed},退避=${stats.backoff}) `
        + `写入=${stats.inserted}, 降噪=${stats.suppressed}, stale=${stats.staleSkip}`,
      );
    }
    return stats;
  }

  /** 反T（先卖后买）价格判定 */
  private evaluateSellFirst(
    record: RecordCandidate,
    quote: ScheduledQuote,
    zone: { low: number; high: number },
    ctx: EmitRuleContext,
  ): { pending: PendingAlert[]; suppressed: number } {
    const list: PendingAlert[] = [];
    let suppressed = 0;

    const enterKey = `record:${record.id}:${DOT_ALERT_CONDITION.ENTER_ZONE}`;
    if (quote.price <= zone.high) {
      // 连续 2 个样本确认（防止买卖盘跳动在阈值附近反复穿越导致误报）
      if (confirmSample(enterKey, ctx.now.getTime())) {
        const alert = this.buildRecordAlert(ctx, {
          record,
          condition: DOT_ALERT_CONDITION.ENTER_ZONE,
          level: DOT_ALERT_LEVEL.WARNING,
          price: quote.price,
          targetPrice: zone.high,
          message: `${record.stockName}（${record.stockCode}）现价 ${quote.price.toFixed(3)} 进入回买区（${zone.low.toFixed(3)}~${zone.high.toFixed(3)}），可考虑回买`,
        });
        if (alert) list.push(alert);
        else suppressed += 1;
      }
    } else {
      resetSample(enterKey);
    }

    const belowKey = `record:${record.id}:${DOT_ALERT_CONDITION.BELOW_SUGGEST}`;
    if (zone.high > zone.low && quote.price < zone.low) {
      if (confirmSample(belowKey, ctx.now.getTime())) {
        const alert = this.buildRecordAlert(ctx, {
          record,
          condition: DOT_ALERT_CONDITION.BELOW_SUGGEST,
          level: DOT_ALERT_LEVEL.INFO,
          price: quote.price,
          targetPrice: zone.low,
          message: `${record.stockName}（${record.stockCode}）现价 ${quote.price.toFixed(3)}，已跌破建议回买下限 ${zone.low.toFixed(3)}，若继续放量下跌，可等止跌再回买`,
        });
        if (alert) list.push(alert);
        else suppressed += 1;
      }
    } else {
      resetSample(belowKey);
    }
    return { pending: list, suppressed };
  }

  /** 正T（先买后卖）价格判定 */
  private evaluateBuyFirst(
    record: RecordCandidate,
    quote: ScheduledQuote,
    zone: { low: number; high: number },
    ctx: EmitRuleContext,
  ): { pending: PendingAlert[]; suppressed: number } {
    const list: PendingAlert[] = [];
    let suppressed = 0;

    const enterKey = `record:${record.id}:${DOT_ALERT_CONDITION.ENTER_ZONE}`;
    if (quote.price >= zone.low) {
      if (confirmSample(enterKey, ctx.now.getTime())) {
        const alert = this.buildRecordAlert(ctx, {
          record,
          condition: DOT_ALERT_CONDITION.ENTER_ZONE,
          level: DOT_ALERT_LEVEL.WARNING,
          price: quote.price,
          targetPrice: zone.low,
          message: `${record.stockName}（${record.stockCode}）现价 ${quote.price.toFixed(3)} 进入回卖区（${zone.low.toFixed(3)}~${zone.high.toFixed(3)}），可考虑分批回卖`,
        });
        if (alert) list.push(alert);
        else suppressed += 1;
      }
    } else {
      resetSample(enterKey);
    }

    const aboveKey = `record:${record.id}:${DOT_ALERT_CONDITION.ABOVE_SUGGEST}`;
    if (zone.high > zone.low && quote.price > zone.high) {
      if (confirmSample(aboveKey, ctx.now.getTime())) {
        const alert = this.buildRecordAlert(ctx, {
          record,
          condition: DOT_ALERT_CONDITION.ABOVE_SUGGEST,
          level: DOT_ALERT_LEVEL.INFO,
          price: quote.price,
          targetPrice: zone.high,
          message: `${record.stockName}（${record.stockCode}）现价 ${quote.price.toFixed(3)}，已冲过建议回卖上限 ${zone.high.toFixed(3)}，可分批回卖，勿贪`,
        });
        if (alert) list.push(alert);
        else suppressed += 1;
      }
    } else {
      resetSample(aboveKey);
    }
    return { pending: list, suppressed };
  }

  /** 构造一条记录类候选提醒（含去重/冷却/上限/静音门闩判定）；返回 null 表示被降噪 */
  private buildRecordAlert(
    ctx: EmitRuleContext,
    spec: {
      record: RecordCandidate;
      condition: DoTAlertCondition;
      level: DoTAlertLevel;
      price: number | null;
      targetPrice: number | null;
      message: string;
      fixedPriceBucket?: string;
    },
  ): PendingAlert | null {
    const ownerKey = String(spec.record.id);
    const dedupeKey = buildDedupeKey({
      stockCode: spec.record.stockCode,
      ownerKey,
      condition: spec.condition,
      price: spec.price,
      refPrice: spec.targetPrice,
      now: ctx.now,
      fixedPriceBucket: spec.fixedPriceBucket,
    });
    const decision = this.shouldEmit(ctx, {
      userId: spec.record.userId,
      recordId: spec.record.id,
      watchId: null,
      condition: spec.condition,
      dedupeKey,
    });
    if (decision.action === 'skip') return null;
    return {
      userId: spec.record.userId,
      recordId: spec.record.id,
      watchId: null,
      stockCode: spec.record.stockCode,
      stockName: spec.record.stockName,
      direction: spec.record.direction,
      condition: spec.condition,
      level: spec.level,
      price: spec.price,
      targetPrice: spec.targetPrice,
      message: spec.message,
      dedupeKey,
      muted: decision.action === 'muted',
      mutedUntil: decision.action === 'muted' ? decision.mutedUntil : null,
      deliverable: false,
    };
  }

  /**
   * 降噪门闩判定。
   * @returns emit 正常待弹窗 / muted 静音期入库不下发（带截止时间） / skip 不写入
   */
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
    // 同一 10 分钟桶 + 0.5% 价格桶已落库（内存先判，避免无谓 INSERT；唯一键最终兜底）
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
      // 冷却（跨价格桶也不重复）
      const cooldownMs = ctx.config.cooldownMin * 60 * 1000;
      if (ctx.now.getTime() - latest.triggeredAt.getTime() < cooldownMs) return { action: 'skip' };
      // 每日上限
      if (sameCondition.length >= ctx.config.maxPerCondition) return { action: 'skip' };
      // 静音：最近一条 muted_until 未到期 → 只入库不下发，截止时间沿用到新行
      if (latest.mutedUntil && latest.mutedUntil.getTime() > ctx.now.getTime()) {
        return { action: 'muted', mutedUntil: latest.mutedUntil };
      }
    }
    return { action: 'emit' };
  }

  /**
   * 同 tick 同用户只下发级别最高的一条（deliverable=true → delivered_at=NULL 待弹窗）。
   * 另外跨服务去重：本 tick 内（60s 窗口）已有另一服务写入的待弹窗行时，本服务不再弹窗，
   * 前端全局 Host 同一时刻只展示一条，避免同一 tick 两条通知叠出。
   */
  private markDeliverable(pending: PendingAlert[], ctx: EmitRuleContext): void {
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

  /**
   * 统一写库（本轮末尾一次性写，边沿状态不交错）。
   * 唯一键冲突（多实例竞态）按去重处理，不抛错。
   */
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
          direction: item.direction,
          condition: item.condition,
          level: item.level,
          price: item.price === null ? null : item.price.toFixed(3),
          targetPrice: item.targetPrice === null ? null : item.targetPrice.toFixed(3),
          message: item.message,
          dedupeKey: item.dedupeKey,
          alertCount: count + 1,
          triggeredAt: now,
          mutedUntil: item.mutedUntil,
          // 非最高级/静音行：写触发时刻表示「不弹窗但可在明细看到」
          deliveredAt: item.deliverable ? null : now,
        });
        inserted += 1;
      } catch (err) {
        if (isDuplicateKeyError(err)) {
          // 另一实例同 tick 已写，正常去重
          dupSkipped += 1;
        } else {
          logger.error('[doT] 提醒写入失败:', err);
        }
      }
    }
    return { inserted, dupSkipped };
  }

  /** 同股同条件今日已发条数（DB 口径，避免内存账本与实际落库漂移） */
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

  /** 查当日未完成做T（全用户，runner 是系统级任务，不按登录用户隔离） */
  private async loadOpenRecords(todayKey: string): Promise<RecordCandidate[]> {
    const rows = await getDb()
      .select({
        id: intradayTRecords.id,
        userId: intradayTRecords.userId,
        stockCode: intradayTRecords.stockCode,
        stockName: intradayTRecords.stockName,
        direction: intradayTRecords.direction,
        breakeven: intradayTRecords.breakevenClosePrice,
        targetClose: intradayTRecords.targetClosePrice,
        suggestLow: intradayTRecords.suggestCloseLow,
        suggestHigh: intradayTRecords.suggestCloseHigh,
      })
      .from(intradayTRecords)
      .where(and(
        gte(intradayTRecords.tradeDate, dateKeyToDayStart(todayKey)),
        lte(intradayTRecords.tradeDate, dateKeyToDayEnd(todayKey)),
        inArray(intradayTRecords.status, [DOT_STATUS.OPEN, DOT_STATUS.PARTIAL]),
        isNull(intradayTRecords.deletedAt),
      ));
    return rows.map((r) => ({
      id: r.id,
      userId: r.userId,
      stockCode: r.stockCode,
      stockName: r.stockName,
      direction: r.direction,
      breakeven: num(r.breakeven),
      targetClose: num(r.targetClose),
      suggestLow: r.suggestLow === null || r.suggestLow === undefined ? null : num(r.suggestLow),
      suggestHigh: r.suggestHigh === null || r.suggestHigh === undefined ? null : num(r.suggestHigh),
    }));
  }

  /** 建议区：优先引擎建议价；空列回退 [目标收益价, 不亏价]（反T）/[不亏价, 目标收益价]（正T） */
  private resolveZone(record: RecordCandidate): { low: number; high: number } | null {
    const suggestLow = record.suggestLow && record.suggestLow > 0 ? record.suggestLow : null;
    const suggestHigh = record.suggestHigh && record.suggestHigh > 0 ? record.suggestHigh : null;
    let low: number;
    let high: number;
    if (suggestLow && suggestHigh) {
      low = suggestLow;
      high = suggestHigh;
    } else if (record.direction === DOT_DIRECTION.SELL_FIRST) {
      // 反T：目标收益价更低（下沿），不亏价是上沿
      low = record.targetClose;
      high = record.breakeven;
    } else {
      // 正T：不亏价是下沿，目标收益价更高（上沿）
      low = record.breakeven;
      high = record.targetClose;
    }
    if (!(low > 0) || !(high > 0)) return null;
    return { low: Math.min(low, high), high: Math.max(low, high) };
  }

  /** 预读今日全部提醒（去重/冷却/上限/静音判定用） */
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

/** 本地日期键 YYYY-MM-DD（不能用 toISOString，UTC 在凌晨会跨日） */
function formatDateKey(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** HH:mm 转当日分钟数，非法返回 null */
function hhmmToMinutes(value: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh > 23 || mm > 59) return null;
  return hh * 60 + mm;
}

/**
 * 去重键：stockCode|ownerKey|condition|priceBucket|date#timeBucket
 *  - priceBucket：以阈值价 refPrice 为基准按 0.5% 分桶；时间类条件用固定桶 't'
 *  - timeBucket：当天 10 分钟槽位，前置日期防跨日撞键
 */
function buildDedupeKey(ctx: {
  stockCode: string;
  ownerKey: string;
  condition: DoTAlertCondition;
  price: number | null;
  refPrice: number | null;
  now: Date;
  fixedPriceBucket?: string;
}): string {
  const priceBucket = ctx.fixedPriceBucket
    ?? (ctx.price !== null && ctx.refPrice && ctx.refPrice > 0
      ? String(Math.floor(ctx.price / (ctx.refPrice * DOT_ALERT_DEFAULTS.priceBucketPct)))
      : '0');
  const slot = Math.floor(
    (ctx.now.getHours() * 60 + ctx.now.getMinutes()) / DOT_ALERT_DEFAULTS.timeBucketMin,
  );
  const timeBucket = `${formatDateKey(ctx.now)}#${slot}`;
  return [ctx.stockCode, ctx.ownerKey, ctx.condition, priceBucket, timeBucket].join('|');
}

export const doTMonitorService = new DoTMonitorService();
