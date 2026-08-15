/**
 * 回填 PENDING 复盘持股的收盘价与 AI 行情字段（腾讯日K）
 * 运行：node scripts/backfill-review-close-price.mjs（cwd 为 qz-backend）
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';

const DATABASE_URL = process.env.DATABASE_URL || 'mysql://root:password@localhost:3306/stock_sms';

/** 归一化为 YYYY-MM-DD（兼容 mysql2 Date 对象） */
function toDateStr(d) {
  if (!d) return '';
  if (d instanceof Date) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }
  const s = String(d);
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime())) return toDateStr(parsed);
  return '';
}

function getMarketPrefix(stockCode) {
  // 沪市可转债（110/111/113/118）归 sh；深市可转债（123/127/128）仍为 sz
  if (/^11[0138]/.test(stockCode)) return 'sh';
  if (/^[56]/.test(stockCode)) return 'sh';
  if (/^[013]/.test(stockCode)) return 'sz';
  return 'bj';
}

async function getClosePrice(stockCode, tradeDate) {
  const prefix = getMarketPrefix(stockCode);
  const url = `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${prefix}${stockCode},day,,,320,qfq`;
  const response = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0',
      Referer: 'https://gu.qq.com/',
    },
  });
  const json = await response.json();
  const node = json?.data?.[`${prefix}${stockCode}`];
  const rows = node?.qfqday || node?.day || [];
  const target = toDateStr(tradeDate);
  if (!target) return null;
  let idx = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (String(rows[i][0]) <= target) {
      idx = i;
      break;
    }
  }
  if (idx < 0) return null;
  const bar = rows[idx];
  const targetMs = Date.parse(`${target}T00:00:00`);
  const barMs = Date.parse(`${bar[0]}T00:00:00`);
  if (Number.isFinite(targetMs) && Number.isFinite(barMs) && targetMs - barMs > 14 * 24 * 3600 * 1000) {
    return null;
  }
  const close = Number(bar[2]);
  const prevClose = idx > 0 ? Number(rows[idx - 1][2]) : null;
  const changePct =
    prevClose > 0 ? Number((((close - prevClose) / prevClose) * 100).toFixed(2)) : null;
  const volume = Number(bar[5]);
  return { tradeDate: bar[0], close, changePct, volume };
}

function formatVolumeText(volumeShares) {
  if (!Number.isFinite(volumeShares) || volumeShares <= 0) return null;
  if (volumeShares >= 1_000_000) return `${(volumeShares / 1_000_000).toFixed(2)}万手`;
  if (volumeShares >= 100) return `${(volumeShares / 100).toFixed(0)}手`;
  return `${volumeShares}股`;
}

async function main() {
  const conn = await mysql.createConnection(DATABASE_URL);
  const [reviews] = await conn.query(
    `SELECT id, user_id, title, review_time, ai_review_result
     FROM review_records
     WHERE deleted_at IS NULL AND status = 'PENDING'
     ORDER BY id DESC`
  );
  console.log(`待处理 PENDING 复盘 ${reviews.length} 条`);

  for (const review of reviews) {
    const tradeDate = toDateStr(review.review_time);
    const [holdings] = await conn.query(
      `SELECT id, stock_code, stock_name, quantity, cost_price, latest_price
       FROM review_holdings WHERE review_id = ?`,
      [review.id]
    );
    const quoteCache = new Map();
    for (const h of holdings) {
      if (!quoteCache.has(h.stock_code)) {
        quoteCache.set(h.stock_code, await getClosePrice(h.stock_code, tradeDate));
      }
      const q = quoteCache.get(h.stock_code);
      if (!q) {
        // 不知则空置，清除错误文本价/过期回填价
        await conn.query(
          `UPDATE review_holdings SET latest_price=NULL, updated_at=NOW() WHERE id=?`,
          [h.id]
        );
        console.warn(`  无收盘价已空置: review=${review.id} ${h.stock_code}`);
        continue;
      }
      const qty = Number(h.quantity) || 0;
      const cost = Number(h.cost_price) || 0;
      const marketValue = Math.round(qty * q.close * 100) / 100;
      const totalCost = Math.round(qty * cost * 100) / 100;
      const unrealizedPnl = Math.round((marketValue - totalCost) * 100) / 100;
      const pnlRatio =
        totalCost > 0 ? Math.round(((marketValue - totalCost) / totalCost) * 10000) / 100 : 0;
      await conn.query(
        `UPDATE review_holdings
         SET latest_price=?, market_value=?, unrealized_pnl=?, pnl_ratio=?, updated_at=NOW()
         WHERE id=?`,
        [q.close.toFixed(3), marketValue.toFixed(2), unrealizedPnl.toFixed(2), pnlRatio.toFixed(2), h.id]
      );
      console.log(
        `  review=${review.id} ${h.stock_code}: ${h.latest_price} -> ${q.close} (${q.tradeDate})`
      );
    }

    // 回填 AI JSON 行情字段
    let ai = review.ai_review_result;
    if (typeof ai === 'string') {
      try {
        ai = JSON.parse(ai);
      } catch {
        ai = null;
      }
    }
    if (ai && Array.isArray(ai.stocks)) {
      for (const s of ai.stocks) {
        const code = String(s.code || '');
        const q = quoteCache.get(code) || (await getClosePrice(code, tradeDate));
        if (!q) {
          s.price = null;
          s.currentPrice = null;
          s.changePct = null;
          s.volume = null;
          s.dataDate = null;
          continue;
        }
        s.price = q.close;
        s.currentPrice = q.close;
        s.changePct = q.changePct;
        s.volume = formatVolumeText(q.volume);
        s.dataDate = q.tradeDate;
      }
      if (ai.summary && typeof ai.summary === 'object') {
        const firstDate = ai.stocks.find((x) => x.dataDate)?.dataDate;
        ai.summary.date = firstDate || tradeDate || null;
      }
      await conn.query(`UPDATE review_records SET ai_review_result=?, updated_at=NOW() WHERE id=?`, [
        JSON.stringify(ai),
        review.id,
      ]);
      console.log(`  review=${review.id} AI 行情字段已覆盖`);
    }
  }

  await conn.end();
  console.log('✔ 回填完成');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
