/**
 * 存量持仓数量批量转基数（一次性脚本）
 *
 * 口径（与用户确认）：
 * - 数据源：stock_pool.quantity > 0 且未删除（与持股数量接口、买入计划检测同源）；
 * - 只补缺失：已有有效基数（status='SET'）的股票保持原样，BROKEN 视为缺失并复活；
 * - 所有用户、所有证券类型；
 * - 基数数量与基数余额都取当前持仓数量，来源 MANUAL，生效日=脚本运行当天。
 *
 * 使用：
 *   node scripts/backfill-stock-baselines.mjs           # 试运行（默认，不写库）
 *   node scripts/backfill-stock-baselines.mjs --apply   # 实际写库
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';

const NOTE = '存量持仓批量转基数';
const NOTE_MAX_LENGTH = 255;

function formatDateKey(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 目标时间为「用户 × 标的」；出现重复股池行时取 id 最大的一条（业务代码默认唯一） */
function dedupeByUserStock(rows) {
  const map = new Map();
  const duplicates = [];
  for (const row of rows) {
    const key = `${row.user_id}::${row.stock_code}`;
    const exist = map.get(key);
    if (!exist) {
      map.set(key, row);
      continue;
    }
    duplicates.push(key);
    if (Number(row.id) > Number(exist.id)) map.set(key, row);
  }
  return { uniqueRows: [...map.values()], duplicates };
}

function buildNote(previousStatus) {
  const text = previousStatus && previousStatus !== 'SET'
    ? `${NOTE}（原状态 ${previousStatus}）`
    : NOTE;
  return text.slice(0, NOTE_MAX_LENGTH);
}

async function main() {
  const applyMode = process.argv.includes('--apply');
  const today = formatDateKey();
  console.log('\n========== 存量持仓批量转基数 ==========');
  console.log(`模式: ${applyMode ? '★ 实际写库' : '○ 试运行（加 --apply 才会写库）'}`);
  console.log(`基数生效日: ${today}\n`);

  const conn = await mysql.createConnection(
    process.env.DATABASE_URL || 'mysql://root:password@localhost:3306/stock_sms'
  );

  try {
    // 分表查询再在内存合并：避免 stock_pool 与 stock_baselines 的 stock_code 列排序规则不一致导致 JOIN 报错
    const [heldRows] = await conn.execute(
      `SELECT sp.id, sp.user_id, sp.stock_code, sp.stock_name, sp.security_type, sp.quantity
       FROM stock_pool sp
       WHERE sp.deleted_at IS NULL
         AND sp.quantity > 0
       ORDER BY sp.user_id, sp.stock_code, sp.id`
    );

    const [baselineRows] = await conn.execute(
      `SELECT id, user_id, stock_code, status FROM stock_baselines`
    );
    const baselineMap = new Map(
      baselineRows.map((row) => [`${row.user_id}::${row.stock_code}`, row])
    );
    const mergedRows = heldRows.map((row) => {
      const baseline = baselineMap.get(`${row.user_id}::${row.stock_code}`);
      return {
        ...row,
        baseline_id: baseline?.id ?? null,
        baseline_status: baseline?.status ?? null,
      };
    });

    const { uniqueRows, duplicates } = dedupeByUserStock(mergedRows);
    for (const key of duplicates) {
      console.warn(`⚠ 股池存在重复持仓行，已取 id 最大的一条: ${key}`);
    }

    // 未完成做T只做告警：当前持仓已包含做T影响，按用户要求仍直接取当前持仓数量
    const [dotRows] = await conn.execute(
      `SELECT user_id, stock_code
       FROM intraday_t_records
       WHERE deleted_at IS NULL
         AND baseline_converted_at IS NULL
         AND status IN ('OPEN', 'PARTIAL')
       GROUP BY user_id, stock_code`
    );
    const dotSet = new Set(dotRows.map((row) => `${row.user_id}::${row.stock_code}`));

    const skipped = [];
    const toInsert = [];
    const toRevive = [];
    for (const row of uniqueRows) {
      if (row.baseline_id && row.baseline_status === 'SET') {
        skipped.push(row);
        continue;
      }
      const key = `${row.user_id}::${row.stock_code}`;
      const item = { ...row, hasOpenDot: dotSet.has(key) };
      if (row.baseline_id) toRevive.push(item);
      else toInsert.push(item);
    }

    const pending = [...toInsert, ...toRevive];
    const dotWarnings = pending.filter((item) => item.hasOpenDot);

    console.log(`持仓标的（去重后）: ${uniqueRows.length}`);
    console.log(`已有有效基数跳过: ${skipped.length}`);
    console.log(`待新增基数: ${toInsert.length}`);
    console.log(`待复活基数（BROKEN 等）: ${toRevive.length}`);
    console.log(`存在未完成做T（仅告警）: ${dotWarnings.length}`);

    const sample = pending.slice(0, 20);
    if (sample.length > 0) {
      console.log('\n---------- 待写入样例 ----------');
      for (const item of sample) {
        const action = item.baseline_id ? '复活' : '新增';
        const dotTip = item.hasOpenDot ? '（有未完成做T，请人工复核）' : '';
        console.log(
          `${action} user=${item.user_id} ${item.stock_code} ${item.stock_name} ` +
          `${item.security_type} 数量=${item.quantity} → 基数=${item.quantity}${dotTip}`
        );
      }
      if (pending.length > sample.length) {
        console.log(`... 其余 ${pending.length - sample.length} 条省略`);
      }
    }

    if (dotWarnings.length > 0) {
      console.log('\n⚠ 以下股票存在未完成做T，基数按当前持仓原值写入，请人工确认是否需要再折算：');
      for (const item of dotWarnings) {
        console.log(`  user=${item.user_id} ${item.stock_code} ${item.stock_name} 当前持仓=${item.quantity}`);
      }
    }

    if (applyMode && pending.length > 0) {
      await conn.beginTransaction();
      for (const item of pending) {
        const qty = Number(item.quantity);
        if (item.baseline_id) {
          await conn.execute(
            `UPDATE stock_baselines
             SET stock_name = ?,
                 security_type = ?,
                 baseline_qty = ?,
                 baseline_share_balance = ?,
                 baseline_trade_date = ?,
                 baseline_source = 'MANUAL',
                 status = 'SET',
                 plan_id = NULL,
                 note = ?,
                 updated_at = NOW()
             WHERE id = ?`,
            [
              item.stock_name,
              item.security_type || 'STOCK',
              qty,
              qty,
              today,
              buildNote(item.baseline_status),
              item.baseline_id,
            ]
          );
        } else {
          await conn.execute(
            `INSERT INTO stock_baselines
               (uuid, user_id, stock_code, stock_name, security_type,
                baseline_qty, baseline_share_balance, baseline_trade_date,
                baseline_source, status, plan_id, note, created_at, updated_at)
             VALUES (UUID(), ?, ?, ?, ?, ?, ?, ?, 'MANUAL', 'SET', NULL, ?, NOW(), NOW())`,
            [
              item.user_id,
              item.stock_code,
              item.stock_name,
              item.security_type || 'STOCK',
              qty,
              qty,
              today,
              buildNote(null),
            ]
          );
        }
      }
      await conn.commit();
    }

    console.log('\n---------- 汇总 ----------');
    console.log(`写入基数: ${applyMode ? pending.length : 0}${applyMode ? '' : '（试运行未写库）'}`);
    console.log(applyMode ? '已写库完成。' : '试运行结束，确认无误后加 --apply 执行。');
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
