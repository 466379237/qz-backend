/**
 * 旧「条件交易」配置 → 条件单记录 批量回填
 *
 * 背景：条件交易（止盈止损 / 网格）早期存在 stock_pool 字段里，2026-11 之后条件单改成
 * intraday_t_records 记录（trigger_mode + trigger_params）。老配置没同步过去，
 * 复盘页「条件单」卡片里就看不到它们。本脚本按复盘页同一个映射规则补一批记录。
 *
 * 映射规则（与前端 BuyPlanReviewCard 的「回显旧配置」一致）：
 *   - 网格：基准价 + 涨/跌档位 + 买/卖数量齐了才转；下限优先用 grid_price_lower_limit，
 *     缺省按「基准价 × (1 − 跌%)」推算，上限按「基准价 × (1 + 涨%)」；
 *   - 止盈止损：止盈价 + 止损价 + 委托数量三样齐了才转，缺一样跳过（不猜价格）；
 *   - 同股票同类型已有条件单时跳过，可重复执行（幂等）。
 *
 * 用法：
 *   npx tsx scripts/backfill-legacy-condition-orders.ts ljc            # 只看计划（dry-run）
 *   npx tsx scripts/backfill-legacy-condition-orders.ts ljc --apply    # 真正写入
 */
import 'dotenv/config';
import { and, eq, isNull } from 'drizzle-orm';
import { initDatabase, getDb } from '../src/config/database.js';
import { stockPool, users, intradayTRecords } from '../src/db/schema.js';
import { doTRecordService } from '../src/services/doTRecord.service.js';
import { latestTradingDay } from '../src/utils/tradingDays.js';
import { logger } from '../src/utils/logger.js';

interface Candidate {
  stockCode: string;
  stockName: string;
  securityType: string;
  mode: 'GRID' | 'TP_SL';
  openPrice: number;
  openQty: number;
  triggerParams: Record<string, any>;
  detail: string;
  missing: string[];
}

const num = (value: unknown): number => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};

/** 价格按证券类型保留位数：股票/ETF 3 位、可转债 3 位，统一 3 位足够 */
const round3 = (value: number) => Number(value.toFixed(3));

function buildCandidates(row: any): Candidate[] {
  const list: Candidate[] = [];
  const code = String(row.stockCode);
  const name = String(row.stockName ?? code);
  const securityType = String(row.securityType ?? 'STOCK');

  const base = num(row.gridBasePrice);
  // 档位存在 grid_trading 里，形如 "3.3/3"（涨/跌），早期的 gridTradingUp/Down 列在 stock_pool 不存在
  const [upRaw, downRaw] = String(row.gridTrading ?? '').split('/');
  const up = num(upRaw);
  const down = num(downRaw);
  const buyQty = num(row.gridBuyQty);
  const sellQty = num(row.gridSellQty);
  if (base > 0 || up > 0 || down > 0 || buyQty > 0 || sellQty > 0) {
    const missing: string[] = [];
    if (!(base > 0)) missing.push('基准价');
    if (!(up > 0)) missing.push('涨(%)');
    if (!(down > 0)) missing.push('跌(%)');
    if (!(buyQty > 0)) missing.push('买入数量');
    if (!(sellQty > 0)) missing.push('卖出数量');
    const limit = num(row.gridPriceLowerLimit);
    const lower = limit > 0 ? limit : round3(base * (1 - down / 100));
    const upper = round3(base * (1 + up / 100));
    list.push({
      stockCode: code,
      stockName: name,
      securityType,
      mode: 'GRID',
      openPrice: base,
      openQty: buyQty || sellQty,
      triggerParams: {
        stepType: 'pct',
        basePrice: base,
        riseStepValue: up,
        fallStepValue: down,
        lower,
        upper,
        multipleOrder: true,
        buyQty,
        sellQty,
        buyPriceType: 'trigger',
        sellPriceType: 'trigger',
        validDays: 0,
      },
      detail: `基准价 ${base} · 涨 ${up || '—'}% / 跌 ${down || '—'}% · 买 ${buyQty || '—'} / 卖 ${sellQty || '—'} 股`
        + ` · 区间 ${lower}~${upper}${limit > 0 ? '' : '（下限按 1 档推算）'}`,
      missing,
    });
  }

  const tp = num(row.takeProfitPrice);
  const sl = num(row.stopLossPrice);
  const qty = num(row.orderQuantity);
  if (tp > 0 || sl > 0) {
    const missing: string[] = [];
    if (!(tp > 0)) missing.push('止盈价');
    if (!(sl > 0)) missing.push('止损价');
    if (!(qty > 0)) missing.push('委托数量');
    const basePrice = num(row.stopLossBasePrice) || sl || tp;
    list.push({
      stockCode: code,
      stockName: name,
      securityType,
      mode: 'TP_SL',
      openPrice: basePrice,
      openQty: qty,
      triggerParams: {
        basePrice,
        tpMode: 'price',
        tpPct: 0,
        tpPrice: tp,
        tpTrailing: false,
        slMode: 'price',
        slPct: 0,
        slPrice: sl,
        orderPriceType: 'trigger',
        tpOrderPrice: tp,
        slOrderPrice: sl,
        validDays: 0,
      },
      detail: `止盈 ${tp || '—'} / 止损 ${sl || '—'} · ${qty || '—'} 股`,
      missing,
    });
  }

  return list;
}

async function main() {
  const args = process.argv.slice(2);
  const username = args.find((item) => !item.startsWith('--')) || 'ljc';
  const apply = args.includes('--apply');

  await initDatabase();
  const db = getDb();

  const [user] = await db.select({ id: users.id, username: users.username })
    .from(users).where(eq(users.username, username)).limit(1);
  if (!user) throw new Error(`用户不存在: ${username}`);
  const userId = Number(user.id);

  const rows = await db.select().from(stockPool)
    .where(and(eq(stockPool.userId, userId), isNull(stockPool.deletedAt)));

  const openTime = latestTradingDay(); // 默认今天，非交易日回退上一个交易日
  console.log(`\n用户 ${username}(id=${userId}) · 登记日 ${openTime} · ${apply ? '【写入模式】' : '【计划模式 dry-run】'}\n`);

  let planned = 0;
  let created = 0;
  const skipped: string[] = [];
  const failed: string[] = [];

  for (const row of rows) {
    const candidates = buildCandidates(row);
    if (!candidates.length) continue;

    const existing = await db.select({ triggerMode: intradayTRecords.triggerMode })
      .from(intradayTRecords)
      .where(and(
        eq(intradayTRecords.userId, userId),
        eq(intradayTRecords.stockCode, String(row.stockCode)),
        isNull(intradayTRecords.deletedAt),
      ));
    const modes = new Set(existing.map((item) => String(item.triggerMode ?? '')));

    for (const candidate of candidates) {
      const label = `${candidate.stockCode} ${candidate.stockName} ${candidate.mode}`;
      if (candidate.missing.length) {
        skipped.push(`${label}：参数不全，缺 ${candidate.missing.join('、')}`);
        continue;
      }
      if (modes.has(candidate.mode)) {
        skipped.push(`${label}：已有同类型条件单，跳过`);
        continue;
      }
      planned += 1;
      console.log(`· ${label}  ${candidate.detail}`);
      if (!apply) continue;

      try {
        const result: any = await doTRecordService.createRecord(userId, {
          stockCode: candidate.stockCode,
          stockName: candidate.stockName,
          securityType: candidate.securityType,
          direction: candidate.mode === 'GRID' ? 'BUY_FIRST' : 'SELL_FIRST',
          openPrice: candidate.openPrice,
          openQty: candidate.openQty,
          openTime,
          targetMode: 'RATE',
          source: 'FORM',
          triggerMode: candidate.mode,
          triggerParams: candidate.triggerParams,
          note: '旧条件交易配置回填',
        } as any);
        const record = (result as any)?.record;
        if (record?.id) {
          created += 1;
          console.log(`  ✓ 已生成记录 #${record.id}`);
        } else if ((result as any)?.duplicated) {
          skipped.push(`${label}：已存在相同记录（幂等命中）`);
        }
      } catch (error: any) {
        failed.push(`${label}：${error?.message || '创建失败'}`);
      }
    }
  }

  console.log(`\n合计：计划 ${planned} 条，写入 ${created} 条，跳过 ${skipped.length} 条，失败 ${failed.length} 条`);
  if (skipped.length) console.log('\n跳过明细：\n' + skipped.map((item) => `  - ${item}`).join('\n'));
  if (failed.length) console.log('\n失败明细：\n' + failed.map((item) => `  - ${item}`).join('\n'));
  if (!apply && planned) console.log('\n以上为计划，加 --apply 才会真正写入。\n');

  logger.info(`[backfill-condition-orders] user=${username} planned=${planned} created=${created} failed=${failed.length}`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((error) => {
  console.error('脚本失败:', error?.message || error);
  process.exit(1);
});
