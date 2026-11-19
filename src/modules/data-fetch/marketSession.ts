import { getBeijingParts } from '../../utils/beijingTime.js';
import { isTradingDay } from '../../utils/tradingDays.js';
import type { MarketFreshness, MarketPhase } from './types.js';

/**
 * A 股市场阶段 / 数据新鲜度判断（纯函数）
 *
 * 为什么单独抽一份：
 *   「是否还值得评估股市」= 是否交易日盘中 + 数据是否新鲜，取数层、定时执行器、脚本都要用；
 *   写在各自业务里会出现「收盘后仍在补跑」「盘中拿隔夜快照评估」的口径分叉。
 *
 * 时区：统一按北京时间（getBeijingParts，UTC+8），不依赖服务器/容器时区。
 * 阶段口径（与统一调度器注释一致）：
 *   - 交易日 09:30 前 = 未开盘；09:30–11:30 = 上午；11:30–13:00 = 午休；13:00–15:00 = 下午
 *   - 15:00 整点起 = 已收盘（收盘后不再做盘中评估）
 *   - 周末/法定节假日 = 非交易日
 */

/** 允许盘中评估的起点（09:30） */
const OPEN_MINUTES = 9 * 60 + 30;
/** 上午收盘（11:30） */
const MORNING_END_MINUTES = 11 * 60 + 30;
/** 下午开盘（13:00） */
const AFTERNOON_START_MINUTES = 13 * 60;
/** 收盘（15:00，整点即算收盘后） */
const CLOSE_MINUTES = 15 * 60;
/** 盘中实时行情允许的最大时间差（分钟），超过视为「过时」 */
const QUOTE_STALE_MINUTES = 15;

/** 解析 HH:mm(:ss) 为分钟数；非法返回 null */
function parseHmToMinutes(value: string): number | null {
  const match = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(String(value ?? '').trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return hour * 60 + minute;
}

/** 当前所处的市场阶段 */
export function resolveMarketPhase(now: Date = new Date()): MarketPhase {
  const { dateKey, minutes } = getBeijingParts(now.getTime());
  if (!isTradingDay(dateKey)) return 'NON_TRADING_DAY';
  if (minutes < OPEN_MINUTES) return 'PRE_OPEN';
  if (minutes < MORNING_END_MINUTES) return 'MORNING';
  if (minutes < AFTERNOON_START_MINUTES) return 'LUNCH';
  if (minutes < CLOSE_MINUTES) return 'AFTERNOON';
  return 'CLOSED';
}

/** 取数层基础判断（无逐只行情时间戳时使用） */
export function buildMarketFreshness(now: Date = new Date()): MarketFreshness {
  const phase = resolveMarketPhase(now);
  return {
    phase,
    evaluationAllowed: phase === 'MORNING' || phase === 'LUNCH' || phase === 'AFTERNOON',
    fresh: null,
  };
}

/**
 * 是否允许做「盘中评估」：交易日 09:30–15:00（含午休）
 * 收盘后（>=15:00）、未开盘、非交易日均返回 false。
 */
export function isEvaluationWindow(now: Date = new Date()): boolean {
  return buildMarketFreshness(now).evaluationAllowed;
}

/**
 * 单只实时行情是否新鲜
 * - 收盘后 / 非交易日 / 未开盘：判过时（不再适合做盘中评估）
 * - 行情日期不是北京今日：判过时
 * - 盘中行情时间距现在超过 15 分钟：判过时
 * - 行情时间缺失：只按日期判定（部分源不返回时间，避免误判）
 */
export function assessQuoteFreshness(
  quote: { dataDate: string; dataTime: string },
  now: Date = new Date(),
): { fresh: boolean; reason?: string } {
  const phase = resolveMarketPhase(now);
  if (phase === 'CLOSED') return { fresh: false, reason: '已收盘' };
  if (phase === 'NON_TRADING_DAY') return { fresh: false, reason: '非交易日' };
  if (phase === 'PRE_OPEN') return { fresh: false, reason: '未开盘' };

  const { dateKey, minutes } = getBeijingParts(now.getTime());
  if (String(quote.dataDate ?? '') !== dateKey) {
    return { fresh: false, reason: `行情日期非当日（${quote.dataDate || '未知'}）` };
  }

  const quoteMinutes = parseHmToMinutes(quote.dataTime);
  if (quoteMinutes == null) return { fresh: true };
  // 行情时间晚于当前时钟（少数源给的是收盘/预估时间）不判过时，交给日期口径兜底
  if (minutes - quoteMinutes > QUOTE_STALE_MINUTES) {
    return { fresh: false, reason: `行情时间过旧（${quote.dataTime}）` };
  }
  return { fresh: true };
}

/**
 * AI 盯盘前置数据是否新鲜
 * 盯盘结果的结论完全依赖「大盘广度 + 板块热点」，两者任一非当日/非实时，
 * 都视为过时（宁可本次不评估，也不用过期数据给出误导性结论）。
 */
export function assessAiWatchDataFreshness(params: {
  now?: Date;
  breadth: { dataDate?: string; breadth: { up: number | null; down: number | null } } | null;
  hotspot: { dataSource: 'live' | 'stale_snapshot'; dataFetchedAt: string } | null;
}): { fresh: boolean; reason?: string } {
  const now = params.now ?? new Date();
  const { dateKey } = getBeijingParts(now.getTime());

  const breadth = params.breadth;
  if (!breadth) return { fresh: false, reason: '无大盘广度快照' };
  if (String(breadth.dataDate ?? '') !== dateKey) {
    return { fresh: false, reason: `大盘广度非当日数据（${breadth.dataDate || '未知'}）` };
  }
  if (breadth.breadth.up == null && breadth.breadth.down == null) {
    return { fresh: false, reason: '大盘广度缺少涨跌家数' };
  }

  const hotspot = params.hotspot;
  if (!hotspot) return { fresh: false, reason: '热点快照缺失' };
  if (hotspot.dataSource !== 'live') return { fresh: false, reason: '热点快照非实时' };
  if (String(hotspot.dataFetchedAt ?? '').slice(0, 10) !== dateKey) {
    return { fresh: false, reason: `热点快照非当日（${hotspot.dataFetchedAt || '未知'}）` };
  }
  return { fresh: true };
}
