import {
  assessAiWatchDataFreshness,
  assessQuoteFreshness,
  isEvaluationWindow,
  resolveMarketPhase,
} from '../src/modules/data-fetch/marketSession.js';

/**
 * 市场时段 / 数据新鲜度判定冒烟（纯函数，不连库、不联网）
 *
 * 目的：锁定「收盘后不再评估股市」的口径——
 *   - 交易日 09:30–15:00 允许评估；15:00 整点起为收盘，不再评估；
 *   - 非交易日（周末/法定节假日）不评估；
 *   - 大盘广度/热点快照非当日、非实时（stale_snapshot）判过时。
 */

let passed = 0;
let failed = 0;

function check(condition: boolean, label: string, extra?: unknown) {
  if (condition) {
    passed += 1;
    console.log(`  PASS  ${label}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${label}${extra === undefined ? '' : ` | ${JSON.stringify(extra)}`}`);
  }
}

function section(title: string) {
  console.log(`\n===== ${title} =====`);
}

/** 北京时间字符串转 Date（固定 +08:00，避免脚本机器时区影响断言） */
function at(iso: string): Date {
  return new Date(`${iso}+08:00`);
}

const DAY = '2026-11-18'; // 周三，交易日

section('1. 市场阶段与评估窗口');
check(resolveMarketPhase(at(`${DAY}T09:00:00`)) === 'PRE_OPEN', '09:00 → PRE_OPEN');
check(!isEvaluationWindow(at(`${DAY}T09:00:00`)), '09:00 不允许评估');
check(resolveMarketPhase(at(`${DAY}T09:35:00`)) === 'MORNING', '09:35 → MORNING');
check(isEvaluationWindow(at(`${DAY}T09:35:00`)), '09:35 允许评估');
check(resolveMarketPhase(at(`${DAY}T12:00:00`)) === 'LUNCH', '12:00 → LUNCH');
check(isEvaluationWindow(at(`${DAY}T12:00:00`)), '午休允许评估（仍是当日盘中数据）');
check(resolveMarketPhase(at(`${DAY}T14:59:00`)) === 'AFTERNOON', '14:59 → AFTERNOON');
check(isEvaluationWindow(at(`${DAY}T14:59:00`)), '14:59 允许评估');
check(resolveMarketPhase(at(`${DAY}T15:00:00`)) === 'CLOSED', '15:00 整点 → CLOSED');
check(!isEvaluationWindow(at(`${DAY}T15:00:00`)), '15:00 起不再评估');
check(resolveMarketPhase(at(`${DAY}T22:47:00`)) === 'CLOSED', '22:47 → CLOSED');
check(!isEvaluationWindow(at(`${DAY}T22:47:00`)), '22:47 不再评估（夜间不补跑）');
check(resolveMarketPhase(at('2026-11-21T10:00:00')) === 'NON_TRADING_DAY', '周六 → NON_TRADING_DAY');
check(!isEvaluationWindow(at('2026-11-21T10:00:00')), '周六不允许评估');
check(resolveMarketPhase(at('2026-02-16T10:00:00')) === 'NON_TRADING_DAY', '春节假期 → NON_TRADING_DAY');

section('2. 实时行情新鲜度');
const quoteNow = at(`${DAY}T10:00:00`);
check(
  assessQuoteFreshness({ dataDate: DAY, dataTime: '09:55:00' }, quoteNow).fresh,
  '盘中 5 分钟前的行情 → 新鲜',
);
check(
  !assessQuoteFreshness({ dataDate: DAY, dataTime: '09:40:00' }, quoteNow).fresh,
  '盘中 20 分钟前的行情 → 过时',
);
check(
  !assessQuoteFreshness({ dataDate: '2026-11-17', dataTime: '14:59:00' }, quoteNow).fresh,
  '昨日行情 → 过时',
);
check(
  !assessQuoteFreshness({ dataDate: DAY, dataTime: '14:59:00' }, at(`${DAY}T15:00:00`)).fresh,
  '收盘后行情 → 过时',
);
check(
  assessQuoteFreshness({ dataDate: DAY, dataTime: '' }, quoteNow).fresh,
  '缺失行情时间时只按日期判定 → 新鲜',
);

section('3. AI 盯盘前置数据新鲜度');
const watchNow = at(`${DAY}T10:00:00`);
const freshBreadth = { dataDate: DAY, breadth: { up: 1200, down: 3200 } };
const freshHotspot = { dataSource: 'live' as const, dataFetchedAt: `${DAY} 09:58:00` };
check(
  assessAiWatchDataFreshness({ now: watchNow, breadth: freshBreadth, hotspot: freshHotspot }).fresh,
  '大盘广度/热点均为当日实时 → 新鲜',
);
check(
  !assessAiWatchDataFreshness({
    now: watchNow,
    breadth: freshBreadth,
    hotspot: { dataSource: 'stale_snapshot', dataFetchedAt: `${DAY} 09:00:00` },
  }).fresh,
  '热点快照为降级 stale_snapshot → 过时',
);
check(
  !assessAiWatchDataFreshness({
    now: watchNow,
    breadth: { dataDate: '2026-11-17', breadth: { up: 1000, down: 3000 } },
    hotspot: freshHotspot,
  }).fresh,
  '大盘广度为昨日数据 → 过时',
);
check(
  !assessAiWatchDataFreshness({ now: watchNow, breadth: null, hotspot: freshHotspot }).fresh,
  '无大盘广度快照 → 过时',
);
check(
  !assessAiWatchDataFreshness({
    now: watchNow,
    breadth: { dataDate: DAY, breadth: { up: null, down: null } },
    hotspot: freshHotspot,
  }).fresh,
  '大盘广度缺少涨跌家数 → 过时',
);
check(
  !assessAiWatchDataFreshness({
    now: watchNow,
    breadth: freshBreadth,
    hotspot: { dataSource: 'live', dataFetchedAt: '2026-11-17 14:59:00' },
  }).fresh,
  '热点快照非当日 → 过时',
);

console.log(`\n结果：PASS ${passed} / FAIL ${failed}`);
process.exit(failed > 0 ? 1 : 0);
