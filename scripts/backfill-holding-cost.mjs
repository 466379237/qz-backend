/**
 * 回补历史持仓快照的日/本轮资金持有成本，并同步当前股池
 *
 * 规则与 domain / snapshot.service 一致：
 * - 费率：sys_configs.daily_holding_cost_rate（万分之，禁用=0，缺省=5）
 * - 旧快照 total_cost 视为券商成本（尚未摊入持有成本）
 * - 本轮：自上次 quantity=0 之后；按自然日去重累计
 * - 幂等：quantity>0 且 daily_holding_cost=0 且 round_holding_cost=0 才回补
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
    await conn.end();
    process.exit(1);
  }

  const [snapshots] = await conn.execute(
    `SELECT id, user_id, stock_code, snapshot_date, quantity, market_value, total_cost,
            daily_holding_cost, round_holding_cost, cost_price, unrealized_pnl, pnl_ratio
     FROM holding_snapshots
     ORDER BY user_id ASC, stock_code ASC, snapshot_date ASC, id ASC`
  );

  console.log(`共读取快照 ${snapshots.length} 条\n`);

  let updatedSnapshots = 0;
  let skippedSnapshots = 0;
  let zeroRows = 0;

  /** @type {Map<string, { date: string, daily: number }[]>} 仅用于日志，实际按组内 Map 累加 */
  const groups = new Map();
  for (const row of snapshots) {
    const key = `${row.user_id}::${row.stock_code}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }

  /** 最新有仓快照，用于同步股池 */
  const latestHeld = new Map();

  for (const [key, rows] of groups) {
    const dayMap = new Map();

    for (const row of rows) {
      const qty = Number(row.quantity) || 0;
      const dateKey = formatDateKey(row.snapshot_date);

      if (qty <= 0) {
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

      const already =
        Number(row.daily_holding_cost) !== 0 || Number(row.round_holding_cost) !== 0;

      if (already) {
        // 已回补：用已存 daily 重建 dayMap，保证后续未回补行口径正确
        dayMap.set(dateKey, Number(row.daily_holding_cost) || 0);
        skippedSnapshots++;
        latestHeld.set(key, {
          userId: row.user_id,
          stockCode: row.stock_code,
          costPrice: Number(row.cost_price),
          marketValue: Number(row.market_value),
          unrealizedPnl: Number(row.unrealized_pnl),
          pnlRatio: Number(row.pnl_ratio),
          roundHoldingCost: Number(row.round_holding_cost) || 0,
        });
        continue;
      }

      const brokerTotal = Number(row.total_cost) || 0;
      const daily = Math.round(((brokerTotal * rate) / 10000) * 100) / 100;
      dayMap.set(dateKey, daily);

      let roundSum = 0;
      for (const v of dayMap.values()) roundSum += v;
      roundSum = Math.round(roundSum * 100) / 100;

      const stockTotal = Math.round((brokerTotal + roundSum) * 100) / 100;
      const effectiveCostPrice = qty > 0 ? Math.round((stockTotal / qty) * 1000) / 1000 : 0;
      const marketValue = Number(row.market_value) || 0;
      const unrealizedPnl = Math.round((marketValue - stockTotal) * 100) / 100;
      const pnlRatio =
        stockTotal > 0
          ? Math.round(((marketValue - stockTotal) / stockTotal) * 10000) / 100
          : 0;

      updatedSnapshots++;
      latestHeld.set(key, {
        userId: row.user_id,
        stockCode: row.stock_code,
        costPrice: effectiveCostPrice,
        marketValue,
        unrealizedPnl,
        pnlRatio,
        roundHoldingCost: roundSum,
      });

      if (applyMode) {
        await conn.execute(
          `UPDATE holding_snapshots
           SET daily_holding_cost = ?, round_holding_cost = ?,
               cost_price = ?, total_cost = ?,
               unrealized_pnl = ?, pnl_ratio = ?
           WHERE id = ?`,
          [daily, roundSum, effectiveCostPrice, stockTotal, unrealizedPnl, pnlRatio, row.id]
        );
      } else if (updatedSnapshots <= 5) {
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

  console.log('\n---------- 汇总 ----------');
  console.log(`股票组数: ${groups.size}`);
  console.log(`待回补有仓快照: ${updatedSnapshots}`);
  console.log(`已跳过(已有成本): ${skippedSnapshots}`);
  console.log(`零仓行: ${zeroRows}`);
  console.log(`将同步股池条数: ${poolUpdated}`);
  console.log(applyMode ? '\n已写库完成。' : '\n试运行结束，确认无误后加 --apply 执行。');

  await conn.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
