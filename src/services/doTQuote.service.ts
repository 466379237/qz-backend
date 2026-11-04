/**
 * 做T 列表实时行情服务（列表 / 首页卡片的取价、stale 口径与浮盈计算）
 *
 * 为什么独立成服务：
 *   `doTEntryService` / `doTQueryService` 之前只读 `doTWatchQuoteService` 的进程内快照，
 *   快照仅在监控 tick 时更新：调度没跑或非交易时段时列表恒为「-」，
 *   且无法区分「没取到」「行情过期」「本来就不该取」，也没有浮盈字段。
 *   本服务统一封装四件事：
 *     1. 交易时段内按优先级批量取价（复用 quoteScheduler 的 5s TTL / 单飞 / 限流余量）；
 *     2. 非交易时段 **零请求**，直接返回 reason=non_session；
 *     3. 行情超过 90s 未更新（stale）不参与展示，返回 reason=stale；
 *     4. 浮盈口径见 calcFloatProfit（按现价完成剩余第二腿后的本轮预计净收益，单位元）。
 *
 * 浮盈口径（明确约定，不做第二种解释）：
 *   floatProfit = 首腿现金流 + 已回补腿现金流 + 按现价估算的剩余第二腿现金流
 *     - 反T：首腿卖出收钱 openAmount - openFeeTotal；第二腿买入付钱，故现金流取负
 *     - 正T：首腿买入付钱；第二腿卖出收钱
 *   即「假设此刻把剩余数量全部按现价平掉，本轮做T 能赚/亏多少钱（含双边费用）」，
 *   与 realizedProfit 同一口径（只是把剩余腿按现价预估），不是「相对摊薄后成本」。
 *   diffTarget（元）= floatProfit - targetAmount（负数=已超过目标收益）；
 *   diffBreakeven（元/股）= 现价与不亏价的价差（正数=还差，负数=已越过不亏价）。
 */
import { quoteScheduler } from '../modules/data-fetch/providers/quoteScheduler.js';
import type { ScheduledQuote } from '../modules/data-fetch/providers/quoteScheduler.js';
import { calcFee, roundMoney } from '../modules/data-analysis/providers/business/doT.provider.js';
import {
  DOT_ALERT_DEFAULTS,
  DOT_DIRECTION,
  DOT_WATCH_PRIORITY,
} from '../constants/doTParams.js';
import type { DoTFeeParams, DoTSecurityType } from '../constants/doTParams.js';
import { formatLocalDateTime, isTradingSession } from '../utils/doTCommon.js';
import { doTWatchQuoteService } from './doTWatchQuote.service.js';

/** 列表行情不可用的原因（前端据此在 title 里解释为什么是「-」） */
export type DoTQuoteReason = 'ok' | 'stale' | 'non_session' | 'failed' | 'not_applicable';

/** 单代码列表行情快照（与 DoTEntryItem / DoTRecord 的实时字段一一对应） */
export interface DoTListQuote {
  currentPrice: number | null;
  priceDirection: 'up' | 'down' | 'flat' | null;
  changePct: number | null;
  fetchIntervalSec: number | null;
  divergence: 'top' | 'bottom' | null;
  reason: DoTQuoteReason;
  quoteTime: string | null;
}

/** 浮盈计算的输入（列表瘦投影里可直接取到的字段） */
export interface DoTFloatProfitInput {
  direction: string | null;
  securityType: string | null;
  openAmount: number;
  /** 首腿四项费用合计 */
  openFeeTotal: number;
  closeAmount: number;
  closeFee: number;
  openQty: number;
  closeQty: number;
  /** 目标收益额（元）；为空时 diffTarget 返回 null */
  targetAmount: number | null;
  /** 不亏反向成交价 */
  breakevenClosePrice: number | null;
}

export interface DoTFloatProfitResult {
  /** 按现价完成剩余第二腿后的本轮预计净收益（元） */
  floatProfit: number | null;
  /** 距离目标收益额还差多少（元，负数=已超过） */
  diffTarget: number | null;
  /** 现价与不亏价的价差（元/股，正数=还差，负数=已越过） */
  diffBreakeven: number | null;
}

const EMPTY_QUOTE_BY_REASON = (reason: DoTQuoteReason): DoTListQuote => ({
  currentPrice: null,
  priceDirection: null,
  changePct: null,
  fetchIntervalSec: null,
  divergence: null,
  reason,
  quoteTime: null,
});

class DoTQuoteService {
  /**
   * 批量取列表行情。
   * @param recordCodes 属于「未完成做T 记录」的代码，传给调度器做 RECORD 优先级
   * @param now 可注入当前时刻（测试用；默认真实时间）
   */
  async getListQuotes(
    codes: string[],
    recordCodes: Set<string> = new Set(),
    now: Date = new Date(),
  ): Promise<Map<string, DoTListQuote>> {
    const unique = [...new Set(codes.map((c) => String(c || '').trim()).filter((c) => /^\d{6}$/.test(c)))];
    const result = new Map<string, DoTListQuote>();
    if (unique.length === 0) return result;

    // 非交易时段零请求：既避免无意义行情消耗，也让前端明确显示「非交易时段」
    if (!isTradingSession(now)) {
      for (const code of unique) result.set(code, EMPTY_QUOTE_BY_REASON('non_session'));
      return result;
    }

    const subscriptions = unique.map((code) => ({
      code,
      priority: recordCodes.has(code) ? DOT_WATCH_PRIORITY.RECORD : DOT_WATCH_PRIORITY.WATCH,
    }));
    const scheduled = await quoteScheduler.getQuotes(subscriptions);
    // 动态间隔与背离来自监听服务的运行态（列表只读展示，不触发计算）
    const runtime = doTWatchQuoteService.getWatchQuoteSnapshot(unique);

    for (const code of unique) {
      const quote: ScheduledQuote | undefined = scheduled.quotes.get(code);
      const base = EMPTY_QUOTE_BY_REASON('failed');
      base.fetchIntervalSec = runtime.get(code)?.fetchIntervalSec ?? null;
      base.divergence = runtime.get(code)?.divergence ?? null;

      if (!quote || !Number.isFinite(quote.price) || quote.price <= 0) {
        result.set(code, base);
        continue;
      }
      base.quoteTime = formatLocalDateTime(quote.fetchedAt);
      if (quote.stale) {
        result.set(code, { ...base, reason: 'stale' });
        continue;
      }

      const prevClose = Number(quote.prevClose) || 0;
      const changePct = prevClose > 0
        ? Number((((quote.price - prevClose) / prevClose) * 100).toFixed(2))
        : null;
      result.set(code, {
        currentPrice: quote.price,
        priceDirection: changePct == null ? 'flat' : changePct > 0 ? 'up' : changePct < 0 ? 'down' : 'flat',
        changePct,
        fetchIntervalSec: base.fetchIntervalSec,
        divergence: base.divergence,
        reason: 'ok',
        quoteTime: base.quoteTime,
      });
    }
    return result;
  }
}

/**
 * 浮盈：假设此刻按现价平掉剩余数量，本轮做T 的预计净收益（元）。
 * 现价缺失 / 已无剩余数量 / 方向非法时返回全 null（列表显示「-」）。
 */
export function calcFloatProfit(
  input: DoTFloatProfitInput,
  price: number | null,
  feeParams: DoTFeeParams,
): DoTFloatProfitResult {
  const empty: DoTFloatProfitResult = { floatProfit: null, diffTarget: null, diffBreakeven: null };
  if (price == null || !Number.isFinite(price) || price <= 0) return empty;
  const sellFirst = input.direction === DOT_DIRECTION.SELL_FIRST;
  const buyFirst = input.direction === DOT_DIRECTION.BUY_FIRST;
  if (!sellFirst && !buyFirst) return empty;

  const remainingQty = Math.max(0, input.openQty - input.closeQty);
  const openCash = sellFirst
    ? input.openAmount - input.openFeeTotal
    : -(input.openAmount + input.openFeeTotal);
  const closeCashActual = sellFirst
    ? -(input.closeAmount + input.closeFee)
    : input.closeAmount - input.closeFee;

  let estCloseCash = 0;
  if (remainingQty > 0) {
    const amountNow = roundMoney(price * remainingQty);
    // 剩余腿的方向：反T 回买（BUY），正T 回卖（SELL）
    const feeNow = calcFee(
      amountNow,
      sellFirst ? 'BUY' : 'SELL',
      (input.securityType || 'STOCK') as DoTSecurityType,
      feeParams,
    ).total;
    estCloseCash = sellFirst ? -(amountNow + feeNow) : amountNow - feeNow;
  }

  const floatProfit = roundMoney(openCash + closeCashActual + estCloseCash);
  const diffTarget = input.targetAmount == null
    ? null
    : roundMoney(floatProfit - input.targetAmount);
  const diffBreakeven = input.breakevenClosePrice == null
    ? null
    : roundMoney(sellFirst ? price - input.breakevenClosePrice : input.breakevenClosePrice - price);

  return { floatProfit, diffTarget, diffBreakeven };
}

/** 进程内单例：列表取价全部走这里，保证与巡检共用同一份行情缓存 */
export const doTQuoteService = new DoTQuoteService();

/** 供测试断言：当前 stale 阈值（秒），避免用例里再硬编码 90 */
export const DO_T_STALE_SEC = DOT_ALERT_DEFAULTS.staleSec;
