/**
 * 日K本地缓存回归（可重复运行，断言失败即非零退出）
 *
 * 覆盖方案第四节的命中口径与 upsert 幂等：
 *   C1 写入 30 根 → 取最近 20 根，按日期升序
 *   C2 盘后命中：行数足够 + 最新交易日不落后 → hit
 *   C3 盘中不读库：MORNING → INTRADAY_REFRESH
 *   C4 数据落后：最新日期 < 最近交易日 → CACHE_STALE
 *   C5 条数不足 → CACHE_INCOMPLETE
 *   C6 开关关闭 → CACHE_DISABLED（测完恢复 true）
 *   C7 重复 upsert 同一天数据 → 覆盖为最新值，不新增行
 *
 * 用 9999xx 合成代码，避免污染真实缓存；finally 中按代码清理。
 * 运行：npm run test:kline:cache
 */
import { strict as assert } from 'node:assert';
import { eq, inArray } from 'drizzle-orm';
import { initDatabase, getDb } from '../src/config/database.js';
import { stockDailyBars, sysConfigs } from '../src/db/schema.js';
import { stockDailyBarService, KLINE_DB_CACHE_CONFIG_KEY } from '../src/services/stockDailyBar.service.js';
import { getBeijingParts } from '../src/utils/beijingTime.js';
import { latestTradingDay, prevTradingDay } from '../src/utils/tradingDays.js';
import type { KlineRowData } from '../src/modules/data-fetch/adapters/types.js';

const CODE_FRESH = '999991';
const CODE_STALE = '999992';
const CODE_FEW = '999993';
const TEST_CODES = [CODE_FRESH, CODE_STALE, CODE_FEW];

let passed = 0;
function check(label: string): void {
  passed += 1;
  console.log(`✔ ${label}`);
}

/** 生成以 endDate 结尾、连续 count 个交易日的合成日K */
function buildBars(endDate: string, count: number): KlineRowData[] {
  const dates: string[] = [];
  let cursor = endDate;
  for (let i = 0; i < count; i++) {
    dates.unshift(cursor);
    cursor = prevTradingDay(cursor);
  }
  return dates.map((date, index) => {
    const close = Number((10 + index * 0.01).toFixed(2));
    return {
      date,
      open: Number((close - 0.02).toFixed(2)),
      close,
      high: Number((close + 0.2).toFixed(2)),
      low: Number((close - 0.2).toFixed(2)),
      volume: 100000,
      amount: 1000000,
    };
  });
}

async function main(): Promise<void> {
  await initDatabase();
  const db = getDb();

  // 以「北京时间今天对应的最近交易日」为基准，保证 freshness 断言与运行日无关
  const todayKey = getBeijingParts(Date.now()).dateKey;
  const lastTrading = latestTradingDay(todayKey);
  const prevTrading = prevTradingDay(lastTrading);
  // 模拟盘后 15:30（北京时间）与盘中 10:00
  const closedNow = new Date(`${lastTrading}T15:30:00+08:00`);
  const morningNow = new Date(`${lastTrading}T10:00:00+08:00`);

  try {
    // 先清一次，保证重复运行结果一致
    await db.delete(stockDailyBars).where(inArray(stockDailyBars.stockCode, TEST_CODES));

    const freshBars = buildBars(lastTrading, 30);
    await stockDailyBarService.upsertBars(CODE_FRESH, freshBars, 'tencent-ifzq');
    await stockDailyBarService.upsertBars(CODE_STALE, buildBars(prevTrading, 30), 'tencent-ifzq');
    await stockDailyBarService.upsertBars(CODE_FEW, buildBars(lastTrading, 5), 'tencent-ifzq');

    // C1 取最近 20 根，升序
    const recent = await stockDailyBarService.getRecentBars(CODE_FRESH, 20);
    assert.equal(recent.length, 20);
    assert.equal(recent[0].date, freshBars[10].date);
    assert.equal(recent[19].date, lastTrading);
    assert.ok(recent[0].date < recent[19].date, '应按日期升序返回');
    check('C1 getRecentBars 返回最近 N 根且升序');

    // C2 盘后命中
    const hit = await stockDailyBarService.readCache({ code: CODE_FRESH, limit: 20, now: closedNow });
    assert.equal(hit.hit, true, `期望命中，实际 ${JSON.stringify(hit)}`);
    if (hit.hit) assert.equal(hit.rows.length, 20);
    check('C2 盘后数据齐 → 命中缓存');

    // C3 盘中不读库
    const intraday = await stockDailyBarService.readCache({ code: CODE_FRESH, limit: 20, now: morningNow });
    assert.equal(intraday.hit, false);
    if (!intraday.hit) assert.equal(intraday.reason, 'INTRADAY_REFRESH');
    check('C3 盘中强制走外部源');

    // C4 数据落后
    const stale = await stockDailyBarService.readCache({ code: CODE_STALE, limit: 20, now: closedNow });
    assert.equal(stale.hit, false);
    if (!stale.hit) assert.equal(stale.reason, 'CACHE_STALE');
    check('C4 最新日期落后 → CACHE_STALE');

    // C5 条数不足
    const few = await stockDailyBarService.readCache({ code: CODE_FEW, limit: 20, now: closedNow });
    assert.equal(few.hit, false);
    if (!few.hit) assert.equal(few.reason, 'CACHE_INCOMPLETE');
    check('C5 库存条数不足 → CACHE_INCOMPLETE');

    // C6 开关关闭
    await db
      .update(sysConfigs)
      .set({ configValue: 'false', updatedAt: new Date() })
      .where(eq(sysConfigs.configKey, KLINE_DB_CACHE_CONFIG_KEY));
    stockDailyBarService.resetConfigMemo();
    const disabled = await stockDailyBarService.readCache({ code: CODE_FRESH, limit: 20, now: closedNow });
    assert.equal(disabled.hit, false);
    if (!disabled.hit) assert.equal(disabled.reason, 'CACHE_DISABLED');
    check('C6 开关关闭 → CACHE_DISABLED');

    // 恢复开关
    await db
      .update(sysConfigs)
      .set({ configValue: 'true', updatedAt: new Date() })
      .where(eq(sysConfigs.configKey, KLINE_DB_CACHE_CONFIG_KEY));
    stockDailyBarService.resetConfigMemo();

    // C7 重复 upsert 覆盖而不新增
    const lastBar = freshBars[freshBars.length - 1];
    await stockDailyBarService.upsertBars(
      CODE_FRESH,
      [{ ...lastBar, close: 99.99, open: 99.9, high: 100, low: 99.8 }],
      'sina-kline',
    );
    const rows = await db
      .select()
      .from(stockDailyBars)
      .where(eq(stockDailyBars.stockCode, CODE_FRESH));
    assert.equal(rows.length, 30, '同一天重复写入不应新增行');
    const updated = rows.find((row) => String(row.tradeDate).slice(0, 10) === lastTrading);
    assert.equal(Number(updated?.close), 99.99, '重复写入应覆盖为新值');
    assert.equal(updated?.source, 'sina-kline');
    check('C7 幂等 upsert：同日覆盖不新增');
  } finally {
    await db.delete(stockDailyBars).where(inArray(stockDailyBars.stockCode, TEST_CODES));
    await db.$client.end();
  }

  console.log(`\n全部 ${passed} 项通过`);
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error('日K缓存回归失败:', error?.message || error);
    process.exit(1);
  });
