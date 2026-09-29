/**
 * 数据修复脚本：按「有效轮次边界」校正被写低的 highest_profit
 *
 * 问题背景：
 *   一次快照上传漏含某股票时，handleUnuploadedStocks 会插入 quantity=0 快照、股池置零、
 *   version+1（推断清仓）；同日又重新上传该股票时（同日覆盖/批次删除使 qty=0 行消失），
 *   calculateProfitMetrics 曾把这条「同日临时 qty=0」当成轮次边界，导致本轮真实峰值
 *   （如 159995 的 714.72）被排除，highest_profit 被写成当前盈亏（148.56→233.82），
 *   而盈亏趋势图按现存边界仍显示完整本轮峰值，造成「盈利创新高」回撤途中误弹。
 *
 * 有效轮次边界（与后端 calculateProfitMetrics / getCurrentRoundStartDate / 前端图表同源）：
 *   参照日 D = 最新一条 quantity>0 快照业务日；
 *   边界 = quantity=0 且 snapshot_date < D 的最近一条（同日 qty=0 不算）。
 *
 * 修复内容：
 *   1. 本轮（边界之后）快照按时间序重算 running peak：hp = max(prevHp, pnl)（初值 0，负值不刷新）；
 *      current_drawdown = hp>0 ? (hp-pnl)/hp*100 : pnl_ratio；与现值不同则更新。
 *   2. stock_pool：highest_profit=本轮峰值；重算 current_drawdown / is_profit /
 *      warning_line / withdrawal_line / warning_price / withdrawal_price（盈利模式 40/70，
 *      亏损模式 6/10，价格按证券类型 ETF/转债 3 位、股票 2 位）。
 *
 * 使用方式：
 *   node scripts/repair-round-highest-profit.mjs                # 全量试运行（仅打印，不写库）
 *   node scripts/repair-round-highest-profit.mjs 159995         # 仅试运行指定股票
 *   node scripts/repair-round-highest-profit.mjs 159995 --apply # 实际写库指定股票
 *   node scripts/repair-round-highest-profit.mjs --all --apply  # 实际写库全部候选
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';

const EPSILON = 0.01;
const PROFIT_BUFFER_DEFAULT = 100;
const DEFAULT_PROFIT_LINES = { warningLine: 40, withdrawalLine: 70 };
const DEFAULT_LOSS_LINES = { warningLine: 6, withdrawalLine: 10 };

/** mysql2 DATE 列按 UTC 解释，统一用本地日历日（Asia/Shanghai）转 YYYY-MM-DD 字符串做日历日比较 */
function toDateStr(v) {
  if (v == null) return null;
  if (v instanceof Date) {
    const y = v.getFullYear();
    const m = String(v.getMonth() + 1).padStart(2, '0');
    const d = String(v.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  return String(v).slice(0, 10);
}

/** ETF/LOF/封基/转债代码保留 3 位小数，其余股票 2 位（与后端 roundPriceByType 口径一致） */
function priceDigits(code) {
  const c = String(code);
  return /^(11|12|15|16|18|50|51|52|56|58)/.test(c) ? 3 : 2;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

async function readProfitBuffer(conn) {
  const [rows] = await conn.execute(
    `SELECT config_value FROM sys_configs
     WHERE config_key = 'profit_buffer_threshold' AND enabled = 1 AND deleted_at IS NULL LIMIT 1`
  );
  const parsed = parseFloat(rows[0]?.config_value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : PROFIT_BUFFER_DEFAULT;
}

/** 解析 pullback_line 字典（dict_value 形如 '40_70'），失败回退默认 */
async function readLines(conn, dictType, fallback) {
  try {
    const [rows] = await conn.execute(
      `SELECT dict_value FROM data_dicts WHERE dict_type=? AND enabled=1 AND dict_value LIKE '%\\_%' ORDER BY sort ASC LIMIT 1`,
      [dictType]
    );
    const v = rows[0]?.dict_value;
    if (typeof v === 'string' && v.includes('_')) {
      const [w, wd] = v.split('_').map(Number);
      if (Number.isFinite(w) && Number.isFinite(wd)) return { warningLine: w, withdrawalLine: wd };
    }
  } catch { /* 字典表/数据异常时用默认值 */ }
  return fallback;
}

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const all = args.includes('--all');
  const codeArg = args.find(a => /^\d{6}$/.test(a));

  console.log(`\n========== 本轮最高盈利校正（有效边界口径） ==========`);
  console.log(`模式: ${apply ? '★ 实际写库' : '○ 试运行（不写库，加 --apply 后才会写库）'}`);
  console.log(`范围: ${codeArg ? `仅 ${codeArg}` : all ? '全部候选（--all）' : '全量扫描候选'}\n`);

  const conn = await mysql.createConnection(process.env.DATABASE_URL);
  const profitBuffer = await readProfitBuffer(conn);
  const profitLines = await readLines(conn, 'pullback_line', DEFAULT_PROFIT_LINES);
  const lossLines = await readLines(conn, 'pullback_line_loss', DEFAULT_LOSS_LINES);
  console.log(`配置: profit_buffer=${profitBuffer}, 盈利线=${profitLines.warningLine}/${profitLines.withdrawalLine}, 亏损线=${lossLines.warningLine}/${lossLines.withdrawalLine}\n`);

  // 目标股票：stock_pool 中当前仍持有（quantity>0）的股票
  const [pools] = await conn.execute(
    `SELECT user_id, stock_code, stock_name, quantity, cost_price, latest_price,
            unrealized_pnl, pnl_ratio, highest_profit, current_drawdown,
            warning_line, withdrawal_line, warning_price, withdrawal_price, is_profit
     FROM stock_pool
     WHERE deleted_at IS NULL AND quantity > 0
       ${codeArg ? 'AND stock_code = ?' : ''}
     ORDER BY user_id, stock_code`,
    codeArg ? [codeArg] : []
  );

  const fixes = [];
  for (const p of pools) {
    const uid = p.user_id;
    const code = p.stock_code;

    // 参照日：最新正持仓快照业务日
    const [latestRows] = await conn.execute(
      `SELECT snapshot_date FROM holding_snapshots
       WHERE user_id=? AND stock_code=? AND quantity > 0
       ORDER BY snapshot_date DESC, id DESC LIMIT 1`,
      [uid, code]
    );
    if (latestRows.length === 0) continue;
    const refDate = toDateStr(latestRows[0].snapshot_date);

    // 有效边界：严格早于参照日的最近 qty=0
    const [boundaryRows] = await conn.execute(
      `SELECT snapshot_date FROM holding_snapshots
       WHERE user_id=? AND stock_code=? AND quantity = 0 AND CAST(snapshot_date AS CHAR) < ?
       ORDER BY snapshot_date DESC, id DESC LIMIT 1`,
      [uid, code, refDate]
    );
    const boundaryDate = boundaryRows.length ? toDateStr(boundaryRows[0].snapshot_date) : null;

    // 本轮全部正持仓快照（日历日升序、id 升序）
    const [roundRows] = await conn.execute(
      `SELECT id, CAST(snapshot_date AS CHAR) AS d, quantity, unrealized_pnl, pnl_ratio,
              highest_profit, current_drawdown
       FROM holding_snapshots
       WHERE user_id=? AND stock_code=? AND quantity > 0
         ${boundaryDate ? 'AND CAST(snapshot_date AS CHAR) > ?' : ''}
       ORDER BY snapshot_date ASC, id ASC`,
      boundaryDate ? [uid, code, boundaryDate] : [uid, code]
    );
    if (roundRows.length === 0) continue;

    // running peak 重算（初值 0，负值不刷新峰值）
    let runningPeak = 0;
    const snapFixes = [];
    let roundPeak = 0;
    for (const r of roundRows) {
      const pnl = Number(r.unrealized_pnl) || 0;
      runningPeak = Math.max(runningPeak, pnl);
      roundPeak = Math.max(roundPeak, pnl);
      const correctHp = round2(runningPeak);
      const correctDd = correctHp > 0
        ? round2(((correctHp - pnl) / correctHp) * 100)
        : (Number(r.pnl_ratio) || 0);
      const oldHp = Number(r.highest_profit) || 0;
      const oldDd = Number(r.current_drawdown) || 0;
      if (Math.abs(oldHp - correctHp) > EPSILON || Math.abs(oldDd - correctDd) > EPSILON) {
        snapFixes.push({ id: r.id, d: String(r.d).slice(0, 10), pnl, oldHp, hp: correctHp, oldDd, dd: correctDd });
      }
    }

    const oldPoolHp = Number(p.highest_profit) || 0;
    if (Math.abs(oldPoolHp - roundPeak) <= EPSILON && snapFixes.length === 0) continue; // 无差异

    // 股池派生字段重算（以当前股池 pnl/cost/qty 为准）
    const curPnl = Number(p.unrealized_pnl) || 0;
    const curRatio = Number(p.pnl_ratio) || 0;
    const cost = Number(p.cost_price) || 0;
    const qty = Number(p.quantity) || 0;
    const useProfit = roundPeak >= profitBuffer;
    const lines = useProfit ? profitLines : lossLines;
    const newIsProfit = roundPeak > 0 && useProfit ? 1 : 0;
    const newDd = roundPeak > 0 ? round2(((roundPeak - curPnl) / roundPeak) * 100) : curRatio;
    const digits = priceDigits(code);
    let newWarnPrice = null;
    let newWdPrice = null;
    if (cost > 0 && qty > 0) {
      if (useProfit) {
        // 盈利模式：warningPnl = hp × (100-line)/100；price = cost + pnl/qty
        const warnPnl = roundPeak * (100 - lines.warningLine) / 100;
        const wdPnl = roundPeak * (100 - lines.withdrawalLine) / 100;
        newWarnPrice = Number((cost + warnPnl / qty).toFixed(digits));
        newWdPrice = Number((cost + wdPnl / qty).toFixed(digits));
      } else {
        // 亏损模式：warningPnl = -cost*qty × line/100
        const totalCost = cost * qty;
        newWarnPrice = Number((cost + (-totalCost * lines.warningLine / 100) / qty).toFixed(digits));
        newWdPrice = Number((cost + (-totalCost * lines.withdrawalLine / 100) / qty).toFixed(digits));
      }
    }

    fixes.push({
      uid, code, name: p.stock_name, boundaryDate, roundPoints: roundRows.length,
      oldPoolHp, roundPeak, curPnl,
      poolPatch: {
        highestProfit: round2(roundPeak),
        isProfit: newIsProfit,
        currentDrawdown: newDd,
        warningLine: lines.warningLine,
        withdrawalLine: lines.withdrawalLine,
        warningPrice: newWarnPrice,
        withdrawalPrice: newWdPrice,
      },
      snapFixes,
    });
  }

  // ========== 打印 ==========
  console.log(`========== 待修复股票 ${fixes.length} 只 ==========`);
  for (const f of fixes) {
    console.log(
      `\n● [user ${f.uid}] ${f.code} ${f.name || ''}｜边界=${f.boundaryDate || '(无，首轮)'}｜本轮点数=${f.roundPoints}\n` +
      `  stock_pool highest: ${f.oldPoolHp} → ${f.roundPeak}（当前盈亏 ${f.curPnl}，回撤→${f.poolPatch.currentDrawdown}%，` +
      `is_profit=${f.poolPatch.isProfit}，线=${f.poolPatch.warningLine}/${f.poolPatch.withdrawalLine}，` +
      `警戒价→${f.poolPatch.warningPrice}，撤离价→${f.poolPatch.withdrawalPrice}）`
    );
    if (f.snapFixes.length) {
      console.table(f.snapFixes.map(s => ({
        id: s.id, 日期: s.d, pnl: s.pnl, 旧hp: s.oldHp, 新hp: s.hp, 旧回撤: s.oldDd, 新回撤: s.dd,
      })));
    }
  }

  if (!apply) {
    console.log(`\n⚠ 试运行完成，未写库。写库方式：\n` +
      `  指定股票：node scripts/repair-round-highest-profit.mjs <code> --apply\n` +
      `  全部候选：node scripts/repair-round-highest-profit.mjs --all --apply`);
    await conn.end();
    return;
  }

  // ========== 写库 ==========
  const targets = codeArg ? fixes.filter(f => f.code === codeArg) : all ? fixes : [];
  if (targets.length === 0) {
    console.log('\n未指定可写目标（需 <code> --apply 或 --all --apply），未写库。');
    await conn.end();
    return;
  }

  console.log(`\n========== 开始写库（${targets.length} 只） ==========`);
  for (const f of targets) {
    for (const s of f.snapFixes) {
      await conn.execute(
        `UPDATE holding_snapshots SET highest_profit=?, current_drawdown=? WHERE id=?`,
        [s.hp.toFixed(2), s.dd.toFixed(2), s.id]
      );
    }
    const p = f.poolPatch;
    await conn.execute(
      `UPDATE stock_pool
       SET highest_profit=?, is_profit=?, current_drawdown=?,
           warning_line=?, withdrawal_line=?, warning_price=?, withdrawal_price=?,
           updated_at=NOW()
       WHERE user_id=? AND stock_code=? AND deleted_at IS NULL`,
      [
        p.highestProfit.toFixed(2), p.isProfit, p.currentDrawdown.toFixed(2),
        p.warningLine.toFixed(2), p.withdrawalLine.toFixed(2),
        p.warningPrice == null ? null : String(p.warningPrice),
        p.withdrawalPrice == null ? null : String(p.withdrawalPrice),
        f.uid, f.code,
      ]
    );
    console.log(`✅ ${f.code}: stock_pool highest=${p.highestProfit}，快照校正 ${f.snapFixes.length} 行`);
  }
  console.log('\n全部完成。');
  await conn.end();
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
