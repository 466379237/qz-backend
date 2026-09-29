/**
 * 数据修复脚本：校正 stock_pool.highest_profit（本轮最高盈利被写低）为快照真实峰值
 *
 * 问题背景：
 *   「盈利创新高」提醒误弹：切换到 159995 时提示「当前盈亏 454.8 == 最高盈利 454.8」，
 *   而该股本轮快照真实最高盈利为 714.72（页面盈亏趋势图据此展示），454.8 处于回撤途中不应误弹。
 *   根因：某日漏传被 handleUnuploadedStocks 自动清零（highest_profit=0 + 插 quantity=0 快照 + 版本+1），
 *   之后再上传按新轮从 0 重新累计到 454.8，导致 stock_pool.highest_profit 被写低至 454.8，
 *   但历史快照中 quantity>0 的真实峰值 714.72 仍在。
 *
 * 修复逻辑（默认仅对 159995，可用第一个参数指定其他代码）：
 *   1. 只读诊断：打印该股全部快照（日期/qty/pnl/highest）、quantity=0 边界、stock_pool 现值、
 *      本轮快照真实峰值（quantity>0 的 MAX(unrealized_pnl)）。
 *   2. 将 stock_pool.highest_profit 校正为快照真实峰值（714.72）。
 *   3. 按 snapshot.provider.ts calculateProfitMetrics 同款公式重算派生字段并回写：
 *      模式(盈利/亏损)、is_profit、warning_line/withdrawal_line（盈利40_70 / 亏损6_10）、
 *      current_drawdown、warning_price/withdrawal_price，保证口径一致。
 *
 * 使用方式：
 *   node scripts/repair-159995-highest.mjs            # 试运行（仅诊断打印，不写库）
 *   node scripts/repair-159995-highest.mjs 159995     # 指定股票代码试运行
 *   node scripts/repair-159995-highest.mjs 159995 --apply  # 实际写库
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';

const PROFIT_BUFFER_DEFAULT = 100;
const EPSILON = 0.01;

const targetCode = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : '159995';
const applyMode = process.argv.includes('--apply');

async function readProfitBuffer(conn) {
  const [rows] = await conn.execute(
    `SELECT config_value FROM sys_configs
     WHERE config_key = 'profit_buffer_threshold' AND enabled = 1 AND deleted_at IS NULL LIMIT 1`
  );
  const v = rows[0]?.config_value;
  const parsed = v !== undefined ? parseFloat(v) : NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : PROFIT_BUFFER_DEFAULT;
}

function round6(n) {
  return Math.round(n * 1000000) / 1000000;
}
function round2(n) {
  return Math.round(n * 100) / 100;
}

async function main() {
  console.log(`\n========== 修复 ${targetCode} 本轮最高盈利 ==========`);
  console.log(`模式: ${applyMode ? '★ 实际写库' : '○ 试运行（不写库，加 --apply 后才会写库）'}\n`);

  const conn = await mysql.createConnection(
    process.env.DATABASE_URL || 'mysql://root:password@localhost:3306/stock_sms'
  );
  const profitBuffer = await readProfitBuffer(conn);
  console.log(`配置: profit_buffer_threshold = ${profitBuffer}\n`);

  // 1. 诊断：快照明细
  const [snaps] = await conn.execute(
    `SELECT id, snapshot_date, quantity, cost_price, latest_price,
            unrealized_pnl, pnl_ratio, highest_profit, current_drawdown
     FROM holding_snapshots WHERE stock_code = ?
     ORDER BY snapshot_date ASC, id ASC`,
    [targetCode]
  );
  console.log(`=== ${targetCode} 快照明细（${snaps.length} 条） ===`);
  console.table(
    snaps.map((s) => ({
      id: s.id,
      日期: new Date(s.snapshot_date).toISOString().slice(0, 10),
      qty: s.quantity,
      盈亏: Number(s.unrealized_pnl) || 0,
      highest: Number(s.highest_profit) || 0,
      qty0: s.quantity === 0 ? '←清仓边界' : '',
    }))
  );

  // 2. 诊断：stock_pool 现值
  const [spRows] = await conn.execute(
    `SELECT id, stock_code, stock_name, quantity, cost_price, latest_price, market_value,
            unrealized_pnl, pnl_ratio, highest_profit, current_drawdown, is_profit,
            warning_line, withdrawal_line, warning_price, withdrawal_price, version
     FROM stock_pool WHERE stock_code = ? AND deleted_at IS NULL LIMIT 1`,
    [targetCode]
  );
  if (!spRows.length) {
    console.log(`未在 stock_pool 找到 ${targetCode}`);
    await conn.end();
    return;
  }
  const sp = spRows[0];
  console.log(`\n=== ${targetCode} stock_pool 现值 ===`);
  console.table([{
    highest_profit: Number(sp.highest_profit) || 0,
    unrealized_pnl: Number(sp.unrealized_pnl) || 0,
    is_profit: Boolean(sp.is_profit),
    current_drawdown: Number(sp.current_drawdown) || 0,
    warning_line: sp.warning_line,
    withdrawal_line: sp.withdrawal_line,
    quantity: sp.quantity,
    cost_price: Number(sp.cost_price) || 0,
  }]);

  // 3. 本轮快照真实峰值：以最近一次 quantity=0 清仓边界为界，只统计本轮（避免并入上一轮峰值）
  const [clearedRows] = await conn.execute(
    `SELECT snapshot_date FROM holding_snapshots
     WHERE stock_code = ? AND quantity = 0
     ORDER BY snapshot_date DESC, id DESC LIMIT 1`,
    [targetCode]
  );
  const boundaryDate = clearedRows.length ? clearedRows[0].snapshot_date : null;
  if (boundaryDate) {
    console.log(`最近清仓边界: ${new Date(boundaryDate).toISOString().slice(0, 10)}（本轮由此之后起算）`);
  }
  const [mx] = boundaryDate
    ? await conn.execute(
        `SELECT MAX(CAST(unrealized_pnl AS DECIMAL(14,2))) AS peak
         FROM holding_snapshots WHERE stock_code = ? AND quantity > 0 AND snapshot_date > ?`,
        [targetCode, boundaryDate]
      )
    : await conn.execute(
        `SELECT MAX(CAST(unrealized_pnl AS DECIMAL(14,2))) AS peak
         FROM holding_snapshots WHERE stock_code = ? AND quantity > 0`,
        [targetCode]
      );
  const roundPeak = Number(mx[0]?.peak) || 0;
  console.log(`本轮（清仓后至今）快照真实峰值(quantity>0 MAX pnl) = ${roundPeak}`);

  // 4. 计算正确值
  const currentPnl = Number(sp.unrealized_pnl) || 0;
  const pnlRatio = Number(sp.pnl_ratio) || 0;
  const quantity = Number(sp.quantity) || 0;
  const costPrice = Number(sp.cost_price) || 0;
  const newHighest = round2(roundPeak);
  const useProfitAnchor = newHighest >= profitBuffer;
  const newIsProfit = newHighest > 0 && useProfitAnchor;
  const newWarningLine = useProfitAnchor ? 40 : 6;
  const newWithdrawalLine = useProfitAnchor ? 70 : 10;
  // 当前跌落
  let newDrawdown;
  if (newHighest > 0) {
    newDrawdown = round2(((newHighest - currentPnl) / newHighest) * 100);
  } else {
    newDrawdown = pnlRatio;
  }
  // 警戒/撤离价（每股）：盈利锚点=最高盈利回撤，亏损锚点=成本回撤
  const totalCost = round2(quantity * costPrice);
  let warningPnl, withdrawalPnl;
  if (useProfitAnchor) {
    warningPnl = newHighest * (100 - newWarningLine) / 100;
    withdrawalPnl = newHighest * (100 - newWithdrawalLine) / 100;
  } else {
    warningPnl = -totalCost * newWarningLine / 100;
    withdrawalPnl = -totalCost * newWithdrawalLine / 100;
  }
  const newWarningPrice = quantity > 0 ? round6(costPrice + warningPnl / quantity) : 0;
  const newWithdrawalPrice = quantity > 0 ? round6(costPrice + withdrawalPnl / quantity) : 0;

  console.log(`\n=== 计算后的新值（写库将更新以下） ===`);
  console.table([{
    highest_profit: newHighest,
    is_profit: newIsProfit,
    current_drawdown: round2(newDrawdown),
    warning_line: newWarningLine,
    withdrawal_line: newWithdrawalLine,
    warning_price: newWarningPrice,
    withdrawal_price: newWithdrawalPrice,
  }]);

  if (!applyMode) {
    console.log(`\n⚠ 试运行完成，未写库。确认无误后执行: node scripts/repair-159995-highest.mjs ${targetCode} --apply`);
    await conn.end();
    return;
  }

  // 5. 写库
  await conn.execute(
    `UPDATE stock_pool
     SET highest_profit = ?, is_profit = ?, current_drawdown = ?,
         warning_line = ?, withdrawal_line = ?,
         warning_price = ?, withdrawal_price = ?,
         updated_at = NOW()
     WHERE id = ?`,
    [
      newHighest.toFixed(2),
      newIsProfit ? 1 : 0,
      round2(newDrawdown).toFixed(2),
      String(newWarningLine),
      String(newWithdrawalLine),
      newWarningPrice > 0 ? String(newWarningPrice) : null,
      newWithdrawalPrice > 0 ? String(newWithdrawalPrice) : null,
      sp.id,
    ]
  );

  // 6. 同步校正该股最新 quantity>0 快照的 highest（避免后续从快照恢复时又读到旧值）
  const [latestSnap] = await conn.execute(
    `SELECT id FROM holding_snapshots
     WHERE stock_code = ? AND quantity > 0
     ORDER BY snapshot_date DESC, id DESC LIMIT 1`,
    [targetCode]
  );
  if (latestSnap.length) {
    await conn.execute(
      `UPDATE holding_snapshots SET highest_profit = ? WHERE id = ?`,
      [newHighest.toFixed(2), latestSnap[0].id]
    );
  }
  console.log(`✅ 已写库：${targetCode} highest_profit → ${newHighest.toFixed(2)}`);

  // 7. 回读校验
  const [after] = await conn.execute(
    `SELECT stock_code, highest_profit, is_profit, current_drawdown, warning_line, withdrawal_line
     FROM stock_pool WHERE id = ?`,
    [sp.id]
  );
  console.table(after);

  await conn.end();
}

main().catch((err) => {
  console.error('修复脚本执行失败:', err);
  process.exit(1);
});