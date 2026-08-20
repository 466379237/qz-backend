/**
 * 一次性脚本：为 review_records 中所有含 channel_holding_check JSON 的记录
 * 按"重建候选+合并保留 AI/决策"的逻辑强制修复 stockName 脏值（不依赖后端服务启动）。
 *
 * 规则完全对齐 review.service：
 *   1. 从 channel_stocks（已启用渠道商+未删股票）读权威 stockCode/stockName
 *   2. 若 stockName 仍是脏值，再从 stock_prices 反查
 *   3. 与现有 JSON 合并：保留原有 price/changePct/dataDate/aiSuggest/aiReason/aiAssessment/manualDecision/manualNote
 *   4. 状态按 rebuild 推导规则维持
 *   5. UPDATE review_records.channel_holding_check
 *
 * 运行：node scripts/repair-cached-channel-check.mjs
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';

const databaseUrl = process.env.DATABASE_URL || 'mysql://root:password@127.0.0.1:3306/stock_sms';
const conn = await mysql.createConnection({ uri: databaseUrl, charset: 'utf8mb4' });

function needsResolve(name, stockCode) {
  const s = String(name || '').trim();
  if (!s) return true;
  if (s === stockCode) return true;
  if (/^\d+$/.test(s)) return true;
  return s.includes('?') || s.includes('�');
}

function parseJson(val) {
  if (val == null) return null;
  const raw = typeof val === 'string' ? val : Buffer.isBuffer(val) ? val.toString('utf8') : JSON.stringify(val);
  try { return JSON.parse(raw); } catch { return null; }
}

try {
  // 1. 拿到所有已启用渠道商及其未删股票的权威 stockName（含从 stock_prices 兜底）
  const [rawCandidates] = await conn.query(
    `SELECT cs.id AS stockId, cs.channel_id AS channelId, ch.name AS channelName,
            cs.stock_code AS stockCode, cs.stock_name AS stockName,
            cs.buy_range AS buyRange, cs.stop_loss_range AS stopLossRange, cs.position
     FROM channel_stocks cs
     INNER JOIN channels ch ON ch.id = cs.channel_id
     WHERE cs.deleted_at IS NULL AND ch.enabled = 1 AND ch.deleted_at IS NULL
     ORDER BY ch.id, cs.id`,
  );
  // 按股票代码去 stock_prices 构建补全映射（一次查全避免 N+1）
  const codes = [...new Set(rawCandidates.map((r) => r.stockCode))];
  const BATCH = 200;
  const nameFromPrices = new Map();
  for (let i = 0; i < codes.length; i += BATCH) {
    const slice = codes.slice(i, i + BATCH);
    const ph = slice.map(() => '?').join(',');
    const [rows] = await conn.query(
      `SELECT stock_code, stock_name FROM stock_prices WHERE stock_code IN (${ph})`,
      slice,
    );
    for (const r of rows) {
      const nm = String(r.stock_name || '').trim();
      if (nm && !needsResolve(nm, r.stock_code)) nameFromPrices.set(r.stock_code, nm);
    }
  }
  const candidates = rawCandidates.map((r) => {
    let nm = String(r.stockName || '').trim();
    if (needsResolve(nm, r.stockCode)) {
      const fromPrice = nameFromPrices.get(r.stockCode);
      if (fromPrice) nm = fromPrice;
    }
    return {
      stockId: Number(r.stockId),
      channelId: Number(r.channelId),
      channelName: r.channelName,
      stockCode: r.stockCode,
      stockName: nm,
      buyRange: r.buyRange || null,
      stopLossRange: r.stopLossRange || null,
      position: r.position || null,
    };
  });
  console.log(`✔ 候选集合：${candidates.length} 条渠道商股票`);

  // 2. 扫描所有有 channel_holding_check 的复盘记录
  const [reviews] = await conn.query(
    `SELECT id, uuid, title, user_id, channel_holding_check
     FROM review_records
     WHERE channel_holding_check IS NOT NULL AND deleted_at IS NULL
     ORDER BY review_time DESC`,
  );
  console.log(`✔ 含渠道商检查缓存的复盘：${reviews.length} 条`);

  let updated = 0;
  let skipped = 0;
  let failed = 0;

  for (const r of reviews) {
    const existing = parseJson(r.channel_holding_check);
    if (!existing || !Array.isArray(existing.items)) { skipped += 1; continue; }
    // 快速短路：没有脏名就跳过
    const dirty = existing.items.some((it) => needsResolve(it.stockName, it.stockCode));
    if (!dirty) { skipped += 1; continue; }

    // 合并：candidates 是主列表，保留已有 price/ai/manual
    const prevMap = new Map(existing.items.map((it) => [Number(it.stockId), it]));
    const items = candidates.map((c) => {
      const prev = prevMap.get(Number(c.stockId));
      const base = {
        ...c,
        price: null, changePct: null, dataDate: null,
        aiSuggest: '', aiReason: '', aiAssessment: null,
        manualDecision: '', manualNote: '',
      };
      if (!prev) return base;
      return {
        ...base,
        // 保留旧缓存中的行情/AI/人工决策，但元数据（stockName/channelName/建议区间）以候选为准
        price: prev.price ?? null,
        changePct: prev.changePct ?? null,
        dataDate: prev.dataDate ?? null,
        aiSuggest: prev.aiSuggest ?? '',
        aiReason: prev.aiReason ?? '',
        aiAssessment: prev.aiAssessment ?? null,
        manualDecision: prev.manualDecision ?? '',
        manualNote: prev.manualNote ?? '',
      };
    });

    // 状态推导（与 review.service 一致）
    const prevIds = new Set(existing.items.map((it) => Number(it.stockId)));
    const changed = prevIds.size !== items.length || items.some((it) => !prevIds.has(Number(it.stockId)));
    let status;
    if (items.length === 0) status = 'CONFIRMED';
    else if (!changed) status = existing.status || 'PENDING';
    else if (items.every((it) => Boolean(String(it.manualDecision || '').trim()))) status = existing.status || 'PENDING';
    else status = items.some((it) => it.aiSuggest) ? 'AI_DONE' : 'PENDING';

    // 若原状态是 AI_RUNNING，就不改成别的（避免中断感知）
    if (existing.status === 'AI_RUNNING') status = 'AI_RUNNING';

    const payload = JSON.stringify({
      status,
      updatedAt: new Date().toISOString(),
      items,
    });

    // 统计本次修复的具体项（日志）
    const fixedItems = existing.items
      .filter((it) => needsResolve(it.stockName, it.stockCode))
      .map((it) => {
        const cand = candidates.find((c) => Number(c.stockId) === Number(it.stockId));
        return {
          stockId: it.stockId, code: it.stockCode,
          old: it.stockName, new: cand?.stockName || it.stockName,
        };
      });

    try {
      const [res] = await conn.query(
        'UPDATE review_records SET channel_holding_check = ?, updated_at = NOW() WHERE id = ?',
        [payload, r.id],
      );
      if (res.affectedRows > 0) {
        console.log(`\n✔ 复盘 id=${r.id} ${r.title || r.uuid}：修复 ${fixedItems.length} 项`);
        for (const f of fixedItems) {
          console.log(`    - stockId=${f.stockId}  ${f.code}  "${f.old}" -> "${f.new}"`);
        }
        updated += 1;
      } else { failed += 1; }
    } catch (e) {
      console.error(`\n✘ 复盘 id=${r.id} 保存失败: ${e.message}`);
      failed += 1;
    }
  }

  console.log(`\n完成：更新 ${updated} 条复盘缓存，跳过（无脏值）${skipped} 条，失败 ${failed} 条`);
} finally {
  await conn.end();
}
