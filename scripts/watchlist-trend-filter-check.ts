/**
 * 关注股趋势筛选回归（纯函数）
 *
 * 覆盖：
 *   1) 换手率 = 成交量(股) / 流通股本 × 100；
 *   2) 近 20 日均换手率（volume 手→股、排除当日、样本不足标记）；
 *   3) 热门板块按热度分降序取前 N、过滤非正分；
 *   4) 换手率 1.5 倍命中；
 *   5) 热门板块命中；
 *   6) 两者皆无 → 不命中；
 *   7) matchMode=all 需同时命中；
 *   8) 除零/非法输入保护。
 *
 * 不连数据库、不发外部请求，可直接在本地/CI 运行。
 */
import {
  calcTurnoverMa20,
  calcTurnoverRate,
  judgeTrend,
  pickHotSectors,
} from '../src/utils/watchlistTrendPolicy.js';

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

/** 造 N 根日K（volume 单位：手），日期按天递增 */
function buildBars(count: number, volumeHands: number): Array<{ tradeDate: string; volume: number }> {
  return Array.from({ length: count }, (_, index) => {
    const date = new Date(Date.UTC(2026, 10, 1 + index));
    return { tradeDate: date.toISOString().slice(0, 10), volume: volumeHands };
  });
}

async function main() {
  section('1. 换手率计算');
  // 1,000,000 股 / 100,000,000 股 = 1%
  check(calcTurnoverRate(1_000_000, 100_000_000) === 1, '成交量/流通股本×100 = 1%');
  check(calcTurnoverRate(0, 100_000_000) === null, '成交量为 0 返回 null');
  check(calcTurnoverRate(1_000_000, 0) === null, '流通股本为 0 返回 null（除零保护）');
  check(calcTurnoverRate(null, 100_000_000) === null, '空成交量返回 null');

  section('2. 近 20 日均换手率');
  const bars20 = buildBars(20, 10_000); // 10,000 手 = 1,000,000 股
  const maFull = calcTurnoverMa20(bars20, 100_000_000);
  check(maFull.ma20 === 1 && maFull.sampleCount === 20 && !maFull.insufficient, '20 根等量日K均值 1%');
  const maExclude = calcTurnoverMa20(bars20, 100_000_000, bars20[bars20.length - 1].tradeDate);
  check(maExclude.sampleCount === 19 && maExclude.ma20 === 1, '排除当日只剩 19 根');
  const maFew = calcTurnoverMa20(buildBars(5, 10_000), 100_000_000);
  check(maFew.sampleCount === 5 && maFew.insufficient === true, '不足 20 根标记 insufficient');
  check(calcTurnoverMa20(bars20, 0).ma20 === null, '流通股本为 0 返回 null');

  section('3. 热门板块');
  const heat = new Map<string, { score: number }>([
    ['AI', { score: 3 }],
    ['半导体', { score: 5 }],
    ['冷门', { score: -1 }],
  ]);
  const hot = pickHotSectors(heat, 2);
  check(hot.length === 2 && hot[0].name === '半导体' && hot[1].name === 'AI', '按热度降序取前 2 且过滤负分');

  section('4. 换手率 1.5 倍命中');
  const surge = judgeTrend({
    turnoverRate: 6,
    turnoverMa20: 3,
    ratio: 1.5,
    sectorNames: ['普通板块'],
    hotSectors: [],
    matchMode: 'any',
  });
  check(surge.isTrend && surge.turnoverSurge && !surge.hotSectorHit, '6% ≥ 3%×1.5 命中换手异动');
  check(surge.reasons.length === 1 && surge.reasons[0].includes('换手率 6%'), '命中原因含换手率说明');

  section('5. 热门板块命中');
  const hotHit = judgeTrend({
    turnoverRate: 1,
    turnoverMa20: 2,
    ratio: 1.5,
    sectorNames: ['半导体'],
    hotSectors: ['半导体'],
    matchMode: 'any',
  });
  check(hotHit.isTrend && !hotHit.turnoverSurge && hotHit.hotSectorHit, '换手未放大但属于热门板块 → 命中');
  check(hotHit.reasons[0].includes('热门板块：半导体'), '命中原因含热门板块');

  section('6. 两者皆无 → 不命中');
  const none = judgeTrend({
    turnoverRate: 1,
    turnoverMa20: 2,
    ratio: 1.5,
    sectorNames: ['普通板块'],
    hotSectors: [],
    matchMode: 'any',
  });
  check(!none.isTrend && none.reasons.length === 0, '既无换手放大也无热门板块 → 不命中');

  section('7. matchMode=all');
  const allMiss = judgeTrend({
    turnoverRate: 6,
    turnoverMa20: 3,
    ratio: 1.5,
    sectorNames: ['普通板块'],
    hotSectors: [],
    matchMode: 'all',
  });
  check(!allMiss.isTrend, 'all 模式只命中换手 → 不算趋势');
  const allHit = judgeTrend({
    turnoverRate: 6,
    turnoverMa20: 3,
    ratio: 1.5,
    sectorNames: ['半导体'],
    hotSectors: ['半导体'],
    matchMode: 'all',
  });
  check(allHit.isTrend && allHit.reasons.length === 2, 'all 模式两者同时命中 → 趋势 + 两条原因');

  section('8. 空值与默认倍数');
  const emptyCase = judgeTrend({
    turnoverRate: null,
    turnoverMa20: null,
    ratio: 0,
    sectorNames: [],
    hotSectors: [],
    matchMode: 'any',
  });
  check(!emptyCase.isTrend, '空换手率不命中');
  const defaultRatio = judgeTrend({
    turnoverRate: 1.5,
    turnoverMa20: 1,
    ratio: 0,
    sectorNames: [],
    hotSectors: [],
    matchMode: 'any',
  });
  check(defaultRatio.turnoverSurge, '非法倍数回退 1.5');

  console.log(`\n结果：PASS ${passed} / FAIL ${failed}`);
  if (failed > 0) process.exit(1);
}

main().catch((error) => {
  console.error('回归脚本异常:', error);
  process.exit(1);
});
