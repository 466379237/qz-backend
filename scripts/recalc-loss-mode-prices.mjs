/**
 * 数据回填脚本：按"盈利/亏损模式"重算所有股票的警戒线/撤离线/警戒价格/撤离价格
 *
 * 业务规则：
 *   1. 读取 sys_configs.profit_buffer_threshold（默认 100 元）作为缓冲区阈值
 *   2. 对每只股票判定模式：
 *      - highestProfit >= profitBuffer  → 盈利模式（pullback_line 字典，默认 40_70）
 *      - highestProfit <  profitBuffer  → 亏损模式（pullback_line_loss 字典，默认 6_10）
 *   3. 按模式读取对应字典默认套餐
 *   4. 重新计算 warningLine / withdrawalLine / warningPrice / withdrawalPrice
 *      - 盈利逻辑：warningPnl = highestProfit × (100 - warningLine) / 100
 *      - 亏损逻辑：warningPnl = -totalCost × warningLine / 100
 *      - warningPrice = costPrice + warningPnl / quantity
 *   5. 同步更新：
 *      - stock_pool 表（最新状态）
 *      - holding_snapshots 表（最新一条快照）
 *
 * 使用方式：
 *   node scripts/recalc-loss-mode-prices.mjs            # 试运行（仅打印，不写库）
 *   node scripts/recalc-loss-mode-prices.mjs --apply     # 实际写库
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';

// ============== 配置 ==============
const PROFIT_BUFFER_DEFAULT = 100;
const PULLBACK_LINE_DEFAULT = { warning: 40, withdrawal: 70 };     // 盈利模式默认
const PULLBACK_LINE_LOSS_DEFAULT = { warning: 6, withdrawal: 10 }; // 亏损模式默认

// ============== 工具函数 ==============

/**
 * 从 data_dicts 表读取指定 dictKey 的第一个启用 ITEM，解析 "warning_withdrawal" 格式
 * 字典缺失或格式异常时返回 fallback
 */
async function readPullbackDict(conn, dictKey, fallback) {
  const [rows] = await conn.execute(
    `SELECT dict_value FROM data_dicts
     WHERE dict_key = ? AND dict_row_type = 'ITEM' AND enabled = 1 AND deleted_at IS NULL
     ORDER BY sort ASC LIMIT 1`,
    [dictKey]
  );
  const value = rows[0]?.dict_value;
  if (!value) {
    console.warn(`  [字典缺失] dict_key='${dictKey}'，使用默认值 ${fallback.warning}_${fallback.withdrawal}`);
    return { ...fallback };
  }
  const parts = value.split('_');
  const warning = Number(parts[0]);
  const withdrawal = Number(parts[1]);
  if (!Number.isFinite(warning) || !Number.isFinite(withdrawal)) {
    console.warn(`  [字典格式错误] dict_key='${dictKey}', value='${value}'，使用默认值`);
    return { ...fallback };
  }
  return { warning, withdrawal };
}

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
 * 按模式计算警戒/撤离价格
 * 返回 { warningPrice, withdrawalPrice }
 */
function calcPrices(mode, quantity, costPrice, totalCost, highestProfit, lines) {
  let warningPnl, withdrawalPnl;
  if (mode === 'profit') {
    // 盈利逻辑：从最高盈利回撤
    warningPnl = highestProfit * (100 - lines.warning) / 100;
    withdrawalPnl = highestProfit * (100 - lines.withdrawal) / 100;
  } else {
    // 亏损逻辑：从成本回撤（亏损 line% 的成本）
    warningPnl = -totalCost * lines.warning / 100;
    withdrawalPnl = -totalCost * lines.withdrawal / 100;
  }
  if (quantity > 0) {
    return {
      warningPrice: Math.round((costPrice + warningPnl / quantity) * 1000) / 1000,
      withdrawalPrice: Math.round((costPrice + withdrawalPnl / quantity) * 1000) / 1000,
    };
  }
  return { warningPrice: 0, withdrawalPrice: 0 };
}

// ============== 主流程 ==============

async function main() {
  const applyMode = process.argv.includes('--apply');
  console.log(`\n========== 重新计算警戒/撤离线 ==========`);
  console.log(`模式: ${applyMode ? '★ 实际写库' : '○ 试运行（不写库，加 --apply 参数后才会写库）'}\n`);

  const conn = await mysql.createConnection(process.env.DATABASE_URL || 'mysql://root:password@localhost:3306/stock_sms');
  console.log('已连接到数据库');

  // 1. 读取配置和字典
  const profitBuffer = await readProfitBuffer(conn);
  const profitDict = await readPullbackDict(conn, 'pullback_line', PULLBACK_LINE_DEFAULT);
  const lossDict = await readPullbackDict(conn, 'pullback_line_loss', PULLBACK_LINE_LOSS_DEFAULT);
  console.log(`\n配置:`);
  console.log(`  缓冲区阈值 profit_buffer_threshold = ${profitBuffer}`);
  console.log(`  盈利模式字典 pullback_line        = ${profitDict.warning}_${profitDict.withdrawal}`);
  console.log(`  亏损模式字典 pullback_line_loss   = ${lossDict.warning}_${lossDict.withdrawal}\n`);

  // 2. 查询所有有效股票（持仓数 > 0）
  const [stocks] = await conn.execute(
    `SELECT id, stock_code, stock_name, quantity, cost_price, latest_price,
            highest_profit, warning_line, withdrawal_line, warning_price, withdrawal_price, is_profit
     FROM stock_pool
     WHERE deleted_at IS NULL AND quantity > 0
     ORDER BY stock_code ASC`
  );
  console.log(`找到 ${stocks.length} 只持仓股票待重算\n`);

  const stats = { profitMode: 0, lossMode: 0, updated: 0, skipped: 0 };
  const results = [];

  for (const stock of stocks) {
    const stockCode = stock.stock_code;
    const stockName = stock.stock_name;
    const quantity = Number(stock.quantity);
    const costPrice = Number(stock.cost_price) || 0;
    const totalCost = Math.round(quantity * costPrice * 100) / 100;
    const highestProfit = Number(stock.highest_profit) || 0;

    // 3. 判定模式
    const useProfitAnchor = highestProfit >= profitBuffer;
    // 是否盈利：highestProfit >= profitBuffer 且 highestProfit > 0
    const isProfit = highestProfit > 0 && useProfitAnchor;
    const mode = useProfitAnchor ? 'profit' : 'loss';
    const lines = useProfitAnchor ? profitDict : lossDict;
    if (useProfitAnchor) stats.profitMode++;
    else stats.lossMode++;

    // 4. 计算警戒/撤离价格
    const { warningPrice, withdrawalPrice } = calcPrices(
      mode, quantity, costPrice, totalCost, highestProfit, lines
    );

    // 5. 比较是否有变化
    const oldWarningLine = Number(stock.warning_line)?.toFixed(2);
    const oldWithdrawalLine = Number(stock.withdrawal_line)?.toFixed(2);
    const oldIsProfit = Boolean(stock.is_profit);
    const newWarningLine = lines.warning.toFixed(2);
    const newWithdrawalLine = lines.withdrawal.toFixed(2);
    const changed =
      oldWarningLine !== newWarningLine ||
      oldWithdrawalLine !== newWithdrawalLine ||
      oldIsProfit !== isProfit;

    results.push({
      stockCode,
      stockName,
      mode: useProfitAnchor ? '盈利' : '亏损',
      highestProfit: highestProfit.toFixed(2),
      isProfit: isProfit ? '是' : '否',
      oldLines: `${oldWarningLine}/${oldWithdrawalLine}`,
      newLines: `${newWarningLine}/${newWithdrawalLine}`,
      oldPrices: `${Number(stock.warning_price).toFixed(3)}/${Number(stock.withdrawal_price).toFixed(3)}`,
      newPrices: `${warningPrice.toFixed(3)}/${withdrawalPrice.toFixed(3)}`,
      changed,
    });

    if (!changed) {
      stats.skipped++;
      continue;
    }

    if (applyMode) {
      // 6a. 更新 stock_pool（含 is_profit）
      await conn.execute(
        `UPDATE stock_pool
         SET warning_line = ?, withdrawal_line = ?,
             warning_price = ?, withdrawal_price = ?,
             is_profit = ?,
             updated_at = NOW()
         WHERE id = ?`,
        [newWarningLine, newWithdrawalLine, warningPrice.toFixed(3), withdrawalPrice.toFixed(3), isProfit ? 1 : 0, stock.id]
      );

      // 6b. 同步更新该股票最新一条 holding_snapshots（保持与 stock_pool 一致）
      await conn.execute(
        `UPDATE holding_snapshots hs
         JOIN (
           SELECT id FROM holding_snapshots
           WHERE stock_code = ?
           ORDER BY snapshot_date DESC LIMIT 1
         ) latest ON hs.id = latest.id
         SET hs.warning_line = ?,
             hs.withdrawal_line = ?,
             hs.warning_price = ?,
             hs.withdrawal_price = ?`,
        [stockCode, newWarningLine, newWithdrawalLine, warningPrice.toFixed(3), withdrawalPrice.toFixed(3)]
      );
    }
    stats.updated++;
  }

  // 7. 打印结果表
  console.log('========== 重算结果 ==========');
  console.table(results.map(r => ({
    股票代码: r.stockCode,
    股票名称: r.stockName,
    模式: r.mode,
    最高盈利: r.highestProfit,
    是否盈利: r.isProfit,
    旧线: r.oldLines,
    新线: r.newLines,
    旧价格: r.oldPrices,
    新价格: r.newPrices,
    是否变化: r.changed ? '是' : '否',
  })));

  console.log(`\n========== 统计 ==========`);
  console.log(`  盈利模式股票: ${stats.profitMode} 只`);
  console.log(`  亏损模式股票: ${stats.lossMode} 只`);
  console.log(`  需要更新: ${stats.updated} 只`);
  console.log(`  无需更新: ${stats.skipped} 只`);
  if (!applyMode) {
    console.log(`\n⚠ 当前为试运行模式，未写库。如需实际写库，请执行: node scripts/recalc-loss-mode-prices.mjs --apply`);
  } else {
    console.log(`\n✅ 已完成 ${stats.updated} 只股票的写入（stock_pool + 最新 holding_snapshots）`);
  }

  await conn.end();
}

main().catch(err => {
  console.error('回填脚本执行失败:', err);
  process.exit(1);
});
