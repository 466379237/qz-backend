/**
 * 分钟K线 Provider — 股感训练分时回放的数据来源编排
 *
 * 取数顺序（任一命中即返回）：
 *   1) 进程内 LRU（同一 code+date 30 分钟内只打一次外部源）
 *   2) 本地表 stock_minute_bars（历史回放会被多会话/多用户反复读）
 *   3) 新浪 5 分钟K（窗口约 42 个交易日，只能取最近 N 根，需按日期过滤）
 *   4) 东财 5 分钟K（支持 beg/end 精确取日，窗口约 31 个交易日）
 *   5) 日K插值 synthetic（仅当允许；确定性算法，同一 code+date 结果恒定）
 *
 * 为什么把 synthetic 放在这一层：训练区间可回溯到 500 个交易日，免费源拿不到那么早的分时，
 * 用日K的 O/H/L/C 生成"示意曲线"可以保证任意历史日都有图可播，且与日线撮合天然自洽。
 * UI 必须根据 synthetic 字段标注"示意"，不得伪装成真实行情。
 */

import { and, asc, eq } from 'drizzle-orm';
import { getDb } from '../../../config/database.js';
import { stockMinuteBars } from '../../../db/schema.js';
import { logger } from '../../../utils/logger.js';
import { minuteSinaAdapter } from '../adapters/klineSina.adapter.js';
import { minuteEastmoneyAdapter } from '../adapters/minuteEastmoney.adapter.js';
import type { MinuteBar, MinuteGranularity, MinuteSeries } from '../types.js';

/** 每个交易日的 5 分钟档数（上午 24 + 下午 24） */
export const MINUTE_BARS_PER_DAY = 48;

/** 新浪分钟K单次最大根数（实测 1970 可用 / 2000 空） */
const SINA_MAX_DATALEN = 1970;

/** LRU 容量与 TTL */
const LRU_MAX = 400;
const LRU_TTL_MS = 30 * 60 * 1000;

/** 命中判定：至少 24 根才认为该日数据可用（半日/残缺不覆盖全天） */
const MIN_VALID_POINTS = 24;

export interface MinuteDayQuery {
  code: string;
  /** YYYY-MM-DD */
  date: string;
  granularity?: MinuteGranularity;
  /** 当日日K（synthetic 与开盘基准使用；不传则 synthetic 不可用） */
  dailyBar?: { open: number; high: number; low: number; close: number; volume: number };
  /** 是否允许 synthetic 兜底（来自 sys_configs 开关） */
  allowSynthetic?: boolean;
  /** 是否读写本地缓存表（脚本验证可关） */
  persist?: boolean;
}

interface CacheEntry {
  expiresAt: number;
  series: MinuteSeries;
}

const lru = new Map<string, CacheEntry>();

/** 数据库不可用（未迁移/无权限）只降级一次，避免每请求刷日志 */
let dbWarned = false;

function cacheKey(code: string, date: string, granularity: string): string {
  return `${code}:${date}:${granularity}`;
}

function lruGet(key: string): MinuteSeries | null {
  const hit = lru.get(key);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) {
    lru.delete(key);
    return null;
  }
  // 刷新最近使用顺序
  lru.delete(key);
  lru.set(key, hit);
  return hit.series;
}

function lruSet(key: string, series: MinuteSeries): void {
  if (lru.size >= LRU_MAX) {
    const oldest = lru.keys().next().value;
    if (oldest) lru.delete(oldest);
  }
  lru.set(key, { expiresAt: Date.now() + LRU_TTL_MS, series });
}

/** 测试/脚本用：清空进程内缓存 */
export function clearMinuteLru(): void {
  lru.clear();
}

/** 时间标签：从 start 起每 5 分钟一个，共 count 个（返回区间结束时刻） */
function buildTimes(start: string, count: number): string[] {
  const [h, m] = start.split(':').map(Number);
  let total = h * 60 + m;
  const list: string[] = [];
  for (let i = 0; i < count; i += 1) {
    total += 5;
    const hh = String(Math.floor(total / 60) % 24).padStart(2, '0');
    const mm = String(total % 60).padStart(2, '0');
    list.push(`${hh}:${mm}`);
  }
  return list;
}

/** 交易时段时刻表（上午 09:35–11:30，下午 13:05–15:00） */
const TRADING_TIMES: string[] = [...buildTimes('09:30', 24), ...buildTimes('13:00', 24)];

/** 归一：丢弃非法点、按时间排序、去重、限制 48 根 */
function normalizePoints(points: MinuteBar[]): MinuteBar[] {
  const valid = (points || []).filter(
    (p) => p && /^\d{2}:\d{2}$/.test(p.time) && Number.isFinite(p.close) && p.close > 0,
  );
  const sorted = valid.sort((a, b) => a.time.localeCompare(b.time));
  const deduped: MinuteBar[] = [];
  for (const point of sorted) {
    if (deduped.length && deduped[deduped.length - 1].time === point.time) continue;
    deduped.push(point);
  }
  return deduped.slice(0, MINUTE_BARS_PER_DAY);
}

/** FNV-1a：给 synthetic 提供确定性种子 */
function hashSeed(text: string): number {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/** 由种子构造可复现的伪随机序列（LCG） */
function createRand(seed: number): () => number {
  let state = seed || 1;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

/**
 * 用当日日K生成 48 档示意曲线（确定性）
 *
 * 约束：首档开盘=日K open、末档收盘=日K close，且曲线最高/最低恰好触及日K high/low。
 * 为什么锚点顺序随机：不同股票/日期的高低点先后不同，固定顺序会让所有示意图形状雷同。
 */
function buildSynthetic(
  code: string,
  date: string,
  daily: { open: number; high: number; low: number; close: number; volume: number },
): MinuteBar[] {
  const rand = createRand(hashSeed(`${code}|${date}`));
  const open = Number(daily.open);
  const close = Number(daily.close);
  const high = Math.max(Number(daily.high), open, close);
  const low = Math.min(Number(daily.low), open, close);
  const range = Math.max(high - low, Math.max(close, open) * 0.001);

  const highIdx = 5 + Math.floor(rand() * 14); // 5..18
  const lowIdx = 24 + Math.floor(rand() * 17); // 24..40
  const anchors: Array<{ index: number; price: number }> = [
    { index: 0, price: open },
    { index: highIdx, price: high },
    { index: lowIdx, price: low },
    { index: MINUTE_BARS_PER_DAY - 1, price: close },
  ].sort((a, b) => a.index - b.index);

  /** 分段线性 + 余弦缓动，避免折线过尖 */
  const priceAt = (index: number): number => {
    for (let i = 0; i < anchors.length - 1; i += 1) {
      const left = anchors[i];
      const right = anchors[i + 1];
      if (index <= right.index) {
        const span = Math.max(1, right.index - left.index);
        const ratio = (index - left.index) / span;
        const eased = (1 - Math.cos(Math.PI * ratio)) / 2;
        return left.price + (right.price - left.price) * eased;
      }
    }
    return close;
  };

  const jitterAmp = range * 0.04;
  const perBarVolume = Math.max(0, Number(daily.volume) || 0) / MINUTE_BARS_PER_DAY;
  const bars: MinuteBar[] = [];
  let prevClose = open;
  for (let i = 0; i < MINUTE_BARS_PER_DAY; i += 1) {
    const mid = priceAt(i);
    const price = Math.min(high, Math.max(low, mid + (rand() - 0.5) * jitterAmp));
    const barOpen = i === 0 ? open : prevClose;
    const barClose = i === MINUTE_BARS_PER_DAY - 1 ? close : price;
    const barHigh = Math.min(high, Math.max(barOpen, barClose) + rand() * jitterAmp);
    const barLow = Math.max(low, Math.min(barOpen, barClose) - rand() * jitterAmp);
    const volume = Math.max(0, Math.round(perBarVolume * (0.6 + rand() * 0.8)));
    bars.push({
      time: TRADING_TIMES[i],
      open: Number(barOpen.toFixed(3)),
      high: Number(barHigh.toFixed(3)),
      low: Number(barLow.toFixed(3)),
      close: Number(barClose.toFixed(3)),
      volume,
      // 成交量单位「手」→ 股 = ×100；金额≈均价×股数
      amount: Number((((barOpen + barClose) / 2) * volume * 100).toFixed(2)),
    });
    prevClose = barClose;
  }
  return bars;
}

/** 估算新浪需要拉多少根才能覆盖目标日（日历日 → 交易日按 5/7 折算，加缓冲） */
function estimateSinaDatalen(date: string, now = new Date()): number {
  const target = Date.parse(`${String(date).slice(0, 10)}T00:00:00+08:00`);
  if (!Number.isFinite(target)) return SINA_MAX_DATALEN;
  const gapDays = Math.max(0, Math.ceil((Date.now() - target) / 86400000));
  const estimate = Math.ceil((gapDays * 5) / 7) * MINUTE_BARS_PER_DAY + 96;
  return Math.min(SINA_MAX_DATALEN, Math.max(MINUTE_BARS_PER_DAY, estimate));
}

/** 读本地缓存表（表不存在时静默降级） */
async function readFromDb(code: string, date: string, granularity: MinuteGranularity): Promise<MinuteSeries | null> {
  try {
    const db = getDb();
    const rows = await db
      .select()
      .from(stockMinuteBars)
      .where(and(
        eq(stockMinuteBars.stockCode, code),
        eq(stockMinuteBars.granularity, granularity),
        eq(stockMinuteBars.tradeDate, date),
      ))
      .orderBy(asc(stockMinuteBars.minuteTime));
    if (!rows.length) return null;
    const points: MinuteBar[] = rows.map((row) => ({
      time: String(row.minuteTime).slice(0, 5),
      open: Number(row.open),
      high: Number(row.high),
      low: Number(row.low),
      close: Number(row.close),
      volume: Number(row.volume) || 0,
      amount: Number(row.amount) || 0,
    }));
    const normalized = normalizePoints(points);
    if (normalized.length < MIN_VALID_POINTS) return null;
    return {
      code,
      date,
      granularity,
      open: normalized[0].open,
      source: String(rows[0].source || 'db-cache'),
      synthetic: Number(rows[0].synthetic) === 1,
      points: normalized,
    };
  } catch (error: any) {
    if (!dbWarned) {
      dbWarned = true;
      logger.warn(`读取 stock_minute_bars 失败（按未命中处理）: ${error?.message || error}`);
    }
    return null;
  }
}

/** 写本地缓存表（best-effort，失败不阻断取数） */
async function writeToDb(series: MinuteSeries): Promise<void> {
  try {
    const db = getDb();
    // 先删后插：真实数据需要覆盖先前的 synthetic，唯一键冲突不值得用 upsert 逐列拼 SQL
    await db
      .delete(stockMinuteBars)
      .where(and(
        eq(stockMinuteBars.stockCode, series.code),
        eq(stockMinuteBars.granularity, series.granularity),
        eq(stockMinuteBars.tradeDate, series.date),
      ));
    const rows = series.points.map((point) => ({
      stockCode: series.code,
      granularity: series.granularity,
      tradeDate: series.date,
      minuteTime: point.time,
      open: String(point.open),
      high: String(point.high),
      low: String(point.low),
      close: String(point.close),
      volume: Math.round(point.volume),
      amount: String(point.amount),
      source: series.source,
      synthetic: series.synthetic ? 1 : 0,
    }));
    for (let i = 0; i < rows.length; i += 100) {
      await db.insert(stockMinuteBars).values(rows.slice(i, i + 100) as any);
    }
  } catch (error: any) {
    if (!dbWarned) {
      dbWarned = true;
      logger.warn(`写入 stock_minute_bars 失败（best-effort 跳过）: ${error?.message || error}`);
    }
  }
}

export const minuteKlineProvider = {
  /**
   * 取单日分钟序列
   * 注意：调用方必须先校验 date ≤ 训练游标日（本层不感知训练会话，无法做防泄露校验）。
   */
  async getDay(query: MinuteDayQuery): Promise<MinuteSeries | null> {
    const code = String(query.code ?? '').trim();
    const date = String(query.date ?? '').slice(0, 10);
    const granularity: MinuteGranularity = query.granularity === '1m' ? '1m' : '5m';
    if (!/^\d{6}$/.test(code) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;

    const key = cacheKey(code, date, granularity);
    const cached = lruGet(key);
    // 关闭示意兜底时，不能把缓存的 synthetic 当成真实数据返回（开关必须立即生效）
    const allowSynthetic = query.allowSynthetic !== false;
    if (cached && !(cached.synthetic && !allowSynthetic)) return cached;

    const persist = query.persist !== false;
    if (persist) {
      const dbHit = await readFromDb(code, date, granularity);
      if (dbHit && !(dbHit.synthetic && !allowSynthetic)) {
        lruSet(key, dbHit);
        return dbHit;
      }
    }

    // 新浪：窗口更长，但只能按「最近 N 根」取，需要估算 datalen 后按日期过滤
    const sina = await minuteSinaAdapter.fetchDay(code, date, estimateSinaDatalen(date));
    let points = normalizePoints(sina.ok && sina.data ? sina.data : []);
    let source = 'sina-5m';
    if (points.length < MIN_VALID_POINTS) {
      // 东财：按 beg/end 精确取日，窗口较短但可补新浪的边界
      const east = await minuteEastmoneyAdapter.fetchDay(code, date);
      const eastPoints = normalizePoints(east.ok && east.data ? east.data : []);
      if (eastPoints.length >= points.length) {
        points = eastPoints;
        source = 'eastmoney-5m';
      }
    }

    if (points.length >= MIN_VALID_POINTS) {
      const series: MinuteSeries = {
        code,
        date,
        granularity,
        open: points[0].open,
        source,
        synthetic: false,
        points,
      };
      lruSet(key, series);
      if (persist) await writeToDb(series);
      return series;
    }

    // 两源都拿不到（通常是超窗）→ 日K示意
    if (allowSynthetic && query.dailyBar) {
      const syntheticPoints = buildSynthetic(code, date, query.dailyBar);
      const series: MinuteSeries = {
        code,
        date,
        granularity,
        open: Number(query.dailyBar.open),
        source: 'synthetic',
        synthetic: true,
        points: syntheticPoints,
      };
      lruSet(key, series);
      if (persist) await writeToDb(series);
      return series;
    }

    return null;
  },
};

/** 供脚本/单测使用 */
export const minuteKlineInternals = { buildSynthetic, estimateSinaDatalen, normalizePoints, TRADING_TIMES };
