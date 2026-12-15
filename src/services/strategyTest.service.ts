// 战法测试服务：模版 CRUD + 单票逐日回测 + 多战法批量对比
import { and, asc, desc, eq, gte, inArray, isNull, lte } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { strategies, strategyTestTemplates, stockDailyBars } from '../db/schema.js';
import { generateUuid } from '../utils/uuid.js';
import { toBeijingDateKey } from '../config/timezone.js';
import { logger } from '../utils/logger.js';
import { dataFetch } from '../modules/data-fetch/index.js';
import { BUILTIN_STRATEGY_KEYS } from '../constants/assessmentStrategies.js';
import {
  buildIndicatorCache,
  conditionFillPrice,
  createConditionState,
  evaluateConditionOrderDay,
  evaluateIndicatorRule,
  isConditionRule,
  isIndicatorRule,
  RULE_LABELS,
  type ConditionRuleType,
  type ConditionState,
  type IndicatorCache,
  type IndicatorRuleType,
  type RuleSignal,
  type TestBar,
  type TestRuleType,
} from './strategyTest.rules.js';

const MAX_STRATEGIES = 20;
const MAX_BARS = 500;
const WARMUP_DAYS = 120;

export interface TestTemplateDto {
  name?: string;
  stockCode: string;
  stockName?: string;
  start: string;
  end: string;
  initialCash: number;
  orderAmount: number;
  ruleType?: string | null;
  ruleParams?: Record<string, any> | null;
  isDefault?: boolean;
}

export interface TestTrade {
  signalDate: string;
  fillDate: string;
  side: 'BUY' | 'SELL';
  price: number;
  qty: number;
  amount: number;
  fee: number;
  pnl: number;
  reason: string;
}

export interface TestMetrics {
  initialCash: number;
  finalEquity: number;
  profit: number;
  profitRate: number;
  maxDrawdownAmount: number;
  maxDrawdownRate: number;
  maxLoss: number;
  tradeCount: number;
  winRate: number;
  feeTotal: number;
  finalPosition: number;
  finalPositionValue: number;
  performanceMs: number;
}

export interface TestResult {
  strategyId: number;
  strategyKey: string;
  strategyName: string;
  ruleType: TestRuleType;
  ruleLabel: string;
  ruleParams: Record<string, any>;
  stockCode: string;
  stockName: string;
  start: string;
  end: string;
  metrics: TestMetrics;
  equityCurve: Array<{ date: string; equity: number }>;
  priceCurve: Array<{ date: string; close: number }>;
  positionCurve: Array<{ date: string; position: number }>;
  trades: TestTrade[];
  warnings: string[];
  templateId?: number;
}

interface AccountState {
  cash: number;
  position: number;
  available: number;
  avgCost: number;
  feeTotal: number;
  peakEquity: number;
  maxDrawdownAmount: number;
  maxDrawdownRate: number;
  lastEquity: number;
  trades: TestTrade[];
  equityCurve: Array<{ date: string; equity: number }>;
  positionCurve: Array<{ date: string; position: number }>;
  warnings: string[];
  wins: number;
  sells: number;
  maxLoss: number;
}

function strategyTestError(code: number, message: string) {
  return Object.assign(new Error(message), { code });
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function isDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value));
}

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return toBeijingDateKey(d);
}

function parseJson(value: unknown): any {
  if (value == null) return null;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
  return value;
}

function securityTypeOf(code: string): 'STOCK' | 'ETF' {
  return /^(15|16|50|51|52|56|58)/.test(String(code)) ? 'ETF' : 'STOCK';
}

function calcFee(side: 'BUY' | 'SELL', amount: number, securityType: 'STOCK' | 'ETF'): number {
  const commission = round2(Math.max(amount * 0.00025, 5));
  const stamp = side === 'SELL' && securityType === 'STOCK' ? round2(amount * 0.0005) : 0;
  const transfer = securityType === 'STOCK' ? round2(amount * 0.00001) : 0;
  return round2(commission + stamp + transfer);
}

function isBuiltinKey(key: string): boolean {
  return (BUILTIN_STRATEGY_KEYS as readonly string[]).includes(key);
}

function emptyAccount(initialCash: number, warnings: string[]): AccountState {
  return {
    cash: initialCash,
    position: 0,
    available: 0,
    avgCost: 0,
    feeTotal: 0,
    peakEquity: initialCash,
    maxDrawdownAmount: 0,
    maxDrawdownRate: 0,
    lastEquity: initialCash,
    trades: [],
    equityCurve: [],
    positionCurve: [],
    warnings,
    wins: 0,
    sells: 0,
    maxLoss: 0,
  };
}

function markEquity(state: AccountState, bar: TestBar): void {
  const equity = round2(state.cash + state.position * bar.close);
  state.lastEquity = equity;
  state.equityCurve.push({ date: bar.date, equity });
  state.positionCurve.push({ date: bar.date, position: state.position });
  if (equity > state.peakEquity) state.peakEquity = equity;
  const ddAmount = round2(state.peakEquity - equity);
  const ddRate = state.peakEquity > 0 ? ddAmount / state.peakEquity : 0;
  if (ddAmount > state.maxDrawdownAmount) state.maxDrawdownAmount = ddAmount;
  if (ddRate > state.maxDrawdownRate) state.maxDrawdownRate = ddRate;
}

function applyBuy(
  state: AccountState,
  bar: TestBar,
  price: number,
  budget: number,
  securityType: 'STOCK' | 'ETF',
  signalDate: string,
  reason: string,
): number {
  const maxAffordable = Math.floor((state.cash - 5) / price / 100) * 100;
  let qty = Math.floor(budget / price / 100) * 100;
  qty = Math.min(qty, maxAffordable);
  if (qty < 100) {
    state.warnings.push(`${bar.date} 买入资金不足或不足 100 股，已跳过`);
    return 0;
  }
  const amount = round2(price * qty);
  const fee = calcFee('BUY', amount, securityType);
  if (amount + fee > state.cash + 0.01) {
    state.warnings.push(`${bar.date} 买入资金不足，已跳过`);
    return 0;
  }
  const totalCost = state.avgCost * state.position + amount + fee;
  state.position += qty;
  state.avgCost = state.position > 0 ? totalCost / state.position : 0;
  state.cash = round2(state.cash - amount - fee);
  state.feeTotal = round2(state.feeTotal + fee);
  state.trades.push({ signalDate, fillDate: bar.date, side: 'BUY', price, qty, amount, fee, pnl: 0, reason });
  return qty;
}

function applySell(
  state: AccountState,
  bar: TestBar,
  price: number,
  securityType: 'STOCK' | 'ETF',
  signalDate: string,
  reason: string,
): number {
  const qty = Math.min(state.available, state.position);
  if (qty <= 0) return 0;
  const amount = round2(price * qty);
  const fee = calcFee('SELL', amount, securityType);
  const pnl = round2((price - state.avgCost) * qty - fee);
  state.position -= qty;
  state.available -= qty;
  state.cash = round2(state.cash + amount - fee);
  state.feeTotal = round2(state.feeTotal + fee);
  if (state.position <= 0) state.avgCost = 0;
  state.sells += 1;
  if (pnl > 0) state.wins += 1;
  if (pnl < state.maxLoss) state.maxLoss = pnl;
  state.trades.push({ signalDate, fillDate: bar.date, side: 'SELL', price, qty, amount, fee, pnl, reason });
  return qty;
}

function buildMetrics(
  state: AccountState,
  initialCash: number,
  finalEquity: number,
  performanceMs: number,
  lastClose: number,
): TestMetrics {
  const profit = round2(finalEquity - initialCash);
  return {
    initialCash,
    finalEquity,
    profit,
    profitRate: initialCash > 0 ? profit / initialCash : 0,
    maxDrawdownAmount: round2(state.maxDrawdownAmount),
    maxDrawdownRate: state.maxDrawdownRate,
    maxLoss: round2(state.maxLoss),
    tradeCount: state.trades.length,
    winRate: state.sells > 0 ? state.wins / state.sells : 0,
    feeTotal: round2(state.feeTotal),
    finalPosition: state.position,
    finalPositionValue: round2(state.position * lastClose),
    performanceMs,
  };
}

/** 指标规则：收盘出信号，次日开盘成交 */
function simulateIndicatorRule(
  signals: RuleSignal[],
  bars: TestBar[],
  initialCash: number,
  orderAmount: number,
  securityType: 'STOCK' | 'ETF',
  warnings: string[],
): {
  metrics: TestMetrics;
  equityCurve: Array<{ date: string; equity: number }>;
  positionCurve: Array<{ date: string; position: number }>;
  trades: TestTrade[];
} {
  const state = emptyAccount(initialCash, warnings);
  const byDate = new Map<string, RuleSignal>();
  for (const s of signals) byDate.set(s.date, s);
  let pending: RuleSignal | null = null;

  for (let i = 0; i < bars.length; i += 1) {
    const bar = bars[i];
    state.available = state.position;
    if (pending) {
      if (pending.action === 'BUY' && state.position === 0) {
        applyBuy(state, bar, bar.open, orderAmount, securityType, pending.date, pending.reason);
      } else if (pending.action === 'SELL' && state.available > 0) {
        applySell(state, bar, bar.open, securityType, pending.date, pending.reason);
      }
      pending = null;
    }
    markEquity(state, bar);
    const signal = byDate.get(bar.date);
    if (signal) pending = signal;
  }

  const last = bars[bars.length - 1];
  const finalEquity = round2(state.cash + state.position * last.close);
  if (state.trades.length === 0) state.warnings.push('区间内无有效信号，未产生成交');
  return {
    metrics: buildMetrics(state, initialCash, finalEquity, 0, last.close),
    equityCurve: state.equityCurve,
    positionCurve: state.positionCurve,
    trades: state.trades,
  };
}

/** 条件单规则：日内 high/low 触发，当日按触发价/开盘价更优者成交 */
function simulateConditionRule(
  ruleType: ConditionRuleType,
  params: Record<string, any>,
  bars: TestBar[],
  initialCash: number,
  orderAmount: number,
  securityType: 'STOCK' | 'ETF',
  warnings: string[],
): {
  metrics: TestMetrics;
  equityCurve: Array<{ date: string; equity: number }>;
  positionCurve: Array<{ date: string; position: number }>;
  trades: TestTrade[];
} {
  const state = emptyAccount(initialCash, warnings);
  let conditionState: ConditionState = createConditionState();
  const sameBarPolicy = String(params.sameBarPolicy || 'skip');
  const budget = Number(params.buyAmount) > 0 ? Number(params.buyAmount) : orderAmount;
  let sameBarWarned = false;

  for (const bar of bars) {
    state.available = state.position;
    const availableBefore = state.available;
    const decision = evaluateConditionOrderDay(ruleType, params, conditionState, bar, state.position, state.avgCost);
    conditionState = decision.state;

    const buyAllowed =
      decision.buyTrigger != null &&
      (ruleType === 'grid' || ruleType === 'dip_buy' ? !conditionState.executed : state.position === 0);
    const sellAllowed = decision.sellTrigger != null && availableBefore > 0;

    const runBuy = () => {
      if (!buyAllowed || decision.buyTrigger == null) return;
      const price = conditionFillPrice('BUY', decision.buyTrigger, bar);
      const qty = applyBuy(state, bar, price, budget, securityType, bar.date, decision.buyReason);
      if (qty > 0) {
        if (ruleType === 'grid') conditionState.anchorPrice = price;
        if (ruleType === 'dip_buy') conditionState.executed = true;
      }
    };
    const runSell = () => {
      if (!sellAllowed || decision.sellTrigger == null) return;
      const price = conditionFillPrice('SELL', decision.sellTrigger, bar);
      const qty = applySell(state, bar, price, securityType, bar.date, decision.sellReason);
      if (qty > 0) {
        if (ruleType === 'grid') conditionState.anchorPrice = price;
        else conditionState.executed = true;
      }
    };

    if (buyAllowed && sellAllowed) {
      if (sameBarPolicy === 'buy_first') {
        runBuy();
        state.available = availableBefore;
        runSell();
      } else if (sameBarPolicy === 'sell_first') {
        runSell();
        runBuy();
      } else {
        if (!sameBarWarned) {
          state.warnings.push(`${bar.date} 同日同时触发买卖，按 sameBarPolicy=skip 跳过`);
          sameBarWarned = true;
        }
      }
    } else if (buyAllowed) {
      runBuy();
    } else if (sellAllowed) {
      runSell();
    }

    markEquity(state, bar);
  }

  const last = bars[bars.length - 1];
  const finalEquity = round2(state.cash + state.position * last.close);
  if (state.trades.length === 0) state.warnings.push('区间内无有效触发，未产生成交');
  return {
    metrics: buildMetrics(state, initialCash, finalEquity, 0, last.close),
    equityCurve: state.equityCurve,
    positionCurve: state.positionCurve,
    trades: state.trades,
  };
}

async function loadBars(stockCode: string, start: string, end: string): Promise<{ bars: TestBar[]; warnings: string[] }> {
  const db = getDb();
  const warmStart = addDays(start, -WARMUP_DAYS);
  const rows = await db
    .select({
      date: stockDailyBars.tradeDate,
      open: stockDailyBars.open,
      high: stockDailyBars.high,
      low: stockDailyBars.low,
      close: stockDailyBars.close,
      volume: stockDailyBars.volume,
    })
    .from(stockDailyBars)
    .where(and(
      eq(stockDailyBars.stockCode, stockCode),
      eq(stockDailyBars.adjustType, 'qfq'),
      gte(stockDailyBars.tradeDate, warmStart),
      lte(stockDailyBars.tradeDate, end),
    ))
    .orderBy(asc(stockDailyBars.tradeDate));

  const map = new Map<string, TestBar>();
  for (const r of rows) {
    map.set(r.date, {
      date: r.date,
      open: Number(r.open),
      high: Number(r.high),
      low: Number(r.low),
      close: Number(r.close),
      volume: Number(r.volume),
    });
  }

  const warnings: string[] = [];
  const inPeriod = [...map.values()].filter((b) => b.date >= start && b.date <= end);
  if (map.size < 60 || inPeriod.length < 5) {
    try {
      const res = await dataFetch.kline.getDaily({ code: stockCode, limit: MAX_BARS });
      if (res.success && Array.isArray(res.data) && res.data.length) {
        for (const b of res.data) {
          if (!b.date || b.date < warmStart || b.date > end) continue;
          if (!map.has(b.date)) {
            map.set(b.date, {
              date: b.date,
              open: Number(b.open),
              high: Number(b.high),
              low: Number(b.low),
              close: Number(b.close),
              volume: Number(b.volume),
            });
          }
        }
        warnings.push('本地行情不足，已回退外部前复权日K');
      }
    } catch (e: any) {
      logger.warn(`战法测试外部行情兜底失败 ${stockCode}: ${e?.message || e}`);
    }
  }

  const bars = [...map.values()]
    .filter((b) => b.date >= warmStart && b.date <= end)
    .sort((a, b) => a.date.localeCompare(b.date));
  const periodBars = bars.filter((b) => b.date >= start && b.date <= end);
  if (periodBars.length < 5) {
    throw strategyTestError(2001, `E_TEST_NO_BARS: ${stockCode} 在 ${start}~${end} 无足够行情`);
  }
  warnings.push('前复权口径，收益为相对收益，不代表真实成交收益');
  return { bars, warnings };
}

async function getStrategy(userId: number, strategyId: number) {
  const db = getDb();
  const [row] = await db
    .select()
    .from(strategies)
    .where(and(eq(strategies.id, strategyId), eq(strategies.userId, userId), isNull(strategies.deletedAt)))
    .limit(1);
  if (!row) throw strategyTestError(1005, '战法不存在');
  return row;
}

function assertTemplate(data: TestTemplateDto): void {
  if (!/^\d{6}$/.test(String(data.stockCode || ''))) throw strategyTestError(1001, 'stockCode 必须是 6 位代码');
  if (!isDate(data.start) || !isDate(data.end) || data.start > data.end) throw strategyTestError(1001, 'start/end 必须是 YYYY-MM-DD 且 start ≤ end');
  if (!(Number(data.initialCash) > 0)) throw strategyTestError(1001, 'initialCash 必须大于 0');
  if (!(Number(data.orderAmount) > 0)) throw strategyTestError(1001, 'orderAmount 必须大于 0');
  if (data.ruleType && !isIndicatorRule(data.ruleType) && !isConditionRule(data.ruleType)) {
    throw strategyTestError(1001, `不支持的 ruleType: ${data.ruleType}`);
  }
}

function resolveRuleType(strategyKey: string, requested?: string | null): TestRuleType {
  if (requested) {
    if (!isIndicatorRule(requested) && !isConditionRule(requested)) {
      throw strategyTestError(1001, `不支持的 ruleType: ${requested}`);
    }
    return requested;
  }
  if (isBuiltinKey(strategyKey)) return 'direction_follow';
  throw strategyTestError(1001, `E_TEST_RULE_REQUIRED: 自建战法必须指定测试规则`);
}

function formatTemplate(row: any) {
  return {
    id: row.id,
    uuid: row.uuid,
    strategyId: row.strategyId,
    name: row.name,
    stockCode: row.stockCode,
    stockName: row.stockName,
    start: row.startDate,
    end: row.endDate,
    initialCash: Number(row.initialCash),
    orderAmount: Number(row.orderAmount),
    ruleType: row.ruleType || null,
    ruleParams: parseJson(row.ruleParams) || {},
    isDefault: !!row.isDefault,
    lastResult: parseJson(row.lastResultJson),
    lastRunAt: row.lastRunAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export class StrategyTestService {
  async listTemplates(userId: number, strategyId: number) {
    await getStrategy(userId, strategyId);
    const db = getDb();
    const rows = await db
      .select()
      .from(strategyTestTemplates)
      .where(and(
        eq(strategyTestTemplates.userId, userId),
        eq(strategyTestTemplates.strategyId, strategyId),
        isNull(strategyTestTemplates.deletedAt),
      ))
      .orderBy(desc(strategyTestTemplates.isDefault), desc(strategyTestTemplates.updatedAt));
    return rows.map(formatTemplate);
  }

  async createTemplate(userId: number, strategyId: number, data: TestTemplateDto) {
    await getStrategy(userId, strategyId);
    assertTemplate(data);
    const db = getDb();
    const existing = await db
      .select({ id: strategyTestTemplates.id })
      .from(strategyTestTemplates)
      .where(and(
        eq(strategyTestTemplates.userId, userId),
        eq(strategyTestTemplates.strategyId, strategyId),
        isNull(strategyTestTemplates.deletedAt),
      ));
    const shouldDefault = data.isDefault === true || existing.length === 0;
    if (shouldDefault) await this.clearDefault(userId, strategyId);
    const result = await db.insert(strategyTestTemplates).values({
      uuid: generateUuid(),
      userId,
      strategyId,
      name: String(data.name || data.stockCode),
      stockCode: data.stockCode,
      stockName: data.stockName || '',
      startDate: data.start,
      endDate: data.end,
      initialCash: String(data.initialCash),
      orderAmount: String(data.orderAmount),
      ruleType: data.ruleType || null,
      ruleParams: data.ruleParams || null,
      isDefault: shouldDefault,
    }).$returningId();
    const id = result[0]?.id;
    const [row] = await db.select().from(strategyTestTemplates).where(eq(strategyTestTemplates.id, id)).limit(1);
    return formatTemplate(row);
  }

  async updateTemplate(userId: number, strategyId: number, templateId: number, data: Partial<TestTemplateDto>) {
    await getStrategy(userId, strategyId);
    const db = getDb();
    const [existing] = await db.select().from(strategyTestTemplates).where(and(
      eq(strategyTestTemplates.id, templateId),
      eq(strategyTestTemplates.userId, userId),
      eq(strategyTestTemplates.strategyId, strategyId),
      isNull(strategyTestTemplates.deletedAt),
    )).limit(1);
    if (!existing) throw strategyTestError(1005, '测试模版不存在');

    const merged: TestTemplateDto = {
      stockCode: data.stockCode ?? existing.stockCode,
      stockName: data.stockName ?? existing.stockName,
      start: data.start ?? existing.startDate,
      end: data.end ?? existing.endDate,
      initialCash: data.initialCash ?? Number(existing.initialCash),
      orderAmount: data.orderAmount ?? Number(existing.orderAmount),
      ruleType: data.ruleType !== undefined ? data.ruleType : existing.ruleType,
      ruleParams: data.ruleParams !== undefined ? data.ruleParams : parseJson(existing.ruleParams),
    };
    assertTemplate(merged);
    if (data.isDefault) await this.clearDefault(userId, strategyId);
    await db.update(strategyTestTemplates).set({
      name: data.name ?? existing.name,
      stockCode: merged.stockCode,
      stockName: merged.stockName || '',
      startDate: merged.start,
      endDate: merged.end,
      initialCash: String(merged.initialCash),
      orderAmount: String(merged.orderAmount),
      ruleType: merged.ruleType || null,
      ruleParams: merged.ruleParams || null,
      isDefault: data.isDefault !== undefined ? data.isDefault : existing.isDefault,
      updatedAt: new Date(),
    }).where(eq(strategyTestTemplates.id, templateId));
    const [row] = await db.select().from(strategyTestTemplates).where(eq(strategyTestTemplates.id, templateId)).limit(1);
    return formatTemplate(row);
  }

  async removeTemplate(userId: number, strategyId: number, templateId: number) {
    await getStrategy(userId, strategyId);
    const db = getDb();
    const [existing] = await db.select().from(strategyTestTemplates).where(and(
      eq(strategyTestTemplates.id, templateId),
      eq(strategyTestTemplates.userId, userId),
      eq(strategyTestTemplates.strategyId, strategyId),
      isNull(strategyTestTemplates.deletedAt),
    )).limit(1);
    if (!existing) throw strategyTestError(1005, '测试模版不存在');
    await db.update(strategyTestTemplates).set({ deletedAt: new Date(), isDefault: false }).where(eq(strategyTestTemplates.id, templateId));
    return { id: templateId, deletedAt: new Date().toISOString() };
  }

  private async clearDefault(userId: number, strategyId: number) {
    const db = getDb();
    await db.update(strategyTestTemplates).set({ isDefault: false }).where(and(
      eq(strategyTestTemplates.userId, userId),
      eq(strategyTestTemplates.strategyId, strategyId),
      eq(strategyTestTemplates.isDefault, true),
      isNull(strategyTestTemplates.deletedAt),
    ));
  }

  async runTest(userId: number, strategyId: number, body: any): Promise<TestResult> {
    const strategy = await getStrategy(userId, strategyId);
    const db = getDb();
    let template: any = null;
    if (body.templateId != null) {
      const [row] = await db.select().from(strategyTestTemplates).where(and(
        eq(strategyTestTemplates.id, Number(body.templateId)),
        eq(strategyTestTemplates.userId, userId),
        eq(strategyTestTemplates.strategyId, strategyId),
        isNull(strategyTestTemplates.deletedAt),
      )).limit(1);
      if (!row) throw strategyTestError(1005, '测试模版不存在');
      template = formatTemplate(row);
    }
    const data: TestTemplateDto = {
      stockCode: body.template?.stockCode ?? template?.stockCode,
      stockName: body.template?.stockName ?? template?.stockName,
      start: body.template?.start ?? template?.start,
      end: body.template?.end ?? template?.end,
      initialCash: body.template?.initialCash ?? template?.initialCash,
      orderAmount: body.template?.orderAmount ?? template?.orderAmount,
      ruleType: body.ruleType ?? template?.ruleType ?? null,
      ruleParams: body.ruleParams ?? template?.ruleParams ?? {},
    };
    assertTemplate(data);
    const ruleType = resolveRuleType(strategy.strategyKey, data.ruleType);
    const result = await this.executeOne(strategy, data, ruleType);

    if (body.saveTemplate === true && !template) {
      const saved = await this.createTemplate(userId, strategyId, {
        name: body.template?.name || `${strategy.strategyName}-${data.stockCode}`,
        ...data,
      });
      result.templateId = saved.id;
    } else if (template) {
      result.templateId = template.id;
      await db.update(strategyTestTemplates).set({
        lastResultJson: result,
        lastRunAt: new Date(),
      }).where(eq(strategyTestTemplates.id, template.id));
    }
    return result;
  }

  async runCompare(userId: number, body: any) {
    const rawIds: any[] = Array.isArray(body.strategyIds) ? body.strategyIds : [];
    const strategyIds: number[] = [
      ...new Set<number>(rawIds.map((x) => Number(x)).filter((n) => Number.isFinite(n))),
    ];
    if (strategyIds.length === 0) throw strategyTestError(1001, 'strategyIds 不能为空');
    if (strategyIds.length > MAX_STRATEGIES) throw strategyTestError(1001, `单次最多对比 ${MAX_STRATEGIES} 个战法`);
    const data: TestTemplateDto = {
      stockCode: body.template?.stockCode,
      stockName: body.template?.stockName,
      start: body.template?.start,
      end: body.template?.end,
      initialCash: body.template?.initialCash,
      orderAmount: body.template?.orderAmount,
    };
    assertTemplate(data);

    const db = getDb();
    const rows = await db.select().from(strategies).where(and(
      eq(strategies.userId, userId),
      inArray(strategies.id, strategyIds),
      isNull(strategies.deletedAt),
    ));
    if (rows.length !== strategyIds.length) throw strategyTestError(1005, '存在不属于当前用户的战法');

    const { bars, warnings } = await loadBars(data.stockCode, data.start, data.end);
    const cache = buildIndicatorCache(bars);
    const startedAt = Date.now();
    const results: TestResult[] = [];
    const byId = new Map(rows.map((r) => [r.id, r]));

    for (const strategyId of strategyIds) {
      const strategy = byId.get(strategyId);
      if (!strategy) continue;
      const ruleConfig = body.rules?.[String(strategyId)] || body.rules?.[strategyId] || {};
      const ruleType = resolveRuleType(strategy.strategyKey, ruleConfig.ruleType ?? null);
      const ruleParams = ruleConfig.ruleParams || {};
      const result = await this.executeOne(strategy, data, ruleType, ruleParams, bars, cache, warnings);
      results.push(result);
    }

    return { template: data, performanceMs: Date.now() - startedAt, results, warnings };
  }

  /**
   * SSE 逐策略执行：加载一次行情/指标，按 strategyIds 顺序跑，每个策略发事件。
   * 计算全部由代码完成，Agent/调用方只消费事件，不参与算术。
   */
  async runCompareStream(
    userId: number,
    body: any,
    emit: (event: string, data: any) => void,
    shouldStop: () => boolean = () => false,
  ) {
    const rawIds: any[] = Array.isArray(body.strategyIds) ? body.strategyIds : [];
    const strategyIds: number[] = [
      ...new Set<number>(rawIds.map((x) => Number(x)).filter((n) => Number.isFinite(n))),
    ];
    if (strategyIds.length === 0) throw strategyTestError(1001, 'strategyIds 不能为空');
    if (strategyIds.length > MAX_STRATEGIES) throw strategyTestError(1001, `单次最多对比 ${MAX_STRATEGIES} 个战法`);

    const totalCapital = Number(body.template?.initialCash);
    const data: TestTemplateDto = {
      stockCode: body.template?.stockCode,
      stockName: body.template?.stockName,
      start: body.template?.start,
      end: body.template?.end,
      initialCash: totalCapital,
      // 批量模式只给总资金：每个策略独立使用全部总资金，满仓买入、卖出清仓
      orderAmount: totalCapital,
    };
    assertTemplate(data);

    const db = getDb();
    const rows = await db.select().from(strategies).where(and(
      eq(strategies.userId, userId),
      inArray(strategies.id, strategyIds),
      isNull(strategies.deletedAt),
    ));
    if (rows.length !== strategyIds.length) throw strategyTestError(1005, '存在不属于当前用户的战法');

    const { bars, warnings } = await loadBars(data.stockCode, data.start, data.end);
    const cache = buildIndicatorCache(bars);
    const periodBars = bars.filter((b) => b.date >= data.start && b.date <= data.end);
    const priceCurve = periodBars.map((b) => ({ date: b.date, close: b.close }));
    const startedAt = Date.now();
    const byId = new Map(rows.map((r) => [r.id, r]));

    emit('meta', {
      total: strategyIds.length,
      template: data,
      priceCurve,
      warnings: [...new Set(warnings)],
    });

    const results: TestResult[] = [];
    const failed: Array<{ strategyId: number; strategyName: string; message: string }> = [];

    for (let index = 0; index < strategyIds.length; index += 1) {
      if (shouldStop()) break;
      const strategyId = strategyIds[index];
      const strategy = byId.get(strategyId);
      if (!strategy) continue;

      emit('strategy_start', {
        index: index + 1,
        total: strategyIds.length,
        strategyId: strategy.id,
        strategyName: strategy.strategyName,
      });

      // 批量模式没有逐策略规则入口：自建战法跳过，不阻塞其他策略
      if (!isBuiltinKey(strategy.strategyKey)) {
        const item = {
          strategyId: strategy.id,
          strategyName: strategy.strategyName,
          message: '自建战法需在单测中配置规则，批量模式已跳过',
        };
        failed.push(item);
        emit('strategy_error', item);
        continue;
      }

      try {
        const result = await this.executeOne(strategy, data, 'direction_follow', {}, bars, cache, warnings);
        results.push(result);
        emit('strategy_done', { result });
      } catch (error: any) {
        const item = {
          strategyId: strategy.id,
          strategyName: strategy.strategyName,
          message: error?.message || '策略执行失败',
        };
        failed.push(item);
        emit('strategy_error', item);
      }
    }

    if (!shouldStop()) {
      emit('done', {
        performanceMs: Date.now() - startedAt,
        results,
        failed,
        warnings: [...new Set(warnings)],
      });
    }
  }

  private async executeOne(
    strategy: any,
    data: TestTemplateDto,
    ruleType: TestRuleType,
    ruleParams: Record<string, any> = {},
    prefetchedBars?: TestBar[],
    prefetchedCache?: IndicatorCache,
    prefetchedWarnings?: string[],
  ): Promise<TestResult> {
    const startedAt = Date.now();
    const loaded = prefetchedBars
      ? { bars: prefetchedBars, warnings: [...(prefetchedWarnings || [])] }
      : await loadBars(data.stockCode, data.start, data.end);
    const bars = loaded.bars.filter((b) => b.date >= data.start && b.date <= data.end);
    const warnings = [...loaded.warnings];
    const initialCash = Number(data.initialCash);
    const orderAmount = Number(data.orderAmount);
    const securityType = securityTypeOf(data.stockCode);

    let sim;
    if (isConditionRule(ruleType)) {
      sim = simulateConditionRule(ruleType as ConditionRuleType, ruleParams, bars, initialCash, orderAmount, securityType, warnings);
    } else {
      const cache = prefetchedCache || buildIndicatorCache(loaded.bars);
      const allSignals = evaluateIndicatorRule(ruleType as IndicatorRuleType, strategy.strategyKey, ruleParams, loaded.bars, cache);
      const allowed = new Set(bars.map((b) => b.date));
      const signals = allSignals.filter((s) => allowed.has(s.date));
      sim = simulateIndicatorRule(signals, bars, initialCash, orderAmount, securityType, warnings);
    }

    const performanceMs = Date.now() - startedAt;
    return {
      strategyId: strategy.id,
      strategyKey: strategy.strategyKey,
      strategyName: strategy.strategyName,
      ruleType,
      ruleLabel: RULE_LABELS[ruleType],
      ruleParams,
      stockCode: data.stockCode,
      stockName: data.stockName || '',
      start: data.start,
      end: data.end,
      metrics: { ...sim.metrics, performanceMs },
      equityCurve: sim.equityCurve,
      priceCurve: bars.map((b) => ({ date: b.date, close: b.close })),
      positionCurve: sim.positionCurve,
      trades: sim.trades,
      warnings: [...new Set(warnings)],
    };
  }
}

export const strategyTestService = new StrategyTestService();
