/**
 * 回补历史持仓快照的日/本轮资金持有成本，并同步当前股池
 *
 * 规则与 snapshot.provider.uploadSnapshot 一致：
 * - 费率：sys_configs.daily_holding_cost_rate（万分之，禁用=0，缺省=5）
 * - 本轮：自上次 quantity=0 之后；按自然日去重，取每日最后一次日成本累计
 * - 券商成本：已算过的行用 total_cost - round_holding_cost 还原，旧行直接取 total_cost
 * - 幂等：每次全量重算，重复执行结果一致（不再跳过已计算行）
 *
 * 使用：
 *   node scripts/backfill-holding-cost.mjs           # 试运行
 *   node scripts/backfill-holding-cost.mjs --apply   # 写库
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';

const DEFAULT_RATE = 5;

function formatDateKey(d) {
  const date = d instanceof Date ? d : new Date(d);
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** 金额/百分比统一保留 2 位（与线上 Math.round(x*100)/100 一致） */
function round2(n) {
  return Math.round(n * 100) / 100;
}

/** 证券类型识别，口径与 src/utils/securityType.ts 一致 */
function classifySecurityType(code) {
  const c = String(code ?? '').trim();
  if (/^(5[168]\d{4}|159\d{3})$/.test(c)) return 'ETF';
  if (/^1[12]\d{4}$/.test(c)) return 'CB';
  return 'STOCK';
}

/** 价格小数位：股票 2 位，ETF/可转债 3 位 */
function priceDigitsOf(code) {
  return classifySecurityType(code) === 'STOCK' ? 2 : 3;
}

async function resolveRate(conn) {
  const [rows] = await conn.execute(
    `SELECT config_value, enabled FROM sys_configs
     WHERE config_key = 'daily_holding_cost_rate' AND deleted_at IS NULL
     LIMIT 1`
  );
  if (!rows[0]) return DEFAULT_RATE;
  if (Number(rows[0].enabled) === 0) return 0;
  const parsed = parseFloat(rows[0].config_value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_RATE;
}

async function main() {
  const applyMode = process.argv.includes('--apply');
  console.log('\n========== 回补资金持有成本 ==========');
  console.log(`模式: ${applyMode ? '★ 实际写库' : '○ 试运行（加 --apply 才会写库）'}\n`);

  const conn = await mysql.createConnection(
    process.env.DATABASE_URL || 'mysql://root:password@localhost:3306/stock_sms'
  );

  try {
    const rate = await resolveRate(conn);
    console.log(`费率 daily_holding_cost_rate = ${rate}（万分之）\n`);

    // 检查列是否存在
    const [cols] = await conn.execute(
      `SELECT COLUMN_NAME FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'holding_snapshots'
         AND COLUMN_NAME IN ('daily_holding_cost', 'round_holding_cost')`
    );
    if (cols.length < 2) {
      console.error('缺少 daily_holding_cost / round_holding_cost 列，请先执行 npm run db:migrate（070）');
      process.exit(1);
    }

    const [snapshots] = await conn.execute(
      `SELECT id, user_id, stock_code, snapshot_date, quantity, market_value, total_cost,
              daily_holding_cost, round_holding_cost, cost_price, unrealized_pnl, pnl_ratio
       FROM holding_snapshots
       ORDER BY user_id ASC, stock_code ASC, snapshot_date ASC, id ASC`
    );

    console.log(`共读取快照 ${snapshots.length} 条\n`);

    /** @type {Map<string, Array<object>>} 按「用户::股票」分组 */
    const groups = new Map();
    for (const row of snapshots) {
      const key = `${row.user_id}::${row.stock_code}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }

    /** 最新有仓快照，用于同步股池 */
    const latestHeld = new Map();
    /** 每组最后一个有仓快照的重算结果（dry-run 展示用） */
    const lastComputed = new Map();

    let updatedSnapshots = 0;
    let zeroRows = 0;

    if (applyMode) await conn.beginTransaction();

    let sampleCount = 0;
    for (const [key, rows] of groups) {
      const dayMap = new Map();

      for (const row of rows) {
        const qty = Number(row.quantity) || 0;
        const dateKey = formatDateKey(row.snapshot_date);

        if (qty <= 0) {
          // 清仓行：结束本轮，日/本轮成本归零
          dayMap.clear();
          zeroRows++;
          if (applyMode) {
            await conn.execute(
              `UPDATE holding_snapshots
               SET daily_holding_cost = 0, round_holding_cost = 0
               WHERE id = ?`,
              [row.id]
            );
          }
          continue;
        }

        // 券商成本还原：已摊入过持有成本的行需先扣减，避免利滚利
        const existingRound = Number(row.round_holding_cost) || 0;
        const existingTotal = Number(row.total_cost) || 0;
        let brokerTotal = existingRound > 0 ? round2(existingTotal - existingRound) : existingTotal;
        if (brokerTotal < 0) {
          console.warn(`⚠ ${row.stock_code}#${row.id} total_cost 小于 round_holding_cost，券商成本按 0 处理`);
          brokerTotal = 0;
        }

        const daily = round2((brokerTotal * rate) / 10000);
        // 同一自然日只保留最后一次上传的日成本
        dayMap.set(dateKey, daily);

        let roundSum = 0;
        for (const v of dayMap.values()) roundSum += v;
        roundSum = round2(roundSum);

        const stockTotal = round2(brokerTotal + roundSum);
        const effectiveCostPrice = (stockTotal / qty).toFixed(priceDigitsOf(row.stock_code));
        const marketValue = Number(row.market_value) || 0;
        const unrealizedPnl = round2(marketValue - stockTotal);
        const pnlRatio = stockTotal > 0
          ? round2(((marketValue - stockTotal) / stockTotal) * 100)
          : 0;

        updatedSnapshots++;
        const computed = {
          userId: row.user_id,
          stockCode: row.stock_code,
          costPrice: effectiveCostPrice,
          marketValue,
          unrealizedPnl,
          pnlRatio,
          roundHoldingCost: roundSum,
        };
        latestHeld.set(key, computed);
        lastComputed.set(key, { row, dateKey, brokerTotal, daily, roundSum, stockTotal });

        if (applyMode) {
          await conn.execute(
            `UPDATE holding_snapshots
             SET daily_holding_cost = ?, round_holding_cost = ?,
                 cost_price = ?, total_cost = ?,
                 unrealized_pnl = ?, pnl_ratio = ?
             WHERE id = ?`,
            [daily, roundSum, effectiveCostPrice, stockTotal, unrealizedPnl, pnlRatio, row.id]
          );
        } else if (sampleCount < 5) {
          sampleCount++;
          console.log(
            `示例 ${row.stock_code}#${row.id} ${dateKey}: broker=${brokerTotal} daily=${daily} round=${roundSum} stockTotal=${stockTotal}`
          );
        }
      }
    }

    // 同步当前有仓股池
    let poolUpdated = 0;
    for (const [, snap] of latestHeld) {
      const [poolRows] = await conn.execute(
        `SELECT id, quantity FROM stock_pool
         WHERE user_id = ? AND stock_code = ? AND deleted_at IS NULL AND quantity > 0
         LIMIT 1`,
        [snap.userId, snap.stockCode]
      );
      if (!poolRows[0]) continue;
      poolUpdated++;
      if (applyMode) {
        await conn.execute(
          `UPDATE stock_pool
           SET cost_price = ?, unrealized_pnl = ?, pnl_ratio = ?,
               round_holding_cost = ?, market_value = ?, updated_at = NOW()
           WHERE id = ?`,
          [
            snap.costPrice,
            snap.unrealizedPnl,
            snap.pnlRatio,
            snap.roundHoldingCost,
            snap.marketValue,
            poolRows[0].id,
          ]
        );
      }
    }

    if (applyMode) await conn.commit();

    // dry-run 时单独展示 000063 的最终结果，便于核对
    if (!applyMode) {
      const target = lastComputed.get('2::000063');
      if (target) {
        console.log(
          `\n核对 000063 最新快照 ${target.dateKey}: broker=${target.brokerTotal} daily=${target.daily} round=${target.roundSum} total=${target.stockTotal}`
        );
      }
    }

    console.log('\n---------- 汇总 ----------');
    console.log(`股票组数: ${groups.size}`);
    console.log(`重算有仓快照: ${updatedSnapshots}`);
    console.log(`零仓行: ${zeroRows}`);
    console.log(`同步股池条数: ${poolUpdated}`);
    console.log(applyMode ? '\n已写库完成。' : '\n试运行结束，确认无误后加 --apply 执行。');
  } catch (err) {
    if (applyMode) {
      try {
        await conn.rollback();
        console.error('已回滚事务');
      } catch {
        /* ignore */
      }
    }
    throw err;
  } finally {
    await conn.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
