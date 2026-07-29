/**
 * 数据修复脚本：修正 highest_profit 被 CSV 列顺序错误污染的历史数据
 *
 * 问题背景：
 *   2026-07-28 22:39:24 上传快照时，mdParser.ts 的 CSV 分支列顺序错误
 *   （costPrice | latestPrice 而非 latestPrice | costPrice），
 *   导致 latestPrice/costPrice 被交换，unrealizedPnl 被计算为正值（|实际盈亏|），
 *   highestProfit 被错误更新为 |unrealizedPnl|。
 *   mdParser.ts 已修复，但 holding_snapshots 和 stock_pool 中的脏数据未回滚。
 *
 * 修复逻辑（仅修复被 CSV 列顺序错误污染的记录）：
 *   1. 查询所有 holding_snapshots，按 stock_code, snapshot_date, id 排序
 *   2. 对每只股票，按时间顺序遍历快照
 *   3. 识别脏数据特征：highest_profit ≈ |unrealized_pnl| 且 unrealized_pnl < 0
 *      （CSV列顺序错误导致 pnl 被计算为正值，highestProfit 被设为 |pnl|）
 *   4. 对脏数据记录，正确 highestProfit = 前一条快照的 highestProfit
 *      （因为当前 pnl 为负值，不应更新历史最高盈利）
 *   5. 修复 holding_snapshots.highest_profit 和 current_drawdown
 *   6. 修复 stock_pool.highest_profit、is_profit、current_drawdown
 *
 * 使用方式：
 *   node scripts/fix-highest-profit.mjs            # 试运行（仅打印，不写库）
 *   node scripts/fix-highest-profit.mjs --apply     # 实际写库
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';

// ============== 配置 ==============
const PROFIT_BUFFER_DEFAULT = 100;
const EPSILON = 0.01; // 浮点数比较阈值

// ============== 工具函数 ==============

/**
 * 读取缓冲区阈值配置
 */
async function readProfitBuffer(conn) {
  const [rows] = await conn.execute(
    `SELECT config_value FROM sys_configs
     WHERE config_key = 'profit_buffer_threshold' AND enabled = 1 AND deleted_at IS NULL
     LIMIT 1`
  );
  const v = rows[0]?.config_value;
  const parsed = v !== undefined ? parseFloat(v) : NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : PROFIT_BUFFER_DEFAULT;
}

/**
 * 重新计算 currentDrawdown
 * 与 snapshot.service.ts 第 711-717 行逻辑一致
 */
function calcCurrentDrawdown(highestProfit, unrealizedPnl, pnlRatio) {
  if (highestProfit > 0) {
    return Math.round(((highestProfit - unrealizedPnl) / highestProfit) * 10000) / 100;
  }
  // 最高盈利为 0 或负数时，直接用当前亏损的绝对值（盈亏率）
  return Number(pnlRatio) || 0;
}

// ============== 主流程 ==============

async function main() {
  const applyMode = process.argv.includes('--apply');
  console.log(`\n========== 修复 highest_profit 脏数据 ==========`);
  console.log(`模式: ${applyMode ? '★ 实际写库' : '○ 试运行（不写库，加 --apply 参数后才会写库）'}\n`);

  const conn = await mysql.createConnection(
    process.env.DATABASE_URL || 'mysql://root:password@localhost:3306/stock_sms'
  );
  console.log('已连接到数据库');

  // 1. 读取配置
  const profitBuffer = await readProfitBuffer(conn);
  console.log(`配置: 缓冲区阈值 profit_buffer_threshold = ${profitBuffer}\n`);

  // 2. 查询所有 holding_snapshots，按 stock_code, snapshot_date, id 排序
  const [snapshots] = await conn.execute(
    `SELECT id, stock_code, stock_name, snapshot_date, quantity,
            latest_price, cost_price, unrealized_pnl, pnl_ratio,
            highest_profit, current_drawdown
     FROM holding_snapshots
     ORDER BY stock_code ASC, snapshot_date ASC, id ASC`
  );
  console.log(`共查询到 ${snapshots.length} 条快照记录\n`);

  // 3. 按股票分组，重新计算每条快照的正确 highestProfit
  const stockGroups = new Map();
  for (const snap of snapshots) {
    const code = snap.stock_code;
    if (!stockGroups.has(code)) {
      stockGroups.set(code, []);
    }
    stockGroups.get(code).push(snap);
  }

  const snapshotFixes = []; // 待修复的 holding_snapshots 记录
  const stockPoolFixes = []; // 待修复的 stock_pool 记录（每只股票最新快照）
  const stats = { totalStocks: 0, totalSnapshots: 0, errorSnapshots: 0, fixedSnapshots: 0 };

  for (const [stockCode, snaps] of stockGroups) {
    stats.totalStocks++;
    stats.totalSnapshots += snaps.length;

    let prevHp = 0; // 前一条快照的 highestProfit（用于修复脏数据）
    let latestCorrectHp = 0; // 最新快照的正确 highestProfit（用于修复 stock_pool）

    for (let i = 0; i < snaps.length; i++) {
      const snap = snaps[i];
      const unrealizedPnl = Number(snap.unrealized_pnl) || 0;
      const pnlRatio = Number(snap.pnl_ratio) || 0;
      const currentHp = Number(snap.highest_profit) || 0;

      // 识别脏数据：highest_profit ≈ |unrealized_pnl| 且 unrealized_pnl < 0
      // （CSV列顺序错误导致 pnl 被计算为正值，highestProfit 被设为 |pnl|）
      const isDirty =
        unrealizedPnl < 0 &&
        Math.abs(currentHp - Math.abs(unrealizedPnl)) < EPSILON &&
        currentHp > 0;

      // 正确的 highestProfit
      let correctHp;
      if (isDirty) {
        // 脏数据：修复为前一条快照的 highestProfit
        // （当前 pnl 为负值，不应更新历史最高盈利）
        correctHp = i === 0 ? 0 : prevHp;
      } else {
        // 正常数据：保持当前值
        correctHp = currentHp;
      }

      correctHp = Math.round(correctHp * 100) / 100;
      latestCorrectHp = correctHp;

      // 检查是否需要修复
      if (isDirty) {
        stats.errorSnapshots++;
        const correctDrawdown = calcCurrentDrawdown(correctHp, unrealizedPnl, pnlRatio);
        const currentDrawdown = Number(snap.current_drawdown) || 0;

        snapshotFixes.push({
          id: snap.id,
          stockCode,
          stockName: snap.stock_name,
          snapshotDate: snap.snapshot_date,
          unrealizedPnl,
          oldHp: currentHp,
          newHp: correctHp,
          oldDrawdown: currentDrawdown,
          newDrawdown: correctDrawdown,
        });
      }

      // 更新 prevHp（使用修复后的值）
      prevHp = correctHp;
    }

    // 收集 stock_pool 修复数据（基于最新快照的正确 highestProfit）
    const latestSnap = snaps[snaps.length - 1];
    const latestPnl = Number(latestSnap.unrealized_pnl) || 0;
    const latestPnlRatio = Number(latestSnap.pnl_ratio) || 0;
    const correctIsProfit = latestCorrectHp > 0 && latestCorrectHp >= profitBuffer;
    const correctDrawdown = calcCurrentDrawdown(latestCorrectHp, latestPnl, latestPnlRatio);

    stockPoolFixes.push({
      stockCode,
      stockName: latestSnap.stock_name,
      newHp: latestCorrectHp,
      newIsProfit: correctIsProfit,
      newDrawdown: correctDrawdown,
      latestPnl,
    });
  }

  // 4. 打印 holding_snapshots 修复明细
  console.log(`========== holding_snapshots 修复明细 ==========`);
  console.log(`发现 ${stats.errorSnapshots} 条快照的 highest_profit 需要修复\n`);

  if (snapshotFixes.length > 0) {
    console.table(
      snapshotFixes.map((f) => ({
        ID: f.id,
        股票代码: f.stockCode,
        股票名称: f.stockName,
        快照日期: new Date(f.snapshotDate).toISOString().slice(0, 10),
        盈亏: f.unrealizedPnl,
        旧hp: f.oldHp,
        新hp: f.newHp,
        旧跌落: f.oldDrawdown,
        新跌落: f.newDrawdown,
      }))
    );
  }

  // 5. 查询 stock_pool 当前值，对比修复前后
  console.log(`\n========== stock_pool 修复明细 ==========`);
  const [stockPoolRows] = await conn.execute(
    `SELECT id, stock_code, stock_name, highest_profit, is_profit, current_drawdown, unrealized_pnl
     FROM stock_pool
     WHERE deleted_at IS NULL
     ORDER BY stock_code ASC`
  );

  const stockPoolChanges = [];
  for (const fix of stockPoolFixes) {
    const sp = stockPoolRows.find((r) => r.stock_code === fix.stockCode);
    if (!sp) continue;

    const oldHp = Number(sp.highest_profit) || 0;
    const oldIsProfit = Boolean(sp.is_profit);
    const oldDrawdown = Number(sp.current_drawdown) || 0;

    const hpChanged = Math.abs(oldHp - fix.newHp) > EPSILON;
    const isProfitChanged = oldIsProfit !== fix.newIsProfit;
    const drawdownChanged = Math.abs(oldDrawdown - fix.newDrawdown) > EPSILON;

    if (hpChanged || isProfitChanged || drawdownChanged) {
      stockPoolChanges.push({
        id: sp.id,
        stockCode: fix.stockCode,
        stockName: fix.stockName,
        oldHp,
        newHp: fix.newHp,
        oldIsProfit,
        newIsProfit: fix.newIsProfit,
        oldDrawdown,
        newDrawdown: fix.newDrawdown,
        pnl: fix.latestPnl,
      });
    }
  }

  console.log(`发现 ${stockPoolChanges.length} 只股票的 stock_pool 需要修复\n`);
  if (stockPoolChanges.length > 0) {
    console.table(
      stockPoolChanges.map((c) => ({
        股票代码: c.stockCode,
        股票名称: c.stockName,
        旧hp: c.oldHp,
        新hp: c.newHp,
        旧isProfit: c.oldIsProfit ? '是' : '否',
        新isProfit: c.newIsProfit ? '是' : '否',
        旧跌落: c.oldDrawdown,
        新跌落: c.newDrawdown,
        当前盈亏: c.pnl,
      }))
    );
  }

  // 6. 执行写库
  if (!applyMode) {
    console.log(`\n========== 统计 ==========`);
    console.log(`  总股票数: ${stats.totalStocks}`);
    console.log(`  总快照数: ${stats.totalSnapshots}`);
    console.log(`  错误快照数: ${stats.errorSnapshots}`);
    console.log(`  stock_pool 待修复: ${stockPoolChanges.length} 只`);
    console.log(`\n⚠ 当前为试运行模式，未写库。如需实际写库，请执行: node scripts/fix-highest-profit.mjs --apply`);
  } else {
    console.log(`\n========== 开始写库 ==========`);

    // 6a. 修复 holding_snapshots
    for (const fix of snapshotFixes) {
      await conn.execute(
        `UPDATE holding_snapshots
         SET highest_profit = ?, current_drawdown = ?
         WHERE id = ?`,
        [fix.newHp.toFixed(2), fix.newDrawdown.toFixed(2), fix.id]
      );
    }
    console.log(`✅ 已修复 ${snapshotFixes.length} 条 holding_snapshots 记录`);

    // 6b. 修复 stock_pool
    for (const change of stockPoolChanges) {
      await conn.execute(
        `UPDATE stock_pool
         SET highest_profit = ?, is_profit = ?, current_drawdown = ?, updated_at = NOW()
         WHERE id = ?`,
        [change.newHp.toFixed(2), change.newIsProfit ? 1 : 0, change.newDrawdown.toFixed(2), change.id]
      );
    }
    console.log(`✅ 已修复 ${stockPoolChanges.length} 条 stock_pool 记录`);

    console.log(`\n========== 写库完成 ==========`);
    console.log(`  修复 holding_snapshots: ${snapshotFixes.length} 条`);
    console.log(`  修复 stock_pool: ${stockPoolChanges.length} 条`);
  }

  await conn.end();
}

main().catch((err) => {
  console.error('修复脚本执行失败:', err);
  process.exit(1);
});
